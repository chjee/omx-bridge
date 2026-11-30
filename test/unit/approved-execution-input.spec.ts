import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import {
  ApprovedExecutionInputError,
  prepareApprovedExecutionInput,
} from '../../src/jobs/approved-execution-input';
import type { ApprovedInputV1 } from '../../src/jobs/approved-input-contract';

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

async function identity(entry: string): Promise<string> {
  const stat = await fs.stat(entry, { bigint: true });
  return [stat.dev, stat.ino, stat.birthtimeNs].join(':');
}

async function fixture(): Promise<{
  root: string;
  cwd: string;
  input: ApprovedInputV1;
  metadata: Record<string, string>;
}> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'approved-execution-input-'));
  const cwd = path.join(root, 'project');
  const git = path.join(cwd, '.git');
  const docs = path.join(root, 'docs');
  await fs.mkdir(git, { recursive: true });
  await fs.mkdir(docs);
  const prdPath = path.join(docs, 'prd.md');
  const testSpecPath = path.join(docs, 'test.md');
  await fs.writeFile(prdPath, 'approved PRD');
  await fs.writeFile(testSpecPath, 'approved test spec');
  return {
    root,
    cwd,
    input: {
      version: 1,
      checkout: {
        root: await identity(cwd),
        gitMarker: await identity(git),
        gitDirectory: await identity(git),
      },
      documents: { prd: digest('approved PRD'), testSpec: digest('approved test spec') },
    },
    metadata: { prdPath, testSpecPath },
  };
}

