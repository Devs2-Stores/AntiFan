import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { FirstPartyNetworkTracker } from '../../src/main/browser/first-party-network-tracker';
import { NativeTabHost } from '../../src/main/browser/native-tab-host';
import { createBrowserSettlePredicates } from '../../src/main/verification/capture-settle';

describe('FirstPartyNetworkTracker & Settle Gate Invariants', () => {
  const contextUrl = 'https://mystore.haravan.com/products/test-product';

  it('correctly classifies first-party critical theme assets and rejects third-party analytics/beacons', () => {
    const tracker = new FirstPartyNetworkTracker();

    // First-party critical assets
    assert.equal(tracker.isFirstPartyCritical('https://mystore.haravan.com/theme.css', contextUrl, 'stylesheet'), true);
    assert.equal(tracker.isFirstPartyCritical('https://mystore.haravan.com/bundle.js', contextUrl, 'Script'), true);
    assert.equal(tracker.isFirstPartyCritical('https://mystore.haravan.com/fonts/inter.woff2', contextUrl, 'Font'), true);
    assert.equal(tracker.isFirstPartyCritical('https://mystore.haravan.com/products/test-product', contextUrl, 'mainFrame'), true);
    assert.equal(tracker.isFirstPartyCritical('https://theme.hstatic.net/1000/assets/style.css', contextUrl, 'stylesheet'), true);
    assert.equal(tracker.isFirstPartyCritical('https://bizweb.dktcdn.net/assets/app.js', contextUrl, 'script'), true);

    // Third-party beacons, analytics, non-critical resources
    assert.equal(tracker.isFirstPartyCritical('https://www.google-analytics.com/g/collect', contextUrl, 'fetch'), false);
    assert.equal(tracker.isFirstPartyCritical('https://connect.facebook.net/en_US/fbevents.js', contextUrl, 'script'), false);
    assert.equal(tracker.isFirstPartyCritical('https://mystore.haravan.com/hero.jpg', contextUrl, 'image'), false);
    assert.equal(tracker.isFirstPartyCritical('https://mystore.haravan.com/analytics/ping', contextUrl, 'ping'), false);
  });

  it('tracks inflight requests separately across tabs and pane keys', () => {
    const tracker = new FirstPartyNetworkTracker();

    tracker.onRequestStarted('tab-1', 'desktop', 101, 'https://mystore.haravan.com/theme.css', contextUrl, 'stylesheet');
    tracker.onRequestStarted('tab-1', 'mobile', 102, 'https://mystore.haravan.com/mobile.css', contextUrl, 'stylesheet');
    tracker.onRequestStarted('tab-2', 'desktop', 103, 'https://mystore.haravan.com/theme.css', contextUrl, 'stylesheet');

    assert.equal(tracker.getInflightCount('tab-1', 'desktop'), 1);
    assert.equal(tracker.getInflightCount('tab-1', 'mobile'), 1);
    assert.equal(tracker.getInflightCount('tab-2', 'desktop'), 1);

    tracker.onRequestFinished('tab-1', 'desktop', 101);
    assert.equal(tracker.getInflightCount('tab-1', 'desktop'), 0);
    assert.equal(tracker.getInflightCount('tab-1', 'mobile'), 1);

    tracker.resetInflight('tab-1', 'mobile');
    assert.equal(tracker.getInflightCount('tab-1', 'mobile'), 0);
  });

  it('delays quiescence until delayed first-party font completes', async () => {
    const tracker = new FirstPartyNetworkTracker();

    // Start a first-party font request
    const accepted = tracker.onRequestStarted(
      'tab-1',
      'desktop',
      'font-req-1',
      'https://mystore.haravan.com/fonts/custom.woff2',
      contextUrl,
      'font'
    );
    assert.equal(accepted, true);
    assert.equal(tracker.getInflightCount('tab-1', 'desktop'), 1);

    const quiescencePromise = tracker.awaitQuiescence('tab-1', 'desktop', { idleWindowMs: 50, maxCeilingMs: 1000 });

    let isSettled = false;
    quiescencePromise.then(() => {
      isSettled = true;
    });

    // While font is pending, quiescence must remain unresolved
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(isSettled, false, 'Quiescence must not resolve while first-party font is inflight');

    // Font completes
    tracker.onRequestFinished('tab-1', 'desktop', 'font-req-1');
    assert.equal(tracker.getInflightCount('tab-1', 'desktop'), 0);

    const result = await quiescencePromise;
    assert.equal(result.settled, true);
    assert.equal(result.timedOut, false);
    assert.ok(result.durationMs >= 100, `Duration ${result.durationMs}ms must reflect delayed font wait`);
  });

  it('does NOT block quiescence on never-ending third-party analytics beacons', async () => {
    const tracker = new FirstPartyNetworkTracker();

    // Third-party beacon starts (rejected from inflight tracking)
    const accepted = tracker.onRequestStarted(
      'tab-1',
      'desktop',
      'beacon-req-1',
      'https://analytics.google.com/collect?stream=neverending',
      contextUrl,
      'fetch'
    );
    assert.equal(accepted, false, 'Third-party beacon must not be accepted into first-party tracker');
    assert.equal(tracker.getInflightCount('tab-1', 'desktop'), 0);

    // Await quiescence with 50ms debounce
    const result = await tracker.awaitQuiescence('tab-1', 'desktop', { idleWindowMs: 50, maxCeilingMs: 1000 });
    assert.equal(result.settled, true);
    assert.equal(result.timedOut, false);
    assert.ok(result.durationMs < 200, 'Quiescence must settle promptly despite active third-party beacon');
  });

  it('enforces max ceiling timeout when first-party requests hang indefinitely', async () => {
    const tracker = new FirstPartyNetworkTracker();

    tracker.onRequestStarted(
      'tab-1',
      'desktop',
      'hung-req-1',
      'https://mystore.haravan.com/hung-theme.css',
      contextUrl,
      'stylesheet'
    );

    const result = await tracker.awaitQuiescence('tab-1', 'desktop', { idleWindowMs: 50, maxCeilingMs: 150 });
    assert.equal(result.settled, true);
    assert.equal(result.timedOut, true, 'Quiescence must time out on max ceiling when request hangs');
  });

  it('hooks CDP WebContents debugger Network events via ensureAttached exactly once without leaks', async () => {
    const tracker = new FirstPartyNetworkTracker();
    const messageListeners: Array<(_event: unknown, method: string, params: any) => void> = [];

    const mockWc = {
      isDestroyed: () => false,
      debugger: {
        isAttached: () => false,
        attach: (_ver: string) => {},
        sendCommand: async (cmd: string, params?: Record<string, unknown>) => {
          assert.equal(cmd, 'Network.enable');
          assert.deepEqual(params, {
            maxTotalBufferSize: 0,
            maxResourceBufferSize: 0,
            maxPostDataSize: 0,
          });
        },
        on: (ev: string, listener: any) => {
          if (ev === 'message') messageListeners.push(listener);
        },
        removeListener: (ev: string, listener: any) => {
          const idx = messageListeners.indexOf(listener);
          if (idx !== -1) messageListeners.splice(idx, 1);
        },
      },
      once: (_ev: string, _fn: any) => {},
      removeListener: (_ev: string, _fn: any) => {},
    };

    // First call attaches
    await tracker.ensureAttached('tab-cdp', 'desktop', mockWc as any, () => contextUrl);
    assert.equal(messageListeners.length, 1);

    // Second call reuses existing attachment without adding duplicate listeners
    await tracker.ensureAttached('tab-cdp', 'desktop', mockWc as any, () => contextUrl);
    assert.equal(messageListeners.length, 1);

    // Simulate CDP Network.requestWillBeSent for theme.js
    const onMessage = messageListeners[0]!;
    assert.ok(onMessage);

    onMessage({}, 'Network.requestWillBeSent', {
      requestId: 'cdp-req-1',
      request: { url: 'https://mystore.haravan.com/assets/theme.js' },
      type: 'Script',
    });
    assert.equal(tracker.getInflightCount('tab-cdp', 'desktop'), 1);

    // Simulate CDP Network.loadingFinished
    onMessage({}, 'Network.loadingFinished', {
      requestId: 'cdp-req-1',
    });
    assert.equal(tracker.getInflightCount('tab-cdp', 'desktop'), 0);

    tracker.detachTarget('tab-cdp', 'desktop');
    assert.equal(messageListeners.length, 0);
  });

  it('handles CDP Network.loadingFailed and releases inflight tracking', async () => {
    const tracker = new FirstPartyNetworkTracker();
    const messageListeners: Array<(_event: unknown, method: string, params: any) => void> = [];

    const mockWc = {
      isDestroyed: () => false,
      debugger: {
        isAttached: () => false,
        attach: () => {},
        sendCommand: async () => {},
        on: (ev: string, listener: any) => {
          if (ev === 'message') messageListeners.push(listener);
        },
        removeListener: (ev: string, listener: any) => {
          const idx = messageListeners.indexOf(listener);
          if (idx !== -1) messageListeners.splice(idx, 1);
        },
      },
      once: () => {},
      removeListener: () => {},
    };

    await tracker.ensureAttached('tab-failed', 'desktop', mockWc as any, () => contextUrl);
    const onMessage = messageListeners[0]!;

    onMessage({}, 'Network.requestWillBeSent', {
      requestId: 'cdp-fail-1',
      request: { url: 'https://mystore.haravan.com/assets/failing.js' },
      type: 'Script',
    });
    assert.strictEqual(tracker.getInflightCount('tab-failed', 'desktop'), 1);

    // Simulate CDP Network.loadingFailed
    onMessage({}, 'Network.loadingFailed', {
      requestId: 'cdp-fail-1',
      errorText: 'net::ERR_CONNECTION_RESET',
    });
    assert.strictEqual(tracker.getInflightCount('tab-failed', 'desktop'), 0);
  });

  it('fails closed with TARGET_STALE if WebContents is destroyed or CAPABILITY_NOT_FOUND if debugger is absent', async () => {
    const tracker = new FirstPartyNetworkTracker();

    // 1. Destroyed WebContents
    const destroyedWc = { isDestroyed: () => true };
    await assert.rejects(
      async () => {
        await tracker.ensureAttached('tab-stale', 'desktop', destroyedWc as any, () => contextUrl);
      },
      (err: any) => {
        assert.strictEqual(err.code, 'TARGET_STALE');
        return true;
      }
    );

    // 2. Missing debugger interface
    const noDebuggerWc = { isDestroyed: () => false, debugger: null };
    await assert.rejects(
      async () => {
        await tracker.ensureAttached('tab-nodebug', 'desktop', noDebuggerWc as any, () => contextUrl);
      },
      (err: any) => {
        assert.strictEqual(err.code, 'CAPABILITY_NOT_FOUND');
        return true;
      }
    );
  });

  it('retireDocumentRequests retires Document/MainFrame while strictly preserving Stylesheet, Script, and Font gating', async () => {
    const tracker = new FirstPartyNetworkTracker();
    const tabId = 'tab-retire';
    const paneId = 'desktop';

    // Start 1 Document request + 1 Stylesheet request + 1 Script request + 1 Font request
    tracker.onRequestStarted(tabId, paneId, 'doc-1', 'https://mystore.haravan.com/', contextUrl, 'Document');
    tracker.onRequestStarted(tabId, paneId, 'css-1', 'https://mystore.haravan.com/theme.css', contextUrl, 'Stylesheet');
    tracker.onRequestStarted(tabId, paneId, 'js-1', 'https://mystore.haravan.com/theme.js', contextUrl, 'Script');
    tracker.onRequestStarted(tabId, paneId, 'font-1', 'https://mystore.haravan.com/inter.woff2', contextUrl, 'Font');

    assert.strictEqual(tracker.getInflightCount(tabId, paneId), 4);

    // Call retireDocumentRequests (as called by NativeTabHost on did-stop-loading)
    tracker.retireDocumentRequests(tabId, paneId);

    // Document must be retired, but css-1, js-1, and font-1 MUST remain inflight!
    assert.strictEqual(tracker.getInflightCount(tabId, paneId), 3);

    // Step-by-step finish of preserved assets verifies exact tracking without wall-clock sleeps
    tracker.onRequestFinished(tabId, paneId, 'css-1');
    assert.strictEqual(tracker.getInflightCount(tabId, paneId), 2);

    tracker.onRequestFinished(tabId, paneId, 'js-1');
    assert.strictEqual(tracker.getInflightCount(tabId, paneId), 1);

    // Await quiescence: remaining Font request gates completion until finished
    const quiescencePromise = tracker.awaitQuiescence(tabId, paneId, { idleWindowMs: 20, maxCeilingMs: 1000 });

    tracker.onRequestFinished(tabId, paneId, 'font-1');
    assert.strictEqual(tracker.getInflightCount(tabId, paneId), 0);

    const result = await quiescencePromise;
    assert.strictEqual(result.settled, true);
    assert.strictEqual(result.timedOut, false);

    // Additionally verify that notifyStateChange wakes an already-waiting quiescence listener
    tracker.onRequestStarted(tabId, paneId, 'stuck-doc', 'https://mystore.haravan.com/', contextUrl, 'Document');
    assert.strictEqual(tracker.getInflightCount(tabId, paneId), 1);

    const docWaitPromise = tracker.awaitQuiescence(tabId, paneId, { idleWindowMs: 20, maxCeilingMs: 1000 });
    tracker.retireDocumentRequests(tabId, paneId);
    assert.strictEqual(tracker.getInflightCount(tabId, paneId), 0);

    const docResult = await docWaitPromise;
    assert.strictEqual(docResult.settled, true);
    assert.strictEqual(docResult.timedOut, false);
  });

  it('resolves awaitQuiescence immediately when target has already been idle >= idleWindowMs, and resets on resetInflight', async () => {
    const tracker = new FirstPartyNetworkTracker();
    const tabId = 'tab-quiet';
    const paneId = 'desktop';

    tracker.onRequestStarted(tabId, paneId, 'r1', 'https://mystore.haravan.com/app.js', contextUrl, 'script');
    tracker.onRequestFinished(tabId, paneId, 'r1');

    // Wait longer than idleWindowMs so tracker already holds >= 60ms of recorded quiet time
    await new Promise((r) => setTimeout(r, 80));

    const fastResult = await tracker.awaitQuiescence(tabId, paneId, { idleWindowMs: 50, maxCeilingMs: 1000 });
    assert.equal(fastResult.settled, true);
    assert.equal(fastResult.timedOut, false);
    assert.ok(fastResult.durationMs < 35, `Expected near-instant resolve for already-idle target, got ${fastResult.durationMs}ms`);

    // resetInflight marks fresh navigation activity even when inflight was already empty
    tracker.resetInflight(tabId, paneId);
    const afterReset = await tracker.awaitQuiescence(tabId, paneId, { idleWindowMs: 60, maxCeilingMs: 1000 });
    assert.equal(afterReset.settled, true);
    assert.equal(afterReset.timedOut, false);
    assert.ok(afterReset.durationMs >= 45, `Expected full quiet window after resetInflight, got ${afterReset.durationMs}ms`);
  });

  it('sends Network.disable without detaching debugger on detachTarget, tracks idle detachability, and lets capture-settle re-attach', async () => {
    const commands: string[] = [];
    let detachedDebuggerCalls = 0;
    class FakeDebugger extends EventEmitter {
      isAttached() { return true; }
      attach() {}
      detach() { detachedDebuggerCalls += 1; }
      async sendCommand(method: string) {
        commands.push(method);
        return {};
      }
    }
    class FakeWc extends EventEmitter {
      debugger = new FakeDebugger();
      isDestroyed() { return false; }
      getURL() { return contextUrl; }
    }

    const wc = new FakeWc();
    const tracker = new FirstPartyNetworkTracker();
    await tracker.ensureAttached('t-idle', 'desktop', wc as never, () => contextUrl);
    assert.equal(tracker.isAttached('t-idle', 'desktop'), true);
    assert.equal(tracker.listAttachedTargets().length, 1);
    const attachedAt = tracker.getLastActivityAt('t-idle', 'desktop')!;
    assert.equal(tracker.isIdleDetachable('t-idle', 'desktop', 90_000, attachedAt + 1_000), false);
    assert.equal(tracker.isIdleDetachable('t-idle', 'desktop', 90_000, attachedAt + 91_000), true);

    tracker.detachTarget('t-idle', 'desktop');
    await Promise.resolve();
    assert.equal(tracker.isAttached('t-idle', 'desktop'), false);
    assert.equal(detachedDebuggerCalls, 0, 'detachTarget must keep wc.debugger attached for sibling CDP listeners');
    assert.deepEqual(commands, ['Network.enable', 'Network.disable']);

    let reattachCount = 0;
    const predicates = createBrowserSettlePredicates(
      {
        evalJs: async () => true,
      },
      't-idle',
      'desktop',
      {
        networkTracker: {
          isAttached: (tabId: string, paneId?: 'desktop' | 'mobile') => tracker.isAttached(tabId, paneId),
          ensureAttached: async (tabId: string, paneId: 'desktop' | 'mobile' = 'desktop') => {
            reattachCount += 1;
            await tracker.ensureAttached(tabId, paneId, wc as never, () => contextUrl);
          },
          awaitQuiescence: (tabId: string, paneId?: 'desktop' | 'mobile', opts?: { idleWindowMs?: number; maxCeilingMs?: number; requireAttached?: boolean }, signal?: AbortSignal) => tracker.awaitQuiescence(tabId, paneId, opts, signal),
        },
      },
    );

    const idleOk = await predicates.networkIdle!(300);
    assert.equal(idleOk, true);
    assert.equal(reattachCount, 1);
    assert.equal(tracker.isAttached('t-idle', 'desktop'), true);
  });

  it('skips detaching idle network trackers for tabs under active trackerIsolation while detaching other idle tabs', async () => {
    const tracker = new FirstPartyNetworkTracker();
    const createDebuggerWc = () => {
      const emitter = new EventEmitter();
      let attached = false;
      const wc = {
        isDestroyed: () => false,
        on: emitter.on.bind(emitter),
        once: emitter.once.bind(emitter),
        removeListener: emitter.removeListener.bind(emitter),
        emit: emitter.emit.bind(emitter),
        debugger: {
          isAttached: () => attached,
          attach: () => { attached = true; },
          sendCommand: async () => ({}),
          on: () => {},
          removeListener: () => {},
        },
      };
      return wc;
    };

    const isoWc = createDebuggerWc();
    const idleWc = createDebuggerWc();
    await tracker.ensureAttached('tab-isolated', 'desktop', isoWc as any, () => contextUrl);
    await tracker.ensureAttached('tab-idle', 'desktop', idleWc as any, () => contextUrl);

    const staleAt = Date.now() - 120_000;
    const host = Object.create(NativeTabHost.prototype) as unknown as {
      isDisposed: boolean;
      networkTracker: FirstPartyNetworkTracker;
      activeTabId: string;
      tabs: Map<string, unknown>;
      isPersonalOwnerHost: () => boolean;
      isPersonalOwnerTabRecord: () => boolean;
      hasFrameUnthrottleHold: () => boolean;
      devToolsHost: { isTrackerIsolationActive: (tabId: string, paneId: 'desktop' | 'mobile') => boolean };
      detachIdleNetworkTrackers: (now?: number) => void;
    };
    host.isDisposed = false;
    host.networkTracker = tracker;
    host.activeTabId = 'tab-active';
    host.isPersonalOwnerHost = () => false;
    host.isPersonalOwnerTabRecord = () => false;
    host.hasFrameUnthrottleHold = () => false;
    host.devToolsHost = {
      isTrackerIsolationActive: (tabId: string, paneId: 'desktop' | 'mobile') =>
        tabId === 'tab-isolated' && paneId === 'desktop',
    };
    host.tabs = new Map([
      [
        'tab-isolated',
        {
          state: { id: 'tab-isolated', url: contextUrl, isLoading: false, hibernated: false, ephemeral: false, aiState: 'idle' },
          lastActiveAt: staleAt,
          view: { webContents: isoWc },
        },
      ],
      [
        'tab-idle',
        {
          state: { id: 'tab-idle', url: contextUrl, isLoading: false, hibernated: false, ephemeral: false, aiState: 'idle' },
          lastActiveAt: staleAt,
          view: { webContents: idleWc },
        },
      ],
    ]);

    host.detachIdleNetworkTrackers(Date.now() + 120_000);

    assert.equal(tracker.isAttached('tab-isolated', 'desktop'), true, 'trackerIsolation must keep target attached');
    assert.equal(tracker.isAttached('tab-idle', 'desktop'), false, 'ordinary idle background tab must detach');
    tracker.dispose();
  });

  it('serializes ensureAttached after detachTarget so Network.disable finishes before listeners and Network.enable re-attach', async () => {
    const tracker = new FirstPartyNetworkTracker();
    const events: string[] = [];
    const wcEmitter = new EventEmitter();
    const msgListeners: Array<(_event: unknown, method: string, params: any) => void> = [];
    let attached = false;
    const disableGate: { resolve?: () => void } = {};

    const mockWc = {
      isDestroyed: () => false,
      on: wcEmitter.on.bind(wcEmitter),
      once: wcEmitter.once.bind(wcEmitter),
      removeListener: wcEmitter.removeListener.bind(wcEmitter),
      debugger: {
        isAttached: () => attached,
        attach: () => {
          attached = true;
        },
        sendCommand: async (method: string) => {
          if (method === 'Network.enable') {
            events.push('enable');
            return {};
          }
          if (method === 'Network.disable') {
            events.push('disable:start');
            return await new Promise<void>((resolve) => {
              disableGate.resolve = () => {
                events.push('disable:done');
                resolve();
              };
            });
          }
          return {};
        },
        on: (ev: string, listener: (_event: unknown, method: string, params: any) => void) => {
          if (ev === 'message') msgListeners.push(listener);
        },
        removeListener: (ev: string, listener: (_event: unknown, method: string, params: any) => void) => {
          if (ev === 'message') {
            const idx = msgListeners.indexOf(listener);
            if (idx >= 0) msgListeners.splice(idx, 1);
          }
        },
      },
    };

    await tracker.ensureAttached('tab-race', 'desktop', mockWc as any, () => contextUrl);
    assert.deepEqual(events, ['enable']);
    assert.equal(msgListeners.length, 1);

    tracker.detachTarget('tab-race', 'desktop');
    assert.deepEqual(events, ['enable', 'disable:start']);
    assert.equal(msgListeners.length, 0);

    const p1 = tracker.ensureAttached('tab-race', 'desktop', mockWc as any, () => contextUrl);
    const p2 = tracker.ensureAttached('tab-race', 'desktop', mockWc as any, () => contextUrl);
    await Promise.resolve();
    await Promise.resolve();

    assert.deepEqual(events, ['enable', 'disable:start'], 'Network.enable must wait for in-flight Network.disable');
    assert.equal(msgListeners.length, 0, 'debugger message listeners must wait for pending disable');

    assert.ok(disableGate.resolve, 'expected pending Network.disable callback');
    disableGate.resolve();
    await Promise.all([p1, p2]);

    assert.deepEqual(events, ['enable', 'disable:start', 'disable:done', 'enable']);
    assert.equal(tracker.isAttached('tab-race', 'desktop'), true);
    assert.equal(msgListeners.length, 1);
    assert.equal((tracker as unknown as { pendingDisables: Map<string, Promise<void>> }).pendingDisables.size, 0);

    msgListeners[0]!({}, 'Network.requestWillBeSent', {
      requestId: 'after-race-1',
      request: { url: 'https://mystore.haravan.com/assets/app.js' },
      type: 'Script',
    });
    assert.equal(tracker.getInflightCount('tab-race', 'desktop'), 1);
    msgListeners[0]!({}, 'Network.loadingFinished', { requestId: 'after-race-1' });
    assert.equal(tracker.getInflightCount('tab-race', 'desktop'), 0);
    tracker.dispose();
  });
});
