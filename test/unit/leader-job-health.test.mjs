import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT = path.join(ROOT, 'scripts', 'leader', 'leader-job.mjs');

function makeScratchFixture() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-leader-health-'));
  const dataRoot = path.join(base, 'data');
  const configDir = path.join(dataRoot, 'config');
  const runsDir = path.join(dataRoot, 'runtime', 'runs');
  const jobsRoot = path.join(base, 'jobs');
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });
  fs.mkdirSync(jobsRoot, { recursive: true });
  return { base, dataRoot, configDir, runsDir, jobsRoot };
}

function writeJob(jobsRoot, slug, state, leaderTerminal) {
  const dir = path.join(jobsRoot, slug);
  fs.mkdirSync(dir, { recursive: true });
  const doc = {
    schema: 'leader-job/1',
    job: slug,
    state,
    leader: { terminal: leaderTerminal },
    subject: { kind: 'adhoc', title: slug },
    rounds: [{ n: 1, kind: 'work', worker: { terminal: `worker-${slug}` } }],
  };
  const filePath = path.join(dir, 'job.json');
  fs.writeFileSync(filePath, JSON.stringify(doc, null, 2), 'utf8');
  return filePath;
}

function runHealth(args, envOverrides) {
  try {
    const stdout = execFileSync(process.execPath, [SCRIPT, 'health', ...args], {
      env: { ...process.env, ...envOverrides },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, stdout };
  } catch (err) {
    return {
      status: err.status ?? 1,
      stdout: String(err.stdout || ''),
      stderr: String(err.stderr || ''),
    };
  }
}

test('leader-job health aggregates bridge, host, queue, and jobs read-only without leaking bridge secrets', () => {
  const fx = makeScratchFixture();
  try {
    const bridgePath = path.join(fx.configDir, 'bridge-dev.json');
    fs.writeFileSync(
      bridgePath,
      JSON.stringify({ port: 49999, pid: process.pid, token: 'super-secret-master-token', mode: 'dev' }),
      'utf8'
    );
    const openJobPath = writeJob(fx.jobsRoot, 'job-open', 'dispatched', 'leader-1');
    writeJob(fx.jobsRoot, 'job-closed', 'closed', 'leader-1');
    writeJob(fx.jobsRoot, 'job-other', 'open', 'leader-2');
    const beforeRaw = fs.readFileSync(openJobPath, 'utf8');

    const res = runHealth(['--leader', 'leader-1'], {
      ANTIFAN_DATA_ROOT: fx.dataRoot,
      ANTIFAN_CONFIG_DIR: fx.configDir,
      LEADER_JOBS_ROOT: fx.jobsRoot,
      LEADER_RUNS_DIR: fx.runsDir,
      ANTIFAN_SPAWN_PROBE_TEST_OVERRIDE: JSON.stringify({ freeMb: 8192, commitFreeMb: 8192, cpuPct: 10, lagMs: 5 }),
    });

    assert.equal(res.status, 0);
    assert.ok(!res.stdout.includes('super-secret-master-token'), 'health output must never leak bridge tokens');
    const parsed = JSON.parse(res.stdout.trim());
    assert.equal(parsed.cmd, 'health');
    assert.equal(parsed.ok, true);
    assert.equal(parsed.status, 'healthy');
    assert.equal(parsed.healthy, true);
    assert.equal(parsed.bridge.ok, true);
    assert.equal(parsed.bridge.port, 49999);
    assert.equal(parsed.bridge.pid, process.pid);
    assert.equal(parsed.bridge.pidAlive, true);
    assert.equal(parsed.jobs.counts.total, 2);
    assert.equal(parsed.jobs.counts.dispatched, 1);
    assert.equal(parsed.jobs.counts.closed, 1);
    assert.equal(parsed.jobs.active.length, 1);
    assert.equal(parsed.jobs.active[0].job, 'job-open');
    assert.equal(fs.readFileSync(openJobPath, 'utf8'), beforeRaw, 'health must stay strictly read-only');
  } finally {
    fs.rmSync(fx.base, { recursive: true, force: true });
  }
});

test('leader-job health supports --text output and exits non-zero under --strict when bridge is missing or degraded', () => {
  const fx = makeScratchFixture();
  try {
    const resText = runHealth(['--text', '--strict'], {
      ANTIFAN_DATA_ROOT: fx.dataRoot,
      ANTIFAN_CONFIG_DIR: fx.configDir,
      LEADER_JOBS_ROOT: fx.jobsRoot,
      LEADER_RUNS_DIR: fx.runsDir,
      ANTIFAN_SPAWN_PROBE_TEST_OVERRIDE: JSON.stringify({ freeMb: 8192, commitFreeMb: 8192, cpuPct: 10, lagMs: 5 }),
    });

    assert.notEqual(resText.status, 0, '--strict must exit non-zero when bridge discovery file is missing');
    assert.match(resText.stdout, /AntiFan Leader Health: DEGRADED/);
    assert.match(resText.stdout, /Bridge: ok=false/);
    assert.match(resText.stdout, /Degraded reasons:/);

    const resLoose = runHealth([], {
      ANTIFAN_DATA_ROOT: fx.dataRoot,
      ANTIFAN_CONFIG_DIR: fx.configDir,
      LEADER_JOBS_ROOT: fx.jobsRoot,
      LEADER_RUNS_DIR: fx.runsDir,
      ANTIFAN_SPAWN_PROBE_TEST_OVERRIDE: JSON.stringify({ freeMb: 8192, commitFreeMb: 8192, cpuPct: 10, lagMs: 5 }),
    });
    assert.equal(resLoose.status, 0, 'without --strict, degraded health still exits 0 with JSON snapshot');
    const parsed = JSON.parse(resLoose.stdout.trim());
    assert.equal(parsed.status, 'degraded');
    assert.equal(parsed.healthy, false);
    assert.equal(parsed.bridge.ok, false);
  } finally {
    fs.rmSync(fx.base, { recursive: true, force: true });
  }
});