describe('prepareApprovedExecutionInput', () => {
  const cleanup: string[] = [];
  afterEach(async () => {
    await Promise.all(cleanup.splice(0).map((entry) => fs.rm(entry, { recursive: true, force: true })));
  });

  it('pins the checkout and passes verified private document bytes to the runner prompt', async () => {
    const value = await fixture();
    cleanup.push(value.root);
    const prepared = await prepareApprovedExecutionInput({
      cwd: value.cwd, allowedCwdPrefixes: [value.root],
      prompt: `Implement work\nPRD: ${value.metadata.prdPath}\nTest spec: ${value.metadata.testSpecPath}`,
      approvedInput: value.input,
      metadata: value.metadata,
    });
    try {
      expect(await identity(prepared.cwd)).toBe(value.input.checkout.root);
      expect(prepared.prompt).not.toContain(value.metadata.prdPath);
      const prd = prepared.prompt.split('\n').find(line => line.startsWith('PRD: '))!.slice(5);
      const spec = prepared.prompt.split('\n').find(line => line.startsWith('Test spec: '))!.slice(11);
      expect(await fs.readFile(prd, 'utf8')).toBe('approved PRD');
      expect(await fs.readFile(spec, 'utf8')).toBe('approved test spec');
    } finally {
      await prepared.release();
    }
  });

  it('refuses a checkout replacement at the same canonical path before runner launch', async () => {
    const value = await fixture();
    cleanup.push(value.root);
    await fs.rename(value.cwd, `${value.cwd}-old`);
    await fs.mkdir(path.join(value.cwd, '.git'), { recursive: true });
    await expect(prepareApprovedExecutionInput({
      cwd: value.cwd, allowedCwdPrefixes: [value.root],
      prompt: `PRD: ${value.metadata.prdPath}\nTest spec: ${value.metadata.testSpecPath}`,
      approvedInput: value.input,
      metadata: value.metadata,
    })).rejects.toMatchObject({ code: 'approved_checkout_changed' });
  });

  it('keeps the opened checkout inode available after its public path is replaced', async () => {
    const value = await fixture();
    cleanup.push(value.root);
    await fs.writeFile(path.join(value.cwd, 'identity'), 'approved');
    const prepared = await prepareApprovedExecutionInput({
      cwd: value.cwd, allowedCwdPrefixes: [value.root],
      prompt: `PRD: ${value.metadata.prdPath}\nTest spec: ${value.metadata.testSpecPath}`,
      approvedInput: value.input,
      metadata: value.metadata,
    });
    try {
      await fs.rename(value.cwd, `${value.cwd}-old`);
      await fs.mkdir(path.join(value.cwd, '.git'), { recursive: true });
      await fs.writeFile(path.join(value.cwd, 'identity'), 'replacement');
      await expect(fs.readFile(path.join(prepared.cwd, 'identity'), 'utf8')).resolves.toBe('approved');
    } finally {
      await prepared.release();
    }
  });

  it('refuses restart preparation after source documents change instead of using replacement bytes', async () => {
    const value = await fixture();
    cleanup.push(value.root);
    const parameters = {
      cwd: value.cwd, allowedCwdPrefixes: [value.root],
      prompt: `PRD: ${value.metadata.prdPath}\nTest spec: ${value.metadata.testSpecPath}`,
      approvedInput: value.input,
      metadata: value.metadata,
    };
    const first = await prepareApprovedExecutionInput(parameters);
    await first.release();
    await fs.writeFile(value.metadata.prdPath, 'replacement after queueing');
    await expect(prepareApprovedExecutionInput(parameters)).rejects.toMatchObject({
      code: 'approved_document_invalid',
    });
  });

  it('refuses document replacement without publishing any runner input', async () => {
    const value = await fixture();
    cleanup.push(value.root);
    await fs.writeFile(value.metadata.prdPath, 'replacement');
    await expect(prepareApprovedExecutionInput({
      cwd: value.cwd, allowedCwdPrefixes: [value.root],
      prompt: `PRD: ${value.metadata.prdPath}\nTest spec: ${value.metadata.testSpecPath}`,
      approvedInput: value.input,
      metadata: value.metadata,
    })).rejects.toMatchObject({ code: 'approved_document_invalid' });
    expect(fsSync.existsSync(path.join(value.root, 'inputs'))).toBe(false);
  });

  it('refuses a symlink document source before accepting its digest', async () => {
    const value = await fixture();
    cleanup.push(value.root);
    const redirected = path.join(value.root, 'redirected-prd');
    await fs.writeFile(redirected, 'approved PRD');
    await fs.unlink(value.metadata.prdPath);
    await fs.symlink(redirected, value.metadata.prdPath);
    await expect(prepareApprovedExecutionInput({
      cwd: value.cwd, allowedCwdPrefixes: [value.root],
      prompt: `PRD: ${value.metadata.prdPath}\nTest spec: ${value.metadata.testSpecPath}`,
      approvedInput: value.input,
      metadata: value.metadata,
    })).rejects.toMatchObject({ code: 'approved_document_invalid' });
  });

  it('pins a linked-worktree gitdir through procfs for later git operations', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'approved-linked-worktree-'));
    cleanup.push(root);
    const base = path.join(root, 'base');
    const worktree = path.join(root, 'worktree');
    execFileSync('git', ['init', '-q', base]);
    execFileSync('git', ['-C', base, 'config', 'user.email', 'fixture@example.test']);
    execFileSync('git', ['-C', base, 'config', 'user.name', 'Fixture']);
    await fs.writeFile(path.join(base, 'seed'), 'seed');
    execFileSync('git', ['-C', base, 'add', 'seed']);
    execFileSync('git', ['-C', base, 'commit', '-qm', 'seed']);
    execFileSync('git', ['-C', base, 'worktree', 'add', '-q', '--detach', worktree, 'HEAD']);
    const marker = path.join(worktree, '.git');
    const markerText = await fs.readFile(marker, 'utf8');
    const gitDirectory = path.resolve(worktree, /^gitdir: (.+)$/.exec(markerText.trim())?.[1] ?? '');
    await fs.writeFile(marker, `gitdir: ${path.relative(worktree, gitDirectory)}\n`);
    const docs = path.join(root, 'docs');
    await fs.mkdir(docs);
    const prdPath = path.join(docs, 'prd');
    const testSpecPath = path.join(docs, 'test');
    await fs.writeFile(prdPath, 'linked prd');
    await fs.writeFile(testSpecPath, 'linked test');
    const prepared = await prepareApprovedExecutionInput({
      cwd: worktree, allowedCwdPrefixes: [root],
      prompt: `PRD: ${prdPath}\nTest spec: ${testSpecPath}`,
      approvedInput: {
        version: 1,
        checkout: {
          root: await identity(worktree),
          gitMarker: await identity(marker),
          gitDirectory: await identity(gitDirectory),
        },
        documents: { prd: digest('linked prd'), testSpec: digest('linked test') },
      },
      metadata: { prdPath, testSpecPath },
    });
    try {
      await fs.rename(worktree, `${worktree}-replacement-source`);
      await fs.mkdir(path.join(worktree, '.git'), { recursive: true });
      const topLevel = execFileSync('git', ['rev-parse', '--show-toplevel'], {
        cwd: prepared.cwd,
        env: { ...process.env, ...prepared.environment },
        encoding: 'utf8',
      }).trim();
      expect(topLevel).toBe(`${worktree}-replacement-source`);
      expect(prepared.environment.GIT_DIR).toContain(`/proc/${process.pid}/fd/`);
    } finally {
      await prepared.release();
    }
  });
});
