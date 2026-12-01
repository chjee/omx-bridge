import { Inject, Injectable, Logger, BadRequestException } from '@nestjs/common';
import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { BRIDGE_CONFIG, type BridgeConfig } from '../config/bridge-config';
import {
  assertPrivateOwnedFile,
  ensurePrivateOwnedDirectory,
  JOB_ID_PATTERN,
  JOB_STATE_FILE_PATTERN,
  PRIVATE_FILE_MODE,
  QUARANTINE_FILE_PATTERN,
  tightenPrivateOwnedFile,
} from './private-state-directory';
import {
  EXECUTION_ERROR_TYPES,
  JOB_SOURCE_VALUES,
  JOB_EXECUTION_MODES,
  JOB_STATUSES,
  NOTIFY_CHANNEL_STATUSES,
  NOTIFY_MODE_VALUES,
  NOTIFY_TRIGGER_VALUES,
  TMUX_SESSION_STATUSES,
  type BridgeJob,
  type JobSource,
  type JobStatus,
} from './job.types';
import { hasConsistentRequestFingerprint } from './request-fingerprint';
import { approvedInputDigest, approvedInputDocumentRefsAreBound, isApprovedInputV1 } from './approved-input-contract';

const TERMINAL_STATUSES = new Set<JobStatus>(['succeeded', 'failed', 'cancelled']);
const INVALID_JOBS_DIRECTORY = 'invalid';

export interface CleanupTerminalJobsOptions {
  retentionDays: number;
  maxTerminalJobs: number;
  now?: Date;
  protectedJobIds?: ReadonlySet<string>;
}

export interface CleanupTerminalJobsResult {
  deleted: number;
  retained: number;
  deletedEntries: CleanupTerminalJobEntry[];
}

export interface CleanupTerminalJobEntry {
  jobId: string;
  executionMode: NonNullable<BridgeJob['executionMode']>;
  sessionName?: string;
}

export interface ConditionalJobTransitionResult {
  transitioned: boolean;
  job: BridgeJob | null;
}

export type RequestLookupState = 'present' | 'absent' | 'unknown';

@Injectable()
export class JobQueueRepository {
  private readonly logger = new Logger(JobQueueRepository.name);
  private readonly jobLocks = new Map<string, Promise<void>>();
  private readyPromise?: Promise<void>;

  constructor(
    @Inject(BRIDGE_CONFIG) private readonly config: BridgeConfig,
  ) {}

  async ensureReady(): Promise<void> {
    if (!this.readyPromise) {
      this.readyPromise = this.prepareDirectory();
    }
    const ready = this.readyPromise;
    try {
      await ready;
    } catch (error) {
      if (this.readyPromise === ready) this.readyPromise = undefined;
      throw error;
    }
  }

  async save(job: BridgeJob): Promise<BridgeJob> {
    return this.withJobLock(job.id, async () => {
      await this.writeJob(job);
      return job;
    });
  }

  async transition(
    id: string,
    expectedStatuses: readonly JobStatus[],
    update: (current: BridgeJob) => BridgeJob,
  ): Promise<ConditionalJobTransitionResult> {
    return this.withJobLock(id, async () => {
      const current = await this.getById(id);
      if (!current || !expectedStatuses.includes(current.status)) {
        return { transitioned: false, job: current };
      }
      const next = update(current);
      await this.writeJob(next);
      return { transitioned: true, job: next };
    });
  }

  async getById(id: string): Promise<BridgeJob | null> {
    const jobPath = this.jobPath(id);
    try {
      const raw = await fs.readFile(jobPath, 'utf8');
      return await this.parseJob(raw, id, jobPath);
    } catch (error) {
      if (this.isMissingFile(error)) {
        return null;
      }
      throw error;
    }
  }

