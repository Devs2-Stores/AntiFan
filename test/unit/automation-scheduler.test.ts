import { after, before, describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  AutomationAlreadyRunningError,
  AutomationScheduler,
  automationSchedulerDisableReason,
  shouldDisableAutomationScheduler,
} from '../../src/main/automation/scheduler';
import { AutomationStore } from '../../src/main/automation/store';
import type { AutomationRunRecord } from '../../src/main/automation/types';
import { CapabilityCatalogue } from '../../src/main/tools/capability-catalogue';
import { annotationsFromPolicy } from '../../src/main/tools/capability-annotations';
import { registerAutomationCapabilities } from '../../src/main/tools/automation-capabilities';
import { setMachinePressureProbeOverride } from '../../src/main/spawn/machine-pressure-probe';

before(() => {
  setMachinePressureProbeOverride({ freeMb: 8192, totalMb: 16384, cpuPct: 10, lagMs: 2 });
});

after(() => {
  setMachinePressureProbeOverride(null);
});

function makeTempRoot(prefix = 'antifan-sched-test-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup
  }
}

function makeFakeRunRecord(
  automationId: string,
  automationName: string,
  startedAt: Date,
  status: AutomationRunRecord['status'] = 'ok',
  trigger: AutomationRunRecord['trigger'] = 'scheduled',
): AutomationRunRecord {
  const iso = startedAt.toISOString();
  return {
    runId: `run-${Math.random().toString(36).slice(2, 10)}`,
    automationId,
    automationName,
    trigger,
    startedAt: iso,
    endedAt: iso,
    durationMs: 12,
    exitCode: status === 'ok' ? 0 : 1,
    signal: null,
    status,
    stdoutTail: 'done\n',
    stderrTail: '',
    stdoutTruncated: false,
    stderrTruncated: false,
    precheckRan: false,
  };
}

