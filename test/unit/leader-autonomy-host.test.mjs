import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { generateKeyPairSync, sign } from 'node:crypto';
import { cleanup, world } from './leader-job-cli-helpers.mjs';
import { actorFromMain, readHost, ownerDocument, pendingTickets } from '../../scripts/leader/autonomy-host.mjs';

test.after(cleanup);
const json = (file, data) => fs.writeFileSync(file, JSON.stringify(data));
function fixture() {
  const w = world();
  const root = path.join(w.root, 'leader', 'autonomy');
  fs.mkdirSync(root, { recursive: true });
  const live = { terminal: 'terminal-1', state: 'live', projectId: 'test', ownerKey: 'project:test',
    workspacePath: w.root, ompSessionId: 'current', pid: process.ppid, shellPid: process.ppid };
  const now = Date.now();
  const snapshot = { schema: 1, pid: process.pid, observedAt: now, leaders: [live] };
  const run = { schema: 1, terminalSessionId: live.terminal, ompSessionId: 'current', pid: live.pid,
    state: 'running', updatedAt: now, cwd: w.root };
  const runFile = path.join(w.runs, 'terminal-1.json');
  json(runFile, run);
  json(path.join(root, 'main.json'), snapshot);
  json(path.join(w.config, 'leader-terminals.json'), { leaders: ['terminal-1'], workers: {} });
  return { w, root, live, snapshot, runFile, run, now };
}

test('Main, OS process parent, project and current run bind the caller independently of the terminal hint', () => {
  const { w, root, snapshot, live, runFile, run, now } = fixture();
  const auth = () => actorFromMain(root, w.env, now);
  assert.deepEqual(auth().actor, { terminal: 'terminal-1', ompSessionId: 'current', projectId: 'test' });
  assert.throws(() => readHost(root, now + 90_001));
  assert.throws(() => readHost(root, now - 1));
  for (const patch of [{ ompSessionId: 'reused' }, { pid: process.pid }, { state: 'ended' }, { cwd: w.jobs }]) {
    json(runFile, { ...run, ...patch });
    assert.throws(auth);
  }
  json(runFile, run);
  for (const patch of [{ ownerKey: 'project:other' }, { state: 'unknown' }, { shellPid: process.pid }]) {
    json(path.join(root, 'main.json'), { ...snapshot, leaders: [{ ...live, ...patch }] });
    assert.throws(auth);
  }
  json(path.join(root, 'main.json'), snapshot);
  json(path.join(w.config, 'leader-terminals.json'), { leaders: [], workers: {} });
  assert.throws(auth);
});

test('detached owner approval cannot be substituted between a project, event, scope or operation', () => {
  const { w, root } = fixture();
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const file = path.join(w.root, 'event.json');
  const data = { operation: 'touch', subject: 'a'.repeat(64), payload: { kind: 'attest-zero' } };
  json(file, data);
  fs.writeFileSync(`${file}.sig`, sign(null, fs.readFileSync(file), privateKey));
  const approve = () => ownerDocument(root, file, 'touch', data.subject);
  assert.throws(approve);
  fs.writeFileSync(path.join(w.config, 'autonomy-owner.pub'), publicKey.export({ type: 'spki', format: 'pem' }));
  assert.deepEqual(approve(), data.payload);
  assert.throws(() => ownerDocument(root, file, 'resume', data.subject));
  assert.throws(() => ownerDocument(root, file, 'touch', 'b'.repeat(64)));
  json(file, { ...data, payload: { kind: 'rescue' } });
  assert.throws(approve);
});

test('damaged queue is not an empty queue; both queued and spawning entries matter', () => {
  const { w } = fixture();
  const queueDir = path.join(w.root, 'spawn-queue');
  const file = path.join(queueDir, 'queue.json');
  fs.mkdirSync(queueDir);
  fs.writeFileSync(file, '{');
  assert.throws(() => pendingTickets(w.env));
  json(file, { tickets: [{ status: 'queued' }, { status: 'spawning' }, { status: 'done' }] });
  assert.deepEqual(pendingTickets(w.env).map(t => t.status), ['queued', 'spawning']);
});
