import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { BRIDGE_CONFIG, type BridgeConfig } from '../config/bridge-config';
import { JobQueueRepository } from './job-queue.repository';
import { OmxExecService } from './omx-exec.service';
import { JobNotifyService } from './job-notify.service';
import type { BridgeJob, NotifyOutcome } from './job.types';
import { BridgeInstanceLockService } from './bridge-instance-lock.service';
import { TmuxSessionRunnerService } from './tmux-session-runner.service';

const RESTART_INTERRUPTED_MESSAGE = 'Process was interrupted by service restart before completion.';
const TMUX_RUNNER_UNAVAILABLE_MESSAGE = 'executionMode=tmux requires tmux session runner support.';

// Shared only by slots launched by one tick. A later submission gets its own observation.
interface PollCycle {
  queueWasEmpty: boolean;
}

@Injectable()
export class JobRunnerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(JobRunnerService.name);
  private intervalHandle?: NodeJS.Timeout;
  private readonly abortControllers = new Map<string, AbortController>();
  private readonly inFlight = new Set<string>();
  private readonly inFlightRuns = new Map<string, Promise<void>>();
  // Rebuilt from on-disk start markers at boot. In-flight starts own their marker until handoff.
  private readonly pendingTmuxStarts = new Set<string>();
  private readonly completionNotifications = new Map<string, Promise<void>>();
  private claimMutex: Promise<void> = Promise.resolve();
  private cleanupIntervalHandle?: NodeJS.Timeout;
  private cleanupPromise?: Promise<void>;
  private tmuxReconcilePromise?: Promise<number>;
  private shuttingDown = false;

  constructor(
    private readonly repository: JobQueueRepository,
    private readonly omxExecService: OmxExecService,
    private readonly jobNotify: JobNotifyService,
    @Inject(BRIDGE_CONFIG) private readonly config: BridgeConfig,
    @Optional() private readonly tmuxSessionRunner?: TmuxSessionRunnerService,
    @Optional() private readonly instanceLock?: BridgeInstanceLockService,
  ) {}

  activeJobIds(): ReadonlySet<string> {
    return new Set([...this.inFlight, ...this.pendingTmuxStarts]);
  }

  async onModuleInit(): Promise<void> {
    this.shuttingDown = false;
    await this.instanceLock?.acquire();
    await this.repository.ensureReady();
    await this.tmuxSessionRunner?.ensureReady?.();
    for (const id of await this.tmuxSessionRunner?.listPendingStarts() ?? []) {
      this.pendingTmuxStarts.add(id);
    }
    // Startup's terminal notification scan delivers newly recovered failures.
    await this.retryPendingTmuxStarts(false);
    await this.recoverInterruptedJobs();
    await this.cleanupTerminalJobs();
    void this.reconcileTerminalNotifications().catch((error) => {
      this.logger.warn(`Failed to reconcile terminal job notifications: ${String(error)}`);
    });
    this.cleanupIntervalHandle = setInterval(
      () => void this.cleanupTerminalJobs().catch((error) => {
        this.logger.warn(`Scheduled terminal job cleanup failed: ${String(error)}`);
      }),
      this.config.jobCleanupIntervalMs,
    );
    this.intervalHandle = setInterval(() => this.tick(), this.config.jobPollIntervalMs);
    this.tick();
  }

  async onModuleDestroy(): Promise<void> {
    this.shuttingDown = true;
    if (this.intervalHandle) {
      clearInterval(this.intervalHandle);
      this.intervalHandle = undefined;
    }
    if (this.cleanupIntervalHandle) {
      clearInterval(this.cleanupIntervalHandle);
      this.cleanupIntervalHandle = undefined;
    }
    const claim = this.claimMutex;
    const inFlightCompletion = Promise.allSettled([...this.inFlightRuns.values()]);
    const reconciliation = this.tmuxReconcilePromise;
    const cleanup = this.cleanupPromise;

    for (const controller of this.abortControllers.values()) {
      controller.abort();
    }
    const claimAndInFlightSettlement = Promise.all([
      this.waitForShutdownWork(claim, 'claim'),
      this.waitForShutdownWork(inFlightCompletion, 'in-flight runs'),
    ]);
    const reconciliationSettlement = reconciliation
      ? this.waitForShutdownWork(reconciliation, 'tmux reconciliation')
      : Promise.resolve(true);
    const cleanupSettlement = cleanup
      ? this.waitForShutdownWork(cleanup, 'cleanup')
      : Promise.resolve(true);

    const [claimSettled, inFlightSettled] = await claimAndInFlightSettlement;
    for (const controller of this.abortControllers.values()) {
      controller.abort();
    }
    this.abortControllers.clear();
    const [reconciliationSettled, cleanupSettled] = await Promise.all([
      reconciliationSettlement,
      cleanupSettlement,
    ]);
    if (reconciliationSettled) {
      await this.waitForCompletionNotifications();
    }
    if (claimSettled && inFlightSettled && reconciliationSettled && cleanupSettled) {
      await this.instanceLock?.release();
      return;
    }
    const pendingLabels = [
      ...(!claimSettled ? ['claim'] : []),
      ...(!inFlightSettled ? ['in-flight runs'] : []),
      ...(!reconciliationSettled ? ['tmux reconciliation'] : []),
      ...(!cleanupSettled ? ['cleanup'] : []),
    ];
    if (this.instanceLock) {
      this.logger.warn(
        `${pendingLabels.join(' and ')} did not settle before shutdown timeout; retaining instance lock`,
      );
    }
    const capturedWork: Promise<unknown>[] = [claim, inFlightCompletion];
    if (reconciliation) capturedWork.push(reconciliation);
    if (cleanup) capturedWork.push(cleanup);
    void this.releaseInstanceLockAfterShutdownWork(capturedWork).catch((error) => {
      this.logger.warn(`Failed to release instance lock after shutdown work: ${String(error)}`);
    });
  }

  async recoverInterruptedJobs(): Promise<void> {
    const runningJobs = await this.repository.listByStatus('running');
    for (const job of runningJobs) {
      if (this.pendingTmuxStarts.has(job.id)) continue;
      if (job.executionMode === 'tmux') {
        const collection = await this.collectTmuxJob(job);
        if (collection !== 'no-result' || job.session?.status === 'running') {
          continue;
        }
      }
      await this.repository.transition(job.id, ['running'], (current) => ({
        ...current,
        status: 'failed',
        finishedAt: new Date().toISOString(),
        exitCode: null,
        stdout: '',
        stderr: current.stderr ? `${current.stderr}\n${RESTART_INTERRUPTED_MESSAGE}` : RESTART_INTERRUPTED_MESSAGE,
        execution: {
          ...current.execution,
          errorType: 'execution_error',
          recoveredFromRestart: true,
        },
      }));
    }
  }

  async cleanupTerminalJobs(): Promise<void> {
    if (this.cleanupPromise) return this.cleanupPromise;
    const cleanup = this.performTerminalCleanup();
    this.cleanupPromise = cleanup;
    try {
      await cleanup;
    } finally {
      if (this.cleanupPromise === cleanup) this.cleanupPromise = undefined;
    }
  }

  private async performTerminalCleanup(): Promise<void> {
    const result = await this.repository.cleanupTerminalJobs({
      retentionDays: this.config.jobRetentionDays,
      maxTerminalJobs: this.config.maxTerminalJobs,
      protectedJobIds: this.pendingTmuxStarts,
    });
    if (result.deleted > 0) {
      this.logger.log(
        `Cleaned up ${result.deleted} terminal job file(s); retained ${result.retained}`,
      );
    }
    for (const entry of result.deletedEntries) {
      if (entry.executionMode !== 'tmux' || !entry.sessionName) continue;
      try {
        const cleanup = await this.tmuxSessionRunner?.removeArtifacts(entry.jobId, entry.sessionName);
        if (cleanup) this.logger.log(
          `Tmux artifact cleanup ${entry.jobId}: ${cleanup.status}${cleanup.detail ? ` (${cleanup.detail})` : ''}`,
        );
      } catch (error) {
        this.logger.warn(`Tmux artifact cleanup ${entry.jobId}: failed (${String(error)})`);
      }
    }
    if (this.tmuxSessionRunner) {
      try {
        const remainingJobs = await this.repository.listAll();
        const durableJobIds = await this.repository.listDurableJobIds();
        const orphanResults = await this.tmuxSessionRunner.cleanupStaleOrphans?.(
          remainingJobs,
          this.config.jobRetentionDays,
          durableJobIds,
        ) ?? [];
        for (const cleanup of orphanResults) {
          this.logger.log(
            `Tmux orphan cleanup ${cleanup.jobId}: ${cleanup.status}${cleanup.detail ? ` (${cleanup.detail})` : ''}`,
          );
        }
      } catch (error) {
        this.logger.warn(`Tmux orphan cleanup failed: ${String(error)}`);
      }
    }
  }

  async reconcileTerminalNotifications(): Promise<number> {
    const terminalJobs = (await this.repository.listAll())
      .filter((job) => this.isTerminal(job.status))
      .filter((job) => this.shouldReconcileNotification(job.notifyOutcome));

    let attempted = 0;
    for (const job of terminalJobs) {
      if (this.shuttingDown) {
        break;
      }
      try {
        await this.jobNotify.notifyJobComplete(job);
        attempted += 1;
      } catch (error) {
        this.logger.warn(`Failed to reconcile completion notification for ${job.id}: ${String(error)}`);
      }
    }

    if (attempted > 0) {
      this.logger.log(`Reconciled ${attempted} terminal job notification(s)`);
    }
    return attempted;
  }

  async runOnce(cycle?: PollCycle): Promise<boolean> {
    let reconciled: number;
    try {
      reconciled = await this.reconcileRunningTmuxJobs(cycle);
    } catch (error) {
      if (this.shuttingDown) {
        return false;
      }
      throw error;
    }
    if (this.shuttingDown) {
      return reconciled > 0;
    }
    const claimed = await this.claimNext(cycle);
    if (!claimed) {
      return reconciled > 0;
    }

    let lookupSucceeded = false;
    try {
      const run = this.readClaimedJob(claimed.id).then((currentJob) => {
        lookupSucceeded = true;
        return this.executeJob(claimed, currentJob);
      });
      this.inFlightRuns.set(claimed.id, run);
      await run;
      return true;
    } finally {
      this.inFlightRuns.delete(claimed.id);
      this.inFlight.delete(claimed.id);
      if (lookupSucceeded) this.tick();
    }
  }

  async cancel(jobId: string): Promise<boolean> {
    const job = await this.repository.getById(jobId);
    if (job?.executionMode === 'tmux' && job.session) {
      const session = await this.tmuxSessionRunner?.cancel(job);
      if (session) {
        await this.repository.transition(jobId, ['running'], (current) => ({ ...current, session }));
      }
      return Boolean(session);
    }

    const controller = this.abortControllers.get(jobId);
    if (!controller) {
      return false;
    }

    controller.abort();
    return true;
  }

  trigger(): void {
    this.tick();
  }

  private tick(): void {
    if (this.shuttingDown) {
      return;
    }
    const slots = this.config.maxConcurrency - this.inFlight.size;
    const cycle: PollCycle = { queueWasEmpty: false };
    for (let i = 0; i < slots; i++) {
      void this.runOnce(cycle).catch((error) => {
        this.logger.warn(`Job poll failed: ${String(error)}`);
      });
    }
  }

  // 클레임 단계는 직렬화: size 체크와 job snapshot + inFlight.add가 한 임계영역에서 일어나야
  // 동시 호출 시 같은 잡이 중복 클레임되지 않는다.
  private async claimNext(cycle?: PollCycle): Promise<BridgeJob | null> {
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prev = this.claimMutex;
    this.claimMutex = next;
    await prev;
    try {
      if (this.shuttingDown) {
        return null;
      }
      if (cycle?.queueWasEmpty || this.inFlight.size >= this.config.maxConcurrency) {
        return null;
      }
      const jobs = await this.readPollJobs(cycle);
      if (this.shuttingDown) {
        return null;
      }
      const queuedJobs = jobs.filter((job) => job.status === 'queued');
      const runningJobs = jobs.filter((job) => job.status === 'running');
      const occupied = new Set([...this.inFlight, ...this.pendingTmuxStarts]);
      for (const job of runningJobs) occupied.add(job.id);
      if (occupied.size >= this.config.maxConcurrency) {
        return null;
      }
      const candidate = queuedJobs.find((job) => !occupied.has(job.id));
      if (!candidate) {
        return null;
      }
      const claimed = await this.repository.transition(candidate.id, ['queued'], (current) => ({
        ...current,
        status: 'running',
        startedAt: new Date().toISOString(),
        finishedAt: undefined,
        stdout: '',
        stderr: '',
      }));
      if (!claimed.transitioned || !claimed.job) return null;
      if (this.shuttingDown) {
        await this.requeueClaimedJob(claimed.job.id);
        return null;
      }
      this.inFlight.add(candidate.id);
      return claimed.job;
    } finally {
      release();
    }
  }

  private isTerminal(status: BridgeJob['status']): boolean {
    return status === 'succeeded' || status === 'failed' || status === 'cancelled';
  }

  private shouldReconcileNotification(outcome: NotifyOutcome | undefined): boolean {
    return !outcome;
  }

  private async readClaimedJob(jobId: string): Promise<BridgeJob | null> {
    try {
      return await this.repository.getById(jobId);
    } catch (error) {
      // Neither execution backend has started, so releasing this claim is safe.
      try {
        await this.requeueClaimedJob(jobId);
      } catch (requeueError) {
        this.logger.warn(`Failed to requeue job ${jobId} after prelaunch lookup failure: ${String(requeueError)}`);
      }
      throw error;
    }
  }

  private async executeJob(job: BridgeJob, currentJob: BridgeJob | null): Promise<void> {
    if (!currentJob || currentJob.status !== 'running') {
      return;
    }
    if (this.shuttingDown) {
      await this.requeueClaimedJob(currentJob.id);
      return;
    }
    if (currentJob.executionMode === 'tmux') {
      await this.startTmuxJob(currentJob);
      return;
    }

    this.logger.log(`Running job ${job.id}`);
    const abortController = new AbortController();
    this.abortControllers.set(job.id, abortController);

    try {
      const result = await this.omxExecService.execute(currentJob.prompt, {
        signal: abortController.signal,
        cwd: currentJob.cwd,
        ...(currentJob.approvedInput ? {
          approvedInput: currentJob.approvedInput,
          metadata: currentJob.metadata,
        } : {}),
      });
      const transition = await this.repository.transition(job.id, ['running'], (latestJob) => ({
        ...latestJob,
        status: result.status,
        finishedAt: new Date().toISOString(),
        stdout: result.stdout,
        stderr: result.stderr,
        exitCode: result.exitCode,
        execution: result.execution,
      }));
      if (transition.transitioned && transition.job) this.trackCompletionNotification(transition.job);
    } catch (error) {
      await this.markRunningJobFailed(job.id, error);
    } finally {
      this.abortControllers.delete(job.id);
    }
  }

  private async requeueClaimedJob(jobId: string): Promise<void> {
    await this.repository.transition(jobId, ['running'], (current) => ({
      ...current,
      status: 'queued',
      startedAt: undefined,
      finishedAt: undefined,
    }));
  }

  private async startTmuxJob(job: BridgeJob): Promise<void> {
    this.logger.log(`Starting tmux job ${job.id}`);

    if (!this.tmuxSessionRunner) {
      await this.markRunningJobFailed(job.id, new Error(TMUX_RUNNER_UNAVAILABLE_MESSAGE));
      return;
    }

    this.pendingTmuxStarts.add(job.id);
    try {
      const session = await this.tmuxSessionRunner.start(job);
      const attached = await this.repository.transition(job.id, ['running'], (current) => ({ ...current, session }));
      if (attached.transitioned) {
        await this.tmuxSessionRunner.clearPendingStart(job.id);
        this.pendingTmuxStarts.delete(job.id);
        return;
      }
    } catch (error) {
      await this.resolvePendingTmuxStart(job.id, error, true);
      return;
    }
    await this.resolvePendingTmuxStart(job.id, 'Job completed during tmux startup', true);
  }

  private async retryPendingTmuxStarts(notify: boolean): Promise<void> {
    for (const id of this.pendingTmuxStarts) {
      if (this.inFlight.has(id)) continue;
      await this.resolvePendingTmuxStart(id, 'Tmux startup interrupted before session attachment', notify);
    }
  }

  private async resolvePendingTmuxStart(id: string, startError: unknown, notify: boolean): Promise<void> {
    const tmux = this.tmuxSessionRunner!;
    try {
      const sessionName = await tmux.readPendingStart(id);
      const job = await this.repository.getById(id);
      if (job?.session && sessionName && job.session.sessionName !== sessionName) {
        throw new Error('Pending tmux session differs from stored job session');
      }
      if (!job?.session) {
        if (sessionName && !await tmux.reclaimPendingSession(sessionName)) {
          throw new Error('Unable to confirm tmux session termination');
        }
        if (job?.status === 'running') await this.markRunningJobFailed(id, startError, notify);
      }
      // A matching attached session is owned by its job, even after a crash before unlink.
      if (sessionName) await tmux.clearPendingStart(id);
      this.pendingTmuxStarts.delete(id);
    } catch (error) {
      this.logger.warn(`Tmux start recovery pending for ${id}: ${String(error)}`);
    }
  }

  private async readPollJobs(cycle?: PollCycle): Promise<BridgeJob[]> {
    const jobs = await this.repository.listAll();
    if (cycle) cycle.queueWasEmpty = !jobs.some(job => job.status === 'queued');
    return jobs;
  }

  private async reconcileRunningTmuxJobs(cycle?: PollCycle): Promise<number> {
    if (this.tmuxReconcilePromise) {
      await this.tmuxReconcilePromise;
      return 0;
    }
    const reconcile = this.performRunningTmuxReconciliation(cycle);
    this.tmuxReconcilePromise = reconcile;
    try {
      return await reconcile;
    } finally {
      if (this.tmuxReconcilePromise === reconcile) this.tmuxReconcilePromise = undefined;
    }
  }

  private async performRunningTmuxReconciliation(cycle?: PollCycle): Promise<number> {
    if (this.pendingTmuxStarts.size > 0) await this.retryPendingTmuxStarts(true);
    const jobs = await this.readPollJobs(cycle);
    let completed = 0;
    for (const job of jobs) {
      if (job.status !== 'running' || job.executionMode !== 'tmux' || this.pendingTmuxStarts.has(job.id)) {
        continue;
      }
      if (await this.collectTmuxJob(job) === 'completed') {
        completed += 1;
      }
    }
    return completed;
  }

  private async collectTmuxJob(job: BridgeJob): Promise<'completed' | 'no-result' | 'retry'> {
    let collected;
    try {
      collected = await this.tmuxSessionRunner?.collect(job);
    } catch (error) {
      this.logger.warn(`Failed to collect tmux result for job ${job.id}: ${String(error)}`);
      return 'retry';
    }
    if (!collected) {
      return 'no-result';
    }

    const transition = await this.repository.transition(job.id, ['running'], (latestJob) => ({
      ...latestJob,
      status: collected.result.status,
      finishedAt: new Date().toISOString(),
      stdout: collected.result.stdout,
      stderr: collected.result.stderr,
      exitCode: collected.result.exitCode,
      execution: collected.result.execution,
      session: collected.session,
    }));
    if (!transition.transitioned || !transition.job) return 'no-result';
    this.trackCompletionNotification(transition.job);
    return 'completed';
  }

  private async markRunningJobFailed(jobId: string, error: unknown, notify = true): Promise<void> {
    const message = error instanceof Error ? error.message : String(error);
    const transition = await this.repository.transition(jobId, ['running'], (latestJob) => ({
      ...latestJob,
      status: 'failed',
      finishedAt: new Date().toISOString(),
      exitCode: latestJob.exitCode ?? null,
      stderr: latestJob.stderr || `Unexpected OMX execution error: ${message}`,
      execution: {
        ...latestJob.execution,
        errorType: 'execution_error',
      },
    }));
    if (!transition.transitioned || !transition.job) return;
    this.logger.error(`Job ${jobId} failed after an unexpected execution error: ${message}`);
    if (notify) this.trackCompletionNotification(transition.job);
  }

  trackCompletionNotification(job: BridgeJob): void {
    const task = Promise.resolve()
      .then(async () => {
        await this.jobNotify.notifyJobComplete(job);
      })
      .catch((error) => {
        this.logger.warn(`Failed to send completion notification for ${job.id}: ${String(error)}`);
      });

    this.completionNotifications.set(job.id, task);
    void task.finally(() => {
      if (this.completionNotifications.get(job.id) === task) {
        this.completionNotifications.delete(job.id);
      }
    });
  }

  private async waitForCompletionNotifications(): Promise<void> {
    const notifications = [...this.completionNotifications.values()];
    if (notifications.length === 0) {
      return;
    }

    const timeoutMs = this.config.sigkillGraceMs + 2_000;
    let timeoutHandle: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.allSettled(notifications),
      new Promise<void>((resolve) => {
        timeoutHandle = setTimeout(resolve, timeoutMs);
      }),
    ]);
    clearTimeout(timeoutHandle);
  }

  private async waitForShutdownWork(
    work: Promise<unknown>,
    label: string,
  ): Promise<boolean> {
    const timeoutMs = this.config.sigkillGraceMs + 2_000;
    let timeoutHandle: NodeJS.Timeout | undefined;
    const settled = await Promise.race([
      work.then(
        () => true,
        (error) => {
          this.logger.warn(`${label} failed during shutdown: ${String(error)}`);
          return true;
        },
      ),
      new Promise<boolean>((resolve) => { timeoutHandle = setTimeout(() => resolve(false), timeoutMs); }),
    ]);
    clearTimeout(timeoutHandle);
    return settled;
  }

  private async releaseInstanceLockAfterShutdownWork(
    capturedWork: readonly Promise<unknown>[],
  ): Promise<void> {
    await Promise.allSettled(capturedWork);
    await this.waitForCompletionNotifications();
    await this.instanceLock?.release();
  }
}
