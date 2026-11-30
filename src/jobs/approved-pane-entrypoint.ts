import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { prepareApprovedExecutionInput, ApprovedExecutionInputError } from './approved-execution-input';
import type { ApprovedInputV1 } from './approved-input-contract';

interface PaneInput {
  allowedCwdPrefixes: string[];
  envNames: string[];
  prompt: string;
  metadata: Record<string, unknown>;
  approvedInput: ApprovedInputV1;
}

async function run(): Promise<number> {
  const [file, command, ...args] = process.argv.slice(2);
  const input: PaneInput = JSON.parse(await readFile(file, 'utf8'));
  const pinned = await prepareApprovedExecutionInput({
    cwd: '.', prompt: input.prompt, approvedInput: input.approvedInput,
    metadata: input.metadata, allowedCwdPrefixes: input.allowedCwdPrefixes,
  });
  try {
    const env: NodeJS.ProcessEnv = {};
    for (const name of input.envNames) {
      if (process.env[name] !== undefined) env[name] = process.env[name];
    }
    return await new Promise<number>((resolve, reject) => {
      const child = spawn(command, args, {
        cwd: pinned.cwd, env: { ...env, ...pinned.environment }, stdio: ['pipe', 'inherit', 'inherit'],
      });
      child.once('error', reject);
      let writeFailed = false;
      child.once('close', code => resolve(writeFailed ? 1 : (code ?? 1)));
      child.stdin.on('error', () => { writeFailed = true; });
      child.stdin.end(pinned.prompt);
    });
  } finally {
    await pinned.release();
  }
}

void run().then(code => { process.exitCode = code; }).catch((error: unknown) => {
  const reason = error instanceof ApprovedExecutionInputError ? error.code : 'approved_runtime_unsupported';
  process.stderr.write(`Approved execution input rejected: ${reason}\n`);
  process.exitCode = 64;
});
