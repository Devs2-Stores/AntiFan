import { after, before, describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { WebContents } from 'electron';
import {
  createAutomationIpcHandlers,
  createAutomationIpcRoutes,
} from '../../src/main/automation/ipc';
import { AUTOMATION_CHANNELS } from '../../src/shared/contracts';
import {
  buildAgentTurnInvocation,
  detectPrecheckSkipSignal,
  resolveAutomationWorkerKind,
  runAutomation,
} from '../../src/main/automation/runner';
import {
  getEffectiveNextRunTime,
  getNextRunTime,
  getNextRunTimes,
  isOnceSchedule,
  parseSchedule,
  resolveScheduleForStorage,
  validateSchedule,
} from '../../src/main/automation/schedule';
import {
  AutomationScheduler,
  evaluateRetryDecision,
} from '../../src/main/automation/scheduler';
import { AutomationStore } from '../../src/main/automation/store';
import type { AutomationRunRecord } from '../../src/main/automation/types';
import {
  ChromeSurfaceMismatchError,
  dispatchChromeRoute,
  setChromeSenderResolver,
} from '../../src/main/browser/ipc-router';
import type { NativeTabHost } from '../../src/main/browser/native-tab-host';
import {
  setMachinePressureProbeOverride,
  type MachinePressureVerdict,
} from '../../src/main/spawn/machine-pressure-probe';
import { SpawnQueue } from '../../src/main/spawn/spawn-queue';
import { CapabilityCatalogue } from '../../src/main/tools/capability-catalogue';
import { annotationsFromPolicy } from '../../src/main/tools/capability-annotations';
import { registerAutomationCapabilities } from '../../src/main/tools/automation-capabilities';

before(() => {
  setMachinePressureProbeOverride({ freeMb: 8192, totalMb: 16384, cpuPct: 10, lagMs: 2 });
});

after(() => {
  setMachinePressureProbeOverride(null);
});

function makeTempRoot(prefix = 'antifan-auto-p0-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup on Windows
  }
}