describe('AutomationScheduler', () => {
  it('fires enabled due automations on normal ticks with a fake clock and skips disabled ones', async () => {
    const root = makeTempRoot();
    try {
      const store = new AutomationStore(root);
      const a1 = store.create({ name: 'Every 5m', schedule: '*/5 * * * *', command: 'echo 1', enabled: true });
      store.create({ name: 'Disabled Job', schedule: '*/5 * * * *', command: 'echo 2', enabled: false });

      let clock = new Date(2026, 11, 2, 10, 4, 30, 0);
      const launched: string[] = [];

      const scheduler = new AutomationScheduler({
        store,
        disableSpawnGate: true,
        now: () => new Date(clock.getTime()),
        persistState: false,
        initialLastTickAt: new Date(clock.getTime()),
        runner: async (s, id, opts) => {
          launched.push(`${id}:${opts?.trigger}`);
          const rec = makeFakeRunRecord(id, a1.name, clock, 'ok', opts?.trigger ?? 'scheduled');
          s.appendRun(rec);
          return rec;
        },
      });
      try {
        // Tick at 10:04:50 -> not due yet
        clock = new Date(2026, 11, 2, 10, 4, 50, 0);
        const t1 = scheduler.tick();
        assert.deepEqual(t1.dueIds, []);
        assert.deepEqual(t1.launchedIds, []);
        assert.deepEqual(t1.missedIds, []);

        // Tick at 10:05:10 -> due on time (within grace window, not missed)
        clock = new Date(2026, 11, 2, 10, 5, 10, 0);
        const t2 = scheduler.tick();
        assert.deepEqual(t2.dueIds, [a1.id]);
        assert.deepEqual(t2.launchedIds, [a1.id]);
        assert.deepEqual(t2.missedIds, []);
      } finally {
        await scheduler.dispose();
      }
      assert.deepEqual(launched, [`${a1.id}:scheduled`]);
      const runs = store.listRuns({ automationId: a1.id });
      assert.equal(runs.length, 1);
      assert.equal(runs[0]?.status, 'ok');
    } finally {
      cleanupDir(root);
    }
  });

  it('prevents overlapping runs via per-automation inFlight lock (scheduled and manual runNow)', async () => {
    const root = makeTempRoot();
    try {
      const store = new AutomationStore(root);
      const a1 = store.create({ name: 'Slow Job', schedule: '* * * * *', command: 'echo slow', enabled: true });

      let clock = new Date(2026, 11, 2, 10, 0, 30, 0);
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      let runnerCalls = 0;

      const scheduler = new AutomationScheduler({
        store,
        disableSpawnGate: true,
        now: () => new Date(clock.getTime()),
        persistState: false,
        initialLastTickAt: new Date(clock.getTime()),
        runner: async (s, id, opts) => {
          runnerCalls += 1;
          await firstGate;
          const rec = makeFakeRunRecord(id, a1.name, clock, 'ok', opts?.trigger ?? 'scheduled');
          s.appendRun(rec);
          return rec;
        },
      });
      try {
        // 10:01:05 -> launches run #1
        clock = new Date(2026, 11, 2, 10, 1, 5, 0);
        const t1 = scheduler.tick();
        assert.deepEqual(t1.launchedIds, [a1.id]);
        assert.equal(scheduler.isAutomationInFlight(a1.id), true);

        // 10:02:05 -> due again while run #1 is still in-flight -> must NOT overlap
        clock = new Date(2026, 11, 2, 10, 2, 5, 0);
        const t2 = scheduler.tick();
        assert.deepEqual(t2.dueIds, [a1.id]);
        assert.deepEqual(t2.launchedIds, []);
        assert.deepEqual(t2.skippedInFlightIds, [a1.id]);

        // Manual runNow while in-flight -> rejects with AutomationAlreadyRunningError
        await assert.rejects(
          () => scheduler.runNow(a1.id),
          (err: unknown) => err instanceof AutomationAlreadyRunningError && err.code === 'ALREADY_RUNNING',
        );

        assert.equal(runnerCalls, 1);
      } finally {
        releaseFirst();
        await scheduler.dispose();
      }
      assert.equal(scheduler.isAutomationInFlight(a1.id), false);
      assert.equal(runnerCalls, 1);
    } finally {
      cleanupDir(root);
    }
  });

  it('does not burst catch-up runs after sleep/downtime: runs at most once and records a missed run', async () => {
    const root = makeTempRoot();
    try {
      const store = new AutomationStore(root);
      const a1 = store.create({ name: 'Every 5m', schedule: '*/5 * * * *', command: 'echo wake', enabled: true });

      // Last tick at 10:00:00, then machine sleeps for 35 minutes (7 missed slots: 10:05..10:35)
      let clock = new Date(2026, 11, 2, 10, 0, 0, 0);
      let executions = 0;

      const scheduler = new AutomationScheduler({
        store,
        disableSpawnGate: true,
        now: () => new Date(clock.getTime()),
        persistState: true,
        initialLastTickAt: new Date(clock.getTime()),
        runner: async (s, id, opts) => {
          executions += 1;
          const rec = makeFakeRunRecord(id, a1.name, clock, 'ok', opts?.trigger ?? 'scheduled');
          s.appendRun(rec);
          return rec;
        },
      });
      try {
        clock = new Date(2026, 11, 2, 10, 35, 10, 0);
        const summary = scheduler.tick();
        assert.deepEqual(summary.dueIds, [a1.id]);
        assert.deepEqual(summary.missedIds, [a1.id]);
        assert.deepEqual(summary.launchedIds, [a1.id]);
      } finally {
        await scheduler.dispose();
      }

      assert.equal(executions, 1, 'must execute at most once instead of bursting 7 catch-up runs');
      const runs = store.listRuns({ automationId: a1.id });
      assert.equal(runs.length, 2, 'must record 1 missed entry plus 1 executed run');
      assert.equal(runs.filter((r) => r.status === 'missed').length, 1);
      assert.equal(runs.filter((r) => r.status === 'ok').length, 1);
      assert.equal(runs[0]?.status, 'ok', 'latest run reflects actual execution result');
    } finally {
      cleanupDir(root);
    }
  });

  it('detects missed daily tick across app restart via persisted scheduler-state.json', async () => {
    const root = makeTempRoot();
    try {
      const store = new AutomationStore(root);
      const daily = store.create({ name: 'Morning Sync', schedule: 'daily@05:30', command: 'echo hi', enabled: true });

      // Session 1: boot at 05:00, persist state, then stop (app closed)
      const s1Clock = new Date(2026, 11, 2, 5, 0, 0, 0);
      const s1 = new AutomationScheduler({
        store,
        disableSpawnGate: true,
        now: () => new Date(s1Clock.getTime()),
        persistState: true,
      });
      try {
        s1.start();
      } finally {
        await s1.dispose();
      }

      // Session 2: app reopens at 09:00 (missed 05:30 by 3.5 hours)
      const s2Clock = new Date(2026, 11, 2, 9, 0, 0, 0);
      let executions = 0;
      const s2 = new AutomationScheduler({
        store,
        disableSpawnGate: true,
        now: () => new Date(s2Clock.getTime()),
        persistState: true,
        runner: async (s, id) => {
          executions += 1;
          const rec = makeFakeRunRecord(id, daily.name, s2Clock, 'ok', 'scheduled');
          s.appendRun(rec);
          return rec;
        },
      });
      try {
        s2.start();
      } finally {
        await s2.dispose();
      }

      assert.equal(executions, 0, 'missed daily slot past grace window must not silently run late');
      const runs = store.listRuns({ automationId: daily.id });
      assert.equal(runs.filter((r) => r.status === 'missed').length, 1);
      assert.equal(runs.filter((r) => r.status === 'ok').length, 0);
      assert.equal(runs[0]?.outcomeCode, 'missed');
    } finally {
      cleanupDir(root);
    }
  });

  it('stops cleanly and ignores further ticks after stop()', async () => {
    const root = makeTempRoot();
    try {
      const store = new AutomationStore(root);
      store.create({ name: 'Minutely', schedule: '* * * * *', command: 'echo x', enabled: true });

      let clock = new Date(2026, 11, 2, 10, 0, 0, 0);
      let calls = 0;
      const scheduler = new AutomationScheduler({
        store,
        disableSpawnGate: true,
        tickIntervalMs: 30_000,
        now: () => new Date(clock.getTime()),
        persistState: false,
        runner: async (s, id) => {
          calls += 1;
          const rec = makeFakeRunRecord(id, 'Minutely', clock);
          s.appendRun(rec);
          return rec;
        },
      });
      try {
        scheduler.start();
        assert.equal(scheduler.isRunning(), true);
        scheduler.stop();
        assert.equal(scheduler.isRunning(), false);

        // Advance clock past due minute; stopped scheduler must not launch anything
        clock = new Date(2026, 11, 2, 10, 5, 0, 0);
        const afterStop = scheduler.tick();
        assert.deepEqual(afterStop.launchedIds, []);
        assert.equal(calls, 0);
      } finally {
        await scheduler.dispose();
      }
    } finally {
      cleanupDir(root);
    }
  });

  it('keeps scheduler enabled under --no-terminal and reports explicit disable reasons for --no-automation, --benchmark, and env vars', () => {
    assert.equal(shouldDisableAutomationScheduler(['electron'], {}), false);
    assert.equal(automationSchedulerDisableReason(['electron'], {}), null);
    assert.equal(shouldDisableAutomationScheduler(['electron', '--no-terminal'], {}), false);
    assert.equal(automationSchedulerDisableReason(['electron', '--no-terminal'], {}), null);
    assert.equal(shouldDisableAutomationScheduler(['electron', '--no-automation'], {}), true);
    assert.equal(automationSchedulerDisableReason(['electron', '--no-automation'], {}), 'argv:--no-automation');
    assert.equal(shouldDisableAutomationScheduler(['electron', '--benchmark'], {}), true);
    assert.equal(automationSchedulerDisableReason(['electron', '--benchmark'], {}), 'argv:--benchmark');
    assert.equal(shouldDisableAutomationScheduler(['electron'], { ANTIFAN_NO_AUTOMATION: '1' }), true);
    assert.equal(automationSchedulerDisableReason(['electron'], { ANTIFAN_NO_AUTOMATION: '1' }), 'env:ANTIFAN_NO_AUTOMATION=1');
    assert.equal(shouldDisableAutomationScheduler(['electron'], { ANTIFAN_DISABLE_AUTOMATION: '1' }), true);
    assert.equal(automationSchedulerDisableReason(['electron'], { ANTIFAN_DISABLE_AUTOMATION: '1' }), 'env:ANTIFAN_DISABLE_AUTOMATION=1');
    assert.equal(shouldDisableAutomationScheduler(['electron'], { ANTIFAN_BENCHMARK: '1' }), true);
    assert.equal(automationSchedulerDisableReason(['electron'], { ANTIFAN_BENCHMARK: '1' }), 'env:ANTIFAN_BENCHMARK=1');
  });

  it('persists scheduler-state.json cleanly without leaving temporary files behind', () => {
    const root = makeTempRoot('antifan-sched-state-');
    try {
      const store = new AutomationStore(root);
      let clock = new Date(2026, 11, 2, 10, 0, 0, 0);
      const scheduler = new AutomationScheduler({
        store,
        disableSpawnGate: true,
        tickIntervalMs: 30_000,
        now: () => new Date(clock.getTime()),
        persistState: true,
        initialLastTickAt: new Date(2026, 11, 2, 9, 59, 0, 0),
      });
      scheduler.tick();
      clock = new Date(2026, 11, 2, 10, 1, 0, 0);
      scheduler.tick();

      const files = fs.readdirSync(store.getDir());
      assert.ok(files.includes('scheduler-state.json'));
      assert.deepEqual(
        files.filter((f) => f.includes('.tmp-')),
        [],
        'atomic state persistence must not leave stray temp files'
      );
      const state = JSON.parse(fs.readFileSync(path.join(store.getDir(), 'scheduler-state.json'), 'utf8')) as {
        schemaVersion: number;
        lastTickAt: string;
      };
      assert.equal(state.schemaVersion, 1);
      assert.equal(state.lastTickAt, clock.toISOString());
    } finally {
      cleanupDir(root);
    }
  });
});