  async listAll(): Promise<BridgeJob[]> {
    await this.ensureReady();
    const entries = await fs.readdir(this.config.jobsDirectory, { withFileTypes: true });
    const jobs = await Promise.all(
      entries
        .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
        .map(async (entry) => {
          const jobId = entry.name.replace(/\.json$/, '');
          const filePath = path.join(this.config.jobsDirectory, entry.name);
          try {
            const raw = await fs.readFile(filePath, 'utf8');
            return await this.parseJob(raw, jobId, filePath);
          } catch (error) {
            this.logger.warn(
              `Skipping unreadable job file ${entry.name}: ${this.describeError(error)}`,
            );
            return null;
          }
        }),
    );

    return jobs
      .filter((job): job is BridgeJob => job !== null)
      .sort((left, right) => {
        const lo = left.queueOrder ?? left.createdAt;
        const ro = right.queueOrder ?? right.createdAt;
        if (lo !== ro) {
          return lo.localeCompare(ro);
        }

        if (left.createdAt !== right.createdAt) {
          return left.createdAt.localeCompare(right.createdAt);
        }

        return left.id.localeCompare(right.id);
      });
  }

  async listByStatus(status: JobStatus): Promise<BridgeJob[]> {
    const jobs = await this.listAll();
    return jobs.filter((job) => job.status === status);
  }

  async countActive(): Promise<number> {
    const jobs = await this.listAll();
    return jobs.filter((job) => job.status === 'queued' || job.status === 'running').length;
  }

  async listDurableJobIds(): Promise<string[]> {
    await this.ensureReady();
    const entries = await fs.readdir(this.config.jobsDirectory, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
      .map((entry) => entry.name.slice(0, -'.json'.length))
      .filter((id) => JOB_ID_PATTERN.test(id));
  }

  /**
   * Strictly inspect durable state for one idempotency key. Unlike listAll(),
   * this method never quarantines, repairs, or silently skips unreadable state.
   * A caller may rely on `absent` only when every related durable artifact was
   * inspected without ambiguity.
   */
  async lookupRequest(
    requestId: string,
    source: JobSource | undefined,
    activeJobIds: () => ReadonlySet<string>,
  ): Promise<RequestLookupState> {
    const root = this.config.jobsDirectory;
    const sessions = path.resolve(this.config.tmuxSessionsDirectory);
    const knownIds = activeJobIds();
    const readableIds = new Set<string>();
    let complete = true;
    try {
      const start = await this.strictDirectoryStat(root);
      for (const entry of await fs.readdir(root, { withFileTypes: true })) {
        const file = path.join(root, entry.name);
        if (entry.isFile() && entry.name === '.omx-bridge-instance.lock') continue;
        if (entry.isDirectory() && path.resolve(file) === sessions) continue;
        if (entry.isDirectory() && entry.name === INVALID_JOBS_DIRECTORY) {
          try {
            if ((await fs.readdir(file)).length > 0) complete = false;
          } catch {
            complete = false;
          }
          continue;
        }
        const id = entry.name.slice(0, -5);
        if (!entry.isFile() || !entry.name.endsWith('.json') || !JOB_ID_PATTERN.test(id)) {
          complete = false;
          continue;
        }
        try {
          const job = await this.readJobForLookup(file, id);
          if (!job || !hasConsistentRequestFingerprint(job)) {
            complete = false;
            continue;
          }
          if (job.requestId === requestId && job.source === source) return 'present';
          readableIds.add(id);
        } catch {
          complete = false;
        }
      }
      if (!complete || await this.hasUnresolvedTmuxArtifacts(readableIds)) return 'unknown';
      for (const id of [...knownIds, ...activeJobIds()]) {
        if (!readableIds.has(id)) return 'unknown';
      }
      // Job persistence uses atomic rename. A concurrent write, quarantine or
      // directory replacement can invalidate a negative scan, even if all
      // individual reads succeeded. Positive matches need no negative proof.
      const end = await this.strictDirectoryStat(root);
      return start.dev === end.dev && start.ino === end.ino && start.ctimeNs === end.ctimeNs ? 'absent' : 'unknown';
    } catch {
      return 'unknown';
    }
  }

  async cleanupTerminalJobs(
    options: CleanupTerminalJobsOptions,
  ): Promise<CleanupTerminalJobsResult> {
    const now = options.now ?? new Date();
    const cutoffMs = now.getTime() - options.retentionDays * 24 * 60 * 60 * 1000;
    const terminalJobs = (await this.listAll())
      .filter((job) => TERMINAL_STATUSES.has(job.status))
      .sort((left, right) => this.terminalSortKey(left).localeCompare(this.terminalSortKey(right)));

    const eligible = terminalJobs.filter((job) => !options.protectedJobIds?.has(job.id));
    const deleteIds = new Set<string>();
    for (const job of eligible) {
      const terminalAtMs = this.terminalTimestampMs(job);
      if (Number.isFinite(terminalAtMs) && terminalAtMs < cutoffMs) {
        deleteIds.add(job.id);
      }
    }

    const remainingAfterAge = eligible.filter((job) => !deleteIds.has(job.id));
    const overflow = Math.max(0, terminalJobs.length - deleteIds.size - options.maxTerminalJobs);
    for (const job of remainingAfterAge.slice(0, overflow)) {
      deleteIds.add(job.id);
    }

    for (const id of deleteIds) {
      await fs.rm(this.jobPath(id), { force: true });
    }

    const deletedEntries = terminalJobs
      .filter((job) => deleteIds.has(job.id))
      .map((job) => ({
        jobId: job.id,
        executionMode: job.executionMode ?? 'exec',
        ...(job.executionMode === 'tmux' && job.session?.sessionName
          ? { sessionName: job.session.sessionName }
          : {}),
      }));

    return {
      deleted: deleteIds.size,
      retained: terminalJobs.length - deleteIds.size,
      deletedEntries,
    };
  }

  private jobPath(id: string): string {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
      throw new BadRequestException(`Invalid job id: ${id}`);
    }
    return path.join(this.config.jobsDirectory, `${id}.json`);
  }

