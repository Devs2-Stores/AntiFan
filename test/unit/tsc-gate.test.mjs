import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const GATE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'tsc-gate.mjs');

function setup(t, body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tsc-gate-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fake = path.join(dir, 'fake-tsc.mjs');
  fs.writeFileSync(fake, body);
  const env = { ...process.env, ANTIFAN_DATA_ROOT: path.join(dir, 'data'), ANTIFAN_TSC_BIN: fake, ANTIFAN_TSC_GATE: '', LOG: path.join(dir, 'log.txt') };
  return { dir, env, slotDir: path.join(dir, 'data', 'runtime', 'tsc-gate') };
}

function runGate(env, extra = {}) {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [GATE, '-p', './'], { env: { ...env, ...extra }, stdio: 'ignore' });
    c.on('exit', (code) => resolve(code));
  });
}

const SLEEPER = `
import fs from 'node:fs';
fs.appendFileSync(process.env.LOG, 'S ' + Date.now() + '\\n');
await new Promise((r) => setTimeout(r, 700));
fs.appendFileSync(process.env.LOG, 'E ' + Date.now() + '\\n');
`;

test('ANTIFAN_TSC_SLOTS=1 serialises concurrent runs', async (t) => {
  const { env } = setup(t, SLEEPER);
  const codes = await Promise.all([runGate(env, { ANTIFAN_TSC_SLOTS: '1' }), runGate(env, { ANTIFAN_TSC_SLOTS: '1' })]);
  assert.deepEqual(codes, [0, 0]);
  const marks = fs.readFileSync(env.LOG, 'utf8').trim().split('\n').map((l) => l.split(' ')[0]);
  assert.deepEqual(marks, ['S', 'E', 'S', 'E']);
});

test('a stale lock with a dead pid is reclaimed', async (t) => {
  const { env, slotDir } = setup(t, 'process.exit(0);');
  fs.mkdirSync(slotDir, { recursive: true });
  const dead = spawnSync(process.execPath, ['-e', '0']);
  fs.writeFileSync(path.join(slotDir, 'slot-0.lock'), JSON.stringify({ pid: 2 ** 22 + 12345, cwd: '.', startedAt: 'x' }));
  assert.equal(dead.status, 0);
  assert.equal(await runGate(env, { ANTIFAN_TSC_SLOTS: '1' }), 0);
  assert.deepEqual(fs.readdirSync(slotDir), []);
});

test('child exit code propagates and the slot is released', async (t) => {
  const { env, slotDir } = setup(t, 'process.exit(3);');
  assert.equal(await runGate(env, { ANTIFAN_TSC_SLOTS: '1' }), 3);
  assert.deepEqual(fs.readdirSync(slotDir), []);
  assert.equal(await runGate(env, { ANTIFAN_TSC_SLOTS: '1' }), 3);
});
