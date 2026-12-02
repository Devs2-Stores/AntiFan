import { describe, it, mock } from 'node:test';
import * as assert from 'node:assert/strict';
import { BrowserControlPort } from '../../src/main/tools/browser-control-port';
import { CapabilityError } from '../../src/shared/control-plane-contracts';
import { TabDevToolsHost, type TabDevToolsContext } from '../../src/main/browser/tab-devtools-host';

function makeSoftNavHost(opts: {
  urlBefore: string;
  docState: { url: string; readyState: string; errorPage: boolean };
  probeDelayMs?: number;
  failureCause?: string;
}) {
  let currentUrl = opts.urlBefore;
  const host = {
    getTabUrl: () => currentUrl,
    getActiveTabId: () => 'tab-1',
    hasTab: () => true,
    getTabList: () => [{ id: 'tab-1', url: currentUrl, title: 'Shop', isLoading: false }],
    getAllTabs: () => [{ id: 'tab-1', url: currentUrl, title: 'Shop', isLoading: false }],
    getRedirectChain: () => [opts.urlBefore],
    navigateAndWait: async () => {
      currentUrl = opts.docState.url;
      return false;
    },
    getLastNavigationFailure: () => ({
      cause: opts.failureCause ?? 'NAVIGATION_TIMEOUT',
      message: 'Navigation timed out waiting for load',
      timedOut: true,
    }),
    getSemanticDocumentGeneration: () => 2,
    evalJs: async () => {
      if (opts.probeDelayMs) {
        await new Promise((r) => setTimeout(r, opts.probeDelayMs));
      }
      return opts.docState;
    },
  };
  return new BrowserControlPort(host as never);
}

describe('softNavigationOutcome resilience on redirect and slow document probes', () => {
  const target = { tabId: 'tab-1', frameId: 'main', browserEpoch: 1, documentGeneration: 1, projectId: 'p1', workspaceId: 'w1', runtimeId: 'r1' } as never;

  it('accepts a soft navigation timeout when a client redirect reached interactive on a new URL', async () => {
    const port = makeSoftNavHost({
      urlBefore: 'https://shop.test/home',
      docState: { url: 'https://shop.test/password?fbclid=123', readyState: 'interactive', errorPage: false },
    });
    const out = await port.navigate(target, 'https://shop.test/collections/all', 'tab-1', { softTimeout: true });
    assert.equal(out.navigated, true);
    assert.equal(out.timedOut, true);
    assert.equal(out.readyState, 'interactive');
    assert.equal(out.committedUrl, 'https://shop.test/password?fbclid=123');
  });

  it('waits past 1500ms for readDocumentState on a busy tab before refusing', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const port = makeSoftNavHost({
        urlBefore: 'https://shop.test/home',
        docState: { url: 'https://shop.test/collections/all', readyState: 'interactive', errorPage: false },
        probeDelayMs: 1800,
      });
      const pending = port.navigate(target, 'https://shop.test/collections/all', 'tab-1', { softTimeout: true });
      for (let i = 0; i < 20; i += 1) {
        await new Promise((r) => setImmediate(r));
        mock.timers.tick(200);
      }
      const out = await pending;
      assert.equal(out.navigated, true);
      assert.equal(out.timedOut, true);
      assert.equal(out.committedUrl, 'https://shop.test/collections/all');
    } finally {
      mock.timers.reset();
    }
  });

  it('refuses soft recovery on NAVIGATION_START_TIMEOUT, errorPage, chrome-error, about:blank, and loading readyState', async () => {
    const cases: Array<{ label: string; opts: Parameters<typeof makeSoftNavHost>[0]; targetUrl: string }> = [
      {
        label: 'NAVIGATION_START_TIMEOUT blocks leftPreviousDocument fallback',
        opts: {
          urlBefore: 'https://shop.test/home',
          docState: { url: 'https://shop.test/other', readyState: 'complete', errorPage: false },
          failureCause: 'NAVIGATION_START_TIMEOUT',
        },
        targetUrl: 'https://shop.test/collections/all',
      },
      {
        label: 'errorPage: true',
        opts: {
          urlBefore: 'https://shop.test/home',
          docState: { url: 'https://shop.test/collections/all', readyState: 'complete', errorPage: true },
        },
        targetUrl: 'https://shop.test/collections/all',
      },
      {
        label: 'chrome-error:// URL',
        opts: {
          urlBefore: 'https://shop.test/home',
          docState: { url: 'chrome-error://chromewebdata/', readyState: 'complete', errorPage: false },
        },
        targetUrl: 'https://shop.test/collections/all',
      },
      {
        label: 'about:blank URL',
        opts: {
          urlBefore: 'https://shop.test/home',
          docState: { url: 'about:blank', readyState: 'complete', errorPage: false },
        },
        targetUrl: 'https://shop.test/collections/all',
      },
      {
        label: 'readyState still loading',
        opts: {
          urlBefore: 'https://shop.test/home',
          docState: { url: 'https://shop.test/collections/all', readyState: 'loading', errorPage: false },
        },
        targetUrl: 'https://shop.test/collections/all',
      },
    ];
    for (const c of cases) {
      const port = makeSoftNavHost(c.opts);
      await assert.rejects(
        () => port.navigate(target, c.targetUrl, 'tab-1', { softTimeout: true }),
        (err: unknown) => err instanceof CapabilityError,
        `expected soft navigation refusal for ${c.label}`
      );
    }
  });

  it('still throws NAVIGATION_TIMEOUT when the tab never left urlBefore', async () => {
    const port = makeSoftNavHost({
      urlBefore: 'https://shop.test/home',
      docState: { url: 'https://shop.test/home', readyState: 'complete', errorPage: false },
    });
    await assert.rejects(
      () => port.navigate(target, 'https://shop.test/collections/all', 'tab-1', { softTimeout: true }),
      (err: unknown) => err instanceof CapabilityError && String(err.code) === 'NAVIGATION_TIMEOUT'
    );
  });

  it('refuses false-positive soft recovery when a query-changing navigation stays stuck on urlBefore, while accepting tracking-param redirects', async () => {
    // Stuck on ?page=1 while requesting ?page=2 -> MUST throw NAVIGATION_TIMEOUT
    const stuckOnPage1 = makeSoftNavHost({
      urlBefore: 'https://shop.test/collections/all?page=1',
      docState: { url: 'https://shop.test/collections/all?page=1', readyState: 'complete', errorPage: false },
    });
    await assert.rejects(
      () => stuckOnPage1.navigate(target, 'https://shop.test/collections/all?page=2', 'tab-1', { softTimeout: true }),
      (err: unknown) => err instanceof CapabilityError && String(err.code) === 'NAVIGATION_TIMEOUT'
    );

    // Arrived at requested page with added tracking param -> recovers cleanly
    const withTracking = makeSoftNavHost({
      urlBefore: 'https://shop.test/home',
      docState: { url: 'https://shop.test/collections/all?page=2&fbclid=xyz&utm_source=ig', readyState: 'interactive', errorPage: false },
    });
    const out = await withTracking.navigate(target, 'https://shop.test/collections/all?page=2', 'tab-1', { softTimeout: true });
    assert.equal(out.navigated, true);
    assert.equal(out.timedOut, true);
    assert.equal(out.committedUrl, 'https://shop.test/collections/all?page=2&fbclid=xyz&utm_source=ig');
  });
});

