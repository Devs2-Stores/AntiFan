import { after, describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { RunCardState } from '../../src/shared/contracts';
import type { AutomationRunRecord } from '../../src/main/automation/types';
import type { LeaderJobsBoard } from '../../src/main/leader/leader-jobs-board';
import {
  DesktopNotifier,
  type DesktopNotificationTarget,
  type NativeNotificationLike,
  type NativeNotificationOptions,
} from '../../src/main/notifications/desktop-notifier';
import { NotificationEventBridge } from '../../src/main/notifications/wiring';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-notif-wiring-'));
after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

function makeHarness() {
  let now = 5_000_000;
  const shown: Array<{ opts: NativeNotificationOptions; click: () => void }> = [];
  const clickedTargets: Array<DesktopNotificationTarget | undefined> = [];
  const notifier = new DesktopNotifier({
    configPath: path.join(tmpDir, `cfg-${Math.random().toString(36).slice(2)}.json`),
    now: () => now,
    isSupported: () => true,
    isTargetFocused: () => false,
    createNotification: (opts): NativeNotificationLike => {
      let clickCb = () => {};
      const entry = { opts, click: () => clickCb() };
      return {
        on(event, cb) {
          if (event === 'click') clickCb = cb;
        },
        show() {
          shown.push(entry);
        },
      };
    },
    onNotificationClick: (target) => {
      clickedTargets.push(target);
    },
  });
  const bridge = new NotificationEventBridge({
    notifier,
    resolveSessionMeta: (id) => ({ name: `Pane ${id}`, projectId: `proj-${id}` }),
    resolveAutomationName: (id) => (id === 'auto-1' ? 'Backup Theme Hàng Ngày' : id),
  });
  return { notifier, bridge, shown, clickedTargets, advance: (ms: number) => { now += ms; } };
}

function makeCard(partial: Partial<RunCardState> & { terminalSessionId: string }): RunCardState {
  return {
    state: 'idle',
    stale: false,
    mode: 'unset',
    runSeq: 1,
    viewOnly: false,
    ...partial,
  };
}

describe('NotificationEventBridge wiring (#5B)', () => {
  it('seeds initial run cards without boot spam, then fires once on waiting_user and worker_done transitions', () => {
    const { bridge, shown, clickedTargets, advance } = makeHarness();

    // Initial seed: already waiting_user before boot -> should NOT notify.
    bridge.handleRunCards([makeCard({ terminalSessionId: 't-boot', state: 'waiting_user', runSeq: 1 })]);
    assert.equal(shown.length, 0);

    // Worker starts running -> no notification yet.
    bridge.handleRunCards([
      makeCard({ terminalSessionId: 't-boot', state: 'waiting_user', runSeq: 1 }),
      makeCard({ terminalSessionId: 't-1', state: 'running', runSeq: 2, promptHead: 'Fix header CSS' }),
    ]);
    assert.equal(shown.length, 0);

    // Worker enters waiting_user -> 1 Vietnamese notification, click routes to terminal t-1.
    bridge.handleRunCards([
      makeCard({ terminalSessionId: 't-boot', state: 'waiting_user', runSeq: 1 }),
      makeCard({ terminalSessionId: 't-1', state: 'waiting_user', runSeq: 2, promptHead: 'Fix header CSS' }),
    ]);
    assert.equal(shown.length, 1);
    assert.match(shown[0]!.opts.title, /Cần bạn: Pane t-1/);
    assert.equal(clickedTargets.length, 0);
    shown[0]!.click();
    assert.deepEqual(clickedTargets[0], { kind: 'terminal', terminalSessionId: 't-1', projectId: 'proj-t-1' });

    // Repeating same waiting_user snapshot -> no duplicate notification.
    advance(20_000);
    bridge.handleRunCards([
      makeCard({ terminalSessionId: 't-boot', state: 'waiting_user', runSeq: 1 }),
      makeCard({ terminalSessionId: 't-1', state: 'waiting_user', runSeq: 2, promptHead: 'Fix header CSS' }),
    ]);
    assert.equal(shown.length, 1);

    // Worker resumes running, then finishes (idle) -> 1 worker_done notification.
    bridge.handleRunCards([makeCard({ terminalSessionId: 't-1', state: 'running', runSeq: 3 })]);
    bridge.handleRunCards([makeCard({ terminalSessionId: 't-1', state: 'idle', runSeq: 3, promptHead: 'Fix header CSS' })]);
    assert.equal(shown.length, 2);
    assert.match(shown[1]!.opts.title, /Worker xong việc: Pane t-1/);

    // Repeating idle snapshot -> no duplicate.
    advance(20_000);
    bridge.handleRunCards([makeCard({ terminalSessionId: 't-1', state: 'idle', runSeq: 3, promptHead: 'Fix header CSS' })]);
    assert.equal(shown.length, 2);
  });

  it('notifies once when a Leader job transitions to needsMe/NEEDS_INPUT or DONE', () => {
    const { bridge, shown, clickedTargets, advance } = makeHarness();

    const seedBoard: LeaderJobsBoard = {
      'leader-1': [{ job: '261202-job-a', state: 'running', needsMe: false, round: 1, worker: 'w-1' }],
    };
    bridge.handleLeaderJobsBoard(seedBoard);
    assert.equal(shown.length, 0);

    // Transitions to needsMe: true -> fires once.
    const needsBoard: LeaderJobsBoard = {
      'leader-1': [
        {
          job: '261202-job-a',
          state: 'needs_input',
          needsMe: true,
          reportStatus: 'NEEDS_INPUT',
          blocking: 'Cần xác nhận đổi giá',
          round: 1,
          worker: 'w-1',
        },
      ],
    };
    bridge.handleLeaderJobsBoard(needsBoard);
    assert.equal(shown.length, 1);
    assert.match(shown[0]!.opts.title, /Cần bạn: 261202-job-a/);
    assert.match(shown[0]!.opts.body, /Cần xác nhận đổi giá/);

    shown[0]!.click();
    assert.equal(clickedTargets[0]?.terminalSessionId, 'w-1');
    assert.equal(clickedTargets[0]?.jobName, '261202-job-a');

    // Same board on next poll -> no duplicate!
    advance(20_000);
    bridge.handleLeaderJobsBoard(needsBoard);
    assert.equal(shown.length, 1);

    // Next round finishes DONE -> fires worker_done once.
    const doneBoard: LeaderJobsBoard = {
      'leader-1': [
        {
          job: '261202-job-a',
          state: 'done',
          needsMe: false,
          reportStatus: 'DONE',
          round: 2,
          worker: 'w-1',
        },
      ],
    };
    bridge.handleLeaderJobsBoard(doneBoard);
    assert.equal(shown.length, 2);
    assert.match(shown[1]!.opts.title, /Worker xong việc: 261202-job-a/);
  });

  it('notifies on automation failed and timeout runs, ignoring ok/skipped runs, and exposes RAM-gate hook', () => {
    const { bridge, shown, clickedTargets, advance } = makeHarness();
    const baseRecord: Omit<AutomationRunRecord, 'status'> = {
      runId: 'r-1',
      automationId: 'auto-1',
      automationName: 'Backup Theme Hàng Ngày',
      trigger: 'scheduled',
      startedAt: new Date().toISOString(),
      endedAt: new Date().toISOString(),
      durationMs: 1200,
      exitCode: 1,
      signal: null,
      stdoutTail: '',
      stderrTail: '',
      stdoutTruncated: false,
      stderrTruncated: false,
      precheckRan: false,
    };

    assert.equal(bridge.handleAutomationRun({ ...baseRecord, status: 'ok' }), null);
    assert.equal(bridge.handleAutomationRun({ ...baseRecord, status: 'skipped_precheck' }), null);
    assert.equal(shown.length, 0);

    const failedRes = bridge.handleAutomationRun({ ...baseRecord, status: 'failed', error: 'exit code 1' });
    assert.equal(failedRes?.sent, true);
    assert.equal(shown.length, 1);
    assert.match(shown[0]!.opts.title, /Automation lỗi: Backup Theme Hàng Ngày/);
    assert.match(shown[0]!.opts.body, /thất bại.*exit code 1/);
    shown[0]!.click();
    assert.deepEqual(clickedTargets[0], { kind: 'automations', automationId: 'auto-1' });

    advance(20_000);
    const timeoutRes = bridge.handleAutomationRun({ ...baseRecord, status: 'timeout' });
    assert.equal(timeoutRes?.sent, true);
    assert.equal(shown.length, 2);
    assert.match(shown[1]!.opts.body, /timeout/i);

    const ramRes = bridge.handleRamGateQueued({
      sourceId: 'term-spawn-9',
      label: 'worker-qa',
      availableMb: 640,
      queuedCount: 1,
    });
    assert.equal(ramRes.sent, true);
    assert.equal(shown.length, 3);
    assert.match(shown[2]!.opts.title, /thiếu RAM/i);
  });
});
