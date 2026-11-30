// Run after npm run build. Uses an isolated loopback bridge, real tmux server,
// fake OMX executable, and temporary files only. No provider credentials.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const main = process.env.TEST_BRIDGE_MAIN || fileURLToPath(new URL('../dist/main.js', import.meta.url));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
function identity(file) {
  const { dev, ino, birthtimeNs } = fs.statSync(file, { bigint: true });
  return [dev, ino, birthtimeNs].join(':');
}

async function until(read, description) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    await sleep(30);
  }
  throw new Error('timed out: ' + description);
}

async function freePort() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

function writeCheckout(cwd, label, contents) {
  fs.mkdirSync(cwd);
  const git = spawnSync('git', ['init', '-q', cwd]);
  assert.equal(git.status, 0);
  fs.writeFileSync(path.join(cwd, 'label'), label);
  fs.writeFileSync(path.join(cwd, 'identity'), contents);
}

function makeCase(root, workspace, label, executionMode) {
  const cwd = path.join(workspace, label);
  writeCheckout(cwd, label, 'original');
  const prdPath = path.join(root, label + '.prd');
  const testSpecPath = path.join(root, label + '.spec');
  const docs = ['approved requirement: ' + label + '\n', 'approved test: ' + label + '\n'];
  fs.writeFileSync(prdPath, docs[0]);
  fs.writeFileSync(testSpecPath, docs[1]);
  const checkout = { root: identity(cwd), gitMarker: identity(path.join(cwd, '.git')), gitDirectory: identity(path.join(cwd, '.git')) };
  const requestId = randomUUID();
  const payload = {
    prompt: ['Implement and verify the approved Hearth handoff.', 'PRD: ' + prdPath, 'Test spec: ' + testSpecPath, '', 'local test'].join('\n'),
    cwd, executionMode, requestId, originRoutingKey: 'telegram:direct:1',
    metadata: { broker: 'hearth', instance: 'fixture', pendingId: requestId, prdPath, testSpecPath },
    approvedInput: { version: 1, checkout, documents: { prd: digest(docs[0]), testSpec: digest(docs[1]) } },
  };
  return { label, payload, docs, checkout, cwd };
}

// The stub records its entry separately from output, so "failed" cannot hide
// a launch using the wrong checkout. Read the referenced bytes only after release.
function fixtureExecutable(root) {
  const file = path.join(root, 'omx-fixture');
  fs.writeFileSync(file, `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const root = ${JSON.stringify(root)};
const label = fs.readFileSync('label', 'utf8');
const flag = name => path.join(root, label + '.' + name);
fs.writeFileSync(flag('entered'), '');
const end = Date.now() + 20000;
while ((label === 'blocker' || label.startsWith('consume')) && !fs.existsSync(flag('release'))) {
  if (Date.now() > end) process.exit(90);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
}
if (label !== 'blocker') {
  const prompt = fs.readFileSync(0, 'utf8');
  const docs = prompt.split('\\n').filter(line => /^(PRD|Test spec): /.test(line)).map(line => fs.readFileSync(line.slice(line.indexOf(': ') + 2), 'utf8'));
  const {dev,ino,birthtimeNs} = fs.statSync('.', {bigint:true});
  fs.writeFileSync(flag('read'), JSON.stringify({docs, identity:fs.readFileSync('identity', 'utf8'), cwd:[dev,ino,birthtimeNs].join(':')}));
}
`, {mode: 0o700});
  return file;
}

