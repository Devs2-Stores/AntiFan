import { after, describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  DesktopNotifier,
  DEFAULT_DESKTOP_NOTIFICATION_CONFIG,
  type DesktopNotificationTarget,
  type NativeNotificationLike,
  type NativeNotificationOptions,
} from '../../src/main/notifications/desktop-notifier';
import { createNotificationIpcHandlers } from '../../src/main/notifications/ipc';

interface FakeNotificationRecord {
  opts: NativeNotificationOptions;
  shown: boolean;
  closed: boolean;
  listeners: Map<string, Array<() => void>>;
  trigger(event: 'click' | 'close'): void;
}

function createFakeNotificationFactory() {
  const created: FakeNotificationRecord[] = [];
  const factory = (opts: NativeNotificationOptions): NativeNotificationLike => {
    const rec: FakeNotificationRecord = {
      opts,
      shown: false,
      closed: false,
      listeners: new Map(),
      trigger(event) {
        for (const fn of [...(rec.listeners.get(event) ?? [])]) fn();
      },
    };
    created.push(rec);
    return {
      on(event, cb) {
        const list = rec.listeners.get(event) ?? [];
        list.push(cb);
        rec.listeners.set(event, list);
      },
      show() {
        rec.shown = true;
      },
      close() {
        rec.closed = true;
      },
    };
  };
  return { created, factory };
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-desktop-notifier-'));
after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

describe('DesktopNotifier (#5)', () => {
  it('suppresses notifications when app is focused on the target tab/terminal and allows when focused elsewhere', () => {
    let now = 1_000_000;
    let focusedTerminalId: string | null = 'term-1';
    let appFocused = true;
    const { created, factory } = createFakeNotificationFactory();
    const focusedTargets: Array<DesktopNotificationTarget | undefined> = [];

    const notifier = new DesktopNotifier({
      configPath: path.join(tmpDir, 'suppress.json'),
      now: () => now,
      isSupported: () => true,
      createNotification: factory,
      isTargetFocused: (target) => {
        if (!appFocused) return false;
        if (target?.kind === 'terminal') return target.terminalSessionId === focusedTerminalId;
        return false;
      },
      onNotificationClick: (target) => {
        focusedTargets.push(target);
      },
    });

    // Focused on term-1 -> suppressed.
    const suppressed = notifier.notifyNeedsInput({
      sourceId: 'run:term-1',
      label: 'Worker 1',
      target: { kind: 'terminal', terminalSessionId: 'term-1', projectId: 'proj-a' },
    });
    assert.deepEqual(suppressed, { sent: false, reason: 'focused' });
    assert.equal(created.length, 0);

    // Focused on term-1, event is for term-2 -> NOT suppressed!
    const sentOtherTab = notifier.notifyNeedsInput({
      sourceId: 'run:term-2',
      label: 'Worker 2',
      target: { kind: 'terminal', terminalSessionId: 'term-2', projectId: 'proj-b' },
    });
    assert.equal(sentOtherTab.sent, true);
    assert.equal(created.length, 1);
    assert.equal(created[0]!.shown, true);
    assert.equal(focusedTargets.length, 0, 'showing a notification must never call focus before user clicks');

    // App loses focus -> term-1 now notifies.
    appFocused = false;
    now += 1000;
    const sentBg = notifier.notifyNeedsInput({
      sourceId: 'run:term-1',
      label: 'Worker 1',
      target: { kind: 'terminal', terminalSessionId: 'term-1', projectId: 'proj-a' },
    });
    assert.equal(sentBg.sent, true);
    assert.equal(created.length, 2);
    assert.equal(focusedTargets.length, 0, 'background notification must not call focus before click');

    // Clicking the notification routes focus to the exact target.
    created[1]!.trigger('click');
    assert.equal(focusedTargets.length, 1);
    assert.deepEqual(focusedTargets[0], {
      kind: 'terminal',
      terminalSessionId: 'term-1',
      projectId: 'proj-a',
    });
  });

  it('enforces cooldown/coalescing per sourceId and kind, then reports coalesced count after window expires', () => {
    let now = 2_000_000;
    const { created, factory } = createFakeNotificationFactory();
    const notifier = new DesktopNotifier({
      configPath: path.join(tmpDir, 'cooldown.json'),
      now: () => now,
      isSupported: () => true,
      createNotification: factory,
      isTargetFocused: () => false,
    });
    notifier.updateConfig({ cooldownMs: 15_000 });

    const first = notifier.notifyNeedsInput({ sourceId: 'job:alpha', label: 'alpha' });
    assert.equal(first.sent, true);
    assert.equal(created.length, 1);

    now += 5_000;
    const second = notifier.notifyNeedsInput({ sourceId: 'job:alpha', label: 'alpha' });
    assert.deepEqual(second, { sent: false, reason: 'cooldown', coalescedCount: 1 });

    now += 5_000;
    const third = notifier.notifyNeedsInput({ sourceId: 'job:alpha', label: 'alpha' });
    assert.deepEqual(third, { sent: false, reason: 'cooldown', coalescedCount: 2 });
    assert.equal(created.length, 1, 'cooldown window suppresses duplicate OS toasts');

    // Different sourceId is independent.
    const other = notifier.notifyNeedsInput({ sourceId: 'job:beta', label: 'beta' });
    assert.equal(other.sent, true);
    assert.equal(created.length, 2);

    // After cooldown expires, next event sends and notes prior coalesced events.
    now += 6_000;
    const afterWindow = notifier.notifyNeedsInput({ sourceId: 'job:alpha', label: 'alpha' });
    assert.equal(afterWindow.sent, true);
    assert.equal(afterWindow.coalescedCount, 2);
    assert.equal(created.length, 3);
    assert.match(created[2]!.opts.body, /\+2 sự kiện trước đã gộp/);
  });

  it('persists config changes via IPC handlers and respects master enabled & sound toggles', () => {
    const configPath = path.join(tmpDir, 'persisted.json');
    const { created, factory } = createFakeNotificationFactory();
    const notifier = new DesktopNotifier({
      configPath,
      isSupported: () => true,
      createNotification: factory,
      isTargetFocused: () => false,
    });
    const ipc = createNotificationIpcHandlers({ getNotifier: () => notifier });

    const initial = ipc.getConfig();
    assert.equal(initial.ok, true);
    if (initial.ok) {
      assert.deepEqual(initial.config, DEFAULT_DESKTOP_NOTIFICATION_CONFIG);
    }

    const disabled = ipc.setConfig({ enabled: false, sound: false, cooldownMs: 5000 });
    assert.equal(disabled.ok, true);
    assert.deepEqual(notifier.notifyWorkerDone({ sourceId: 'run:t1', label: 't1' }), {
      sent: false,
      reason: 'disabled',
    });
    assert.equal(created.length, 0);

    // Fresh instance reloads persisted JSON.
    const reloaded = new DesktopNotifier({
      configPath,
      isSupported: () => true,
      createNotification: factory,
      isTargetFocused: () => false,
    });
    assert.equal(reloaded.getConfig().enabled, false);
    assert.equal(reloaded.getConfig().sound, false);
    assert.equal(reloaded.getConfig().cooldownMs, 5000);

    reloaded.updateConfig({ enabled: true });
    const res = reloaded.notifyRamGateQueued({
      sourceId: 'spawn-1',
      label: 'worker-qa',
      availableMb: 900,
      queuedCount: 2,
    });
    assert.equal(res.sent, true);
    assert.equal(created.length, 1);
    assert.equal(created[0]!.opts.silent, true, 'sound:false maps to silent:true');
    assert.match(created[0]!.opts.title, /thiếu RAM/i);
    assert.match(created[0]!.opts.body, /900 MB/);
  });
});
