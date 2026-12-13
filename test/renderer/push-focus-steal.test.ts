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

  for (const id of ['A', 'S']) {
    it(`keeps the focused editor ${id} while composing, between bursts and past a missing switch echo`, async () => {
      const h = loadStandalone();
      const sessions = [row('A'), row('B'), {...row('S'), splitOf:'A'}];
      h.emitSession({sessions, activeSessionId:'A'});
      await flush();
      const editor = h.read<typeof h.mainPane>("document.createElement('textarea')");
      editor.className = 'xterm-helper-textarea';
      const pane = id === 'A' ? h.mainPane.querySelector('.terminal-session-pane.active')! :
        h.read<typeof h.mainPane>("splitPanes.get('S').paneEl");
      pane.appendChild(editor);
      editor.focus();
      // IME owns the textarea before the first committed onData.
      h.emitSession({sessions, activeSessionId:'B'});
      assert.equal(h.getActiveId(), 'A');
      const term = h.read<{emitData(text:string):void}>(id === 'A' ? "rawTerminalPool.get('A').term" : "splitPanes.get('S').term");
      term.emitData('đ');
      h.assign('if (pendingActiveRequest) pendingActiveRequest.at -= 10000');
      h.assign(`lastUserInputAtBySession.set('${id}', Date.now() - 10000)`);
      h.emitSession({sessions, activeSessionId:'B'});
      assert.equal(h.getActiveId(), 'A');
      assert.equal(h.read('document.activeElement'), editor);
      term.emitData('ược');
      assert.deepEqual(h.apiCallArgs.filter(c => c.name === 'sendTerminalInputTo').map(c => c.args), [[id,'đ'],[id,'ược']]);
      h.emitSession({sessions:[row('B')], activeSessionId:'B'});
      assert.equal(h.getActiveId(), 'B', 'a closed editor cannot pin the old tab');
    });
  }

  it('does not let a previous input guard override a deliberate move to another control', async () => {
    const h = loadStandalone();
    const sessions = [row('A'), row('B')];
    h.emitSession({sessions, activeSessionId:'A'});
    await flush();
    const editor = h.read<typeof h.mainPane>("document.createElement('textarea')");
    editor.className = 'xterm-helper-textarea';
    h.mainPane.querySelector('.terminal-session-pane.active')!.appendChild(editor);
    editor.focus();
    for (let n = 0; n < 10; n++) h.emitSession({sessions,activeSessionId:'B'});
    assert.equal(h.getActiveId(), 'A');
    assert.equal(h.apiCallArgs.filter(c => c.name === 'switchTerminal').length, 1);
    const search = h.read<typeof h.mainPane>('tabSearchInput');
    search.focus();
    h.emitSession({sessions,activeSessionId:'B'});
    assert.equal(h.getActiveId(), 'B');
    assert.equal(h.read('document.activeElement'), search);
  });

  it('preserves the composing textarea when the split order changes', async () => {
    const h = loadStandalone();
    const splits = ['S','T'].map(id => ({...row(id),splitOf:'A'}));
    h.emitSession({sessions:[row('A'),...splits],activeSessionId:'A'});
    await flush();
    const editor = h.read<typeof h.mainPane>("document.createElement('textarea')");
    editor.className = 'xterm-helper-textarea';
    h.read<typeof h.mainPane>("splitPanes.get('T').paneEl").appendChild(editor);
    editor.focus();
    h.emitSession({sessions:[{...row('A'),splitSessionIds:['T','S']},...splits],activeSessionId:'A'});
    assert.equal(h.read('document.activeElement'), editor);
    assert.equal(h.read("splitRowEl.children[0].getAttribute('data-session-id')"), 'T');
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

  it('protects short transient blur while typing or composing, but yields on long-term blur, hidden window, and intentional external window transfer', async () => {
    const h = loadStandalone();
    const sessions = [row('A'), row('B')];
    h.emitSession({ sessions, activeSessionId: 'A' });
    await flush();
    const editor = h.read<typeof h.mainPane>("document.createElement('textarea')");
    editor.className = 'xterm-helper-textarea';
    h.mainPane.querySelector('.terminal-session-pane.active')!.appendChild(editor);
    editor.focus();

    // 1. Short transient blur immediately after typing keeps the active editor protected
    h.terminals[0]!.emitData('x');
    h.dispatchWindowFocusBlur('blur');
    h.apiCallArgs.length = 0;
    h.emitSession({ sessions, activeSessionId: 'B' });
    assert.equal(h.getActiveId(), 'A', 'short transient blur during active typing keeps tab A');
    assert.equal(h.apiCallArgs.filter((c) => c.name === 'switchTerminal').length, 1);

    // 2. Long-term unfocused window (past transient blur grace) yields to external switch from Main
    h.assign('lastWindowBlurAt = Date.now() - 5000');
    h.apiCallArgs.length = 0;
    h.emitSession({ sessions, activeSessionId: 'B' });
    assert.equal(h.getActiveId(), 'B', 'long-term blurred window yields to external tab switch');
    assert.equal(h.apiCallArgs.filter((c) => c.name === 'switchTerminal').length, 0, 'must not fight Main by switching back');

    // 3. Re-focus window on A, then receive an intentional external transfer (explicitSwitch: true): yields immediately
    h.dispatchWindowFocusBlur('focus');
    h.emitSession({ sessions, activeSessionId: 'A', explicitSwitch: true });
    await flush();
    const editorA = h.read<typeof h.mainPane>("document.createElement('textarea')");
    editorA.className = 'xterm-helper-textarea';
    h.mainPane.querySelector('.terminal-session-pane.active')!.appendChild(editorA);
    editorA.focus();
    h.apiCallArgs.length = 0;
    h.emitSession({ sessions, activeSessionId: 'B', userInitiated: true });
    assert.equal(h.getActiveId(), 'B', 'explicit external user-initiated window transfer yields immediately');
    assert.equal(h.apiCallArgs.filter((c) => c.name === 'switchTerminal').length, 0);

    // 4. Hidden window always yields to external tab switch even right after typing
    h.dispatchWindowFocusBlur('focus');
    h.emitSession({ sessions, activeSessionId: 'A', explicitSwitch: true });
    await flush();
    h.terminals[0]!.emitData('y');
    h.setDocumentHidden(true);
    h.apiCallArgs.length = 0;
    h.emitSession({ sessions, activeSessionId: 'B' });
    assert.equal(h.getActiveId(), 'B', 'hidden window always yields to external tab intent');
    assert.equal(h.apiCallArgs.filter((c) => c.name === 'switchTerminal').length, 0);
  });
});