describe('registerAutomationCapabilities (MCP read-only)', () => {
  it('registers anti.automation.list and anti.automation.runs with readOnlyHint policy and reads store data', async () => {
    const root = makeTempRoot('antifan-mcp-auto-');
    try {
      const store = new AutomationStore(root);
      const created = store.create({
        name: 'Gac Gen Run',
        schedule: '*/5 * * * *',
        command: 'echo ok',
        enabled: true,
      });
      const rec = makeFakeRunRecord(created.id, created.name, new Date('2026-12-02T10:00:00.000Z'), 'ok', 'manual');
      store.appendRun(rec);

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
        now: () => new Date('2026-12-02T10:01:00.000Z'),
      });

      assert.equal(catalogue.has('anti.automation.list'), true);
      assert.equal(catalogue.has('anti.automation.runs'), true);

      for (const name of ['anti.automation.list', 'anti.automation.runs']) {
        const policy = catalogue.getPolicy(name);
        assert.ok(policy);
        assert.equal(policy.effect, 'read');
        assert.equal(policy.risk, 'read');
        assert.equal(policy.schedulerLane, 'short-passive');
        assert.deepEqual(annotationsFromPolicy(name, policy), { readOnlyHint: true });
      }

      const listDef = catalogue.get('anti.automation.list');
      const ctx = {
        projectId: 'proj_test',
        workspaceId: 'ws_test',
        runtimeId: 'rt_test',
      } as unknown as Parameters<NonNullable<typeof listDef>['execute']>[1];
      const listRes = (await listDef?.execute({ enabled: true }, ctx)) as {
        count: number;
        automations: Array<{ id: string; lastStatus: string | null; nextRunAt: string | null }>;
      };
      assert.equal(listRes.count, 1);
      assert.equal(listRes.automations[0]?.id, created.id);
      assert.equal(listRes.automations[0]?.lastStatus, 'ok');
      assert.ok(listRes.automations[0]?.nextRunAt);

      const runsDef = catalogue.get('anti.automation.runs');
      const runsRes = (await runsDef?.execute({ automationId: created.id, status: 'ok', limit: 10 }, ctx)) as {
        count: number;
        runs: AutomationRunRecord[];
      };
      assert.equal(runsRes.count, 1);
      assert.equal(runsRes.runs[0]?.runId, rec.runId);

      // Invalid status throws CapabilityError
      assert.throws(() => runsDef?.execute({ status: 'bogus' }, ctx), /status must be one of/);
      assert.throws(() => runsDef?.execute({ limit: 999 }, ctx), /limit must be an integer/);
    } finally {
      cleanupDir(root);
    }
  });
});
