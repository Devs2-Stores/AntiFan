import { after, before, describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { WebContents } from 'electron';
import { AUTOMATION_CHANNELS } from '../../src/shared/contracts';
import {
  ChromeSurfaceMismatchError,
  dispatchChromeRoute,
  setChromeSenderResolver,
} from '../../src/main/browser/ipc-router';
import type { NativeTabHost } from '../../src/main/browser/native-tab-host';
import { createAutomationIpcHandlers, createAutomationIpcRoutes } from '../../src/main/automation/ipc';
import { AutomationScheduler } from '../../src/main/automation/scheduler';
import { AutomationStore } from '../../src/main/automation/store';
import type { AutomationRunRecord } from '../../src/main/automation/types';
import { registerAutomationCapabilities } from '../../src/main/tools/automation-capabilities';
import { CapabilityCatalogue } from '../../src/main/tools/capability-catalogue';
import { setMachinePressureProbeOverride } from '../../src/main/spawn/machine-pressure-probe';

before(() => {
  setMachinePressureProbeOverride({ freeMb: 8192, totalMb: 16384, cpuPct: 10, lagMs: 2 });
});

after(() => {
  setMachinePressureProbeOverride(null);
});

function makeTempRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-auto-ipc-'));
}

function cleanupDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup
  }
}

