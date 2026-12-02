import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { BrowserControlPort } from '../../src/main/tools/browser-control-port';
import { CapabilityError } from '../../src/shared/control-plane-contracts';
import { TabDevToolsHost, type TabDevToolsContext } from '../../src/main/browser/tab-devtools-host';

function makeSoftNavHost(opts: {
  urlBefore: string;
  docState: { url: string; readyState: string; errorPage: boolean };
  probeDelayMs?: number;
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
      cause: 'NAVIGATION_TIMEOUT',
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
    const port = makeSoftNavHost({
      urlBefore: 'https://shop.test/home',
      docState: { url: 'https://shop.test/collections/all', readyState: 'interactive', errorPage: false },
      probeDelayMs: 1800,
    });
    const out = await port.navigate(target, 'https://shop.test/collections/all', 'tab-1', { softTimeout: true });
    assert.equal(out.navigated, true);
    assert.equal(out.timedOut, true);
    assert.equal(out.committedUrl, 'https://shop.test/collections/all');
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
});
