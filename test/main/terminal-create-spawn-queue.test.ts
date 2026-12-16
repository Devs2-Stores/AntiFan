// terminal-create-spawn-queue.test.ts - integration tests across all wired spawn paths:
// Path A: terminal.create / terminal.list / terminal.close + SpawnQueue auto-drain + Leader inbox
// Path B: leader-job.mjs dispatch -> queue -> status/needs-me -> queue cancel / wait-any spawned
// Path D: Local Automation Runner + AutomationScheduler queuing & auto-drain

import { after, before, describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { TerminalManager } from '../../src/main/browser/terminal-manager';
import { CapabilityCatalogue } from '../../src/main/tools/capability-catalogue';
import {
  registerTerminalCapabilities,
  resolveHomeBaseTerminal,
  isLiveSplitOf,
  isLiveTerminal,
  type TerminalCapabilityDeps,
  type TerminalOwnershipPort,
} from '../../src/main/tools/terminal-capabilities';
import { LeaderRegistry } from '../../src/main/leader/leader-registry';
import {
  registerLeaderPlacementAdoptPort,
  registerLeaderPlacementPort,
  type LeaderPlacementRequest,
  type LeaderPlacementResult,
} from '../../src/main/leader/leader-runtime';
import { SpawnQueue, readQueueEvents } from '../../src/main/spawn/spawn-queue';
import {
  probeMachinePressure,
  setMachinePressureProbeOverride,
  type MachinePressureProbeOptions,
  type MachinePressureVerdict,
} from '../../src/main/spawn/machine-pressure-probe';
import { AutomationStore } from '../../src/main/automation/store';
import { runAutomation } from '../../src/main/automation/runner';
import { AutomationScheduler } from '../../src/main/automation/scheduler';
import {
  CapabilityError,
  issueRuntimeLease,
  makeControlPlaneId,
} from '../../src/shared/control-plane-contracts';

const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-spawn-queue-e2e-'));
const PREV_ENV = new Map<string, string | undefined>();
for (const k of ['ANTIFAN_DATA_ROOT', 'ANTIFAN_CONFIG_DIR', 'ANTIFAN_SPAWN_PROBE_TEST_OVERRIDE']) {
  PREV_ENV.set(k, process.env[k]);
}
process.env.ANTIFAN_DATA_ROOT = path.join(SCRATCH, 'data');
process.env.ANTIFAN_CONFIG_DIR = path.join(SCRATCH, 'config');
fs.mkdirSync(process.env.ANTIFAN_DATA_ROOT, { recursive: true });
fs.mkdirSync(process.env.ANTIFAN_CONFIG_DIR, { recursive: true });

before(() => {
  setMachinePressureProbeOverride(null);
});

after(() => {
  setMachinePressureProbeOverride(null);
  LeaderRegistry.resetInstance();
  for (const [k, v] of PREV_ENV.entries()) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    fs.rmSync(SCRATCH, { recursive: true, force: true });
  } catch {}
});

function makeSyntheticProbe(host: { freeMb: number }) {
  return (opts: MachinePressureProbeOptions = {}) =>
    probeMachinePressure({
      ...opts,
      configDir: undefined,
      env: {},
      freemem: () => host.freeMb * 1024 * 1024,
      totalmem: () => 16 * 1024 * 1024 * 1024,
      cpus: () => [{ model: 'mock', speed: 2400, times: { user: 100, nice: 0, sys: 20, idle: 880, irq: 0 } }],
      sleep: async () => {},
      readCommit: () => ({ source: 'injected', availMb: 8192 }),
    });
}

function makeLeaderHarness(
  dataRoot: string,
  host: { freeMb: number },
  extraDeps: Partial<TerminalCapabilityDeps> = {}
) {
  const projectId = makeControlPlaneId('project');
  const workspaceId = makeControlPlaneId('workspace');
  const lease = issueRuntimeLease(projectId, workspaceId, 60_000, 1);
  const catalogue = new CapabilityCatalogue({
    runtime: { mode: 'standalone', lifecycle: 'active' },
    projectId,
    workspaceId,
    runtimeId: lease.runtimeId,
    hostEpoch: 1,
    getActiveLease: () => lease,
  });

  const liveSessions = new Map<
    string,
    {
      id: string;
      name: string;
      cwd: string;
      capsuleId: string;
      state: string;
      splitOf?: string;
      isSplit?: boolean;
      shellPid?: number;
      altScreen?: boolean;
    }
  >();
  liveSessions.set('terminal-leader', { id: 'terminal-leader', name: 'Leader', cwd: 'E:/Work', capsuleId: 'cap-lead', state: 'running' });

  let splitSeq = 0;
  const fakeManager = {
    listSessions: () => [...liveSessions.values()].map((s) => ({ ...s })),
    getSession: (id: string) => liveSessions.get(id),
    getActiveSessionId: () => 'terminal-leader',
    createSession: async (cwd?: string) => {
      const id = `terminal-base-${++splitSeq}`;
      liveSessions.set(id, { id, name: id, cwd: cwd || 'E:/Work', capsuleId: 'default', state: 'running' });
      return id;
    },
    createSplitSession: async (parentId: string, cwd?: string) => {
      const id = `terminal-split-${++splitSeq}`;
      liveSessions.set(id, { id, name: id, cwd: cwd || 'E:/Work', capsuleId: 'cap-lead', state: 'running', splitOf: parentId, isSplit: true });
      return id;
    },
    closeSession: async (id: string) => liveSessions.delete(id),
    closeSplitSession: async (id: string) => liveSessions.delete(id),
    writeTo: async () => true,
    resizeTo: () => {},
    waitTerminal: async () => ({ satisfied: true }),
    markSessionAgent: () => {},
  } as unknown as TerminalManager;

  const syntheticProbe = makeSyntheticProbe(host);
  const spawnQueue = new SpawnQueue({
    dataRoot,
    pollMs: 60_000,
    rampUpReserveMs: 0,
    probe: syntheticProbe,
  });

  const homes: Record<string, string> = {
    'att-leader': 'terminal-leader',
    'att-worker': 'terminal-worker-home',
  };

  const ownership: TerminalOwnershipPort = {
    ownerTabId: (attachmentId: string) => `tab-${attachmentId}`,
    homeTerminalId: (attachmentId: string) => resolveHomeBaseTerminal(fakeManager, [homes[attachmentId]]),
    isHomeSplit: (homeId: string, terminalId: string) => isLiveSplitOf(fakeManager, homeId, terminalId),
    originTerminalId: (attachmentId: string) => homes[attachmentId],
    tabAffiliation: () => ({ live: true }),
    isLeader: (homeId: string) => LeaderRegistry.getInstance().isLeader(homeId),
    isLiveTerminal: (terminalId: string) => isLiveTerminal(fakeManager, terminalId),
  };

  const deps: TerminalCapabilityDeps = {
    spawnQueue,
    installedHooksStale: () => [],
    freeMemoryBytes: () => host.freeMb * 1024 * 1024,
    probePressure: syntheticProbe,
    ...extraDeps,
  };

  registerTerminalCapabilities(catalogue, fakeManager, ownership, deps);

  const ctxFor = (attachmentId: string, grant: 'read' | 'write' = 'write') => ({
    attachmentId,
    runId: 'run-spawn-test',
    attemptId: 'attempt-spawn-test',
    projectId,
    workspaceId,
    backendId: 'backend-spawn-test',
    hostEpoch: 1,
    invocationId: 'inv-spawn-test',
    lease,
    leaseToken: lease.token,
    grant,
  });

  return { catalogue, spawnQueue, liveSessions, ctxFor };
}

