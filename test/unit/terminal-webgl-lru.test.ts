import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  DEFAULT_CONTEXT_LOSS_BACKOFF_MS,
  DEFAULT_MAX_CONTEXT_LOSS_RETRIES,
  DEFAULT_MAX_WEBGL_CONTEXTS,
  TerminalWebglLru,
  WEBGL_LOG_PREFIX,
  type WebglAddonLike,
} from '../../src/shared/terminal-webgl-lru';

interface FakeAddon extends WebglAddonLike {
  readonly seq: number;
  readonly paneId: string;
  disposed: boolean;
  triggerLoss: () => void;
}

interface ScheduledTimer {
  readonly id: number;
  readonly delayMs: number;
  readonly fn: () => void;
  cancelled: boolean;
}

function createFakeScheduler() {
  let nextId = 1;
  const timers: ScheduledTimer[] = [];
  return {
    timers,
    schedule(fn: () => void, delayMs: number): number {
      const id = nextId++;
      timers.push({ id, delayMs, fn, cancelled: false });
      return id;
    },
    cancel(handle: unknown): void {
      const timer = timers.find((entry) => entry.id === handle);
      if (timer) timer.cancelled = true;
    },
    activeDelays(): number[] {
      return timers.filter((entry) => !entry.cancelled).map((entry) => entry.delayMs);
    },
    runNext(): boolean {
      const next = timers.find((entry) => !entry.cancelled);
      if (!next) return false;
      next.cancelled = true;
      next.fn();
      return true;
    },
  };
}

