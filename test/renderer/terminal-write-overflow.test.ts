import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vm from 'node:vm';
import {
  TerminalWriteDispatcher,
  MAX_SLICE_WRITE_CHARS,
  DEFAULT_FRAME_BUDGET_MS,
  DEFAULT_MAX_QUEUE_CHARS,
} from '../../src/shared/terminal-write-dispatcher';
import {
  createViewState,
  FakeTerm,
  loadStandalone,
  RENDERER_DIR,
  type StandaloneHarness,
} from './standalone-harness';

const flush = async (): Promise<void> => {
  for (let i = 0; i < 4; i += 1) {
    const { promise, resolve } = Promise.withResolvers<void>();
    setImmediate(resolve);
    await promise;
  }
};

interface PaneViewState {
  id: string;
  isSplitPane?: boolean;
  term: FakeTerm;
  paneEl: { querySelector: (selector: string) => unknown };
  liveQueue: unknown[];
  syncState: string;
  lastRenderedSeq: number;
  pendingWriteAckSeq: number;
  lastAckedSeq: number;
  degradedCount: number;
  sessionGeneration: number;
  hydrationEpoch: number;
  activeHydratingEpoch: number | null;
}

class FirstWriteHoldTerm extends FakeTerm {
  public holdFirstWrite = true;
  public heldCallback: (() => void) | null = null;

  public override write(data: string, callback?: () => void): void {
    this.writes.push(data);
    if (this.holdFirstWrite) {
      this.holdFirstWrite = false;
      this.heldCallback = callback ?? null;
      return;
    }
    callback?.();
  }
}

const MANAGER_STATE = {
  projectWindow: { owner: { kind: 'unassigned' }, title: 'Unassigned' },
  terminalTabPrefs: { layout: 'sidebar', sidebarWidth: 240 },
};

async function loadRendererWithCappedDispatcher(maxQueueChars = 1024): Promise<StandaloneHarness> {
  const harness = loadStandalone({ initialState: MANAGER_STATE });
  await flush();
  const win = harness.read<Record<string, unknown>>('window');
  win.globalTerminalWriteDispatcher = new TerminalWriteDispatcher({
    maxQueueChars,
    now: () => 0,
  });
  return harness;
}

