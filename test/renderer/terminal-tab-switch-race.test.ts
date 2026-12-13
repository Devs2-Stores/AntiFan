/**
 * Tab switching under a racing session broadcast.
 *
 * Owner report (11/12/2026): "lâu lâu ấn chuyển Tab nó không đổi" — a click on a terminal tab
 * occasionally left the previously active tab on screen. A `terminal-session` push generated
 * before the click still reports the old active session; applied after the click it reverted
 * the strip until main echoed the switch. The locally requested selection must therefore win
 * until main echoes it, the request goes stale, or the session disappears — and it must not
 * keep winning once the echo arrives.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { loadStandalone, type FakeElement, type StandaloneHarness } from './standalone-harness';

const session = (id: string) => ({ id, name: id, cwd: 'C:\\workspace\\demo', state: 'ready', buffer: `${id} ready\r\n`, cols: 80, rows: 24 });

const load = () => loadStandalone();
const flush = () => {
  const { promise, resolve } = Promise.withResolvers<void>();
  setImmediate(resolve);
  return promise;
};

/** The activation target is the `.terminal-tab` button inside the wrap, not the wrap itself. */
const clickTab = (harness: StandaloneHarness, sessionId: string): void => {
  const wrap = harness.queryWrap(sessionId);
  assert.ok(wrap, `expected a tab wrap for ${sessionId}`);
  const button = wrap.querySelector('.terminal-tab');
  assert.ok(button, `expected the tab button inside ${sessionId}`);
  button.click();
};

