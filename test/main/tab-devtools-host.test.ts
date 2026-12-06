import { describe, it } from 'node:test';
import type { CaptureLiftLease } from '../../src/main/browser/native-tab-host';
import * as assert from 'node:assert';
import vm from 'node:vm';
import * as zlib from 'node:zlib';
import { TabDevToolsHost, TabDevToolsContext } from '../../src/main/browser/tab-devtools-host';
import { CaptureError } from '../../src/main/verification/visual-capture';
import { AntiFanTab, SplitPaneId, AntiFanPickedElement } from '../../src/shared/contracts';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

// The frame-liveness gate and raster timing log through the main lifecycle
// journal; point it at a scratch runtime dir so unit tests never append to the
// user's real journal.
const RUNTIME_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-tabdevtools-runtime-'));
process.env.ANTIFAN_RUNTIME_DIR = RUNTIME_DIR;

/**
 * Structurally complete PNG with real zlib-compressed IDAT data so the
 * canonical capture path's PNG integrity gate and raster/CSS scale gate both
 * see a decodable payload with the requested IHDR dimensions.
 */
function makePng(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 'latin1');
    data.copy(out, 8);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.alloc(height * (1 + width * 3));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** The devtools seam's capture lift is a lease; the mock returns one shaped like the real contract. */
function liftLease(onRelease: () => void, onUpgrade?: (opts?: { budgetMs?: number }) => boolean, view?: unknown): CaptureLiftLease {
  let released = false;
  return {
    view: (view ?? null) as unknown as CaptureLiftLease['view'],
    origin: 'in-window',
    liftedAtMs: Date.now(),
    get released() { return released; },
    upgradeToInWindow: (opts) => onUpgrade?.(opts) ?? false,
    release: () => { if (!released) { released = true; onRelease(); } },
  };
}
interface MockTabRecord {
  state: AntiFanTab;
  focusedPane: SplitPaneId;
  view: {
    webContents: {
      isDestroyed: () => boolean;
      executeJavaScript: (script: string, ...args: unknown[]) => Promise<unknown>;
      capturePage: (rect?: unknown) => Promise<{ isEmpty: () => boolean; toPNG: () => Buffer; toJPEG?: () => Buffer; toDataURL: () => string; getSize: () => { width: number; height: number }; crop: (r: unknown) => unknown }>;
      findInPage: (text: string, options?: unknown) => void;
      stopFindInPage: (action: string) => void;
      loadURL: (url: string) => Promise<void>;
    };
  };
  mobileView?: any;
}

