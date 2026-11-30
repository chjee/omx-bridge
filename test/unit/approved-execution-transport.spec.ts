import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { BridgeConfig } from '../../src/config/bridge-config';
import { OmxExecService } from '../../src/jobs/omx-exec.service';
import type { ApprovedInputV1 } from '../../src/jobs/approved-input-contract';

test('exec releases all pinned inputs on synchronous spawn failure', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-spawn-failure-'));
  try {
    await fs.mkdir(path.join(root, '.git'));
    const statId = async (file: string) => {
      const stat = await fs.stat(file, { bigint: true });
      return [stat.dev, stat.ino, stat.birthtimeNs].join(':');
    };
    const metadata = { prdPath: path.join(root, 'prd'), testSpecPath: path.join(root, 'spec') };
    for (const file of Object.values(metadata)) await fs.writeFile(file, 'approved');
    const digest = createHash('sha256').update('approved').digest('hex');
    const gitDirectory = await statId(path.join(root, '.git'));
    const approvedInput: ApprovedInputV1 = {
      version: 1, checkout: { root: await statId(root), gitMarker: gitDirectory, gitDirectory },
      documents: { prd: digest, testSpec: digest },
    };
    const config = { omxCommand: 'omx', allowedCwdPrefixes: [root], omxEnvAllowlist: [] } as unknown as BridgeConfig;
    let pinnedCwd: string | undefined;
    const service = new OmxExecService(config, (_command, _args, options) => {
      pinnedCwd = String(options?.cwd);
      throw new Error('fixture spawn failure');
    });
    const prompt = `PRD: ${metadata.prdPath}\nTest spec: ${metadata.testSpecPath}`;
    await expect(service.execute(prompt, { cwd: root, metadata, approvedInput })).rejects.toThrow('fixture spawn failure');
    expect(pinnedCwd).toMatch(/^\/proc\/\d+\/fd\/\d+$/);
    await expect(fs.stat(pinnedCwd!)).rejects.toHaveProperty('code', 'ENOENT');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
