import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import type { RunCardState } from '../../src/shared/contracts';
import {
  DesktopNotifier,
  type NativeNotificationOptions,
} from '../../src/main/notifications/desktop-notifier';
import {
  resolveNotificationSessionMeta,
  routeTerminalNotificationClick,
  type SessionProjectDeps,
} from '../../src/main/notifications/session-project';
import { NotificationEventBridge } from '../../src/main/notifications/wiring';

const names: Record<string, string> = { p1: 'Cửa hàng Hải sản', p2: '  ' };

function deps(map: Record<string, string | undefined>): SessionProjectDeps {
  return {
    sessionName: (id) => (id === 'nameless' ? undefined : `Term ${id}`),
    projectIdForSession: (id) => map[id],
    projectName: (id) => names[id],
  };
}

describe('resolveNotificationSessionMeta', () => {
  it('returns project id and human name, not the id', () => {
    const meta = resolveNotificationSessionMeta(deps({ a: 'p1' }), 'a');
    assert.deepEqual(meta, { name: 'Term a', projectId: 'p1', projectName: 'Cửa hàng Hải sản' });
  });
  it('capsule-resolved project (unassigned owner) still yields a name', () => {
    // projectIdForSession already folds ownerKey "unassigned" -> capsule projectId
    const meta = resolveNotificationSessionMeta(deps({ mgr: 'p1' }), 'mgr');
    assert.equal(meta.projectName, 'Cửa hàng Hải sản');
  });
  it('no project / blank name: no fake label, terminal name kept', () => {
    assert.deepEqual(resolveNotificationSessionMeta(deps({}), 'x'), { name: 'Term x' });
    const blank = resolveNotificationSessionMeta(deps({ y: 'p2' }), 'y');
    assert.equal(blank.projectName, undefined);
    assert.equal(blank.projectId, 'p2');
    assert.equal(resolveNotificationSessionMeta(deps({}), 'nameless').name, 'nameless');
  });
});

describe('notification title shows project name', () => {
  it('prefixes project name, omits it when unresolved', () => {
    const shown: NativeNotificationOptions[] = [];
    const notifier = new DesktopNotifier({
      configPath: `${process.env.TEMP ?? '.'}/notif-sp-${Math.random().toString(36).slice(2)}.json`,
      isSupported: () => true,
      isTargetFocused: () => false,
      createNotification: (opts) => ({ on() {}, show() { shown.push(opts); } }),
    });
    const bridge = new NotificationEventBridge({
      notifier,
      resolveSessionMeta: (id) => resolveNotificationSessionMeta(deps({ a: 'p1' }), id),
    });
    const card = (id: string, state: RunCardState['state']): RunCardState => ({
      terminalSessionId: id, state, stale: false, mode: 'unset', runSeq: 1, viewOnly: false,
    } as RunCardState);
    bridge.handleRunCards([card('a', 'running'), card('b', 'running')]);
    bridge.handleRunCards([card('a', 'waiting_user'), card('b', 'waiting_user')]);
    assert.match(shown[0]?.title ?? '', /Cửa hàng Hải sản · Term a/);
    assert.doesNotMatch(shown[1]?.title ?? '·', /·/);
  });
});

describe('routeTerminalNotificationClick', () => {
  function harness(opts: { project?: boolean; manager?: boolean }) {
    const calls: string[] = [];
    const d = {
      focusProject: (id: string) => { calls.push(`project:${id}`); return opts.project ?? false; },
      focusManager: () => { calls.push('manager'); return opts.manager ?? false; },
      activateTerminal: (id: string) => { calls.push(`activate:${id}`); },
      notifyRenderer: (t: { terminalSessionId?: string }) => { calls.push(`renderer:${t.terminalSessionId}`); },
    };
    return { calls, d };
  }
  const target = { kind: 'terminal' as const, terminalSessionId: 't1', projectId: 'p1' };

  it('focuses the known project then activates the terminal, never the manager', () => {
    const { calls, d } = harness({ project: true, manager: true });
    assert.equal(routeTerminalNotificationClick(d, target), true);
    assert.deepEqual(calls, ['project:p1', 'activate:t1', 'renderer:t1']);
  });
  it('falls back to the manager only when the project has no live window', () => {
    const { calls, d } = harness({ project: false, manager: true });
    assert.equal(routeTerminalNotificationClick(d, target), true);
    assert.deepEqual(calls, ['project:p1', 'manager', 'activate:t1', 'renderer:t1']);
  });
  it('unknown project goes straight to the manager; nothing live reports false', () => {
    const a = harness({ manager: true });
    routeTerminalNotificationClick(a.d, { kind: 'terminal', terminalSessionId: 't2' });
    assert.deepEqual(a.calls, ['manager', 'activate:t2', 'renderer:t2']);
    const b = harness({});
    assert.equal(routeTerminalNotificationClick(b.d, target), false);
    assert.ok(!b.calls.some((c) => c.startsWith('activate')));
  });
});