function resolveRepoRoot(): string {
  let dir = __dirname;
  for (let depth = 0; depth < 8; depth += 1) {
    if (!dir.split(/[/\\]/).includes('.compiled') && !dir.split(/[/\\]/).includes('.kz-build')) {
      if (fs.existsSync(path.join(dir, 'src', 'renderer', 'standalone.html'))) return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.resolve(__dirname, '..', '..', '..');
}

describe('TerminalWebglLru', () => {
  it('exposes the expected defaults (N=8, maxRetries=3, backoff=250ms)', () => {
    const lru = new TerminalWebglLru();
    assert.strictEqual(DEFAULT_MAX_WEBGL_CONTEXTS, 8);
    assert.strictEqual(DEFAULT_MAX_CONTEXT_LOSS_RETRIES, 3);
    assert.strictEqual(DEFAULT_CONTEXT_LOSS_BACKOFF_MS, 250);
    assert.strictEqual(WEBGL_LOG_PREFIX, '[terminal-webgl]');
    assert.strictEqual(lru.maxContexts, 8);
    assert.strictEqual(lru.maxRetries, 3);
    assert.strictEqual(lru.baseBackoffMs, 250);
    assert.strictEqual(lru.backoffDelayMs(1), 250);
    assert.strictEqual(lru.backoffDelayMs(2), 500);
    assert.strictEqual(lru.backoffDelayMs(3), 1000);
  });

  it('keeps up to 8 recent panes warm across hides and reuses existing addons', () => {
    const lru = new TerminalWebglLru<FakeAddon>();
    let seq = 0;
    const createdByPane = new Map<string, FakeAddon[]>();
    const currentByPane = new Map<string, FakeAddon | null>();

    const makeAdapter = (paneId: string) => ({
      attach: (onLoss: (addon: FakeAddon) => void): FakeAddon => {
        const addon: FakeAddon = {
          seq: ++seq,
          paneId,
          disposed: false,
          dispose() {
            this.disposed = true;
          },
          triggerLoss: () => onLoss(addon),
        };
        const list = createdByPane.get(paneId) ?? [];
        list.push(addon);
        createdByPane.set(paneId, list);
        return addon;
      },
      onAddonChange: (addon: FakeAddon | null) => {
        currentByPane.set(paneId, addon);
      },
    });

    for (let i = 1; i <= 8; i += 1) {
      const id = `p-${i}`;
      if (i > 1) lru.markHidden(`p-${i - 1}`);
      lru.acquire(id, makeAdapter(id));
    }

    assert.strictEqual(lru.size, 8);
    assert.deepStrictEqual(lru.getLiveIds(), ['p-1', 'p-2', 'p-3', 'p-4', 'p-5', 'p-6', 'p-7', 'p-8']);

    // Switch back to p-1: must reuse its warm WebGL addon and move it to MRU.
    lru.markHidden('p-8');
    const firstAddon = createdByPane.get('p-1')?.[0];
    assert.ok(firstAddon);
    const reused = lru.acquire('p-1', makeAdapter('p-1'));
    assert.strictEqual(reused, firstAddon);
    assert.strictEqual(firstAddon.disposed, false);
    assert.strictEqual(createdByPane.get('p-1')?.length, 1);
    assert.deepStrictEqual(lru.getLiveIds(), ['p-2', 'p-3', 'p-4', 'p-5', 'p-6', 'p-7', 'p-8', 'p-1']);
    assert.strictEqual(currentByPane.get('p-2')?.disposed, false);
  });

  it('evicts the oldest unused pane on the 9th pane and rebuilds it when revisited', () => {
    const lru = new TerminalWebglLru<FakeAddon>();
    let seq = 0;
    const created: FakeAddon[] = [];
    const currentByPane = new Map<string, FakeAddon | null>();

    const makeAdapter = (paneId: string) => ({
      attach: (onLoss: (addon: FakeAddon) => void): FakeAddon => {
        const addon: FakeAddon = {
          seq: ++seq,
          paneId,
          disposed: false,
          dispose() {
            this.disposed = true;
          },
          triggerLoss: () => onLoss(addon),
        };
        created.push(addon);
        return addon;
      },
      onAddonChange: (addon: FakeAddon | null) => {
        currentByPane.set(paneId, addon);
      },
    });

    for (let i = 1; i <= 8; i += 1) {
      if (i > 1) lru.markHidden(`p-${i - 1}`);
      lru.acquire(`p-${i}`, makeAdapter(`p-${i}`));
    }

    // Touch p-1 so p-2 becomes the oldest hidden candidate.
    lru.markHidden('p-8');
    lru.acquire('p-1', makeAdapter('p-1'));
    lru.markHidden('p-1');

    // Acquiring p-9 must evict p-2 (oldest) while keeping p-1 and p-3..p-8.
    const addon9 = lru.acquire('p-9', makeAdapter('p-9'));
    assert.ok(addon9);
    assert.strictEqual(lru.size, 8);
    assert.strictEqual(lru.has('p-2'), false);
    assert.strictEqual(currentByPane.get('p-2'), null);
    assert.strictEqual(created[1]?.disposed, true, 'evicted pane addon must be disposed');
    assert.strictEqual(created[0]?.disposed, false, 'recently touched p-1 must stay warm');

    // Revisiting evicted p-2 attaches a fresh addon and evicts p-3 (now oldest).
    lru.markHidden('p-9');
    const rebuilt2 = lru.acquire('p-2', makeAdapter('p-2'));
    assert.ok(rebuilt2);
    assert.notStrictEqual(rebuilt2, created[1]);
    assert.strictEqual(lru.size, 8);
    assert.strictEqual(lru.has('p-3'), false);
    assert.strictEqual(created[2]?.disposed, true);
  });

  it('prefers evicting hidden panes before currently visible panes', () => {
    const lru = new TerminalWebglLru<FakeAddon>({ maxContexts: 3 });
    const currentByPane = new Map<string, FakeAddon | null>();
    let seq = 0;

    const makeAdapter = (paneId: string) => ({
      attach: (onLoss: (addon: FakeAddon) => void): FakeAddon => {
        const addon: FakeAddon = {
          seq: ++seq,
          paneId,
          disposed: false,
          dispose() {
            this.disposed = true;
          },
          triggerLoss: () => onLoss(addon),
        };
        return addon;
      },
      onAddonChange: (addon: FakeAddon | null) => {
        currentByPane.set(paneId, addon);
      },
    });

    // p-main is visible first, p-h1 and p-h2 become hidden, then p-main is visible again,
    // wait: keep p-main older in liveOrder than p-h1 by hiding p-h1 and p-h2 after p-main.
    lru.acquire('p-main', makeAdapter('p-main'));
    lru.acquire('p-h1', makeAdapter('p-h1'));
    lru.markHidden('p-h1');
    lru.acquire('p-h2', makeAdapter('p-h2'));
    lru.markHidden('p-h2');

    // Opening a visible split pane when p-main is still visible must evict p-h1 (hidden), not p-main.
    lru.acquire('split:s-1', makeAdapter('split:s-1'));
    assert.strictEqual(lru.has('p-main'), true);
    assert.strictEqual(lru.has('split:s-1'), true);
    assert.strictEqual(lru.has('p-h1'), false);
    assert.strictEqual(currentByPane.get('p-h1'), null);

    // If every remaining pane is visible, the oldest visible sibling is evicted to stay within maxContexts.
    lru.acquire('p-h2', makeAdapter('p-h2')); // reuse p-h2 as visible -> all 3 live panes are visible
    lru.acquire('split:s-2', makeAdapter('split:s-2')); // 4th pane must evict oldest visible (p-main)
    assert.strictEqual(lru.size, 3);
    assert.strictEqual(lru.has('p-main'), false);
    assert.strictEqual(lru.has('split:s-2'), true);
  });

  it('logs [terminal-webgl] on context loss, retries up to 3 times with backoff, and falls back to DOM on the 4th loss', () => {
    const warnings: string[] = [];
    const scheduler = createFakeScheduler();
    const lru = new TerminalWebglLru<FakeAddon>({
      warn: (msg) => warnings.push(msg),
      schedule: scheduler.schedule,
      cancel: scheduler.cancel,
    });

    let seq = 0;
    let attachCalls = 0;
    const addons: FakeAddon[] = [];
    let currentAddon: FakeAddon | null = null;
    const adapter = {
      attach: (onLoss: (addon: FakeAddon) => void): FakeAddon => {
        attachCalls += 1;
        const addon: FakeAddon = {
          seq: ++seq,
          paneId: 'p-1',
          disposed: false,
          dispose() {
            this.disposed = true;
          },
          triggerLoss: () => onLoss(addon),
        };
        addons.push(addon);
        return addon;
      },
      onAddonChange: (addon: FakeAddon | null) => {
        currentAddon = addon;
      },
    };

    const initial = lru.acquire('p-1', adapter);
    assert.strictEqual(initial, addons[0]);
    assert.strictEqual(attachCalls, 1);

    // Loss 1 -> retry 1/3 at 250ms
    addons[0]?.triggerLoss();
    assert.strictEqual(addons[0]?.disposed, true);
    assert.strictEqual(currentAddon, null);
    assert.strictEqual(lru.isPendingRetry('p-1'), true);
    assert.strictEqual(warnings.length, 1);
    assert.ok(warnings[0]?.startsWith(WEBGL_LOG_PREFIX));
    assert.deepStrictEqual(scheduler.timers.map((t) => t.delayMs), [250]);

    // While waiting for backoff, repeated acquire() must not bypass backoff.
    assert.strictEqual(lru.acquire('p-1', adapter), null);
    assert.strictEqual(attachCalls, 1);

    assert.strictEqual(scheduler.runNext(), true);
    assert.strictEqual(attachCalls, 2);
    assert.strictEqual(currentAddon, addons[1]);

    // Loss 2 -> retry 2/3 at 500ms
    addons[1]?.triggerLoss();
    assert.deepStrictEqual(scheduler.timers.map((t) => t.delayMs), [250, 500]);
    assert.strictEqual(scheduler.runNext(), true);
    assert.strictEqual(attachCalls, 3);
    assert.strictEqual(currentAddon, addons[2]);

    // Loss 3 -> retry 3/3 at 1000ms
    addons[2]?.triggerLoss();
    assert.deepStrictEqual(scheduler.timers.map((t) => t.delayMs), [250, 500, 1000]);
    assert.strictEqual(scheduler.runNext(), true);
    assert.strictEqual(attachCalls, 4);
    assert.strictEqual(currentAddon, addons[3]);

    // Loss 4 -> exceeded 3 retries -> permanent DOM fallback
    addons[3]?.triggerLoss();
    assert.strictEqual(addons[3]?.disposed, true);
    assert.strictEqual(currentAddon, null);
    assert.strictEqual(lru.isDomFallback('p-1'), true);
    assert.strictEqual(lru.isPendingRetry('p-1'), false);
    assert.strictEqual(scheduler.timers.length, 3);
    assert.strictEqual(warnings.length, 4);
    assert.ok(warnings[3]?.startsWith(WEBGL_LOG_PREFIX));
    assert.match(warnings[3] ?? '', /DOM/i);

    // Subsequent acquires keep the pane on DOM without attempting WebGL again.
    assert.strictEqual(lru.acquire('p-1', adapter), null);
    assert.strictEqual(attachCalls, 4);
  });

  it('retries 3 times with backoff when reattach throws and recovers when a retry succeeds', () => {
    const warnings: string[] = [];
    const scheduler = createFakeScheduler();
    const lru = new TerminalWebglLru<FakeAddon>({
      warn: (msg) => warnings.push(msg),
      schedule: scheduler.schedule,
      cancel: scheduler.cancel,
    });

    let seq = 0;
    let shouldFail = false;
    let currentAddon: FakeAddon | null = null;
    const makeAddon = (onLoss: (addon: FakeAddon) => void): FakeAddon => ({
      seq: ++seq,
      paneId: 'p-1',
      disposed: false,
      dispose() {
        this.disposed = true;
      },
      triggerLoss: () => onLoss(undefined as never),
    });

    const adapter = {
      attach: (onLoss: (addon: FakeAddon) => void): FakeAddon => {
        if (shouldFail) throw new Error('gpu-context-unavailable');
        const addon: FakeAddon = {
          seq: ++seq,
          paneId: 'p-1',
          disposed: false,
          dispose() {
            this.disposed = true;
          },
          triggerLoss: () => onLoss(addon),
        };
        return addon;
      },
      onAddonChange: (addon: FakeAddon | null) => {
        currentAddon = addon;
      },
    };
    void makeAddon;

    const first = lru.acquire('p-1', adapter);
    assert.ok(first);
    shouldFail = true;
    first.triggerLoss();
    assert.deepStrictEqual(scheduler.timers.map((t) => t.delayMs), [250]);

    // Retry 1 fails -> schedules 2/3 at 500ms.
    assert.strictEqual(scheduler.runNext(), true);
    assert.deepStrictEqual(scheduler.timers.map((t) => t.delayMs), [250, 500]);
    assert.strictEqual(lru.isDomFallback('p-1'), false);

    // Retry 2 succeeds -> WebGL restored.
    shouldFail = false;
    assert.strictEqual(scheduler.runNext(), true);
    assert.ok(currentAddon !== null);
    assert.strictEqual(lru.isDomFallback('p-1'), false);
    assert.strictEqual(lru.isPendingRetry('p-1'), false);

    // Trigger another loss with permanently failing attach -> retry 3/3 at 1000ms then DOM fallback.
    shouldFail = true;
    (currentAddon as FakeAddon).triggerLoss();
    assert.deepStrictEqual(scheduler.timers.map((t) => t.delayMs), [250, 500, 1000]);
    assert.strictEqual(scheduler.runNext(), true);
    assert.strictEqual(lru.isDomFallback('p-1'), true);
    assert.strictEqual(currentAddon, null);
    assert.ok(warnings.every((msg) => msg.startsWith(WEBGL_LOG_PREFIX)));
    assert.match(warnings[warnings.length - 1] ?? '', /DOM/i);
  });

  it('does not schedule retries for hidden context loss and cancels pending timers on hide or release', () => {
    const warnings: string[] = [];
    const scheduler = createFakeScheduler();
    const lru = new TerminalWebglLru<FakeAddon>({
      warn: (msg) => warnings.push(msg),
      schedule: scheduler.schedule,
      cancel: scheduler.cancel,
    });

    let seq = 0;
    const makeAdapter = (paneId: string) => ({
      attach: (onLoss: (addon: FakeAddon) => void): FakeAddon => {
        const addon: FakeAddon = {
          seq: ++seq,
          paneId,
          disposed: false,
          dispose() {
            this.disposed = true;
          },
          triggerLoss: () => onLoss(addon),
        };
        return addon;
      },
    });

    // Hidden pane context loss: warn once, no timer, no retry count consumed, reattaches when shown.
    const hiddenAddon = lru.acquire('hidden-p', makeAdapter('hidden-p'));
    assert.ok(hiddenAddon);
    lru.markHidden('hidden-p');
    hiddenAddon.triggerLoss();
    assert.strictEqual(hiddenAddon.disposed, true);
    assert.strictEqual(lru.has('hidden-p'), false);
    assert.strictEqual(lru.getRetryCount('hidden-p'), 0);
    assert.strictEqual(scheduler.timers.length, 0);
    assert.strictEqual(warnings.length, 1);
    assert.ok(warnings[0]?.startsWith(WEBGL_LOG_PREFIX));

    const reattached = lru.acquire('hidden-p', makeAdapter('hidden-p'));
    assert.ok(reattached);
    assert.notStrictEqual(reattached, hiddenAddon);

    // Visible pane loses context -> pending timer cancelled by markHidden.
    reattached.triggerLoss();
    assert.strictEqual(scheduler.activeDelays().length, 1);
    lru.markHidden('hidden-p');
    assert.strictEqual(scheduler.activeDelays().length, 0);
    assert.strictEqual(lru.isPendingRetry('hidden-p'), false);

    // Release clears pending timer and resets state for a future pane with the same id.
    const third = lru.acquire('hidden-p', makeAdapter('hidden-p'));
    assert.ok(third);
    third.triggerLoss();
    assert.strictEqual(scheduler.activeDelays().length, 1);
    assert.strictEqual(lru.release('hidden-p'), true);
    assert.strictEqual(scheduler.activeDelays().length, 0);
    assert.strictEqual(lru.getRetryCount('hidden-p'), 0);
    assert.strictEqual(lru.isDomFallback('hidden-p'), false);
  });

  it('ignores stale onContextLoss notifications and handles synchronous loss inside attach', () => {
    const warnings: string[] = [];
    const scheduler = createFakeScheduler();
    const lru = new TerminalWebglLru<FakeAddon>({
      maxContexts: 1,
      warn: (msg) => warnings.push(msg),
      schedule: scheduler.schedule,
      cancel: scheduler.cancel,
    });

    let seq = 0;
    const makeAdapter = (paneId: string, syncLoss = false) => ({
      attach: (onLoss: (addon: FakeAddon) => void): FakeAddon => {
        const addon: FakeAddon = {
          seq: ++seq,
          paneId,
          disposed: false,
          dispose() {
            this.disposed = true;
          },
          triggerLoss: () => onLoss(addon),
        };
        if (syncLoss) onLoss(addon);
        return addon;
      },
    });

    const p1 = lru.acquire('p-1', makeAdapter('p-1'));
    assert.ok(p1);
    lru.markHidden('p-1');
    const p2 = lru.acquire('p-2', makeAdapter('p-2'));
    assert.ok(p2);
    assert.strictEqual(p1.disposed, true);

    // Stale loss after p-1 was evicted must do nothing.
    p1.triggerLoss();
    assert.strictEqual(warnings.length, 0);
    assert.strictEqual(scheduler.timers.length, 0);

    // Synchronous context loss inside attach() disposes and schedules retry.
    const p3 = lru.acquire('p-3', makeAdapter('p-3', true));
    assert.strictEqual(p3, null);
    assert.strictEqual(warnings.length, 1);
    assert.ok(warnings[0]?.startsWith(WEBGL_LOG_PREFIX));
    assert.deepStrictEqual(scheduler.activeDelays(), [250]);
    lru.disposeAll();
  });

  it('falls back to DOM and logs once when initial attach throws', () => {
    const warnings: string[] = [];
    const lru = new TerminalWebglLru<FakeAddon>({
      warn: (msg) => warnings.push(msg),
    });

    let attempts = 0;
    const adapter = {
      attach: (): FakeAddon => {
        attempts += 1;
        throw new Error('webgl-disabled');
      },
    };

    assert.strictEqual(lru.acquire('p-err', adapter), null);
    assert.strictEqual(lru.isDomFallback('p-err'), true);
    assert.strictEqual(warnings.length, 1);
    assert.ok(warnings[0]?.startsWith(WEBGL_LOG_PREFIX));

    assert.strictEqual(lru.acquire('p-err', adapter), null);
    assert.strictEqual(attempts, 1);
    assert.strictEqual(warnings.length, 1);
  });

  it('trimTo shrinks live contexts under memory pressure, evicting hidden panes before visible ones', () => {
    const lru = new TerminalWebglLru<FakeAddon>({ maxContexts: 6 });
    let seq = 0;
    const addons = new Map<string, FakeAddon>();
    const makeAdapter = (paneId: string) => ({
      attach: (onLoss: (addon: FakeAddon) => void): FakeAddon => {
        const addon: FakeAddon = {
          seq: ++seq,
          paneId,
          disposed: false,
          dispose() {
            this.disposed = true;
          },
          triggerLoss: () => onLoss(addon),
        };
        addons.set(paneId, addon);
        return addon;
      },
    });

    lru.acquire('v-1', makeAdapter('v-1'));
    lru.acquire('h-1', makeAdapter('h-1'));
    lru.markHidden('h-1');
    lru.acquire('h-2', makeAdapter('h-2'));
    lru.markHidden('h-2');
    lru.acquire('v-2', makeAdapter('v-2'));

    assert.strictEqual(lru.size, 4);
    const evicted = lru.trimTo(2);
    assert.strictEqual(evicted, 2);
    assert.strictEqual(lru.size, 2);
    assert.strictEqual(lru.has('v-1'), true);
    assert.strictEqual(lru.has('v-2'), true);
    assert.strictEqual(addons.get('h-1')?.disposed, true);
    assert.strictEqual(addons.get('h-2')?.disposed, true);
    lru.disposeAll();
  });

  it('wires terminal-webgl-lru.js into standalone.html and generated-renderer-assets.cjs', () => {
    const repoRoot = resolveRepoRoot();
    const html = fs.readFileSync(path.join(repoRoot, 'src', 'renderer', 'standalone.html'), 'utf8');
    const lruScriptIdx = html.indexOf("'terminal-webgl-lru.js'");
    const standaloneIdx = html.indexOf("'standalone.js'");
    assert.ok(lruScriptIdx !== -1, 'standalone.html must load terminal-webgl-lru.js');
    assert.ok(lruScriptIdx < standaloneIdx, 'terminal-webgl-lru.js must load before standalone.js');

    const generatedAssets = require(path.join(repoRoot, 'scripts', 'lib', 'generated-renderer-assets.cjs')) as Array<{
      file: string;
      globals: string[];
      scoped?: boolean;
    }>;
    const entry = generatedAssets.find((item) => item.file === 'terminal-webgl-lru.js');
    assert.ok(entry, 'generated-renderer-assets.cjs must list terminal-webgl-lru.js');
    assert.deepStrictEqual(entry.globals, ['TerminalWebglLru']);
    assert.strictEqual(entry.scoped, true);
  });
});