function nodeEvalCmd(jsCode: string): string {
  const escaped = jsCode.replace(/"/g, '\\"');
  return `"${process.execPath}" -e "${escaped}"`;
}

function makeFakeRun(
  automationId: string,
  status: AutomationRunRecord['status'],
  now: Date,
  extra: Partial<AutomationRunRecord> = {},
): AutomationRunRecord {
  const iso = now.toISOString();
  return {
    runId: `run-${Math.random().toString(36).slice(2, 10)}`,
    automationId,
    automationName: automationId,
    trigger: 'scheduled',
    startedAt: iso,
    endedAt: iso,
    durationMs: 15,
    exitCode: status === 'ok' ? 0 : 1,
    signal: null,
    status,
    stdoutTail: '',
    stderrTail: '',
    stdoutTruncated: false,
    stderrTruncated: false,
    precheckRan: false,
    ...extra,
  };
}

function makeLowRamVerdict(workerKind = 'agy'): MachinePressureVerdict {
  return {
    ok: false,
    freeMb: 1200,
    effectiveFreeMb: 1200,
    projectedFreeMb: 700,
    reserveMb: 2048,
    commitFreeMb: 1500,
    cpuPct: 35,
    lagMs: 5,
    liveWorkers: 2,
    reasons: ['RAM low: 1200 MB free < required 2548 MB'],
    ramLow: true,
    commitLow: false,
    cpuHigh: false,
    lagHigh: false,
    workerKind,
    estimatedMb: 500,
    requiredFreeMb: 2548,
    inFlightReservedMb: 0,
    totalMb: 16384,
    freeBytes: 1200 * 1024 * 1024,
    totalBytes: 16384 * 1024 * 1024,
    commit: null,
    thresholds: {} as MachinePressureVerdict['thresholds'],
    sampledAt: Date.now(),
    durationMs: 1,
  };
}

describe('P0.1 One-shot bells (once@ / once:+Nm / once:+Nh) & notAfter', () => {
  it('parses local once@YYYY-MM-DD HH:MM, ISO-8601, and relative once:+Nm/+Nh schedules', () => {
    const ref = new Date('2026-12-11T10:00:00.000Z');

    assert.equal(isOnceSchedule('once@2026-12-12 06:30'), true);
    assert.equal(isOnceSchedule('once:+30m'), true);
    assert.equal(isOnceSchedule('daily@06:30'), false);

    // Local wall-clock
    const localParsed = parseSchedule('once@2026-12-12 06:30');
    assert.equal(localParsed.kind, 'once');
    assert.deepEqual(localParsed.onceAt, new Date(2026, 11, 12, 6, 30, 0, 0));

    // ISO-8601 with offset
    const isoParsed = parseSchedule('once@2026-12-12T06:30:00+07:00');
    assert.equal(isoParsed.kind, 'once');
    assert.equal(isoParsed.onceAt?.toISOString(), '2026-12-11T23:30:00.000Z');

    // Relative offset resolves to fixed ISO timestamp on save
    const resolvedMin = resolveScheduleForStorage('once:+45m', ref);
    assert.equal(resolvedMin, 'once@2026-12-11T10:45:00.000Z');
    const resolvedHr = resolveScheduleForStorage('once:+2h', ref);
    assert.equal(resolvedHr, 'once@2026-12-11T12:00:00.000Z');

    // getNextRunTime returns fireAt only strictly before fireAt, then null
    assert.equal(
      getNextRunTime('once@2026-12-11T10:45:00.000Z', ref)?.toISOString(),
      '2026-12-11T10:45:00.000Z',
    );
    assert.equal(
      getNextRunTime('once@2026-12-11T10:45:00.000Z', new Date('2026-12-11T10:45:00.000Z')),
      null,
    );
    assert.equal(getNextRunTimes('once@2026-12-11T10:45:00.000Z', 5, ref).length, 1);

    // Rejects malformed once schedules and impossible calendar dates
    for (const bad of [
      'once@2026-02-31 10:00',
      'once@not-a-date',
      'once:+0m',
      'once:+-5m',
      'once:30m',
      'once',
    ]) {
      assert.equal(validateSchedule(bad).valid, false, `Expected "${bad}" to be rejected`);
    }
  });

  it('auto-disables once@ bell after success and expires jobs past notAfter without running', async () => {
    const root = makeTempRoot();
    try {
      const store = new AutomationStore(root);
      const baseClock = new Date('2026-12-11T10:00:00.000Z');

      const bell = store.create(
        {
          id: 'morning-bell',
          name: 'Morning Bell',
          schedule: 'once:+10m',
          command: 'echo wake',
        },
        baseClock,
      );
      assert.equal(bell.schedule, 'once@2026-12-11T10:10:00.000Z');
      assert.equal(bell.autoDisableOnSuccess, true);

      const expirable = store.create(
        {
          id: 'deadline-bell',
          name: 'Deadline Bell',
          schedule: 'once@2026-12-11T10:05:00.000Z',
          notAfter: '2026-12-11T10:06:00.000Z',
          command: 'echo too-late',
        },
        baseClock,
      );

      let clock = new Date(baseClock.getTime());
      const executed: string[] = [];

      const scheduler = new AutomationScheduler({
        store,
        disableSpawnGate: true,
        persistState: false,
        now: () => new Date(clock.getTime()),
        initialLastTickAt: new Date(baseClock.getTime()),
        runner: async (s, id) => {
          executed.push(id);
          const rec = makeFakeRun(id, 'ok', clock);
          s.appendRun(rec);
          return rec;
        },
      });

      try {
        // Jump to 10:10:05 -> deadline-bell is past notAfter (10:06), morning-bell is due (10:10)
        clock = new Date('2026-12-11T10:10:05.000Z');
        const summary = scheduler.tick();
        assert.deepEqual(summary.expiredIds, [expirable.id]);
        assert.deepEqual(summary.launchedIds, [bell.id]);
      } finally {
        await scheduler.dispose();
      }

      assert.deepEqual(executed, [bell.id]);
      assert.equal(store.get(bell.id)?.enabled, false, 'once@ bell must auto-disable after ok');
      assert.equal(store.get(expirable.id)?.enabled, false, 'expired notAfter job must auto-disable');

      const expRuns = store.listRuns({ automationId: expirable.id });
      assert.equal(expRuns.length, 1);
      assert.equal(expRuns[0]?.status, 'missed');
      assert.ok((expRuns[0]?.error ?? '').includes('notAfter'));
    } finally {
      cleanupDir(root);
    }
  });
});

describe('P0.2 Action kinds: shell (backwards compat), terminal-prompt (0 MB RAM), agent-turn (zero-credit precheck)', () => {
  it('delivers terminal-prompt via injected adapter even under low RAM (0 MB additional RAM)', async () => {
    const root = makeTempRoot();
    try {
      const store = new AutomationStore(root);
      const job = store.create({
        id: 'wake-leader',
        name: 'Wake Leader Terminal',
        schedule: 'once:+5m',
        actionKind: 'terminal-prompt',
        prompt: 'Kiểm tra tiến độ worker đêm và chốt báo cáo.',
        terminalTarget: { projectId: 'proj-main', labelMatch: 'Leader' },
        timeout: 15,
      });

      assert.equal(resolveAutomationWorkerKind(job), null);

      const deliveredCalls: Array<{ prompt: string; projectId?: string; labelMatch?: string }> = [];
      let probeCalled = false;

      const rec = await runAutomation(store, job.id, {
        trigger: 'scheduled',
        probePressure: async () => {
          probeCalled = true;
          return makeLowRamVerdict('automation');
        },
        deliverTerminalPrompt: async (opts) => {
          deliveredCalls.push(opts);
          return { delivered: true, sessionId: 'term-42', detail: 'Injected into Leader pane' };
        },
      });

      assert.equal(probeCalled, false, 'terminal-prompt must bypass SpawnQueue pressure probe (0 MB RAM)');
      assert.equal(rec.status, 'ok');
      assert.equal(rec.exitCode, 0);
      assert.equal(rec.actionKind, 'terminal-prompt');
      assert.equal(rec.terminalSessionId, 'term-42');
      assert.equal(deliveredCalls.length, 1);
      assert.equal(deliveredCalls[0]?.projectId, 'proj-main');
      assert.equal(deliveredCalls[0]?.labelMatch, 'Leader');

      // Without adapter configured -> fails cleanly
      const noAdapter = await runAutomation(store, job.id, { trigger: 'manual' });
      assert.equal(noAdapter.status, 'failed');
      assert.ok((noAdapter.error ?? '').includes('not configured'));
    } finally {
      cleanupDir(root);
    }
  });

  it('builds CLI argv for omp/agy/claude/codex and enforces zero-credit precheck SKIP/NO_WORK for agent-turn', async () => {
    assert.deepEqual(buildAgentTurnInvocation({ cli: 'omp', model: 'sonnet' }, 'hello'), {
      command: 'omp',
      args: ['--model', 'sonnet', '-p', 'hello'],
    });
    assert.deepEqual(buildAgentTurnInvocation({ cli: 'agy', model: 'neon', extraArgs: ['--fast'] }, 'hi'), {
      command: 'agy',
      args: ['--model', 'gemini-4-neon-high', '--fast', '-p', 'hi'],
    });
    assert.deepEqual(buildAgentTurnInvocation({ cli: 'claude' }, 'check'), {
      command: 'claude',
      args: ['-p', 'check'],
    });
    assert.deepEqual(buildAgentTurnInvocation({ cli: 'codex', model: 'o4-mini' }, 'fix'), {
      command: 'codex',
      args: ['exec', '--model', 'o4-mini', 'fix'],
    });

    assert.equal(detectPrecheckSkipSignal('checking...\nSKIP: nothing changed\n'), 'SKIP: nothing changed');
    assert.equal(detectPrecheckSkipSignal('NO_WORK\n'), 'NO_WORK');
    assert.equal(detectPrecheckSkipSignal('READY: 3 items\n'), null);

    const root = makeTempRoot();
    try {
      const store = new AutomationStore(root);
      const queue = new SpawnQueue({ queueDir: path.join(root, 'spawn-queue') });

      const job = store.create({
        id: 'nightly-agent',
        name: 'Nightly Agent Check',
        schedule: 'hourly',
        actionKind: 'agent-turn',
        prompt: 'Audit open items',
        agentTurn: { cli: 'agy', model: 'gemini-4-neon-high' },
        precheck: nodeEvalCmd('console.log("NO_WORK: queue empty"); process.exit(0);'),
        timeout: 30,
      });

      assert.equal(resolveAutomationWorkerKind(job), 'agy');

      let agentRan = false;
      let probeCalled = false;

      // 1. Precheck prints NO_WORK -> skipped_precheck BEFORE SpawnQueue and agentTurnExecutor
      const skipped = await runAutomation(store, job.id, {
        trigger: 'scheduled',
        spawnQueue: queue,
        probePressure: async () => {
          probeCalled = true;
          return makeLowRamVerdict('agy');
        },
        agentTurnExecutor: async () => {
          agentRan = true;
          return {
            exitCode: 0,
            signal: null,
            timedOut: false,
            stdoutTail: 'done',
            stderrTail: '',
            stdoutTruncated: false,
            stderrTruncated: false,
          };
        },
      });

      assert.equal(skipped.status, 'skipped_precheck');
      assert.equal(agentRan, false, 'agent-turn must not run when precheck emits NO_WORK');
      assert.equal(probeCalled, false, 'zero-credit precheck must skip before touching SpawnQueue');

      // 2. Precheck passes, but host RAM is low -> queued in SpawnQueue as workerKind='agy'
      store.update(job.id, { precheck: nodeEvalCmd('console.log("WORK: 2 items"); process.exit(0);') });
      const queued = await runAutomation(store, job.id, {
        trigger: 'scheduled',
        spawnQueue: queue,
        probePressure: async () => makeLowRamVerdict('agy'),
        agentTurnExecutor: async () => {
          agentRan = true;
          return {
            exitCode: 0,
            signal: null,
            timedOut: false,
            stdoutTail: '',
            stderrTail: '',
            stdoutTruncated: false,
            stderrTruncated: false,
          };
        },
      });
      assert.equal(queued.status, 'queued');
      assert.ok(queued.ticketId);
      assert.equal(agentRan, false);
      const snap = queue.list();
      assert.equal(snap.pending[0]?.kind, 'agy');

      // 3. Precheck passes and RAM is healthy -> executes agent-turn
      const ok = await runAutomation(store, job.id, {
        trigger: 'scheduled',
        spawnQueue: queue,
        agentTurnExecutor: async (req) => {
          agentRan = true;
          assert.equal(req.config.cli, 'agy');
          assert.equal(req.config.model, 'gemini-4-neon-high');
          assert.equal(req.prompt, 'Audit open items');
          return {
            exitCode: 0,
            signal: null,
            timedOut: false,
            stdoutTail: 'AGENT_DONE',
            stderrTail: '',
            stdoutTruncated: false,
            stderrTruncated: false,
          };
        },
      });
      assert.equal(ok.status, 'ok');
      assert.equal(agentRan, true);
      assert.equal(ok.stdoutTail, 'AGENT_DONE');
      queue.stop();
    } finally {
      cleanupDir(root);
    }
  });
});

describe('P0.3 Lightweight retry / backoff policy & deadline enforcement', () => {
  it('evaluates retry patterns, backoff schedule, maxRetries, and deadlineIso accurately', () => {
    const now = new Date('2026-12-11T10:00:00.000Z');
    const policy = {
      maxRetries: 3,
      backoffMinutes: [5, 15, 60],
      deadlineIso: '2026-12-11T10:30:00.000Z',
    };

    // Attempt 0 -> 429 matches -> retry in 5m
    const d1 = evaluateRetryDecision(
      { retryPolicy: policy, retryCount: 0 },
      { status: 'failed', stderrTail: 'HTTP 429 Too Many Requests', stdoutTail: '' },
      now,
    );
    assert.equal(d1.shouldRetry, true);
    if (d1.shouldRetry) {
      assert.equal(d1.delayMinutes, 5);
      assert.equal(d1.nextRetryCount, 1);
      assert.equal(d1.nextRetryAt.toISOString(), '2026-12-11T10:05:00.000Z');
    }

    // Attempt 2 -> backoff 60m exceeds 10:30 deadline -> denied
    const dPast = evaluateRetryDecision(
      { retryPolicy: policy, retryCount: 2 },
      { status: 'failed', stderrTail: 'QUOTA exhausted', stdoutTail: '' },
      now,
    );
    assert.equal(dPast.shouldRetry, false);
    if (!dPast.shouldRetry) assert.equal(dPast.reason, 'past_deadline');

    // Non-matching error -> denied
    const dNoMatch = evaluateRetryDecision(
      { retryPolicy: policy, retryCount: 0 },
      { status: 'failed', stderrTail: 'SyntaxError: unexpected token', stdoutTail: '' },
      now,
    );
    assert.equal(dNoMatch.shouldRetry, false);
    if (!dNoMatch.shouldRetry) assert.equal(dNoMatch.reason, 'pattern_mismatch');

    // PRECONDITION_WAIT on skipped_precheck -> retries
    const dPre = evaluateRetryDecision(
      { retryPolicy: policy, retryCount: 0 },
      { status: 'skipped_precheck', precheckStderrTail: 'PRECONDITION_WAIT: build running', stdoutTail: '', stderrTail: '' },
      now,
    );
    assert.equal(dPre.shouldRetry, true);
  });

  it('arms persisted nextRetryAt on transient failure, launches retry on schedule, and resets retryCount on ok', async () => {
    const root = makeTempRoot();
    try {
      const store = new AutomationStore(root);
      let clock = new Date('2026-12-11T10:00:00.000Z');

      const job = store.create(
        {
          id: 'quota-job',
          name: 'Quota Retry Job',
          schedule: 'once@2026-12-11T10:05:00.000Z',
          command: 'echo work',
          retryPolicy: {
            maxRetries: 2,
            backoffMinutes: [10, 20],
            deadlineIso: '2026-12-11T11:00:00.000Z',
          },
        },
        clock,
      );

      let attempt = 0;
      const scheduler = new AutomationScheduler({
        store,
        disableSpawnGate: true,
        persistState: false,
        now: () => new Date(clock.getTime()),
        initialLastTickAt: new Date(clock.getTime()),
        runner: async (s, id, opts) => {
          attempt += 1;
          let rec: AutomationRunRecord;
          if (attempt === 1) {
            rec = makeFakeRun(id, 'failed', clock, {
              stderrTail: 'QUOTA_EXCEEDED',
              retryAttempt: opts?.retryAttempt,
            });
          } else if (attempt === 2) {
            rec = makeFakeRun(id, 'timeout', clock, {
              error: 'Command timed out',
              retryAttempt: opts?.retryAttempt,
            });
          } else {
            rec = makeFakeRun(id, 'ok', clock, {
              stdoutTail: 'SUCCESS',
              retryAttempt: opts?.retryAttempt,
            });
          }
          s.appendRun(rec);
          return rec;
        },
      });

      try {
        // 10:05:05 -> Initial run fails with QUOTA -> schedules retry #1 at 10:15:05
        clock = new Date('2026-12-11T10:05:05.000Z');
        scheduler.tick();
        await new Promise((r) => setTimeout(r, 20));
        const after1 = store.get(job.id);
        assert.equal(after1?.enabled, true, 'must stay enabled while retry is armed');
        assert.equal(after1?.retryCount, 1);
        assert.equal(after1?.nextRetryAt, '2026-12-11T10:15:05.000Z');

        // Effective next run exposes nextRetryAt
        assert.equal(
          getEffectiveNextRunTime(after1!, clock)?.toISOString(),
          '2026-12-11T10:15:05.000Z',
        );

        // 10:10:00 -> Before retry time -> does NOT fire
        clock = new Date('2026-12-11T10:10:00.000Z');
        const midTick = scheduler.tick();
        assert.deepEqual(midTick.launchedIds, []);

        // 10:15:10 -> Retry #1 fires, times out -> schedules retry #2 at 10:35:10 (20m backoff)
        clock = new Date('2026-12-11T10:15:10.000Z');
        const retryTick1 = scheduler.tick();
        assert.deepEqual(retryTick1.retryLaunchedIds, [job.id]);
        await new Promise((r) => setTimeout(r, 20));
        const after2 = store.get(job.id);
        assert.equal(after2?.retryCount, 2);
        assert.equal(after2?.nextRetryAt, '2026-12-11T10:35:10.000Z');

        // 10:35:15 -> Retry #2 fires and succeeds -> resets retryCount, clears nextRetryAt, auto-disables once@
        clock = new Date('2026-12-11T10:35:15.000Z');
        const retryTick2 = scheduler.tick();
        assert.deepEqual(retryTick2.retryLaunchedIds, [job.id]);
        await new Promise((r) => setTimeout(r, 20));
        const after3 = store.get(job.id);
        assert.equal(after3?.retryCount, undefined);
        assert.equal(after3?.nextRetryAt, undefined);
        assert.equal(after3?.enabled, false);
      } finally {
        await scheduler.dispose();
      }
      assert.equal(attempt, 3);
    } finally {
      cleanupDir(root);
    }
  });
});

describe('P0.4 Store ring-buffer compaction, mtime cache, and smart wake calculation', () => {
  it('caps runs.jsonl as a ring-buffer without leaving temporary files and supports async append', async () => {
    const root = makeTempRoot();
    try {
      const store = new AutomationStore(root, { maxRunHistoryEntries: 5 });
      for (let i = 1; i <= 12; i += 1) {
        store.appendRun(makeFakeRun('job-ring', 'ok', new Date(2026, 11, 11, 10, i, 0), { runId: `r-${i}` }));
      }
      const kept = store.listRuns();
      assert.equal(kept.length, 5);
      assert.deepEqual(
        kept.map((r) => r.runId),
        ['r-12', 'r-11', 'r-10', 'r-9', 'r-8'],
      );

      // Non-blocking async append respects the same cap
      await store.appendRunAsync(
        makeFakeRun('job-ring', 'ok', new Date(2026, 11, 11, 10, 13, 0), { runId: 'r-13' }),
      );
      const afterAsync = store.listRuns();
      assert.equal(afterAsync.length, 5);
      assert.equal(afterAsync[0]?.runId, 'r-13');

      const files = fs.readdirSync(store.getDir());
      assert.deepEqual(
        files.filter((f) => f.includes('.tmp-')),
        [],
      );
    } finally {
      cleanupDir(root);
    }
  });

  it('computes smart wake delay matching nearest bell instead of fixed polling', () => {
    const root = makeTempRoot();
    try {
      const store = new AutomationStore(root);
      const now = new Date('2026-12-11T10:00:00.000Z');
      const scheduler = new AutomationScheduler({
        store,
        disableSpawnGate: true,
        persistState: false,
        now: () => now,
      });

      // Idle with 0 enabled jobs -> capped at 60s idle check
      assert.equal(scheduler.computeNextWakeDelayMs(now), 60_000);

      // Add a bell 5 seconds from now -> wakes in ~5.05s
      store.create(
        {
          id: 'near-bell',
          name: 'Near Bell',
          schedule: 'once@2026-12-11T10:00:05.000Z',
          command: 'echo ding',
        },
        now,
      );
      const delay = scheduler.computeNextWakeDelayMs(now);
      assert.ok(delay >= 5000 && delay <= 5200, `Expected smart wake ~5050ms, got ${delay}ms`);
    } finally {
      cleanupDir(root);
    }
  });
});

describe('P0.5 Automation IPC surface enforcement & MCP read-only integration', () => {
  it('enforces sidebar surface on automation IPC create route and exposes effective nextRunAt via read-only MCP', async () => {
    const root = makeTempRoot();
    try {
      const store = new AutomationStore(root);
      const fakeNow = new Date('2026-12-11T10:00:00.000Z');
      const scheduler = new AutomationScheduler({
        store,
        disableSpawnGate: true,
        persistState: false,
        now: () => fakeNow,
      });
      const handlers = createAutomationIpcHandlers({
        getStore: () => store,
        getScheduler: () => scheduler,
        now: () => fakeNow,
      });

      const createdBell = handlers.create({
        name: 'IPC Terminal Bell',
        schedule: 'once:+15m',
        actionKind: 'terminal-prompt',
        prompt: 'Check status',
        terminalTarget: { labelMatch: 'Main' },
        notAfter: '2026-12-11T11:00:00.000Z',
        retryPolicy: { maxRetries: 2, delayMinutes: 5 },
      });
      assert.equal(createdBell.ok, true);
      if (createdBell.ok) {
        assert.equal(createdBell.automation.schedule, 'once@2026-12-11T10:15:00.000Z');
        assert.equal(createdBell.automation.nextRunAt, '2026-12-11T10:15:00.000Z');
      }

      // Surface enforcement on automation create route
      const routes = createAutomationIpcRoutes({
        getStore: () => store,
        getScheduler: () => scheduler,
        now: () => fakeNow,
      });
      const fakeHost = {} as NativeTabHost;
      const sidebarSender = { id: 10 } as unknown as WebContents;
      const tabSender = { id: 11 } as unknown as WebContents;
      setChromeSenderResolver((sender) => {
        if (sender === sidebarSender) return { host: fakeHost, surface: 'sidebar' };
        if (sender === tabSender) return { host: fakeHost, surface: 'tab' };
        return undefined;
      });
      try {
        const res = dispatchChromeRoute(routes, AUTOMATION_CHANNELS.CREATE, sidebarSender, [
          { name: 'Sidebar Bell', schedule: 'once:+20m', command: 'echo ok', enabled: false },
        ]) as { ok: boolean };
        assert.equal(res.ok, true);
        assert.throws(
          () =>
            dispatchChromeRoute(routes, AUTOMATION_CHANNELS.CREATE, tabSender, [
              { name: 'Tab Bell', schedule: 'once:+20m', command: 'echo nope', enabled: false },
            ]),
          (err: unknown) => err instanceof ChromeSurfaceMismatchError,
        );
      } finally {
        setChromeSenderResolver(undefined);
      }

      // MCP capabilities remain readOnlyHint and expose effective nextRunAt
      const catalogue = new CapabilityCatalogue({
        runtime: { mode: 'standalone', lifecycle: 'active' },
        projectId: 'proj_test',
        workspaceId: 'ws_test',
        runtimeId: 'rt_test',
        hostEpoch: 1,
        isTabAllowed: () => true,
        resolveTabId: (id) => id,
        getDocumentGeneration: () => 1,
      });
      registerAutomationCapabilities(catalogue, {
        getStore: () => store,
        getRunningIds: () => new Set<string>(),
        now: () => fakeNow,
      });
      const listDef = catalogue.get('anti.automation.list');
      assert.deepEqual(annotationsFromPolicy('anti.automation.list', catalogue.getPolicy('anti.automation.list')!), {
        readOnlyHint: true,
      });
      const mcpRes = (await listDef?.execute(
        { enabled: true },
        { projectId: 'proj_test', workspaceId: 'ws_test', runtimeId: 'rt_test' } as unknown as Parameters<
          NonNullable<typeof listDef>['execute']
        >[1],
      )) as { count: number; automations: Array<{ name: string; nextRunAt: string | null }> };
      const ipcBellMcp = mcpRes.automations.find((a) => a.name === 'IPC Terminal Bell');
      assert.equal(ipcBellMcp?.nextRunAt, '2026-12-11T10:15:00.000Z');
    } finally {
      cleanupDir(root);
    }
  });
});