describe('Automation IPC handlers & input validation', () => {
  it('supports full CRUD, setEnabled, runNow, and runs lifecycle', async () => {
    const root = makeTempRoot();
    try {
      const store = new AutomationStore(root);
      const fakeNow = new Date('2026-12-02T10:00:00.000Z');
      const scheduler = new AutomationScheduler({
        store,
        persistState: false,
        now: () => fakeNow,
        runner: async (s, id, opts) => {
          const rec: AutomationRunRecord = {
            runId: 'run-manual-1',
            automationId: id,
            automationName: 'Test Task',
            trigger: opts?.trigger ?? 'manual',
            startedAt: fakeNow.toISOString(),
            endedAt: fakeNow.toISOString(),
            durationMs: 42,
            exitCode: 0,
            signal: null,
            status: 'ok',
            stdoutTail: 'hello stdout',
            stderrTail: '',
            stdoutTruncated: false,
            stderrTruncated: false,
            precheckRan: opts?.skipPrecheck === false,
          };
          s.appendRun(rec);
          return rec;
        },
      });
      const handlers = createAutomationIpcHandlers({
        getStore: () => store,
        getScheduler: () => scheduler,
        now: () => fakeNow,
      });

      const created = handlers.create({
        name: 'Test Task',
        schedule: 'daily@06:00',
        command: 'echo hello',
        cwd: root,
        timeout: 120,
        enabled: false,
      });
      assert.equal(created.ok, true);
      if (!created.ok) return;
      assert.equal(created.automation.id, 'test-task');
      assert.equal(created.automation.enabled, false);
      assert.equal(created.automation.nextRunAt, null);

      const toggled = handlers.setEnabled({ id: 'test-task', enabled: true });
      assert.equal(toggled.ok, true);
      if (toggled.ok) {
        assert.equal(toggled.automation.enabled, true);
        assert.ok(toggled.automation.nextRunAt);
      }

      const updated = handlers.update({
        id: 'test-task',
        patch: { schedule: '*/15 * * * *', cwd: null, timeout: 60 },
      });
      assert.equal(updated.ok, true);
      if (updated.ok) {
        assert.equal(updated.automation.schedule, '*/15 * * * *');
        assert.equal(updated.automation.cwd, undefined);
        assert.equal(updated.automation.timeout, 60);
      }

      const ran = await handlers.runNow({ id: 'test-task', withPrecheck: false });
      assert.equal(ran.ok, true);
      if (ran.ok) {
        assert.equal(ran.run.status, 'ok');
        assert.equal(ran.run.stdoutTail, 'hello stdout');
      }

      const runsRes = handlers.runs({ automationId: 'test-task', status: 'ok', limit: 10 });
      assert.equal(runsRes.ok, true);
      if (runsRes.ok) {
        assert.equal(runsRes.runs.length, 1);
      }

      const fetched = handlers.get({ id: 'test-task' });
      assert.equal(fetched.ok, true);
      if (fetched.ok) {
        assert.equal(fetched.nextRuns.length, 5);
        assert.equal(fetched.recentRuns.length, 1);
      }

      const listed = handlers.list({ enabled: true });
      assert.equal(listed.ok, true);
      if (listed.ok) {
        assert.equal(listed.automations.length, 1);
        assert.equal(listed.automations[0]?.lastRun?.status, 'ok');
      }

      const removed = handlers.remove({ id: 'test-task' });
      assert.equal(removed.ok, true);
      assert.equal(handlers.get({ id: 'test-task' }).ok, false);
    } finally {
      cleanupDir(root);
    }
  });

  it('rejects malformed payloads with INVALID_PAYLOAD and missing ids with NOT_FOUND', async () => {
    const root = makeTempRoot();
    try {
      const store = new AutomationStore(root);
      const scheduler = new AutomationScheduler({ store, persistState: false });
      const handlers = createAutomationIpcHandlers({
        getStore: () => store,
        getScheduler: () => scheduler,
      });

      // list validation
      assert.deepEqual(handlers.list('bad').ok, false);
      const badList = handlers.list({ enabled: 'yes' });
      assert.equal(badList.ok, false);
      if (!badList.ok) assert.equal(badList.code, 'INVALID_PAYLOAD');

      // create validation
      for (const badPayload of [
        null,
        [],
        { name: '', schedule: 'hourly', command: 'echo 1' },
        { name: 'ok', schedule: 'not-a-cron', command: 'echo 1' },
        { name: 'ok', schedule: 'hourly', command: '' },
        { name: 'ok\0bad', schedule: 'hourly', command: 'echo 1' },
        { name: 'ok', schedule: 'hourly', command: 'echo 1', timeout: -5 },
        { name: 'ok', schedule: 'hourly', command: 'echo 1', timeout: 999_999 },
        { name: 'ok', schedule: 'hourly', command: 'echo 1', enabled: 'true' },
        { id: '../escape', name: 'ok', schedule: 'hourly', command: 'echo 1' },
      ]) {
        const res = handlers.create(badPayload);
        assert.equal(res.ok, false, `Expected INVALID_PAYLOAD for ${JSON.stringify(badPayload)}`);
        if (!res.ok) assert.equal(res.code, 'INVALID_PAYLOAD');
      }

      // update validation
      const emptyPatch = handlers.update({ id: 'valid-id', patch: {} });
      assert.equal(emptyPatch.ok, false);
      if (!emptyPatch.ok) assert.equal(emptyPatch.code, 'INVALID_PAYLOAD');

      const missingUpdate = handlers.update({ id: 'does-not-exist', patch: { name: 'Renamed' } });
      assert.equal(missingUpdate.ok, false);
      if (!missingUpdate.ok) assert.equal(missingUpdate.code, 'NOT_FOUND');

      // setEnabled validation
      const badToggle = handlers.setEnabled({ id: 'valid-id', enabled: 1 });
      assert.equal(badToggle.ok, false);
      if (!badToggle.ok) assert.equal(badToggle.code, 'INVALID_PAYLOAD');

      // runNow validation
      const badRunNow = await handlers.runNow({ id: 'valid-id', withPrecheck: 'yes' });
      assert.equal(badRunNow.ok, false);
      if (!badRunNow.ok) assert.equal(badRunNow.code, 'INVALID_PAYLOAD');

      const missingRunNow = await handlers.runNow({ id: 'does-not-exist' });
      assert.equal(missingRunNow.ok, false);
      if (!missingRunNow.ok) assert.equal(missingRunNow.code, 'NOT_FOUND');

      // runs validation
      for (const badQuery of [{ status: 'unknown' }, { limit: 0 }, { limit: 501 }, { limit: 1.5 }, { automationId: '../bad' }]) {
        const res = handlers.runs(badQuery);
        assert.equal(res.ok, false);
        if (!res.ok) assert.equal(res.code, 'INVALID_PAYLOAD');
      }
    } finally {
      cleanupDir(root);
    }
  });

  it('enforces sidebar/terminalPopout surface restrictions through Chrome IPC router', () => {
    const root = makeTempRoot();
    try {
      const store = new AutomationStore(root);
      const scheduler = new AutomationScheduler({ store, persistState: false });
      const routes = createAutomationIpcRoutes({
        getStore: () => store,
        getScheduler: () => scheduler,
      });

      const fakeHost = {} as NativeTabHost;
      const sidebarSender = { id: 1 } as unknown as WebContents;
      const tabSender = { id: 2 } as unknown as WebContents;

      setChromeSenderResolver((sender) => {
        if (sender === sidebarSender) return { host: fakeHost, surface: 'sidebar' };
        if (sender === tabSender) return { host: fakeHost, surface: 'tab' };
        return undefined;
      });

      const okRes = dispatchChromeRoute(routes, AUTOMATION_CHANNELS.LIST, sidebarSender, [{}]) as { ok: boolean };
      assert.equal(okRes.ok, true);

      assert.throws(
        () => dispatchChromeRoute(routes, AUTOMATION_CHANNELS.LIST, tabSender, [{}]),
        (err: unknown) => err instanceof ChromeSurfaceMismatchError,
      );
    } finally {
      setChromeSenderResolver(undefined);
      cleanupDir(root);
    }
  });

  it('exposes timezone, missed-grace nextRunAt, effectiveAgentModel, and lastOutcomeCode across IPC and MCP while allowing safe legacy edits', async () => {
    const root = makeTempRoot();
    try {
      const store = new AutomationStore(root);
      const now = new Date('2026-12-20T09:00:30.000Z');
      const scheduler = new AutomationScheduler({ store, persistState: false, now: () => now });
      const handlers = createAutomationIpcHandlers({
        getStore: () => store,
        getScheduler: () => scheduler,
        now: () => now,
      });

      // Seed a legacy AGY record with bare family model and a one-off bell inside grace window
      const defs = {
        schemaVersion: 1,
        automations: [
          {
            id: 'legacy-agy-tz',
            name: 'Legacy AGY Job',
            schedule: '0 9 * * *',
            timezone: 'UTC',
            actionKind: 'agent-turn',
            command: '',
            prompt: 'check status',
            agentTurn: { cli: 'agy', model: 'gemini-4-neon', extraArgs: ['--fast'] },
            timeout: 120,
            enabled: true,
            createdAt: '2026-12-10T00:00:00.000Z',
            updatedAt: '2026-12-10T00:00:00.000Z',
          },
          {
            id: 'bell-in-grace',
            name: 'Bell In Grace',
            schedule: 'once@2026-12-20T09:00:00.000Z',
            notAfter: '2026-12-20T09:00:00.000Z',
            nextRetryAt: '2026-12-20T09:01:00.000Z',
            actionKind: 'shell',
            command: 'echo hi',
            timeout: 60,
            enabled: true,
            createdAt: '2026-12-10T00:00:00.000Z',
            updatedAt: '2026-12-10T00:00:00.000Z',
          },
        ],
      };
      fs.mkdirSync(store.getDir(), { recursive: true });
      fs.writeFileSync(store.getDefinitionsPath(), JSON.stringify(defs, null, 2), 'utf8');
      store.invalidateCache();
      store.appendRun({
        runId: 'run-fail-1',
        automationId: 'legacy-agy-tz',
        automationName: 'Legacy AGY Job',
        trigger: 'scheduled',
        startedAt: '2026-12-19T09:00:00.000Z',
        endedAt: '2026-12-19T09:00:05.000Z',
        durationMs: 5000,
        exitCode: 0,
        signal: null,
        status: 'failed',
        outcomeCode: 'structured_json_error',
        scheduledFor: '2026-12-19T09:00:00.000Z',
        stdoutTail: '{"ok":false}',
        stderrTail: '',
        stdoutTruncated: false,
        stderrTruncated: false,
        precheckRan: false,
        error: 'structured error',
      });

      const catalogue = new CapabilityCatalogue({
        runtime: { mode: 'standalone', lifecycle: 'active' },
        projectId: 'proj_test',
        workspaceId: 'ws_test',
        runtimeId: 'rt_test',
        hostEpoch: 1,
        isTabAllowed: () => true,
        resolveTabId: (id: string) => id,
        getDocumentGeneration: () => 1,
      });
      registerAutomationCapabilities(catalogue, {
        getStore: () => store,
        getRunningIds: () => new Set<string>(),
        now: () => now,
      });
      const listDef = catalogue.get('anti.automation.list');
      const mcpRes = (await listDef?.execute(
        {},
        { projectId: 'proj_test', workspaceId: 'ws_test', runtimeId: 'rt_test' } as never,
      )) as {
        count: number;
        automations: Array<{
          id: string;
          timezone?: string;
          nextRunAt: string | null;
          effectiveAgentModel?: string;
          lastOutcomeCode?: string | null;
        }>;
      };
      const mcpAgy = mcpRes.automations.find((a) => a.id === 'legacy-agy-tz');
      assert.equal(mcpAgy?.timezone, 'UTC');
      assert.equal(mcpAgy?.effectiveAgentModel, 'gemini-4-neon-high');
      assert.equal(mcpAgy?.lastOutcomeCode, 'structured_json_error');

      // Legacy equal-notAfter one-off bell with retry inside DEFAULT_MISSED_GRACE_MS (120s) stays active
      const mcpBell = mcpRes.automations.find((a) => a.id === 'bell-in-grace');
      assert.equal(mcpBell?.nextRunAt, '2026-12-20T09:01:00.000Z');

      // Non-schedule edit on legacy one-off bell with equal notAfter succeeds without reschedule
      const bellEdit = handlers.update({
        id: 'bell-in-grace',
        patch: { name: 'Bell Renamed' },
      });
      assert.equal(bellEdit.ok, true, bellEdit.ok ? '' : bellEdit.error);
      if (bellEdit.ok) {
        assert.equal(bellEdit.automation.name, 'Bell Renamed');
        assert.equal(bellEdit.automation.schedule, 'once@2026-12-20T09:00:00.000Z');
      }

      // Updating timezone via IPC works and rejects invalid timezone
      const tzUpdate = handlers.update({
        id: 'legacy-agy-tz',
        patch: { timezone: 'Asia/Ho_Chi_Minh' },
      });
      assert.equal(tzUpdate.ok, true, tzUpdate.ok ? '' : tzUpdate.error);
      if (tzUpdate.ok) {
        assert.equal(tzUpdate.automation.timezone, 'Asia/Ho_Chi_Minh');
        assert.equal(tzUpdate.automation.effectiveAgentModel, 'gemini-4-neon-high');
      }
      const badTz = handlers.update({
        id: 'legacy-agy-tz',
        patch: { timezone: 'Mars/Olympus_Mons' },
      });
      assert.equal(badTz.ok, false);
      if (!badTz.ok) assert.equal(badTz.code, 'INVALID_PAYLOAD');
    } finally {
      cleanupDir(root);
    }
  });
});
