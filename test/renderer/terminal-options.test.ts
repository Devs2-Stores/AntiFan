/**
 * Renderer integration tests for shared xterm.js options (`windowsPty`, `scrollback: 5000`)
 * and focus-gated `cursorBlink` across main panes, split panes, `af-quiet`, blur/focus,
 * and `visibilitychange`, running real `src/renderer/standalone.js` inside the vm harness.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { loadStandalone, type FakeTerminal } from './standalone-harness';

const flush = async (times = 4): Promise<void> => {
  for (let i = 0; i < times; i += 1) {
    const { promise, resolve } = Promise.withResolvers<void>();
    setImmediate(resolve);
    await promise;
  }
};

function paneTermFor(harness: ReturnType<typeof loadStandalone>, sessionId: string): FakeTerminal {
  const term = harness.read<FakeTerminal | undefined>(
    `(rawTerminalPool.get(${JSON.stringify(sessionId)}) || splitPanes.get(${JSON.stringify(sessionId)}))?.term`,
  );
  assert.ok(term, `expected mounted terminal for session "${sessionId}"`);
  return term;
}

describe('Renderer xterm options & focus-gated cursorBlink', () => {
  it('passes windowsPty with real Windows buildNumber and scrollback 5000 to main and split panes', async () => {
    const harness = loadStandalone({
      hostOs: { platform: 'win32', release: '10.0.26100' },
    });
    await flush();

    const sessions = [
      { id: 's1', name: 'Main', state: 'running', splitSessionIds: ['sp1'], buffer: 'main\n', snapshotThroughSeq: 1 },
      { id: 'sp1', name: 'Split', state: 'running', splitOf: 's1', buffer: 'split\n', snapshotThroughSeq: 1 },
    ];
    harness.setSessions(sessions);
    harness.setActiveId('s1');
    harness.emitSession({ sessions, activeSessionId: 's1' });
    await flush();

    const mainTerm = paneTermFor(harness, 's1');
    const splitTerm = paneTermFor(harness, 'sp1');

    assert.strictEqual(mainTerm.options.scrollback, 5000);
    assert.deepStrictEqual(
      { ...(mainTerm.options.windowsPty as Record<string, unknown>) },
      { backend: 'conpty', buildNumber: 26100 },
    );
    assert.strictEqual(mainTerm.options.convertEol, false);
    assert.strictEqual(mainTerm.options.scrollOnUserInput, true);
    assert.strictEqual(mainTerm.options.smoothScrollDuration, 0);

    assert.strictEqual(splitTerm.options.scrollback, 5000);
    assert.deepStrictEqual(
      { ...(splitTerm.options.windowsPty as Record<string, unknown>) },
      { backend: 'conpty', buildNumber: 26100 },
    );
    assert.strictEqual(mainTerm.options.cursorBlink, false, 'main pane does not blink before focus');
    assert.strictEqual(splitTerm.options.cursorBlink, false, 'unfocused split pane starts without blinking');

    harness.focusMainPane();
    assert.strictEqual(mainTerm.options.cursorBlink, true, 'active focused main pane blinks while window is focused');
    assert.strictEqual(splitTerm.options.cursorBlink, false, 'split pane remains unblinking while main pane holds focus');
  });

  it('omits windowsPty on non-Windows platforms and when hostOs is unavailable (without calling proxy stub)', async () => {
    const darwinHarness = loadStandalone({
      hostOs: { platform: 'darwin', release: '24.1.0' },
    });
    await flush();
    darwinHarness.emitSession({
      activeSessionId: 's1',
      sessions: [{ id: 's1', name: 'Main', state: 'running', buffer: '', snapshotThroughSeq: 0 }],
    });
    await flush();

    const darwinTerm = paneTermFor(darwinHarness, 's1');
    assert.strictEqual(darwinTerm.options.scrollback, 5000);
    assert.strictEqual('windowsPty' in darwinTerm.options, false);

    const noHostHarness = loadStandalone();
    await flush();
    noHostHarness.apiCalls.length = 0;
    noHostHarness.emitSession({
      activeSessionId: 's1',
      sessions: [{ id: 's1', name: 'Main', state: 'running', buffer: '', snapshotThroughSeq: 0 }],
    });
    await flush();

    const noHostTerm = paneTermFor(noHostHarness, 's1');
    assert.strictEqual(noHostTerm.options.scrollback, 5000);
    assert.strictEqual('windowsPty' in noHostTerm.options, false);
    assert.strictEqual(noHostHarness.apiCalls.includes('hostOs'), false);
  });

  it('blinks only the single focused pane and pauses on blur, af-quiet, visibilitychange, and tab switch', async () => {
    const harness = loadStandalone({
      hostOs: { platform: 'win32', release: '10.0.26100' },
    });
    await flush();

    const sessions = [
      { id: 's1', name: 'Main 1', state: 'running', splitSessionIds: ['sp1', 'sp2'], buffer: 'm1\n', snapshotThroughSeq: 1 },
      { id: 's2', name: 'Main 2', state: 'running', buffer: '', snapshotThroughSeq: 0 },
      { id: 's-sleep', name: 'Sleeping', state: 'sleeping', buffer: 'old\n', snapshotThroughSeq: 1 },
      { id: 'sp1', name: 'Split 1', state: 'running', splitOf: 's1', buffer: 'p1\n', snapshotThroughSeq: 1 },
      { id: 'sp2', name: 'Split 2', state: 'running', splitOf: 's1', buffer: 'p2\n', snapshotThroughSeq: 1 },
    ];
    harness.setSessions(sessions);
    // Activate s2 once so it is a real hidden pooled pane (background panes stay lazy until first visit).
    harness.setActiveId('s2');
    harness.emitSession({ sessions, activeSessionId: 's2' });
    await flush();
    harness.setActiveId('s1');
    harness.emitSession({ sessions, activeSessionId: 's1' });
    await flush();

    const s1Term = paneTermFor(harness, 's1');
    const s2Term = paneTermFor(harness, 's2');
    const sp1Term = paneTermFor(harness, 'sp1');
    const sp2Term = paneTermFor(harness, 'sp2');

    // Freshly mounted panes stay unblinking until one is focused.
    assert.strictEqual(s1Term.options.cursorBlink, false);
    assert.strictEqual(s2Term.options.cursorBlink, false);
    assert.strictEqual(sp1Term.options.cursorBlink, false);
    assert.strictEqual(sp2Term.options.cursorBlink, false);

    // Focus main pane s1 -> only s1 blinks.
    harness.focusMainPane();
    assert.strictEqual(s1Term.options.cursorBlink, true);
    assert.strictEqual(s2Term.options.cursorBlink, false);
    assert.strictEqual(sp1Term.options.cursorBlink, false);
    assert.strictEqual(sp2Term.options.cursorBlink, false);

    // Focus split 1 -> only split 1 blinks.
    harness.focusSplitPane('sp1');
    assert.strictEqual(s1Term.options.cursorBlink, false);
    assert.strictEqual(sp1Term.options.cursorBlink, true);
    assert.strictEqual(sp2Term.options.cursorBlink, false);

    // Window blur disables blink everywhere; focus restores only split 1.
    harness.dispatchWindowFocusBlur('blur');
    assert.strictEqual(s1Term.options.cursorBlink, false);
    assert.strictEqual(sp1Term.options.cursorBlink, false);
    assert.strictEqual(sp2Term.options.cursorBlink, false);

    harness.dispatchWindowFocusBlur('focus');
    assert.strictEqual(s1Term.options.cursorBlink, false);
    assert.strictEqual(sp1Term.options.cursorBlink, true);
    assert.strictEqual(sp2Term.options.cursorBlink, false);

    // `body.af-quiet` pauses blink everywhere; clearing restores focused split 1.
    harness.setBodyQuiet(true);
    assert.strictEqual(sp1Term.options.cursorBlink, false);
    harness.setBodyQuiet(false);
    assert.strictEqual(sp1Term.options.cursorBlink, true);

    // `document.hidden` pauses blink everywhere; unhiding restores focused split 1.
    harness.setDocumentHidden(true);
    assert.strictEqual(sp1Term.options.cursorBlink, false);
    harness.setDocumentHidden(false);
    assert.strictEqual(sp1Term.options.cursorBlink, true);

    // Focus split 2 -> split 1 stops, split 2 blinks.
    harness.focusSplitPane('sp2');
    assert.strictEqual(sp1Term.options.cursorBlink, false);
    assert.strictEqual(sp2Term.options.cursorBlink, true);

    // Unmount focused split 2 -> remaining split 1 stays unblinking until focused.
    harness.unmountSplit('sp2');
    assert.strictEqual(sp1Term.options.cursorBlink, false);
    assert.strictEqual(s1Term.options.cursorBlink, false);

    // Focus main pane -> s1 blinks.
    harness.focusMainPane();
    assert.strictEqual(s1Term.options.cursorBlink, true);
    assert.strictEqual(sp1Term.options.cursorBlink, false);

    // Switch active tab to s2 -> s1 stops, s2 blinks.
    harness.setActiveId('s2');
    harness.emitSession({
      activeSessionId: 's2',
      sessions: [
        { id: 's1', name: 'Main 1', state: 'running', buffer: 'm1\n', snapshotThroughSeq: 1 },
        { id: 's2', name: 'Main 2', state: 'running', buffer: '', snapshotThroughSeq: 0 },
        { id: 's-sleep', name: 'Sleeping', state: 'sleeping', buffer: 'old\n', snapshotThroughSeq: 1 },
      ],
    });
    await flush();
    assert.strictEqual(s1Term.options.cursorBlink, false);
    assert.strictEqual(s2Term.options.cursorBlink, true);

    // Switch to a sleeping tab -> no live xterm blinks.
    harness.setActiveId('s-sleep');
    harness.emitSession({
      activeSessionId: 's-sleep',
      sessions: [
        { id: 's1', name: 'Main 1', state: 'running', buffer: 'm1\n', snapshotThroughSeq: 1 },
        { id: 's2', name: 'Main 2', state: 'running', buffer: '', snapshotThroughSeq: 0 },
        { id: 's-sleep', name: 'Sleeping', state: 'sleeping', buffer: 'old\n', snapshotThroughSeq: 1 },
      ],
    });
    await flush();
    assert.strictEqual(s1Term.options.cursorBlink, false);
    assert.strictEqual(s2Term.options.cursorBlink, false);
  });
});
