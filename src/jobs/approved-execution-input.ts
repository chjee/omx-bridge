import { createHash } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import fs, { type FileHandle } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { approvedInputDocumentRefsAreBound, isApprovedInputV1, type ApprovedInputV1 } from './approved-input-contract';
import { resolveAllowedExecutionCwd } from './cwd-boundary';

const MAX_DOCUMENT_BYTES = 1024 * 1024;
const MAX_GIT_MARKER_BYTES = 4096;
const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

export interface ApprovedExecutionInput {
  cwd: string;
  environment: NodeJS.ProcessEnv;
  prompt: string;
  release(): Promise<void>;
}

type FailureCode = 'approved_input_unsupported' | 'approved_checkout_changed' |
  'approved_document_invalid' | 'approved_prompt_invalid' | 'approved_runtime_unsupported';

export class ApprovedExecutionInputError extends Error {
  constructor(readonly code: FailureCode) { super(code); }
}

interface Parameters {
  cwd: string;
  prompt: string;
  approvedInput: ApprovedInputV1;
  metadata?: Record<string, unknown>;
  allowedCwdPrefixes: readonly string[];
}

function identity(stat: BigIntStats): string {
  return [stat.dev, stat.ino, stat.birthtimeNs].join(':');
}

function procPath(handle: FileHandle): string {
  return `/proc/${process.pid}/fd/${handle.fd}`;
}

async function readBounded(handle: FileHandle, stat: BigIntStats, max: number): Promise<Buffer> {
  if (!stat.isFile() || stat.size > BigInt(max)) throw new Error('invalid file size or type');
  const bytes = Buffer.alloc(Number(stat.size));
  let offset = 0;
  while (offset < bytes.length) {
    const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
    if (!bytesRead) throw new Error('file shortened during read');
    offset += bytesRead;
  }
  if ((await handle.stat({ bigint: true })).size !== stat.size) throw new Error('file size changed');
  return bytes;
}

async function readVerifiedBytes(source: string, expected: string): Promise<Buffer> {
  const handle = await fs.open(source, READ_FLAGS);
  try {
    const bytes = await readBounded(handle, await handle.stat({ bigint: true }), MAX_DOCUMENT_BYTES);
    if (createHash('sha256').update(bytes).digest('hex') !== expected) throw new Error('digest mismatch');
    return bytes;
  } finally {
    await handle.close();
  }
}

// Unlink before writing sensitive bytes. Publish a read-only descriptor to the
// same inode, never a pathname the worker must look up again.
async function anonymousDocument(bytes: Buffer): Promise<FileHandle> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'omx-approved-'));
  const file = path.join(directory, 'input');
  let writer: FileHandle | undefined;
  try {
    writer = await fs.open(file, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL, 0o400);
    await fs.unlink(file);
    await writer.writeFile(bytes);
    return await fs.open(procPath(writer), 'r');
  } finally {
    await writer?.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
}

export async function prepareApprovedExecutionInput(parameters: Parameters): Promise<ApprovedExecutionInput> {
  if (process.platform !== 'linux') throw new ApprovedExecutionInputError('approved_runtime_unsupported');
  const input = parameters.approvedInput;
  if (!isApprovedInputV1(input)) throw new ApprovedExecutionInputError('approved_input_unsupported');
  const metadata = parameters.metadata;
  if (!approvedInputDocumentRefsAreBound(parameters.prompt, metadata) ||
      typeof metadata?.prdPath !== 'string' || typeof metadata.testSpecPath !== 'string') {
    throw new ApprovedExecutionInputError('approved_prompt_invalid');
  }

  const handles: FileHandle[] = [];
  const keep = (handle: FileHandle) => { handles.push(handle); return handle; };
  const release = async () => { await Promise.all(handles.splice(0).map(handle => handle.close())); };
  let failure: FailureCode = 'approved_runtime_unsupported';
  try {
    await fs.access('/proc/self/fd');
    failure = 'approved_checkout_changed';
    const root = keep(await fs.open(parameters.cwd, READ_FLAGS | constants.O_DIRECTORY));
    const cwd = procPath(root);
    await resolveAllowedExecutionCwd(cwd, parameters.allowedCwdPrefixes);
    const marker = keep(await fs.open(cwd + '/.git', READ_FLAGS));
    const markerStat = await marker.stat({ bigint: true });
    let gitDirectory = marker;
    if (markerStat.isFile()) {
      const text = (await readBounded(marker, markerStat, MAX_GIT_MARKER_BYTES)).toString('utf8').trim();
      const match = /^gitdir: (.+)$/.exec(text);
      if (!match) throw new Error('invalid worktree marker');
      // Resolve .. in the kernel, relative to the pinned checkout inode.
      const gitPath = path.isAbsolute(match[1]) ? match[1] : cwd + '/' + match[1];
      gitDirectory = keep(await fs.open(gitPath, READ_FLAGS | constants.O_DIRECTORY));
    } else if (!markerStat.isDirectory()) {
      throw new Error('invalid git marker');
    }
    if (input.checkout.root !== identity(await root.stat({ bigint: true })) ||
        input.checkout.gitMarker !== identity(markerStat) ||
        input.checkout.gitDirectory !== identity(await gitDirectory.stat({ bigint: true }))) {
      throw new Error('checkout identity mismatch');
    }

    failure = 'approved_document_invalid';
    const prdBytes = await readVerifiedBytes(metadata.prdPath, input.documents.prd);
    const specBytes = await readVerifiedBytes(metadata.testSpecPath, input.documents.testSpec);
    failure = 'approved_runtime_unsupported';
    const prd = keep(await anonymousDocument(prdBytes));
    const spec = keep(await anonymousDocument(specBytes));
    const prompt = parameters.prompt.split('\n').map(line => {
      if (line === 'PRD: ' + metadata.prdPath) return 'PRD: ' + procPath(prd);
      if (line === 'Test spec: ' + metadata.testSpecPath) return 'Test spec: ' + procPath(spec);
      return line;
    }).join('\n');
    return { cwd, prompt, environment: { GIT_DIR: procPath(gitDirectory), GIT_WORK_TREE: cwd }, release };
  } catch {
    await release();
    throw new ApprovedExecutionInputError(failure);
  }
}
