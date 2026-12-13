import { after, before, describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { runCli } from '../../src/main/automation/cli';
import { createAutomationIpcHandlers } from '../../src/main/automation/ipc';
import { classifyCommandOutcome } from '../../src/main/automation/outcome';
import {
  buildAgentTurnInvocation,
  hasAgyModelOverrideArg,
  resolveEffectiveAgentTurnModel,
  runAutomation,
  stripAgyModelOverrideArgs,
} from '../../src/main/automation/runner';
import {
  findDueWindow,
  getEffectiveNextRunTime,
  getNextRunTime,
  parseTimestampInput,
  resolveEffectiveNotAfterMs,
  validateTimezone,
} from '../../src/main/automation/schedule';
import { AutomationScheduler } from '../../src/main/automation/scheduler';
import { AutomationStore } from '../../src/main/automation/store';
import { DEFAULT_AGY_AUTOMATION_MODEL, type AutomationRunRecord } from '../../src/main/automation/types';
import { setMachinePressureProbeOverride } from '../../src/main/spawn/machine-pressure-probe';
import { SpawnQueue } from '../../src/main/spawn/spawn-queue';

before(() => {
  setMachinePressureProbeOverride({ freeMb: 8192, totalMb: 16384, cpuPct: 10, lagMs: 2 });
});

after(() => {
  setMachinePressureProbeOverride(null);
});

function makeTempRoot(prefix = 'antifan-auto-integrity-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup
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
    durationMs: 12,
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

describe('Automation Outcome Integrity (zero-exit structured errors vs benign output)', () => {
  it('classifies zero-exit structured JSON errors, pretty-printed JSON, fatal status lines, tracebacks, and Gac-shaped stderr parse errors as failed', () => {
    const cases: Array<{ label: string; input: Parameters<typeof classifyCommandOutcome>[0]; expectedCode: string }> = [
      {
        label: 'gac-produce-tick zero-exit with stderr JSONDecodeError on prompt.txt',
        input: {
          exitCode: 0,
          signal: null,
          timedOut: false,
          stdoutTail: 'polled=0 done=0 failed=0 blocked=0 started=0\r\nTẠM DỪNG ttb: 4 lần liên tiếp bỏ video\r\n',
          stderrTail:
            'gen: E:\\Work\\Gác\\channels\\sample\\videos\\sample-vid\\prompt.txt không đọc được: Expecting value: line 1 column 1 (char 0)\r\n',
        },
        expectedCode: 'stderr_fatal_error',
      },
      {
        label: 'zero-exit JSON ok=false',
        input: {
          exitCode: 0,
          signal: null,
          timedOut: false,
          stdoutTail: '{"ok": false, "error": "upstream 502"}',
          stderrTail: '',
        },
        expectedCode: 'structured_json_error',
      },
      {
        label: 'zero-exit pretty-printed trailing JSON with failed count > 0',
        input: {
          exitCode: 0,
          signal: null,
          timedOut: false,
          stdoutTail: 'Run summary:\n{\n  "status": "partial",\n  "counts": {\n    "done": 2,\n    "failed": 1\n  }\n}\n',
          stderrTail: '',
        },
        expectedCode: 'structured_json_error',
      },
      {
        label: 'zero-exit STATUS: FAILED line',
        input: {
          exitCode: 0,
          signal: null,
          timedOut: false,
          stdoutTail: 'Step 1 ok\nSTATUS: FAILED\n',
          stderrTail: '',
        },
        expectedCode: 'structured_status_error',
      },
      {
        label: 'zero-exit key-value exit=2 line',
        input: {
          exitCode: 0,
          signal: null,
          timedOut: false,
          stdoutTail: 'status: insufficient\nexit=2\n',
          stderrTail: '',
        },
        expectedCode: 'structured_status_error',
      },
      {
        label: 'zero-exit non-zero failed counter line',
        input: {
          exitCode: 0,
          signal: null,
          timedOut: false,
          stdoutTail: 'polled=3 done=1 failed=2 blocked=0 started=0\n',
          stderrTail: '',
        },
        expectedCode: 'structured_status_error',
      },
      {
        label: 'zero-exit Python Traceback on stderr',
        input: {
          exitCode: 0,
          signal: null,
          timedOut: false,
          stdoutTail: '',
          stderrTail: 'Traceback (most recent call last):\n  File "job.py", line 9\nRuntimeError: broken pipe\n',
        },
        expectedCode: 'unhandled_exception',
      },
      {
        label: 'zero-exit Node Error: prefix on stderr',
        input: {
          exitCode: 0,
          signal: null,
          timedOut: false,
          stdoutTail: '',
          stderrTail: 'Error: ECONNREFUSED 127.0.0.1:8080\n',
        },
        expectedCode: 'stderr_fatal_error',
      },
    ];

    for (const c of cases) {
      const res = classifyCommandOutcome(c.input);
      assert.equal(res.status, 'failed', `Expected failed for ${c.label}`);
      assert.equal(res.outcomeCode, c.expectedCode, `Expected ${c.expectedCode} for ${c.label}`);
      assert.ok(res.reason && res.reason.length > 0, `Expected diagnostic reason for ${c.label}`);
    }
  });

  it('never misclassifies clean runs, benign stderr warnings, table headers, error prose, or recovered retries', () => {
    const benignCases: Array<{ label: string; input: Parameters<typeof classifyCommandOutcome>[0] }> = [
      {
        label: 'clean zero counts',
        input: {
          exitCode: 0,
          signal: null,
          timedOut: false,
          stdoutTail: 'polled=0 done=0 failed=0 blocked=0 started=0\n',
          stderrTail: '',
        },
      },
      {
        label: 'gac-slot-measure pipe table with lỗi column header',
        input: {
          exitCode: 0,
          signal: null,
          timedOut: false,
          stdoutTail:
            'Page | đường đo | token | mới ghi | đến hạn | đã đo | đo trễ | lỗi\r\n' +
            'ttb | local | có | 4 | 0 | 0 | 0 | 0 | \r\n',
          stderrTail: '',
        },
      },
      {
        label: 'ux-ui-all-update staging summary',
        input: {
          exitCode: 0,
          signal: null,
          timedOut: false,
          stdoutTail:
            'impeccable staged added=0 modified=28 deleted=1 decision=stage reasons=non-markdown:6,scan-high:SKILL.md\n',
          stderrTail: '',
        },
      },
      {
        label: 'Node DeprecationWarning and npm warn on stderr',
        input: {
          exitCode: 0,
          signal: null,
          timedOut: false,
          stdoutTail: 'All checks passed\n',
          stderrTail: '(node:42) [DEP0040] DeprecationWarning: punycode\nnpm warn deprecated pkg@1.0\nWARNING: slow\n',
        },
      },
      {
        label: 'prose mentioning error word and zero error counts',
        input: {
          exitCode: 0,
          signal: null,
          timedOut: false,
          stdoutTail: 'Audited error-handler.ts: 0 errors found, no errors left.\n',
          stderrTail: 'INFO: error_count=0 failed=0\n',
        },
      },
      {
        label: 'recovered transient error followed by success',
        input: {
          exitCode: 0,
          signal: null,
          timedOut: false,
          stdoutTail: 'Retry 1 failed: ETIMEDOUT\nRetry 2 succeeded (recovered)\nSTATUS: DONE\n',
          stderrTail: 'Error: transient ETIMEDOUT\nRetry 2 succeeded (recovered)\n',
        },
      },
      {
        label: 'JSON with recovered=true',
        input: {
          exitCode: 0,
          signal: null,
          timedOut: false,
          stdoutTail: '{"status": "ok", "recovered": true, "errors": []}',
          stderrTail: '',
        },
      },
    ];

    for (const c of benignCases) {
      const res = classifyCommandOutcome(c.input);
      assert.equal(res.status, 'ok', `False positive on benign case: ${c.label} (${res.reason ?? ''})`);
      assert.equal(res.outcomeCode, 'ok');
    }
  });

  it('persists zero-exit structured failure and silent non-zero exit diagnostics through runAutomation', async () => {
    const root = makeTempRoot();
    try {
      const store = new AutomationStore(root);
      const fakeZeroFail = store.create({
        id: 'zero-exit-json-fail',
        name: 'Zero Exit JSON Fail',
        schedule: 'hourly',
        command: nodeEvalCmd('console.log(JSON.stringify({ ok: false, error: "quota_exhausted" })); process.exit(0);'),
        timeout: 15,
      });
      const rec1 = await runAutomation(store, fakeZeroFail.id);
      assert.equal(rec1.exitCode, 0);
      assert.equal(rec1.status, 'failed');
      assert.equal(rec1.outcomeCode, 'structured_json_error');
      assert.match(rec1.error ?? '', /quota_exhausted/);

      const silentExit2 = store.create({
        id: 'silent-exit-2',
        name: 'Silent Exit 2',
        schedule: 'hourly',
        command: nodeEvalCmd('process.exit(2);'),
        timeout: 15,
      });
      const rec2 = await runAutomation(store, silentExit2.id);
      assert.equal(rec2.exitCode, 2);
      assert.equal(rec2.status, 'failed');
      assert.equal(rec2.outcomeCode, 'nonzero_exit');
      assert.match(rec2.error ?? '', /exited with code 2/i);

      const benignWarn = store.create({
        id: 'benign-warn',
        name: 'Benign Warn',
        schedule: 'hourly',
        command: nodeEvalCmd('console.error("WARNING: cache cold"); console.log("ok=true failed=0");'),
        timeout: 15,
      });
      const rec3 = await runAutomation(store, benignWarn.id);
      assert.equal(rec3.exitCode, 0);
      assert.equal(rec3.status, 'ok');
      assert.equal(rec3.outcomeCode, 'ok');
      assert.equal(rec3.error, undefined);
    } finally {
      cleanupDir(root);
    }
  });

  it('enforces chronological recovery ordering, independent stderr fatal errors, partial failure visibility, nested status, and benign JSON mentions', () => {
    // 1. Earlier transient JSON failure superseded by later FINAL recovered JSON -> ok
    const laterRecovery = classifyCommandOutcome({
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdoutTail: '{"status":"failed","error":"HTTP 429"}\n{"ok":true,"status":"ok","recovered":true}\n',
      stderrTail: '',
    });
    assert.equal(laterRecovery.status, 'ok');

    // 2. Reversed order: earlier JSON recovery followed by late JSON failure -> failed
    const reversedJson = classifyCommandOutcome({
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdoutTail: '{"ok":true,"recovered":true}\n{"status":"failed","error":"disk full"}\n',
      stderrTail: '',
    });
    assert.equal(reversedJson.status, 'failed');
    assert.equal(reversedJson.outcomeCode, 'structured_json_error');

    // 3. Reversed order on text lines: earlier recovery + STATUS: DONE followed by late FATAL -> failed
    const reversedLines = classifyCommandOutcome({
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdoutTail: 'Retry 1 succeeded (recovered)\nSTATUS: DONE\nFATAL: ledger flush aborted\n',
      stderrTail: '',
    });
    assert.equal(reversedLines.status, 'failed');
    assert.equal(reversedLines.outcomeCode, 'structured_status_error');

    // 4. Independent stderr fatal MUST NOT be hidden by earlier stdout recovery or recovered JSON
    const stdoutRecoveryStderrTraceback = classifyCommandOutcome({
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdoutTail: 'Retry 1 succeeded (recovered)\nSTATUS: DONE\n',
      stderrTail: 'Traceback (most recent call last):\n  File "job.py", line 9\nRuntimeError: crash on teardown\n',
    });
    assert.equal(stdoutRecoveryStderrTraceback.status, 'failed');
    assert.equal(stdoutRecoveryStderrTraceback.outcomeCode, 'unhandled_exception');

    const jsonRecoveredStderrFatal = classifyCommandOutcome({
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdoutTail: '{"ok":true,"recovered":true}\n',
      stderrTail: 'FATAL: database write lost\n',
    });
    assert.equal(jsonRecoveredStderrFatal.status, 'failed');
    assert.equal(jsonRecoveredStderrFatal.outcomeCode, 'stderr_fatal_error');

    // 5. Earlier JSON failure followed by plain {ok:true} WITHOUT recovered:true (e.g. step 1 failed, step 2 ran) -> failed
    const unrecoveredFollowingOk = classifyCommandOutcome({
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdoutTail: '{"status":"failed","error":"step 1 failed"}\n{"ok":true,"step":2}\n',
      stderrTail: '',
    });
    assert.equal(unrecoveredFollowingOk.status, 'failed');

    // 6. Partial failure visibility: {ok:true, failed:1} is NOT full success unless recovered:true
    const partialFail = classifyCommandOutcome({
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdoutTail: '{"ok":true,"done":2,"failed":1}',
      stderrTail: '',
    });
    assert.equal(partialFail.status, 'failed');
    assert.equal(partialFail.outcomeCode, 'structured_json_error');
    assert.match(partialFail.reason ?? '', /partial failure failed=1/i);

    const partialRecovered = classifyCommandOutcome({
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdoutTail: '{"ok":true,"recovered":true,"done":3,"failed":1}',
      stderrTail: '',
    });
    assert.equal(partialRecovered.status, 'ok');

    // 7. Nested status failure inside result/summary
    const nestedStatusFail = classifyCommandOutcome({
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdoutTail: '{"ok":true,"result":{"status":"failed","error":"upload rejected"}}',
      stderrTail: '',
    });
    assert.equal(nestedStatusFail.status, 'failed');
    assert.equal(nestedStatusFail.outcomeCode, 'structured_json_error');

    // 8. Benign JSON mentions + warnings remain ok
    const benignJsonMentions = classifyCommandOutcome({
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdoutTail: '{"ok":true,"message":"checked error handling and failed tests: 0","failed":0,"errors":[],"warnings":["slow mirror"]}',
      stderrTail: 'WARNING: using cached metadata\n(node:7) DeprecationWarning: legacy flag\n',
    });
    assert.equal(benignJsonMentions.status, 'ok');
  });
});

describe('One-shot validation, legacy end=start compat, no-double-run, no-missed-run, timezone', () => {
  it('rejects invalid one-shot notAfter <= fireAt and enabling past/expired jobs via store & IPC', () => {
    const root = makeTempRoot();
    try {
      const store = new AutomationStore(root);
      const now = new Date('2026-12-13T06:00:00.000Z');

      // end == start rejected on create
      assert.throws(
        () =>
          store.create(
            {
              name: 'Eq Window',
              schedule: 'once@2026-12-20T09:00:00+07:00',
              notAfter: '2026-12-20T02:00:00.000Z',
              command: 'echo x',
            },
            now,
          ),
        /strictly after/i,
      );

      // end < start rejected on create
      assert.throws(
        () =>
          store.create(
            {
              name: 'Before Window',
              schedule: 'once@2026-12-20T09:00:00+07:00',
              notAfter: '2026-12-20T01:00:00.000Z',
              command: 'echo x',
            },
            now,
          ),
        /cannot be earlier/i,
      );

      // Enabling an already-past one-shot rejected on create
      assert.throws(
        () =>
          store.create(
            {
              name: 'Past Enabled',
              schedule: 'once@2026-12-11T09:00:00+07:00',
              command: 'echo x',
              enabled: true,
            },
            now,
          ),
        /already in the past/i,
      );

      // Disabled archived past one-shot can be created/edited for metadata, but cannot be re-enabled
      const archived = store.create(
        {
          id: 'archived-once',
          name: 'Archived Once',
          schedule: 'once@2026-12-11T09:00:00+07:00',
          command: 'echo old',
          enabled: false,
        },
        now,
      );
      const renamed = store.update(archived.id, { name: 'Archived Once v2' }, now);
      assert.equal(renamed.name, 'Archived Once v2');
      assert.equal(renamed.enabled, false);

      const scheduler = new AutomationScheduler({ store, disableSpawnGate: true, persistState: false, now: () => now });
      const ipc = createAutomationIpcHandlers({ getStore: () => store, getScheduler: () => scheduler, now: () => now });
      const enableRes = ipc.setEnabled({ id: archived.id, enabled: true });
      assert.equal(enableRes.ok, false);
      if (!enableRes.ok) {
        assert.equal(enableRes.code, 'INVALID_PAYLOAD');
        assert.match(enableRes.error, /already in the past/i);
      }
      assert.equal(store.get(archived.id)?.enabled, false);
    } finally {
      cleanupDir(root);
    }
  });

  it('safely executes enabled legacy once@ with notAfter == fireAt on-time, but expires past grace without running', async () => {
    const root = makeTempRoot();
    try {
      const store = new AutomationStore(root);
      fs.mkdirSync(store.getDir(), { recursive: true });
      fs.writeFileSync(
        store.getDefinitionsPath(),
        JSON.stringify(
          {
            schemaVersion: 1,
            automations: [
              {
                id: 'legacy-future-ontime',
                name: 'Legacy OnTime',
                schedule: 'once@2026-12-20T09:00:00+07:00',
                command: 'echo ontime',
                timeout: 60,
                notAfter: '2026-12-20T02:00:00.000Z',
                autoDisableOnSuccess: true,
                enabled: true,
                createdAt: '2026-12-11T10:00:00.000Z',
                updatedAt: '2026-12-11T10:00:00.000Z',
              },
              {
                id: 'legacy-past-stale',
                name: 'Legacy Stale',
                schedule: 'once@2026-12-11T09:00:00+07:00',
                command: 'echo stale',
                timeout: 60,
                notAfter: '2026-12-11T02:00:00.000Z',
                autoDisableOnSuccess: true,
                enabled: true,
                createdAt: '2026-12-11T01:00:00.000Z',
                updatedAt: '2026-12-11T01:00:00.000Z',
              },
              {
                id: 'legacy-disabled-past',
                name: 'Legacy Disabled',
                schedule: 'once@2026-12-11T09:00:00+07:00',
                command: 'echo off',
                timeout: 60,
                notAfter: '2026-12-11T02:00:00.000Z',
                autoDisableOnSuccess: true,
                enabled: false,
                createdAt: '2026-12-11T01:00:00.000Z',
                updatedAt: '2026-12-11T01:00:00.000Z',
              },
            ],
          },
          null,
          2,
        ),
      );

      assert.equal(
        resolveEffectiveNotAfterMs(
          { schedule: 'once@2026-12-20T09:00:00+07:00', notAfter: '2026-12-20T02:00:00.000Z' },
          120_000,
        ).isLegacyEqual,
        true,
      );

      let clock = new Date('2026-12-20T01:59:55.000Z');
      const executed: string[] = [];
      const scheduler = new AutomationScheduler({
        store,
        disableSpawnGate: true,
        persistState: false,
        now: () => new Date(clock.getTime()),
        initialLastTickAt: new Date(clock.getTime()),
        runner: async (s, id, opts) => {
          executed.push(id);
          const rec = makeFakeRun(id, 'ok', clock, { scheduledFor: opts?.scheduledFor });
          s.appendRun(rec);
          return rec;
        },
      });
      try {
        // Wake 50ms after fireAt (exact smart-wake timing)
        clock = new Date('2026-12-20T02:00:00.050Z');
        const sum = scheduler.tick();
        assert.deepEqual(sum.launchedIds, ['legacy-future-ontime']);
        assert.deepEqual(sum.expiredIds, ['legacy-past-stale']);
        assert.ok(!sum.launchedIds.includes('legacy-disabled-past'));
      } finally {
        await scheduler.dispose();
      }

      assert.deepEqual(executed, ['legacy-future-ontime']);
      assert.equal(store.get('legacy-future-ontime')?.enabled, false, 'auto-disabled after success');
      assert.equal(store.get('legacy-past-stale')?.enabled, false, 'auto-disabled on expiration');
      assert.equal(store.get('legacy-disabled-past')?.enabled, false, 'never re-enabled');
    } finally {
      cleanupDir(root);
    }
  });

  it('prevents double-run across restarts for the same scheduled slot and drops disabled/expired queued tickets', async () => {
    const root = makeTempRoot();
    try {
      const store = new AutomationStore(root);
      const t0 = new Date('2026-12-20T01:59:00.000Z');
      store.create(
        {
          id: 'dedup-job',
          name: 'Dedup Job',
          schedule: '0 2 * * *',
          timezone: 'UTC',
          command: 'echo once',
          enabled: true,
        },
        t0,
      );

      let executions = 0;
      const tFire = new Date('2026-12-20T02:00:05.000Z');
      const s1 = new AutomationScheduler({
        store,
        disableSpawnGate: true,
        persistState: true,
        now: () => new Date(tFire.getTime()),
        initialLastTickAt: t0,
        runner: async (s, id, opts) => {
          executions += 1;
          const rec = makeFakeRun(id, 'ok', tFire, { scheduledFor: opts?.scheduledFor });
          s.appendRun(rec);
          return rec;
        },
      });
      try {
        const sum1 = s1.tick();
        assert.deepEqual(sum1.launchedIds, ['dedup-job']);
      } finally {
        await s1.dispose();
      }
      assert.equal(executions, 1);

      // Simulate restart with stale cursor before 02:00:00Z -> must NOT double-run slot 02:00:00Z
      const tRestart = new Date('2026-12-20T02:00:25.000Z');
      const s2 = new AutomationScheduler({
        store,
        disableSpawnGate: true,
        persistState: true,
        now: () => new Date(tRestart.getTime()),
        initialLastTickAt: t0,
        runner: async (s, id, opts) => {
          executions += 1;
          const rec = makeFakeRun(id, 'ok', tRestart, { scheduledFor: opts?.scheduledFor });
          s.appendRun(rec);
          return rec;
        },
      });
      try {
        const sum2 = s2.tick();
        assert.deepEqual(sum2.launchedIds, []);
      } finally {
        await s2.dispose();
      }
      assert.equal(executions, 1, 'same scheduled slot must never double-run');

      // Queued scheduled ticket whose job is later disabled must NOT execute on drain
      const queue = new SpawnQueue({ queueDir: path.join(root, 'sq') });
      const qJob = store.create(
        { id: 'queued-then-disabled', name: 'Queued Disabled', schedule: 'hourly', command: 'echo no', enabled: true },
        t0,
      );
      let queuedExecs = 0;
      const s3 = new AutomationScheduler({
        store,
        spawnQueue: queue,
        persistState: false,
        now: () => new Date(tRestart.getTime()),
        runner: async (s, id) => {
          queuedExecs += 1;
          return makeFakeRun(id, 'ok', tRestart);
        },
      });
      queue.enqueue({
        source: 'automation',
        kind: 'automation',
        dedupeKey: `automation:${qJob.id}`,
        label: qJob.name,
        reasons: ['RAM low'],
        payload: { automationId: qJob.id, trigger: 'scheduled' },
      });
      store.update(qJob.id, { enabled: false }, tRestart);
      await queue.drainOnce();
      await s3.dispose();
      queue.stop();
      assert.equal(queuedExecs, 0, 'disabled automation must not execute when queued ticket drains');
    } finally {
      cleanupDir(root);
    }
  });

  it('respects explicit IANA timezones (UTC, Asia/Ho_Chi_Minh, America/New_York DST) and validates offsets', () => {
    assert.equal(validateTimezone('Asia/Ho_Chi_Minh'), 'Asia/Ho_Chi_Minh');
    assert.throws(() => validateTimezone('Mars/Olympus'), /Invalid IANA timezone/i);

    // 08:00 UTC vs 08:00 Asia/Ho_Chi_Minh (+07:00 => 01:00 UTC)
    const ref = new Date('2026-12-20T00:30:00.000Z');
    assert.equal(getNextRunTime('0 8 * * *', ref, 'UTC')?.toISOString(), '2026-12-20T08:00:00.000Z');
    assert.equal(getNextRunTime('0 8 * * *', ref, 'Asia/Ho_Chi_Minh')?.toISOString(), '2026-12-20T01:00:00.000Z');

    // America/New_York spring-forward DST on 2026-03-08 (02:00 jumps to 03:00; 02:30 does not exist)
    const beforeSpring = new Date('2026-03-08T06:00:00.000Z'); // 01:00 EST
    const nextSpring = getNextRunTime('30 2 * * *', beforeSpring, 'America/New_York');
    // Must skip nonexistent 2026-03-08 02:30 and land on 2026-03-09 02:30 EDT (06:30 UTC)
    assert.equal(nextSpring?.toISOString(), '2026-03-09T06:30:00.000Z');

    // America/New_York fall-back DST on 2026-11-01 (01:30 occurs twice: 05:30Z EDT and 06:30Z EST)
    const beforeFall = new Date('2026-11-01T05:00:00.000Z'); // 01:00 EDT
    const firstFall = getNextRunTime('30 1 * * *', beforeFall, 'America/New_York');
    assert.equal(firstFall?.toISOString(), '2026-11-01T05:30:00.000Z');
    // Subsequent evaluation from 05:30Z must advance to next day (no double-run on repeated local hour)
    const afterFirstFall = getNextRunTime('30 1 * * *', firstFall!, 'America/New_York');
    assert.equal(afterFirstFall?.toISOString(), '2026-11-02T06:30:00.000Z');

    // ISO-8601 offset validation & space/fractional support
    assert.equal(
      parseTimestampInput('2026-12-12 08:15:00.123456+07:00').toISOString(),
      '2026-12-12T01:15:00.123Z',
    );
    assert.throws(() => parseTimestampInput('2026-12-12T08:15:00+25:00'), /Invalid timezone offset/i);

    // getEffectiveNextRunTime respects timezone
    const eff = getEffectiveNextRunTime(
      { schedule: '0 8 * * *', timezone: 'Asia/Ho_Chi_Minh', enabled: true },
      ref,
    );
    assert.equal(eff?.toISOString(), '2026-12-20T01:00:00.000Z');
  });

  it('computes exact latest slot after long missed intervals, fires DST fall-back strictly once per wall-clock slot, and preserves impossible-window reason on queued drain', async () => {
    // 1. Exact latest slot when interval > grace + 60s (e.g. */10 after 3h05m downtime, grace=2m)
    const w10 = findDueWindow(
      '*/10 * * * *',
      new Date('2026-12-20T10:00:00.000Z'),
      new Date('2026-12-20T13:05:00.000Z'),
      120_000,
      'UTC',
    );
    assert.ok(w10);
    assert.equal(w10.firstDueAt.toISOString(), '2026-12-20T10:10:00.000Z');
    assert.equal(w10.latestDueAt.toISOString(), '2026-12-20T13:00:00.000Z');
    assert.equal(w10.multipleMissed, true);

    // 2. Multi-hour interval waking inside grace of the latest slot (0 */3 waking at 12:01Z)
    const w3h = findDueWindow(
      '0 */3 * * *',
      new Date('2026-12-20T00:00:00.000Z'),
      new Date('2026-12-20T12:01:00.000Z'),
      120_000,
      'UTC',
    );
    assert.ok(w3h);
    assert.equal(w3h.firstDueAt.toISOString(), '2026-12-20T03:00:00.000Z');
    assert.equal(w3h.latestDueAt.toISOString(), '2026-12-20T12:00:00.000Z');

    // 3. DST fall-back (America/New_York 2026-11-01): 01:30 occurs at 05:30Z (EDT) and repeats at 06:30Z (EST).
    // Even ticking across the fall-back boundary (05:59:30Z -> 06:00:05Z -> 06:30:05Z), it must fire ONLY ONCE at 05:30Z.
    assert.equal(
      getNextRunTime('30 1 * * *', new Date('2026-11-01T05:59:30.000Z'), 'America/New_York')?.toISOString(),
      '2026-11-02T06:30:00.000Z',
    );
    assert.equal(
      getNextRunTime('30 1 * * *', new Date('2026-11-01T06:15:00.000Z'), 'America/New_York')?.toISOString(),
      '2026-11-02T06:30:00.000Z',
    );

    const root = makeTempRoot('antifan-auto-dst-');
    try {
      const store = new AutomationStore(root);
      const tInit = new Date('2026-11-01T05:00:00.000Z');
      store.create(
        {
          id: 'dst-fallback-job',
          name: 'DST Fall-Back Job',
          schedule: '30 1 * * *',
          timezone: 'America/New_York',
          command: 'echo dst',
          enabled: true,
        },
        tInit,
      );

      let clock = new Date(tInit.getTime());
      const firedSlots: string[] = [];
      const sched = new AutomationScheduler({
        store,
        disableSpawnGate: true,
        persistState: true,
        now: () => new Date(clock.getTime()),
        initialLastTickAt: tInit,
        runner: async (s, id, opts) => {
          firedSlots.push(opts?.scheduledFor ?? 'missing');
          const rec = makeFakeRun(id, 'ok', clock, { scheduledFor: opts?.scheduledFor });
          s.appendRun(rec);
          return rec;
        },
      });
      try {
        for (const iso of [
          '2026-11-01T05:30:05.000Z', // 01:30:05 EDT -> fires once
          '2026-11-01T05:59:30.000Z', // 01:59:30 EDT
          '2026-11-01T06:00:05.000Z', // 01:00:05 EST (clock fell back)
          '2026-11-01T06:30:05.000Z', // 01:30:05 EST (repeated hour -> must NOT fire again)
          '2026-11-01T07:00:05.000Z', // 02:00:05 EST
        ]) {
          clock = new Date(iso);
          sched.tick();
        }
      } finally {
        await sched.dispose();
      }
      assert.deepEqual(firedSlots, ['2026-11-01T05:30:00.000Z']);

      // Restart with stale cursor before 05:30Z -> duplicate prevention blocks re-firing
      const sched2 = new AutomationScheduler({
        store,
        disableSpawnGate: true,
        persistState: true,
        now: () => new Date('2026-11-01T05:30:20.000Z'),
        initialLastTickAt: new Date('2026-11-01T05:29:00.000Z'),
        runner: async (s, id, opts) => {
          firedSlots.push(opts?.scheduledFor ?? 'missing');
          const rec = makeFakeRun(id, 'ok', new Date('2026-11-01T05:30:20.000Z'), { scheduledFor: opts?.scheduledFor });
          s.appendRun(rec);
          return rec;
        },
      });
      try {
        sched2.tick();
      } finally {
        await sched2.dispose();
      }
      assert.deepEqual(firedSlots, ['2026-11-01T05:30:00.000Z']);

      // 4. Queued ticket with impossible window (notAfter < fireAt) records impossible-window reason and does not run
      const defs = JSON.parse(fs.readFileSync(store.getDefinitionsPath(), 'utf8'));
      defs.automations.push({
        id: 'queued-impossible',
        name: 'Queued Impossible',
        schedule: 'once@2026-12-20T09:00:00+07:00',
        notAfter: '2026-12-20T01:00:00.000Z',
        command: 'echo never',
        timeout: 60,
        enabled: true,
        createdAt: '2026-12-11T00:00:00.000Z',
        updatedAt: '2026-12-11T00:00:00.000Z',
      });
      fs.writeFileSync(store.getDefinitionsPath(), JSON.stringify(defs, null, 2));
      store.invalidateCache();

      const queue = new SpawnQueue({ queueDir: path.join(root, 'sq-dst') });
      let impossibleRuns = 0;
      const sched3 = new AutomationScheduler({
        store,
        spawnQueue: queue,
        persistState: false,
        now: () => new Date('2026-12-19T00:00:00.000Z'),
        runner: async (s, id) => {
          impossibleRuns += 1;
          return makeFakeRun(id, 'ok', new Date('2026-12-19T00:00:00.000Z'));
        },
      });
      queue.enqueue({
        source: 'automation',
        kind: 'automation',
        dedupeKey: 'automation:queued-impossible',
        label: 'Queued Impossible',
        reasons: ['RAM low'],
        payload: { automationId: 'queued-impossible', trigger: 'scheduled' },
      });
      await queue.drainOnce();
      await sched3.dispose();
      queue.stop();

      assert.equal(impossibleRuns, 0);
      assert.equal(store.get('queued-impossible')?.enabled, false);
      const impHistory = store.listRuns({ automationId: 'queued-impossible' });
      assert.equal(impHistory.length, 1);
      assert.equal(impHistory[0]?.outcomeCode, 'expired');
      assert.match(impHistory[0]?.error ?? '', /precedes fire time/i);
    } finally {
      cleanupDir(root);
    }
  });
});

describe('AGY model selection (exact gemini-4-neon-high contract)', () => {
  it('enforces exact gemini-4-neon-high for EVERY AGY execution, strips extraArgs overrides, preserves non-AGY, and supports editing non-model fields on legacy AGY records', async () => {
    assert.equal(DEFAULT_AGY_AUTOMATION_MODEL, 'gemini-4-neon-high');
    assert.equal(hasAgyModelOverrideArg(['--fast']), false);
    assert.equal(hasAgyModelOverrideArg(['--model', 'gemini-4-neon-low']), true);
    assert.equal(hasAgyModelOverrideArg(['--model=gemini-4-neon-low']), true);
    assert.equal(hasAgyModelOverrideArg(['-m', 'gemini-4-neon-low']), true);
    assert.equal(hasAgyModelOverrideArg(['-m=gemini-4-neon-low']), true);
    assert.deepEqual(
      stripAgyModelOverrideArgs(['--fast', '--model', 'bad', '--model=worse', '-m', 'nope', '-m=bad2', '--verbose']),
      ['--fast', '--verbose'],
    );

    // Every AGY model variant/preset/shorthand/blank resolves to exact gemini-4-neon-high at runtime
    for (const model of [
      undefined,
      '',
      'gemini-4-neon',
      'gemini-4-hydrogen',
      'gemini-4-carbon',
      'gemini-4-carbon:xhigh',
      'gemini-4-neon-low',
      'gemini-4-neon-xhigh',
      'gemini-pro-orchestrator-neon',
      'gemini-4-neon-high',
    ]) {
      const res = resolveEffectiveAgentTurnModel({ cli: 'agy', model });
      assert.equal(res.model, 'gemini-4-neon-high', `Expected gemini-4-neon-high for model=${String(model)}`);
    }

    // buildAgentTurnInvocation strips --model/-m overrides from extraArgs and emits single --model gemini-4-neon-high
    assert.deepEqual(
      buildAgentTurnInvocation(
        {
          cli: 'agy',
          model: 'gemini-pro-orchestrator-neon',
          extraArgs: ['--fast', '--model', 'gemini-4-neon-low', '--model=gemini-4-hydrogen-low', '-m', 'x', '-m=y'],
        },
        'audit',
      ),
      {
        command: 'agy',
        args: ['--model', 'gemini-4-neon-high', '--fast', '-p', 'audit'],
      },
    );

    // Non-AGY CLIs keep their custom model and extraArgs intact
    assert.deepEqual(
      buildAgentTurnInvocation(
        { cli: 'omp', model: 'anthropic/claude-opus-5-5', extraArgs: ['--thinking', 'high'] },
        'check',
      ),
      {
        command: 'omp',
        args: ['--model', 'anthropic/claude-opus-5-5', '--thinking', 'high', '-p', 'check'],
      },
    );
    assert.deepEqual(
      buildAgentTurnInvocation({ cli: 'codex', model: 'o4-mini', extraArgs: ['--full-auto'] }, 'fix'),
      {
        command: 'codex',
        args: ['exec', '--model', 'o4-mini', '--full-auto', 'fix'],
      },
    );

    const root = makeTempRoot();
    try {
      const store = new AutomationStore(root);

      // Creating AGY agent-turn without model defaults to exact gemini-4-neon-high
      const autoDefault = store.create({
        id: 'agy-default',
        name: 'AGY Default',
        schedule: 'hourly',
        actionKind: 'agent-turn',
        prompt: 'Check status',
        agentTurn: { cli: 'agy' },
        enabled: false,
      });
      assert.equal(autoDefault.agentTurn?.model, 'gemini-4-neon-high');

      // Creating AGY with ANY non-gemini-4-neon-high model OR --model/-m in extraArgs is rejected
      for (const badTurn of [
        { cli: 'agy' as const, model: 'gemini-4-neon' },
        { cli: 'agy' as const, model: 'gemini-4-neon-xhigh' },
        { cli: 'agy' as const, model: 'gemini-4-carbon:xhigh' },
        { cli: 'agy' as const, model: 'gemini-pro-orchestrator-neon' },
        { cli: 'agy' as const, model: 'gemini-4-neon-high', extraArgs: ['--model', 'gemini-4-neon-low'] },
        { cli: 'agy' as const, model: 'gemini-4-neon-high', extraArgs: ['--model=gemini-4-neon-low'] },
        { cli: 'agy' as const, extraArgs: ['-m', 'gemini-4-neon-low'] },
        { cli: 'agy' as const, extraArgs: ['-m=gemini-4-neon-low'] },
      ]) {
        assert.throws(
          () =>
            store.create({
              name: 'AGY Disallowed',
              schedule: 'hourly',
              actionKind: 'agent-turn',
              prompt: 'Check',
              agentTurn: badTurn,
              enabled: false,
            }),
          /gemini-4-neon-high/i,
          `Expected rejection for ${JSON.stringify(badTurn)}`,
        );
      }

      // CLI edit supports --agent-model and --timezone
      let stdout = '';
      let stderr = '';
      const code = await runCli(
        [
          'edit',
          'agy-default',
          '--agent-model',
          'gemini-4-neon-high',
          '--timezone',
          'Asia/Ho_Chi_Minh',
          '--data-root',
          root,
          '--json',
        ],
        {
          stdout: (s) => {
            stdout += s;
          },
          stderr: (s) => {
            stderr += s;
          },
        },
      );
      assert.equal(code, 0, stderr);
      const edited = JSON.parse(stdout);
      assert.equal(edited.agentTurn.model, 'gemini-4-neon-high');
      assert.equal(edited.timezone, 'Asia/Ho_Chi_Minh');

      // Legacy persisted AGY records (bare family, stale preset, blank + extraArgs override)
      const defs = JSON.parse(fs.readFileSync(store.getDefinitionsPath(), 'utf8'));
      defs.automations.push(
        {
          id: 'legacy-agy-bare',
          name: 'Legacy AGY Bare',
          schedule: 'hourly',
          actionKind: 'agent-turn',
          command: '',
          prompt: 'Check',
          agentTurn: { cli: 'agy', model: 'gemini-4-neon', extraArgs: ['--model', 'gemini-4-neon-low', '--fast'] },
          timeout: 60,
          enabled: false,
          createdAt: '2026-12-11T10:00:00.000Z',
          updatedAt: '2026-12-11T10:00:00.000Z',
        },
        {
          id: 'legacy-agy-orchestrator',
          name: 'Legacy AGY Orchestrator',
          schedule: 'hourly',
          actionKind: 'agent-turn',
          command: '',
          prompt: 'Check',
          agentTurn: { cli: 'agy', model: 'gemini-pro-orchestrator-neon' },
          timeout: 60,
          enabled: false,
          createdAt: '2026-12-11T10:00:00.000Z',
          updatedAt: '2026-12-11T10:00:00.000Z',
        },
      );
      fs.writeFileSync(store.getDefinitionsPath(), JSON.stringify(defs, null, 2));
      store.invalidateCache();

      // Execution normalizes legacy AGY model to gemini-4-neon-high and strips --model from extraArgs
      let seenModel: string | undefined;
      let seenExtra: string[] | undefined;
      const runRec = await runAutomation(store, 'legacy-agy-bare', {
        trigger: 'manual',
        skipSpawnGate: true,
        agentTurnExecutor: async (req) => {
          seenModel = req.config.model;
          seenExtra = req.config.extraArgs;
          return {
            exitCode: 0,
            signal: null,
            timedOut: false,
            stdoutTail: 'ok',
            stderrTail: '',
            stdoutTruncated: false,
            stderrTruncated: false,
          };
        },
      });
      assert.equal(runRec.status, 'ok');
      assert.equal(seenModel, 'gemini-4-neon-high');
      assert.deepEqual(seenExtra, ['--fast']);

      // Editing non-model fields on legacy AGY record via IPC succeeds even when UI echoes unchanged stale model
      const scheduler = new AutomationScheduler({ store, disableSpawnGate: true, persistState: false });
      const ipc = createAutomationIpcHandlers({ getStore: () => store, getScheduler: () => scheduler });
      const nonModelEdit = ipc.update({
        id: 'legacy-agy-orchestrator',
        patch: {
          name: 'Legacy AGY Orchestrator Renamed',
          agentTurn: { cli: 'agy', model: 'gemini-pro-orchestrator-neon' },
        },
      });
      assert.equal(nonModelEdit.ok, true, nonModelEdit.ok ? '' : nonModelEdit.error);
      if (nonModelEdit.ok) {
        assert.equal(nonModelEdit.automation.name, 'Legacy AGY Orchestrator Renamed');
        assert.equal(nonModelEdit.automation.agentTurn?.model, 'gemini-4-neon-high');
        assert.equal(nonModelEdit.automation.effectiveAgentModel, 'gemini-4-neon-high');
      }

      // Explicitly changing model to a DIFFERENT disallowed model is still rejected via IPC
      const disallowedChange = ipc.update({
        id: 'legacy-agy-bare',
        patch: {
          agentTurn: { cli: 'agy', model: 'gemini-4-neon-low' },
        },
      });
      assert.equal(disallowedChange.ok, false);
      if (!disallowedChange.ok) {
        assert.equal(disallowedChange.code, 'INVALID_PAYLOAD');
      }

      // IPC list exposes effectiveAgentModel = gemini-4-neon-high for legacy unedited AGY records too
      const listed = ipc.list();
      assert.equal(listed.ok, true);
      if (listed.ok) {
        const legacyItem = listed.automations.find((a) => a.id === 'legacy-agy-bare');
        assert.equal(legacyItem?.effectiveAgentModel, 'gemini-4-neon-high');
      }
    } finally {
      cleanupDir(root);
    }
  });
});
