import fs from 'node:fs/promises';
import path from 'node:path';
import { ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import {
  DEFAULT_REQUEST_BODY_LIMIT,
} from '../src/config/bridge-config';
import { computeCallbackSignature } from '../src/jobs/callback-signature';
import { JobNotifyService } from '../src/jobs/job-notify.service';
import { JobRunnerService } from '../src/jobs/job-runner.service';
import { createTempDir } from './helpers';

describe('Jobs HTTP auth and media type guards (e2e)', () => {
  let app: NestExpressApplication;
  const initialSessionsDirectory = process.env.BRIDGE_TMUX_SESSIONS_DIR;

  async function createQueuedJob(prompt = 'callback target'): Promise<string> {
    const response = await request(app.getHttpServer())
      .post('/jobs')
      .set('Authorization', 'Bearer test-api-token')
      .send({ prompt })
      .expect(202);
    return response.body.jobId as string;
  }

  function signedCallbackBody(jobId: string): {
    bodyText: string;
    signature: string;
  } {
    const bodyText = JSON.stringify({
      status: 'succeeded',
      stdout: 'callback result',
      exitCode: 0,
    });
    return {
      bodyText,
      signature: computeCallbackSignature(jobId, bodyText, 'test-callback-secret'),
    };
  }

  beforeEach(async () => {
    process.env.BRIDGE_JOBS_DIR = await createTempDir('bridge-http-auth');
    process.env.BRIDGE_TMUX_SESSIONS_DIR = await createTempDir('bridge-http-auth-sessions');
    process.env.BRIDGE_API_TOKEN = 'test-api-token';
    process.env.BRIDGE_CALLBACK_SECRET = 'test-callback-secret';

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(JobRunnerService)
      .useValue({
        trigger: jest.fn(),
        activeJobIds: () => new Set<string>(),
        cancel: jest.fn(),
        trackCompletionNotification: jest.fn(),
      })
      .overrideProvider(JobNotifyService)
      .useValue({ notifyJobComplete: jest.fn() })
      .compile();

    app = moduleRef.createNestApplication<NestExpressApplication>({
      bodyParser: false,
      rawBody: true,
    });
    app.useBodyParser('json', { limit: DEFAULT_REQUEST_BODY_LIMIT });
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    await app.init();
  });

  afterEach(async () => {
    await app.close();
    if (initialSessionsDirectory === undefined) delete process.env.BRIDGE_TMUX_SESSIONS_DIR;
    else process.env.BRIDGE_TMUX_SESSIONS_DIR = initialSessionsDirectory;
    delete process.env.BRIDGE_JOBS_DIR;
    delete process.env.BRIDGE_API_TOKEN;
    delete process.env.BRIDGE_CALLBACK_SECRET;
  });

  it('rejects job creation without the bridge API token', async () => {
    await request(app.getHttpServer())
      .post('/jobs')
      .send({ prompt: 'blocked' })
      .expect(401);
  });

  it('does not accept a callback HMAC as API bearer authentication', async () => {
    await request(app.getHttpServer())
      .post('/jobs')
      .set('Authorization', 'Bearer test-callback-secret')
      .send({ prompt: 'blocked' })
      .expect(401);
  });

  it('accepts authenticated JSON job creation', async () => {
    await request(app.getHttpServer())
      .post('/jobs')
      .set('Authorization', 'Bearer test-api-token')
      .send({ prompt: 'accepted' })
      .expect(202);
  });

  it('keeps ordinary job listing an array when reconciliation headers are absent', async () => {
    const jobId = await createQueuedJob('ordinary list job');

    const response = await request(app.getHttpServer())
      .get('/jobs')
      .set('Authorization', 'Bearer test-api-token')
      .expect(200);

    expect(Array.isArray(response.body)).toBe(true);
    expect(response.body.map((job: { id: string }) => job.id)).toContain(jobId);
  });

  it('requires bearer authentication for request reconciliation', async () => {
    await request(app.getHttpServer())
      .get('/jobs')
      .set('X-Omx-Reconcile-Request-Id', 'reconcile-auth')
      .expect(401);
  });

  it('returns present for an authenticated matching request ID and source', async () => {
    await request(app.getHttpServer())
      .post('/jobs')
      .set('Authorization', 'Bearer test-api-token')
      .send({ prompt: 'reconcile existing', requestId: 'reconcile-present', source: 'dispatch' })
      .expect(202);

    const response = await request(app.getHttpServer())
      .get('/jobs')
      .set('Authorization', 'Bearer test-api-token')
      .set('X-Omx-Reconcile-Request-Id', 'reconcile-present')
      .set('X-Omx-Reconcile-Source', 'dispatch')
      .expect(200);

    expect(response.body).toEqual({
      version: 1,
      requestId: 'reconcile-present',
      source: 'dispatch',
      state: 'present',
    });
  });

  it('rejects every source for a request ID with contradictory persisted evidence', async () => {
    const server = app.getHttpServer();
    const auth = 'Bearer test-api-token';
    const root = process.env.BRIDGE_JOBS_DIR!;
    const input = { requestId: 'conflicted', prompt: 'same work' };
    const submit = (payload: typeof input & { source?: string }) =>
      request(server).post('/jobs').set('Authorization', auth).send(payload);
    // Even an earlier healthy match must not hide a later conflicting record.
    await submit({ ...input, source: 'channel' }).expect(202);
    const initial = await submit(input).expect(202);
    const file = path.join(root, initial.body.jobId + '.json');
    const saved = JSON.parse(await fs.readFile(file, 'utf8'));
    expect(saved.requestFingerprint).toMatch(/^[0-9a-f]{64}$/);
    const changed = JSON.stringify({ ...saved, source: 'dispatch' });
    await fs.writeFile(file, changed);
    const before = await fs.stat(file, { bigint: true });
    const entries = (await fs.readdir(root)).sort();
    const runner = app.get(JobRunnerService);
    (runner.trigger as jest.Mock).mockClear();

    const attempts = await Promise.all([submit({ ...input, source: 'dispatch' }), submit(input),
      submit({ ...input, source: 'channel' })]);
    expect(attempts.map(attempt => attempt.status)).toEqual([409, 409, 409]);
    for (const attempt of attempts) expect(attempt.body).not.toHaveProperty('jobId');
    expect(runner.trigger).not.toHaveBeenCalled();
    expect((await fs.readdir(root)).sort()).toEqual(entries);
    expect(await fs.readFile(file, 'utf8')).toBe(changed);
    expect((await fs.stat(file, { bigint: true })).mtimeNs).toBe(before.mtimeNs);
    for (const source of [undefined, 'dispatch']) {
      const lookup = request(server).get('/jobs').set('Authorization', auth)
        .set('X-Omx-Reconcile-Request-Id', input.requestId);
      if (source) lookup.set('X-Omx-Reconcile-Source', source);
      expect((await lookup.expect(200)).body.state).toBe('unknown');
    }

    const other = await submit({ ...input, requestId: 'unrelated' }).expect(202);
    await request(server).get('/jobs/' + other.body.jobId).set('Authorization', auth).expect(200);
  });

  it('deduplicates a healthy request ID independently in the default and dispatch sources', async () => {
    const server = app.getHttpServer();
    const input = { requestId: 'shared-healthy', prompt: 'same work' };
    const named = { ...input, source: 'dispatch' };
    const submit = (payload: typeof input) =>
      request(server).post('/jobs').set('Authorization', 'Bearer test-api-token').send(payload);
    const first = await submit(input).expect(202);
    const second = await submit(named).expect(202);
    expect(second.body.jobId).not.toBe(first.body.jobId);
    expect((await submit(input).expect(202)).body.jobId).toBe(first.body.jobId);
    expect((await submit(named).expect(202)).body.jobId).toBe(second.body.jobId);
    await submit({ ...named, prompt: 'different work' }).expect(409);
    expect(app.get(JobRunnerService).trigger).toHaveBeenCalledTimes(2);
  });

  it('returns absent only from the authenticated unfiltered reconciliation view', async () => {
    const response = await request(app.getHttpServer())
      .get('/jobs')
      .set('Authorization', 'Bearer test-api-token')
      .set('X-Omx-Reconcile-Request-Id', 'reconcile-absent')
      .set('X-Omx-Reconcile-Source', 'openclaw')
      .expect(200);

    expect(response.body).toEqual({
      version: 1,
      requestId: 'reconcile-absent',
      source: 'openclaw',
      state: 'absent',
    });
  });

  it('rejects filtered reconciliation requests', async () => {
    await request(app.getHttpServer())
      .get('/jobs?status=queued')
      .set('Authorization', 'Bearer test-api-token')
      .set('X-Omx-Reconcile-Request-Id', 'reconcile-filtered')
      .expect(400);
  });

  it('normalizes a synapse reconciliation source to channel', async () => {
    const response = await request(app.getHttpServer())
      .get('/jobs')
      .set('Authorization', 'Bearer test-api-token')
      .set('X-Omx-Reconcile-Request-Id', 'reconcile-synapse')
      .set('X-Omx-Reconcile-Source', 'synapse')
      .expect(200);

    expect(response.body).toEqual({
      version: 1,
      requestId: 'reconcile-synapse',
      source: 'channel',
      state: 'absent',
    });
  });

  it('keeps default and named sources distinct without mutating the queue', async () => {
    const server = app.getHttpServer();
    const auth = 'Bearer test-api-token';
    const id = 'shared-key';
    await request(server).post('/jobs').set('Authorization', auth)
      .send({ prompt: 'default source', requestId: id }).expect(202);
    await request(server).post('/jobs').set('Authorization', auth)
      .send({ prompt: 'legacy source', requestId: id, source: 'synapse' }).expect(202);
    const before = await request(server).get('/jobs').set('Authorization', auth).expect(200);
    const runner = app.get(JobRunnerService);
    (runner.trigger as jest.Mock).mockClear();
    for (const [header, canonical, state] of [
      [undefined, null, 'present'], ['channel', 'channel', 'present'],
      ['synapse', 'channel', 'present'], ['dispatch', 'dispatch', 'absent'],
    ] as const) {
      const lookup = request(server).get('/jobs').set('Authorization', auth).set('X-Omx-Reconcile-Request-Id', id);
      if (header) lookup.set('X-Omx-Reconcile-Source', header);
      const result = await lookup.expect(200);
      expect(result.body).toEqual({ version: 1, requestId: id, source: canonical, state });
    }
    expect((await request(server).get('/jobs?status=queued').set('Authorization', auth).expect(200)).body)
      .toEqual(before.body);
    expect(runner.trigger).not.toHaveBeenCalled();
    expect(runner.cancel).not.toHaveBeenCalled();
  });

  it('rejects ambiguous or invalid opt-in headers', async () => {
    const lookup = () => request(app.getHttpServer()).get('/jobs').set('Authorization', 'Bearer test-api-token');
    await lookup().set('X-Omx-Reconcile-Source', 'channel').expect(400);
    await lookup().set('X-Omx-Reconcile-Request-Id', '').expect(400);
    await lookup().set('X-Omx-Reconcile-Request-Id', 'x'.repeat(201)).expect(400);
    await lookup().set('X-Omx-Reconcile-Request-Id', 'req').set('X-Omx-Reconcile-Source', 'unrecognized').expect(400);
    await lookup().set({ 'X-Omx-Reconcile-Request-Id': ['one', 'two'] }).expect(400);
  });

  it('rejects urlencoded job creation even when authenticated', async () => {
    await request(app.getHttpServer())
      .post('/jobs')
      .set('Authorization', 'Bearer test-api-token')
      .type('form')
      .send({ prompt: 'csrf shaped form' })
      .expect(415);
  });

  it('rejects a cwd outside the configured allowed prefixes', async () => {
    const forbiddenCwd = await createTempDir('bridge-forbidden-cwd');

    await request(app.getHttpServer())
      .post('/jobs')
      .set('Authorization', 'Bearer test-api-token')
      .send({ prompt: 'blocked cwd', cwd: forbiddenCwd })
      .expect(400);
  });

  it('accepts signed JSON callbacks using the raw request body bytes', async () => {
    const jobId = await createQueuedJob();
    const { bodyText, signature } = signedCallbackBody(jobId);

    const response = await request(app.getHttpServer())
      .post(`/jobs/${jobId}/callback`)
      .set('Content-Type', 'application/json')
      .set('X-Callback-Signature', signature)
      .send(bodyText)
      .expect(201);

    expect(response.body).toMatchObject({
      id: jobId,
      status: 'succeeded',
      stdout: 'callback result',
      exitCode: 0,
    });
  });

  it('rejects JSON callbacks without a signature', async () => {
    const jobId = await createQueuedJob();
    const { bodyText } = signedCallbackBody(jobId);

    await request(app.getHttpServer())
      .post(`/jobs/${jobId}/callback`)
      .set('Content-Type', 'application/json')
      .send(bodyText)
      .expect(401);
  });

  it('does not accept API bearer authentication in place of a callback HMAC', async () => {
    const jobId = await createQueuedJob();
    const { bodyText } = signedCallbackBody(jobId);

    await request(app.getHttpServer())
      .post(`/jobs/${jobId}/callback`)
      .set('Authorization', 'Bearer test-api-token')
      .set('Content-Type', 'application/json')
      .send(bodyText)
      .expect(401);
  });

  it('rejects JSON callbacks with an invalid signature', async () => {
    const jobId = await createQueuedJob();
    const { bodyText } = signedCallbackBody(jobId);

    await request(app.getHttpServer())
      .post(`/jobs/${jobId}/callback`)
      .set('Content-Type', 'application/json')
      .set('X-Callback-Signature', 'sha256=bad')
      .send(bodyText)
      .expect(401);
  });

  it('rejects urlencoded callbacks before signature verification', async () => {
    const jobId = await createQueuedJob();
    const { bodyText, signature } = signedCallbackBody(jobId);

    await request(app.getHttpServer())
      .post(`/jobs/${jobId}/callback`)
      .set('X-Callback-Signature', signature)
      .type('form')
      .send({ payload: bodyText })
      .expect(415);
  });
});
