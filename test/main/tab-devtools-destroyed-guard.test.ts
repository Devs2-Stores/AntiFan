import { describe, it } from 'node:test';
import * as assert from 'node:assert';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { TabDevToolsHost, type TabDevToolsContext } from '../../src/main/browser/tab-devtools-host';
import { CapabilityError, PERSONAL_OWNER_LOCK_CODE, PERSONAL_OWNER_PROJECT_ID } from '../../src/shared/control-plane-contracts';

const RUNTIME_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-tabdevtools-destroyed-'));
process.env.ANTIFAN_RUNTIME_DIR = RUNTIME_DIR;

function destroyedError(): TypeError {
  return new TypeError('Object has been destroyed');
}

interface DestroyableWcHarness {
  wc: Electron.WebContents;
  debuggerEmitter: EventEmitter;
  wcEvents: EventEmitter;
  sent: Array<{ method: string; params: Record<string, unknown> }>;
  attachCount: () => number;
  detachCount: () => number;
  sessionReads: () => number;
  destroy: () => void;
  setSessionThrows: (throws: boolean) => void;
  setDebuggerThrows: (throws: boolean) => void;
  emitDetach: (reason?: string) => void;
}

function createDestroyableWebContents(options: {
  id: number;
  session?: unknown;
  sendCommandImpl?: (method: string, params: Record<string, unknown>) => Promise<unknown>;
  executeJavaScriptImpl?: (script: string, userGesture?: boolean) => Promise<unknown>;
}): DestroyableWcHarness {
  const debuggerEmitter = new EventEmitter();
  const wcEvents = new EventEmitter();
  const sent: Array<{ method: string; params: Record<string, unknown> }> = [];
  let destroyed = false;
  let attached = false;
  let attachCount = 0;
  let detachCount = 0;
  let sessionReads = 0;
  let sessionThrows = false;
  let debuggerThrows = false;

  const dbg = Object.assign(debuggerEmitter, {
    isAttached: () => {
      if (destroyed || debuggerThrows) throw destroyedError();
      return attached;
    },
    attach: () => {
      if (destroyed || debuggerThrows) throw destroyedError();
      attached = true;
      attachCount += 1;
    },
    detach: () => {
      if (destroyed || debuggerThrows) throw destroyedError();
      attached = false;
      detachCount += 1;
      debuggerEmitter.emit('detach', {}, 'canceled_by_user');
    },
    sendCommand: (method: string, params: Record<string, unknown> = {}) => {
      if (destroyed || debuggerThrows) throw destroyedError();
      sent.push({ method, params });
      if (options.sendCommandImpl) return options.sendCommandImpl(method, params);
      return Promise.resolve({});
    },
  });

  const wcObj: Record<string, unknown> = {
    isDestroyed: () => destroyed,
    on: (event: string, listener: (...args: unknown[]) => void) => {
      if (destroyed) throw destroyedError();
      wcEvents.on(event, listener);
      return wcObj;
    },
    once: (event: string, listener: (...args: unknown[]) => void) => {
      if (destroyed) throw destroyedError();
      wcEvents.once(event, listener);
      return wcObj;
    },
    removeListener: (event: string, listener: (...args: unknown[]) => void) => {
      if (destroyed) throw destroyedError();
      wcEvents.removeListener(event, listener);
      return wcObj;
    },
    getURL: () => {
      if (destroyed) throw destroyedError();
      return 'https://example.com/page';
    },
    executeJavaScript: (script: string, userGesture?: boolean) => {
      if (options.executeJavaScriptImpl) return options.executeJavaScriptImpl(script, userGesture);
      if (destroyed) return Promise.reject(destroyedError());
      return Promise.resolve(undefined);
    },
  };

  Object.defineProperty(wcObj, 'id', {
    enumerable: true,
    get() {
      if (destroyed) throw destroyedError();
      return options.id;
    },
  });
  Object.defineProperty(wcObj, 'session', {
    enumerable: true,
    get() {
      sessionReads += 1;
      if (destroyed || sessionThrows) throw destroyedError();
      return options.session;
    },
  });
  Object.defineProperty(wcObj, 'debugger', {
    enumerable: true,
    get() {
      if (destroyed || debuggerThrows) throw destroyedError();
      return dbg;
    },
  });

  return {
    wc: wcObj as unknown as Electron.WebContents,
    debuggerEmitter,
    wcEvents,
    sent,
    attachCount: () => attachCount,
    detachCount: () => detachCount,
    sessionReads: () => sessionReads,
    destroy: () => {
      destroyed = true;
      wcEvents.emit('destroyed');
    },
    setSessionThrows: (throws: boolean) => {
      sessionThrows = throws;
    },
    setDebuggerThrows: (throws: boolean) => {
      debuggerThrows = throws;
    },
    emitDetach: (reason = 'target closed') => {
      attached = false;
      debuggerEmitter.emit('detach', {}, reason);
    },
  };
}