describe('terminal tab switch race', () => {
  it('keeps the clicked tab when a stale push reports the previous active session', async () => {
    const harness = load();
    const sessions = [session('t-a'), session('t-b')];
    harness.emitSession({ sessions, activeSessionId: 't-a' });
    assert.equal(harness.getActiveId(), 't-a');

    clickTab(harness, 't-b');
    assert.equal(harness.getActiveId(), 't-b', 'the click selects its own tab');

    // A push that was prepared before the click: it still names t-a.
    harness.emitSession({ sessions, activeSessionId: 't-a' });
    assert.equal(harness.getActiveId(), 't-b', 'the stale push must not revert the click');

    // Main echoes the switch; from here a later push is authoritative again.
    harness.emitSession({ sessions, activeSessionId: 't-b' });
    assert.equal(harness.getActiveId(), 't-b');
    harness.emitSession({ sessions, activeSessionId: 't-a' });
    assert.equal(harness.getActiveId(), 't-a', 'after the echo a push selects again');
  });

  it('drops the pending selection when its session disappears', async () => {
    const harness = load();
    const sessions = [session('t-a'), session('t-b')];
    harness.emitSession({ sessions, activeSessionId: 't-a' });
    clickTab(harness, 't-b');
    assert.equal(harness.getActiveId(), 't-b');

    // The clicked tab closed before its echo arrived: the push's own active session wins.
    harness.emitSession({ sessions: [session('t-a')], activeSessionId: 't-a' });
    assert.equal(harness.getActiveId(), 't-a');
  });

  it('returns to the confirmed tab if the switch is refused without a state push', async () => {
    const harness = load();
    const sessions = [session('t-a'), session('t-b')];
    harness.emitSession({ sessions, activeSessionId: 't-a' });
    harness.api.switchTerminal = async () => false;

    clickTab(harness, 't-b');
    assert.equal(harness.getActiveId(), 't-b');
    await flush();
    // A refusal may reject instead of resolving false (for example, the host admission gate).
    harness.api.switchTerminal = async () => { throw new Error('switch refused'); };
    assert.equal(harness.getActiveId(), 't-a');
    clickTab(harness, 't-b');
    await flush();
    assert.equal(harness.getActiveId(), 't-a');
    assert.ok(harness.queryWrap('t-a')?.classList.contains('active'));
  });

  it('does not roll a later selection back when an earlier switch fails', async () => {
    const harness = load();
    const sessions = [session('t-a'), session('t-b'), session('t-c')];
    harness.emitSession({ sessions, activeSessionId: 't-a' });
    const first = Promise.withResolvers<boolean>();
    harness.api.switchTerminal = (id: string) => id === 't-b' ? first.promise : Promise.resolve(true);

    clickTab(harness, 't-b');
    clickTab(harness, 't-c');
    first.resolve(false);
    await new Promise<void>(resolve => setImmediate(resolve));
    harness.emitSession({ sessions, activeSessionId: 't-b' });
    assert.equal(harness.getActiveId(), 't-c');
  });

  it('does not repaint the terminal for 50 unrelated session pushes under background output', async () => {
    const harness = load();
    const sessions = [session('t-a'), session('t-b')];
    harness.emitSession({ sessions, activeSessionId: 't-a' });
    const active = harness.terminals[0]!;
    let repaints = 0;
    active.refresh = () => { repaints++; };

    for (let i = 1; i <= 50; i++) {
      harness.emitActivity({ sessionId: 't-b', generation: 1, seq: i, data: `worker output ${i}\n` });
      harness.emitSession({ sessions, activeSessionId: 't-a' });
    }
    assert.equal(repaints, 0, 'a session push is not a paint or resize signal');
    clickTab(harness, 't-b');
    clickTab(harness, 't-a');
    assert.ok(repaints > 0, 'reactivating a hidden pane still repaints it');
  });

  it('keeps keyboard focus on a tab when a session push leaves its row in place', () => {
    const harness = load();
    harness.assign("terminalTabLayout = 'bottom'");
    const sessions = [session('t-a'), session('t-b')];
    harness.emitSession({ sessions, activeSessionId: 't-a' });
    const button = harness.queryWrap('t-b')?.querySelector('.terminal-tab');
    assert.ok(button);
    button.focus();

    harness.emitSession({ sessions, activeSessionId: 't-a' });
    assert.equal(harness.read('document.activeElement'), button);
  });

  it('keeps the last click through 50 switches interleaved with background output and old pushes', () => {
    const harness = load();
    const sessions = [session('t-a'), session('t-b')];
    let previous = 't-a';
    harness.emitSession({ sessions, activeSessionId: previous });
    for (let i = 1; i <= 50; i++) {
      const next = previous === 't-a' ? 't-b' : 't-a';
      clickTab(harness, next);
      harness.emitActivity({ sessionId: previous, generation: 1, seq: i, data: `worker output ${i}\n` });
      harness.emitSession({ sessions, activeSessionId: previous });
      assert.equal(harness.getActiveId(), next, `visible tab during switch ${i}`);
      assert.equal(harness.mainPane.querySelector('.terminal-session-pane.active')?.getAttribute('data-session-id'), next);
      harness.emitSession({ sessions, activeSessionId: next });
      previous = next;
    }
  });

  it('uses the same optimistic selection when Enter opens a search result', () => {
    const harness = load();
    const sessions = [session('t-a'), session('t-b')];
    harness.emitSession({ sessions, activeSessionId: 't-a' });
    const input = harness.read<FakeElement>('tabSearchInput');
    input.value = 't-b';
    input.dispatch('input');
    input.dispatch('keydown', { key: 'Enter', preventDefault() {} });

    harness.emitSession({ sessions, activeSessionId: 't-a' });
    assert.equal(harness.getActiveId(), 't-b');
  });

  it('preserves the focused terminal across a transient window blur when an unsolicited push arrives', async () => {
    const harness = load();
    const sessions = [session('t-a'), session('t-b')];
    harness.emitSession({ sessions, activeSessionId: 't-a' });
    await flush();

    const editor = harness.read<FakeElement>("document.createElement('textarea')");
    editor.className = 'xterm-helper-textarea';
    harness.mainPane.querySelector('.terminal-session-pane.active')!.appendChild(editor);
    editor.focus();

    // Window briefly loses focus while editor still owns document.activeElement.
    harness.dispatchWindowFocusBlur('blur');
    harness.emitSession({ sessions, activeSessionId: 't-b' });
    assert.equal(harness.getActiveId(), 't-a', 'unsolicited push during window blur must not flip away from the owned terminal');
    assert.equal(harness.read('document.activeElement'), editor);

    harness.dispatchWindowFocusBlur('focus');
    assert.equal(harness.getActiveId(), 't-a');
    assert.equal(harness.read('document.activeElement'), editor);

    // Moving focus deliberately to search releases the terminal guard.
    const search = harness.read<FakeElement>('tabSearchInput');
    search.focus();
    harness.emitSession({ sessions, activeSessionId: 't-b' });
    assert.equal(harness.getActiveId(), 't-b');
    assert.equal(harness.read('document.activeElement'), search);
  });

  it('re-arms accidental focusout recovery after clicking the already-active tab', async () => {
    const harness = load();
    const sessions = [session('t-a'), session('t-b')];
    harness.emitSession({ sessions, activeSessionId: 't-a' });
    await flush();

    const editor = harness.read<FakeElement>("document.createElement('textarea')");
    editor.className = 'xterm-helper-textarea';
    const paneEl = harness.mainPane.querySelector('.terminal-session-pane.active')!;
    paneEl.appendChild(editor);
    harness.assign("rawTerminalPool.get('t-a').term.textarea = mainPane.querySelector('.terminal-session-pane.active .xterm-helper-textarea')");
    editor.focus();

    // Simulate trusted pointerdown outside #terminal clearing lastUserFocusEl, then click re-runs focusMainPane().
    const tabBtn = harness.queryWrap('t-a')?.querySelector('.terminal-tab');
    assert.ok(tabBtn);
    harness.assign('lastUserFocusEl = null; releasedTerminalInput = null;');
    tabBtn.click();
    assert.equal(harness.read('lastUserFocusEl'), editor, 'focusMainPane must re-arm lastUserFocusEl even when textarea was already focused');
  });
});
