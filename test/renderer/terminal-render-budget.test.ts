/**
 * Terminal render budget, WebGL context lifecycle, and hidden/quiet write
 * coalescing in `src/renderer/standalone.js`.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  loadStandalone,
  type FakeElement,
  type FakeTerminal,
  type FakeWebglAddon,
  type StandaloneHarness,
} from './standalone-harness';

interface PoolItemView {
  id: string;
  term: FakeTerminal;
  paneEl: FakeElement;
  webglAddon: FakeWebglAddon | null;
  needsRehydrate: boolean;
  hiddenChunks: string[];
  bgChunks: string[];
  bgFlushTimer: unknown;
  webglContextLostAt: number;
  webglContextLossCount: number;
}

interface WebglStatsSnapshot {
  attachedCount: number;
  disposedCount: number;
  evictedCount: number;
  contextLossCount: number;
  maxContexts: number;
  liveCount: number;
}

const flush = async (times = 6): Promise<void> => {
  for (let i = 0; i < times; i++) {
    const { promise, resolve } = Promise.withResolvers<void>();
    setImmediate(resolve);
    await promise;
  }
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const poolItem = (harness: StandaloneHarness, id: string): PoolItemView =>
  harness.read<PoolItemView>(`rawTerminalPool.get(${JSON.stringify(id)})`);

const splitItem = (harness: StandaloneHarness, id: string): PoolItemView =>
  harness.read<PoolItemView>(`splitPanes.get(${JSON.stringify(id)})`);

const webglStats = (harness: StandaloneHarness): WebglStatsSnapshot =>
  harness.read<WebglStatsSnapshot>('window.__antifanWebglStats');

describe('Renderer terminal render budget & WebGL lifecycle', () => {
  it('explicitly releases WebGL contexts across 20 tab switches so live count stays <= 1', async () => {
    const harness = loadStandalone({ enableWebgl: true });
    await flush();

    const sessions = Array.from({ length: 20 }, (_v, i) => ({
      id: `t-${i + 1}`,
      name: `Tab ${i + 1}`,
      state: 'running',
      buffer: '',
      snapshotThroughSeq: 0,
    }));
    harness.setSessions(sessions);
    harness.setActiveId('t-1');
    harness.emitSession({ sessions, activeSessionId: 't-1', snapshot: '', snapshotThroughSeq: 0 });
    await flush();

    assert.strictEqual(webglStats(harness).liveCount, 1);

    for (let i = 2; i <= 20; i++) {
      const sid = `t-${i}`;
      harness.setActiveId(sid);
      harness.emitSession({ sessions, activeSessionId: sid, snapshot: '', snapshotThroughSeq: 0 });
      await flush(3);
      assert.ok(webglStats(harness).liveCount <= 1, `at ${sid}, live WebGL count must stay <= 1`);
    }

    assert.strictEqual(harness.webglAddons.length, 20, 'each visited tab should have created one WebGL addon while active');
    const liveAddons = harness.webglAddons.filter((a) => !a.disposed);
    assert.strictEqual(liveAddons.length, 1, 'only the active tab may hold a live WebGL addon');

    for (const addon of harness.webglAddons) {
      if (addon === liveAddons[0]) continue;
      assert.strictEqual(addon.disposed, true);
      assert.strictEqual(addon.canvas?.loseContextCalled, true, 'hidden tab must explicitly loseContext()');
      assert.strictEqual(addon.canvas?.width, 0);
      assert.strictEqual(addon.canvas?.height, 0);
    }
  });

  it('caps live WebGL contexts across 1 main + 19 splits and prioritizes focused pane via LRU eviction', async () => {
    const harness = loadStandalone({ enableWebgl: true });
    await flush();

    const splitIds = Array.from({ length: 19 }, (_v, i) => `sp-${i + 1}`);
    const sessions = [
      { id: 'main-1', name: 'Main', state: 'running', buffer: '', snapshotThroughSeq: 0, splitSessionIds: splitIds },
      ...splitIds.map((id) => ({ id, name: id, state: 'running', splitOf: 'main-1', buffer: '', snapshotThroughSeq: 0 })),
    ];

    harness.setSessions(sessions);
    harness.setActiveId('main-1');
    harness.emitSession({ sessions, activeSessionId: 'main-1', snapshot: '', snapshotThroughSeq: 0 });
    await flush(8);

    const maxContexts = webglStats(harness).maxContexts;
    assert.strictEqual(maxContexts, 4);
    assert.strictEqual(webglStats(harness).liveCount, maxContexts, 'live WebGL contexts must cap at maxContexts');
    assert.ok(poolItem(harness, 'main-1').webglAddon, 'focused main pane holds a WebGL context');
    assert.strictEqual(splitItem(harness, 'sp-15').webglAddon, null, 'excess split pane falls back to DOM renderer');

    const firstSplitVictim = splitItem(harness, 'sp-1');
    const victimAddon = firstSplitVictim.webglAddon;
    assert.ok(victimAddon, 'first split initially received one of the 4 WebGL slots');
    const victimRefreshBefore = firstSplitVictim.term.refreshCount;

    const focusSplit = harness.read<(id?: string) => void>('focusSplitPane');
    focusSplit('sp-15');
    await flush(4);

    assert.strictEqual(webglStats(harness).liveCount, maxContexts, 'eviction keeps total live contexts within cap');
    assert.ok(splitItem(harness, 'sp-15').webglAddon, 'newly focused split sp-15 receives WebGL priority');
    assert.strictEqual(firstSplitVictim.webglAddon, null, 'oldest non-focused split loses its WebGL slot');
    assert.strictEqual(victimAddon.disposed, true);
    assert.strictEqual(victimAddon.canvas?.loseContextCalled, true);
    assert.ok(firstSplitVictim.term.refreshCount > victimRefreshBefore, 'evicted pane refreshes for DOM fallback');
  });

  it('handles context loss without thrash during cooldown and restores after cooldown', async () => {
    const harness = loadStandalone({ enableWebgl: true });
    await flush();

    const sessions = [{ id: 's1', name: 'One', state: 'running', buffer: '', snapshotThroughSeq: 0 }];
    harness.setSessions(sessions);
    harness.setActiveId('s1');
    harness.emitSession({ sessions, activeSessionId: 's1', snapshot: '', snapshotThroughSeq: 0 });
    await flush();

    const item = poolItem(harness, 's1');
    const addon1 = item.webglAddon;
    assert.ok(addon1);
    const refreshBefore = item.term.refreshCount;

    addon1.triggerContextLoss();
    assert.strictEqual(item.webglAddon, null);
    assert.strictEqual(webglStats(harness).contextLossCount, 1);
    assert.ok(item.term.refreshCount > refreshBefore, 'context loss triggers DOM refresh');

    // Broadcast during cooldown must NOT re-attach WebGL
    harness.emitSession({ sessions, activeSessionId: 's1', snapshot: '', snapshotThroughSeq: 0 });
    await flush();
    assert.strictEqual(item.webglAddon, null, 'cooldown prevents context-loss re-attach thrashing');

    // Advance past cooldown and reconcile again
    harness.assign('rawTerminalPool.get("s1").webglContextLostAt = Date.now() - 6000;');
    harness.emitSession({ sessions, activeSessionId: 's1', snapshot: '', snapshotThroughSeq: 0 });
    await flush();
    assert.ok(item.webglAddon, 'WebGL recovers once cooldown expires');
  });

  it('buffers output at 0 FPS while document.hidden and flushes in exact FIFO order on show', async () => {
    const harness = loadStandalone({ enableWebgl: true, enableWriteDispatcher: true });
    await flush();

    const sessions = [{ id: 's1', name: 'One', state: 'running', buffer: 'init\n', snapshotThroughSeq: 1 }];
    harness.setSessions(sessions);
    harness.setActiveId('s1');
    harness.emitSession({ sessions, activeSessionId: 's1', snapshot: 'init\n', snapshotThroughSeq: 1 });
    await flush(8);

    const item = poolItem(harness, 's1');
    assert.ok(item.webglAddon, 'visible pane holds WebGL');
    assert.strictEqual(item.term.options.cursorBlink, true);
    const baselineWrites = item.term.writes.length;

    harness.setDocumentHidden(true);
    assert.strictEqual(item.webglAddon, null, 'hiding document disposes WebGL');
    assert.strictEqual(item.term.options.cursorBlink, false, 'hiding document pauses cursorBlink');

    const expected: string[] = [];
    for (let seq = 2; seq <= 101; seq++) {
      const text = `line-${seq}\n`;
      expected.push(text);
      harness.emitData({ sessionId: 's1', data: text, seq, generation: 1 });
    }
    await flush(4);

    assert.strictEqual(item.term.writes.length, baselineWrites, '0 term.write calls while document is hidden');
    assert.strictEqual(item.hiddenChunks.length, 100, 'all chunks remain buffered while hidden');
    const ackCalls = harness.apiCallArgs.filter((c) => c.name === 'ackTerminalChunk');
    assert.ok(ackCalls.length > 0, 'hidden pane still sends coalesced ACKs');

    harness.setDocumentHidden(false);
    await flush(8);
    await sleep(40);

    assert.ok(item.webglAddon, 'showing document re-attaches WebGL');
    assert.strictEqual(item.term.options.cursorBlink, true, 'showing document resumes cursorBlink');
    assert.strictEqual(item.hiddenChunks.length, 0);
    const flushedText = item.term.writes.slice(baselineWrites).join('');
    assert.strictEqual(flushedText, expected.join(''), 'all 100 hidden chunks flush in strict FIFO order');
  });

  it('bounds hidden buffer at 256 KiB and rehydrates from getFullBuffer on show', async () => {
    const harness = loadStandalone({ enableWebgl: true });
    await flush();

    let fullBufferText = 'init\n';
    let fullBufferSeq = 1;
    (harness.api as unknown as { getFullBuffer: unknown }).getFullBuffer = async () => ({
      buffer: fullBufferText,
      snapshotThroughSeq: fullBufferSeq,
    });

    const sessions = [{ id: 's1', name: 'One', state: 'running', buffer: 'init\n', snapshotThroughSeq: 1 }];
    harness.setSessions(sessions);
    harness.setActiveId('s1');
    harness.emitSession({ sessions, activeSessionId: 's1', snapshot: 'init\n', snapshotThroughSeq: 1 });
    await flush(8);

    const item = poolItem(harness, 's1');
    harness.setDocumentHidden(true);

    const bigChunk = 'A'.repeat(65536);
    for (let seq = 2; seq <= 7; seq++) {
      const piece = `${seq}:${bigChunk}\n`;
      fullBufferText += piece;
      fullBufferSeq = seq;
      harness.emitData({ sessionId: 's1', data: piece, seq, generation: 1 });
    }
    await flush(4);

    assert.strictEqual(item.needsRehydrate, true, 'overflowing 256 KiB hidden cap switches to snapshot rehydrate');
    assert.strictEqual(item.hiddenChunks.length, 0, 'capped hidden buffer is cleared once needsRehydrate is set');

    harness.setDocumentHidden(false);
    await flush(10);

    assert.strictEqual(item.needsRehydrate, false);
    const written = item.term.writes.join('');
    assert.ok(written.includes('7:' + bigChunk.slice(0, 32)), 'authoritative transcript restored after hidden overflow');
  });

  it('keeps a visible but unfocused (body.af-quiet) window live at a coalesced rate', async () => {
    const harness = loadStandalone({ enableWebgl: true });
    await flush();

    const sessions = [{ id: 's1', name: 'One', state: 'running', buffer: '', snapshotThroughSeq: 0 }];
    harness.setSessions(sessions);
    harness.setActiveId('s1');
    harness.emitSession({ sessions, activeSessionId: 's1', snapshot: '', snapshotThroughSeq: 0 });
    await flush(8);

    const item = poolItem(harness, 's1');
    assert.ok(item.webglAddon);
    assert.strictEqual(item.term.options.cursorBlink, true);

    harness.setBodyQuiet(true);
    assert.ok(item.webglAddon, 'an unfocused window is still on screen, so WebGL stays attached');
    assert.strictEqual(item.term.options.cursorBlink, false, 'af-quiet disables cursorBlink');

    const beforeBurstWrites = item.term.writes.length;
    const expected: string[] = [];
    for (let seq = 1; seq <= 20; seq++) {
      const line = `quiet-${seq}\n`;
      expected.push(line);
      harness.emitData({ sessionId: 's1', data: line, seq, generation: 1 });
    }
    await flush(4);

    assert.strictEqual(item.term.writes.length - beforeBurstWrites, 1, 'af-quiet coalesces a burst after the leading write');
    assert.strictEqual(item.bgChunks.length, 19);

    await sleep(300);
    assert.strictEqual(item.bgChunks.length, 0, 'output keeps flowing while the window stays unfocused');
    assert.strictEqual(item.term.writes.slice(beforeBurstWrites).join(''), expected.join(''));
    const ackCalls = harness.apiCallArgs.filter((c) => c.name === 'ackTerminalChunk');
    assert.ok(ackCalls.length > 0, 'af-quiet pane still sends coalesced ACKs');

    harness.setBodyQuiet(false);
    await flush(6);
    assert.ok(item.webglAddon);
    assert.strictEqual(item.term.options.cursorBlink, true, 'leaving af-quiet restores cursorBlink');
  });

  it('coalesces unfocused split writes while keeping focused pane at 0ms fast-path', async () => {
    const harness = loadStandalone({ enableWebgl: true });
    await flush();

    const sessions = [
      { id: 'main-1', name: 'Main', state: 'running', buffer: '', snapshotThroughSeq: 0, splitSessionIds: ['sp-1'] },
      { id: 'sp-1', name: 'Split 1', state: 'running', splitOf: 'main-1', buffer: '', snapshotThroughSeq: 0 },
    ];
    harness.setSessions(sessions);
    harness.setActiveId('main-1');
    harness.emitSession({ sessions, activeSessionId: 'main-1', snapshot: '', snapshotThroughSeq: 0 });
    await flush(8);

    const mainItem = poolItem(harness, 'main-1');
    const sp = splitItem(harness, 'sp-1');
    assert.strictEqual(mainItem.term.options.cursorBlink, true, 'focused main pane keeps cursorBlink on');
    assert.strictEqual(sp.term.options.cursorBlink, false, 'unfocused split pane disables cursorBlink');

    const mainBefore = mainItem.term.writes.length;
    const spBefore = sp.term.writes.length;
    for (let seq = 1; seq <= 10; seq++) {
      harness.emitData({ sessionId: 'main-1', data: `m-${seq}\n`, seq, generation: 1 });
      harness.emitData({ sessionId: 'sp-1', data: `s-${seq}\n`, seq, generation: 1 });
    }
    await flush(3);

    assert.strictEqual(mainItem.term.writes.length - mainBefore, 10, 'focused main pane writes every chunk immediately');
    assert.strictEqual(sp.term.writes.length - spBefore, 1, 'unfocused split coalesces burst after leading write');
    assert.strictEqual(sp.bgChunks.length, 9);

    await sleep(300);
    assert.strictEqual(sp.bgChunks.length, 0, 'coalesced split writes drain cleanly on trailing timer');
    assert.strictEqual(
      sp.term.writes.slice(spBefore).join(''),
      Array.from({ length: 10 }, (_v, i) => `s-${i + 1}\n`).join(''),
    );
  });

  it('skips 2D xterm-link-layer canvas in .xterm-screen and loses the WebGL2 canvas on hide', async () => {
    const harness = loadStandalone({ enableWebgl: true });
    await flush();

    const sessions = [
      { id: 's1', name: 'One', state: 'running', buffer: '', snapshotThroughSeq: 0 },
      { id: 's2', name: 'Two', state: 'running', buffer: '', snapshotThroughSeq: 0 },
    ];
    harness.setSessions(sessions);
    harness.setActiveId('s1');
    harness.emitSession({ sessions, activeSessionId: 's1', snapshot: '', snapshotThroughSeq: 0 });
    await flush();

    const item1 = poolItem(harness, 's1');
    const addon1 = item1.webglAddon;
    assert.ok(addon1);
    assert.ok(addon1.linkLayerCanvas, 'link layer canvas precedes WebGL2 canvas in .xterm-screen');
    assert.strictEqual(item1.term.screenEl.children[0], addon1.linkLayerCanvas);
    assert.strictEqual(item1.term.screenEl.children[1], addon1.canvas);

    harness.setActiveId('s2');
    harness.emitSession({ sessions, activeSessionId: 's2', snapshot: '', snapshotThroughSeq: 0 });
    await flush();

    assert.strictEqual(addon1.disposed, true);
    assert.strictEqual(addon1.canvas?.loseContextCalled, true, 'must call WEBGL_lose_context on WebGL2 canvas, not stop at 2D link layer');
    assert.strictEqual(addon1.canvas?.width, 0);
    assert.strictEqual(addon1.canvas?.height, 0);
  });

  it('deduplicates updateTabActivityUi DOM writes across unchanged renderTabs calls', async () => {
    const harness = loadStandalone();
    await flush();

    const sessions = [
      { id: 's1', name: 'Active', state: 'running', buffer: '', snapshotThroughSeq: 0 },
      { id: 's2', name: 'Agent', state: 'running', buffer: '', snapshotThroughSeq: 0 },
    ];
    harness.setSessions(sessions);
    harness.setActiveId('s1');
    harness.emitSession({ sessions, activeSessionId: 's1', snapshot: '', snapshotThroughSeq: 0 });
    await flush();

    harness.emitData({ sessionId: 's2', data: 'Claude: streaming...\n', seq: 1, generation: 1 });
    await flush();

    const wrap = harness.tabsRoot.querySelector('.terminal-tab-wrap[data-session-id="s2"]');
    assert.ok(wrap);
    const iconEl = wrap.querySelector('.terminal-tab-icon');
    assert.ok(iconEl);

    let innerHtmlSets = 0;
    let currentHtml = iconEl.innerHTML;
    Object.defineProperty(iconEl, 'innerHTML', {
      configurable: true,
      get: () => currentHtml,
      set: (val: string) => {
        innerHtmlSets += 1;
        currentHtml = val;
      },
    });

    harness.renderTabs();
    harness.renderTabs();
    assert.strictEqual(innerHtmlSets, 0, 'unchanged activity state must not rewrite iconEl.innerHTML');

    // Transition to waiting state -> must update DOM once
    harness.emitData({ sessionId: 's2', data: '\x1b]777;antifan;wait=1\x07', seq: 2, generation: 1 });
    await flush();
    assert.strictEqual(innerHtmlSets, 1, 'state change updates iconEl.innerHTML once');
  });
});
