import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { spawn as spawnProcess } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  RELEASE_GRACE_MS,
  createLeaderFleetHost,
  leaderHasOpenJob,
  leaderPaneStateOf,
  leadersNeedingWake,
  maturedCandidates,
  orphanOpenJobs,
  parseReapCandidates,
  readBackloggedLeaders,
  readLeaderBacklog,
  parseReapPlan,
  releasableCandidates,
  watchableLeaders,
  type FleetHostJob,
  type LeaderFleetHostOptions,
} from '../../src/main/leader/leader-fleet-host';

/** A ChildProcess stand-in: records the argv, emits stdout lines and closes when the test says so. */
class FakeChild extends EventEmitter {
  public readonly stdout = new EventEmitter();
  public killed = false;
  constructor(public readonly args: string[]) {
    super();
  }
  kill(): boolean {
    this.killed = true;
    this.emit('close', 0);
    return true;
  }
  finish(code = 0): void {
    this.emit('close', code);
  }
}

type Spawned = { script: string; args: string[]; env: NodeJS.ProcessEnv; via: 'plain' | 'owned'; child: FakeChild };

function fakeSpawner(outputs: (args: string[]) => string = () => '') {
  const calls: Spawned[] = [];
  const record = (argv: string[], opts: { env?: NodeJS.ProcessEnv } | undefined, via: 'plain' | 'owned') => {
    const script = argv[0] ?? '';
    const args = argv.slice(1);
    const child = new FakeChild(args);
    calls.push({ script, args, env: opts?.env ?? {}, via, child });
    const text = outputs(args);
    // One-shot scripts are consumed by runOnce, which needs stdout then close, in that order.
    if (text) setImmediate(() => child.stdout.emit('data', Buffer.from(text, 'utf8')));
    setImmediate(() => child.finish(0));
    return child;
  };
  const spawnFn = ((exec: string, argv: string[], opts?: { env?: NodeJS.ProcessEnv }) =>
    record(argv, opts, 'plain') as unknown as ReturnType<typeof spawnProcess>) as unknown as typeof spawnProcess;
  const spawnWatcher = ((exec: string, argv: string[], opts: { env: NodeJS.ProcessEnv }) =>
    record(argv, opts, 'owned')) as unknown as LeaderFleetHostOptions['spawnWatcher'];
  return { calls, spawnFn, spawnWatcher };
}

/** One event-loop turn: lets the injected child's setImmediate emissions run. */
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

/** The Leader a one-shot script was started for. */
const leaderArg = (args: readonly string[]) => args[args.indexOf('--leader') + 1];

function job(name: string, state: string, leader?: string): FleetHostJob {
  return { job: name, state, leader };
}

