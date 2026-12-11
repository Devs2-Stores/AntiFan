/**
 * Renderer integration proof for the WebGL LRU lifecycle (`standalone.js`).
 *
 * Loads the real shipped `src/renderer/standalone.js` (and `terminal-webgl-lru.js`)
 * into the shared vm harness with a stubbed `WebglAddon` constructor so we verify:
 * 1. Switching across <= 8 tabs keeps their WebGL addons warm and reuses instances.
 * 2. Opening a 9th tab evicts only the oldest hidden tab and disposes its addon.
 * 3. Split panes share the same N=8 LRU budget without evicting the visible main pane,
 *    and closing splits / closing or sleeping main tabs releases their WebGL slots.
 * 4. Context loss logs `[terminal-webgl]` warnings, retries up to 3 times with backoff,
 *    and falls back to DOM on the 4th loss.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { loadStandalone, type StandaloneHarness } from './standalone-harness';

interface FakeWebglInstance {
  readonly id: number;
  disposed: boolean;
  disposeCount: number;
  dispose: () => void;
  onContextLoss: (cb: () => void) => { dispose: () => void };
  fireContextLoss: () => void;
}

function createFakeWebglClass() {
  const instances: FakeWebglInstance[] = [];
  class FakeWebglAddon implements FakeWebglInstance {
    public readonly id = instances.length + 1;
    public disposed = false;
    public disposeCount = 0;
    private lossHandler: (() => void) | null = null;

    constructor() {
      instances.push(this);
    }

    public onContextLoss(cb: () => void): { dispose: () => void } {
      this.lossHandler = cb;
      return {
        dispose: () => {
          if (this.lossHandler === cb) this.lossHandler = null;
        },
      };
    }

    public dispose(): void {
      this.disposed = true;
      this.disposeCount += 1;
    }

    public fireContextLoss(): void {
      this.lossHandler?.();
    }
  }
  return { WebglAddon: FakeWebglAddon, instances };
}

const flush = async (times = 4): Promise<void> => {
  for (let i = 0; i < times; i += 1) {
    const { promise, resolve } = Promise.withResolvers<void>();
    setImmediate(resolve);
    await promise;
  }
};

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

function makeSession(id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    name: id,
    state: 'running',
    buffer: '',
    snapshotThroughSeq: 1,
    ...extra,
  };
}

function getPoolAddon(harness: StandaloneHarness, sessionId: string): FakeWebglInstance | null {
  return harness.read<FakeWebglInstance | null>(`rawTerminalPool.get(${JSON.stringify(sessionId)})?.webglAddon ?? null`);
}

function getSplitAddon(harness: StandaloneHarness, sessionId: string): FakeWebglInstance | null {
  return harness.read<FakeWebglInstance | null>(`splitPanes.get(${JSON.stringify(sessionId)})?.webglAddon ?? null`);
}

function countLivePoolAddons(harness: StandaloneHarness): number {
  return harness.read<number>(
    `Array.from(rawTerminalPool.values()).filter((p) => p.webglAddon !== null).length`
  );
}

describe('Renderer WebGL LRU integration', () => {
  it('keeps 8 recent tabs warm across switches and evicts only the oldest on the 9th tab', async () => {
    const fakeWebgl = createFakeWebglClass();
    const harness = loadStandalone({ webglAddon: { WebglAddon: fakeWebgl.WebglAddon } });
    await flush();

    const sessions = Array.from({ length: 9 }, (_v, idx) => makeSession(`s-${idx + 1}`));
    harness.setSessions(sessions);

    // Visit tabs s-1 .. s-8 one by one.
    for (let i = 1; i <= 8; i += 1) {
      const id = `s-${i}`;
      harness.setActiveId(id);
      harness.emitSession({ sessions, activeSessionId: id });
      await flush();
    }

    assert.strictEqual(fakeWebgl.instances.length, 8, '8 tabs allocate 8 WebGL contexts');
    assert.strictEqual(countLivePoolAddons(harness), 8, 'all 8 tabs stay warm in the pool');
    for (const instance of fakeWebgl.instances) {
      assert.strictEqual(instance.disposed, false, 'none of the first 8 contexts are disposed');
    }

    // Switch back to s-1: must reuse its exact addon and make s-2 the oldest hidden tab.
    const s1Addon = getPoolAddon(harness, 's-1');
    const s2Addon = getPoolAddon(harness, 's-2');
    assert.ok(s1Addon && s2Addon);

    harness.setActiveId('s-1');
    harness.emitSession({ sessions, activeSessionId: 's-1' });
    await flush();
    assert.strictEqual(getPoolAddon(harness, 's-1'), s1Addon, 'returning to s-1 reuses its WebGL addon');
    assert.strictEqual(fakeWebgl.instances.length, 8, 'switching back within N=8 creates zero new contexts');

    // Switch to s-9: must evict s-2 (oldest), keep s-1, and stay at 8 live contexts.
    harness.setActiveId('s-9');
    harness.emitSession({ sessions, activeSessionId: 's-9' });
    await flush();

    assert.strictEqual(countLivePoolAddons(harness), 8, 'live contexts stay capped at 8');
    assert.strictEqual(s2Addon.disposed, true, 'oldest hidden tab (s-2) is disposed');
    assert.strictEqual(s2Addon.disposeCount, 1);
    assert.strictEqual(getPoolAddon(harness, 's-2'), null);
    assert.strictEqual(getPoolAddon(harness, 's-1'), s1Addon);
    assert.ok(getPoolAddon(harness, 's-9') !== null);
  });

  it('shares the N=8 LRU across split panes and releases slots on unmount, sleep, and close', async () => {
    const fakeWebgl = createFakeWebglClass();
    const harness = loadStandalone({ webglAddon: { WebglAddon: fakeWebgl.WebglAddon } });
    await flush();

    const baseSessions = Array.from({ length: 8 }, (_v, idx) => makeSession(`s-${idx + 1}`));
    harness.setSessions(baseSessions);
    for (let i = 1; i <= 8; i += 1) {
      const id = `s-${i}`;
      harness.setActiveId(id);
      harness.emitSession({ sessions: baseSessions, activeSessionId: id });
      await flush();
    }

    // s-8 is active, s-1 is oldest hidden. Mount a split pane on s-8.
    const s1Addon = getPoolAddon(harness, 's-1');
    const s8Addon = getPoolAddon(harness, 's-8');
    assert.ok(s1Addon && s8Addon);

    const sessionsWithSplit = [...baseSessions, makeSession('split-1', { splitOf: 's-8' })];
    harness.setSessions(sessionsWithSplit);
    harness.emitSession({ sessions: sessionsWithSplit, activeSessionId: 's-8' });
    await flush();

    const splitAddon = getSplitAddon(harness, 'split-1');
    assert.ok(splitAddon, 'split pane attaches a WebGL addon');
    assert.strictEqual(getPoolAddon(harness, 's-8'), s8Addon, 'visible main pane keeps its WebGL addon');
    assert.strictEqual(s1Addon.disposed, true, 'oldest hidden tab is evicted for the split pane');
    assert.strictEqual(harness.read<number>('terminalWebglLru.size'), 8);

    // Unmount split pane -> disposes split WebGL and frees its LRU slot.
    harness.unmountSplit('split-1');
    await flush();
    assert.strictEqual(splitAddon.disposed, true);
    assert.strictEqual(harness.read<number>('terminalWebglLru.size'), 7);

    // Put s-8 to sleep and close s-7 -> releaseTerminalPane frees both slots.
    const s7Addon = getPoolAddon(harness, 's-7');
    assert.ok(s7Addon);
    const updatedSessions = baseSessions
      .filter((s) => s.id !== 's-7')
      .map((s) => (s.id === 's-8' ? { ...s, state: 'sleeping' } : s));
    harness.setSessions(updatedSessions);
    harness.setActiveId('s-6');
    harness.emitSession({ sessions: updatedSessions, activeSessionId: 's-6' });
    await flush();

    assert.strictEqual(s8Addon.disposed, true, 'sleeping tab disposes its WebGL context');
    assert.strictEqual(s7Addon.disposed, true, 'closed tab disposes its WebGL context');
    assert.strictEqual(harness.read<number>('terminalWebglLru.size'), 5);
  });

  it('logs [terminal-webgl], retries context loss 3 times with backoff, and falls back to DOM on the 4th loss', async () => {
    const fakeWebgl = createFakeWebglClass();
    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map((a) => String(a)).join(' '));
    };

    try {
      const harness = loadStandalone({ webglAddon: { WebglAddon: fakeWebgl.WebglAddon } });
      await flush();

      const sessions = [makeSession('s-1')];
      harness.setSessions(sessions);
      harness.setActiveId('s-1');
      harness.emitSession({ sessions, activeSessionId: 's-1' });
      await flush();

      const a1 = getPoolAddon(harness, 's-1');
      assert.ok(a1);

      // Loss 1 -> retry 1 (250ms)
      a1.fireContextLoss();
      assert.strictEqual(a1.disposed, true);
      assert.strictEqual(getPoolAddon(harness, 's-1'), null);
      await waitFor(() => fakeWebgl.instances.length === 2);
      const a2 = getPoolAddon(harness, 's-1');
      assert.ok(a2 && a2 !== a1);

      // Loss 2 -> retry 2 (500ms)
      a2.fireContextLoss();
      await waitFor(() => fakeWebgl.instances.length === 3);
      const a3 = getPoolAddon(harness, 's-1');
      assert.ok(a3 && a3 !== a2);

      // Loss 3 -> retry 3 (1000ms)
      a3.fireContextLoss();
      await waitFor(() => fakeWebgl.instances.length === 4);
      const a4 = getPoolAddon(harness, 's-1');
      assert.ok(a4 && a4 !== a3);

      // Loss 4 -> exceeded 3 retries -> DOM fallback
      a4.fireContextLoss();
      await flush();
      assert.strictEqual(a4.disposed, true);
      assert.strictEqual(getPoolAddon(harness, 's-1'), null);

      // Subsequent pool syncs must keep s-1 on DOM and not attach another WebGL context.
      harness.emitSession({ sessions, activeSessionId: 's-1' });
      await flush();
      assert.strictEqual(fakeWebgl.instances.length, 4);
      assert.strictEqual(getPoolAddon(harness, 's-1'), null);

      assert.strictEqual(warnings.length, 4);
      assert.ok(warnings.every((msg) => msg.includes('[terminal-webgl]')));
      assert.match(warnings[3] ?? '', /DOM/i);
    } finally {
      console.warn = origWarn;
    }
  });
});
