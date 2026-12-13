/**
 * Round 8 — Renderer Smoothness, Frame-Coalesced `renderTabs`, Input-Quiet Scheduler,
 * GPU/Heap Caps & CSS Polish regression suite.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { loadStandalone, RENDERER_DIR } from './standalone-harness';
import { TERMINAL_PANE_HOT_RETAIN_LIMIT } from '../../src/shared/terminal-pane-parking';

const flush = async (times = 3): Promise<void> => {
  for (let i = 0; i < times; i += 1) {
    const { promise, resolve } = Promise.withResolvers<void>();
    setImmediate(resolve);
    await promise;
  }
};

describe('R8 Renderer smoothness & coalescing', () => {
  it('batches persistTerminalTabPrefs echo into a single renderTabs() pass instead of 5-6x sync calls', async () => {
    const harness = loadStandalone({
      initialState: {
        terminalTabPrefs: { layout: 'horizontal', sidebarWidth: 220 },
      },
    });
    await flush();

    harness.setSessions([
      { id: 't1', name: 'T1', state: 'running', category: 'Work' },
      { id: 't2', name: 'T2', state: 'running', category: 'Ops' },
    ]);
    harness.setActiveId('t1');
    harness.renderTabs();

    harness.api.setTerminalTabPrefs = async () => ({
      layout: 'sidebar',
      sidebarWidth: 260,
      collapsedCategories: ['Ops'],
      categories: ['Work', 'Ops'],
      categoryColors: { Work: '#38bdf8' },
      starredCategories: ['Work'],
      projectOrder: ['p1', 'p2'],
    });

    const before = harness.read<number>('renderTabsCallCount');
    harness.read<() => void>('persistTerminalTabPrefs')();
    await flush();
    const after = harness.read<number>('renderTabsCallCount');

    assert.strictEqual(after - before, 1, 'full prefs echo including layout flip must repaint exactly once');

    // A plain width echo with no layout flip and no array fields triggers 0 repaints.
    harness.api.setTerminalTabPrefs = async () => ({
      layout: 'sidebar',
      sidebarWidth: 280,
    });
    const beforeWidthOnly = harness.read<number>('renderTabsCallCount');
    harness.read<() => void>('persistTerminalTabPrefs')();
    await flush();
    const afterWidthOnly = harness.read<number>('renderTabsCallCount');

    assert.strictEqual(afterWidthOnly - beforeWidthOnly, 0, 'width-only echo must not repaint tabs');
  });

  it('coalesces burst scheduleRenderTabs() calls into 1 paint per animation frame and cancels on sync renderTabs()', async () => {
    const harness = loadStandalone();
    await flush();

    harness.setSessions([{ id: 's1', name: 'S1', state: 'running' }]);
    harness.setActiveId('s1');
    harness.renderTabs();

    // Install a deterministic rAF queue inside the vm realm to observe exact coalescing.
    harness.assign(`
      globalThis.__r8RafQueue = [];
      globalThis.__r8RafNextId = 1;
      globalThis.__r8CancelledIds = [];
      requestAnimationFrame = (cb) => {
        const id = globalThis.__r8RafNextId++;
        globalThis.__r8RafQueue.push({ id, cb });
        return id;
      };
      cancelAnimationFrame = (id) => {
        globalThis.__r8CancelledIds.push(id);
        globalThis.__r8RafQueue = globalThis.__r8RafQueue.filter((item) => item.id !== id);
      };
      setRenderTabsCoalescingMode('raf');
    `);

    const before = harness.read<number>('renderTabsCallCount');
    for (let i = 0; i < 10; i += 1) {
      harness.read<() => boolean>('scheduleRenderTabs')();
    }
    assert.strictEqual(harness.read<number>('renderTabsCallCount'), before, 'burst calls wait for animation frame');
    assert.strictEqual(harness.read<number>('globalThis.__r8RafQueue.length'), 1, '10 calls enqueue only 1 rAF');

    // Flush the single animation frame.
    harness.assign(`
      const pending = globalThis.__r8RafQueue.splice(0);
      for (const item of pending) item.cb(Date.now());
    `);
    assert.strictEqual(harness.read<number>('renderTabsCallCount'), before + 1, 'single frame executes 1 renderTabs()');

    // A direct synchronous renderTabs() cancels any pending queued rAF frame.
    harness.read<() => boolean>('scheduleRenderTabs')();
    assert.strictEqual(harness.read<number>('globalThis.__r8RafQueue.length'), 1);
    harness.renderTabs();
    assert.strictEqual(harness.read<number>('globalThis.__r8RafQueue.length'), 0, 'sync renderTabs cancels queued rAF');
    assert.strictEqual(harness.read<number>('renderTabsCallCount'), before + 2);
  });

  it('skips redundant onTerminalSession tab repaints when projection fingerprint is unchanged', async () => {
    const harness = loadStandalone();
    await flush();

    const makePayload = (extra: Record<string, unknown> = {}) => ({
      activeSessionId: 's1',
      sessions: [
        { id: 's1', name: 'One', state: 'running', buffer: 'chunk-a', ...extra },
        { id: 's2', name: 'Two', state: 'running', buffer: 'chunk-b' },
      ],
    });

    harness.emitSession(makePayload());
    const afterFirst = harness.read<number>('renderTabsCallCount');
    const skippedBefore = harness.read<number>('skippedRedundantTabRenders');

    // Identical projection (even with different volatile buffer text) must skip renderTabs().
    harness.emitSession(makePayload({ buffer: 'chunk-a-updated-output' }));
    harness.emitSession(makePayload({ buffer: 'chunk-a-more-output' }));
    assert.strictEqual(harness.read<number>('renderTabsCallCount'), afterFirst, 'duplicate session pushes skip renderTabs');
    assert.strictEqual(harness.read<number>('skippedRedundantTabRenders'), skippedBefore + 2);

    // A real visible change (name or state) must repaint.
    harness.emitSession(makePayload({ name: 'One Renamed' }));
    assert.strictEqual(harness.read<number>('renderTabsCallCount'), afterFirst + 1, 'changed session name triggers repaint');

    // Direct renderTabs() always force-renders regardless of fingerprint.
    harness.renderTabs();
    assert.strictEqual(harness.read<number>('renderTabsCallCount'), afterFirst + 2, 'direct renderTabs always paints');
  });

  it('defers background tasks during the ~180 ms input-quiet window and runs them once input settles', async () => {
    const harness = loadStandalone();
    await flush();

    assert.strictEqual(harness.read<number>('INPUT_QUIET_WINDOW_MS'), 180);

    // Record fresh user input via keydown and schedule a task with a short test quiet window.
    const now = Date.now();
    harness.read<(ts: number) => void>('markUserInputActivity')(now);
    const remaining = harness.read<(ts: number, quietMs?: number) => number>('getInputQuietRemainingMs')(now + 50, 180);
    assert.strictEqual(remaining, 130);

    let ranAt = 0;
    const startedAt = Date.now();
    harness.read<(ts: number) => void>('markUserInputActivity')(startedAt);
    const scheduleFn = harness.read<(task: () => void, opts?: { quietMs?: number; maxWaitMs?: number }) => () => void>('scheduleWhenInputQuiet');
    scheduleFn(() => { ranAt = Date.now(); }, { quietMs: 60, maxWaitMs: 400 });

    assert.strictEqual(ranAt, 0, 'task must not run synchronously while user input is active');
    await new Promise((resolve) => setTimeout(resolve, 110));
    assert.ok(ranAt > 0, 'task runs once the quiet window passes');
    assert.ok(ranAt - startedAt >= 45, `expected deferred execution after quiet window, got ${ranAt - startedAt}ms`);

    // Cancellation prevents execution.
    let cancelledRan = false;
    harness.read<(ts: number) => void>('markUserInputActivity')(Date.now());
    const cancel = scheduleFn(() => { cancelledRan = true; }, { quietMs: 40, maxWaitMs: 200 });
    cancel();
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.strictEqual(cancelledRan, false, 'cancelled quiet task must never run');
  });

  it('caps TerminalWebglLru at 4 contexts and TERMINAL_PANE_HOT_RETAIN_LIMIT at 4', async () => {
    const harness = loadStandalone();
    await flush();

    assert.strictEqual(harness.read<number>('terminalWebglLru.maxContexts'), 4);
    assert.strictEqual(TERMINAL_PANE_HOT_RETAIN_LIMIT, 4);
  });

  it('ships standalone.css with zero transition:all, safe contain rules, and no double focus ring on tab search', () => {
    const css = fs.readFileSync(path.join(RENDERER_DIR, 'standalone.css'), 'utf8');

    assert.strictEqual(/transition\s*:\s*all\b/i.test(css), false, 'standalone.css must contain zero transition: all rules');
    assert.ok(css.includes('contain: layout style;'), 'standalone.css must declare safe contain: layout style');
    assert.strictEqual(/backdrop-filter\s*:\s*blur\((?:6|8|12)px\)/i.test(css), false, 'heavy 6px/8px/12px backdrop-filter blurs should be lightened');

    const searchFocusMatch = /\.terminal-tab-search:focus-within\s*\{([^}]*)\}/m.exec(css);
    assert.ok(searchFocusMatch, '.terminal-tab-search:focus-within rule should exist');
    assert.strictEqual(/box-shadow\s*:/i.test(searchFocusMatch[1] ?? ''), false, 'tab search focus-within must not draw a double box-shadow focus ring');
  });
});