function createHostContext(options: {
  wc: Electron.WebContents;
  tabId?: string;
  projectId?: string;
  partition?: string;
  cdpDrainSelfCleanMs?: number;
  isPersonalOwnerWebContents?: (wc: Electron.WebContents) => boolean;
}): TabDevToolsContext {
  const tabId = options.tabId ?? 'tab-1';
  const record = {
    projectId: options.projectId,
    focusedPane: 'desktop' as const,
    state: {
      id: tabId,
      url: 'https://example.com/page',
      title: 'Example',
      partition: options.partition,
    },
    view: { webContents: options.wc },
  };
  const tabs = new Map([[tabId, record]]);
  return {
    getTabWebContents: (id?: string) => (id === tabId || !id ? options.wc : null),
    getTabRecord: (id: string) => tabs.get(id) as unknown as ReturnType<TabDevToolsContext['getTabRecord']>,
    getActiveTabId: () => tabId,
    getAllTabs: () => tabs.entries() as unknown as ReturnType<TabDevToolsContext['getAllTabs']>,
    broadcastState: () => {},
    getTabTerminalSession: () => undefined,
    visibleTerminalSessions: () => [],
    resolveTargetWorkspace: () => '',
    resolveAnnotationWorkspace: () => '',
    createTab: () => 'tab-new',
    withTabAgentWorking: async <T>(_id: string, action: () => Promise<T>) => action(),
    cdpDrainSelfCleanMs: options.cdpDrainSelfCleanMs,
    isPersonalOwnerWebContents: options.isPersonalOwnerWebContents,
  };
}

