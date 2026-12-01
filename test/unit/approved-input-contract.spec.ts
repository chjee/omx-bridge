import { ConflictException, HttpException } from '@nestjs/common';
import { validate } from 'class-validator';
import { CreateJobDto } from '../../src/jobs/dto/create-job.dto';
import { JobsService } from '../../src/jobs/jobs.service';
import type { BridgeJob } from '../../src/jobs/job.types';

function approvedInput() {
  return {
    version: 1,
    checkout: {
      root: '11:12:13',
      gitMarker: '14:15:16',
      gitDirectory: '17:18:19',
    },
    documents: {
      prd: 'a'.repeat(64),
      testSpec: 'b'.repeat(64),
    },
  };
}

function input(overrides: Record<string, unknown> = {}) {
  const prdPath = '/workspace/project/.hearth/approved/prd.md';
  const testSpecPath = '/workspace/project/.hearth/approved/test-spec.md';
  return {
    prompt: `Implement approved work\nPRD: ${prdPath}\nTest spec: ${testSpecPath}`,
    cwd: '/tmp',
    requestId: 'hearth-1',
    source: 'channel',
    metadata: { broker: 'hearth', instance: 'john', pendingId: 'hearth-1', prdPath, testSpecPath },
    approvedInput: approvedInput(),
    ...overrides,
  };
}

function service(existing: BridgeJob[] = []) {
  const jobs = new Map(existing.map((job) => [job.id, job]));
  const repository = {
    listAll: jest.fn(async () => [...jobs.values()]),
    save: jest.fn(async (job: BridgeJob) => { jobs.set(job.id, job); return job; }),
  };
  const runner = { trigger: jest.fn() };
  const notify = {};
  const config = { maxActiveJobs: 10, allowedCwdPrefixes: ['/tmp'] };
  return { service: new JobsService(repository as never, runner as never, notify as never, config as never), repository, runner };
}

describe('approvedInput version 1', () => {
  it('rejects malformed protected input before it reaches the queue', async () => {
    const dto = Object.assign(new CreateJobDto(), input({ approvedInput: { version: 2 } }));
    expect((await validate(dto)).some((error) => error.property === 'approvedInput')).toBe(true);
  });

  it('rejects null protected input and protected input without a working directory', async () => {
    const nullDto = Object.assign(new CreateJobDto(), input({ approvedInput: null }));
    expect((await validate(nullDto)).some((error) => error.property === 'approvedInput')).toBe(true);
    const { service: jobs } = service();
    await expect(jobs.createJob(input({ cwd: undefined }) as never)).rejects.toBeInstanceOf(HttpException);
  });

  it.each([
    ['unknown root key', { ...approvedInput(), extra: true }],
    ['noncanonical checkout identity', { ...approvedInput(), checkout: { ...approvedInput().checkout, root: 'a:b:c' } }],
    ['unknown document key', { ...approvedInput(), documents: { ...approvedInput().documents, extra: true } }],
  ])('rejects protected input with %s', async (_label, value) => {
    const dto = Object.assign(new CreateJobDto(), input({ approvedInput: value }));
    expect((await validate(dto)).some((error) => error.property === 'approvedInput')).toBe(true);
  });

  it('accepts legacy input without approvedInput', async () => {
    const dto = Object.assign(new CreateJobDto(), { prompt: 'legacy work' });
    expect(await validate(dto)).toHaveLength(0);
  });

  it('rejects protected input whose prompt or metadata does not bind the approved paths', async () => {
    const { service: jobs } = service();
    await expect(jobs.createJob(input({ prompt: 'Implement without document references' }) as never))
      .rejects.toBeInstanceOf(HttpException);
    await expect(jobs.createJob(input({ metadata: { broker: 'hearth', pendingId: 'hearth-1' } }) as never))
      .rejects.toBeInstanceOf(HttpException);
    await expect(jobs.createJob(input({ prompt: `${input().prompt}\nPRD: /tmp/other.md` }) as never))
      .rejects.toBeInstanceOf(HttpException);
    await expect(jobs.createJob(input({ prompt: `${input().prompt}\nTest spec: /tmp/other.md` }) as never))
      .rejects.toBeInstanceOf(HttpException);
    await expect(jobs.createJob(input({ metadata: {
      broker: 'hearth', instance: 'john', pendingId: 'hearth-1',
      prdPath: '/tmp/a\nmalicious', testSpecPath: '/workspace/project/.hearth/approved/test-spec.md',
    } }) as never))
      .rejects.toBeInstanceOf(HttpException);
  });

  it('accepts equal document digests when the approved bytes happen to match', async () => {
    const digest = 'd'.repeat(64);
    const { service: jobs } = service();
    const job = await jobs.createJob(input({ approvedInput: { ...approvedInput(), documents: { prd: digest, testSpec: digest } } }) as never);
    expect(job.approvedInput?.documents).toEqual({ prd: digest, testSpec: digest });
  });

  it('persists approved input and includes it in idempotency matching', async () => {
    const { service: jobs, repository, runner } = service();
    const first = await jobs.createJob(input() as never);
    const second = await jobs.createJob(input() as never);
    expect(first.approvedInput).toEqual(approvedInput());
    expect(second).toBe(first);
    expect(repository.save).toHaveBeenCalledTimes(1);
    expect(runner.trigger).toHaveBeenCalledTimes(1);
    await expect(jobs.createJob(input({ approvedInput: { ...approvedInput(), documents: { prd: 'c'.repeat(64), testSpec: 'b'.repeat(64) } } }) as never))
      .rejects.toBeInstanceOf(ConflictException);
  });
});