describe('Path A: terminal.create -> FIFO SpawnQueue -> auto-spawn -> Leader wake', () => {
  it('queues Leader terminal.create under low RAM, exposes in terminal.list, auto-spawns on RAM recovery, and wakes Leader inbox', async () => {
    LeaderRegistry.resetInstance();
    LeaderRegistry.getInstance().setLeader('terminal-leader', true);
    const dataRoot = fs.mkdtempSync(path.join(SCRATCH, 'path-a-'));
    const host = { freeMb: 1200 };
    const { catalogue, spawnQueue, liveSessions, ctxFor } = makeLeaderHarness(dataRoot, host);

    let mintedCount = 0;
    const release = registerLeaderPlacementPort({
      placeTerminal: async (req: LeaderPlacementRequest): Promise<LeaderPlacementResult> => {
        const id = `terminal-minted-${++mintedCount}`;
        liveSessions.set(id, { id, name: req.name || id, cwd: req.cwd, capsuleId: 'cap-w', state: 'running' });
        return { ok: true, sessionId: id, capsuleId: 'cap-w', minted: { capsuleId: 'cap-w' } };
      },
    });
    const releaseAdopt = registerLeaderPlacementAdoptPort({
      adoptTerminal: async ({ sessionId }) => {
        assert.ok(liveSessions.has(sessionId));
        return { ownerKey: 'project:p1', capsuleId: 'cap-w', mintedProjectId: 'p1' };
      },
    });

    try {
      // 1. Low RAM -> terminal.create queues instead of refusing.
      const queued = (await catalogue.dispatch(
        'terminal.create',
        { cwd: 'E:/Work/apps/AntiFan', name: 'Worker A', workerKind: 'agy' },
        ctxFor('att-leader'),
      )) as { queued: boolean; ticketId: string; position: number; reasons: string[] };

      assert.equal(queued.queued, true);
      assert.match(queued.ticketId, /^sq-/);
      assert.equal(queued.position, 1);
      assert.ok(queued.reasons.some((r) => /2048 MB reserve floor/.test(r)));
      assert.equal(mintedCount, 0, 'must not spawn PTY while RAM is below floor');
      assert.equal(spawnQueue.hasActiveTimer, true, 'queue timer must arm once ticket is pending');

      // 2. terminal.list surfaces spawnQueue backlog.
      const listed = (await catalogue.dispatch('terminal.list', { includeBuffer: false }, ctxFor('att-leader', 'read'))) as {
        spawnQueue?: { count: number; pending: Array<{ ticketId: string; position: number }> };
      };
      assert.equal(listed.spawnQueue?.count, 1);
      assert.equal(listed.spawnQueue?.pending[0]?.ticketId, queued.ticketId);

      // 3. Raise freeMb -> drainOnce auto-spawns worker, registers it, writes events + Leader inbox, and clears timer.
      host.freeMb = 6000;
      const drain = await spawnQueue.drainOnce();
      assert.equal(drain.spawned.length, 1);
      assert.equal(drain.spawned[0]?.ticketId, queued.ticketId);
      assert.equal(mintedCount, 1);
      assert.equal(LeaderRegistry.getInstance().workerOf('terminal-minted-1')?.leaderId, 'terminal-leader');
      assert.equal(LeaderRegistry.getInstance().workerOf('terminal-minted-1')?.ownerKey, 'project:p1');
      LeaderRegistry.resetInstance();
      assert.equal(LeaderRegistry.getInstance().mintedOf('terminal-minted-1')?.mintedProjectId, 'p1');
      assert.equal(spawnQueue.hasActiveTimer, false, 'idle timer must stop once queue drains');

      const events = readQueueEvents({ dataRoot, leaderId: 'terminal-leader' });
      assert.ok(
        events.some(
          (e) =>
            e.event === 'spawned' &&
            e.ticketId === queued.ticketId &&
            e.result && typeof e.result === 'object' &&
            'sessionId' in e.result && e.result.sessionId === 'terminal-minted-1' &&
            'ownerKey' in e.result && e.result.ownerKey === 'project:p1',
        ),
      );

      const inboxPath = path.join(dataRoot, 'leader', 'terminal-leader', 'inbox.jsonl');
      const inbox = fs.readFileSync(inboxPath, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
      assert.ok(inbox.some((row) => row.kind === 'spawned' && row.ticketId === queued.ticketId && row.terminal === 'terminal-minted-1'));
    } finally {
      releaseAdopt();
      await spawnQueue.dispose();
      release();
    }
  });

  it('queues agent split terminal.create on low RAM, supports cancel via terminal.close, and always attaches canQueue:true to TERMINAL_LIMIT', async () => {
    const dataRoot = fs.mkdtempSync(path.join(SCRATCH, 'path-a-split-'));
    const host = { freeMb: 1200 };
    const { catalogue, spawnQueue, liveSessions, ctxFor } = makeLeaderHarness(dataRoot, host);
    liveSessions.set('terminal-worker-home', { id: 'terminal-worker-home', name: 'Home', cwd: 'E:/Work', capsuleId: 'cap-lead', state: 'running' });

    try {
      // Agent split under low RAM queues by default.
      const queued = (await catalogue.dispatch('terminal.create', { cwd: 'E:/Work', workerKind: 'shell' }, ctxFor('att-worker'))) as {
        queued: boolean;
        ticketId: string;
        position: number;
      };
      assert.equal(queued.queued, true);
      assert.match(queued.ticketId, /^sq-/);

      // Cancel via terminal.close { sessionId: ticketId }
      const closed = (await catalogue.dispatch('terminal.close', { sessionId: queued.ticketId }, ctxFor('att-worker'))) as {
        cancelled: boolean;
        closed: boolean;
      };
      assert.equal(closed.cancelled, true);
      assert.equal(spawnQueue.hasActiveTimer, false);

      // Explicit queue:false returns TERMINAL_LIMIT with canQueue:true
      await assert.rejects(
        () => catalogue.dispatch('terminal.create', { cwd: 'E:/Work', workerKind: 'shell', queue: false }, ctxFor('att-worker')),
        (err: unknown) => err instanceof CapabilityError && err.code === 'TERMINAL_LIMIT' && err.details?.canQueue === true,
      );
    } finally {
      await spawnQueue.dispose();
    }
  });
});

describe('Path D: Automation Runner & Scheduler RAM gate + FIFO queue', () => {
  it('queues deduplicated automation run on low RAM and executes automatically once RAM recovers', async () => {
    const root = fs.mkdtempSync(path.join(SCRATCH, 'path-d-'));
    const store = new AutomationStore(root);
    const created = store.create({
      name: 'RAM Gated Job',
      schedule: '*/5 * * * *',
      command: `"${process.execPath}" -e "console.log('auto-ran-ok')"`,
      cwd: root,
    });

    const host = { freeMb: 1100 };
    const queue = new SpawnQueue({
      dataRoot: root,
      pollMs: 60_000,
      rampUpReserveMs: 0,
      probe: makeSyntheticProbe(host),
    });

    try {
      // Direct runAutomation queues instead of running when RAM is low.
      setMachinePressureProbeOverride({ freeMb: 1100, totalMb: 16384, cpuPct: 10, lagMs: 1 });
      const rec1 = await runAutomation(store, created.id, { trigger: 'manual', spawnQueue: queue });
      assert.equal(rec1.status, 'queued');
      assert.match(String(rec1.ticketId), /^sq-/);
      assert.equal(rec1.queuePosition, 1);

      // Deduplicated: second enqueue returns the same ticketId.
      const rec2 = await runAutomation(store, created.id, { trigger: 'scheduled', spawnQueue: queue });
      assert.equal(rec2.status, 'queued');
      assert.equal(rec2.ticketId, rec1.ticketId);

      // Register AutomationScheduler executor and recover RAM -> auto-runs!
      const scheduler = new AutomationScheduler({ store, persistState: false, spawnQueue: queue });
      scheduler.start();
      try {
        host.freeMb = 6000;
        setMachinePressureProbeOverride({ freeMb: 6000, totalMb: 16384, cpuPct: 10, lagMs: 1 });
        const drain = await queue.drainOnce();
        assert.equal(drain.spawned.length, 1);
        assert.equal(drain.spawned[0]?.ticketId, rec1.ticketId);
        assert.equal(queue.hasActiveTimer, false);

        const runs = store.listRuns({ automationId: created.id });
        const okRun = runs.find((r) => r.status === 'ok');
        assert.ok(okRun, 'queued automation should have executed to status=ok');
        assert.match(okRun.stdoutTail, /auto-ran-ok/);
      } finally {
        scheduler.stop();
      }
    } finally {
      setMachinePressureProbeOverride(null);
      await queue.dispose();
    }
  });
});

describe('Path B: leader-job.mjs dispatch -> queue -> status/needs-me -> wait-any spawned', () => {
  it('enqueues dispatch on low RAM, surfaces in status/needs-me/queue, and drains via wait-any on recovery', () => {
    const repoRoot = path.resolve(__dirname, '..', '..', '..');
    const cli = path.join(repoRoot, 'scripts', 'leader', 'leader-job.mjs');
    const worldDir = fs.mkdtempSync(path.join(SCRATCH, 'path-b-'));
    const jobsDir = path.join(worldDir, 'jobs');
    const runsDir = path.join(worldDir, 'runtime', 'runs');
    const cfgDir = path.join(worldDir, 'config');
    fs.mkdirSync(jobsDir, { recursive: true });
    fs.mkdirSync(runsDir, { recursive: true });
    fs.mkdirSync(cfgDir, { recursive: true });

    const baseEnv: NodeJS.ProcessEnv = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (!k.startsWith('ANTIFAN_') && k !== 'ELECTRON_RUN_AS_NODE' && k !== 'SUPER_CORE_DB') baseEnv[k] = v;
    }
    Object.assign(baseEnv, {
      LEADER_JOBS_ROOT: jobsDir,
      LEADER_RUNS_DIR: runsDir,
      ANTIFAN_DATA_ROOT: worldDir,
      ANTIFAN_CONFIG_DIR: cfgDir,
      ANTIFAN_TERMINAL_SESSION_ID: 'terminal-lead-b',
      LEADER_LEARN: 'off',
      LEADER_AGY_BIN: '',
      OMP_CONFIG_FILE: path.join(worldDir, 'no-omp', 'config.yml'),
      WORK_ROOT: path.join(worldDir, 'work'),
      AGY_SETTINGS_PATH: path.join(worldDir, 'agy', 'settings.json'),
    });

    const runCli = (args: string[], extraEnv: NodeJS.ProcessEnv = {}) => {
      const r = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', env: { ...baseEnv, ...extraEnv } });
      const lines = (r.stdout || '').split(/\r?\n/).filter((l) => l.startsWith('{')).map((l) => JSON.parse(l));
      return { code: r.status, lines, last: lines.at(-1), stdout: r.stdout, stderr: r.stderr };
    };

    const init = runCli(['init', '--slug', 'qjob', '--issue-id', '77', '--shop', 'demo.shop', '--no-sheet']);
    assert.equal(init.code, 0, init.stderr);
    const jobDir = init.last.jobDir as string;
    const promptFile = path.join(worldDir, 'p1.md');
    fs.writeFileSync(promptFile, 'Do work. issue 77 host Taiz shop demo.shop.\nGhi report vào {{REPORT_PATH}}\n');

    // 1. Dispatch under low RAM -> queued:true
    const lowEnv = { ANTIFAN_SPAWN_PROBE_TEST_OVERRIDE: JSON.stringify({ freeMb: 1200, totalMb: 16384, cpuPct: 12, lagMs: 1 }) };
    const disp = runCli(['dispatch', '--job', jobDir, '--worker', 'terminal-w7', '--prompt', promptFile, '--tier', 'standard'], lowEnv);
    assert.equal(disp.code, 0, disp.stderr);
    assert.equal(disp.last.queued, true);
    assert.match(String(disp.last.ticketId), /^sq-/);
    assert.equal(disp.last.position, 1);

    // 2. status & needs-me & queue list display the queued ticket
    const st = runCli(['status', '--leader', 'terminal-lead-b'], lowEnv);
    assert.equal(st.code, 0, st.stderr);
    assert.equal(st.last.spawnQueue.count, 1);
    assert.equal(st.last.spawnQueue.pending[0].ticketId, disp.last.ticketId);

    const nm = runCli(['needs-me', '--leader', 'terminal-lead-b'], lowEnv);
    assert.equal(nm.code, 0, nm.stderr);
    assert.equal(nm.last.spawnQueue.count, 1);
    assert.match(String(nm.last.text), /Spawn queue \(1 pending/);

    const ql = runCli(['queue', 'list', '--leader', 'terminal-lead-b'], lowEnv);
    assert.equal(ql.code, 0, ql.stderr);
    assert.equal(ql.last.count, 1);

    // 3. Raise free RAM -> wait-any drains leader-dispatch ticket and emits event:'spawned'!
    const highEnv = { ANTIFAN_SPAWN_PROBE_TEST_OVERRIDE: JSON.stringify({ freeMb: 7000, totalMb: 16384, cpuPct: 10, lagMs: 1 }) };
    const waited = runCli(['wait-any', '--leader', 'terminal-lead-b', '--poll-ms', '50', '--timeout-min', '0.1'], highEnv);
    assert.equal(waited.code, 0, waited.stderr);
    assert.equal(waited.last.event, 'spawned');
    assert.equal(waited.last.ticketId, disp.last.ticketId);
    assert.equal(waited.last.result?.ok, true);
    assert.equal(waited.last.result?.round, 1);

    // Confirm queue is now empty and job moved to dispatched.
    const qlAfter = runCli(['queue', 'list', '--leader', 'terminal-lead-b'], highEnv);
    assert.equal(qlAfter.last.count, 0);
    const jobJson = JSON.parse(fs.readFileSync(path.join(jobDir, 'job.json'), 'utf8'));
    assert.equal(jobJson.state, 'dispatched');
    assert.equal(jobJson.rounds.length, 1);
  });

  it('auto-reprobes and drains externally enqueued leader-dispatch tickets via main SpawnQueue watcher without wait-any', async () => {
    const worldDir = fs.mkdtempSync(path.join(SCRATCH, 'path-c-'));
    const executed: string[] = [];
    let cpuPct = 96.7;
    let probes = 0;

    let cpuSampleTick = 0;
    const queue = new SpawnQueue({
      dataRoot: worldDir,
      pollMs: 40,
      probe: async (opts) => {
        probes += 1;
        return probeMachinePressure({
          ...opts,
          configDir: undefined,
          env: {},
          freemem: () => 4096 * 1024 * 1024,
          totalmem: () => 16 * 1024 * 1024 * 1024,
          cpus: () => {
            cpuSampleTick += 1;
            const busy = Math.round(cpuPct * 10);
            const idle = Math.max(0, 1000 - busy);
            return [{ model: 'mock', speed: 2400, times: { user: cpuSampleTick * busy, nice: 0, sys: 0, idle: cpuSampleTick * idle, irq: 0 } }];
          },
          sleep: async () => {},
          readCommit: () => ({ source: 'injected', availMb: 8192 }),
        });
      },
    });
    const projectId = makeControlPlaneId('project');
    const workspaceId = makeControlPlaneId('workspace');
    const lease = issueRuntimeLease(projectId, workspaceId, 60_000, 1);
    const catalogue = new CapabilityCatalogue({
      runtime: { mode: 'standalone', lifecycle: 'active' },
      projectId,
      workspaceId,
      runtimeId: lease.runtimeId,
      hostEpoch: 1,
      getActiveLease: () => lease,
    });
    const fakeTerm = {
      listSessions: () => [],
      getSession: () => undefined,
      getActiveSessionId: () => '',
      createSession: async () => 'terminal-fake-1',
      createSplitSession: async () => 'terminal-fake-split-1',
      closeSession: async () => true,
      closeSplitSession: async () => true,
      writeTo: async () => true,
      resizeTo: () => {},
      waitTerminal: async () => ({ satisfied: true }),
      markSessionAgent: () => {},
    } as unknown as TerminalManager;
    registerTerminalCapabilities(catalogue, fakeTerm, undefined, {
      spawnQueue: queue,
      executeQueuedLeaderDispatch: async (ticket) => {
        executed.push(ticket.ticketId);
        return { ok: true, worker: ticket.payload?.worker };
      },
    });
    queue.startWatching?.();

    try {
      // External CLI writes a leader-dispatch ticket directly into queue.json and exits.
      const externalCliQueue = new SpawnQueue({ dataRoot: worldDir, pollMs: 60_000 });
      const enq = externalCliQueue.enqueue({
        source: 'leader-dispatch',
        kind: 'agy',
        leaderId: 'terminal-2047',
        reasons: ['CPU 96.7% > 90% ceiling'],
        probe: { ok: false, freeMb: 2759, reserveMb: 2048, cpuPct: 96.7, sampledAt: Date.now() } as unknown as MachinePressureVerdict,
        payload: { jobDir: 'E:/Work/scratch/leader/261215-2253-antifan-tab-status', worker: 'terminal-2334' },
      });
      externalCliQueue.stop();
      const createdAt = queue.get(enq.ticketId)!.createdAt;

      const blockedDeadline = Date.now() + 2500;
      while (Date.now() < blockedDeadline && probes < 2) {
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.ok(probes >= 1, 'main SpawnQueue watcher must re-probe leader-dispatch ticket automatically');
      const mid = queue.get(enq.ticketId)!;
      assert.equal(mid.status, 'queued');
      assert.ok((mid.lastProbeAt ?? 0) > createdAt, 'lastProbeAt must advance while blocked');

      cpuPct = 55;
      const spawnDeadline = Date.now() + 2500;
      while (Date.now() < spawnDeadline && executed.length === 0) {
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.deepEqual(executed, [enq.ticketId]);
      assert.equal(queue.get(enq.ticketId)?.status, 'spawned');
    } finally {
      await queue.dispose();
    }
  });

  it('deduplicates named Leader terminal.create across queue + retry so no duplicate pane is minted (friction #7)', async () => {
    LeaderRegistry.resetInstance();
    LeaderRegistry.getInstance().setLeader('terminal-leader', true);
    const dataRoot = fs.mkdtempSync(path.join(SCRATCH, 'path-a-dedupe-'));
    const host = { freeMb: 1200 };
    const { catalogue, spawnQueue, liveSessions, ctxFor } = makeLeaderHarness(dataRoot, host);

    let mintedCount = 0;
    const release = registerLeaderPlacementPort({
      placeTerminal: async (req: LeaderPlacementRequest): Promise<LeaderPlacementResult> => {
        const id = `terminal-minted-${++mintedCount}`;
        liveSessions.set(id, { id, name: req.name || id, cwd: req.cwd, capsuleId: 'cap-w', state: 'running' });
        return { ok: true, sessionId: id, capsuleId: 'cap-w' };
      },
    });
    const releaseAdopt = registerLeaderPlacementAdoptPort({
      adoptTerminal: async () => ({ ownerKey: 'project:p1', capsuleId: 'cap-w' }),
    });

    try {
      // 1. First create under pressure queues ticket #1 for purity36-l12gate.
      const q1 = (await catalogue.dispatch(
        'terminal.create',
        { cwd: 'E:/Work/apps/AntiFan', name: 'purity36-l12gate', workerKind: 'agy' },
        ctxFor('att-leader'),
      )) as { queued?: boolean; ticketId?: string; deduplicated?: boolean };
      assert.equal(q1.queued, true);
      assert.ok(q1.ticketId);

      // 2. Retrying the same name while still under pressure deduplicates onto ticket #1 (no 2nd ticket).
      const q2 = (await catalogue.dispatch(
        'terminal.create',
        { cwd: 'E:/Work/apps/AntiFan', name: 'purity36-l12gate', workerKind: 'agy' },
        ctxFor('att-leader'),
      )) as { queued?: boolean; ticketId?: string; deduplicated?: boolean };
      assert.equal(q2.queued, true);
      assert.equal(q2.ticketId, q1.ticketId, 'repeat create under pressure must reuse existing queued ticket');
      assert.equal(q2.deduplicated, true);
      assert.equal(spawnQueue.list().count, 1);

      // 3. Host recovers -> Leader retries terminal.create with the same name -> mints ONCE and cancels stale queued ticket!
      host.freeMb = 6000;
      const created = (await catalogue.dispatch(
        'terminal.create',
        { cwd: 'E:/Work/apps/AntiFan', name: 'purity36-l12gate', workerKind: 'agy' },
        ctxFor('att-leader'),
      )) as { sessionId?: string; queued?: boolean };
      assert.equal(created.sessionId, 'terminal-minted-1');
      assert.equal(mintedCount, 1);

      // 4. Subsequent queue drain must NOT mint a second duplicate pane!
      await spawnQueue.kick();
      assert.equal(mintedCount, 1, 'old queued ticket must be cancelled/deduped so no duplicate purity36-l12gate pane is minted');
      assert.equal(spawnQueue.get(q1.ticketId!)?.status, 'cancelled');
    } finally {
      release();
      releaseAdopt();
      await spawnQueue.dispose();
    }
  });

  it('K3d: main executeQueuedLeaderDispatch auto-creates pane and dispatches queued --auto-create-worker tickets instead of failing with missing required --worker', async () => {
    const repoRoot = path.resolve(__dirname, '..', '..', '..');
    const cli = path.join(repoRoot, 'scripts', 'leader', 'leader-job.mjs');
    const worldDir = fs.mkdtempSync(path.join(SCRATCH, 'k3d-auto-create-'));
    const jobsDir = path.join(worldDir, 'jobs');
    const runsDir = path.join(worldDir, 'runtime', 'runs');
    const cfgDir = path.join(worldDir, 'config');
    fs.mkdirSync(jobsDir, { recursive: true });
    fs.mkdirSync(runsDir, { recursive: true });
    fs.mkdirSync(cfgDir, { recursive: true });

    const savedEnv = new Map<string, string | undefined>();
    const envOverrides: Record<string, string> = {
      ANTIFAN_DATA_ROOT: worldDir,
      ANTIFAN_CONFIG_DIR: cfgDir,
      LEADER_JOBS_ROOT: jobsDir,
      LEADER_RUNS_DIR: runsDir,
      LEADER_LEARN: 'off',
      LEADER_MAX_LIVE_WORKERS: '4',
      ANTIFAN_TERMINAL_SESSION_ID: 'terminal-leader',
      LEADER_AGY_BIN: '',
      OMP_CONFIG_FILE: path.join(worldDir, 'no-omp', 'config.yml'),
      WORK_ROOT: path.join(worldDir, 'work'),
      AGY_SETTINGS_PATH: path.join(worldDir, 'agy', 'settings.json'),
      NODE_TEST_CONTEXT: '1',
    };
    for (const [k, v] of Object.entries(envOverrides)) {
      savedEnv.set(k, process.env[k]);
      process.env[k] = v;
    }

    LeaderRegistry.resetInstance();
    LeaderRegistry.getInstance().setLeader('terminal-leader', true);
    const host = { freeMb: 6000 };
    const { spawnQueue, liveSessions } = makeLeaderHarness(worldDir, host);

    const minted: Array<{ id: string; name?: string; cwd?: string }> = [];
    const release = registerLeaderPlacementPort({
      placeTerminal: async (req: LeaderPlacementRequest): Promise<LeaderPlacementResult> => {
        const id = `terminal-k3d-${minted.length + 1}`;
        minted.push({ id, name: req.name, cwd: req.cwd });
        liveSessions.set(id, { id, name: req.name || id, cwd: req.cwd, capsuleId: 'cap-k3d', state: 'running' });
        return { ok: true, sessionId: id, capsuleId: 'cap-k3d', ownerKey: 'project:k3d' };
      },
    });
    const releaseAdopt = registerLeaderPlacementAdoptPort({
      adoptTerminal: async () => ({ ownerKey: 'project:k3d', capsuleId: 'cap-k3d' }),
    });

    try {
      const init = spawnSync(process.execPath, [cli, 'init', '--slug', 'hestia-k3c-repro', '--kind', 'adhoc', '--title', 'K3d repro'], {
        encoding: 'utf8',
        env: process.env,
      });
      assert.equal(init.status, 0, init.stderr);
      const initJson = JSON.parse(init.stdout.split(/\r?\n/).filter((l) => l.startsWith('{')).at(-1)!);
      const jobDir = initJson.jobDir as string;
      const fill = spawnSync(process.execPath, [cli, 'fill-task', '--job', jobDir, '--task', 'Reproduce auto-create queue drain.'], {
        encoding: 'utf8',
        env: process.env,
      });
      assert.equal(fill.status, 0, fill.stderr);

      // Enqueue the exact payload shape produced by quick-dispatch --auto-create-worker --queue
      const externalQ = new SpawnQueue({ dataRoot: worldDir, pollMs: 60_000 });
      const enq = externalQ.enqueue({
        source: 'leader-dispatch',
        kind: 'agy',
        leaderId: 'terminal-leader',
        jobDir,
        jobName: initJson.job,
        label: 'hestia-k3c-repro r1 (work)',
        reasons: ['TERMINAL_LIMIT: CPU 98.2% > 90% ceiling'],
        payload: {
          jobDir,
          worker: null,
          autoCreateWorker: true,
          workerTitle: 'Hestia K3c Repro',
          promptPath: initJson.promptPath,
          kind: 'work',
          explicitCli: 'agy',
          cli: 'agy',
          cwd: worldDir,
          tier: 'mechanical',
          noSend: true,
        },
      });
      externalQ.stop();

      // Main process SpawnQueue drains the ticket with its default executeQueuedLeaderDispatch
      const drain = await spawnQueue.drainOnce();
      assert.equal(drain.failed.length, 0, `unexpected drain failure: ${JSON.stringify(drain.failed)}`);
      assert.equal(drain.spawned.length, 1);
      assert.equal(drain.spawned[0]?.ticketId, enq.ticketId);
      assert.equal(minted.length, 1);
      assert.equal(minted[0]?.name, 'Hestia K3c Repro');

      const jobJson = JSON.parse(fs.readFileSync(path.join(jobDir, 'job.json'), 'utf8'));
      assert.equal(jobJson.state, 'dispatched');
      assert.equal(jobJson.rounds.length, 1);
      assert.equal(jobJson.rounds[0].worker.terminal, 'terminal-k3d-1');
      assert.equal(jobJson.spawnError, undefined);
    } finally {
      release();
      releaseAdopt();
      await spawnQueue.dispose();
      LeaderRegistry.resetInstance();
      for (const [k, v] of savedEnv.entries()) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it('K3d: main executeQueuedLeaderDispatch persists durable spawnError on job.json and surfaces in needs-me when pane creation fails', async () => {
    const repoRoot = path.resolve(__dirname, '..', '..', '..');
    const cli = path.join(repoRoot, 'scripts', 'leader', 'leader-job.mjs');
    const worldDir = fs.mkdtempSync(path.join(SCRATCH, 'k3d-fail-surface-'));
    const jobsDir = path.join(worldDir, 'jobs');
    const runsDir = path.join(worldDir, 'runtime', 'runs');
    const cfgDir = path.join(worldDir, 'config');
    fs.mkdirSync(jobsDir, { recursive: true });
    fs.mkdirSync(runsDir, { recursive: true });
    fs.mkdirSync(cfgDir, { recursive: true });

    const savedEnv = new Map<string, string | undefined>();
    const envOverrides: Record<string, string> = {
      ANTIFAN_DATA_ROOT: worldDir,
      ANTIFAN_CONFIG_DIR: cfgDir,
      LEADER_JOBS_ROOT: jobsDir,
      LEADER_RUNS_DIR: runsDir,
      LEADER_LEARN: 'off',
      ANTIFAN_TERMINAL_SESSION_ID: 'terminal-leader',
      NODE_TEST_CONTEXT: '1',
    };
    for (const [k, v] of Object.entries(envOverrides)) {
      savedEnv.set(k, process.env[k]);
      process.env[k] = v;
    }

    LeaderRegistry.resetInstance();
    LeaderRegistry.getInstance().setLeader('terminal-leader', true);
    const host = { freeMb: 6000 };
    const { spawnQueue } = makeLeaderHarness(worldDir, host);
    const release = registerLeaderPlacementPort({
      placeTerminal: async (): Promise<LeaderPlacementResult> => ({
        ok: false,
        reason: 'PLACEMENT_UNAVAILABLE',
        message: 'simulated placement failure',
      }),
    });

    try {
      const init = spawnSync(process.execPath, [cli, 'init', '--slug', 'hestia-k3d-fail', '--kind', 'adhoc', '--title', 'K3d fail test'], {
        encoding: 'utf8',
        env: process.env,
      });
      assert.equal(init.status, 0, init.stderr);
      const initJson = JSON.parse(init.stdout.split(/\r?\n/).filter((l) => l.startsWith('{')).at(-1)!);
      const jobDir = initJson.jobDir as string;

      const externalQ = new SpawnQueue({ dataRoot: worldDir, pollMs: 60_000 });
      const enq = externalQ.enqueue({
        source: 'leader-dispatch',
        kind: 'agy',
        leaderId: 'terminal-leader',
        jobDir,
        jobName: initJson.job,
        label: 'hestia-k3d-fail r1 (work)',
        reasons: ['TERMINAL_LIMIT: RAM'],
        payload: {
          jobDir,
          worker: null,
          autoCreateWorker: true,
          workerTitle: 'Hestia K3d Fail',
          promptPath: initJson.promptPath,
          kind: 'work',
          explicitCli: 'agy',
          cli: 'agy',
          cwd: worldDir,
          noSend: true,
        },
      });
      externalQ.stop();

      const drain = await spawnQueue.drainOnce();
      assert.equal(drain.failed.length, 1);
      assert.equal(drain.failed[0]?.ticketId, enq.ticketId);

      // 1. Durable error persisted onto job.json
      const jobJson = JSON.parse(fs.readFileSync(path.join(jobDir, 'job.json'), 'utf8'));
      assert.equal(jobJson.state, 'open');
      assert.equal(jobJson.spawnError?.event, 'failed');
      assert.equal(jobJson.spawnError?.ticketId, enq.ticketId);
      assert.match(String(jobJson.spawnError?.error ?? ''), /PLACEMENT_UNAVAILABLE|simulated placement failure/);

      // 2. Surfaced prominently in needs-me so Leader cannot miss a failed ticket
      const nm = spawnSync(process.execPath, [cli, 'needs-me', '--leader', 'terminal-leader'], {
        encoding: 'utf8',
        env: process.env,
      });
      assert.equal(nm.status, 0, nm.stderr);
      const nmJson = JSON.parse(nm.stdout.split(/\r?\n/).filter((l) => l.startsWith('{')).at(-1)!);
      assert.ok(nmJson.needsMe.includes(initJson.job), `expected ${initJson.job} in needsMe, got ${JSON.stringify(nmJson.needsMe)}`);
      const row = nmJson.rows.find((r: { job: string }) => r.job === initJson.job);
      assert.ok(row?.spawnError, 'needs-me row must carry spawnError');
      assert.match(String(row.blocking), /spawn queue failed/);
      assert.match(String(nmJson.text), /spawn queue failed/);
    } finally {
      release();
      await spawnQueue.dispose();
      LeaderRegistry.resetInstance();
      for (const [k, v] of savedEnv.entries()) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it('K3f: queued auto-create-worker tickets with the same title+cwd never reuse a pane from another job, a sleeping pane, or a busy pane', async () => {
    const repoRoot = path.resolve(__dirname, '..', '..', '..');
    const cli = path.join(repoRoot, 'scripts', 'leader', 'leader-job.mjs');
    const worldDir = fs.mkdtempSync(path.join(SCRATCH, 'k3f-no-misreuse-'));
    const jobsDir = path.join(worldDir, 'jobs');
    const runsDir = path.join(worldDir, 'runtime', 'runs');
    const cfgDir = path.join(worldDir, 'config');
    fs.mkdirSync(jobsDir, { recursive: true });
    fs.mkdirSync(runsDir, { recursive: true });
    fs.mkdirSync(cfgDir, { recursive: true });

    const savedEnv = new Map<string, string | undefined>();
    const envOverrides: Record<string, string> = {
      ANTIFAN_DATA_ROOT: worldDir,
      ANTIFAN_CONFIG_DIR: cfgDir,
      LEADER_JOBS_ROOT: jobsDir,
      LEADER_RUNS_DIR: runsDir,
      LEADER_LEARN: 'off',
      LEADER_MAX_LIVE_WORKERS: '8',
      ANTIFAN_TERMINAL_SESSION_ID: 'terminal-leader',
      LEADER_AGY_BIN: '',
      OMP_CONFIG_FILE: path.join(worldDir, 'no-omp', 'config.yml'),
      WORK_ROOT: path.join(worldDir, 'work'),
      AGY_SETTINGS_PATH: path.join(worldDir, 'agy', 'settings.json'),
      NODE_TEST_CONTEXT: '1',
    };
    for (const [k, v] of Object.entries(envOverrides)) {
      savedEnv.set(k, process.env[k]);
      process.env[k] = v;
    }

    LeaderRegistry.resetInstance();
    LeaderRegistry.getInstance().setLeader('terminal-leader', true);
    const host = { freeMb: 6000 };
    const processes: Array<{ pid: number; ppid: number }> = [
      { pid: 5001, ppid: 1 },
      { pid: 5002, ppid: 5001 }, // child process making shellPid 5001 busy
    ];
    const { spawnQueue, liveSessions } = makeLeaderHarness(worldDir, host, {
      readProcesses: async () => processes,
    });

    const minted: string[] = [];
    const release = registerLeaderPlacementPort({
      placeTerminal: async (req: LeaderPlacementRequest): Promise<LeaderPlacementResult> => {
        const id = `terminal-k3f-mint-${minted.length + 1}`;
        minted.push(id);
        liveSessions.set(id, { id, name: req.name || id, cwd: req.cwd, capsuleId: 'cap-k3f', state: 'running' });
        return { ok: true, sessionId: id, capsuleId: 'cap-k3f', ownerKey: 'project:k3f' };
      },
    });
    const releaseAdopt = registerLeaderPlacementAdoptPort({
      adoptTerminal: async () => ({ ownerKey: 'project:k3f', capsuleId: 'cap-k3f' }),
    });

    try {
      const mkJob = (slug: string) => {
        const init = spawnSync(process.execPath, [cli, 'init', '--slug', slug, '--kind', 'adhoc', '--title', slug], {
          encoding: 'utf8',
          env: process.env,
        });
        assert.equal(init.status, 0, init.stderr);
        const json = JSON.parse(init.stdout.split(/\r?\n/).filter((l) => l.startsWith('{')).at(-1)!);
        const fill = spawnSync(process.execPath, [cli, 'fill-task', '--job', json.jobDir, '--task', `Task ${slug}.`], {
          encoding: 'utf8',
          env: process.env,
        });
        assert.equal(fill.status, 0, fill.stderr);
        return json as { job: string; jobDir: string; promptPath: string };
      };
      const job1 = mkJob('k3f-same-name-1');
      const job2 = mkJob('k3f-same-name-2');

      const externalQ = new SpawnQueue({ dataRoot: worldDir, pollMs: 60_000 });
      const t1 = externalQ.enqueue({
        source: 'leader-dispatch',
        kind: 'agy',
        leaderId: 'terminal-leader',
        jobDir: job1.jobDir,
        jobName: job1.job,
        reasons: ['CPU 95%'],
        payload: {
          jobDir: job1.jobDir,
          worker: null,
          autoCreateWorker: true,
          workerTitle: 'Shared Worker',
          promptPath: job1.promptPath,
          kind: 'work',
          explicitCli: 'agy',
          cli: 'agy',
          cwd: worldDir,
          tier: 'mechanical',
          noSend: true,
        },
      });
      const t2 = externalQ.enqueue({
        source: 'leader-dispatch',
        kind: 'agy',
        leaderId: 'terminal-leader',
        jobDir: job2.jobDir,
        jobName: job2.job,
        reasons: ['CPU 95%'],
        payload: {
          jobDir: job2.jobDir,
          worker: null,
          autoCreateWorker: true,
          workerTitle: 'Shared Worker',
          promptPath: job2.promptPath,
          kind: 'work',
          explicitCli: 'agy',
          cli: 'agy',
          cwd: worldDir,
          tier: 'mechanical',
          noSend: true,
        },
      });
      externalQ.stop();

      // Seed two tempting trap panes created AFTER ticket enqueue with exact matching title+cwd:
      // one is sleeping, one has a busy child process. Neither may be reused.
      liveSessions.set('terminal-trap-sleeping', {
        id: 'terminal-trap-sleeping',
        name: 'Shared Worker',
        cwd: worldDir,
        capsuleId: 'cap-k3f',
        state: 'sleeping',
      });
      LeaderRegistry.getInstance().assignWorker('terminal-trap-sleeping', 'terminal-leader', 'Shared Worker', 'project:k3f');

      liveSessions.set('terminal-trap-busy', {
        id: 'terminal-trap-busy',
        name: 'Shared Worker',
        cwd: worldDir,
        capsuleId: 'cap-k3f',
        state: 'running',
        shellPid: 5001,
      });
      LeaderRegistry.getInstance().assignWorker('terminal-trap-busy', 'terminal-leader', 'Shared Worker', 'project:k3f');

      const drain = await spawnQueue.drainOnce();
      assert.equal(drain.failed.length, 0, `unexpected drain failure: ${JSON.stringify(drain.failed)}`);
      assert.equal(drain.spawned.length, 2);
      assert.deepEqual(minted, ['terminal-k3f-mint-1', 'terminal-k3f-mint-2']);

      const j1 = JSON.parse(fs.readFileSync(path.join(job1.jobDir, 'job.json'), 'utf8'));
      const j2 = JSON.parse(fs.readFileSync(path.join(job2.jobDir, 'job.json'), 'utf8'));
      assert.equal(j1.rounds[0]?.worker?.terminal, 'terminal-k3f-mint-1');
      assert.equal(j2.rounds[0]?.worker?.terminal, 'terminal-k3f-mint-2');
      assert.notEqual(t1.ticketId, t2.ticketId);
    } finally {
      release();
      releaseAdopt();
      await spawnQueue.dispose();
      LeaderRegistry.resetInstance();
      for (const [k, v] of savedEnv.entries()) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it('K3f: closes a newly minted idle pane when dispatch fails, but keeps it open when busy or ambiguous', async () => {
    const repoRoot = path.resolve(__dirname, '..', '..', '..');
    const cli = path.join(repoRoot, 'scripts', 'leader', 'leader-job.mjs');
    const worldDir = fs.mkdtempSync(path.join(SCRATCH, 'k3f-leak-cleanup-'));
    const jobsDir = path.join(worldDir, 'jobs');
    const runsDir = path.join(worldDir, 'runtime', 'runs');
    const cfgDir = path.join(worldDir, 'config');
    fs.mkdirSync(jobsDir, { recursive: true });
    fs.mkdirSync(runsDir, { recursive: true });
    fs.mkdirSync(cfgDir, { recursive: true });

    const savedEnv = new Map<string, string | undefined>();
    const envOverrides: Record<string, string> = {
      ANTIFAN_DATA_ROOT: worldDir,
      ANTIFAN_CONFIG_DIR: cfgDir,
      LEADER_JOBS_ROOT: jobsDir,
      LEADER_RUNS_DIR: runsDir,
      LEADER_LEARN: 'off',
      LEADER_MAX_LIVE_WORKERS: '8',
      ANTIFAN_TERMINAL_SESSION_ID: 'terminal-leader',
      NODE_TEST_CONTEXT: '1',
    };
    for (const [k, v] of Object.entries(envOverrides)) {
      savedEnv.set(k, process.env[k]);
      process.env[k] = v;
    }

    LeaderRegistry.resetInstance();
    LeaderRegistry.getInstance().setLeader('terminal-leader', true);
    const host = { freeMb: 6000 };
    let procTable: Array<{ pid: number; ppid: number }> | null = [
      { pid: 6101, ppid: 1 }, // idle shell (no child)
      { pid: 6201, ppid: 1 },
      { pid: 6202, ppid: 6201 }, // busy shell (has child process)
    ];
    const { spawnQueue, liveSessions } = makeLeaderHarness(worldDir, host, {
      readProcesses: async () => procTable,
    });

    let nextShellPid = 6101;
    const minted: string[] = [];
    const release = registerLeaderPlacementPort({
      placeTerminal: async (req: LeaderPlacementRequest): Promise<LeaderPlacementResult> => {
        const id = `terminal-k3f-leak-${minted.length + 1}`;
        minted.push(id);
        liveSessions.set(id, {
          id,
          name: req.name || id,
          cwd: req.cwd,
          capsuleId: 'cap-k3f',
          state: 'running',
          shellPid: nextShellPid,
        });
        return { ok: true, sessionId: id, capsuleId: 'cap-k3f', ownerKey: 'project:k3f' };
      },
    });
    const releaseAdopt = registerLeaderPlacementAdoptPort({
      adoptTerminal: async () => ({ ownerKey: 'project:k3f', capsuleId: 'cap-k3f' }),
    });

    try {
      const mkUnfilledJob = (slug: string) => {
        const init = spawnSync(process.execPath, [cli, 'init', '--slug', slug, '--kind', 'adhoc', '--title', slug], {
          encoding: 'utf8',
          env: process.env,
        });
        assert.equal(init.status, 0, init.stderr);
        // Deliberately leave {{TASK}} unfilled so `leader-job.mjs dispatch` fails immediately without touching the pane.
        return JSON.parse(init.stdout.split(/\r?\n/).filter((l) => l.startsWith('{')).at(-1)!) as {
          job: string;
          jobDir: string;
          promptPath: string;
        };
      };

      // Case 1 (positive): newly created pane is proven idle (shellPid 6101 has 0 children) -> auto-closed on dispatch failure.
      const jIdle = mkUnfilledJob('k3f-leak-idle');
      nextShellPid = 6101;
      const q1 = new SpawnQueue({ dataRoot: worldDir, pollMs: 60_000 });
      q1.enqueue({
        source: 'leader-dispatch',
        kind: 'agy',
        leaderId: 'terminal-leader',
        jobDir: jIdle.jobDir,
        jobName: jIdle.job,
        reasons: ['CPU 95%'],
        payload: {
          jobDir: jIdle.jobDir,
          worker: null,
          autoCreateWorker: true,
          workerTitle: 'Leak Idle',
          promptPath: jIdle.promptPath,
          kind: 'work',
          explicitCli: 'agy',
          cli: 'agy',
          cwd: worldDir,
          noSend: true,
        },
      });
      q1.stop();

      const d1 = await spawnQueue.drainOnce();
      assert.equal(d1.failed.length, 1);
      assert.match(String(d1.failed[0]?.error ?? ''), /pane terminal-k3f-leak-1 closed/);
      assert.equal(liveSessions.has('terminal-k3f-leak-1'), false, 'verified idle leaked pane must be closed');
      assert.equal(LeaderRegistry.getInstance().workerOf('terminal-k3f-leak-1'), undefined);

      // Case 2 (negative — running child): newly created pane has a child process (shellPid 6201 -> 6202) -> MUST stay open!
      const jBusy = mkUnfilledJob('k3f-leak-busy');
      nextShellPid = 6201;
      const q2 = new SpawnQueue({ dataRoot: worldDir, pollMs: 60_000 });
      q2.enqueue({
        source: 'leader-dispatch',
        kind: 'agy',
        leaderId: 'terminal-leader',
        jobDir: jBusy.jobDir,
        jobName: jBusy.job,
        reasons: ['CPU 95%'],
        payload: {
          jobDir: jBusy.jobDir,
          worker: null,
          autoCreateWorker: true,
          workerTitle: 'Leak Busy',
          promptPath: jBusy.promptPath,
          kind: 'work',
          explicitCli: 'agy',
          cli: 'agy',
          cwd: worldDir,
          noSend: true,
        },
      });
      q2.stop();

      const d2 = await spawnQueue.drainOnce();
      assert.equal(d2.failed.length, 1);
      assert.match(String(d2.failed[0]?.error ?? ''), /pane terminal-k3f-leak-2 kept open: pane has a running child process/);
      assert.equal(liveSessions.has('terminal-k3f-leak-2'), true, 'pane with running child process must NOT be closed');

      // Case 3 (negative — ambiguous process table): readProcesses returns null -> MUST stay open (fail-closed)!
      const jAmb = mkUnfilledJob('k3f-leak-ambiguous');
      nextShellPid = 6101;
      procTable = null;
      const q3 = new SpawnQueue({ dataRoot: worldDir, pollMs: 60_000 });
      q3.enqueue({
        source: 'leader-dispatch',
        kind: 'agy',
        leaderId: 'terminal-leader',
        jobDir: jAmb.jobDir,
        jobName: jAmb.job,
        reasons: ['CPU 95%'],
        payload: {
          jobDir: jAmb.jobDir,
          worker: null,
          autoCreateWorker: true,
          workerTitle: 'Leak Ambiguous',
          promptPath: jAmb.promptPath,
          kind: 'work',
          explicitCli: 'agy',
          cli: 'agy',
          cwd: worldDir,
          noSend: true,
        },
      });
      q3.stop();

      const d3 = await spawnQueue.drainOnce();
      assert.equal(d3.failed.length, 1);
      assert.match(String(d3.failed[0]?.error ?? ''), /pane terminal-k3f-leak-3 kept open: process table unreadable/);
      assert.equal(liveSessions.has('terminal-k3f-leak-3'), true, 'ambiguous pane must NOT be closed');
    } finally {
      release();
      releaseAdopt();
      await spawnQueue.dispose();
      LeaderRegistry.resetInstance();
      for (const [k, v] of savedEnv.entries()) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});