describe('Terminal write queue overflow wiring in standalone.js', () => {
  it('triggers full resync when main terminal pane writeQueue exceeds maxQueueChars', async () => {
    const harness = await loadRendererWithCappedDispatcher(1024);
    const processChunk = harness.processIncomingChunk as unknown as (
      viewState: PaneViewState,
      chunk: { seq: number; generation: number; data: string },
      isSplit: boolean,
    ) => Promise<void>;

    const term = new FirstWriteHoldTerm();
    const viewState = createViewState({ id: 's-main-overflow', term }) as unknown as PaneViewState;

    let fullBufferCalls = 0;
    harness.api.getFullBuffer = async (sid: string) => {
      fullBufferCalls += 1;
      assert.strictEqual(sid, 's-main-overflow');
      return {
        buffer: 'resynced-main-snapshot',
        snapshotThroughSeq: 50,
      };
    };

    await processChunk(viewState, { seq: 1, generation: 1, data: 'init-in-flight' }, false);
    assert.ok(term.heldCallback, 'first write must remain in-flight to exercise queue cap');

    await processChunk(viewState, { seq: 2, generation: 1, data: 'Q'.repeat(1024) }, false);
    assert.strictEqual(fullBufferCalls, 0);

    // Next contiguous chunk pushes queued chars above 1024 -> overflow -> degradePane -> forceResyncPane
    await processChunk(viewState, { seq: 3, generation: 1, data: 'X'.repeat(100) }, false);
    await flush();

    assert.strictEqual(fullBufferCalls, 1);
    assert.strictEqual(term.resetCount, 1);
    assert.ok(term.writes.includes('resynced-main-snapshot'));
    assert.strictEqual(viewState.syncState, 'READY');
    assert.strictEqual(viewState.lastRenderedSeq, 50);
    assert.ok(viewState.degradedCount >= 1);
  });

  it('triggers full resync when split terminal pane writeQueue exceeds maxQueueChars', async () => {
    const harness = await loadRendererWithCappedDispatcher(1024);
    const processChunk = harness.processIncomingChunk as unknown as (
      viewState: PaneViewState,
      chunk: { seq: number; generation: number; data: string },
      isSplit: boolean,
    ) => Promise<void>;

    const term = new FirstWriteHoldTerm();
    const viewState = createViewState({
      id: 's-split-overflow',
      isSplitPane: true,
      term,
    }) as unknown as PaneViewState;

    let fullBufferCalls = 0;
    harness.api.getFullBuffer = async (sid: string) => {
      fullBufferCalls += 1;
      assert.strictEqual(sid, 's-split-overflow');
      return {
        buffer: 'resynced-split-snapshot',
        snapshotThroughSeq: 88,
      };
    };

    await processChunk(viewState, { seq: 1, generation: 1, data: 'split-first' }, true);
    await processChunk(viewState, { seq: 2, generation: 1, data: 'S'.repeat(1024) }, true);
    await processChunk(viewState, { seq: 3, generation: 1, data: 'Y'.repeat(64) }, true);
    await flush();

    assert.strictEqual(fullBufferCalls, 1);
    assert.strictEqual(term.resetCount, 1);
    assert.ok(term.writes.includes('resynced-split-snapshot'));
    assert.strictEqual(viewState.syncState, 'READY');
    assert.strictEqual(viewState.lastRenderedSeq, 88);
  });

  it('rolls back seq, keeps DEGRADED banner, and blocks stale acks when overflow resync fails', async () => {
    const harness = await loadRendererWithCappedDispatcher(1024);
    const processChunk = harness.processIncomingChunk as unknown as (
      viewState: PaneViewState,
      chunk: { seq: number; generation: number; data: string },
      isSplit: boolean,
    ) => Promise<void>;

    const term = new FirstWriteHoldTerm();
    const viewState = createViewState({ id: 's-overflow-fail', term }) as unknown as PaneViewState;

    harness.api.getFullBuffer = async () => {
      throw new Error('DAEMON_UNAVAILABLE');
    };

    await processChunk(viewState, { seq: 1, generation: 1, data: 'first' }, false);
    await processChunk(viewState, { seq: 2, generation: 1, data: 'A'.repeat(1024) }, false);
    await processChunk(viewState, { seq: 3, generation: 1, data: 'Z'.repeat(32) }, false);
    await flush();

    assert.strictEqual(viewState.syncState, 'DEGRADED');
    assert.strictEqual(viewState.lastRenderedSeq, 2, 'dropped overflow chunk seq must not advance lastRenderedSeq');
    assert.strictEqual(viewState.pendingWriteAckSeq, 2);
    assert.ok(viewState.paneEl.querySelector('.terminal-degraded-banner'), 'degraded banner must render when resync fails');

    // Completing the cancelled pre-overflow write must not trigger onPostWrite/ack
    term.heldCallback?.();
    assert.strictEqual(viewState.lastAckedSeq, 0);
    assert.ok(!harness.apiCalls.includes('ackTerminalChunk'));
  });

  it('loads compiled src/renderer/terminal-write-dispatcher.js classic script and binds expected defaults', () => {
    const dispatcherScriptPath = path.join(RENDERER_DIR, 'terminal-write-dispatcher.js');
    const code = fs.readFileSync(dispatcherScriptPath, 'utf8');
    const windowStub: Record<string, unknown> = {};
    const context = vm.createContext({
      window: windowStub,
      setTimeout,
      clearTimeout,
      performance,
      MessageChannel,
      console,
    });

    vm.runInContext(code, context, { filename: 'terminal-write-dispatcher.js' });

    assert.strictEqual(typeof windowStub.TerminalWriteDispatcher, 'function');
    const instance = windowStub.globalTerminalWriteDispatcher as TerminalWriteDispatcher;
    assert.ok(instance);
    assert.strictEqual(instance.maxSliceChars, MAX_SLICE_WRITE_CHARS);
    assert.strictEqual(instance.maxFrameBytes, MAX_SLICE_WRITE_CHARS);
    assert.strictEqual(instance.frameBudgetMs, DEFAULT_FRAME_BUDGET_MS);
    assert.strictEqual(instance.maxQueueChars, DEFAULT_MAX_QUEUE_CHARS);
  });
});
