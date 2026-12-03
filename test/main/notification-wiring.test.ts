import { after, describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { RunCardState } from '../../src/shared/contracts';
import type { AutomationRunRecord } from '../../src/main/automation/types';
import type { LeaderJobRow, LeaderJobsBoard } from '../../src/main/leader/leader-jobs-board';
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
    now: () => now,
    resolveSessionMeta: (id) => ({ name: `Pane ${id}`, projectId: `proj-${id}` }),
    resolveAutomationName: (id) => (id === 'auto-1' ? 'Backup Theme Hàng Ngày' : id),
  });
  return { notifier, bridge, shown, clickedTargets, advance: (ms: number) => { now += ms; }, now: () => now };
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
  it('toasts once per new ask; never a finished turn, a killed run, a restored ask or a card that blinks out', () => {
    const { bridge, shown, clickedTargets, advance, now } = makeHarness();
    const t1 = (state: RunCardState['state'], runSeq: number) =>
      makeCard({ terminalSessionId: 't-1', state, runSeq, promptHead: 'Fix header CSS' });

    // Launch: an ask already waiting is the baseline, not news.
    bridge.handleRunCards([makeCard({ terminalSessionId: 't-boot', state: 'waiting_user', lastEventAt: now() - 60_000 })]);
    bridge.handleRunCards([t1('running', 2)]);
    assert.equal(shown.length, 0);

    // The agent asks: one toast, which does not pass the owner's own prompt off as the question.
    bridge.handleRunCards([t1('waiting_user', 2)]);
    assert.equal(shown.length, 1);
    assert.match(shown[0]!.opts.title, /Cần bạn: Pane t-1/);
    assert.equal(shown[0]!.opts.body, 'Agent đang hỏi, chờ bạn trả lời · việc: Fix header CSS');
    shown[0]!.click();
    assert.deepEqual(clickedTargets[0], { kind: 'terminal', terminalSessionId: 't-1', projectId: 'proj-t-1' });

    // The same ask on later polls, also after its card blinked out of one projection (run file locked mid-rename).
    advance(20_000);
    bridge.handleRunCards([t1('waiting_user', 2)]);
    bridge.handleRunCards([]);
    bridge.handleRunCards([t1('waiting_user', 2)]);
    assert.equal(shown.length, 1);

    // A turn that ends, a killed session and a stale ask are not the owner's to answer.
    bridge.handleRunCards([t1('running', 3)]);
    bridge.handleRunCards([t1('idle', 3)]);
    bridge.handleRunCards([t1('running', 4)]);
    bridge.handleRunCards([t1('ended', 4)]);
    bridge.handleRunCards([t1('running', 5)]);
    bridge.handleRunCards([{ ...t1('waiting_user', 5), stale: true }]);
    assert.equal(shown.length, 1);

    // First seen after launch: an ask older than the app is a restored session, a newer one is news.
    bridge.handleRunCards([makeCard({ terminalSessionId: 't-restored', state: 'waiting_user', lastEventAt: now() - 60_000 })]);
    assert.equal(shown.length, 1);
    bridge.handleRunCards([makeCard({ terminalSessionId: 't-new', state: 'waiting_user', lastEventAt: now() })]);
    assert.equal(shown.length, 2);
    assert.match(shown[1]!.opts.title, /Cần bạn: Pane t-new/);
  });

  it('never toasts Leader jobs board ledger states (verified, needsMe, worker_dead, DONE, NEEDS_INPUT); only an actual waiting_user prompt in the terminal toasts', () => {
    const { bridge, shown, clickedTargets, advance } = makeHarness();
    const leader = (state: RunCardState['state'], runSeq: number, lastTool?: string) => [
      makeCard({ terminalSessionId: 'leader-1', state, runSeq, ...(lastTool ? { lastTool } : {}) }),
    ];
    const board = (...rows: Array<Partial<LeaderJobRow> & { job: string; state: string }>): LeaderJobsBoard => ({
      'leader-1': rows.map((row) => ({ worker: 'w-1', ...row })),
    });

    bridge.handleRunCards(leader('idle', 1));
    // Launch baseline + Leader to-do states: worker question, dead worker, DONE report, user-approved.
    bridge.handleLeaderJobsBoard(board({ job: 'job-a', state: 'dispatched' }, { job: 'job-old', state: 'verified' }));
    bridge.handleLeaderJobsBoard(board(
      { job: 'job-a', state: 'needs_input', needsMe: true, reportStatus: 'NEEDS_INPUT', blocking: 'a worker asks' },
      { job: 'job-old', state: 'verified', needsMe: true },
    ));
    bridge.handleLeaderJobsBoard(board({ job: 'job-a', state: 'worker_dead', needsMe: true }));
    bridge.handleLeaderJobsBoard(board({ job: 'job-a', state: 'dispatched', needsMe: true, reportStatus: 'DONE' }));
    bridge.handleLeaderJobsBoard(board({ job: 'job-a', state: 'user-approved', needsMe: true }));
    assert.equal(shown.length, 0);

    // Verified while Leader is running, then Leader finishes turn to idle without asking: NO toast.
    bridge.handleRunCards(leader('running', 2));
    bridge.handleLeaderJobsBoard(board({ job: 'job-a', state: 'verified', needsMe: true, blocking: "verified; waiting for the user's approval" }));
    bridge.handleRunCards(leader('idle', 2));
    assert.equal(shown.length, 0);

    // Verified while Leader is already idle (no approval prompt shown in terminal): NO toast.
    bridge.handleLeaderJobsBoard(board({ job: 'job-b', state: 'dispatched' }));
    bridge.handleLeaderJobsBoard(board({ job: 'job-b', state: 'verified', needsMe: true }));
    assert.equal(shown.length, 0);

    // Only when the Leader actually shows an approval/ask prompt in its terminal (`waiting_user`) does it toast.
    advance(20_000);
    bridge.handleRunCards(leader('running', 3));
    bridge.handleRunCards(leader('waiting_user', 3, 'ask'));
    assert.equal(shown.length, 1);
    assert.match(shown[0]!.opts.title, /Cần bạn: Pane leader-1/);
    assert.equal(shown[0]!.opts.body, 'Đang chờ xác nhận ở bước ask.');
    shown[0]!.click();
    assert.deepEqual(clickedTargets[0], {
      kind: 'terminal',
      terminalSessionId: 'leader-1',
      projectId: 'proj-leader-1',
    });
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