  private async writeJob(job: BridgeJob): Promise<void> {
    await this.ensureReady();
    const targetPath = this.jobPath(job.id);
    const tempPath = `${targetPath}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(tempPath, `${JSON.stringify(job, null, 2)}\n`, {
        encoding: 'utf8',
        mode: PRIVATE_FILE_MODE,
      });
      await fs.rename(tempPath, targetPath);
    } catch (error) {
      try {
        await fs.rm(tempPath, { force: true });
      } catch {
        // The write/rename failure is the authoritative persistence error.
      }
      throw error;
    }
  }

  private async prepareDirectory(): Promise<void> {
    const nestedTmuxDirectory = path.dirname(path.resolve(this.config.tmuxSessionsDirectory)) ===
      path.resolve(this.config.jobsDirectory)
      ? path.basename(this.config.tmuxSessionsDirectory)
      : undefined;
    await ensurePrivateOwnedDirectory(
      this.config.jobsDirectory,
      'Bridge jobs directory',
      (entry) => (
        (entry.isFile() && (
          entry.name === '.omx-bridge-instance.lock' ||
          JOB_STATE_FILE_PATTERN.test(entry.name)
        )) ||
        (entry.isDirectory() && (
          entry.name === INVALID_JOBS_DIRECTORY ||
          entry.name === nestedTmuxDirectory
        ))
      ),
    );
  }

  private async readJobForLookup(file: string, id: string): Promise<BridgeJob | null> {
    const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || (process.getuid && stat.uid !== process.getuid())) return null;
      const job = this.normalizeLegacyJobSource(JSON.parse(await handle.readFile('utf8')));
      return this.isBridgeJob(job, id) ? job : null;
    } finally {
      await handle.close();
    }
  }

  private async hasUnresolvedTmuxArtifacts(readableIds: ReadonlySet<string>): Promise<boolean> {
    const dir = this.config.tmuxSessionsDirectory;
    await this.strictDirectoryStat(dir);
    const entries = await fs.readdir(dir, { withFileTypes: true });
    return entries.some(entry => !entry.isDirectory() || !JOB_ID_PATTERN.test(entry.name) || !readableIds.has(entry.name));
  }

  private async strictDirectoryStat(directory: string) {
    const absolute = path.resolve(directory);
    const stat = await fs.lstat(absolute, { bigint: true });
    if (!stat.isDirectory() || (process.getuid && stat.uid !== BigInt(process.getuid())) ||
        await fs.realpath(absolute) !== absolute) throw new Error('Cannot verify job storage');
    return stat;
  }

  private async withJobLock<T>(id: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.jobLocks.get(id) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    this.jobLocks.set(id, current);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (this.jobLocks.get(id) === current) this.jobLocks.delete(id);
    }
  }

  private async parseJob(raw: string, jobId: string, filePath: string): Promise<BridgeJob | null> {
    try {
      const parsed = this.normalizeLegacyJobSource(JSON.parse(raw) as unknown);
      if (!this.isBridgeJob(parsed, jobId)) {
        this.logger.warn(`Skipping invalid job file for ${jobId}`);
        await this.quarantineInvalidJobFile(filePath, jobId, 'invalid');
        return null;
      }
      return parsed;
    } catch (error) {
      this.logger.warn(
        `Skipping malformed job file for ${jobId}: ${this.describeError(error)}`,
      );
      await this.quarantineInvalidJobFile(filePath, jobId, 'malformed');
      return null;
    }
  }

  private normalizeLegacyJobSource(value: unknown): unknown {
    if (!this.isRecord(value) || value.source !== 'synapse') {
      return value;
    }

    return {
      ...value,
      source: 'channel',
      sourceName: typeof value.sourceName === 'string' ? value.sourceName : 'claude-synapse',
    };
  }

  private async quarantineInvalidJobFile(
    filePath: string,
    jobId: string,
    reason: 'invalid' | 'malformed',
  ): Promise<void> {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const quarantineDir = path.join(this.config.jobsDirectory, INVALID_JOBS_DIRECTORY);
    const quarantinePath = path.join(quarantineDir, `${jobId}.${reason}.${stamp}.json`);

    try {
      await assertPrivateOwnedFile(filePath, 'Invalid bridge job file');
      await ensurePrivateOwnedDirectory(
        quarantineDir,
        'Bridge invalid jobs directory',
        (entry) => entry.isFile() && QUARANTINE_FILE_PATTERN.test(entry.name),
        { requireDedicated: true },
      );
      await tightenPrivateOwnedFile(filePath, 'Invalid bridge job file');
      await fs.rename(filePath, quarantinePath);
      this.logger.warn(`Quarantined ${reason} job file for ${jobId} at ${quarantinePath}`);
    } catch (error) {
      if (this.isMissingFile(error)) {
        return;
      }
      this.logger.warn(
        `Failed to quarantine ${reason} job file for ${jobId}: ${this.describeError(error)}`,
      );
    }
  }

  private isMissingFile(error: unknown): error is NodeJS.ErrnoException {
    return (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      (error as NodeJS.ErrnoException).code === 'ENOENT'
    );
  }

  private describeError(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  private terminalSortKey(job: BridgeJob): string {
    return `${job.finishedAt || job.createdAt}:${job.queueOrder ?? ''}:${job.id}`;
  }

  private terminalTimestampMs(job: BridgeJob): number {
    return Date.parse(job.finishedAt || job.createdAt);
  }

  private isBridgeJob(value: unknown, jobId: string): value is BridgeJob {
    if (!this.isRecord(value)) {
      return false;
    }

    const execution = value.execution;
    return (
      value.id === jobId &&
      typeof value.prompt === 'string' &&
      (value.executionMode === undefined || this.isOneOf(value.executionMode, JOB_EXECUTION_MODES)) &&
      (value.queueOrder === undefined || typeof value.queueOrder === 'string') &&
      (value.cwd === undefined || typeof value.cwd === 'string') &&
      (value.requestId === undefined || typeof value.requestId === 'string') &&
      (value.requestFingerprint === undefined || typeof value.requestFingerprint === 'string') &&
      (value.originRoutingKey === undefined || typeof value.originRoutingKey === 'string') &&
      (value.source === undefined || this.isOneOf(value.source, JOB_SOURCE_VALUES)) &&
      (value.sourceName === undefined || typeof value.sourceName === 'string') &&
      (value.metadata === undefined || this.isRecord(value.metadata)) &&
      ((value.approvedInput === undefined && value.approvedInputDigest === undefined) ||
        (isApprovedInputV1(value.approvedInput) && value.approvedInputDigest === approvedInputDigest(value.approvedInput) &&
          typeof value.cwd === 'string' && value.cwd.length > 0 && typeof value.prompt === 'string' &&
          this.isRecord(value.metadata) && approvedInputDocumentRefsAreBound(value.prompt, value.metadata))) &&
      (value.notifyUrl === undefined || typeof value.notifyUrl === 'string') &&
      typeof value.createdAt === 'string' &&
      (value.startedAt === undefined || typeof value.startedAt === 'string') &&
      (value.finishedAt === undefined || typeof value.finishedAt === 'string') &&
      (value.exitCode === undefined || value.exitCode === null || typeof value.exitCode === 'number') &&
      typeof value.stdout === 'string' &&
      typeof value.stderr === 'string' &&
      typeof value.status === 'string' &&
      JOB_STATUSES.includes(value.status as JobStatus) &&
      this.isExecutionMetadata(execution) &&
      (value.session === undefined || this.isTmuxSessionState(value.session)) &&
      (value.notifyOutcome === undefined || this.isNotifyOutcome(value.notifyOutcome)) &&
      (
        value.notifyHistory === undefined ||
        (Array.isArray(value.notifyHistory) && value.notifyHistory.every((entry) => this.isNotifyOutcome(entry)))
      )
    );
  }

  private isExecutionMetadata(value: unknown): boolean {
    if (!this.isRecord(value)) {
      return false;
    }

    return (
      typeof value.command === 'string' &&
      typeof value.timeoutMs === 'number' &&
      typeof value.maxOutputChars === 'number' &&
      (value.durationMs === undefined || typeof value.durationMs === 'number') &&
      (value.timedOut === undefined || typeof value.timedOut === 'boolean') &&
      (value.outputTruncated === undefined || typeof value.outputTruncated === 'boolean') &&
      (value.errorType === undefined || this.isOneOf(value.errorType, EXECUTION_ERROR_TYPES)) &&
      (value.recoveredFromRestart === undefined || typeof value.recoveredFromRestart === 'boolean')
    );
  }

  private isTmuxSessionState(value: unknown): boolean {
    if (!this.isRecord(value)) {
      return false;
    }

    return (
      value.backend === 'tmux' &&
      typeof value.sessionName === 'string' &&
      this.isOneOf(value.status, TMUX_SESSION_STATUSES) &&
      typeof value.createdAt === 'string' &&
      typeof value.updatedAt === 'string' &&
      typeof value.attachCommand === 'string' &&
      (value.cwd === undefined || typeof value.cwd === 'string') &&
      (value.lastExitCode === undefined || value.lastExitCode === null || typeof value.lastExitCode === 'number')
    );
  }

  private isNotifyOutcome(value: unknown): boolean {
    if (!this.isRecord(value)) {
      return false;
    }

    return (
      typeof value.attemptedAt === 'string' &&
      this.isOneOf(value.mode, NOTIFY_MODE_VALUES) &&
      (value.trigger === undefined || this.isOneOf(value.trigger, NOTIFY_TRIGGER_VALUES)) &&
      (value.attemptIndex === undefined || typeof value.attemptIndex === 'number') &&
      (value.claudeWebhook === undefined || this.isNotifyChannelResult(value.claudeWebhook)) &&
      (value.openclaw === undefined || this.isNotifyChannelResult(value.openclaw)) &&
      (value.telegram === undefined || this.isNotifyChannelResult(value.telegram))
    );
  }

  private isNotifyChannelResult(value: unknown): boolean {
    if (!this.isRecord(value)) {
      return false;
    }

    return (
      this.isOneOf(value.status, NOTIFY_CHANNEL_STATUSES) &&
      (value.error === undefined || typeof value.error === 'string') &&
      (value.httpStatus === undefined || typeof value.httpStatus === 'number') &&
      (value.attempts === undefined || typeof value.attempts === 'number') &&
      (value.skippedReason === undefined || typeof value.skippedReason === 'string')
    );
  }

  private isOneOf<const T extends readonly unknown[]>(value: unknown, values: T): value is T[number] {
    return values.includes(value);
  }

  private isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  }
}