const nextImmediate = () => new Promise<void>((resolve) => setImmediate(resolve));
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe('TabDevToolsHost destroyed WebContents & fail-closed guards', () => {
  it('1. armJsDialogs detach -> setImmediate does not throw when WebContents is destroyed before setImmediate fires', async () => {
    const harness = createDestroyableWebContents({ id: 101 });
    const host = new TabDevToolsHost(createHostContext({ wc: harness.wc }));

    const uncaught: unknown[] = [];
    const onUncaught = (err: unknown) => uncaught.push(err);
    process.prependListener('uncaughtException', onUncaught);

    try {
      host.armJsDialogs(harness.wc);
      assert.strictEqual(harness.attachCount(), 1);
      assert.deepStrictEqual(harness.sent.map((c) => c.method), ['Page.enable']);
      const readsBeforeClose = harness.sessionReads();

      // Exact live crash sequence: tab closes -> debugger emits `detach`, then WebContents is
      // destroyed before the queued `setImmediate` re-arm callback runs.
      harness.emitDetach('target closed');
      harness.destroy();

      await nextImmediate();
      await nextImmediate();

      assert.deepStrictEqual(uncaught, [], 'setImmediate re-arm callback must not throw uncaughtException');
      assert.strictEqual(harness.attachCount(), 1, 'destroyed WebContents must not be re-attached');
      assert.strictEqual(harness.sessionReads(), readsBeforeClose, 'destroyed WebContents must not touch wc.session');
      assert.deepStrictEqual(harness.sent.map((c) => c.method), ['Page.enable']);
    } finally {
      process.removeListener('uncaughtException', onUncaught);
      host.dispose();
    }
  });

  it('2. armJsDialogs detach -> setImmediate fails closed without throwing when wc.session throws Object has been destroyed mid-race', async () => {
    const harness = createDestroyableWebContents({ id: 102 });
    const host = new TabDevToolsHost(createHostContext({ wc: harness.wc }));

    const uncaught: unknown[] = [];
    const onUncaught = (err: unknown) => uncaught.push(err);
    process.prependListener('uncaughtException', onUncaught);

    try {
      host.armJsDialogs(harness.wc);
      assert.strictEqual(harness.attachCount(), 1);

      // Race window: isDestroyed() still reports false, while Electron's wc.session getter
      // already throws `TypeError: Object has been destroyed`.
      harness.setSessionThrows(true);
      harness.emitDetach('target closed');

      await nextImmediate();
      await nextImmediate();

      assert.deepStrictEqual(uncaught, [], 'session getter throw must be caught fail-closed inside setImmediate');
      assert.strictEqual(harness.attachCount(), 1, 'fail-closed check must block re-attaching CDP');
    } finally {
      process.removeListener('uncaughtException', onUncaught);
      host.dispose();
    }
  });

  it('3. isPersonalOwnerWebContents fails closed on destroyed/throwing WebContents while preserving normal and personal-owner behavior', async () => {
    // 3a. Already destroyed WebContents: armJsDialogs is a clean no-op, sendCdpCommand rejects cleanly (not TypeError).
    const destroyedHarness = createDestroyableWebContents({ id: 103 });
    destroyedHarness.destroy();
    const hostA = new TabDevToolsHost(createHostContext({ wc: destroyedHarness.wc }));
    try {
      assert.doesNotThrow(() => hostA.armJsDialogs(destroyedHarness.wc));
      assert.strictEqual(destroyedHarness.sessionReads(), 0);
      await assert.rejects(
        hostA.sendCdpCommand(destroyedHarness.wc, 'Runtime.evaluate', { expression: '1' }),
        (err: unknown) => err instanceof Error && /destroyed or unavailable/i.test(err.message)
      );
    } finally {
      hostA.dispose();
    }

    // 3b. Race: isDestroyed() === false, wc.session throws `Object has been destroyed` -> fail-closed FOR_ME_LOCKED, no attach.
    const racingSessionHarness = createDestroyableWebContents({ id: 104 });
    racingSessionHarness.setSessionThrows(true);
    const hostB = new TabDevToolsHost(createHostContext({ wc: racingSessionHarness.wc }));
    try {
      assert.doesNotThrow(() => hostB.armJsDialogs(racingSessionHarness.wc));
      assert.strictEqual(racingSessionHarness.attachCount(), 0);
      await assert.rejects(
        hostB.sendCdpCommand(racingSessionHarness.wc, 'Runtime.evaluate', { expression: '1' }),
        (err: unknown) => err instanceof CapabilityError && err.code === 'POLICY_DENIED' && err.details?.reasonCode === PERSONAL_OWNER_LOCK_CODE
      );
      assert.strictEqual(racingSessionHarness.attachCount(), 0);
    } finally {
      hostB.dispose();
    }

    // 3c. ctx.isPersonalOwnerWebContents throws `Object has been destroyed` -> fail-closed FOR_ME_LOCKED.
    const racingCtxHarness = createDestroyableWebContents({ id: 105 });
    const hostC = new TabDevToolsHost(createHostContext({
      wc: racingCtxHarness.wc,
      isPersonalOwnerWebContents: () => {
        throw destroyedError();
      },
    }));
    try {
      assert.doesNotThrow(() => hostC.armJsDialogs(racingCtxHarness.wc));
      assert.strictEqual(racingCtxHarness.attachCount(), 0);
      await assert.rejects(
        hostC.sendCdpCommand(racingCtxHarness.wc, 'Runtime.evaluate', { expression: '1' }),
        (err: unknown) => err instanceof CapabilityError && err.code === 'POLICY_DENIED' && err.details?.reasonCode === PERSONAL_OWNER_LOCK_CODE
      );
    } finally {
      hostC.dispose();
    }

    // 3d. Live personal-owner tab remains strictly blocked (no regression).
    const personalHarness = createDestroyableWebContents({
      id: 106,
      session: { getStoragePath: () => 'E:\\Work\\.antifan-data\\Partitions\\for-me-owner' },
    });
    const hostD = new TabDevToolsHost(createHostContext({
      wc: personalHarness.wc,
      projectId: PERSONAL_OWNER_PROJECT_ID,
    }));
    try {
      hostD.armJsDialogs(personalHarness.wc);
      assert.strictEqual(personalHarness.attachCount(), 0);
      await assert.rejects(
        hostD.sendCdpCommand(personalHarness.wc, 'Runtime.evaluate', { expression: '1' }),
        (err: unknown) => err instanceof CapabilityError && err.code === 'POLICY_DENIED' && err.details?.reasonCode === PERSONAL_OWNER_LOCK_CODE
      );
    } finally {
      hostD.dispose();
    }

    // 3e. Live normal tab still re-arms cleanly across debugger detach (no regression).
    const liveHarness = createDestroyableWebContents({ id: 107 });
    const hostE = new TabDevToolsHost(createHostContext({ wc: liveHarness.wc }));
    try {
      hostE.armJsDialogs(liveHarness.wc);
      assert.strictEqual(liveHarness.attachCount(), 1);
      liveHarness.emitDetach('canceled_by_user');
      await nextImmediate();
      assert.strictEqual(liveHarness.attachCount(), 2, 'live non-personal tab should still re-arm after detach');
    } finally {
      hostE.dispose();
    }
  });

  it('4. CDP drain cleanup timer and host.dispose() handle a WebContents destroyed mid-command without throwing', async () => {
    const hung = Promise.withResolvers<unknown>();
    const harness = createDestroyableWebContents({
      id: 108,
      sendCommandImpl: () => hung.promise,
    });
    const host = new TabDevToolsHost(createHostContext({
      wc: harness.wc,
      cdpDrainSelfCleanMs: 25,
    }));

    const uncaught: unknown[] = [];
    const onUncaught = (err: unknown) => uncaught.push(err);
    process.prependListener('uncaughtException', onUncaught);

    try {
      await assert.rejects(
        host.sendCdpCommand(harness.wc, 'Page.captureScreenshot', {}, 20),
        (err: unknown) => err instanceof Error && /timed out after 20ms/i.test(err.message)
      );
      assert.strictEqual(host.getStats().drainingTargetCount, 1);

      // Destroy WebContents before the drain self-clean timeout fires.
      harness.destroy();
      await sleep(70);

      assert.deepStrictEqual(uncaught, [], 'drain cleanup timer must not throw when WebContents is destroyed');
      assert.strictEqual(host.getStats().drainingTargetCount, 0);
      assert.strictEqual(host.getStats().attachedWebContentsCount, 0);
    } finally {
      hung.resolve({});
      process.removeListener('uncaughtException', onUncaught);
      host.dispose();
    }

    // Also verify host.dispose() survives a race where wc.debugger getter throws Object has been destroyed.
    const disposeHarness = createDestroyableWebContents({ id: 109 });
    const hostDispose = new TabDevToolsHost(createHostContext({ wc: disposeHarness.wc }));
    await hostDispose.sendCdpCommand(disposeHarness.wc, 'Runtime.evaluate', { expression: '1' });
    disposeHarness.setDebuggerThrows(true);
    assert.doesNotThrow(() => hostDispose.dispose());
  });

  it('5. evalJs did-start-navigation listener and finally cleanup do not throw if WebContents is destroyed mid-eval', async () => {
    const pendingEval = Promise.withResolvers<unknown>();
    const harness = createDestroyableWebContents({
      id: 110,
      executeJavaScriptImpl: () => pendingEval.promise,
    });
    const host = new TabDevToolsHost(createHostContext({ wc: harness.wc }));

    try {
      const evalPromise = host.evalJs('1 + 1', 'tab-1', 'desktop', false, 5_000);
      await nextImmediate();

      // Close tab while script is still pending, then emit a navigation event with empty URL
      // so `onDidStartNav` would have called `wc.getURL()` without a destroyed guard.
      harness.destroy();
      assert.doesNotThrow(() => {
        harness.wcEvents.emit('did-start-navigation', {}, '', false, true);
      });

      pendingEval.reject(destroyedError());
      await assert.rejects(
        evalPromise,
        (err: unknown) => err instanceof CapabilityError && err.code === 'TARGET_STALE'
      );
    } finally {
      host.dispose();
    }
  });
});