describe('TabDevToolsHost (Sub-Controller Unit Tests)', () => {
  function createMockContext() {
    const scriptsExecuted: string[] = [];
    let broadcastCount = 0;
    const tabs = new Map<string, MockTabRecord>();

    const mockWc = {
      id: 1,
      isDestroyed: () => false,
      executeJavaScript: async (script: string) => {
        scriptsExecuted.push(script);
        if (script.includes('document.documentElement ? document.documentElement.outerHTML')) {
          return '<html><body><h1>Hello Test</h1></body></html>';
        }
        if (script.includes('window.__antifanPickedElement')) {
          return null;
        }
        return undefined;
      },
      capturePage: async () => ({
        isEmpty: () => false,
        toPNG: () => makePng(1, 1),
        toJPEG: () => makePng(1, 1),
        toDataURL: () => `data:image/png;base64,${makePng(1, 1).toString('base64')}`,
        getSize: () => ({ width: 1, height: 1 }),
        crop: () => ({ isEmpty: () => false, toPNG: () => makePng(1, 1) }),
      }),
      findInPage: (text: string) => {
        scriptsExecuted.push(`findInPage:${text}`);
      },
      stopFindInPage: (action: string) => {
        scriptsExecuted.push(`stopFindInPage:${action}`);
      },
      loadURL: async (url: string) => {
        scriptsExecuted.push(`loadURL:${url.slice(0, 30)}`);
      },
    };

    const initialTab: MockTabRecord = {
      state: {
        id: 'tab-1',
        url: 'https://example.com/store',
        title: 'Example Store',
        isLoading: false,
        canGoBack: false,
        canGoForward: false,
        crashed: false,
        zoomFactor: 1,
        devicePresetId: 'responsive',
      },
      focusedPane: 'desktop',
      view: { webContents: mockWc },
    };
    tabs.set('tab-1', initialTab);

    let activeTabId = 'tab-1';

    const ctx: TabDevToolsContext = {
      getTabWebContents: (_tabId, _paneId) => mockWc as any,
      getTabRecord: (tabId) => tabs.get(tabId) as any,
      getActiveTabId: () => activeTabId,
      getAllTabs: () => tabs.entries() as any,
      broadcastState: () => {
        broadcastCount++;
      },
      getTabTerminalSession: () => 'session-1',
      visibleTerminalSessions: () => [],
      resolveTargetWorkspace: () => 'E:/Work/project',
      resolveAnnotationWorkspace: () => 'E:/Work/project',
      createTab: (url) => {
        const newId = `tab-${tabs.size + 1}`;
        tabs.set(newId, {
          state: {
            id: newId,
            url: url || 'about:blank',
            title: url || 'New Tab',
            isLoading: false,
            canGoBack: false,
            canGoForward: false,
            crashed: false,
            zoomFactor: 1,
            devicePresetId: 'responsive',
          },
          focusedPane: 'desktop',
          view: { webContents: mockWc },
        });
        return newId;
      },
      withTabAgentWorking: async (_tabId, action) => action(),
    };

    return { ctx, scriptsExecuted, getBroadcastCount: () => broadcastCount, tabs, mockWc };
  }

  it('1. toggles Font Finder, executes script on start, and cleans up on stop', () => {
    const { ctx, scriptsExecuted, getBroadcastCount } = createMockContext();
    const devTools = new TabDevToolsHost(ctx);

    assert.strictEqual(devTools.getIsFontFinderActive(), false);
    const started = devTools.toggleFontFinder();
    assert.strictEqual(started, true);
    assert.strictEqual(devTools.getIsFontFinderActive(), true);
    assert.strictEqual(getBroadcastCount(), 1);

    const stopped = devTools.toggleFontFinder();
    assert.strictEqual(stopped, false);
    assert.strictEqual(devTools.getIsFontFinderActive(), false);
    assert.strictEqual(getBroadcastCount(), 2);
    assert.ok(scriptsExecuted.some((s) => s.includes('__antifanFontFinderActive = false')));
  });
  it('1b. executes Font Finder on both desktop and mobile WebContents in split review mode', () => {
    const { ctx, scriptsExecuted, tabs } = createMockContext();
    const tab1 = tabs.get('tab-1')!;
    const mobileScripts: string[] = [];
    const mockMobileWc = {
      isDestroyed: () => false,
      executeJavaScript: async (script: string) => {
        mobileScripts.push(script);
        return undefined;
      },
    };
    tab1.state.splitMode = true;
    tab1.mobileView = { webContents: mockMobileWc } as any;

    const devTools = new TabDevToolsHost(ctx);
    devTools.startFontFinder();
    assert.strictEqual(devTools.getIsFontFinderActive(), true);
    assert.ok(scriptsExecuted.some((s) => s.includes('__antifanFontFinderActive')));
    assert.ok(mobileScripts.some((s) => s.includes('__antifanFontFinderActive')));

    devTools.stopFontFinder();
    assert.strictEqual(devTools.getIsFontFinderActive(), false);
    assert.ok(mobileScripts.some((s) => s.includes('__antifanFontFinderActive = false')));
  });

  it('1c. stopFontFinder cleans up all open tabs and mobile views in split mode', () => {
    const { ctx, scriptsExecuted, tabs } = createMockContext();
    ctx.createTab('https://example.com/tab2');
    const tab1 = tabs.get('tab-1')!;
    const mobileScripts: string[] = [];
    const mockMobileWc = {
      isDestroyed: () => false,
      executeJavaScript: async (script: string) => {
        mobileScripts.push(script);
        return undefined;
      },
    };
    tab1.state.splitMode = true;
    tab1.mobileView = { webContents: mockMobileWc } as unknown as MockTabRecord['mobileView'];

    const devTools = new TabDevToolsHost(ctx);
    devTools.setIsFontFinderActive(true);

    devTools.stopFontFinder();
    assert.strictEqual(devTools.getIsFontFinderActive(), false);
    assert.ok(scriptsExecuted.filter((s) => s.includes('__antifanFontFinderActive = false')).length >= 2);
    assert.ok(mobileScripts.some((s) => s.includes('__antifanFontFinderActive = false')));
  });

  it('1d. stopFontFinder resets active state so subsequent load does not re-inject', () => {
    const { ctx } = createMockContext();
    const devTools = new TabDevToolsHost(ctx);

    devTools.startFontFinder();
    assert.strictEqual(devTools.getIsFontFinderActive(), true);

    devTools.stopFontFinder();
    assert.strictEqual(devTools.getIsFontFinderActive(), false);

    const wouldReinject = devTools.getIsFontFinderActive();
    assert.strictEqual(wouldReinject, false);
  });


  it('2. toggles GPU Lens, captures snapshot, and cleans up', async () => {
    const { ctx, scriptsExecuted, getBroadcastCount } = createMockContext();
    const devTools = new TabDevToolsHost(ctx);

    assert.strictEqual(devTools.getIsLensActive(), false);
    await devTools.startLens();
    assert.strictEqual(devTools.getIsLensActive(), true);
    assert.strictEqual(getBroadcastCount(), 1);
    assert.ok(scriptsExecuted.some((s) => s.includes('__antifanLensUpdateSnapshot')));

    devTools.stopLens();
    assert.strictEqual(devTools.getIsLensActive(), false);
    assert.strictEqual(getBroadcastCount(), 2);
    assert.ok(scriptsExecuted.some((s) => s.includes('__antifanLensActive = false')));
  });

  it('2b. stopLens cleans up all open tabs and mobile views in split mode', () => {
    const { ctx, scriptsExecuted, tabs } = createMockContext();
    ctx.createTab('https://example.com/tab2');
    const tab1 = tabs.get('tab-1')!;
    const mobileScripts: string[] = [];
    const mockMobileWc = {
      isDestroyed: () => false,
      executeJavaScript: async (script: string) => {
        mobileScripts.push(script);
        return undefined;
      },
    };
    tab1.state.splitMode = true;
    tab1.mobileView = { webContents: mockMobileWc } as unknown as MockTabRecord['mobileView'];

    const devTools = new TabDevToolsHost(ctx);
    devTools.setIsLensActive(true);

    devTools.stopLens();
    assert.strictEqual(devTools.getIsLensActive(), false);
    assert.ok(scriptsExecuted.filter((s) => s.includes('__antifanLensCleanup')).length >= 2);
    assert.ok(mobileScripts.some((s) => s.includes('__antifanLensCleanup')));
  });

  it('2c. race condition: stopLens called during in-flight capturePage aborts lens injection', async () => {
    const { ctx, tabs } = createMockContext();
    const tab1 = tabs.get('tab-1')!;
    const scripts: string[] = [];
    let resolveCapture: () => void = () => {};
    const capturePromise = new Promise<void>((res) => { resolveCapture = res; });
    tab1.view.webContents.capturePage = async () => {
      await capturePromise;
      return {
        isEmpty: () => false,
        toPNG: () => Buffer.from(''),
        toDataURL: () => 'data:image/png;base64,mock',
        getSize: () => ({ width: 1, height: 1 }),
        crop: () => ({ isEmpty: () => false, toPNG: () => Buffer.from('') }),
      };
    };
    tab1.view.webContents.executeJavaScript = async (script: string) => {
      scripts.push(script);
      return undefined;
    };

    const devTools = new TabDevToolsHost(ctx);
    const startPromise = devTools.startLens();
    assert.strictEqual(devTools.getIsLensActive(), true);

    devTools.stopLens();
    assert.strictEqual(devTools.getIsLensActive(), false);

    resolveCapture();
    await startPromise;

    assert.strictEqual(devTools.getIsLensActive(), false);
    assert.ok(!scripts.some((s) => s.includes('const LENS_ID = \'antifan-gpu-lens\'')));
  });

  it('3. toggles Screen Ruler across all open tabs and cleans up grid', () => {
    const { ctx, scriptsExecuted, getBroadcastCount } = createMockContext();
    const devTools = new TabDevToolsHost(ctx);

    assert.strictEqual(devTools.getIsRulerActive(), false);
    devTools.startRuler();
    assert.strictEqual(devTools.getIsRulerActive(), true);
    assert.strictEqual(getBroadcastCount(), 1);

    devTools.stopRuler();
    assert.strictEqual(devTools.getIsRulerActive(), false);
    assert.strictEqual(getBroadcastCount(), 2);
    assert.ok(scriptsExecuted.some((s) => s.includes('__antifan_ruler_grid')));
  });

  it('4. manages element inspection lifecycle and stops cleanly', () => {
    const { ctx, scriptsExecuted, getBroadcastCount } = createMockContext();
    const devTools = new TabDevToolsHost(ctx);

    assert.strictEqual(devTools.getIsInspecting(), false);
    devTools.startInspect();
    assert.strictEqual(devTools.getIsInspecting(), true);
    assert.strictEqual(devTools.getInspectedTabId(), 'tab-1');
    assert.strictEqual(getBroadcastCount(), 1);

    devTools.stopInspect();
    assert.strictEqual(devTools.getIsInspecting(), false);
    assert.strictEqual(devTools.getInspectedTabId(), null);
    assert.strictEqual(getBroadcastCount(), 2);
    assert.ok(scriptsExecuted.some((s) => s.includes('__antifanPickerActive = false')));
  });

  it('4b. the inspect picker is fed the stamped, owner-scoped rows, folder facts included', () => {
    const { ctx, scriptsExecuted } = createMockContext();
    const stamped = { id: 'sess-folder', name: 'Terminal 1', state: 'running', folderKey: 'e:/work/x', folderLabel: 'x' };
    ctx.visibleTerminalSessions = () => [stamped] as never;
    new TabDevToolsHost(ctx).startInspect();
    const context = scriptsExecuted.find((s) => s.includes('__antifanTerminalContext'));
    assert.ok(context, 'the picker context script was injected');
    assert.ok(context.includes('"folderKey":"e:/work/x"'), 'folder facts reach the picker');
    assert.ok(context.includes('"id":"sess-folder"'));
  });

  it('5. captures screenshot, queries DOM, evaluates JS, and manages FindInPage', async () => {
    const { ctx, scriptsExecuted } = createMockContext();
    const devTools = new TabDevToolsHost(ctx);

    const screenshotBase64 = await devTools.captureScreenshot();
    assert.ok(screenshotBase64.length > 0);

    const dom = await devTools.getDom();
    assert.strictEqual(dom, '<html><body><h1>Hello Test</h1></body></html>');

    devTools.findInPage('search text');
    assert.ok(scriptsExecuted.includes('findInPage:search text'));

    devTools.stopFindInPage();
    assert.ok(scriptsExecuted.includes('stopFindInPage:clearSelection'));
  });

  it('6. generates view-source tab with skeleton and disposes cleanly', async () => {
    const { ctx, tabs } = createMockContext();
    const devTools = new TabDevToolsHost(ctx);

    const newTabId = await devTools.viewPageSource('tab-1');
    assert.ok(newTabId);
    assert.strictEqual(tabs.has(newTabId), true);

    const skeleton = devTools.renderPageSourceSkeletonHtml();
    assert.ok(skeleton.includes('VIEW SOURCE'));
    assert.ok(skeleton.includes('__antifanRenderSource'));
    assert.ok(skeleton.includes('id="srcSearchInput"'), 'Must include Ctrl+F search input');
    assert.ok(skeleton.includes('id="btnFormat"'), 'Must include Format toggle button');
    assert.ok(skeleton.includes('id="btnWrap"'), 'Must include Word Wrap toggle button');
    assert.ok(skeleton.includes('id="srcTable"'), 'Must include line numbers table');

    // Extract embedded script and ensure 100% valid ECMAScript without SyntaxError
    const scriptMatch = skeleton.match(/<script>([\s\S]*?)<\/script>/i);
    const scriptContent = (scriptMatch && scriptMatch[1]) || '';
    assert.ok(scriptContent.length > 0, 'Must contain embedded client script');
    assert.doesNotThrow(() => {
      new vm.Script(scriptContent);
    }, 'Embedded view-source script must be 100% valid ECMAScript without SyntaxError');
    devTools.dispose();
    assert.strictEqual(devTools.getIsInspecting(), false);
  });

  it('7. viewPageSource creates about:blank and triggers exactly one preloaded fetch without double network load', async () => {
    const { ctx, tabs, scriptsExecuted } = createMockContext();
    let createTabUrl = '';
    const origCreateTab = ctx.createTab;
    ctx.createTab = (url?: string, activate?: boolean) => {
      createTabUrl = url || '';
      return origCreateTab(url, activate);
    };

    const devTools = new TabDevToolsHost(ctx);
    let fetchCalls = 0;
    (devTools as any).fetchAndLoadPageSource = async (_wc: any, _url: string, _state: any, _html: string) => {
      fetchCalls++;
    };

    const newTabId = await devTools.viewPageSource('tab-1');
    assert.strictEqual(createTabUrl, 'about:blank', 'Must create tab with about:blank to prevent native double fetch');
    assert.strictEqual(fetchCalls, 1, 'fetchAndLoadPageSource must be invoked exactly once');
    const newTab = tabs.get(newTabId);
    assert.ok(newTab);
    assert.strictEqual(newTab.state.url, 'view-source:https://example.com/store');
  });

  it('8. injectAutoJsonViewer emits valid pure JavaScript without TypeScript keywords or syntax errors', () => {
    const { ctx } = createMockContext();
    const devTools = new TabDevToolsHost(ctx);
    let injectedScript = '';
    const mockWc = {
      isDestroyed: () => false,
      executeJavaScript: async (code: string) => {
        injectedScript = code;
        return undefined;
      },
    } as unknown as Electron.WebContents;

    devTools.injectAutoJsonViewer(mockWc);
    assert.ok(injectedScript.length > 0, 'Must inject AutoJsonViewer script');
    assert.doesNotThrow(() => {
      new vm.Script(injectedScript);
    }, 'Injected AutoJsonViewer script must be 100% valid ECMAScript without SyntaxError');
  });

  it('8b. injectAutoJsonViewer leaves HTML apps with inline JSON scripts alone and still renders raw JSON responses', () => {
    const { ctx } = createMockContext();
    const devTools = new TabDevToolsHost(ctx);
    let injectedScript = '';
    devTools.injectAutoJsonViewer({
      isDestroyed: () => false,
      executeJavaScript: async (code: string) => {
        injectedScript = code;
        return undefined;
      },
    } as unknown as Electron.WebContents);

    const run = (doc: { contentType: string; children: Array<{ tagName: string; textContent: string }>; textContent: string }) => {
      const element = () => ({ style: {} as Record<string, string>, addEventListener() {}, querySelectorAll: () => [], textContent: '' });
      const body = {
        children: doc.children,
        textContent: doc.textContent,
        innerText: '',
        innerHTML: '<div id="__next"></div>',
      };
      const window: Record<string, unknown> = {};
      const document = {
        contentType: doc.contentType,
        body,
        head: { appendChild() {} },
        createElement: element,
        getElementById: element,
      };
      vm.runInNewContext(injectedScript, { window, document, navigator: { clipboard: { writeText() {} } }, setTimeout });
      return { injected: window.__masterJsonInjected === true, html: body.innerHTML };
    };

    const nextData = '{"props":{"pageProps":{}},"page":"/store","buildId":"x"}';
    const hydratingApp = run({
      contentType: 'text/html',
      children: [{ tagName: 'DIV', textContent: '' }, { tagName: 'SCRIPT', textContent: nextData }],
      textContent: nextData,
    });
    assert.strictEqual(hydratingApp.injected, false, 'An HTML page must never be replaced by its inline __NEXT_DATA__ JSON');
    assert.strictEqual(hydratingApp.html, '<div id="__next"></div>');

    const rawJson = run({
      contentType: 'application/json',
      children: [{ tagName: 'PRE', textContent: '{"ok":true}' }],
      textContent: '{"ok":true}',
    });
    assert.strictEqual(rawJson.injected, true, 'A raw JSON response must still get the tree viewer');
    assert.ok(rawJson.html.includes('jvTree'));
  });

  it('9. withDeviceMetricsOverride executes CDP Emulation commands and clears metrics in finally', async () => {
    const { ctx } = createMockContext();
    const devTools = new TabDevToolsHost(ctx);

    const cdpCommands: Array<{ method: string; params?: unknown }> = [];
    (devTools as unknown as { sendCdpCommand: (wc: unknown, method: string, params?: unknown) => Promise<unknown> }).sendCdpCommand = async (_wc, method, params) => {
      cdpCommands.push({ method, params });
      return {};
    };

    let actionExecuted = false;
    const result = await devTools.withDeviceMetricsOverride('tab-1', { width: 768, height: 1024, mobile: true }, async () => {
      actionExecuted = true;
      return 'action-result';
    });

    assert.strictEqual(actionExecuted, true);
    assert.strictEqual(result, 'action-result');
    assert.strictEqual(cdpCommands.length, 2);
    const cmd0 = cdpCommands[0];
    const cmd1 = cdpCommands[1];
    assert.ok(cmd0);
    assert.ok(cmd1);
    assert.strictEqual(cmd0.method, 'Emulation.setDeviceMetricsOverride');
    // The override lays the page out; the pane's bounds keep owning the surface size.
    assert.deepStrictEqual(cmd0.params, {
      width: 768,
      height: 1024,
      deviceScaleFactor: 1,
      mobile: true,
      dontSetVisibleSize: true,
    });
    assert.strictEqual(cmd1.method, 'Emulation.clearDeviceMetricsOverride');
  });

  it('10. captureScreenshot with fullPage: true issues exactly one CDP Page.captureScreenshot with fromSurface true and captureBeyondViewport true', async () => {
    const { ctx } = createMockContext();
    const devTools = new TabDevToolsHost(ctx);

    const cdpCommands: Array<{ method: string; params?: unknown }> = [];
    (devTools as unknown as { sendCdpCommand: (wc: unknown, method: string, params?: unknown) => Promise<unknown> }).sendCdpCommand = async (_wc, method, params) => {
      cdpCommands.push({ method, params });
      const expression =
        params && typeof params === 'object' && 'expression' in params && typeof params.expression === 'string'
          ? params.expression
          : '';
      if (method === 'Runtime.evaluate') {
        if (expression.includes('devicePixelRatio')) {
          return { result: { value: { dpr: 1, vw: 40, vh: 30 } } };
        }
        if (expression.includes('scrollHeight')) {
          return { result: { value: 300 } };
        }
      }
      if (method === 'Page.captureScreenshot') {
        return { data: makePng(40, 300).toString('base64') };
      }
      return {};
    };

    const base64 = await devTools.captureScreenshot(undefined, 'tab-1', 'desktop', { fullPage: true });
    assert.ok(base64.length > 0);

    const pageCaptureCmds = cdpCommands.filter((c) => c.method === 'Page.captureScreenshot');
    assert.strictEqual(pageCaptureCmds.length, 1, 'Canonical full-page capture must issue exactly one Page.captureScreenshot');
    const params = pageCaptureCmds[0]?.params;
    assert.ok(params && typeof params === 'object');
    // fromSurface:true is required for a document-tall clip: live CDP on the
    // windowed Electron runtime returned a 1440x900 renderer view for a
    // 1440x2200 clip with fromSurface:false, while fromSurface:true returned
    // the full 1440x2200 raster.
    assert.strictEqual('fromSurface' in params && params.fromSurface, true, 'Non-viewport captures must rasterize from the compositor surface');
    assert.strictEqual('captureBeyondViewport' in params && params.captureBeyondViewport, true, 'captureBeyondViewport must be true to capture the document');
    const clip = 'clip' in params ? params.clip : undefined;
    assert.deepStrictEqual(clip, { x: 0, y: 0, width: 40, height: 300, scale: 1 });
  });

  it('11. captureScreenshot with fullPage: true derives clip geometry from DOM scrollHeight, not truncated layout metrics', async () => {
    const { ctx } = createMockContext();
    const devTools = new TabDevToolsHost(ctx);

    const cdpCommands: Array<{ method: string; params?: unknown }> = [];
    (devTools as unknown as { sendCdpCommand: (wc: unknown, method: string, params?: unknown) => Promise<unknown> }).sendCdpCommand = async (_wc, method, params) => {
      cdpCommands.push({ method, params });
      const expression =
        params && typeof params === 'object' && 'expression' in params && typeof params.expression === 'string'
          ? params.expression
          : '';
      if (method === 'Page.getLayoutMetrics') {
        return {
          contentSize: { width: 20, height: 10 },
          layoutViewport: { clientWidth: 20, clientHeight: 10 },
        };
      }
      if (method === 'Runtime.evaluate') {
        if (expression.includes('devicePixelRatio')) {
          return { result: { value: { dpr: 1, vw: 20, vh: 10 } } };
        }
        if (expression.includes('scrollHeight')) {
          return { result: { value: 5800 } };
        }
      }
      if (method === 'Page.captureScreenshot') {
        return { data: makePng(20, 5800).toString('base64') };
      }
      return {};
    };

    const base64 = await devTools.captureScreenshot(undefined, 'tab-1', 'desktop', { fullPage: true });
    assert.ok(base64.length > 0);

    // The session layout metrics are read as the geometry-transaction baseline, but they
    // are truncated to the 10px viewport here: a full-page clip that used them would be
    // 10px tall, so the 5800px assertion below is what proves they do not drive it.
    const pageCaptureCmds = cdpCommands.filter((c) => c.method === 'Page.captureScreenshot');
    assert.strictEqual(pageCaptureCmds.length, 1);
    const params = pageCaptureCmds[0]?.params;
    assert.ok(params && typeof params === 'object' && 'clip' in params && params.clip && typeof params.clip === 'object');
    const clip = params.clip;
    assert.strictEqual('width' in clip ? clip.width : undefined, 20);
    assert.strictEqual('height' in clip ? clip.height : undefined, 5800, 'Height must come from DOM scrollHeight 5800, not the truncated 10px viewport');
  });

  it('fails fast with TARGET_BUSY_DRAINING and bounds admission during unsettled command', async () => {
    const { ctx } = createMockContext();
    let attached = false;
    const calls: string[] = [];
    const { promise: screenshotPromise, resolve: resolveScreenshot } = Promise.withResolvers<unknown>();

    const mockWc = {
      id: 500,
      isDestroyed: () => false,
      on: () => {},
      removeListener: () => {},
      debugger: {
        isAttached: () => attached,
        attach: () => { attached = true; },
        once: () => {},
        on: () => {},
        removeListener: () => {},
        sendCommand: (method: string) => {
          calls.push(method);
          return method === 'Page.captureScreenshot'
            ? screenshotPromise
            : Promise.resolve({ ok: true });
        },
      },
    } as unknown as Electron.WebContents;
    ctx.getTabWebContents = () => mockWc;
    const devTools = new TabDevToolsHost(ctx);

    // Command 1 times out from caller perspective while still unresolved in Chromium
    await assert.rejects(
      devTools.sendCdpCommand(mockWc, 'Page.captureScreenshot', {}, 5),
      /timed out/
    );

    // Target is now draining Command 1
    assert.strictEqual(devTools.getStats().drainingTargetCount, 1);

    // 50 repeated calls during the draining period must all fail-fast without enqueueing
    for (let i = 0; i < 50; i++) {
      await assert.rejects(
        devTools.sendCdpCommand(mockWc, 'DOM.enable', {}, 50),
        (err: unknown) => err instanceof CaptureError && err.code === 'TARGET_BUSY_DRAINING' && /TARGET_BUSY_DRAINING/.test(err.message)
      );
    }

    // Underlying debugger.sendCommand was NOT called again; call count remains exactly 1
    assert.deepStrictEqual(calls, ['Page.captureScreenshot']);
    assert.strictEqual(devTools.getStats().queuedTargetCount, 1, 'Queue must retain pending drain promise during quarantine');
    assert.strictEqual(devTools.getStats().drainingTargetCount, 1, 'Target must be marked as draining');

    // Now simulate Command 1 finally settling in Chromium
    resolveScreenshot({ data: 'done' });

    // Yield so microtasks run
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });

    // Draining state and queue entry are cleared once settled
    assert.strictEqual(devTools.getStats().drainingTargetCount, 0, 'Draining state must be cleared after settlement');
    assert.strictEqual(devTools.getStats().queuedTargetCount, 0, 'Queue must be drained and deleted after settlement');
    // Now a fresh command 3 can be admitted and dispatched
    const res = await devTools.sendCdpCommand(mockWc, 'DOM.enable', {}, 50) as { ok: boolean };
    assert.strictEqual(res.ok, true);
    assert.deepStrictEqual(calls, ['Page.captureScreenshot', 'DOM.enable']);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.strictEqual(devTools.getStats().queuedTargetCount, 0);
  });

  it('prevents stale settlement from clearing draining state of a newer command on recycled target ID', async () => {
    const { ctx } = createMockContext();
    let attached1 = false;
    let detachCb1: (() => void) | undefined;
    const { promise: p1, resolve: resolveP1 } = Promise.withResolvers<unknown>();
    const { promise: p2, resolve: resolveP2 } = Promise.withResolvers<unknown>();

    const mockWc1 = {
      id: 505,
      isDestroyed: () => false,
      on: () => {},
      removeListener: () => {},
      debugger: {
        isAttached: () => attached1,
        attach: () => { attached1 = true; },
        once: (event: string, cb: () => void) => {
          if (event === 'detach') detachCb1 = cb;
        },
        on: () => {},
        removeListener: () => {},
        sendCommand: () => p1,
      },
    } as unknown as Electron.WebContents;

    let attached2 = false;
    const mockWc2 = {
      id: 505, // Same recycled numeric ID
      isDestroyed: () => false,
      on: () => {},
      removeListener: () => {},
      debugger: {
        isAttached: () => attached2,
        attach: () => { attached2 = true; },
        once: () => {},
        on: () => {},
        removeListener: () => {},
        sendCommand: () => p2,
      },
    } as unknown as Electron.WebContents;

    ctx.getTabWebContents = () => mockWc1;
    const devTools = new TabDevToolsHost(ctx);

    // Command 1 on wc1 times out
    await assert.rejects(
      devTools.sendCdpCommand(mockWc1, 'Cmd.one', {}, 5),
      /timed out/
    );
    assert.strictEqual(devTools.getStats().drainingTargetCount, 1);

    // wc1 detaches (e.g., navigation or crash), clearing maps for 505
    detachCb1?.();
    assert.strictEqual(devTools.getStats().drainingTargetCount, 0);

    // wc2 is created with the same recycled numeric id (505); Command 2 times out on wc2
    await assert.rejects(
      devTools.sendCdpCommand(mockWc2, 'Cmd.two', {}, 5),
      /timed out/
    );
    assert.strictEqual(devTools.getStats().drainingTargetCount, 1);

    // Now Command 1 on wc1 finally settles late in Chromium
    resolveP1({ ok: true });
    await new Promise<void>((resolve) => setImmediate(resolve));

    // Stale resolution of Command 1 must NOT clear Command 2's draining token on recycled id 505
    assert.strictEqual(devTools.getStats().drainingTargetCount, 1, 'Draining count must stay 1 for Cmd.two due to token fencing');

    // Resolving Command 2 clears the draining state because tokens match
    resolveP2({ ok: true });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.strictEqual(devTools.getStats().drainingTargetCount, 0);
  });

  it('serializes normal in-flight commands when neither times out', async () => {
    const { ctx } = createMockContext();
    let attached = false;
    const calls: string[] = [];
    const { promise: cmd1Promise, resolve: resolveCmd1 } = Promise.withResolvers<unknown>();

    const mockWc = {
      id: 501,
      isDestroyed: () => false,
      on: () => {},
      removeListener: () => {},
      debugger: {
        isAttached: () => attached,
        attach: () => { attached = true; },
        once: () => {},
        on: () => {},
        removeListener: () => {},
        sendCommand: (method: string) => {
          calls.push(method);
          return method === 'DOM.getDocument'
            ? cmd1Promise
            : Promise.resolve({ ok: true });
        },
      },
    } as unknown as Electron.WebContents;
    ctx.getTabWebContents = () => mockWc;
    const devTools = new TabDevToolsHost(ctx);

    // Command 1 is dispatched and in-flight
    const p1 = devTools.sendCdpCommand(mockWc, 'DOM.getDocument', {}, 100);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepStrictEqual(calls, ['DOM.getDocument']);

    // Command 2 is enqueued behind Command 1 before Command 1 settles
    const p2 = devTools.sendCdpCommand(mockWc, 'DOM.enable', {}, 100);
    await new Promise<void>((resolve) => setImmediate(resolve));

    // Command 2 must not have started yet
    assert.deepStrictEqual(calls, ['DOM.getDocument']);

    // Command 1 resolves
    resolveCmd1({ root: { nodeId: 1 } });
    await p1;

    // Command 2 executes and resolves
    const r2 = await p2 as { ok: boolean };
    assert.strictEqual(r2.ok, true);
    assert.deepStrictEqual(calls, ['DOM.getDocument', 'DOM.enable']);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.strictEqual(devTools.getStats().queuedTargetCount, 0);
  });

  it('advances the queue when underlying command rejects, clearing queue telemetry', async () => {
    const { ctx } = createMockContext();
    let attached = false;
    const calls: string[] = [];

    const mockWc = {
      id: 502,
      isDestroyed: () => false,
      on: () => {},
      removeListener: () => {},
      debugger: {
        isAttached: () => attached,
        attach: () => { attached = true; },
        once: () => {},
        on: () => {},
        removeListener: () => {},
        sendCommand: (method: string) => {
          calls.push(method);
          return method === 'Failing.method'
            ? Promise.reject(new Error('CDP target internal error'))
            : Promise.resolve({ ok: true });
        },
      },
    } as unknown as Electron.WebContents;
    ctx.getTabWebContents = () => mockWc;
    const devTools = new TabDevToolsHost(ctx);

    // Command 1 fails at Chromium debugger level
    await assert.rejects(
      devTools.sendCdpCommand(mockWc, 'Failing.method', {}, 50),
      /CDP target internal error/
    );

    // Command 2 is enqueued and must execute cleanly without deadlock
    const res = await devTools.sendCdpCommand(mockWc, 'DOM.enable', {}, 50) as { ok: boolean };
    assert.strictEqual(res.ok, true);
    assert.deepStrictEqual(calls, ['Failing.method', 'DOM.enable']);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.strictEqual(devTools.getStats().queuedTargetCount, 0, 'Queue telemetry must be 0 after drain');
  });

  it('12. enriches matched rules from live stylesheet headers and clears provenance on navigation', async () => {
    const { ctx } = createMockContext();
    let attached = false;
    let onMessage: ((event: unknown, method: string, params: Record<string, unknown>) => void) | undefined;
    let onNavigate: (() => void) | undefined;
    let removedMessage: unknown;
    let removedNavigate: unknown;
    let matchedCalls = 0;
    const mockWc: any = {
      id: 501,
      isDestroyed: () => false,
      on: (event: string, callback: () => void) => {
        if (event === 'did-navigate') onNavigate = callback;
      },
      removeListener: (event: string, callback: unknown) => {
        if (event === 'did-navigate') removedNavigate = callback;
      },
      debugger: {
        isAttached: () => attached,
        attach: () => { attached = true; },
        detach: () => { attached = false; },
        once: () => {},
        on: (event: string, callback: typeof onMessage) => {
          if (event === 'message') onMessage = callback;
        },
        removeListener: (event: string, callback: unknown) => {
          if (event === 'message') removedMessage = callback;
        },
        sendCommand: async (method: string) => {
          if (method === 'DOM.getDocument') return { root: { nodeId: 1 } };
          if (method === 'DOM.querySelector') return { nodeId: 2 };
          if (method === 'CSS.getMatchedStylesForNode') {
            matchedCalls++;
            return {
              matchedCSSRules: [{
                rule: {
                  styleSheetId: 'sheet-live',
                  selectorList: { selectors: [{ text: '.card' }] },
                  style: { cssProperties: [{ name: 'color', value: 'red', range: { startLine: 3, startColumn: 1 } }] },
                },
              }],
            };
          }
          return {};
        },
      },
    };
    ctx.getTabWebContents = () => mockWc;
    const devTools = new TabDevToolsHost(ctx);

    await devTools.sendCdpCommand(mockWc, 'CSS.enable');
    assert.ok(onMessage);
    onMessage({}, 'CSS.styleSheetAdded', { header: { styleSheetId: 'sheet-live', sourceURL: 'http://127.0.0.1/assets/card.css' } });
    const enriched = await devTools.getMatchedStylesForNode(mockWc, { selector: '.card' }) as any;
    assert.strictEqual(enriched.matchedCSSRules[0].rule.sourceUrl, 'http://127.0.0.1/assets/card.css');

    assert.ok(onNavigate);
    onNavigate();
    const afterNavigation = await devTools.getMatchedStylesForNode(mockWc, { selector: '.card' }) as any;
    assert.strictEqual(afterNavigation.matchedCSSRules[0].rule.sourceUrl, undefined);
    assert.strictEqual(matchedCalls, 2);

    devTools.dispose();
    assert.strictEqual(removedMessage, onMessage);
    assert.strictEqual(removedNavigate, onNavigate);
  });

  it('13. captureVerificationScreenshot on background desktop tab wraps in runWithAttachedTabView with desktop view and isMobile false', async () => {
    const { ctx, tabs } = createMockContext();
    ctx.createTab('https://example.com/bg');
    const tab2 = tabs.get('tab-2')!;

    const attachCalls: Array<{ view: unknown; isMobile?: boolean }> = [];
    ctx.runWithAttachedTabView = async <T>(_view: unknown, action: () => Promise<T>, isMobile?: boolean): Promise<T> => {
      attachCalls.push({ view: _view, isMobile });
      return await action();
    };

    const devTools = new TabDevToolsHost(ctx);
    const cdpCommands: Array<{ method: string; params?: unknown }> = [];
    (devTools as unknown as { sendCdpCommand: (wc: unknown, method: string, params?: unknown) => Promise<unknown> }).sendCdpCommand = async (_wc, method, params) => {
      cdpCommands.push({ method, params });
      if (method === 'Runtime.evaluate') {
        return { result: { value: { dpr: 2, vw: 3, vh: 2 } } };
      }
      if (method === 'Page.captureScreenshot') {
        return { data: makePng(6, 4).toString('base64') };
      }
      return {};
    };

    const envelope = await devTools.captureVerificationScreenshot(undefined, 'tab-2', 'desktop');
    assert.strictEqual(envelope.backend, 'cdp');
    assert.strictEqual(envelope.dpr, 2);
    assert.strictEqual(envelope.captureMode, 'viewport');
    assert.deepStrictEqual(envelope.cssViewport, { width: 3, height: 2 });
    assert.deepStrictEqual(envelope.cssCaptureSize, { width: 3, height: 2 });
    assert.deepStrictEqual(envelope.rasterSize, { width: 6, height: 4 });

    // Every step that needs pixels — the geometry baseline probe, the pre-capture
    // settle and the raster — attaches the tab view in place, and never the mobile
    // view: the attach is temporary per step, so more than one is expected.
    assert.ok(attachCalls.length >= 1, 'A background capture must attach the target view in place');
    assert.ok(attachCalls.every((c) => c.view === tab2.view), 'Only the tab view may be attached');
    assert.ok(attachCalls.every((c) => c.isMobile === false), 'A desktop capture must not attach as mobile');
    assert.strictEqual(attachCalls[attachCalls.length - 1]?.view, tab2.view);

    const capCmd = cdpCommands.find((c) => c.method === 'Page.captureScreenshot');
    assert.ok(capCmd);
    const params = capCmd.params;
    assert.ok(params && typeof params === 'object');
    // Background desktop tab is wrapped in runWithAttachedTabView: the tab view is
    // attached at viewport bounds, so this is a viewport capture — fromSurface:true
    // (rasterize the attached view's compositor surface) and captureBeyondViewport:false
    // (do not capture pixels beyond the sized viewport). fullPage captures set
    // captureBeyondViewport:true separately. fromSurface is never false: that is
    // Chromium's native-window snapshot path, so fromSurface: true is always required.
    assert.strictEqual('fromSurface' in params && params.fromSurface, true);
    assert.strictEqual('captureBeyondViewport' in params && params.captureBeyondViewport, false);
  });

  it('14. captureVerificationScreenshot on background mobile pane wraps in runWithAttachedTabView with mobileView and isMobile true', async () => {
    const { ctx, tabs } = createMockContext();
    ctx.createTab('https://example.com/bg');
    const tab2 = tabs.get('tab-2')!;
    const mockMobileWc = { isDestroyed: () => false };
    tab2.mobileView = { webContents: mockMobileWc, getBounds: () => ({ width: 375, height: 667 }), setBounds: () => {} };
    const origGetWc = ctx.getTabWebContents;
    ctx.getTabWebContents = (tabId, pane) => {
      if (tabId === 'tab-2' && pane === 'mobile') return mockMobileWc as unknown as Electron.WebContents;
      return origGetWc(tabId, pane);
    };

    const attachCalls: Array<{ view: unknown; isMobile?: boolean }> = [];
    ctx.runWithAttachedTabView = async <T>(_view: unknown, action: () => Promise<T>, isMobile?: boolean): Promise<T> => {
      attachCalls.push({ view: _view, isMobile });
      return await action();
    };

    const devTools = new TabDevToolsHost(ctx);
    (devTools as unknown as { sendCdpCommand: (wc: unknown, method: string, params?: unknown) => Promise<unknown> }).sendCdpCommand = async (_wc, method) => {
      if (method === 'Runtime.evaluate') {
        return { result: { value: { dpr: 3, vw: 2, vh: 3 } } };
      }
      if (method === 'Page.captureScreenshot') {
        return { data: makePng(6, 9).toString('base64') };
      }
      return {};
    };

    const envelope = await devTools.captureVerificationScreenshot(undefined, 'tab-2', 'mobile');
    assert.strictEqual(envelope.backend, 'cdp');
    assert.strictEqual(envelope.dpr, 3);
    assert.strictEqual(envelope.captureMode, 'viewport');
    assert.deepStrictEqual(envelope.cssCaptureSize, { width: 2, height: 3 });
    assert.deepStrictEqual(envelope.rasterSize, { width: 6, height: 9 });

    assert.ok(attachCalls.every((c) => c.view === tab2.mobileView), 'A mobile-pane capture must only attach the mobile view');
    assert.ok(attachCalls.some((c) => c.isMobile === true), 'A mobile-pane capture must attach as mobile');
  });

  it('15. captureVerificationScreenshot on foreground tab executes directly without invoking runWithAttachedTabView', async () => {
    const { ctx } = createMockContext();
    let attachCount = 0;
    ctx.runWithAttachedTabView = async <T>(_view: unknown, action: () => Promise<T>): Promise<T> => {
      attachCount++;
      return await action();
    };

    const devTools = new TabDevToolsHost(ctx);
    const cdpCommands: Array<{ method: string; params?: unknown }> = [];
    (devTools as unknown as { sendCdpCommand: (wc: unknown, method: string, params?: unknown) => Promise<unknown> }).sendCdpCommand = async (_wc, method, params) => {
      cdpCommands.push({ method, params });
      if (method === 'Runtime.evaluate') {
        return { result: { value: { dpr: 1, vw: 4, vh: 3 } } };
      }
      if (method === 'Page.captureScreenshot') {
        return { data: makePng(4, 3).toString('base64') };
      }
      return {};
    };

    const envelope = await devTools.captureVerificationScreenshot(undefined, 'tab-1', 'desktop');
    assert.strictEqual(envelope.backend, 'cdp');
    assert.strictEqual(envelope.captureMode, 'viewport');
    assert.deepStrictEqual(envelope.cssCaptureSize, { width: 4, height: 3 });
    assert.deepStrictEqual(envelope.rasterSize, { width: 4, height: 3 });

    assert.strictEqual(attachCount, 0, 'Foreground capture must not attach view');

    const capCmd = cdpCommands.find((c) => c.method === 'Page.captureScreenshot');
    assert.ok(capCmd);
    const params = capCmd.params;
    assert.ok(params && typeof params === 'object');
    // Viewport mode takes the same surface path as document/clip modes: fromSurface:true
    // captures the foreground view's own compositor surface (no beyond-viewport raster).
    // fromSurface:false is never requested — that native-window snapshot path
    // requires a native window and can crash on background views.
    assert.strictEqual('fromSurface' in params && params.fromSurface, true);
    assert.strictEqual('captureBeyondViewport' in params && params.captureBeyondViewport, false);
  });

  it('16. rect wins over fullPage: clip capture carries the requested rect and one captureBeyondViewport call', async () => {
    const { ctx } = createMockContext();
    const devTools = new TabDevToolsHost(ctx);

    const cdpCommands: Array<{ method: string; params?: unknown }> = [];
    (devTools as unknown as { sendCdpCommand: (wc: unknown, method: string, params?: unknown) => Promise<unknown> }).sendCdpCommand = async (_wc, method, params) => {
      cdpCommands.push({ method, params });
      if (method === 'Page.getLayoutMetrics') {
        return { cssLayoutViewport: { clientWidth: 100, clientHeight: 80 } };
      }
      if (method === 'Runtime.evaluate') {
        return { result: { value: { dpr: 1, vw: 100, vh: 80 } } };
      }
      if (method === 'Page.captureScreenshot') {
        return { data: makePng(30, 20).toString('base64') };
      }
      return {};
    };

    const rect = { x: 10, y: 20, width: 30, height: 20 };
    const envelope = await devTools.captureVerificationScreenshot(rect, 'tab-1', 'desktop', { fullPage: true });

    assert.strictEqual(envelope.captureMode, 'clip');
    assert.deepStrictEqual(envelope.cssCaptureSize, { width: 30, height: 20 });
    assert.deepStrictEqual(envelope.cssViewport, { width: 100, height: 80 });
    assert.deepStrictEqual(envelope.rasterSize, { width: 30, height: 20 });

    const pageCaptureCmds = cdpCommands.filter((c) => c.method === 'Page.captureScreenshot');
    assert.strictEqual(pageCaptureCmds.length, 1, 'Clip capture must issue exactly one Page.captureScreenshot');
    const params = pageCaptureCmds[0]?.params;
    assert.ok(params && typeof params === 'object');
    assert.strictEqual('fromSurface' in params && params.fromSurface, true, 'Clip capture must rasterize from the compositor surface');
    assert.strictEqual('captureBeyondViewport' in params && params.captureBeyondViewport, true);
    const clip = 'clip' in params ? params.clip : undefined;
    assert.deepStrictEqual(clip, { x: 10, y: 20, width: 30, height: 20, scale: 1 });
  });

  it('17. full-page capture uses the CDP surface transaction', async () => {
    const { ctx, tabs } = createMockContext();
    const tab = tabs.get('tab-1');
    assert.ok(tab);

    const devTools = new TabDevToolsHost(ctx);
    const cdpCommands: Array<{ method: string; params?: unknown }> = [];
    (devTools as unknown as { sendCdpCommand: (wc: unknown, method: string, params?: unknown) => Promise<unknown> }).sendCdpCommand = async (_wc, method, params) => {
      cdpCommands.push({ method, params });
      const expression =
        params && typeof params === 'object' && 'expression' in params && typeof params.expression === 'string'
          ? params.expression
          : '';
      if (method === 'Runtime.evaluate') {
        if (expression.includes('devicePixelRatio')) {
          return { result: { value: { dpr: 1, vw: 800, vh: 600 } } };
        }
        if (expression.includes('scrollHeight')) {
          return { result: { value: 2400 } };
        }
      }
      if (method === 'Page.captureScreenshot') {
        return { data: makePng(800, 2400).toString('base64') };
      }
      return {};
    };

    const envelope = await devTools.captureVerificationScreenshot(undefined, 'tab-1', 'desktop', { fullPage: true });

    assert.strictEqual(envelope.backend, 'cdp');
    assert.strictEqual(envelope.captureMode, 'full-page');
    assert.deepStrictEqual(envelope.cssViewport, { width: 800, height: 600 });
    assert.deepStrictEqual(envelope.cssCaptureSize, { width: 800, height: 2400 });
    assert.deepStrictEqual(envelope.rasterSize, { width: 800, height: 2400 });
    const pageCaptureCmds = cdpCommands.filter((c) => c.method === 'Page.captureScreenshot');
    assert.strictEqual(pageCaptureCmds.length, 1, 'Full-page capture must issue exactly one Page.captureScreenshot');
    const params = pageCaptureCmds[0]?.params;
    assert.ok(params && typeof params === 'object');
    assert.strictEqual('fromSurface' in params && params.fromSurface, true);
    assert.strictEqual('captureBeyondViewport' in params && params.captureBeyondViewport, true);
    assert.deepStrictEqual('clip' in params ? params.clip : undefined, { x: 0, y: 0, width: 800, height: 2400, scale: 1 });
  });

  it('18. full-page geometry beyond the stitched-pixel budget is rejected with zero capture calls', async () => {
    const { ctx } = createMockContext();
    const devTools = new TabDevToolsHost(ctx);

    const cdpCommands: string[] = [];
    (devTools as unknown as { sendCdpCommand: (wc: unknown, method: string, params?: unknown) => Promise<unknown> }).sendCdpCommand = async (_wc, method, params) => {
      cdpCommands.push(method);
      if (method === 'Runtime.evaluate') {
        const expression =
          params && typeof params === 'object' && 'expression' in params && typeof params.expression === 'string'
            ? params.expression
            : '';
        if (expression.includes('devicePixelRatio')) {
          return { result: { value: { dpr: 1, vw: 1200, vh: 800 } } };
        }
        if (expression.includes('scrollHeight')) {
          return { result: { value: 200000 } };
        }
      }
      return {};
    };

    await assert.rejects(
      () => devTools.captureVerificationScreenshot(undefined, 'tab-1', 'desktop', { fullPage: true }),
      (err: unknown) => err instanceof CaptureError && err.code === 'FULLPAGE_CAPTURE_UNSUPPORTED_GEOMETRY'
    );
    assert.strictEqual(cdpCommands.includes('Page.captureScreenshot'), false, 'Geometry rejection must happen before any capture');
  });

  it('19. an empty CDP screenshot payload surfaces CAPTURE_EMPTY_PAYLOAD', async () => {
    const { ctx } = createMockContext();
    const devTools = new TabDevToolsHost(ctx);
    (devTools as unknown as { sendCdpCommand: (wc: unknown, method: string, params?: unknown) => Promise<unknown> }).sendCdpCommand = async (_wc, method) => {
      if (method === 'Runtime.evaluate') {
        return { result: { value: { dpr: 1, vw: 4, vh: 4 } } };
      }
      if (method === 'Page.captureScreenshot') {
        return { data: '' };
      }
      return {};
    };

    await assert.rejects(
      () => devTools.captureVerificationScreenshot(undefined, 'tab-1', 'desktop'),
      (err: unknown) => err instanceof CaptureError && err.code === 'CAPTURE_EMPTY_PAYLOAD'
    );
  });

  it('20. a truncated PNG payload surfaces CAPTURE_PNG_TRUNCATED', async () => {
    const { ctx } = createMockContext();
    const devTools = new TabDevToolsHost(ctx);
    const truncated = makePng(4, 4).subarray(0, 30).toString('base64');
    (devTools as unknown as { sendCdpCommand: (wc: unknown, method: string, params?: unknown) => Promise<unknown> }).sendCdpCommand = async (_wc, method) => {
      if (method === 'Runtime.evaluate') {
        return { result: { value: { dpr: 1, vw: 4, vh: 4 } } };
      }
      if (method === 'Page.captureScreenshot') {
        return { data: truncated };
      }
      return {};
    };

    await assert.rejects(
      () => devTools.captureVerificationScreenshot(undefined, 'tab-1', 'desktop'),
      (err: unknown) => err instanceof CaptureError && err.code === 'CAPTURE_PNG_TRUNCATED'
    );
  });

  it('21. raster bytes that do not match CSS x DPR x zoom surface CAPTURE_SCALE_MISMATCH', async () => {
    const { ctx } = createMockContext();
    const devTools = new TabDevToolsHost(ctx);
    (devTools as unknown as { sendCdpCommand: (wc: unknown, method: string, params?: unknown) => Promise<unknown> }).sendCdpCommand = async (_wc, method) => {
      if (method === 'Runtime.evaluate') {
        return { result: { value: { dpr: 1, vw: 100, vh: 80 } } };
      }
      if (method === 'Page.captureScreenshot') {
        return { data: makePng(50, 80).toString('base64') };
      }
      return {};
    };

    await assert.rejects(
      () => devTools.captureVerificationScreenshot(undefined, 'tab-1', 'desktop'),
      (err: unknown) => err instanceof CaptureError && err.code === 'CAPTURE_SCALE_MISMATCH'
    );
  });

  it('22. a CDP capture timeout surfaces CAPTURE_TIMEOUT and quarantines the target as draining', async () => {
    const { ctx } = createMockContext();
    let attached = false;
    const { promise: screenshotPromise, resolve: resolveScreenshot } = Promise.withResolvers<unknown>();
    const mockWc = {
      id: 600,
      isDestroyed: () => false,
      on: () => {},
      removeListener: () => {},
      executeJavaScript: async () => undefined,
      debugger: {
        isAttached: () => attached,
        attach: () => { attached = true; },
        once: () => {},
        on: () => {},
        removeListener: () => {},
        sendCommand: (method: string) =>
          method === 'Page.captureScreenshot'
            ? screenshotPromise
            : Promise.resolve({ result: { value: { dpr: 1, vw: 4, vh: 4 } } }),
      },
    } as unknown as Electron.WebContents;
    ctx.getTabWebContents = () => mockWc;
    const devTools = new TabDevToolsHost(ctx);
    // The native tier has to ANSWER here, or the capture path never reaches the CDP
    // timeout mapping: a viewport capture whose native raster did not answer is given a
    // short probe bound and any CDP failure in that state is reported as a missing
    // render surface (NO_RENDER_SURFACE), which is correct for that case and would mask
    // the mapping this test pins. An answer whose dimensions do not match the measured
    // 4x4 CSS surface keeps the native result unused, so the CDP tier is the failing one.
    const devToolsInternals = devTools as unknown as { captureNativeViewportRaster: () => Promise<{ bytes: Buffer | null; timedOut: boolean }> };
    devToolsInternals.captureNativeViewportRaster = async () => ({ bytes: makePng(8, 8), timedOut: false });

    await assert.rejects(
      () => devTools.captureVerificationScreenshot(undefined, 'tab-1', 'desktop', { timeoutMs: 10 }),
      (err: unknown) => err instanceof CaptureError && err.code === 'CAPTURE_TIMEOUT'
    );
    assert.strictEqual(devTools.isTargetDraining('tab-1', 'desktop'), true, 'Timed-out capture must quarantine the target');
    assert.strictEqual(devTools.isTargetDraining('tab-1'), true, 'Pane-less probe must resolve the focused pane');

    resolveScreenshot({ data: makePng(4, 4).toString('base64') });
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    assert.strictEqual(devTools.isTargetDraining('tab-1', 'desktop'), false, 'Draining clears once the in-flight command settles');
  });

  it('22b. a render-surface probe that outlives its bound is a timeout, never a missing surface', async () => {
    const { ctx } = createMockContext();
    const devTools = new TabDevToolsHost(ctx);
    const internals = devTools as unknown as { sendCdpCommand: () => Promise<unknown> };
    internals.sendCdpCommand = async () => {
      throw new Error('CDP command Runtime.evaluate timed out after 50ms');
    };

    await assert.rejects(
      () => devTools.readRenderSurface('tab-1', 'desktop', 50),
      (err: unknown) => err instanceof CaptureError && err.code === 'CAPTURE_TIMEOUT'
    );
  });

  it('22c. a render-surface probe that answers without geometry reports the absent surface', async () => {
    const { ctx } = createMockContext();
    const devTools = new TabDevToolsHost(ctx);
    const internals = devTools as unknown as { sendCdpCommand: () => Promise<unknown> };
    internals.sendCdpCommand = async () => ({ result: { value: undefined } });

    await assert.rejects(
      () => devTools.readRenderSurface('tab-1', 'desktop', 50),
      (err: unknown) => err instanceof CaptureError && err.code === 'NO_RENDER_SURFACE'
    );
  });

  it('22d. a render-surface probe on a tab with no attached web contents is TAB_NOT_ATTACHED', async () => {
    const { ctx } = createMockContext();
    ctx.getTabWebContents = () => undefined as never;
    const devTools = new TabDevToolsHost(ctx);

    await assert.rejects(
      () => devTools.readRenderSurface('tab-1', 'desktop', 50),
      (err: unknown) => (err as { code?: string }).code === 'TAB_NOT_ATTACHED'
        && (err as { details?: { tabId?: string } }).details?.tabId === 'tab-1'
    );
  });

  it('23. drainTarget reports a healthy target drained and resets a poisoned one with a bounded debugger detach', async () => {
    const { ctx } = createMockContext();
    const devTools = new TabDevToolsHost(ctx);

    const healthy = await devTools.drainTarget('tab-1', 'desktop', 50);
    assert.strictEqual(healthy.ok, true);
    assert.strictEqual(healthy.drained, true);
    assert.strictEqual(healthy.resetPerformed, false);
    assert.ok(healthy.elapsedMs >= 0);

    let attached = false;
    let detachCount = 0;
    const { promise: screenshotPromise } = Promise.withResolvers<unknown>();
    const poisonedWc = {
      id: 601,
      isDestroyed: () => false,
      on: () => {},
      removeListener: () => {},
      executeJavaScript: async () => undefined,
      debugger: {
        isAttached: () => attached,
        attach: () => { attached = true; },
        detach: () => { detachCount++; attached = false; },
        once: () => {},
        on: () => {},
        removeListener: () => {},
        sendCommand: (method: string) =>
          method === 'Page.captureScreenshot' ? screenshotPromise : Promise.resolve({ result: { value: { dpr: 1, vw: 4, vh: 4 } } }),
      },
    } as unknown as Electron.WebContents;
    ctx.getTabWebContents = () => poisonedWc;

    await assert.rejects(devTools.sendCdpCommand(poisonedWc, 'Page.captureScreenshot', {}, 5), /timed out/);
    assert.strictEqual(devTools.isTargetDraining('tab-1', 'desktop'), true);

    const recovered = await devTools.drainTarget('tab-1', 'desktop', 50);
    assert.strictEqual(recovered.ok, true);
    assert.strictEqual(recovered.drained, true);
    assert.strictEqual(recovered.resetPerformed, true, 'A poisoned queue must be reset by a bounded debugger detach');
    assert.strictEqual(detachCount, 1);
    assert.strictEqual(devTools.isTargetDraining('tab-1', 'desktop'), false);

    const afterRecovery = await devTools.sendCdpCommand(poisonedWc, 'DOM.enable', {}, 50);
    assert.deepStrictEqual(afterRecovery, { result: { value: { dpr: 1, vw: 4, vh: 4 } } });
  });

  it('24. getDom, evalJs and evalJsInFrame all reject TARGET_STALE on a dead target', async () => {
    const { ctx, tabs, mockWc } = createMockContext();
    const devTools = new TabDevToolsHost(ctx);
    const isStale = (err: unknown) => err instanceof Error && 'code' in err && err.code === 'TARGET_STALE';

    // Missing tab record: all three paths agree on the typed refusal.
    await assert.rejects(devTools.getDom(undefined, 'tab-missing'), isStale);
    await assert.rejects(devTools.evalJs('1 + 1', 'tab-missing'), isStale);
    await assert.rejects(devTools.evalJsInFrame('1 + 1', 'frame', 'tab-missing'), isStale);

    // Live record whose WebContents is gone: same contract, never '' or undefined.
    const deadWc = { ...mockWc, isDestroyed: () => true };
    tabs.set('tab-dead', {
      state: {
        id: 'tab-dead',
        url: 'about:blank',
        title: 'Dead',
        isLoading: false,
        canGoBack: false,
        canGoForward: false,
        crashed: false,
        zoomFactor: 1,
        devicePresetId: 'responsive',
      },
      focusedPane: 'desktop',
      view: { webContents: deadWc },
    });
    ctx.getTabWebContents = (tabId) => (tabId === 'tab-dead' ? deadWc : mockWc) as unknown as Electron.WebContents;

    await assert.rejects(devTools.getDom(undefined, 'tab-dead'), isStale);
    await assert.rejects(devTools.evalJs('1 + 1', 'tab-dead'), isStale);
    await assert.rejects(devTools.evalJsInFrame('1 + 1', 'frame', 'tab-dead'), isStale);

    // A live target still answers: the contract only refuses dead targets.
    const dom = await devTools.getDom(undefined, 'tab-1');
    assert.strictEqual(dom, '<html><body><h1>Hello Test</h1></body></html>');
  });

  it('25. a hung CDP viewport raster reports CAPTURE_TIMEOUT, not NO_RENDER_SURFACE', async () => {
    const { ctx } = createMockContext();
    let attached = false;
    let capturePageCalls = 0;
    const { promise: screenshotPromise, resolve: resolveScreenshot } = Promise.withResolvers<unknown>();
    const mockWc = {
      id: 700,
      isDestroyed: () => false,
      on: () => {},
      removeListener: () => {},
      executeJavaScript: async () => undefined,
      capturePage: () => {
        capturePageCalls += 1;
        throw new Error('capturePage must not run on verification capture');
      },
      debugger: {
        isAttached: () => attached,
        attach: () => { attached = true; },
        once: () => {},
        on: () => {},
        removeListener: () => {},
        sendCommand: (method: string) =>
          method === 'Page.captureScreenshot'
            ? screenshotPromise
            : Promise.resolve({ result: { value: { dpr: 1, vw: 4, vh: 4 } } }),
      },
    } as unknown as Electron.WebContents;
    ctx.getTabWebContents = () => mockWc;
    const devTools = new TabDevToolsHost(ctx);

    await assert.rejects(
      () => devTools.captureVerificationScreenshot(undefined, 'tab-1', 'desktop', { timeoutMs: 10 }),
      (err: unknown) => err instanceof CaptureError && err.code === 'CAPTURE_TIMEOUT'
    );
    assert.strictEqual(capturePageCalls, 0, 'Verification capture must not start uncancelable capturePage');

    resolveScreenshot({ data: makePng(4, 4).toString('base64') });
    await Promise.resolve();
  });

  it('26. a second native raster request shares the in-flight capture instead of stacking another capturePage', async () => {
    const { ctx } = createMockContext();
    let capturePageCalls = 0;
    const { promise: rasterPromise, resolve: resolveRaster } = Promise.withResolvers<unknown>();
    const mockWc = {
      id: 701,
      isDestroyed: () => false,
      capturePage: () => {
        capturePageCalls += 1;
        return rasterPromise;
      },
    } as unknown as Electron.WebContents;
    const devTools = new TabDevToolsHost(ctx);
    const internals = devTools as unknown as {
      captureNativeViewportRaster: (wc: Electron.WebContents, format: 'png' | 'jpeg', quality?: number, boundMs?: number) => Promise<{ bytes: Buffer | null; timedOut: boolean }>;
    };

    const first = internals.captureNativeViewportRaster(mockWc, 'png', undefined, 5);
    const second = internals.captureNativeViewportRaster(mockWc, 'png', undefined, 5);
    const [firstRes, secondRes] = await Promise.all([first, second]);
    assert.strictEqual(firstRes.timedOut, true);
    assert.strictEqual(secondRes.timedOut, true);
    assert.strictEqual(capturePageCalls, 1, 'A wedged raster must not accumulate a second capturePage');

    // Once the raster settles, the shared promise is released and a later call
    // captures fresh — the map never pins a stale entry.
    resolveRaster({ isEmpty: () => false, toPNG: () => makePng(4, 4) });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const third = await internals.captureNativeViewportRaster(mockWc, 'png', undefined, 50);
    assert.strictEqual(third.timedOut, false);
    assert.strictEqual(capturePageCalls, 2);
    assert.ok(third.bytes && third.bytes.length > 0);
  });

  it('27. a background capture restores geometry against the surface it measured, never a detached pre-attach 0x0', async () => {
    const { ctx, tabs } = createMockContext();
    ctx.createTab('https://example.com/bg');
    const tab2 = tabs.get('tab-2')!;

    // The window presents the target's view only for the duration of the
    // attach-for-capture helper, and a view nobody presents has no compositor
    // surface: the probe reports 0x0 for it, exactly as the live renderer does.
    // The helper refcounts (a nested attach — the settle evaluation — keeps the
    // view presented), so the mock counts depth the same way.
    let presented = false;
    let attachDepth = 0;
    ctx.runWithAttachedTabView = async <T>(_view: unknown, action: () => Promise<T>): Promise<T> => {
      attachDepth += 1;
      presented = true;
      try {
        return await action();
      } finally {
        attachDepth -= 1;
        presented = attachDepth > 0;
      }
    };

    const devTools = new TabDevToolsHost(ctx);
    const cdpCommands: Array<{ method: string; params?: unknown }> = [];
    // Named handle for the private transport seam, the way cases 22-25 stub internals.
    const devToolsInternals = devTools as unknown as {
      sendCdpCommand: (wc: unknown, method: string, params?: unknown) => Promise<unknown>;
    };
    devToolsInternals.sendCdpCommand = async (_wc, method, params) => {
      cdpCommands.push({ method, params });
      const expression =
        params && typeof params === 'object' && 'expression' in params && typeof params.expression === 'string'
          ? params.expression
          : '';
      if (method === 'Runtime.evaluate') {
        if (expression.includes('devicePixelRatio')) {
          return {
            result: {
              value: presented
                ? { dpr: 2, vw: 4, vh: 3, readyState: 'complete' }
                : { dpr: 2, vw: 0, vh: 0, readyState: 'complete' },
            },
          };
        }
        return { result: { value: undefined } };
      }
      if (method === 'Page.captureScreenshot') {
        return { data: makePng(8, 6).toString('base64') };
      }
      return {};
    };

    // Never-attached background target: must capture, and must not fail on a restore
    // it could not have proven (CAPTURE_VIEWPORT_NOT_RESTORED) nor report one that
    // never happened.
    const envelope = await devTools.captureVerificationScreenshot({ x: 0, y: 0, width: 4, height: 3 }, 'tab-2', 'desktop');
    assert.strictEqual(envelope.backend, 'cdp');
    assert.strictEqual(envelope.captureMode, 'clip');
    assert.strictEqual(envelope.dpr, 2);
    assert.deepStrictEqual(envelope.rasterSize, { width: 8, height: 6 });

    // Both readings belong to the presented surface the capture measured (4x3 at dpr
    // 2); a detached 0x0 pair is not a measurement and can never read as restored.
    const transaction = envelope.viewportTransaction;
    assert.ok(transaction, 'A clip capture must report the geometry transaction it ran');
    assert.deepStrictEqual(transaction.before, { width: 4, height: 3, scrollX: 0, scrollY: 0 });
    assert.deepStrictEqual(transaction.after, { width: 4, height: 3, scrollX: 0, scrollY: 0 });
    assert.strictEqual(transaction.restored, true);

    // The post-drain recovery path hands over whatever baseline it had, and a capture
    // that could not measure one arrives as an empty geometry, never a size. Restoring
    // against that would clamp it into a fabricated device-metrics override.
    const commandsBefore = cdpCommands.length;
    const refused = await devTools.reapplyTabGeometry('tab-2', 'desktop', { width: Number.NaN, height: Number.NaN, scrollX: 0, scrollY: 0 });
    assert.strictEqual(refused.restored, false);
    assert.strictEqual(refused.attempts, 0);
    assert.strictEqual(refused.before, null);
    assert.strictEqual(refused.after, null);
    assert.strictEqual(
      cdpCommands.slice(commandsBefore).some((c) => c.method === 'Emulation.setDeviceMetricsOverride'),
      false,
      'An unmeasured baseline must never become a fabricated device-metrics override'
    );
  });

  it('28. a geometry-moving capture that cannot measure a baseline skips the restore instead of inventing one', async () => {
    const { ctx } = createMockContext();
    ctx.createTab('https://example.com/no-layout');
    const devTools = new TabDevToolsHost(ctx);
    const cdpCommands: Array<{ method: string; params?: unknown }> = [];
    const devToolsInternals = devTools as unknown as {
      sendCdpCommand: (wc: unknown, method: string, params?: unknown) => Promise<unknown>;
    };
    // A target with no layout viewport of its own: every reading reports 0x0, so no
    // capture of it can ever establish the baseline a restore would be compared against.
    devToolsInternals.sendCdpCommand = async (_wc, method, params) => {
      cdpCommands.push({ method, params });
      const expression =
        params && typeof params === 'object' && 'expression' in params && typeof params.expression === 'string'
          ? params.expression
          : '';
      if (method === 'Runtime.evaluate' && expression.includes('devicePixelRatio')) {
        return { result: { value: { dpr: 1, vw: 0, vh: 0, readyState: 'complete' } } };
      }
      return {};
    };

    await assert.rejects(
      () => devTools.captureVerificationScreenshot(undefined, 'tab-2', 'desktop', { fullPage: true }),
      (err: unknown) => err instanceof CaptureError && err.code === 'NO_RENDER_SURFACE'
    );

    // Full-page moves the layout viewport, so a measured baseline would have been
    // restored here; with nothing measured there is nothing to restore against, and
    // writing replacement geometry from a 0x0 pair is the invented 1x1 viewport.
    const geometryWrites = cdpCommands.filter(
      (c) => c.method === 'Emulation.clearDeviceMetricsOverride' || c.method === 'Emulation.setDeviceMetricsOverride'
    );
    assert.deepStrictEqual(geometryWrites, [], 'A capture that never measured a surface must not write replacement geometry for it');
  });

  /**
   * A background tab whose CDP traffic runs through the real transport (queue, bounds,
   * draining quarantine, drain) into a scripted debugger. The tab is presented only
   * inside the attach-for-capture helper, where the render-surface probe reads 4x3 at
   * dpr 2 (0x0 outside, as a detached view reads). The restore's own scrollTo answers
   * through `restoreScroll` under a short bound, so a stuck one drains the transport the
   * way the 3s bound did after a ~13000 CSS px full-page raster.
   */
  function drainingRestoreHarness(opts: { restoreScroll: (call: number) => Promise<unknown>; onDrain?: () => void }) {
    const { ctx, tabs, mockWc } = createMockContext();
    ctx.createTab('https://example.com/tall');
    let attachDepth = 0;
    ctx.runWithAttachedTabView = async <T>(_view: unknown, action: () => Promise<T>): Promise<T> => {
      attachDepth += 1;
      try {
        return await action();
      } finally {
        attachDepth -= 1;
      }
    };
    ctx.isTabViewAttached = () => attachDepth > 0;
    const isRestoreScroll = (params: unknown): boolean =>
      Boolean(params && typeof params === 'object' && 'expression' in params && String(params.expression).startsWith('window.scrollTo({ left:'));
    const dispatched: string[] = [];
    let restoreScrolls = 0;
    let debuggerAttached = false;
    const cdpWc = {
      ...mockWc,
      id: 907,
      on: () => {},
      removeListener: () => {},
      debugger: {
        isAttached: () => debuggerAttached,
        attach: () => { debuggerAttached = true; },
        detach: () => { debuggerAttached = false; },
        once: () => {},
        on: () => {},
        removeListener: () => {},
        sendCommand: (method: string, params?: { expression?: unknown }) => {
          if (method === 'Runtime.evaluate' && isRestoreScroll(params)) {
            dispatched.push('restore-scroll');
            restoreScrolls += 1;
            return opts.restoreScroll(restoreScrolls);
          }
          if (method === 'Runtime.evaluate' && String(params?.expression ?? '').includes('devicePixelRatio')) {
            dispatched.push('probe');
            return Promise.resolve({
              result: { value: attachDepth > 0 ? { dpr: 2, vw: 4, vh: 3, readyState: 'complete' } : { dpr: 2, vw: 0, vh: 0, readyState: 'complete' } },
            });
          }
          dispatched.push(method);
          if (method === 'Page.captureScreenshot') return Promise.resolve({ data: makePng(8, 6).toString('base64') });
          if (method === 'Runtime.evaluate') return Promise.resolve({ result: { value: undefined } });
          return Promise.resolve({});
        },
      },
    } as unknown as Electron.WebContents;
    ctx.getTabWebContents = () => cdpWc;
    tabs.get('tab-2')!.view.webContents = cdpWc as unknown as MockTabRecord['view']['webContents'];

    const devTools = new TabDevToolsHost(ctx);
    const internals = devTools as unknown as {
      sendCdpCommand: (wc: Electron.WebContents, method: string, params?: Record<string, unknown>, timeoutMs?: number) => Promise<unknown>;
      drainTarget: (tabId: string, paneId?: SplitPaneId, timeoutMs?: number) => Promise<{ ok: boolean; drained: boolean; resetPerformed: boolean; elapsedMs: number }>;
    };
    const send = devTools.sendCdpCommand.bind(devTools);
    internals.sendCdpCommand = (wc, method, params, timeoutMs) => send(wc, method, params, isRestoreScroll(params) ? 20 : timeoutMs);
    const drainedWhilePresented: boolean[] = [];
    const drain = devTools.drainTarget.bind(devTools);
    internals.drainTarget = (tabId, paneId, timeoutMs) => {
      drainedWhilePresented.push(attachDepth > 0);
      opts.onDrain?.();
      return drain(tabId, paneId, timeoutMs);
    };
    /** Geometry traffic the restore sent after the raster: what reached the renderer, in order. */
    const restoreTraffic = (): string[] =>
      dispatched
        .slice(dispatched.lastIndexOf('Page.captureScreenshot') + 1)
        .filter((m) => m === 'restore-scroll' || m === 'probe' || m === 'Emulation.clearDeviceMetricsOverride' || m === 'Emulation.setDeviceMetricsOverride');
    return { devTools, dispatched, drainedWhilePresented, restoreTraffic };
  }

  it('28b. a restore whose own scrollTo outlives its bound is deferred for a drain, never certified', async () => {
    const stuck = Promise.withResolvers<unknown>();
    const { devTools, dispatched } = drainingRestoreHarness({ restoreScroll: () => stuck.promise });

    const transaction = await devTools.reapplyTabGeometry('tab-2', 'desktop', { width: 1344, height: 765, scrollX: 0, scrollY: 0 });
    assert.strictEqual(transaction.deferred, true, 'a restore its own command left draining must be handed back for a drain');
    assert.strictEqual(transaction.restored, false, 'a viewport nobody re-measured is never restored');
    assert.strictEqual(transaction.after, null, 'the refused re-measure is no reading');
    assert.strictEqual(transaction.attempts, 1, 'the forced attempt cannot cross a draining transport');
    assert.deepStrictEqual(
      dispatched,
      ['Emulation.clearDeviceMetricsOverride', 'restore-scroll'],
      'nothing after the stuck scrollTo - re-measure or forced override - reached the renderer'
    );
    assert.strictEqual(devTools.getStats().drainingTargetCount, 1);

    stuck.resolve({ result: { value: undefined } });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.strictEqual(devTools.getStats().drainingTargetCount, 0);
  });

  it('28c. a capture whose restore drains the transport drains it and re-applies on the surface it measured', async () => {
    const stuck = Promise.withResolvers<unknown>();
    const { devTools, drainedWhilePresented, restoreTraffic } = drainingRestoreHarness({
      restoreScroll: (call) => (call === 1 ? stuck.promise : Promise.resolve({ result: { value: undefined } })),
      // The renderer finishes the work the scrollTo was stuck behind while the drain waits on it.
      onDrain: () => stuck.resolve({ result: { value: undefined } }),
    });

    const envelope = await devTools.captureVerificationScreenshot({ x: 0, y: 0, width: 4, height: 3 }, 'tab-2', 'desktop');
    const transaction = envelope.viewportTransaction;
    assert.ok(transaction, 'a clip capture must report the geometry transaction it ran');
    assert.strictEqual(transaction.restored, true);
    assert.notStrictEqual(transaction.deferred, true, 'a restore finished after the drain is no longer deferred');
    assert.deepStrictEqual(transaction.before, { width: 4, height: 3, scrollX: 0, scrollY: 0 });
    assert.deepStrictEqual(transaction.after, { width: 4, height: 3, scrollX: 0, scrollY: 0 });
    assert.strictEqual(transaction.attempts, 2, 'the stuck pass and the re-apply');
    assert.deepStrictEqual(drainedWhilePresented, [true], 'drained once, while the surface the baseline was read from was still presented');
    assert.deepStrictEqual(
      restoreTraffic(),
      ['Emulation.clearDeviceMetricsOverride', 'restore-scroll', 'Emulation.clearDeviceMetricsOverride', 'restore-scroll', 'probe'],
      'the stuck pass reached the renderer up to its scrollTo, the re-apply is what proved the restore'
    );
    assert.strictEqual(devTools.getStats().drainingTargetCount, 0);
  });

  it('28d. a re-apply that drains the transport again fails the capture instead of handing back a deferred restore', async () => {
    const first = Promise.withResolvers<unknown>();
    const second = Promise.withResolvers<unknown>();
    const { devTools, drainedWhilePresented } = drainingRestoreHarness({
      restoreScroll: (call) => (call === 1 ? first.promise : second.promise),
      onDrain: () => first.resolve({ result: { value: undefined } }),
    });

    // A consumer that only reads the bytes would accept a deferred transaction with the
    // geometry unproven; a plain failure throws, and the port's recovery owns the rest.
    await assert.rejects(
      () => devTools.captureVerificationScreenshot({ x: 0, y: 0, width: 4, height: 3 }, 'tab-2', 'desktop'),
      (err: unknown) =>
        err instanceof CaptureError &&
        err.code === 'CAPTURE_VIEWPORT_NOT_RESTORED' &&
        /unmeasurable size after 2 restore attempts \(expected 4x3\)/.test(err.message)
    );
    assert.deepStrictEqual(drainedWhilePresented, [true], 'the capture drains once; a second drain is the recovery\'s job');

    second.resolve({ result: { value: undefined } });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.strictEqual(devTools.getStats().drainingTargetCount, 0);
  });

  it('29. a target whose view is outside the window fails fast with NO_RENDER_SURFACE and never waits on the compositor', async () => {
    const { ctx } = createMockContext();
    ctx.createTab('https://example.com/detached');
    const devTools = new TabDevToolsHost(ctx);
    const commands: string[] = [];
    let rasterCalls = 0;
    const internals = devTools as unknown as {
      sendCdpCommand: (wc: unknown, method: string, params?: unknown) => Promise<unknown>;
      captureNativeViewportRaster: () => Promise<{ bytes: Buffer | null; timedOut: boolean }>;
    };
    internals.sendCdpCommand = async (_wc, method, params) => {
      commands.push(method);
      // A laid-out surface the probe can read: the only reason this target cannot be
      // captured is that its view is outside the window, so the refusal under test is
      // the attachment one and not the pre-existing 0x0 gate.
      if (method === 'Runtime.evaluate') {
        const expression = params && typeof params === 'object' && 'expression' in params ? String((params as { expression?: unknown }).expression) : '';
        if (expression.includes('devicePixelRatio')) {
          return { result: { value: { dpr: 1, vw: 4, vh: 3, readyState: 'complete' } } };
        }
        return { result: { value: undefined } };
      }
      return {};
    };
    // A view outside the window has no compositor surface: its raster never settles.
    // Reaching that tier is the defect — the wait it costs is what the bound pays for.
    internals.captureNativeViewportRaster = async () => {
      rasterCalls += 1;
      return { bytes: null, timedOut: true };
    };
    // Ground truth: the target's view is not in the window, and the target is not the
    // presented tab, so there is no presented view to re-assert for it.
    ctx.isTabViewAttached = () => false;
    ctx.getActiveTabId = () => 'tab-1';

    await assert.rejects(
      () => devTools.captureVerificationScreenshot(undefined, 'tab-2', 'desktop', { timeoutMs: 10 }),
      (err: unknown) => err instanceof CaptureError && err.code === 'NO_RENDER_SURFACE'
    );
    assert.strictEqual(rasterCalls, 0, 'A view outside the window must be refused before the native raster tier');
    assert.strictEqual(
      commands.includes('Page.captureScreenshot'),
      false,
      'A target with no surface must never reach the CDP capture that waits out its bound'
    );
  });

  it('30. a presented tab whose view fell out of the window is re-asserted before the capture waits on it', async () => {
    const { ctx } = createMockContext();
    const devTools = new TabDevToolsHost(ctx);
    let attached = false;
    let reasserts = 0;
    let rasterCalls = 0;
    const internals = devTools as unknown as {
      sendCdpCommand: (wc: unknown, method: string, params?: unknown) => Promise<unknown>;
      captureNativeViewportRaster: () => Promise<{ bytes: Buffer | null; timedOut: boolean }>;
    };
    internals.sendCdpCommand = async (_wc, method, params) => {
      if (method === 'Runtime.evaluate') {
        const expression = params && typeof params === 'object' && 'expression' in params ? String((params as { expression?: unknown }).expression) : '';
        if (expression.includes('devicePixelRatio')) {
          return { result: { value: { dpr: 1, vw: 4, vh: 3, readyState: 'complete' } } };
        }
        return { result: { value: undefined } };
      }
      if (method === 'Page.captureScreenshot') {
        return { data: makePng(4, 3).toString('base64') };
      }
      return {};
    };
    internals.captureNativeViewportRaster = async () => {
      rasterCalls += 1;
      return { bytes: makePng(4, 3), timedOut: false };
    };
    ctx.isTabViewAttached = () => attached;
    ctx.reassertPresentedView = () => {
      reasserts += 1;
      attached = true;
    };

    const envelope = await devTools.captureVerificationScreenshot(undefined, 'tab-1', 'desktop', { timeoutMs: 500 });

    assert.strictEqual(reasserts, 1, 'The presented tab is the one whose view the window owns, so its missing view is repaired, not refused');
    assert.strictEqual(rasterCalls, 0, 'Verification capture must not start capturePage');
    assert.strictEqual(envelope.backend, 'cdp');
    assert.ok(envelope.data.length > 0);
  });

  it('31. an attach-for-capture target is never refused: the wrapper presents the view before the guard reads it', async () => {
    const { ctx } = createMockContext();
    ctx.createTab('https://example.com/bg');
    const devTools = new TabDevToolsHost(ctx);
    let wrapperRuns = 0;
    let attachDepth = 0;
    ctx.isTabViewAttached = () => attachDepth > 0;
    // The temporary attach is what gives a background view a surface at all, so the
    // guard has to read attachment inside it — reading it outside would refuse every
    // background capture. The helper refcounts (inner reads attach the same view), so
    // the mock counts depth the same way.
    ctx.runWithAttachedTabView = async <T>(_view: unknown, action: () => Promise<T>): Promise<T> => {
      wrapperRuns += 1;
      attachDepth += 1;
      try {
        return await action();
      } finally {
        attachDepth -= 1;
      }
    };
    const internals = devTools as unknown as {
      sendCdpCommand: (wc: unknown, method: string, params?: unknown) => Promise<unknown>;
      captureNativeViewportRaster: () => Promise<{ bytes: Buffer | null; timedOut: boolean }>;
    };
    let rasterCalls = 0;
    internals.sendCdpCommand = async (_wc, method, params) => {
      if (method === 'Runtime.evaluate') {
        const expression = params && typeof params === 'object' && 'expression' in params ? String((params as { expression?: unknown }).expression) : '';
        if (expression.includes('devicePixelRatio')) {
          return { result: { value: { dpr: 1, vw: 4, vh: 3, readyState: 'complete' } } };
        }
        return { result: { value: undefined } };
      }
      if (method === 'Page.captureScreenshot') {
        return { data: makePng(4, 3).toString('base64') };
      }
      return {};
    };
    internals.captureNativeViewportRaster = async () => {
      rasterCalls += 1;
      return { bytes: makePng(4, 3), timedOut: false };
    };

    const envelope = await devTools.captureVerificationScreenshot(undefined, 'tab-2', 'desktop', { timeoutMs: 500 });

    assert.ok(wrapperRuns >= 1, 'A background target is captured through the attach-for-capture helper');
    assert.strictEqual(rasterCalls, 0, 'Background attach-for-capture must not start capturePage');
    assert.strictEqual(envelope.backend, 'cdp');
    assert.ok(envelope.data.length > 0);
  });

  it('32. verification capture does not start capturePage when CDP hangs', async () => {
    const { ctx } = createMockContext();
    let attached = false;
    let capturePageCalls = 0;
    let cdpCaptureCalls = 0;
    const { promise: screenshotPromise, resolve: resolveScreenshot } = Promise.withResolvers<unknown>();
    const mockWc = {
      id: 800,
      isDestroyed: () => false,
      on: () => {},
      removeListener: () => {},
      executeJavaScript: async () => undefined,
      capturePage: () => {
        capturePageCalls += 1;
        throw new Error('capturePage must not run on verification capture');
      },
      debugger: {
        isAttached: () => attached,
        attach: () => { attached = true; },
        once: () => {},
        on: () => {},
        removeListener: () => {},
        sendCommand: (method: string) => {
          if (method === 'Page.captureScreenshot') {
            cdpCaptureCalls += 1;
            return screenshotPromise;
          }
          return Promise.resolve({ result: { value: { dpr: 1, vw: 4, vh: 4 } } });
        },
      },
    } as unknown as Electron.WebContents;
    ctx.getTabWebContents = () => mockWc;
    const devTools = new TabDevToolsHost(ctx);

    await assert.rejects(
      () => devTools.captureVerificationScreenshot(undefined, 'tab-1', 'desktop', { timeoutMs: 20 }),
      (err: unknown) => err instanceof CaptureError && err.code === 'CAPTURE_TIMEOUT'
    );
    assert.strictEqual(capturePageCalls, 0, 'Verification capture must not start uncancelable capturePage');
    assert.ok(cdpCaptureCalls >= 1, 'Hung compositor is observed on the CDP path');

    resolveScreenshot({ data: makePng(4, 4).toString('base64') });
    await Promise.resolve();
  });

  it('32b. a background verification timeout restores the presented tab exactly once', async () => {
    const { ctx } = createMockContext();
    ctx.createTab('https://example.com/bg');
    let attached = false;
    let attachDepth = 0;
    const events: string[] = [];
    const { promise: screenshotPromise, resolve: resolveScreenshot } = Promise.withResolvers<unknown>();
    const mockWc = {
      id: 802,
      isDestroyed: () => false,
      on: () => {},
      removeListener: () => {},
      executeJavaScript: async () => undefined,
      debugger: {
        isAttached: () => attached,
        attach: () => { attached = true; },
        once: () => {},
        on: () => {},
        removeListener: () => {},
        sendCommand: (method: string) => method === 'Page.captureScreenshot'
          ? screenshotPromise
          : Promise.resolve({ result: { value: { dpr: 1, vw: 4, vh: 4 } } }),
      },
    } as unknown as Electron.WebContents;
    ctx.getTabWebContents = () => mockWc;
    ctx.isTabViewAttached = () => attachDepth > 0;
    ctx.runWithAttachedTabView = async <T>(_view: unknown, action: () => Promise<T>): Promise<T> => {
      attachDepth += 1;
      try {
        return await action();
      } finally {
        attachDepth -= 1;
      }
    };
    ctx.acquireCaptureLift = async () => { events.push('raise'); return liftLease(() => { events.push('lift-release'); }); };
    ctx.reassertPresentedView = () => { events.push('restore'); };
    const devTools = new TabDevToolsHost(ctx);

    await assert.rejects(
      () => devTools.captureVerificationScreenshot(undefined, 'tab-2', 'desktop', { timeoutMs: 20 }),
      (err: unknown) => err instanceof CaptureError && err.code === 'CAPTURE_TIMEOUT'
    );
    assert.deepStrictEqual(events, ['raise', 'lift-release', 'restore'], 'the lease is released before the presented tab is restored');

    resolveScreenshot({ data: makePng(4, 4).toString('base64') });
    await Promise.resolve();
  });

  it('33. verification capture uses CDP even if native raster would hang', async () => {
    const { ctx } = createMockContext();
    let attached = false;
    let nativeCalls = 0;
    let cdpCaptureCalls = 0;
    const mockWc = {
      id: 801,
      isDestroyed: () => false,
      on: () => {},
      removeListener: () => {},
      executeJavaScript: async () => undefined,
      debugger: {
        isAttached: () => attached,
        attach: () => { attached = true; },
        once: () => {},
        on: () => {},
        removeListener: () => {},
        sendCommand: (method: string) => {
          if (method === 'Page.captureScreenshot') {
            cdpCaptureCalls += 1;
            return Promise.resolve({ data: makePng(4, 4).toString('base64') });
          }
          return Promise.resolve({ result: { value: { dpr: 1, vw: 4, vh: 4 } } });
        },
      },
    } as unknown as Electron.WebContents;
    ctx.getTabWebContents = () => mockWc;
    const devTools = new TabDevToolsHost(ctx);
    const internals = devTools as unknown as {
      captureNativeViewportRaster: () => Promise<{ bytes: Buffer | null; timedOut: boolean }>;
    };
    internals.captureNativeViewportRaster = async () => {
      nativeCalls += 1;
      return { bytes: null, timedOut: true };
    };

    const envelope = await devTools.captureVerificationScreenshot(undefined, 'tab-1', 'desktop', { timeoutMs: 50 });
    assert.strictEqual(nativeCalls, 0, 'Verification capture must not enter the native raster path');
    assert.ok(cdpCaptureCalls >= 1);
    assert.strictEqual(envelope.backend, 'cdp');
    assert.ok(envelope.data.length > 0);
  });

  it('34. viewport captureScreenshot must not stack a second capturePage after a hung raster', async () => {
    const { ctx } = createMockContext();
    let attached = false;
    let capturePageCalls = 0;
    let reasserts = 0;
    ctx.reassertPresentedView = () => { reasserts += 1; };
    const hung = new Promise<never>(() => {});
    const mockWc = {
      id: 901,
      isDestroyed: () => false,
      on: () => {},
      removeListener: () => {},
      executeJavaScript: async () => undefined,
      capturePage: () => {
        capturePageCalls += 1;
        return hung;
      },
      debugger: {
        isAttached: () => attached,
        attach: () => { attached = true; },
        once: () => {},
        on: () => {},
        removeListener: () => {},
        sendCommand: (method: string) => {
          if (method === 'Page.captureScreenshot') {
            return Promise.reject(new Error('CDP command Page.captureScreenshot timed out after 4000ms'));
          }
          return Promise.resolve({});
        },
      },
    } as unknown as Electron.WebContents;
    ctx.getTabWebContents = () => mockWc;
    const devTools = new TabDevToolsHost(ctx);

    await assert.rejects(
      () => devTools.captureScreenshot(undefined, 'tab-1', 'desktop'),
      (err: unknown) => err instanceof CaptureError && err.code === 'CAPTURE_TIMEOUT'
    );
    assert.strictEqual(capturePageCalls, 1, 'a hung capturePage must be shared, never raced-and-retried');
    assert.ok(reasserts >= 1, 'a timed-out viewport capture must reassert the presented view');
  });


  it('35. viewport capture raises an attached background view for the raster and restores the user tab', async () => {
    const { ctx } = createMockContext();
    ctx.createTab('https://example.com/background');
    const events: string[] = [];
    let attachDepth = 0;
    let raisedWhileAttached = false;
    let rasteredWhileAttached = false;
    let restoredWhileAttached = false;
    ctx.isTabViewAttached = () => attachDepth > 0;
    ctx.runWithAttachedTabView = async <T>(_view: unknown, action: () => Promise<T>): Promise<T> => {
      events.push('attach');
      attachDepth += 1;
      try {
        return await action();
      } finally {
        attachDepth -= 1;
        events.push('release');
      }
    };
    ctx.acquireCaptureLift = async () => {
      raisedWhileAttached = attachDepth > 0;
      events.push('raise');
      return liftLease(() => { events.push('lift-release'); });
    };
    ctx.reassertPresentedView = () => {
      restoredWhileAttached = attachDepth > 0;
      events.push('restore');
    };
    const devTools = new TabDevToolsHost(ctx);
    const internals = devTools as unknown as {
      sendCdpCommand: (wc: unknown, method: string) => Promise<unknown>;
    };
    internals.sendCdpCommand = async (_wc, method) => {
      if (method === 'Page.captureScreenshot') {
        rasteredWhileAttached = attachDepth > 0;
        events.push('raster');
        return { data: makePng(4, 3).toString('base64') };
      }
      return {};
    };

    const data = await devTools.captureScreenshot(undefined, 'tab-2', 'desktop');

    assert.ok(data.length > 0);
    assert.strictEqual(raisedWhileAttached, true, 'the capture view must still be attached when it is raised');
    assert.strictEqual(rasteredWhileAttached, true, 'the raster must run while the capture view owns a surface');
    assert.strictEqual(restoredWhileAttached, true, 'the user tab must be restored before the temporary surface is released');
    assert.ok(events.indexOf('raise') < events.indexOf('raster'), 'the background surface must be raised before the raster');
    assert.ok(events.indexOf('raster') < events.indexOf('restore'), 'the presented user tab must be restored after the raster');
  });

  it('36. background viewport timeout restores the user tab exactly once before releasing the capture surface', async () => {
    const { ctx } = createMockContext();
    ctx.createTab('https://example.com/background');
    const events: string[] = [];
    let attachDepth = 0;
    ctx.isTabViewAttached = () => attachDepth > 0;
    ctx.runWithAttachedTabView = async <T>(_view: unknown, action: () => Promise<T>): Promise<T> => {
      events.push('attach');
      attachDepth += 1;
      try {
        return await action();
      } finally {
        attachDepth -= 1;
        events.push('release');
      }
    };
    ctx.acquireCaptureLift = async () => { events.push('raise'); return liftLease(() => { events.push('lift-release'); }); };
    ctx.reassertPresentedView = () => {
      assert.ok(attachDepth > 0, 'the user tab must be restored while the temporary capture surface is still owned');
      events.push('restore');
    };
    const devTools = new TabDevToolsHost(ctx);
    const internals = devTools as unknown as {
      sendCdpCommand: (wc: unknown, method: string) => Promise<unknown>;
    };
    internals.sendCdpCommand = async (_wc, method) => {
      if (method === 'Page.captureScreenshot') {
        throw new Error('CDP command Page.captureScreenshot timed out after 4000ms');
      }
      return {};
    };

    await assert.rejects(
      () => devTools.captureScreenshot(undefined, 'tab-2', 'desktop'),
      (err: unknown) => err instanceof CaptureError && err.code === 'CAPTURE_TIMEOUT'
    );
    assert.strictEqual(events.filter((event) => event === 'restore').length, 1, 'a background timeout must restore the user tab exactly once');
    assert.ok(events.indexOf('raise') < events.indexOf('restore'), 'the capture surface must be raised before restore');
    assert.ok(events.indexOf('restore') < events.lastIndexOf('release'), 'restore must precede the outer capture-surface release');
  });

  it('37. getDom attaches a background tab view for the dump and leaves the visible tab alone', async () => {
    const { ctx, tabs, mockWc } = createMockContext();
    ctx.createTab('https://example.com/bg');
    const tab2 = tabs.get('tab-2');
    assert.ok(tab2);

    const dumped: string[] = [];
    (mockWc as { executeJavaScript: (script: string) => Promise<unknown> }).executeJavaScript = async (script: string) => {
      dumped.push(script);
      return script.includes('querySelector') ? '<h1>Hello Test</h1>' : '<html><body><h1>Hello Test</h1></body></html>';
    };

    const attachCalls: Array<{ view: unknown; isMobile?: boolean }> = [];
    ctx.runWithAttachedTabView = async <T>(_view: unknown, action: () => Promise<T>, isMobile?: boolean): Promise<T> => {
      attachCalls.push({ view: _view, isMobile });
      return await action();
    };
    const devTools = new TabDevToolsHost(ctx);

    // The active tab's dump runs directly: its view is already on screen.
    const activeDump = await devTools.getDom(undefined, 'tab-1');
    assert.strictEqual(activeDump, '<html><body><h1>Hello Test</h1></body></html>');
    assert.strictEqual(attachCalls.length, 0, 'a dump of the visible tab must not attach its view');

    // A background tab's dump is wrapped in the attach, the way evalJs and the render-surface
    // probe already are: with its view detached the page has no live surface, and the dump then
    // waits out the whole eval ceiling instead of answering.
    const backgroundDump = await devTools.getDom('h1', 'tab-2');
    assert.strictEqual(backgroundDump, '<h1>Hello Test</h1>');
    assert.deepStrictEqual(
      attachCalls.map((call) => call.view),
      [tab2.view],
      'a dump of a background tab must run against its attached view',
    );
    assert.deepStrictEqual(attachCalls.map((call) => call.isMobile), [false]);
    assert.strictEqual(dumped.length, 2, 'each dump must run its own script exactly once');
    const backgroundScript = dumped[1] ?? '';
    assert.ok(backgroundScript.includes('querySelector("h1")'), `the selector never reached the page: ${backgroundScript}`);
  });

  describe('captureVerificationScreenshot frame-liveness gate', () => {
    interface FrameGateOptions {
      /** What the in-page rAF census answers for each probe. */
      frameAlive: () => boolean;
      /** Side effect of the repair ladder's invalidate step. */
      onInvalidate?: () => void;
    }

    function createFrameGateContext(opts: FrameGateOptions) {
      const { ctx, mockWc, tabs } = createMockContext();
      const probes: boolean[] = [];
      let invalidates = 0;
      (mockWc as { executeJavaScript: (script: string) => Promise<unknown> }).executeJavaScript = async (script: string) => {
        if (script.includes('requestAnimationFrame') && script.includes('withResolvers')) {
          const alive = opts.frameAlive();
          probes.push(alive);
          return alive;
        }
        return undefined;
      };
      (mockWc as unknown as Record<string, unknown>).invalidate = () => {
        invalidates++;
        opts.onInvalidate?.();
      };
      return { ctx, tabs, probes, invalidates: () => invalidates, mockWc };
    }

    function withCdpDouble(devTools: TabDevToolsHost): string[] {
      const methods: string[] = [];
      (devTools as unknown as { sendCdpCommand: (wc: unknown, method: string, params?: unknown) => Promise<unknown> }).sendCdpCommand = async (_wc, method) => {
        methods.push(method);
        if (method === 'Runtime.evaluate') return { result: { value: { dpr: 2, vw: 3, vh: 2 } } };
        if (method === 'Page.captureScreenshot') return { data: makePng(6, 4).toString('base64') };
        return {};
      };
      return methods;
    }

    it('refuses with CAPTURE_FRAME_STARVATION before any dispatch, keeping the CDP queue clean', async () => {
      const { ctx, probes, invalidates, mockWc } = createFrameGateContext({ frameAlive: () => false });
      let capturePageCalls = 0;
      mockWc.capturePage = async () => {
        capturePageCalls += 1;
        // The wedged-presenter answer: a real image that is one solid color —
        // the fallback tier must read that as the blank canvas, not evidence.
        return { isEmpty: () => false, toPNG: () => makePng(3, 2), toBitmap: () => Buffer.alloc(12, 0xab) } as never;
      };
      const devTools = new TabDevToolsHost(ctx);
      const methods = withCdpDouble(devTools);

      await assert.rejects(
        () => devTools.captureVerificationScreenshot(undefined, 'tab-1', 'desktop'),
        (err: unknown) => err instanceof CaptureError && err.code === 'CAPTURE_FRAME_STARVATION' && /no frame|compositor/.test(err.message)
      );
      assert.ok(probes.length >= 2, 'the gate must have probed at entry and again before dispatch');
      assert.strictEqual(invalidates(), 2, 'the repair ladder must have tried the compositor invalidate and the kick invalidate');
      assert.strictEqual(capturePageCalls, 1, 'the starved viewport capture must fall back to the native raster tier exactly once');
      assert.strictEqual(methods.includes('Page.captureScreenshot'), false, 'a starved presenter must never receive the dispatch');
      assert.strictEqual(devTools.isTargetDraining('tab-1', 'desktop'), false, 'the refusal happens before dispatch, so the target never enters the drain quarantine');
    });

    it('restores the presented tab when a raised background capture remains frame-starved', async () => {
      const { ctx, probes, invalidates, mockWc } = createFrameGateContext({ frameAlive: () => false });
      mockWc.capturePage = async () => ({
        isEmpty: () => false, toPNG: () => makePng(3, 2), toBitmap: () => Buffer.alloc(12, 0xcd),
      }) as never;
      // tab-2 is created while activeTabId stays 'tab-1', so the capture runs the
      // background path and the pane is raised for the raster.
      ctx.createTab('https://example.com/background');
      const raiseCalls: Array<Record<string, unknown>> = [];
      let reasserts = 0;
      ctx.acquireCaptureLift = async (view, opts) => {
        raiseCalls.push({ acquire: true, inWindow: opts?.inWindow });
        return liftLease(() => {}, () => { raiseCalls.push({ upgrade: true }); return true; }, view);
      };
      ctx.reassertPresentedView = () => { reasserts += 1; };
      const devTools = new TabDevToolsHost(ctx);
      const methods = withCdpDouble(devTools);

      await assert.rejects(
        () => devTools.captureVerificationScreenshot(undefined, 'tab-2', 'desktop'),
        (err: unknown) => err instanceof CaptureError && err.code === 'CAPTURE_FRAME_STARVATION'
      );
      assert.strictEqual(raiseCalls.length, 3, 'a background pane is raised onto the capture host, re-raised in-window, then lifted again by the compositor kick');
      assert.deepStrictEqual(raiseCalls[0], { acquire: true, inWindow: undefined }, 'the first raise takes the capture host');
      assert.deepStrictEqual(raiseCalls[1], { upgrade: true }, 'the repair ladder re-raises the starved pane into the real window');
      assert.deepStrictEqual(raiseCalls[2], { acquire: true, inWindow: true }, 'the compositor kick releases the lease and reacquires an in-window lift');
      assert.strictEqual(invalidates(), 1, 'a lifted pane takes the lift-recycle kick, not the presented-pane invalidate');
      assert.strictEqual(reasserts, 1, 'a refused capture must restore the user tab after the repair ladder ends');
      assert.ok(probes.length >= 4, 'the gate must have probed at entry, after the invalidate, after the in-window lift, and after the kick');
      assert.strictEqual(methods.includes('Page.captureScreenshot'), false, 'a starved raised pane must never reach the dispatch');
    });

    it('returns native-fallback pixels when the extended ladder leaves a viewport capture starved', async () => {
      const { ctx, invalidates, mockWc } = createFrameGateContext({ frameAlive: () => false });
      let capturePageCalls = 0;
      mockWc.capturePage = async () => {
        capturePageCalls += 1;
        return {
          isEmpty: () => false,
          // Mixed pixels: a real frame, not the blank canvas — the fallback
          // tier only accepts rasters that carry content.
          toBitmap: () => Buffer.from([1, 2, 3, 4, 9, 8, 7, 6, 1, 2, 3, 4, 5, 6, 7, 8, 9, 8, 7, 6, 1, 2, 3, 4]),
          toPNG: () => makePng(6, 4),
        } as never;
      };
      const devTools = new TabDevToolsHost(ctx);
      const methods = withCdpDouble(devTools);

      const envelope = await devTools.captureVerificationScreenshot(undefined, 'tab-1', 'desktop');
      assert.strictEqual(envelope.backend, 'native-fallback', 'a starved viewport capture must be labeled by the tier that produced the pixels');
      assert.strictEqual(envelope.format, 'png', 'native-fallback envelope must report effective png format');
      assert.strictEqual(envelope.captureMode, 'viewport');
      assert.deepStrictEqual(envelope.rasterSize, { width: 6, height: 4 });
      assert.ok(envelope.data.length > 0, 'the fallback envelope must carry the native raster bytes');
      assert.strictEqual(capturePageCalls, 1, 'exactly one bounded native raster attempt');
      assert.strictEqual(methods.includes('Page.captureScreenshot'), false, 'a starved presenter must never receive the CDP dispatch');
      assert.strictEqual(invalidates(), 2, 'invalidate rung and kick invalidate both ran before the fallback');
      assert.strictEqual(devTools.isTargetDraining('tab-1', 'desktop'), false, 'the fallback refusal path never drains the CDP queue');
    });

    it('reports actual jpeg or png format on native-fallback depending on capturePage output', async () => {
      const { ctx, mockWc } = createFrameGateContext({ frameAlive: () => false });
      const jpegBytes = Buffer.from([
        0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x04, 0x00, 0x06, 0x01, 0x01, 0x11, 0x00, 0xff, 0xd9,
      ]);
      mockWc.capturePage = async () => ({
        isEmpty: () => false,
        toBitmap: () => Buffer.from([1, 2, 3, 4, 9, 8, 7, 6, 1, 2, 3, 4, 5, 6, 7, 8, 9, 8, 7, 6, 1, 2, 3, 4]),
        toPNG: () => makePng(6, 4),
        toJPEG: () => jpegBytes,
      } as never);
      const devTools = new TabDevToolsHost(ctx);
      withCdpDouble(devTools);

      const jpegEnv = await devTools.captureVerificationScreenshot(undefined, 'tab-1', 'desktop', { format: 'jpeg', quality: 80 });
      assert.strictEqual(jpegEnv.backend, 'native-fallback');
      assert.strictEqual(jpegEnv.format, 'jpeg');

      mockWc.capturePage = async () => ({
        isEmpty: () => false,
        toBitmap: () => Buffer.from([1, 2, 3, 4, 9, 8, 7, 6, 1, 2, 3, 4, 5, 6, 7, 8, 9, 8, 7, 6, 1, 2, 3, 4]),
        toPNG: () => makePng(6, 4),
      } as never);
      const pngFallbackEnv = await devTools.captureVerificationScreenshot(undefined, 'tab-1', 'desktop', { format: 'jpeg', quality: 80 });
      assert.strictEqual(pngFallbackEnv.backend, 'native-fallback');
      assert.strictEqual(pngFallbackEnv.format, 'png');
    });

    it('heals through the compositor kick when the second reassert restarts the presenter', async () => {
      let alive = false;
      let reasserts = 0;
      const { ctx } = createFrameGateContext({ frameAlive: () => alive });
      ctx.reassertPresentedView = () => {
        reasserts += 1;
        if (reasserts === 2) alive = true;
      };
      const devTools = new TabDevToolsHost(ctx);
      const methods = withCdpDouble(devTools);

      const envelope = await devTools.captureVerificationScreenshot(undefined, 'tab-1', 'desktop');
      assert.strictEqual(envelope.backend, 'cdp');
      assert.strictEqual(reasserts, 2, 'the kick re-ran the presented-view recycle');
      assert.strictEqual(methods.includes('Page.captureScreenshot'), true, 'the healed presenter must receive the dispatch');
    });

    it('recovers a capture-host-starved background pane through the in-window lift and completes the capture', async () => {
      let alive = false;
      let inWindowLifts = 0;
      const { ctx } = createFrameGateContext({ frameAlive: () => alive });
      // tab-2 is created while activeTabId stays 'tab-1', so the capture runs the
      // background path: host raise -> starved probes -> in-window lift -> frames.
      ctx.createTab('https://example.com/background');
      ctx.acquireCaptureLift = async () => liftLease(() => {}, () => {
        alive = true;
        inWindowLifts += 1;
        return true;
      });
      const devTools = new TabDevToolsHost(ctx);
      const methods = withCdpDouble(devTools);

      const envelope = await devTools.captureVerificationScreenshot(undefined, 'tab-2', 'desktop');
      assert.strictEqual(envelope.backend, 'cdp');
      assert.strictEqual(methods.includes('Page.captureScreenshot'), true, 'the lifted pane must receive the dispatch');
      assert.strictEqual(inWindowLifts, 1, 'the starved pane must be presented in the real window exactly once');
    });

    it('recovers through the invalidate repair step and completes the capture', async () => {
      let alive = false;
      const { ctx } = createFrameGateContext({ frameAlive: () => alive, onInvalidate: () => { alive = true; } });
      const devTools = new TabDevToolsHost(ctx);
      const methods = withCdpDouble(devTools);

      const envelope = await devTools.captureVerificationScreenshot(undefined, 'tab-1', 'desktop');
      assert.strictEqual(envelope.backend, 'cdp');
      assert.strictEqual(envelope.captureMode, 'viewport');
      assert.strictEqual(methods.includes('Page.captureScreenshot'), true, 'the recovered presenter must receive the dispatch');
    });


    it('passes an alive presenter straight to the dispatch', async () => {
      const { ctx } = createFrameGateContext({ frameAlive: () => true });
      const devTools = new TabDevToolsHost(ctx);
      const methods = withCdpDouble(devTools);

      const envelope = await devTools.captureVerificationScreenshot(undefined, 'tab-1', 'desktop');
      assert.strictEqual(envelope.backend, 'cdp');
      assert.strictEqual(methods.includes('Page.captureScreenshot'), true);
    });

    it('skips the foreground entry frame probe by default and honors ANTIFAN_CAPTURE_ENTRY_PROBE=1', async () => {
      const prev = process.env.ANTIFAN_CAPTURE_ENTRY_PROBE;
      try {
        delete process.env.ANTIFAN_CAPTURE_ENTRY_PROBE;
        const { ctx, probes } = createFrameGateContext({ frameAlive: () => true });
        const devTools = new TabDevToolsHost(ctx);
        withCdpDouble(devTools);

        await devTools.captureVerificationScreenshot(undefined, 'tab-1', 'desktop');
        assert.strictEqual(probes.length, 1, 'default foreground capture should only run the ensureFramesForRaster probe');

        process.env.ANTIFAN_CAPTURE_ENTRY_PROBE = '1';
        await devTools.captureVerificationScreenshot(undefined, 'tab-1', 'desktop');
        assert.strictEqual(probes.length, 3, 'enabling ANTIFAN_CAPTURE_ENTRY_PROBE adds the entry telemetry probe');
      } finally {
        if (prev === undefined) delete process.env.ANTIFAN_CAPTURE_ENTRY_PROBE;
        else process.env.ANTIFAN_CAPTURE_ENTRY_PROBE = prev;
      }
    });

    it('caches Page.enable per attachment across captures and re-enables after resetHungCdpTransport', async () => {
      const { ctx, mockWc } = createFrameGateContext({ frameAlive: () => true });
      const devTools = new TabDevToolsHost(ctx);
      const methods = withCdpDouble(devTools);

      await devTools.captureVerificationScreenshot(undefined, 'tab-1', 'desktop');
      await devTools.captureVerificationScreenshot(undefined, 'tab-1', 'desktop');
      assert.strictEqual(
        methods.filter((m) => m === 'Page.enable').length,
        1,
        'Page.enable should run only once across back-to-back captures on the same attachment'
      );

      (devTools as unknown as { resetHungCdpTransport: (wc: unknown) => void }).resetHungCdpTransport(mockWc);
      await devTools.captureVerificationScreenshot(undefined, 'tab-1', 'desktop');
      assert.strictEqual(
        methods.filter((m) => m === 'Page.enable').length,
        2,
        'Page.enable must run again after resetHungCdpTransport clears attachment state'
      );
    });

    it('beginTrackerIsolation passes zero-buffer parameters to CDP Network.enable while keeping Page.enable', async () => {
      const { ctx } = createFrameGateContext({ frameAlive: () => true });
      const devTools = new TabDevToolsHost(ctx);
      const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
      (devTools as unknown as {
        sendCdpCommand: (wc: unknown, method: string, params?: Record<string, unknown>) => Promise<unknown>;
      }).sendCdpCommand = async (_wc, method, params = {}) => {
        calls.push({ method, params });
        if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'stub-1' };
        return {};
      };

      const receipt = await devTools.beginTrackerIsolation('tab-1', 'desktop');
      assert.strictEqual(receipt.active, true);
      const pageIdx = calls.findIndex((c) => c.method === 'Page.enable');
      const netIdx = calls.findIndex((c) => c.method === 'Network.enable');
      assert.ok(pageIdx >= 0 && netIdx > pageIdx, 'Page.enable must run before Network.enable');
      assert.deepStrictEqual(calls[netIdx]?.params, {
        maxTotalBufferSize: 0,
        maxResourceBufferSize: 0,
        maxPostDataSize: 0,
      });
    });
  });

});
