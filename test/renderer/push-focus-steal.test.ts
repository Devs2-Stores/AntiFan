/**
 * Keyboard focus belongs to the user.
 *
 * Main pushes a new active session without any gesture (an agent's terminal.restart switches
 * to the owned terminal and back). The renderer used to answer every such flip with
 * `focusMainPane()`, which pulled keyboard focus out of the pane the user was typing in.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { loadStandalone } from './standalone-harness';

const flush = async (): Promise<void> => {
  const { promise, resolve } = Promise.withResolvers<void>();
  setImmediate(resolve);
  return promise;
};

const STATE = {
  projectWindow: { owner: { kind: 'unassigned' }, title: 'Unassigned' },
  terminalTabPrefs: { layout: 'sidebar', sidebarWidth: 240 },
};

function row(id: string): Record<string, unknown> {
  return { id, name: id, state: 'running', capsuleId: 'capsule-a', ownerKey: 'unassigned' };
}

const snapshot = (): Record<string, unknown> => ({});

describe('push-driven activation', () => {
  it('does not move keyboard focus when main flips the active session', async () => {
    const harness = loadStandalone({ initialState: STATE });
    await flush();
    harness.emitSession({ sessions: [row('A'), row('B')], activeSessionId: 'A', snapshot: snapshot(), snapshotThroughSeq: 0 });
    await flush();
    const before = harness.terminals.reduce((sum, t) => sum + t.focusCount, 0);

    harness.emitSession({ sessions: [row('A'), row('B')], activeSessionId: 'B', snapshot: snapshot(), snapshotThroughSeq: 0 });
    await flush();
    harness.emitSession({ sessions: [row('A'), row('B')], activeSessionId: 'A', snapshot: snapshot(), snapshotThroughSeq: 0 });
    await flush();

    const after = harness.terminals.reduce((sum, t) => sum + t.focusCount, 0);
    assert.equal(after, before, 'a push never claims keyboard focus');
  });

  it('still focuses the terminal when the user clicks its tab', async () => {
    const harness = loadStandalone({ popout: true });
    harness.emitSession({
      activeSessionId: 'A',
      sessions: [{ id: 'A', name: 'A', state: 'running' }, { id: 'B', name: 'B', state: 'running' }],
      snapshot: '',
      snapshotThroughSeq: 0,
    });
    harness.renderTabs();
    await flush();
    const before = harness.terminals.reduce((sum, t) => sum + t.focusCount, 0);

    const tab = harness.tabsRoot.querySelector('.terminal-tab-wrap[data-session-id="B"]')?.querySelector('.terminal-tab');
    assert.ok(tab, 'tab button for B exists');
    tab.click();
    await flush();
    const after = harness.terminals.reduce((sum, t) => sum + t.focusCount, 0);
    assert.ok(after > before, 'a user click moves focus to the terminal');
  });
});
