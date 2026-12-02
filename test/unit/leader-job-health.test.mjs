import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT = path.join(ROOT, 'scripts', 'leader', 'leader-job.mjs');
const { parseArgv } = await import(pathToFileURL(SCRIPT).href);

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
      JSON.stringify({
        port: 49999,
        host: '127.0.0.1',
        pid: process.pid,
        isDev: true,
        health: 'healthy',
        lastFailure: null,
        heartbeatMs: 15000,
        updatedAt: Date.now(),
        token: 'super-secret-master-token',
      }),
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

    assert.equal(resText.status, 1, '--strict must exit with CHECK_FAILED (1) when bridge discovery file is missing');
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

test('leader-job health detects bridge health=down/lastFailure, falls back across stale discovery files, and preserves --text string parsing', () => {
  // Verify --text continues to work both as a string argument and as a standalone boolean switch
  const sendParsed = parseArgv(['send', '--job', 'E:/tmp/job', '--text', 'hello worker']);
  assert.equal(sendParsed.flags.get('text')[0], 'hello worker');
  const healthParsed = parseArgv(['health', '--text', '--strict']);
  assert.equal(healthParsed.flags.get('text')[0], true);
  assert.equal(healthParsed.flags.get('strict')[0], true);

  const fx = makeScratchFixture();
  try {
    // 1. Live PID but bridge reports health: 'down' -> degraded + strict exit 1
    fs.writeFileSync(
      path.join(fx.configDir, 'bridge-dev.json'),
      JSON.stringify({
        port: 49999,
        pid: process.pid,
        isDev: true,
        health: 'down',
        lastFailure: { reason: 'ws closed' },
        heartbeatMs: 15000,
        updatedAt: Date.now(),
      }),
      'utf8'
    );
    const downRes = runHealth(['--strict'], {
      ANTIFAN_DATA_ROOT: fx.dataRoot,
      ANTIFAN_CONFIG_DIR: fx.configDir,
      LEADER_JOBS_ROOT: fx.jobsRoot,
      LEADER_RUNS_DIR: fx.runsDir,
      ANTIFAN_SPAWN_PROBE_TEST_OVERRIDE: JSON.stringify({ freeMb: 8192, commitFreeMb: 8192, cpuPct: 10, lagMs: 5 }),
    });
    assert.equal(downRes.status, 1);
    const downBody = JSON.parse(downRes.stdout.trim());
    assert.equal(downBody.bridge.ok, false);
    assert.equal(downBody.bridge.health, 'down');

    // 2. Corrupt bridge-dev.json falls through to a healthy bridge.json
    fs.writeFileSync(path.join(fx.configDir, 'bridge-dev.json'), '{"token":"secret-cut-off', 'utf8');
    fs.writeFileSync(
      path.join(fx.configDir, 'bridge.json'),
      JSON.stringify({
        port: 49998,
        pid: process.pid,
        isDev: false,
        health: 'healthy',
        lastFailure: null,
        heartbeatMs: 15000,
        updatedAt: Date.now(),
      }),
      'utf8'
    );
    const fallbackRes = runHealth(['--strict'], {
      ANTIFAN_DATA_ROOT: fx.dataRoot,
      ANTIFAN_CONFIG_DIR: fx.configDir,
      LEADER_JOBS_ROOT: fx.jobsRoot,
      LEADER_RUNS_DIR: fx.runsDir,
      ANTIFAN_SPAWN_PROBE_TEST_OVERRIDE: JSON.stringify({ freeMb: 8192, commitFreeMb: 8192, cpuPct: 10, lagMs: 5 }),
    });
    assert.equal(fallbackRes.status, 0);
    assert.ok(!fallbackRes.stdout.includes('secret-cut-off'));
    const fallbackBody = JSON.parse(fallbackRes.stdout.trim());
    assert.equal(fallbackBody.bridge.ok, true);
    assert.equal(fallbackBody.bridge.port, 49998);

    // 3. Bridge recovered to health:'listening' with an old historical lastFailure (>120s ago) must stay healthy
    fs.writeFileSync(
      path.join(fx.configDir, 'bridge-dev.json'),
      JSON.stringify({
        port: 49997,
        pid: process.pid,
        isDev: true,
        health: 'listening',
        lastFailure: { code: 'CLIENT_SOCKET_ERROR', message: 'client socket error', at: Date.now() - 300_000 },
        heartbeatMs: 5000,
        updatedAt: Date.now(),
      }),
      'utf8'
    );
    const recoveredRes = runHealth(['--strict'], {
      ANTIFAN_DATA_ROOT: fx.dataRoot,
      ANTIFAN_CONFIG_DIR: fx.configDir,
      LEADER_JOBS_ROOT: fx.jobsRoot,
      LEADER_RUNS_DIR: fx.runsDir,
      ANTIFAN_SPAWN_PROBE_TEST_OVERRIDE: JSON.stringify({ freeMb: 8192, commitFreeMb: 8192, cpuPct: 10, lagMs: 5 }),
    });
    assert.equal(recoveredRes.status, 0, 'bridge reporting health=listening with an old lastFailure must pass --strict');
    const recoveredBody = JSON.parse(recoveredRes.stdout.trim());
    assert.equal(recoveredBody.bridge.ok, true);
    assert.equal(recoveredBody.bridge.health, 'listening');
    assert.equal(recoveredBody.bridge.error, undefined);

    // 4. Omitted health field + recent lastFailure (< 120s) -> degraded, --strict exits 1
    fs.rmSync(path.join(fx.configDir, 'bridge.json'), { force: true });
    fs.writeFileSync(
      path.join(fx.configDir, 'bridge-dev.json'),
      JSON.stringify({
        port: 49996,
        pid: process.pid,
        isDev: true,
        lastFailure: { code: 'CLIENT_SOCKET_ERROR', message: 'recent failure', at: Date.now() - 10_000 },
        heartbeatMs: 5000,
        updatedAt: Date.now(),
      }),
      'utf8'
    );
    const recentFailRes = runHealth(['--strict'], {
      ANTIFAN_DATA_ROOT: fx.dataRoot,
      ANTIFAN_CONFIG_DIR: fx.configDir,
      LEADER_JOBS_ROOT: fx.jobsRoot,
      LEADER_RUNS_DIR: fx.runsDir,
      ANTIFAN_SPAWN_PROBE_TEST_OVERRIDE: JSON.stringify({ freeMb: 8192, commitFreeMb: 8192, cpuPct: 10, lagMs: 5 }),
    });
    assert.equal(recentFailRes.status, 1, 'omitted health with recent lastFailure must fail --strict');
    const recentFailBody = JSON.parse(recentFailRes.stdout.trim());
    assert.equal(recentFailBody.bridge.ok, false);
    assert.equal(recentFailBody.bridge.health, undefined);
    assert.match(String(recentFailBody.bridge.error), /recent lastFailure/);

    // 5. Omitted health field + stale lastFailure (> 120s) -> healthy, --strict exits 0
    fs.writeFileSync(
      path.join(fx.configDir, 'bridge-dev.json'),
      JSON.stringify({
        port: 49996,
        pid: process.pid,
        isDev: true,
        lastFailure: { code: 'CLIENT_SOCKET_ERROR', message: 'old failure', at: Date.now() - 300_000 },
        heartbeatMs: 5000,
        updatedAt: Date.now(),
      }),
      'utf8'
    );
    const oldFailRes = runHealth(['--strict'], {
      ANTIFAN_DATA_ROOT: fx.dataRoot,
      ANTIFAN_CONFIG_DIR: fx.configDir,
      LEADER_JOBS_ROOT: fx.jobsRoot,
      LEADER_RUNS_DIR: fx.runsDir,
      ANTIFAN_SPAWN_PROBE_TEST_OVERRIDE: JSON.stringify({ freeMb: 8192, commitFreeMb: 8192, cpuPct: 10, lagMs: 5 }),
    });
    assert.equal(oldFailRes.status, 0, 'omitted health with old lastFailure (>120s) must pass --strict');
    const oldFailBody = JSON.parse(oldFailRes.stdout.trim());
    assert.equal(oldFailBody.bridge.ok, true);
    assert.equal(oldFailBody.bridge.error, undefined);

    // 6. Stale heartbeat (updatedAt far older than heartbeatMs) -> ok: false, stale: true
    fs.writeFileSync(
      path.join(fx.configDir, 'bridge-dev.json'),
      JSON.stringify({
        port: 49995,
        pid: process.pid,
        isDev: true,
        health: 'listening',
        lastFailure: null,
        heartbeatMs: 5000,
        updatedAt: Date.now() - 120_000,
      }),
      'utf8'
    );
    const staleHbRes = runHealth(['--strict'], {
      ANTIFAN_DATA_ROOT: fx.dataRoot,
      ANTIFAN_CONFIG_DIR: fx.configDir,
      LEADER_JOBS_ROOT: fx.jobsRoot,
      LEADER_RUNS_DIR: fx.runsDir,
      ANTIFAN_SPAWN_PROBE_TEST_OVERRIDE: JSON.stringify({ freeMb: 8192, commitFreeMb: 8192, cpuPct: 10, lagMs: 5 }),
    });
    assert.equal(staleHbRes.status, 1, 'stale bridge heartbeat must fail --strict');
    const staleHbBody = JSON.parse(staleHbRes.stdout.trim());
    assert.equal(staleHbBody.bridge.ok, false);
    assert.equal(staleHbBody.bridge.stale, true);
  } finally {
    fs.rmSync(fx.base, { recursive: true, force: true });
  }
});
