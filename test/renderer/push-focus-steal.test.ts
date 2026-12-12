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
  it('keeps the typing pane on an unsolicited activation but lets a deliberate selection win', async () => {
    const h = loadStandalone({ initialState: STATE });
    await flush();
    const sessions = ['A', 'B'].map(id => ({ ...row(id), ownerKey: 'project:pa', folderKey: 'e:\\work\\alpha', folderLabel: 'alpha' }));
    h.emitSession({ sessions, activeSessionId: 'A' });
    await flush();
    h.renderTabs();
    const input = h.read<typeof h.mainPane>("document.createElement('textarea')");
    input.className = 'xterm-helper-textarea';
    h.mainPane.querySelector('.terminal-session-pane.active')!.appendChild(input);
    input.focus();
    h.terminals[0]!.emitData('ế');
    assert.deepEqual(h.apiCallArgs.filter(c => c.name === 'sendTerminalInputTo').map(c => c.args), [['A', 'ế']]);
    h.emitSession({ sessions, activeSessionId: 'B' });
    assert.equal(h.getActiveId(), 'A');
    assert.equal(h.read('document.activeElement'), input);
    const tab = h.queryWrap('B')?.querySelector('.terminal-tab');
    assert.ok(tab, 'B is visible in the current project strip');
    tab.click();
    assert.equal(h.getActiveId(), 'B');
  });

  it('sends Vietnamese split-pane input in order without the background paint delay', async () => {
    const h = loadStandalone();
    const sessions = [row('A'), { ...row('S'), splitOf: 'A' }];
    h.emitSession({ sessions, activeSessionId: 'A' });
    await flush();
    const split = h.read<{ term: { emitData(data: string): void }; writeCoalesceMs: number }>("splitPanes.get('S')");
    h.dispatchWindowFocusBlur('blur');
    for (const text of ['đ', 'ư', 'ợ', 'c']) split.term.emitData(text);
    assert.deepEqual(h.apiCallArgs.filter(c => c.name === 'sendTerminalInputTo').map(c => c.args), [
      ['S', 'đ'], ['S', 'ư'], ['S', 'ợ'], ['S', 'c'],
    ]);
    assert.equal(split.writeCoalesceMs, 0);
  });

  it('commits a split drag to the PTY even if the preview already reached the final size', async () => {
    const h = loadStandalone();
    h.emitSession({ sessions: [row('A'), { ...row('S'), splitOf: 'A' }], activeSessionId: 'A' });
    await flush();
    h.assign("splitPanes.get('S').fit.proposeDimensions = () => ({cols: 94, rows: 17})");
    h.applySplitRatio(0.5, false);
    await h.read<Promise<void>>('new Promise(resolve => requestAnimationFrame(resolve))');
    h.applySplitRatio(0.5, true);
    await h.read<Promise<void>>('new Promise(resolve => requestAnimationFrame(resolve))');
    assert.ok(h.apiCallArgs.some(c => c.name === 'resizeTerminalTo' && c.args.join(',') === 'S,94,17'));
  });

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