describe('evalJs and evalJsInFrame safe attached-view unthrottling', () => {
  function makeEvalDevTools(opts: { activeTabId: string; windowRenderable: boolean }) {
    let attachedRuns = 0;
    const childFrame = {
      frameTreeNodeId: 2,
      url: 'https://child.test/embed',
      framesInSubtree: [] as unknown[],
      executeJavaScript: async () => 'frame-ok',
    };
    const mainFrame = {
      frameTreeNodeId: 1,
      url: 'https://parent.test/',
      framesInSubtree: [childFrame],
    };
    const wc = {
      id: 99,
      isDestroyed: () => false,
      getURL: () => 'https://parent.test/',
      mainFrame,
      executeJavaScript: async () => 'page-ok',
      on: () => {},
      removeListener: () => {},
    };
    const view = { webContents: wc };
    const tabs = new Map([
      ['tab-1', { state: { id: 'tab-1', url: 'https://parent.test/' }, focusedPane: 'desktop', view }],
      ['tab-2', { state: { id: 'tab-2', url: 'https://parent.test/' }, focusedPane: 'desktop', view }],
    ]);
    const ctx: TabDevToolsContext = {
      getTabWebContents: () => wc as never,
      getTabRecord: (id) => tabs.get(id) as never,
      getActiveTabId: () => opts.activeTabId,
      getAllTabs: () => tabs.entries() as never,
      broadcastState: () => {},
      getTabTerminalSession: () => undefined,
      visibleTerminalSessions: () => [],
      resolveTargetWorkspace: () => 'E:/Work/project',
      resolveAnnotationWorkspace: () => 'E:/Work/project',
      createTab: () => 'tab-1',
      withTabAgentWorking: async (_id, fn) => fn(),
      isWindowRenderable: () => opts.windowRenderable,
      runWithAttachedTabView: async (_v, fn) => {
        attachedRuns += 1;
        return fn();
      },
    };
    return { devTools: new TabDevToolsHost(ctx), getAttachedRuns: () => attachedRuns };
  }

  it('wraps evalJsInFrame in runWithAttachedTabView for background tabs', async () => {
    const { devTools, getAttachedRuns } = makeEvalDevTools({ activeTabId: 'tab-1', windowRenderable: true });
    const res = await devTools.evalJsInFrame('1 + 1', { frameUrl: 'child.test' }, 'tab-2', 'desktop');
    assert.equal(res, 'frame-ok');
    assert.equal(getAttachedRuns(), 1, 'evalJsInFrame on a background tab must use runWithAttachedTabView');
  });

  it('wraps evalJs in runWithAttachedTabView when the active tab window is occluded/not renderable', async () => {
    const { devTools, getAttachedRuns } = makeEvalDevTools({ activeTabId: 'tab-1', windowRenderable: false });
    const res = await devTools.evalJs('1 + 1', 'tab-1', 'desktop');
    assert.equal(res, 'page-ok');
    assert.equal(getAttachedRuns(), 1, 'evalJs on a non-renderable active window must use runWithAttachedTabView');
  });

  it('skips runWithAttachedTabView for an active tab on a renderable window', async () => {
    const { devTools, getAttachedRuns } = makeEvalDevTools({ activeTabId: 'tab-1', windowRenderable: true });
    const res = await devTools.evalJs('1 + 1', 'tab-1', 'desktop');
    assert.equal(res, 'page-ok');
    assert.equal(getAttachedRuns(), 0, 'evalJs on a visible active tab should execute directly without temporary attach');
  });
});