function scratch(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leader-fleet-host-'));
  process.on('exit', () => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  return dir;
}

function writeJob(dir: string, name: string, state: string, leader: string): void {
  const folder = path.join(dir, name);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(
    path.join(folder, 'job.json'),
    JSON.stringify({ schema: 'leader-job/1', job: name, state, leader: { terminal: leader } }),
    'utf8',
  );
}

describe('leadersNeedingWake', () => {
  it('wants a watcher only while the Leader has work that is not done', () => {
    const jobs = [job('a', 'open', 'terminal-1'), job('b', 'verified', 'terminal-1'), job('c', 'open', 'terminal-2')];
    assert.deepEqual(leadersNeedingWake(['terminal-1', 'terminal-2', 'terminal-3'], jobs), ['terminal-1', 'terminal-2']);
  });

  it('ignores a job of another Leader and treats a missing state as open', () => {
    assert.deepEqual(leadersNeedingWake(['terminal-1'], [job('a', 'open', 'terminal-9')]), []);
    assert.deepEqual(leadersNeedingWake(['terminal-1'], [job('a', '', 'terminal-1')]), ['terminal-1']);
  });
});

describe('maturedCandidates', () => {
  it('waits the grace period before releasing a pane seen for the first time', () => {
    const since = new Map<string, number>();
    assert.deepEqual(maturedCandidates(since, ['terminal-7'], 1_000, RELEASE_GRACE_MS), []);
    assert.deepEqual(maturedCandidates(since, ['terminal-7'], 1_000 + RELEASE_GRACE_MS - 1, RELEASE_GRACE_MS), []);
    assert.deepEqual(maturedCandidates(since, ['terminal-7'], 1_000 + RELEASE_GRACE_MS, RELEASE_GRACE_MS), ['terminal-7']);
  });

  it('restarts the clock when a pane stops being a candidate and comes back', () => {
    const since = new Map<string, number>();
    maturedCandidates(since, ['terminal-7'], 0, 60_000);
    maturedCandidates(since, [], 30_000, 60_000);
    assert.equal(since.has('terminal-7'), false, 'a vanished candidate is forgotten');
    assert.deepEqual(maturedCandidates(since, ['terminal-7'], 61_000, 60_000), [], 'the pane is new again');
  });
});

describe('parseReapCandidates', () => {
  it('reads terminal ids from the receipt line and ignores anything else', () => {
    const out = [
      'warning: reconcile took 4 ms',
      JSON.stringify({ cmd: 'reap', ok: true, candidates: [{ terminal: 'terminal-3', why: 'run state ended' }] }),
      JSON.stringify({ cmd: 'reap', ok: true, candidates: [] }),
      '{"truncated":',
    ].join('\n');
    assert.deepEqual(parseReapCandidates(out), ['terminal-3']);
  });

  it('keeps the reason, and releases a dead OMP whatever the Leader job states say', () => {
    const plan = parseReapPlan(JSON.stringify({ cmd: 'reap', ok: true, candidates: [
      { terminal: 'terminal-1', why: 'no run file: its OMP is gone' },
      { terminal: 'terminal-2', why: 'OMP pid 4242 no longer exists' },
      { terminal: 'terminal-3', why: 'run state ended' },
      { terminal: 'terminal-4', why: 'idle and every job that ran on it is done (a:verified)' },
    ] }));
    assert.equal(plan.length, 4);
    assert.deepEqual(
      releasableCandidates(plan, false),
      ['terminal-1', 'terminal-2', 'terminal-3'],
      'a provably dead OMP is released; the idle judgement waits for every job to be done',
    );
    assert.deepEqual(releasableCandidates(plan, true), ['terminal-1', 'terminal-2', 'terminal-3', 'terminal-4']);
  });

  it('leaves a live pane alone: a reason the host cannot prove dead is never released', () => {
    const plan = parseReapPlan(JSON.stringify({ cmd: 'reap', ok: true, candidates: [
      { terminal: 'terminal-5', why: 'idle but job x (open) still needs it' },
      { terminal: 'terminal-6', why: 'alive (busy)' },
      { terminal: 'terminal-7' },
    ] }));
    assert.deepEqual(releasableCandidates(plan, true), []);
  });
});

describe('createLeaderFleetHost', () => {
  it('starts one watcher per Leader with open work and stops it when the work is done', () => {
    const dir = scratch();
    writeJob(dir, 'j1', 'open', 'terminal-1');
    const { calls, spawnFn, spawnWatcher } = fakeSpawner();
    const host = createLeaderFleetHost({
      leaders: () => ['terminal-1'],
      jobsRoot: () => dir,
      configDir: () => 'config',
      runsDir: () => 'runs',
      spawnFn,
      spawnWatcher,
      keepWorkers: () => true,
      log: () => {},
    });
    host.tick();
    const wakes = calls.filter((c) => c.script.endsWith('leader-wake.mjs'));
    assert.equal(wakes.length, 1);
    const wake = wakes[0];
    assert.ok(wake);
    assert.deepEqual(wake.args.slice(0, 3), ['--watch', '--leader', 'terminal-1']);
    assert.equal(wake.env?.ANTIFAN_TERMINAL_SESSION_ID, 'terminal-1', 'watcher must inherit Leader terminal identity to avoid TERMINAL_FORBIDDEN blank-tab storms');
    assert.equal(wake.via, 'owned', 'a long-lived watcher is registered with the process registry');

    host.tick();
    assert.equal(calls.filter((c) => c.script.endsWith('leader-wake.mjs')).length, 1, 'idempotent per tick');

    writeJob(dir, 'j1', 'verified', 'terminal-1');
    host.tick();
    assert.equal(wake.child.killed, true, 'the watcher is stopped once no job is open');
    host.stop();
  });

  it('lowers the watcher even when the first job appears after startup', { skip: process.platform !== 'win32' }, async () => {
    const dir = scratch();
    const watcher = spawnProcess(process.execPath, ['-e', 'process.stdin.resume()'], {
      windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'],
    });
    await once(watcher, 'spawn');
    const host = createLeaderFleetHost({
      leaders: () => ['terminal-1'],
      jobsRoot: () => dir,
      runsDir: () => path.join(dir, 'runs'),
      ledgerDir: () => path.join(dir, 'ledger'),
      configDir: () => dir,
      spawnWatcher: () => watcher,
      keepWorkers: () => true,
    });
    try {
      assert.ok(watcher.pid);
      os.setPriority(watcher.pid, os.constants.priority.PRIORITY_NORMAL);
      host.tick();
      assert.equal(os.getPriority(watcher.pid), os.constants.priority.PRIORITY_NORMAL);
      writeJob(dir, 'late', 'open', 'terminal-1');
      host.tick();
      assert.equal(os.getPriority(watcher.pid), os.constants.priority.PRIORITY_BELOW_NORMAL);
    } finally {
      const closed = once(watcher, 'close');
      watcher.stdin.end();
      await closed;
      host.stop();
    }
  });

  it('spawns nothing when the jobs root has no rows', () => {
    const { calls, spawnFn, spawnWatcher } = fakeSpawner();
    const host = createLeaderFleetHost({
      leaders: () => ['terminal-1'],
      jobsRoot: () => path.join(scratch(), 'missing'),
      configDir: () => 'config',
      runsDir: () => 'runs',
      spawnFn,
      spawnWatcher,
      keepWorkers: () => true,
      log: () => {},
    });
    host.tick();
    assert.equal(calls.length, 0);
    host.stop();
  });

  it('releases a done pane only after the grace period, through reap', async () => {
    const dir = scratch();
    writeJob(dir, 'j2', 'verified', 'terminal-1');
    const { calls, spawnFn, spawnWatcher } = fakeSpawner((args) => {
      if (args.includes('reap') && args.includes('--list')) {
        return JSON.stringify({ cmd: 'reap', ok: true, leader: 'terminal-1', candidates: [{ terminal: 'terminal-8', why: 'idle and every job that ran on it is done (j2:verified)' }] });
      }
      return '';
    });
    let clock = 0;
    const host = createLeaderFleetHost({
      leaders: () => ['terminal-1'],
      jobsRoot: () => dir,
      configDir: () => 'config',
      runsDir: () => 'runs',
      spawnFn,
      spawnWatcher,
      now: () => clock,
      keepWorkers: () => false,
      log: () => {},
    });
    host.tick();
    await flush();
    assert.equal(calls.filter((c) => c.args.includes('reap') && !c.args.includes('--list')).length, 0, 'first sighting only arms the clock');

    clock = RELEASE_GRACE_MS - 1;
    host.tick();
    await flush();
    assert.equal(calls.filter((c) => c.args.includes('reap') && !c.args.includes('--list')).length, 0, 'still inside the grace period');

    clock = RELEASE_GRACE_MS;
    host.tick();
    await flush();
    const closes = calls.filter((c) => c.args.includes('reap') && !c.args.includes('--list'));
    assert.equal(closes.length, 1);
    const close = closes[0];
    assert.ok(close);
    assert.equal(close.args[1], '--leader');
    assert.equal(close.env.ANTIFAN_TERMINAL_SESSION_ID, 'terminal-1', 'reap speaks as the Leader whose worker it is');
    host.stop();
  });

  it('does not release a live pane while a job of that Leader still has rounds ahead', async () => {
    const dir = scratch();
    writeJob(dir, 'j4', 'open', 'terminal-1');
    const { calls, spawnFn, spawnWatcher } = fakeSpawner((args) =>
      args.includes('reap') && args.includes('--list')
        ? JSON.stringify({ cmd: 'reap', ok: true, candidates: [{ terminal: 'terminal-8', why: 'idle and every job that ran on it is done (j4:open)' }] })
        : '',
    );
    let clock = 0;
    const host = createLeaderFleetHost({
      leaders: () => ['terminal-1'],
      jobsRoot: () => dir,
      configDir: () => 'config',
      runsDir: () => 'runs',
      spawnFn,
      spawnWatcher,
      now: () => clock,
      keepWorkers: () => false,
      log: () => {},
    });
    host.tick();
    clock = RELEASE_GRACE_MS * 3;
    host.tick();
    await flush();
    assert.equal(calls.filter((c) => c.args.includes('reap') && !c.args.includes('--list')).length, 0, 'an open job outranks the idle branch of the reap plan');
    host.stop();
  });

  it('releases a pane whose OMP is gone even while another job of that Leader is open', async () => {
    const dir = scratch();
    writeJob(dir, 'j5', 'open', 'terminal-1');
    const { calls, spawnFn, spawnWatcher } = fakeSpawner((args) =>
      args.includes('reap') && args.includes('--list')
        ? JSON.stringify({ cmd: 'reap', ok: true, candidates: [{ terminal: 'terminal-9', why: 'no run file: its OMP is gone' }] })
        : '',
    );
    let clock = 0;
    const host = createLeaderFleetHost({
      leaders: () => ['terminal-1'],
      jobsRoot: () => dir,
      configDir: () => 'config',
      runsDir: () => 'runs',
      spawnFn,
      spawnWatcher,
      now: () => clock,
      keepWorkers: () => false,
      log: () => {},
    });
    host.tick();
    await flush();
    clock = RELEASE_GRACE_MS;
    host.tick();
    await flush();
    // A second pass at the same clock: the first one may still hold the per-Leader in-flight guard.
    host.tick();
    await flush();
    assert.equal(
      calls.filter((c) => c.args.includes('reap') && !c.args.includes('--list')).length,
      1,
      'a dead OMP holds no work to protect, so an open job elsewhere does not keep its pane',
    );
    host.stop();
  });

  it('keeps the departed-Leader sweep when only the run file is known to be missing', async () => {
    const runs = scratch();
    const dir = scratch();
    writeJob(dir, 'j6', 'open', 'terminal-9');
    const { calls, spawnFn, spawnWatcher } = fakeSpawner((args) =>
      args.includes('reap') && args.includes('--list')
        ? JSON.stringify({ cmd: 'reap', ok: true, candidates: [{ terminal: 'terminal-27', why: 'run state ended' }] })
        : '',
    );
    let clock = 0;
    const host = createLeaderFleetHost({
      leaders: () => [],
      jobsRoot: () => dir,
      configDir: () => 'config',
      runsDir: () => runs,
      spawnFn,
      spawnWatcher,
      now: () => clock,
      keepWorkers: () => false,
      log: () => {},
    });
    host.tick();
    await flush();
    assert.ok(
      calls.some((c) => c.args.includes('reap') && c.args.includes('--list') && c.args.includes('terminal-9')),
      'a departed Leader still owns worker panes, so its plan is asked for',
    );
    clock = RELEASE_GRACE_MS * 2;
    host.tick();
    await flush();
    const closed = calls.filter((c) => c.args.includes('reap') && !c.args.includes('--list'));
    assert.equal(closed.length, 1);
    assert.equal(closed[0]?.args.includes('terminal-9'), true);
    host.stop();
  });

  it('never releases a pane when the owner asked to keep workers', async () => {
    const dir = scratch();
    writeJob(dir, 'j3', 'verified', 'terminal-1');
    const { calls, spawnFn, spawnWatcher } = fakeSpawner((args) =>
      args.includes('reap') && args.includes('--list')
        ? JSON.stringify({ cmd: 'reap', ok: true, candidates: [{ terminal: 'terminal-8' }] })
        : '',
    );
    let clock = 0;
    const host = createLeaderFleetHost({
      leaders: () => ['terminal-1'],
      jobsRoot: () => dir,
      configDir: () => 'config',
      runsDir: () => 'runs',
      spawnFn,
      spawnWatcher,
      now: () => clock,
      keepWorkers: () => true,
      log: () => {},
    });
    host.tick();
    clock = RELEASE_GRACE_MS * 2;
    host.tick();
    await flush();
    assert.equal(calls.filter((c) => c.args.includes('reap')).length, 0, 'reap is not even asked');
    host.stop();
  });
});


describe('pane liveness and orphan jobs', () => {
  it('reads a pane as live, absent or unknown without inventing evidence', () => {
    const dir = scratch();
    assert.equal(leaderPaneStateOf(path.join(dir, 'missing-runs'), 'terminal-1'), 'unknown');
    assert.equal(leaderPaneStateOf(dir, 'terminal-1'), 'absent');
    fs.writeFileSync(path.join(dir, 'terminal-1.json'), '{}', 'utf8');
    assert.equal(leaderPaneStateOf(dir, 'terminal-1'), 'live');
    assert.equal(leaderPaneStateOf(dir, '../escape'), 'unknown', 'an id that is not a terminal never builds a path');
  });

  it('watches open work only while the pane exists, but never guesses from a missing runs folder', () => {
    const jobs = [job('a', 'open', 'terminal-1'), job('b', 'open', 'terminal-2')];
    assert.deepEqual(watchableLeaders(['terminal-1', 'terminal-2'], jobs, () => 'absent'), []);
    assert.deepEqual(watchableLeaders(['terminal-1', 'terminal-2'], jobs, () => 'unknown'), ['terminal-1', 'terminal-2']);
    const states: Record<string, 'live' | 'absent' | 'unknown'> = { 'terminal-1': 'live', 'terminal-2': 'absent' };
    assert.deepEqual(watchableLeaders(['terminal-1', 'terminal-2'], jobs, (id) => states[id] ?? 'unknown'), ['terminal-1']);
  });

  it('names every open job nothing can wake, and only those', () => {
    const jobs = [
      job('a', 'open', 'terminal-1'),
      job('b', 'open', 'terminal-2'),
      job('c', 'dispatched', 'terminal-9'),
      job('d', 'verified', 'terminal-9'),
      job('e', 'open', undefined),
      job('f', 'closed', 'terminal-2'),
    ];
    const orphans = orphanOpenJobs(['terminal-1', 'terminal-2'], jobs, (id) => (id === 'terminal-2' ? 'absent' : 'live'));
    assert.deepEqual(orphans.map((o) => o.job), ['b', 'c', 'e']);
    assert.deepEqual(
      orphanOpenJobs([], [job('a', 'open', 'terminal-1')], () => 'unknown').map((o) => o.job),
      ['a'],
      'an unregistered Leader is an orphan even when no runs folder can be read',
    );
  });

  it('reads open work from the ledger for a Leader whose pane just closed', () => {
    const dir = scratch();
    writeJob(dir, 'j1', 'open', 'terminal-1');
    writeJob(dir, 'j2', 'verified', 'terminal-1');
    assert.equal(leaderHasOpenJob(dir, 'terminal-1'), true);
    writeJob(dir, 'j1', 'closed', 'terminal-1');
    assert.equal(leaderHasOpenJob(dir, 'terminal-1'), false);
  });
});

describe('createLeaderFleetHost pane liveness', () => {
  it('spawns a watcher only for a live pane and records the jobs it cannot wake', () => {
    const runs = scratch();
    const jobsDir = scratch();
    writeJob(jobsDir, 'j1', 'open', 'terminal-1');
    writeJob(jobsDir, 'j2', 'open', 'terminal-2');
    fs.writeFileSync(path.join(runs, 'terminal-1.json'), '{}', 'utf8');
    const { calls, spawnFn, spawnWatcher } = fakeSpawner();
    const orphanReports: FleetHostJob[][] = [];
    const host = createLeaderFleetHost({
      leaders: () => ['terminal-1', 'terminal-2'],
      jobsRoot: () => jobsDir,
      configDir: () => 'config',
      runsDir: () => runs,
      spawnFn,
      spawnWatcher,
      keepWorkers: () => true,
      onOrphanJobs: (jobs) => orphanReports.push(jobs),
      log: () => {},
    });
    host.tick();
    const wakes = calls.filter((c) => c.script.endsWith('leader-wake.mjs'));
    assert.deepEqual(wakes.map((w) => w.args[2]), ['terminal-1']);
    assert.deepEqual(orphanReports.map((r) => r.map((j) => j.job)), [['j2']]);

    host.tick();
    assert.equal(orphanReports.length, 1, 'an unchanged orphan set is not reported twice');

    writeJob(jobsDir, 'j2', 'closed', 'terminal-2');
    host.tick();
    assert.deepEqual(orphanReports.map((r) => r.map((j) => j.job)), [['j2'], []], 'clearance is reported too');
    host.stop();
  });

  it('stops the watcher when its pane disappears mid-session', () => {
    const runs = scratch();
    const jobsDir = scratch();
    writeJob(jobsDir, 'j1', 'open', 'terminal-1');
    fs.writeFileSync(path.join(runs, 'terminal-1.json'), '{}', 'utf8');
    const { calls, spawnFn, spawnWatcher } = fakeSpawner();
    const host = createLeaderFleetHost({
      leaders: () => ['terminal-1'],
      jobsRoot: () => jobsDir,
      configDir: () => 'config',
      runsDir: () => runs,
      spawnFn,
      spawnWatcher,
      keepWorkers: () => true,
      log: () => {},
    });
    host.tick();
    const wake = calls.find((c) => c.script.endsWith('leader-wake.mjs'));
    assert.ok(wake);
    fs.rmSync(path.join(runs, 'terminal-1.json'));
    host.tick();
    assert.equal(wake.child.killed, true, 'a closed pane leaves no zombie watcher');
    host.stop();
  });
});

describe('wake backlog', () => {
  it('reads pending wake events from the watcher state file and rejects junk', () => {
    const ledger = scratch();
    fs.mkdirSync(path.join(ledger, 'terminal-1'), { recursive: true });
    fs.writeFileSync(
      path.join(ledger, 'terminal-1', 'wake-state.json'),
      JSON.stringify({ schema: 'leader-wake-state/1', leader: 'terminal-1', at: 5, action: 'deferred', reason: 'leader-busy', pendingWake: 3, openJobs: 2 }),
      'utf8',
    );
    fs.mkdirSync(path.join(ledger, 'terminal-2'), { recursive: true });
    fs.writeFileSync(path.join(ledger, 'terminal-2', 'wake-state.json'), '{half', 'utf8');
    fs.mkdirSync(path.join(ledger, 'evil'), { recursive: true });

    assert.deepEqual(readLeaderBacklog(ledger, 'terminal-1'), {
      leader: 'terminal-1',
      pending: 3,
      action: 'deferred',
      reason: 'leader-busy',
      at: 5,
      openJobs: 2,
    });
    assert.equal(readLeaderBacklog(ledger, 'terminal-2'), null);
    assert.equal(readLeaderBacklog(ledger, 'terminal-404'), null);
    assert.equal(readLeaderBacklog(ledger, '../evil'), null);
    assert.deepEqual(readBackloggedLeaders(ledger, ['terminal-1', 'terminal-2', 'terminal-404']), [
      { leader: 'terminal-1', pending: 3, action: 'deferred', reason: 'leader-busy', at: 5, openJobs: 2 },
    ]);
  });

  it('reports a backlog once per distinct set, including while the pane is busy', () => {
    const dir = scratch();
    const ledger = path.join(dir, 'leader');
    fs.mkdirSync(path.join(ledger, 'terminal-1'), { recursive: true });
    const stateFile = path.join(ledger, 'terminal-1', 'wake-state.json');
    const write = (pending: number, reason = 'leader-busy') =>
      fs.writeFileSync(stateFile, JSON.stringify({ pendingWake: pending, reason, action: 'deferred', openJobs: 1 }), 'utf8');
    write(4);

    const reports: number[][] = [];
    const host = createLeaderFleetHost({
      leaders: () => ['terminal-1'],
      jobsRoot: () => dir,
      runsDir: () => dir,
      configDir: () => path.join(dir, 'config'),
      ledgerDir: () => ledger,
      spawnFn: fakeSpawner().spawnFn,
      spawnWatcher: fakeSpawner().spawnWatcher,
      onBacklog: (rows) => reports.push(rows.map((row) => row.pending)),
      log: () => {},
      now: () => 1,
    });
    host.tick();
    host.tick();
    assert.deepEqual(reports, [[4]]);
    write(6);
    host.tick();
    assert.deepEqual(reports, [[4], [6]]);
    write(0);
    host.tick();
    assert.deepEqual(reports, [[4], [6], []]);
    host.tick();
    assert.deepEqual(reports, [[4], [6], []]);
  });
});

describe('release reaping', () => {
  it('does not spend either reap slot on missing Leader sessions or hide their orphan jobs', async () => {
    const dir = scratch();
    writeJob(dir, 'stranded', 'open', 'terminal-2');
    const { calls, spawnFn, spawnWatcher } = fakeSpawner();
    const orphans: FleetHostJob[][] = [];
    const host = createLeaderFleetHost({
      leaders: () => ['terminal-1', 'terminal-2', 'terminal-3'],
      hasLeaderSession: (id) => id === 'terminal-3',
      jobsRoot: () => dir,
      runsDir: () => dir,
      configDir: () => dir,
      keepWorkers: () => false,
      onOrphanJobs: (jobs) => orphans.push(jobs),
      spawnFn, spawnWatcher, log: () => {},
    });
    host.tick();
    await flush();
    assert.deepEqual(calls.map((c) => c.env.ANTIFAN_TERMINAL_SESSION_ID), ['terminal-3']);
    assert.deepEqual(orphans, [[job('stranded', 'open', 'terminal-2')]]);
    host.stop();
  });

  it('cancels a mature reap if its Leader closes during discovery and restarts grace on return', async () => {
    const dir = scratch();
    const { calls, spawnFn, spawnWatcher } = fakeSpawner(() =>
      JSON.stringify({ cmd: 'reap', candidates: [{ terminal: 'terminal-8', why: 'run state ended' }] }),
    );
    let present = true;
    let clock = 0;
    const host = createLeaderFleetHost({
      leaders: () => ['terminal-1'],
      hasLeaderSession: () => present,
      jobsRoot: () => dir,
      runsDir: () => dir,
      configDir: () => dir,
      keepWorkers: () => false,
      now: () => clock,
      spawnFn, spawnWatcher, log: () => {},
    });
    host.tick();
    await flush();
    clock += RELEASE_GRACE_MS;
    host.tick();
    present = false;
    await flush();
    host.tick();
    await flush();
    assert.deepEqual(calls.map((c) => c.args.includes('--list')), [true, true]);
    present = true;
    host.tick();
    await flush();
    clock += RELEASE_GRACE_MS;
    host.tick();
    await flush();
    assert.deepEqual(calls.map((c) => c.args.includes('--list')), [true, true, true, true, false]);
    host.stop();
  });

  it('starts at most one reap pass per Leader while a slow one is still running', () => {
    const dir = scratch();
    writeJob(dir, 'done-1', 'verified', 'terminal-1');
    const spawned: string[][] = [];
    const stuckSpawn = ((exec: string, argv: string[]) => {
      spawned.push(argv.slice(1));
      return new FakeChild(argv.slice(1)) as unknown as ReturnType<typeof spawnProcess>;
    }) as unknown as typeof spawnProcess;

    const host = createLeaderFleetHost({
      leaders: () => ['terminal-1'],
      jobsRoot: () => dir,
      runsDir: () => dir,
      configDir: () => path.join(dir, 'config'),
      ledgerDir: () => path.join(dir, 'leader'),
      spawnFn: stuckSpawn,
      spawnWatcher: fakeSpawner().spawnWatcher,
      log: () => {},
      now: () => 1,
    });
    host.tick();
    host.tick();
    host.tick();
    assert.equal(spawned.filter((argv) => argv[0] === 'reap').length, 1);
  });

  it('starts at most two reap passes at once, so a departed-Leader sweep cannot storm the host', () => {
    const dir = scratch();
    for (const leader of ['terminal-1', 'terminal-2', 'terminal-3']) writeJob(dir, `done-${leader}`, 'verified', leader);
    const spawned: string[][] = [];
    const stuckSpawn = ((exec: string, argv: string[]) => {
      spawned.push(argv.slice(1));
      return new FakeChild(argv.slice(1)) as unknown as ReturnType<typeof spawnProcess>;
    }) as unknown as typeof spawnProcess;

    const host = createLeaderFleetHost({
      leaders: () => ['terminal-1', 'terminal-2', 'terminal-3'],
      jobsRoot: () => dir,
      runsDir: () => dir,
      configDir: () => path.join(dir, 'config'),
      ledgerDir: () => path.join(dir, 'leader'),
      spawnFn: stuckSpawn,
      spawnWatcher: fakeSpawner().spawnWatcher,
      log: () => {},
      now: () => 1,
    });
    host.tick();
    assert.equal(spawned.filter((argv) => argv[0] === 'reap').length, 2, 'the third Leader waits for a later tick');
  });

  it('leaves both reap slots to Leaders with work while another waits out its empty-scan backoff', async () => {
    const dir = scratch();
    // terminal-1 has nothing to close; the other two each hold a dead worker inside its grace period.
    const { calls, spawnFn, spawnWatcher } = fakeSpawner((args) => JSON.stringify({
      cmd: 'reap',
      ok: true,
      candidates: leaderArg(args) === 'terminal-1' ? [] : [{ terminal: `worker-of-${leaderArg(args)}`, why: 'run state ended' }],
    }));
    let clock = 0;
    const host = createLeaderFleetHost({
      leaders: () => ['terminal-1', 'terminal-2', 'terminal-3'],
      jobsRoot: () => dir,
      runsDir: () => dir,
      configDir: () => path.join(dir, 'config'),
      ledgerDir: () => path.join(dir, 'leader'),
      keepWorkers: () => false,
      now: () => clock,
      spawnFn, spawnWatcher, log: () => {},
    });
    host.tick();
    await flush();
    const firstTick = calls.length;
    clock += 1_000;
    host.tick();
    await flush();
    assert.deepEqual(calls.slice(firstTick).map((c) => leaderArg(c.args)).sort(), ['terminal-2', 'terminal-3']);
    host.stop();
  });

  it('gives every Leader a reap pass in turn when more Leaders than slots need one on each tick', async () => {
    const dir = scratch();
    const { calls, spawnFn, spawnWatcher } = fakeSpawner((args) => JSON.stringify({
      cmd: 'reap',
      ok: true,
      candidates: [{ terminal: `worker-of-${leaderArg(args)}`, why: 'run state ended' }],
    }));
    let clock = 0;
    const host = createLeaderFleetHost({
      leaders: () => ['terminal-1', 'terminal-2', 'terminal-3'],
      jobsRoot: () => dir,
      runsDir: () => dir,
      configDir: () => path.join(dir, 'config'),
      ledgerDir: () => path.join(dir, 'leader'),
      keepWorkers: () => false,
      now: () => clock,
      spawnFn, spawnWatcher, log: () => {},
    });
    for (let pass = 0; pass < 3; pass += 1) {
      host.tick();
      await flush();
      clock += 1_000;
    }
    const served: Record<string, number> = {};
    for (const call of calls) {
      const leader = leaderArg(call.args) ?? '?';
      served[leader] = (served[leader] ?? 0) + 1;
    }
    assert.deepEqual(served, { 'terminal-1': 2, 'terminal-2': 2, 'terminal-3': 2 });
    host.stop();
  });

  it('kills a one-shot script that never answers, so the next tick starts a clean pass', async () => {
    const dir = scratch();
    writeJob(dir, 'done-1', 'verified', 'terminal-1');
    const children: FakeChild[] = [];
    const stubbornSpawn = ((exec: string, argv: string[]) => {
      const child = new FakeChild(argv.slice(1));
      // A bridge call that never returns: the child ignores the kill and never emits close.
      child.kill = () => {
        child.killed = true;
        return true;
      };
      children.push(child);
      return child as unknown as ReturnType<typeof spawnProcess>;
    }) as unknown as typeof spawnProcess;
    const logs: string[] = [];

    const host = createLeaderFleetHost({
      leaders: () => ['terminal-1'],
      jobsRoot: () => dir,
      runsDir: () => dir,
      configDir: () => path.join(dir, 'config'),
      ledgerDir: () => path.join(dir, 'leader'),
      spawnFn: stubbornSpawn,
      spawnWatcher: fakeSpawner().spawnWatcher,
      scriptTimeoutMs: 5,
      log: (message) => { logs.push(message); },
      now: () => 1,
    });
    host.tick();
    assert.equal(children.length, 1, 'the first pass starts one reap');
    await new Promise((resolve) => setTimeout(resolve, 20));
    const first = children[0];
    assert.ok(first);
    assert.equal(first.killed, true, 'the stuck child is killed');
    assert.ok(logs.some((line) => /timed out/.test(line)), 'the timeout is logged, not silent');
    host.tick();
    assert.equal(children.length, 2, 'the pass released, so the next tick is free to start again');
    assert.equal(children.filter((child) => child.killed).length, 1, 'only the stuck pass was killed');
  });

  it('backs off empty reap --list scans when jobs are unchanged and wakes immediately on job change', async () => {
    const dir = scratch();
    writeJob(dir, 'done-1', 'closed', 'terminal-1');
    const { calls, spawnFn, spawnWatcher } = fakeSpawner((args) =>
      args.includes('reap') && args.includes('--list')
        ? JSON.stringify({ cmd: 'reap', ok: true, candidates: [] })
        : '',
    );
    let clock = 1_000_000;
    const host = createLeaderFleetHost({
      leaders: () => ['terminal-1'],
      jobsRoot: () => dir,
      runsDir: () => dir,
      configDir: () => path.join(dir, 'config'),
      ledgerDir: () => path.join(dir, 'leader'),
      spawnFn,
      spawnWatcher,
      tickMs: 60_000,
      now: () => clock,
      log: () => {},
    });

    // Tick 1: probes once and records empty-reap backoff (2 * tickMs = 120s).
    host.tick();
    await flush();
    assert.equal(calls.filter((c) => c.args.includes('--list')).length, 1);

    // Tick 2 at +60s: still inside cooldown -> 0 spawns!
    clock += 60_000;
    host.tick();
    await flush();
    assert.equal(calls.filter((c) => c.args.includes('--list')).length, 1, 'idle tick skips redundant empty reap scan');

    // A new job arrives -> jobsSignature changes -> cooldown resets immediately!
    writeJob(dir, 'done-2', 'verified', 'terminal-1');
    clock += 1_000;
    host.tick();
    await flush();
    assert.equal(calls.filter((c) => c.args.includes('--list')).length, 2, 'job set change resets empty-reap cooldown immediately');
    host.stop();
  });
});

describe('autonomy pane observation', () => {
  it('writes a fresh main.json on every tick only while the ledger opted in, listing Leaders of open jobs too', () => {
    const dir = scratch();
    const jobs = path.join(dir, 'jobs');
    const ledger = path.join(dir, 'ledger');
    const runs = path.join(dir, 'runs');
    const autonomy = path.join(ledger, 'autonomy');
    const main = path.join(autonomy, 'main.json');
    fs.mkdirSync(runs, { recursive: true });
    writeJob(jobs, 'orphaned', 'open', 'terminal-9');
    writeJob(jobs, 'finished', 'verified', 'terminal-8');
    const { spawnFn, spawnWatcher } = fakeSpawner();
    const logs: string[] = [];
    let clock = 1_000_000;
    const host = createLeaderFleetHost({
      leaders: () => ['terminal-1'],
      jobsRoot: () => jobs,
      configDir: () => dir,
      runsDir: () => runs,
      ledgerDir: () => ledger,
      spawnFn,
      spawnWatcher,
      now: () => clock,
      keepWorkers: () => true,
      log: (line) => logs.push(line),
      paneObservation: { session: () => undefined, workspaces: () => [] },
    });
    try {
      host.tick();
      assert.equal(fs.existsSync(autonomy), false, 'nothing is written before the opt-in');

      fs.mkdirSync(autonomy, { recursive: true });
      fs.writeFileSync(path.join(autonomy, 'observe-main'), '', 'utf8');
      host.tick();
      assert.deepEqual(JSON.parse(fs.readFileSync(main, 'utf8')), {
        schema: 1,
        observedAt: 1_000_000,
        pid: process.pid,
        leaders: [{ terminal: 'terminal-1', state: 'absent' }, { terminal: 'terminal-9', state: 'absent' }],
      });
      clock += 60_000;
      host.tick();
      assert.deepEqual(JSON.parse(fs.readFileSync(main, 'utf8')).leaders, [
        { terminal: 'terminal-1', state: 'absent', absentSince: 1_000_000 },
        { terminal: 'terminal-9', state: 'absent', absentSince: 1_000_000 },
      ], 'the done job of terminal-8 lists nobody');

      fs.rmSync(main);
      fs.mkdirSync(main);
      clock += 60_000;
      host.tick();
      clock += 60_000;
      host.tick();
      assert.equal(logs.filter((line) => line.startsWith('autonomy pane observation not written')).length, 1, 'a repeated failure is logged once');
    } finally {
      host.stop();
    }
  });
});