for (const restart of [false, true]) {
  test(restart ? 'restored queue preserves approved inputs' : 'live queue preserves approved inputs', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'approved-queue-'));
    const workspace = path.join(root, 'work');
    fs.mkdirSync(workspace);
    const control = path.join(workspace, 'blocker');
    writeCheckout(control, 'blocker', 'control');
    const executable = fixtureExecutable(root);
    const socket = path.join(root, 'tmux.sock');
    const tmux = path.join(root, 'private-tmux');
    fs.writeFileSync(tmux, '#!/bin/sh\nexec tmux -S "' + socket + '" "$@"\n', {mode:0o700});
    const port = await freePort();
    const token = randomUUID();
    const base = 'http://127.0.0.1:' + port;
    const env = { HOME:root, PATH:process.env.PATH, PORT:String(port), BRIDGE_HOST:'127.0.0.1',
      BRIDGE_API_TOKEN:token, BRIDGE_CALLBACK_SECRET:randomUUID(), OMX_COMMAND:executable, TMUX_COMMAND:tmux,
      BRIDGE_ALLOWED_CWD_PREFIXES:workspace, BRIDGE_MAX_CONCURRENCY:'1', BRIDGE_JOBS_DIR:path.join(root,'jobs'),
      BRIDGE_TMUX_SESSIONS_DIR:path.join(root,'sessions'), BRIDGE_JOB_POLL_INTERVAL_MS:'50', BRIDGE_JOB_TIMEOUT_MS:'30000',
    };
    const headers = {authorization:'Bearer ' + token, 'content-type':'application/json'};
    const get = async route => (await fetch(base + route, {headers})).json();
    const post = async payload => {
      const res = await fetch(base + '/jobs', {method:'POST', headers, body:JSON.stringify(payload)});
      assert.equal(res.status, 202, await res.clone().text());
      return (await res.json()).jobId;
    };
    let bridge;
    async function start() {
      bridge = spawn(process.execPath, [main], {env, cwd:root, stdio:'ignore'});
      await until(async () => (await fetch(base+'/jobs/stats', {headers}).catch(() => null))?.ok, 'startup');
    }
    async function stop() {
      if (!bridge || bridge.exitCode !== null || bridge.signalCode) return;
      const exited = once(bridge, 'exit');
      bridge.kill('SIGTERM');
      await exited;
    }
    t.after(async () => {
      fs.writeFileSync(path.join(root, 'blocker.release'), '');
      await stop();
      if (fs.existsSync(socket)) spawnSync('tmux', ['-S',socket,'kill-server']);
      fs.rmSync(root, {recursive:true,force:true});
    });
    await start();
    await post({prompt:'hold the only slot',cwd:control});
    await until(() => fs.existsSync(path.join(root,'blocker.entered')), 'control runner');
    const cases = [];
    for (const mode of ['exec','tmux']) {
      for (const fault of ['healthy','document','checkout','consume']) {
        const c = makeCase(root, workspace, fault+'-'+mode, mode);
        const id = await post(c.payload);
        const queued = await get('/jobs/'+id);
        assert.equal(queued.status,'queued');
        assert.deepEqual(queued.approvedInput,c.payload.approvedInput);
        cases.push({...c, fault, id});
      }
    }
    const first = cases[0];
    assert.equal(await post(first.payload), first.id, 'identical replay must reuse the job');
    const invalid = [
      [409, { ...first.payload.approvedInput, documents: { ...first.payload.approvedInput.documents, prd: '0'.repeat(64) } }],
      [400, { ...first.payload.approvedInput, version: 2 }],
      [400, { version: 1, checkout: first.checkout }],
      [400, null],
    ];
    for (const [status, approvedInput] of invalid) {
      const rejected = await fetch(base + '/jobs', {
        method: 'POST', headers, body: JSON.stringify({ ...first.payload, approvedInput }),
      });
      assert.equal(rejected.status, status, await rejected.text());
    }
    assert.equal((await get('/jobs')).length, 1 + cases.length);
    if (restart) await stop();
    for (const c of cases) {
      if (c.fault === 'document') fs.writeFileSync(c.payload.metadata.testSpecPath, 'wrong bytes');
      if (c.fault === 'checkout') {
        fs.renameSync(c.cwd, c.cwd+'-old');
        writeCheckout(c.cwd,c.label,'wrong checkout');
      }
    }
    if (restart) await start();
    else fs.writeFileSync(path.join(root,'blocker.release'), '');
    for (const c of cases) {
      if (c.fault === 'consume') {
        await until(() => fs.existsSync(path.join(root,c.label+'.entered')), c.label+' entered');
        fs.renameSync(c.cwd,c.cwd+'-old');
        writeCheckout(c.cwd,c.label,'late replacement');
        fs.writeFileSync(c.payload.metadata.prdPath, 'late document replacement');
        fs.writeFileSync(path.join(root,c.label+'.release'), '');
      }
      const job = await until(async () => {
        const row = await get('/jobs/'+c.id);
        return ['succeeded','failed','cancelled'].includes(row.status) && row;
      }, c.label+' terminal');
      if (['checkout','document'].includes(c.fault)) {
        assert.equal(job.status,'failed', c.label);
        const reason = c.fault === 'document' ? 'approved_document_invalid' : 'approved_checkout_changed';
        assert.ok(job.stderr.includes(reason), c.label + ' must persist ' + reason + ': ' + job.stderr);
        assert.equal(fs.existsSync(path.join(root,c.label+'.entered')),false, c.label+' must never execute');
      } else {
        assert.equal(job.status,'succeeded', c.label+' '+job.stderr);
        const actual = JSON.parse(fs.readFileSync(path.join(root,c.label+'.read')));
        assert.deepEqual(actual,{docs:c.docs,identity:'original',cwd:c.checkout.root},c.label);
      }
    }
    t.diagnostic('exec/tmux each: healthy and post-launch replacement read both approved byte strings and original cwd; queued document/checkout replacements launched 0 runners');
  });
}
