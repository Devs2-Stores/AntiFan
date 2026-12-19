#!/usr/bin/env node
try {
  if (require.main === module) {
    require('node:module').enableCompileCache?.();
  }
} catch {}
const fs = require('node:fs');
const { createRequire } = require('node:module');

// Synchronous first use only. Release the initializer (including any captured
// inputs) after success; a failed load must remain retryable.
function lazy(load) {
  let value;
  return () => {
    if (load) {
      value = load();
      load = null;
    }
    return value;
  };
}

const getCrypto = lazy(() => require('node:crypto'));
const getWebSocket = lazy(() => require('ws').WebSocket);
const WS_OPEN = 1;
const KEEP_ALIVE_OPTIONS = { keepAlive: true, maxSockets: 8, keepAliveMsecs: 15000 };
let httpTransport;
let httpsAgent;
function getHttpTransport() {
  if (!httpTransport) {
    const http = require('node:http');
    httpTransport = { http, agent: new http.Agent(KEEP_ALIVE_OPTIONS) };
  }
  return httpTransport;
}

// Capture the running bytes before an on-disk upgrade can replace them. Only
// pairing needs the digest; after that first hash retain just the build id.
const getProxyBuild = (() => {
  try {
    const bytes = fs.readFileSync(__filename);
    return lazy(() => getCrypto().hash('sha256', bytes, 'hex').slice(0, 16));
  } catch {
    return () => undefined;
  }
})();

// One entry of baselineViewports: the compareReceiptId of an anti.visual.compare result (the host reads
// the numbers from its own comparison ledger) or the legacy caller-asserted numbers.
const BASELINE_VIEWPORT_ENTRY = { type: 'object', properties: { compareReceiptId: { type: 'string' }, mismatchPercent: { type: 'number' }, passed: { type: 'boolean' } } };

// Semantic element locator shared by the pointer, type, set-control and sequence rows.
const LOCATOR_PROPERTY = { type: 'object', properties: { role: { type: 'string' }, name: { type: 'string' }, text: { type: 'string' }, nth: { type: 'number' }, within: { type: 'string' } }, anyOf: [{ required: ['role'] }, { required: ['name'] }, { required: ['text'] }] };

const EXPECT_NAVIGATION_PROPERTIES = { expectNavigation: { type: 'boolean' }, navigationTimeoutMs: { type: 'number' } };
const EXPECT_URL_PROPERTY = { expectUrl: { type: 'string' } };
const INCLUDE_EFFECTS_PROPERTY = { includeEffects: { type: 'boolean' } };

const QA_VALIDATE_PROPERTIES = {
  tabId: { type: 'string' },
  workspaceRoot: { type: 'string' },
  expectedUrl: { type: 'string' },
  annotationId: { type: 'string' },
  multiBreakpoint: { type: 'boolean' },
  profile: { type: 'string', enum: ['audit', 'build-strict'] },
  thresholds: { type: 'object', properties: { minTextPx: { type: 'number' }, minTapHitPx: { type: 'number' }, titleScale: { type: 'object' }, inputHeightBandPx: { type: 'number' } } },
  coverageFloor: { type: 'number' },
  waivers: { type: 'array', items: { type: 'object', properties: { rule: { type: 'string' }, reason: { type: 'string' } }, required: ['rule', 'reason'] } },
  ignoreSelectors: { type: 'array', items: { type: 'string' } },
  settle: { type: 'object', properties: { scopeSelector: { type: 'string' }, ignoreSelectors: { type: 'array', items: { type: 'string' } }, networkTimeoutMs: { type: 'number' }, fontsTimeoutMs: { type: 'number' }, imagesTimeoutMs: { type: 'number' }, domTimeoutMs: { type: 'number' }, totalTimeoutMs: { type: 'number' } } },
  expectedStatus: { type: 'number' },
  baselineViewports: { type: 'object', description: 'compareReceiptId (CERTIFIED)', properties: { desktop: BASELINE_VIEWPORT_ENTRY, tablet: BASELINE_VIEWPORT_ENTRY, mobile: BASELINE_VIEWPORT_ENTRY } },
  allowNonTheme: { type: 'boolean' },
  greenfield: { type: 'object', properties: { reason: { type: 'string' } }, required: ['reason'] },
  scope: { type: 'object', properties: { selectors: { type: 'array', items: { type: 'string' } }, files: { type: 'array', items: { type: 'string' } } } },
  denseHeaderSweep: { type: 'boolean' },
};

const SWEEP_VIEWPORTS_PROPERTY = { type: 'array', maxItems: 5, items: { type: 'object', properties: { w: { type: 'number' }, h: { type: 'number' } }, required: ['w', 'h'] } };

const PROBE_TAB_PROPERTIES = { tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } };

// One sequence step shape, shared by the `actions` argument and its `steps` alias.
const SEQUENCE_STEP_TYPES = ['navigate', 'click', 'type', 'scroll', 'hover', 'pressKey', 'wait', 'waitCondition', 'setControl', 'screenshot', 'snapshot'];
const SEQUENCE_STEPS_PROPERTY = { type: 'array', items: { type: 'object', properties: { type: { type: 'string', enum: SEQUENCE_STEP_TYPES }, action: { type: 'string', enum: SEQUENCE_STEP_TYPES }, url: { type: 'string' }, ref: { type: 'string' }, selector: { type: 'string' }, locator: { type: 'object' }, x: { type: 'number' }, y: { type: 'number' }, text: { type: 'string' }, clear: { type: 'boolean' }, state: { type: ['boolean', 'string'] }, value: { type: ['string', 'number'] }, deltaY: { type: 'number' }, key: { type: 'string' }, modifiers: { type: 'array' }, waitMs: { type: 'number' }, timeoutMs: { type: 'number' }, urlIncludes: { type: 'string' }, textIncludes: { type: 'string' }, settleMs: { type: 'number' }, format: { type: 'string' }, quality: { type: 'number' }, compact: { type: 'boolean' }, diff: { type: 'boolean' }, maxItems: { type: 'number' }, viewportOnly: { type: 'boolean' }, actionTimeoutMs: { type: 'number' } }, anyOf: [{ required: ['type'] }, { required: ['action'] }] } };

// Definition row shape: [name, description, properties, required?, oneOf?,
// ambientTargetField?]. The fifth element is either a oneOf list of required
// groups or { anyOf: [...] } for forms that may be combined (an argument and its
// alias); both are gated the same way: at least one group fully supplied. The sixth element names the advertised field that
// selects the tab the capability acts on; when it is present, an omitted value
// is filled from the session's bound tab at invoke time (see ambientTargetFieldFor
// and the injection in invoke()). A field that predicates over stored records
// rather than naming the tab to act on — anti.verification.list's tabId filter —
// must stay undeclared so no ambient value is ever injected into it. The
// compile-time gate (check-mcp-budget-dominance.mjs) verifies every declared
// row against the app capability catalogue.
/** The required groups of a definition's fifth element: a oneOf list or { anyOf }. */
function argumentForms(forms) {
  if (Array.isArray(forms)) return forms;
  return forms && Array.isArray(forms.anyOf) ? forms.anyOf : [];
}

const getDefinitions = lazy(() => [
  ['anti.browser.tabs.list', 'List tabs', { all: { type: 'boolean', default: false }, affiliatedOnly: { type: 'boolean' }, projectId: { type: 'string' }, fields: { type: 'array', items: { type: 'string' } }, limit: { type: 'number' }, urlContains: { type: 'string' } }],
  ['anti.browser.tabs.get', 'Get tab row', { tabId: { type: 'string' }, projectId: { type: 'string' } }, [], [], 'tabId'],
  ['anti.browser.tabs.create', 'Open tab', { url: { type: 'string' }, waitUntil: { type: 'string', enum: ['commit', 'domcontentloaded', 'load', 'dom-stable'] }, waitForSelector: { type: 'string' }, timeoutMs: { type: 'number' }, activate: { type: 'boolean' }, anchorTabId: { type: 'string' }, ephemeral: { type: 'boolean' }, devicePresetId: { type: 'string' }, mobile: { type: 'boolean' }, projectId: { type: 'string' }, workspacePath: { type: 'string' }, bind: { type: 'boolean' }, cookieJar: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{1,39}$' } }],
  ['anti.browser.tabs.activate', 'Activate tab', { tabId: { type: 'string' }, restoreWindow: { type: 'boolean' } }, ['tabId']],
  ['anti.browser.tabs.close', 'Close tab', { tabId: { type: 'string' } }, ['tabId']],
  ['anti.browser.rebind_target', 'Rebind tab', { tabId: { type: 'string' } }, ['tabId']],
  ['anti.browser.set_automation_target', 'Set target tab', { tabId: { type: 'string' } }, ['tabId']],
  ['anti.browser.navigate', 'Navigate tab', { ...INCLUDE_EFFECTS_PROPERTY, url: { type: 'string' }, tabId: { type: 'string' }, timeoutMs: { type: 'number', description: '20s, max 60000ms' }, waitUntil: { type: 'string', enum: ['commit', 'domcontentloaded', 'load', 'dom-stable'] }, waitForSelector: { type: 'string' } }, ['url'], [], 'tabId'],
  ['anti.browser.reload', 'Reload tab', { ...INCLUDE_EFFECTS_PROPERTY, tabId: { type: 'string' } }, [], [], 'tabId'],
  ['anti.inspect.dom', 'Read DOM', { selector: { type: 'string' }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } }, [], [], 'tabId'],
  ['anti.inspect.console', 'Read console logs', { tabId: { type: 'string' }, level: { type: 'number' } }, [], [], 'tabId'],
  ['anti.inspect.network', 'Read network logs', { ...PROBE_TAB_PROPERTIES, urlPattern: { type: 'string' }, method: { type: 'string' }, status: { anyOf: [{ type: 'number' }, { type: 'string' }] }, resourceType: { type: 'string' }, sinceSeq: { type: 'number' }, limit: { type: 'number' }, includeHeaders: { type: 'boolean' }, includeBodies: { type: 'boolean', description: 'Refused if true' } }, [], [], 'tabId'],
  ['anti.screenshot.viewport', 'Viewport shot; inline:false=metadata', { tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] }, format: { type: 'string', enum: ['jpeg', 'png'] }, quality: { type: 'number' }, maxWidth: { type: 'number' }, inline: { type: 'boolean' }, skipQuiescence: { type: 'boolean' }, saveTo: { type: 'string', description: 'Returns savedTo' } }, [], [], 'tabId'],
  ['anti.screenshot.full_page', 'Full page; inline:false=metadata; saveTo returns savedTo', { tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] }, format: { type: 'string', enum: ['png', 'jpeg'] }, quality: { type: 'number' }, maxWidth: { type: 'number' }, leaseToken: { type: 'string' }, expectedUrl: { type: 'string' }, materializeDataSrc: { type: 'boolean' }, inline: { type: 'boolean' }, saveTo: { type: 'string' } }, [], [], 'tabId'],
  ['anti.reference.capture', 'Capture ref DOM', { tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] }, selector: { type: 'string' }, screenshot: { type: 'boolean' }, format: { type: 'string', enum: ['png', 'jpeg'] }, quality: { type: 'number' }, materializeDataSrc: { type: 'boolean' } }, [], [], 'tabId'],
  ['anti.browser.set_viewport', 'Set viewport', { width: { type: 'number' }, height: { type: 'number' }, mobile: { type: 'boolean' }, deviceScaleFactor: { type: 'number' }, tabId: { type: 'string' }, reload: { type: 'boolean' }, hideScrollbar: { type: 'boolean' } }, ['width', 'height'], [], 'tabId'],
  ['anti.browser.get_viewport', 'Get viewport', { tabId: { type: 'string' } }, [], [], 'tabId'],
  ['anti.agent.cursor.click', 'Click element', { ...EXPECT_URL_PROPERTY, ...INCLUDE_EFFECTS_PROPERTY, selector: { type: 'string' }, ref: { type: 'string' }, locator: LOCATOR_PROPERTY, x: { type: 'number' }, y: { type: 'number' }, label: { type: 'string' }, trusted: { type: 'boolean' }, force: { type: 'boolean' }, actionTimeoutMs: { type: 'number' }, ...EXPECT_NAVIGATION_PROPERTIES, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } }, [], [], 'tabId'],
  ['anti.agent.cursor.move', 'Move cursor', { selector: { type: 'string' }, ref: { type: 'string' }, locator: LOCATOR_PROPERTY, x: { type: 'number' }, y: { type: 'number' }, label: { type: 'string' }, force: { type: 'boolean' }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } }, [], [], 'tabId'],
  ['anti.agent.cursor.type', 'Type input.', { ...EXPECT_URL_PROPERTY, ...INCLUDE_EFFECTS_PROPERTY, selector: { type: 'string' }, ref: { type: 'string' }, locator: LOCATOR_PROPERTY, ...EXPECT_NAVIGATION_PROPERTIES, text: { type: 'string' }, fromEnv: { type: 'string', description: 'ANTIFAN_SECRET_*' }, secret: { type: 'boolean' }, clear: { type: 'boolean' }, trusted: { type: 'boolean' }, force: { type: 'boolean' }, actionTimeoutMs: { type: 'number' }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } }, [], { anyOf: [{ required: ['text'] }, { required: ['fromEnv'] }, { required: ['clear'] }] }, 'tabId'],
  ['anti.agent.cursor.scroll', 'Scroll tab', { selector: { type: 'string' }, ref: { type: 'string' }, deltaY: { type: 'number' }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } }, [], [], 'tabId'],
  ['anti.agent.cursor.hover', 'Hover element', { selector: { type: 'string' }, ref: { type: 'string' }, locator: LOCATOR_PROPERTY, x: { type: 'number' }, y: { type: 'number' }, label: { type: 'string' }, force: { type: 'boolean' }, actionTimeoutMs: { type: 'number' }, ...EXPECT_NAVIGATION_PROPERTIES, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } }, [], [], 'tabId'],
  ['anti.agent.cursor.highlight', 'Highlight el', { selector: { type: 'string' }, ref: { type: 'string' }, label: { type: 'string' }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } }, [], [], 'tabId'],
  ['anti.agent.cursor.clear', 'Clear overlays', { tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } }, [], [], 'tabId'],
  ['anti.agent.set_control', 'Set control.', { ...EXPECT_URL_PROPERTY, ...INCLUDE_EFFECTS_PROPERTY, ref: { type: 'string' }, selector: { type: 'string' }, locator: LOCATOR_PROPERTY, state: { anyOf: [{ type: 'boolean' }, { type: 'string' }] }, trusted: { type: 'boolean' }, force: { type: 'boolean' }, actionTimeoutMs: { type: 'number' }, ...PROBE_TAB_PROPERTIES }, ['state'], [{ required: ['ref'] }, { required: ['selector'] }, { required: ['locator'] }], 'tabId'],
  ['anti.browser.dialog', 'Handle dialog', { action: { type: 'string', enum: ['get', 'read', 'accept', 'dismiss'] }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } }, [], [], 'tabId'],
  // Tier-2 device surface: the physical phone, driven directly over WebDriverAgent. These rows are
  // advertised under their catalogue names, so dispatch is unchanged and no routing row is needed.
  ['device.list', 'List iOS devices', {}],
  ['device.status', 'Device status', { deviceId: { type: 'string' } }],
  ['device.open_safari', 'Open Safari', { deviceId: { type: 'string' }, url: { type: 'string' } }],
  ['device.navigate', 'Navigate Safari', { url: { type: 'string' } }, ['url']],
  ['device.reload', 'Reload Safari', {}],
  ['device.screenshot', 'Device shot', {}],
  ['device.tap', 'Tap (x,y)', { x: { type: 'number' }, y: { type: 'number' } }, ['x', 'y']],
  ['device.swipe', 'Swipe device', { x1: { type: 'number' }, y1: { type: 'number' }, x2: { type: 'number' }, y2: { type: 'number' }, durationMs: { type: 'number' } }, ['x1', 'y1', 'x2', 'y2']],
  ['device.type', 'Type on device', { text: { type: 'string' } }, ['text']],
  ['device.wait', 'Wait on device', { type: { type: 'string', enum: ['timeout', 'page_loaded', 'stable'] }, value: { type: 'number' }, timeoutMs: { type: 'number' } }, ['type']],
  ['theme.qa_validate', 'Run Theme QA (summary.certification: CERTIFIED|STRUCTURAL)', QA_VALIDATE_PROPERTIES, [], [], 'tabId'],
  ['theme.debug_bundle', 'Debug bundle', { tabId: { type: 'string' } }, [], [], 'tabId'],
  ['theme.settings_check', 'Check settings', { workspaceRoot: { type: 'string' }, files: { type: 'array', items: { type: 'string' } }, changedSince: { type: ['string', 'number'] } }],
  ['theme.assert_cart', 'Inspect cart', { tabId: { type: 'string' } }, [], [], 'tabId'],
  ['theme.resolve_product', 'Resolve product', { handle: { type: 'string' }, tabId: { type: 'string' } }, [], [], 'tabId'],
  ['theme.cockpit_list', 'List checklist', { scope: { type: 'string' }, tabId: { type: 'string' } }, [], [], 'tabId'],
  ['theme.cockpit_mark', 'Mark item', { itemId: { type: 'string' }, done: { type: 'boolean' }, note: { type: 'string' }, scope: { type: 'string' }, tabId: { type: 'string' } }, ['itemId', 'done'], [], 'tabId'],
  ['theme.cockpit_mark_page', 'Mark page', { page: { type: 'string' }, done: { type: 'boolean' }, scope: { type: 'string' }, tabId: { type: 'string' } }, ['page', 'done'], [], 'tabId'],
  ['theme.cockpit_add_item', 'Add item', { itemId: { type: 'string' }, code: { type: 'string' }, name: { type: 'string' }, desc: { type: 'string' }, qaPoint: { type: 'string' }, page: { type: 'string' }, pathHint: { type: 'string' }, scope: { type: 'string' }, tabId: { type: 'string' } }, ['name'], [], 'tabId'],
  ['theme.cockpit_remove_item', 'Remove item', { itemId: { type: 'string' }, scope: { type: 'string' }, tabId: { type: 'string' } }, ['itemId'], [], 'tabId'],
  ['theme.cockpit_scan', 'Scan & tick QA', { page: { type: 'string' }, url: { type: 'string' }, workspaceRoot: { type: 'string' }, allowNonTheme: { type: 'boolean' }, tabId: { type: 'string' }, profile: QA_VALIDATE_PROPERTIES.profile, thresholds: QA_VALIDATE_PROPERTIES.thresholds, baselineViewports: QA_VALIDATE_PROPERTIES.baselineViewports, multiBreakpoint: QA_VALIDATE_PROPERTIES.multiBreakpoint, waivers: QA_VALIDATE_PROPERTIES.waivers, pick: { type: 'string', enum: ['max-variants', 'long-title', 'sold-out', 'no-image'] }, autoSeed: { type: 'boolean' } }, [], [], 'tabId'],
  ['theme.cockpit_findings', 'QA findings', { tabId: { type: 'string' } }, [], [], 'tabId'],
  ['theme.cockpit_report', 'Checklist report', { scope: { type: 'string' }, tabId: { type: 'string' } }, [], [], 'tabId'],
  ['theme.style_override', 'CSS override', { operation: { type: 'string', enum: ['apply', 'clear', 'remove', 'revert'] }, id: { type: 'string' }, css: { type: 'string' }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } }, ['operation'], [], 'tabId'],
  ['theme.unlock_storefront', 'Unlock /password (no CAPTCHA)', { password: { type: 'string' }, platform: { type: 'string', enum: ['haravan', 'shopify'] }, tabId: { type: 'string' } }, [], [], 'tabId'],
  ['anti.agent.file_upload', 'Upload files.', { ...EXPECT_URL_PROPERTY, ...INCLUDE_EFFECTS_PROPERTY, refOrSelector: { type: 'string' }, filePaths: { type: 'array', items: { type: 'string' } }, viaFileChooser: { type: 'boolean' }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } }, ['refOrSelector', 'filePaths'], [], 'tabId'],
  ['anti.agent.drop', 'Drop files.', { refOrSelector: { type: 'string' }, filePaths: { type: 'array', items: { type: 'string' } }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } }, ['refOrSelector', 'filePaths'], [], 'tabId'],
  ['anti.agent.drag', 'Drag pointer', { fromRef: { type: 'string' }, fromSelector: { type: 'string' }, fromX: { type: 'number' }, fromY: { type: 'number' }, toRef: { type: 'string' }, toSelector: { type: 'string' }, toX: { type: 'number' }, toY: { type: 'number' }, steps: { type: 'number' }, force: { type: 'boolean' }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } }, [], [], 'tabId'],
  ['anti.inspect.snapshot', 'DOM snapshot', { tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] }, selector: { type: 'string' }, viewportOnly: { type: 'boolean' }, diff: { type: 'boolean' }, compact: { type: 'boolean' }, maxItems: { type: 'number' } }, [], [], 'tabId'],
  ['anti.browser.evaluate', 'Page JS: 15s, cap 29s, 30 s overall', { ...EXPECT_URL_PROPERTY, expression: { type: 'string' }, expressionFile: { type: 'string' }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] }, allowDegradedSurface: { type: 'boolean' }, timeoutMs: { type: 'number' } }, [], [{ required: ['expression'] }, { required: ['expressionFile'] }], 'tabId'],
  ['anti.browser.evaluate_frame', 'Run iframe JS', { expression: { type: 'string' }, expressionFile: { type: 'string' }, frameUrl: { type: 'string', minLength: 1 }, frameId: { type: 'number' }, frameIndex: { type: 'number' }, frameSelector: { type: 'string' }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } }, [], [{ required: ['expression'] }, { required: ['expressionFile'] }], 'tabId'],
  ['anti.browser.extract', 'Extract DOM fields/list/table or GET JSON', { tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] }, fields: { type: 'object' }, list: { type: 'object' }, table: { type: ['string', 'object'] }, fetchJson: { type: 'object' }, strict: { type: 'boolean' }, maxBytes: { type: 'number' }, timeoutMs: { type: 'number' } }, [], { anyOf: [{ required: ['fields'] }, { required: ['list'] }, { required: ['table'] }, { required: ['fetchJson'] }] }, 'tabId'],
  ['anti.telemetry.record_fallback', 'Log fallback', { primaryTool: { type: 'string' }, fallbackTool: { type: 'string' }, fallbackResult: { type: 'string', enum: ['SUCCESS', 'FAILED', 'SKIPPED'] }, sessionId: { type: 'string' }, targetUrl: { type: 'string' }, errorCode: { type: 'string' }, errorMessage: { type: 'string' }, durationMs: { type: 'number' }, notes: { type: 'string' } }, ['primaryTool', 'fallbackTool', 'fallbackResult']],
  ['anti.inspect.styles', 'Computed CSS', { selector: { type: 'string' }, ref: { type: 'string' }, properties: { type: 'array', items: { type: 'string' } }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } }, [], [], 'tabId'],
  ['anti.inspect.region', 'Region bounds', { x: { type: 'number' }, y: { type: 'number' }, width: { type: 'number' }, height: { type: 'number' }, selector: { type: 'string' }, ref: { type: 'string' }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } }, [], [], 'tabId'],
  ['anti.trace.interaction', 'Trace action', { action: { type: 'string', enum: ['click', 'hover', 'focus', 'type', 'scroll'] }, selector: { type: 'string' }, ref: { type: 'string' }, text: { type: 'string' }, deltaY: { type: 'number' }, settleMs: { type: 'number' }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } }, ['action'], [], 'tabId'],
  ['anti.visual.compare', 'Visual compare', { baselineScreenshotRef: { type: 'string' }, baselineRef: { type: 'string' }, comparisonTabId: { type: 'string' }, tolerance: { type: 'number' }, selector: { type: 'string' }, clipRect: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' }, width: { type: 'number' }, height: { type: 'number' } } }, maskSelectors: { type: 'array', items: { type: 'string' } }, maskOptionalSelectors: { type: 'array', items: { type: 'string' } }, ignoreSelectors: { type: 'array', items: { type: 'string' } }, freezeMedia: { type: 'boolean' }, isolateTrackers: { type: 'boolean' }, normalizeScroll: { type: 'boolean' }, fullPage: { type: 'boolean' }, useDefaultWidgetMasks: { type: 'boolean' }, leaseToken: { type: 'string' }, trackedSelectors: { type: 'array', items: { type: 'string' } }, heightTolerance: { type: 'number' }, allowHeightDrift: { type: 'boolean' }, maxGeometryDeltaPx: { type: 'number' }, expectedUrl: { type: 'string' }, expectedTargetUrl: { type: 'string' }, expectedBaselineUrl: { type: 'string' }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } }, [], [], 'tabId'],
  ['anti.visual.promote_baseline', 'Promote baseline', { tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] }, fullPage: { type: 'boolean' }, clipRect: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' }, width: { type: 'number' }, height: { type: 'number' } } }, materializeDataSrc: { type: 'boolean' } }, [], [], 'tabId'],
  ['anti.media.freeze', 'Freeze media', { tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] }, freeze: { type: 'boolean' } }, [], [], 'tabId'],
  ['anti.layout.compare_candidates', 'Compare CSS', { tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] }, scopeSelector: { type: 'string' }, candidates: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, label: { type: 'string' }, css: { type: 'string' } }, required: ['id', 'css'] } }, breakpoints: { type: 'array', items: { type: 'number' } }, settleMs: { type: 'number' }, includeBaseline: { type: 'boolean' } }, ['scopeSelector', 'candidates'], [], 'tabId'],
  ['anti.qa.state_matrix', 'Probe overlays (CLOSE_ESCAPE_FAILED, CLOSE_ESCAPE_UNMEASURED, CLOSE_ESCAPE_FLAKY)', { tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] }, triggers: { type: 'array', items: { type: 'object', properties: { selector: { type: 'string' }, panelSelector: { type: 'string' }, closeSelector: { type: 'string' }, kind: { type: 'string', enum: ['drawer', 'modal', 'dropdown', 'megamenu'] } }, required: ['selector'] } }, maxTriggers: { type: 'number' }, settleMs: { type: 'number' }, closeMethods: { type: 'array', items: { type: 'string', enum: ['escape', 'close-button', 'backdrop'] } }, gradeVisualQuality: { type: 'boolean' }, autoPopulate: { type: 'string', enum: ['pdp'] } }, [], [], 'tabId'],
  ['anti.qa.visual_quality', 'Audit contrast/taps', { tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] }, mobile: { type: 'boolean' }, skipPageEnd: { type: 'boolean' }, scopeSelector: { type: 'string' }, allowDegradedSurface: { type: 'boolean' } }, [], [], 'tabId'],
  ['anti.qa.variant_image_probe', 'Click variants and verify PDP image changes', { ...PROBE_TAB_PROPERTIES, maxValues: { type: 'number' }, productHandle: { type: 'string' } }, [], [], 'tabId'],
  ['anti.qa.pdp_contract', 'Check PDP contract (variants/qty/ATC/SKU)', { ...PROBE_TAB_PROPERTIES }, [], [], 'tabId'],
  ['anti.qa.cart_contract', 'Check cart', { ...PROBE_TAB_PROPERTIES, exerciseCart: { type: 'boolean' }, allowRemove: { type: 'boolean' }, autoSeed: { type: 'boolean' } }, [], [], 'tabId'],
  ['anti.qa.menu_depth', 'Check nesting depth of desktop/mobile menus', { ...PROBE_TAB_PROPERTIES, expectedMaxDepth: { type: 'number' }, mobile: { type: 'boolean' } }, [], [], 'tabId'],
  ['anti.qa.page_structure', 'Classify page sections and homepage layout', { ...PROBE_TAB_PROPERTIES, rules: { type: 'object' }, viewportHeight: { type: 'number' } }, [], [], 'tabId'],
  ['anti.qa.pick_product', 'Pick a product from a /collections/all crawl', { ...PROBE_TAB_PROPERTIES, strategy: { type: 'string', enum: ['max-variants', 'long-title', 'sold-out', 'no-image'], description: 'max-variants|long-title|sold-out|no-image' }, sampleLimit: { type: 'number' } }, ['strategy'], [], 'tabId'],
  ['anti.perf.lighthouse', 'Run Lighthouse headlessly with tab cookies', { tabId: { type: 'string' }, url: { type: 'string' }, formFactor: { type: 'string', enum: ['mobile', 'desktop'] }, categories: { type: 'array', items: { type: 'string', enum: ['performance', 'accessibility', 'best-practices', 'seo'] } }, outputPath: { type: 'string' }, expectRequestContains: { type: 'string' }, timeoutMs: { type: 'number' }, waitMs: { type: 'number' } }, [], [], 'tabId'],
  ['anti.perf.lighthouse_result', 'Read a Lighthouse result by its async jobId', { jobId: { type: 'string' }, waitMs: { type: 'number' } }, ['jobId']],
  ['anti.diagnostics.memory', 'Show RAM/CPU usage, tab PIDs and top tasks', { topN: { type: 'number' } }],
  ['anti.automation.list', 'List local automations and current status', { enabled: { type: 'boolean' } }],
  ['anti.automation.runs', 'Read automation runs by ID, status or limit', { automationId: { type: 'string' }, status: { type: 'string', enum: ['ok', 'failed', 'skipped_precheck', 'timeout', 'missed', 'queued'] }, limit: { type: 'number' } }],
  ['theme.package_check', 'Check a theme directory or ZIP file offline', { workspaceRoot: { type: 'string' }, zipPath: { type: 'string' }, expectedBrand: { type: 'string' }, forbiddenWords: { type: 'array', items: { type: 'string' } }, formBefore: { type: 'object' }, formAfter: { type: 'object' }, allowNonTheme: { type: 'boolean' } }],
  ['anti.inspect.page_inventory', 'Page sections', { tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } }, [], [], 'tabId'],
  ['anti.inspect.style_diff', 'Diff CSS', { selector: { type: 'string' }, comparisonSelector: { type: 'string' }, tabId: { type: 'string' }, comparisonTabId: { type: 'string' }, properties: { type: 'array', items: { type: 'string' } } }, ['selector'], [], 'tabId'],
  ['anti.spec.validate_gate', 'Validate spec', { specTabId: { type: 'string' }, targetTabId: { type: 'string' }, tolerance: { type: 'number' } }, ['specTabId']],
  ['anti.agent.sequence', 'Run actions.', { ...EXPECT_URL_PROPERTY, ...INCLUDE_EFFECTS_PROPERTY, actions: SEQUENCE_STEPS_PROPERTY, steps: SEQUENCE_STEPS_PROPERTY, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] }, stopOnError: { type: 'boolean' } }, [], [{ required: ['actions'] }, { required: ['steps'] }], 'tabId'],
  ['anti.artifact.read', 'Read artifact', { artifactId: { type: 'string' }, offset: { type: 'number' }, limit: { type: 'number' } }, ['artifactId']],
  ['anti.artifact.stat', 'Artifact stat', { artifactId: { type: 'string' } }, ['artifactId']],
  ['browser.wait', 'Wait (5s, max 30s; clamped: true).', { condition: { type: 'string', enum: ['selector', 'url', 'navigation', 'dom-stable', 'network', 'actionability', 'generation', 'ref', 'document_loaded', 'url_match', 'network_idle', 'dom_stable', 'images-settled', 'timeout'] }, type: { type: 'string', enum: ['selector', 'url', 'navigation', 'dom-stable', 'network', 'actionability', 'generation', 'ref', 'document_loaded', 'url_match', 'network_idle', 'dom_stable', 'images-settled', 'timeout'] }, selector: { type: 'string' }, ref: { type: 'string' }, urlPattern: { type: 'string' }, url: { type: 'string' }, minGeneration: { type: 'number' }, state: { type: 'string', enum: ['attached', 'visible', 'actionable', 'detached', 'hidden'] }, timeoutMs: { type: 'number' }, timeout: { type: 'number' }, ms: { type: 'number' }, idleWindowMs: { type: 'number' }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } }, [], { anyOf: [{ required: ['condition'] }, { required: ['type'] }, { required: ['selector'] }, { required: ['ref'] }, { required: ['urlPattern'] }, { required: ['url'] }, { required: ['minGeneration'] }, { required: ['timeout'] }, { required: ['ms'] }, { required: ['timeoutMs'] }] }, 'tabId'],
  ['file.read', 'Read file', { path: { type: 'string' }, maxBytes: { type: 'number' } }, ['path']],
  ['file.write', 'Write file', { path: { type: 'string' }, content: { type: 'string' } }, ['path', 'content']],
  ['anti.theme.resolve_element', 'Map DOM to theme', { selector: { type: 'string' }, ref: { type: 'string' }, workspaceRoot: { type: 'string' }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } }, [], [], 'tabId'],
  ['anti.inspect.matched_styles', 'Matched CSS', { nodeId: { type: 'number' }, selector: { type: 'string' }, ref: { type: 'string' }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] }, stylesheetUrlMap: { type: 'object' } }, [], [], 'tabId'],
  ['anti.inspect.responsive_matrix', 'Responsive probe', { selector: { type: 'string' }, tabId: { type: 'string' }, customBreakpoints: { type: 'array', items: { type: 'object' } }, viewports: SWEEP_VIEWPORTS_PROPERTY }, [], [], 'tabId'],
  ['anti.theme.await_cdn_sync', 'Poll CDN sync (SHA-256 / expectContains).', { assetPath: { type: 'string' }, asset: { type: 'string' }, workspaceRoot: { type: 'string' }, themeRoot: { type: 'string' }, cwd: { type: 'string' }, allowNonTheme: { type: 'boolean' }, timeoutMs: { type: 'number' }, pollIntervalMs: { type: 'number' }, reloadOnMatch: { type: 'boolean' }, expectContains: { type: 'array', items: { type: 'string' }, description: 'Req for .liquid' }, expectNotContains: { type: 'array', items: { type: 'string' } }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } }, [], { anyOf: [{ required: ['assetPath'] }, { required: ['asset'] }] }, 'tabId'],
  ['anti.qa.batch_matrix', 'Sweep routes', { routes: { type: 'array', items: { type: 'string' } }, breakpoints: { type: 'array', items: { type: 'number' } }, viewports: SWEEP_VIEWPORTS_PROPERTY, tabId: { type: 'string' } }, ['routes'], [], 'tabId'],
  ['anti.verification.record_claim', 'Record claim', { claim: { type: 'string' }, category: { type: 'string', enum: ['INTERACTION', 'LAYOUT', 'RESPONSIVE', 'CUSTOM', 'VISUAL'] }, actor: { type: 'string', enum: ['agent', 'user'] }, tabId: { type: 'string' }, selector: { type: 'string' }, expectedHeight: { type: 'number' }, expectedSections: { type: 'number' }, tolerance: { type: 'number' }, proofObligations: { type: 'array', maxItems: 50, items: { type: 'object', properties: { id: { type: 'string' }, metric: { type: 'string' }, tolerance: { type: 'number' }, critical: { type: 'boolean' }, expected: {} }, required: ['metric'] } }, linkedIssueId: { type: 'string' } }, ['claim', 'tabId', 'category']],
  ['anti.verification.verify_claim', 'Verify claim', { claimId: { type: 'string' }, witnessObservation: { type: 'string' }, semanticFailureObservation: { type: 'string' } }, ['claimId']],
  ['anti.theme.export_clean', 'Export HTML', { outputPath: { type: 'string' }, selector: { type: 'string' }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] }, clean: { type: 'boolean', default: true }, materialize: { type: 'boolean', default: true }, materializeDataSrc: { type: 'boolean' } }, ['outputPath'], [], 'tabId'],
  ['anti.browser.dump_dom', 'Dump DOM', { outputPath: { type: 'string' }, selector: { type: 'string' }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] }, clean: { type: 'boolean', default: true }, materialize: { type: 'boolean', default: true }, materializeDataSrc: { type: 'boolean' } }, ['outputPath'], [], 'tabId'],
  ['anti.verification.list', 'List claims', { verdict: { type: 'string', enum: ['VERIFIED', 'PARTIAL', 'REJECTED', 'INCONCLUSIVE', 'UNVERIFIED'] }, actor: { type: 'string', enum: ['agent', 'user'] }, tabId: { type: 'string' }, stalemateState: { type: 'string', enum: ['ACTIVE', 'STALEMATE', 'EXEMPTION_WAIVED'] }, limit: { type: 'number' } }],
  ['core.query', 'Query claims', { text: { type: 'string' }, platform: { type: 'string' }, unitId: { type: 'string' }, unitIds: { type: 'array', items: { type: 'string' } }, kind: { type: 'string' }, limit: { type: 'number' }, includeGlobal: { type: 'boolean' } }],
  ['core.context_pack', 'Context Pack', { task: { type: 'string' }, platform: { type: 'string' }, unitIds: { type: 'array', items: { type: 'string' } }, limit: { type: 'number' }, sessionId: { type: 'string' }, includeGlobal: { type: 'boolean' }, diagnostics: { type: 'boolean' }, scope: { type: 'string' } }, ['task']],
  ['core.recommend', 'Recommend', { task: { type: 'string' }, platform: { type: 'string' }, unitIds: { type: 'array', items: { type: 'string' } }, sessionId: { type: 'string' }, includeGlobal: { type: 'boolean' }, scope: { type: 'string' } }, ['task']],
  ['core.receipt', 'Issue receipt', { task: { type: 'string' }, packId: { type: 'string' }, recommendation: { type: 'string' }, abstained: { type: 'boolean' } }, ['task', 'recommendation']],
  ['core.ingest_outcome', 'Ingest outcome', { task: { type: 'string' }, context: { type: 'string' }, outcome: { type: 'string' }, verificationRef: { type: 'string' }, unitId: { type: 'string' }, platform: { type: 'string' }, packIds: { type: 'array', items: { type: 'string' } }, linkKind: { type: 'string', enum: ['session', 'leader-job', 'manual'] }, lesson: { type: 'string' }, projectRoot: { type: 'string' } }, ['task', 'outcome']],
  ['core.adjudicate', 'Adjudicate', { candidateId: { type: 'string' }, decision: { type: 'string', enum: ['PROMOTE', 'REJECT', 'SUPERSEDE'] }, authority: { type: 'string' }, rationale: { type: 'string' }, scope: { type: 'string', enum: ['production', 'acceptance-test'] } }, ['candidateId', 'decision', 'authority']],
  ['core.stats', 'Core counts', {}],
  ['core.health', 'Core health', { staleDays: { type: 'number' } }],
  ['core.reuse_metric', 'Reuse counts', { task: { type: 'string' }, limit: { type: 'number' } }, ['task']],
  ['core.domain', 'Domain view', { name: { type: 'string' } }, ['name']],
  ['core.invalidate', 'Stale claims', { entryId: { type: 'string' }, path: { type: 'string' } }],
  ['core.revoke', 'Revoke claims', { entryId: { type: 'string' }, path: { type: 'string' } }],
  ['core.snapshot', 'Save snapshot', { note: { type: 'string' } }],
  ['core.rollback', 'Load snapshot', { releaseId: { type: 'string' } }, ['releaseId']],
  // v4: Experience Graph
  ['core.record_experience_node', 'Add graph node', { kind: { type: 'string' }, refId: { type: 'string' }, label: { type: 'string' }, context: { type: 'string' } }, ['kind']],
  ['core.record_experience_edge', 'Add graph edge', { fromNodeId: { type: 'string' }, toNodeId: { type: 'string' }, kind: { type: 'string' }, evidence: { type: 'string' } }, ['fromNodeId', 'toNodeId', 'kind']],
  ['core.experience_chain', 'Graph BFS', { fromNodeId: { type: 'string' }, depth: { type: 'number' } }, ['fromNodeId']],
  // v4: Anti-Pattern Library
  ['core.record_anti_pattern', 'Add anti-pattern', { name: { type: 'string' }, whatNotToDo: { type: 'string' }, symptoms: { type: 'string' }, evidence: { type: 'string' }, affectedPlatform: { type: 'string' }, replacement: { type: 'string' } }, ['name']],
  ['core.anti_patterns', 'List anti-patterns', { platform: { type: 'string' }, status: { type: 'string' }, limit: { type: 'number' }, offset: { type: 'number' } }],
  // v4: Workaround Library
  ['core.record_workaround', 'Add workaround', { problem: { type: 'string' }, condition: { type: 'string' }, solution: { type: 'string' }, reason: { type: 'string' }, platform: { type: 'string' }, version: { type: 'string' }, evidence: { type: 'string' } }, ['problem']],
  ['core.workarounds', 'List workarounds', { platform: { type: 'string' }, stillValid: { type: 'boolean' }, limit: { type: 'number' }, offset: { type: 'number' } }],
  // v4: Fix Patterns
  ['core.record_fix_pattern', 'Add fix pattern', { before: { type: 'string' }, after: { type: 'string' }, why: { type: 'string' }, evidence: { type: 'string' }, lesson: { type: 'string' } }],
  ['core.fix_patterns', 'List fix patterns', { platform: { type: 'string' }, limit: { type: 'number' }, offset: { type: 'number' } }],
  // v4: Case-Based Reasoning
  ['core.find_similar', 'Find similar', { task: { type: 'string' }, platform: { type: 'string' }, limit: { type: 'number' }, includeGlobal: { type: 'boolean' } }, ['task']],
  // v4: Uncertainty Engine
  ['core.classify_uncertainty', 'Uncertainty', { claimId: { type: 'string' }, task: { type: 'string' } }],
  // v4: Knowledge Decay
  ['core.decay_check', 'Check decay', { staleDays: { type: 'number' } }],
  ['core.corpus_audit', 'Corpus audit', {}],
  ['core.candidates', 'List candidates', { status: { type: 'string' }, limit: { type: 'number' }, triage: { type: 'boolean' } }],
  ['core.mark_injected', 'Mark injected', { packId: { type: 'string' }, sessionId: { type: 'string' }, projectRoot: { type: 'string' }, claimIds: { type: 'array', items: { type: 'string' } } }, ['packId', 'claimIds']],
  ['core.reinforce', 'Reinforce', { claimIds: { type: 'array', items: { type: 'string' } }, reason: { type: 'string', enum: ['outcome', 'receipt', 'manual'] }, day: { type: 'string' } }, ['claimIds', 'reason']],
  ['core.search_index', 'Search index', { text: { type: 'string' }, platform: { type: 'string' }, scope: { type: 'string' }, kinds: { type: 'array', items: { type: 'string' } }, limit: { type: 'number' } }, ['text']],
  ['core.timeline', 'Timeline rows', { anchorId: { type: 'string' }, before: { type: 'number' }, after: { type: 'number' } }, ['anchorId']],
  ['core.get_many', 'Fetch by ids', { ids: { type: 'array', items: { type: 'string' } }, maxIds: { type: 'number' } }, ['ids']],
  ['core.record_unknown', 'Add unknown', { domain: { type: 'string' }, question: { type: 'string' }, scope: { type: 'string' }, platform: { type: 'string' }, severity: { type: 'string', enum: ['low', 'medium', 'high', 'critical'] }, requiredAuthority: { type: 'string' }, requiredConfidence: { type: 'string' }, probes: { type: 'array', items: { type: 'object' } } }, ['domain', 'question']],
  ['core.update_unknown', 'Update unknown', { unknownId: { type: 'string' }, expectedRevision: { type: 'number' }, status: { type: 'string', enum: ['open', 'investigating', 'blocked', 'contradicted', 'resolved'] }, severity: { type: 'string', enum: ['low', 'medium', 'high', 'critical'] }, supporting: { type: 'array', items: { type: 'string' } }, contradicting: { type: 'array', items: { type: 'string' } }, resolution: { type: 'object' } }, ['unknownId', 'expectedRevision']],
  ['core.unknowns', 'List unknowns', { status: { type: 'string', enum: ['open', 'investigating', 'blocked', 'contradicted', 'resolved'] }, platform: { type: 'string' }, scope: { type: 'string' }, limit: { type: 'number' }, offset: { type: 'number' } }],
  ['core.adjudicate_batch', 'Batch adjudicate', { items: { type: 'array', items: { type: 'object' } }, authority: { type: 'string' }, scope: { type: 'string', enum: ['production', 'acceptance-test'] } }, ['items', 'authority']],
  ['core.upsert_session_summary', 'Save summary', { sessionId: { type: 'string' }, segment: { type: 'number' }, projectRoot: { type: 'string' }, request: { type: 'string' }, investigated: { type: 'string' }, learned: { type: 'string' }, completed: { type: 'string' }, nextSteps: { type: 'string' }, notes: { type: 'string' } }, ['sessionId']],
  ['core.last_summary', 'Last summary', { projectRoot: { type: 'string' } }],
  ['core.knowledge_gaps', 'Knowledge gaps', { staleDays: { type: 'number' } }],
  // v4: Phase Gates
  ['core.check_phase_gate', 'Check gate', { phase: { type: 'string' }, gate: { type: 'string' } }, ['phase', 'gate']],
  ['core.resolve_conflict', 'Resolve conflict', { id: { type: 'string' }, classification: { type: 'string', enum: ['GENERAL_RULE', 'CONTEXTUAL_RULE', 'LEGACY_RULE', 'EXCEPTION', 'CONFLICTED', 'UNRESOLVED'] }, note: { type: 'string' }, resolved: { type: 'boolean' } }, ['id', 'classification']],
  // v4: Core Regression
  ['core.record_regression', 'Add regression', { newKnowledge: { type: 'string' }, affectedRules: { type: 'array', items: { type: 'string' } }, affectedCases: { type: 'array', items: { type: 'string' } }, affectedRecommendations: { type: 'array', items: { type: 'string' } }, checks: { type: 'array', items: { type: 'object' } } }],
  ['core.replay_regression', 'Replay regression', { regressionId: { type: 'string' } }, ['regressionId']],
  ['core.record_observation', 'Add observation', { source: { type: 'string' }, kind: { type: 'string' }, payload: {} }, ['source', 'kind']],
  // v4: Principles
  ['core.record_principle', 'Add principle', { statement: { type: 'string' }, source: { type: 'string' }, derivedFrom: { type: 'string' } }, ['statement']],
  ['core.principles', 'List principles', { status: { type: 'string' }, limit: { type: 'number' }, offset: { type: 'number' } }],
  // v4: Hidden Requirements
  ['core.record_hidden_requirement', 'Add hidden req', { task: { type: 'string' }, explicitReq: { type: 'string' }, inferredReq: { type: 'string' }, likelihood: { type: 'string' }, evidence: { type: 'string' } }, ['task']],
  ['core.hidden_requirements', 'List hidden reqs', { task: { type: 'string' }, limit: { type: 'number' }, offset: { type: 'number' } }],
  // v4: Commercial Intelligence
  ['core.record_commercial', 'Add commercial', { taskType: { type: 'string' }, quote: { type: 'number' }, scope: { type: 'string' }, estimate: { type: 'number' }, actual: { type: 'number' }, risk: { type: 'string' }, revisionCount: { type: 'number' } }, ['taskType']],
  ['core.commercial_intel', 'List commercial', { taskType: { type: 'string' }, limit: { type: 'number' }, offset: { type: 'number' } }],
  // v4: Tool Intelligence
  ['core.record_tool', 'Add tool intel', { name: { type: 'string' }, problemSolved: { type: 'string' }, workflowStage: { type: 'string' }, inputs: { type: 'string' }, outputs: { type: 'string' }, failureModes: { type: 'string' }, timeSaved: { type: 'number' }, maintenanceCost: { type: 'number' }, roi: { type: 'number' }, usageFrequency: { type: 'string' } }, ['name']],
  ['core.tool_intel', 'List tool intel', { status: { type: 'string' }, limit: { type: 'number' }, offset: { type: 'number' } }],
  // v4: Archetypes
  ['core.record_archetype', 'Add archetype', { name: { type: 'string' }, platform: { type: 'string' }, maturityLevel: { type: 'number' }, evidence: { type: 'array', items: { type: 'string' } } }, ['name']],
  ['core.archetypes', 'List archetypes', { platform: { type: 'string' }, limit: { type: 'number' }, offset: { type: 'number' } }],
  // v4: Platform Semantics
  ['core.record_platform_semantic', 'Add platform fact', { platform: { type: 'string' }, semanticRole: { type: 'string' }, propertyName: { type: 'string' }, cssFact: { type: 'string' }, semanticTruth: { type: 'string' }, evidence: { type: 'string' } }, ['platform', 'semanticRole']],
  ['core.platform_semantics', 'List platform facts', { platform: { type: 'string' }, semanticRole: { type: 'string' }, limit: { type: 'number' }, offset: { type: 'number' } }],
  // v4: Practice Parity
  ['core.record_practice_parity', 'Add parity', { practice: { type: 'string' }, declared: { type: 'string' }, observed: { type: 'string' }, gap: { type: 'string' }, evidence: { type: 'string' } }, ['practice']],
  ['core.practice_parity', 'List parity', { practice: { type: 'string' }, limit: { type: 'number' }, offset: { type: 'number' } }],
  // v4: Skill Genealogy
  ['core.record_skill_version', 'Add skill ver', { skillId: { type: 'string' }, version: { type: 'string' }, failure: { type: 'string' }, fix: { type: 'string' }, production: { type: 'string' } }, ['skillId']],
  ['core.skill_genealogy', 'Skill history', { skillId: { type: 'string' } }, ['skillId']],
  // v4: Enriched Context Pack & Receipt
  ['core.context_pack_v2', 'Pack rules + cases', { task: { type: 'string' }, platform: { type: 'string' }, unitIds: { type: 'array', items: { type: 'string' } }, limit: { type: 'number' }, sessionId: { type: 'string' }, includeGlobal: { type: 'boolean' }, scope: { type: 'string' } }, ['task']],
  ['core.receipt_v2', 'Enriched Decision Receipt', { task: { type: 'string' }, packId: { type: 'string' }, recommendation: { type: 'string' }, abstained: { type: 'boolean' }, platform: { type: 'string' } }, ['task', 'recommendation']],
  // Terminal PTY sessions: registered under their own names, so dispatch is
  // unchanged and no routing row is needed.
  ['terminal.write', 'Write pane/leader-wake. POLICY_DENIED REFUSED_THEME_*; Leader: key/keys/message/force/shell/deliveryWaitMs/waitIdleMs/purpose', { sessionId: { type: 'string' }, input: { type: 'string', description: 'Text (\\n submits)' }, key: { type: 'string', enum: ['enter', 'esc', 'ctrl-c', 'tab', 'up', 'down', 'right', 'left'] }, keys: { type: 'array', items: { type: 'string', enum: ['enter', 'esc', 'ctrl-c', 'tab', 'up', 'down', 'right', 'left'] }, maxItems: 16, description: 'Leader; esc last' }, message: { type: 'string' }, force: { type: 'boolean' }, shell: { type: 'boolean' }, deliveryWaitMs: { type: 'number', description: '0..7000' }, waitIdleMs: { type: 'number', description: '0..30000' }, purpose: { type: 'string', enum: ['leader-wake'], description: 'Self-wake' } }, ['sessionId'], [{ required: ['input'] }, { required: ['key'] }, { required: ['keys'] }, { required: ['message'] }]],
  ['terminal.resize', 'Resize child pane', { sessionId: { type: 'string' }, cols: { type: 'number' }, rows: { type: 'number' } }, ['sessionId', 'cols', 'rows']],
  ['terminal.wait', 'Wait match|exit|silence|run-idle; SESSION_SLEEPING, timedOut/lastSeq, clamped:true at maxTimeoutMs', { sessionId: { type: 'string' }, sessionIds: { type: 'array', items: { type: 'string' }, description: 'run-idle (<=16)' }, condition: { type: 'string', enum: ['output-match', 'exit', 'silence', 'run-idle'] }, pattern: { type: 'string' }, sessionGeneration: { type: 'number' }, afterSeq: { type: 'number' }, silenceMs: { type: 'number' }, minRunSeq: { type: 'number' }, afterEventAt: { type: 'number' }, timeoutMs: { type: 'number' } }, []],
  ['terminal.list', 'List panes (Leader: all+state/hooks). includeBuffer:false omits tails', { paged: { type: 'boolean' }, includeBuffer: { type: 'boolean', description: 'def true' } }],
  ['terminal.create', 'Create child pane (reuse:true; queues if RAM<2GB)', { cwd: { type: 'string' }, name: { type: 'string', description: 'Leader' }, capsuleId: { type: 'string' }, parentId: { type: 'string' }, initialCols: { type: 'number' }, initialRows: { type: 'number' }, reuse: { type: 'boolean' }, workerKind: { type: 'string', enum: ['agy', 'omp', 'subagent', 'automation', 'shell'] }, queue: { type: 'boolean' } }],
  ['terminal.close', 'Close child pane or cancel sq-* ticket', { sessionId: { type: 'string' }, isSplit: { type: 'boolean' }, removeMintedProject: { type: 'boolean', description: 'Leader' } }, ['sessionId']],
  ['anti.sheet.extract', 'Read Sheet row/header via GViz CSV', { tabId: { type: 'string' }, row: { type: 'number' }, gid: { type: 'string' } }, [], [], 'tabId'],
  ['anti.sheet.write_cell', 'Set cell; verify (SAVED_UNCONFIRMED|FORMULA_EDITOR_CONFIRMED|SHEET_PROTECTED_RANGE)', { tabId: { type: 'string' }, cell: { type: 'string', description: 'A1' }, value: { type: ['string', 'number', 'boolean'] }, expectedPrevious: { type: ['string', 'number', 'boolean'] }, gid: { type: 'string' }, allowHeader: { type: 'boolean' }, confirmTimeoutMs: { type: 'number', minimum: 0, maximum: 90000, description: 'def 45s, max 90s' }, mode: { type: 'string', enum: ['replace', 'append'] } }, ['cell', 'value'], [], 'tabId'],
  ['anti.sheet.write_range', 'Write <=100 cells from A1 ref; stop if unconfirmed', { tabId: { type: 'string' }, cell: { type: 'string' }, values: { type: 'array', minItems: 1, maxItems: 100, items: { type: 'array', minItems: 1, items: { type: ['string', 'number', 'boolean'] } } }, expectedPrevious: { type: 'array', items: { type: 'array', items: { type: ['string', 'number', 'boolean'] } } }, gid: { type: 'string' }, allowHeader: { type: 'boolean' }, confirmTimeoutMs: { type: 'number', minimum: 0, maximum: 90000 }, mode: { type: 'string', enum: ['replace', 'append'] } }, ['cell', 'values'], [], 'tabId'],
  ['anti.sheet.find_rows', 'GViz row search by column/header (default 50)', { tabId: { type: 'string' }, query: { type: 'string' }, column: { type: 'string' }, gid: { type: 'string' }, exact: { type: 'boolean' }, caseSensitive: { type: 'boolean' }, limit: { type: 'number', minimum: 1, maximum: 200 } }, ['query'], [], 'tabId'],
  ['anti.inspect.layout', 'Inspect layout boxes & visibility', { selector: { type: 'string' }, selectors: { type: 'array', items: { type: 'string' } }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } }, [], [], 'tabId'],
  ['anti.inspect.font', 'Inspect rendered fonts & VN glyphs', { selector: { type: 'string' }, ref: { type: 'string' }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } }, [], [], 'tabId'],
  ['browser.set-device-preset', 'Set viewport, DPR, UA + touch', { presetId: { type: 'string' }, tabId: { type: 'string' }, reload: { type: 'boolean' } }, ['presetId'], [], 'tabId'],
  ['browser.list-device-presets', 'List presets', {}],
  ['theme.transaction.begin', 'Begin theme tx', { context: { type: 'object', properties: { storeId: { type: 'string' }, storeDomain: { type: 'string' }, themeId: { type: 'string' }, workspaceRoot: { type: 'string' }, targetTabId: { type: 'string' }, platform: { type: 'string', enum: ['haravan', 'sapo', 'shopify'] } }, required: ['storeId', 'storeDomain', 'themeId', 'workspaceRoot', 'targetTabId', 'platform'] }, policy: { type: 'string', enum: ['HARD_FAIL_ROLLBACK', 'EXPLORATORY_HOLD', 'PERMISSIVE'] }, initialBrowserEpoch: { type: 'number' }, initialDocGen: { type: 'number' } }, ['context']],
  ['theme.transaction.write_cas', 'CAS write file', { workspaceRoot: { type: 'string' }, relativePath: { type: 'string' }, content: { type: 'string' }, expectedSha256: { type: 'string' }, targetTabId: { type: 'string' } }, ['relativePath', 'content']],
  ['theme.transaction.await_sync_and_reload', 'Await sync & reload (terminal cursor)', { workspaceRoot: { type: 'string' }, cursor: { type: 'object', properties: { sessionId: { type: 'string' }, sessionGeneration: { type: 'number' }, baselineSeq: { type: 'number' } }, required: ['sessionId', 'sessionGeneration', 'baselineSeq'] }, pattern: { type: 'string' }, timeoutMs: { type: 'number' }, tabId: { type: 'string' } }, ['cursor'], [], 'tabId'],
  ['theme.transaction.settle', 'Settle theme tx', { workspaceRoot: { type: 'string' }, verdict: { type: 'string', enum: ['VERIFIED', 'REJECTED', 'HELD'] }, details: { type: 'object' } }, ['verdict']],
  ['theme.transaction.rollback', 'Rollback tx', { workspaceRoot: { type: 'string' }, reason: { type: 'string' } }],
  ['theme.transaction.resolve_hold', 'Rollback HELD tx', { workspaceRoot: { type: 'string' }, action: { type: 'string', enum: ['rollback'] }, reason: { type: 'string' } }, ['action']],
  ['anti.project.list', 'Find projects by name/path, workspacePath or shopHost', { query: { type: 'string' }, workspacePath: { type: 'string' }, shopHost: { type: 'string' }, includeUnregistered: { type: 'boolean' } }],
  ['connector.list', 'Discover tools granted app-wide', {}],
  ['connector.call', 'Call an app-wide connector tool', { provider: { type: 'string' }, tool: { type: 'string' }, args: { type: 'object' } }, ['provider', 'tool']],
]);

// Deprecated duplicate aliases hidden from tools/list to trim session prompt size while preserving
// backward-compatible tools/call and invoke() execution with a single stderr deprecation warning.
const DEPRECATED_TOOL_ALIASES = Object.freeze({
  'anti.theme.qa_validate': 'theme.qa_validate',
  'anti.browser.wait': 'browser.wait',
  'anti.theme.unlock_storefront': 'theme.unlock_storefront',
  'browser.set-viewport': 'anti.browser.set_viewport',
  'anti.theme.style_override': 'theme.style_override',
  'browser.promote-baseline': 'anti.visual.promote_baseline',
  'storefront.resolve_product': 'theme.resolve_product',
  'anti.theme.debug_bundle': 'theme.debug_bundle',
  'browser.get-viewport': 'anti.browser.get_viewport',
});

const DEPRECATED_ALIAS_LOOKUP = (() => {
  const map = new Map();
  const register = (variant, alias, canonical) => {
    if (variant && !map.has(variant)) map.set(variant, { alias, canonical });
  };
  for (const [alias, canonical] of Object.entries(DEPRECATED_TOOL_ALIASES)) {
    register(alias, alias, canonical);
    register(alias.replace(/\./g, '_'), alias, canonical);
    register(alias.replace(/[.-]/g, '_'), alias, canonical);
  }
  register('anti.theme.qa.validate', 'anti.theme.qa.validate', 'theme.qa_validate');
  register('anti.theme.debug.bundle', 'anti.theme.debug.bundle', 'theme.debug_bundle');
  return map;
})();

const DEPRECATED_ALIASES_BY_CANONICAL = (() => {
  const map = new Map();
  for (const [variant, info] of DEPRECATED_ALIAS_LOOKUP.entries()) {
    let list = map.get(info.canonical);
    if (!list) {
      list = [];
      map.set(info.canonical, list);
    }
    list.push(variant);
  }
  return map;
})();

function resolveDeprecatedToolAlias(name) {
  if (typeof name !== 'string' || !name) return null;
  return DEPRECATED_ALIAS_LOOKUP.get(name) || null;
}

function emitDeprecatedToolAliasWarning(rawName, info) {
  if (!info) return;
  const label = rawName === info.alias ? `'${rawName}'` : `'${rawName}' (${info.alias})`;
  process.stderr.write(`[AntiFan MCP] DEPRECATED tool alias ${label} -> '${info.canonical}'; use '${info.canonical}' instead.\n`);
}

// MCP annotations (readOnlyHint / destructiveHint / idempotentHint), generated from the catalogue policy by
// scripts/check-mcp-budget-dominance.mjs (--update-annotations) and verified there on every compile.
const getToolAnnotations = lazy(() => {
  try {
    return JSON.parse(fs.readFileSync(require('node:path').join(__dirname, 'mcp-annotations.json'), 'utf8'));
  } catch {
    return {};
  }
});

let currentAuthorityRevision = null;
let dynamicBootstrap = null;

// Bound-tab default for calls that omit tabId. It mirrors the authority rather than
// standing on its own: the proxy records every rotation it observes (switch/rebind/
// open/close-with-replacement) here and in the env, and an explicit clear sticks so a
// bootstrap file that still names a closed tab cannot resurrect it on the next call.
let boundTabOverride = null;
function resolveBoundTabId(fallbackTabId) {
  if (boundTabOverride) return boundTabOverride.tabId;
  if (process.env.ANTIFAN_BOUND_TAB_ID) return process.env.ANTIFAN_BOUND_TAB_ID;
  return typeof fallbackTabId === 'string' && fallbackTabId ? fallbackTabId : undefined;
}
function recordBoundTab(tabId) {
  const clean = typeof tabId === 'string' && tabId.length > 0 ? tabId : undefined;
  boundTabOverride = { tabId: clean };
  if (clean) process.env.ANTIFAN_BOUND_TAB_ID = clean;
  else delete process.env.ANTIFAN_BOUND_TAB_ID;
}

// The ambient bound-tab default is opt-in per advertised row: only a capability
// whose definition declares an ambient target field (row element 5) receives
// the session's bound tab when the caller omits that field. Rows that declare
// no ambient field — including filter-shaped fields like anti.verification.list's
// tabId — are dispatched exactly as called.
function ambientTargetFieldFor(method) {
  const canonical = resolveCanonicalToolName(method);
  const definitions = getDefinitions();
  const row = definitions.find(([defName]) => defName === canonical) || definitions.find(([defName]) => defName === method);
  const field = row && row[5];
  return typeof field === 'string' && field.length > 0 ? field : undefined;
}

let bootstrapChannelCache;
let bootstrapChannelRead = false;

/**
 * The bootstrap payload carries the bridge secret, so the channel it arrives on decides who can
 * read it: an environment block is visible to every same-user process, a pipe is not.
 *
 * Env wins when both are present because MCP client configs outside this repo (Codex, harness
 * configs) deliver the payload that way and this process cannot tell them to do otherwise. Only a
 * spawner that owns this child's stdin can use the pipe, and it must write the payload as the very
 * first line — the read below happens before the MCP transport touches stdin, and byte-by-byte so
 * a batched read cannot swallow the first JSON-RPC frame.
 */
function rawBootstrapFromChannel() {
  if (bootstrapChannelRead) return bootstrapChannelCache;
  bootstrapChannelRead = true;
  bootstrapChannelCache = null;
  const fromEnv = process.env.ANTIFAN_MCP_BOOTSTRAP;
  if (fromEnv) {
    try {
      bootstrapChannelCache = JSON.parse(fromEnv);
    } catch {
      bootstrapChannelCache = null;
    }
    return bootstrapChannelCache;
  }
  if (require.main !== module && process.env.ANTIFAN_MCP_FORCE_STDIN_BOOTSTRAP !== '1') {
    return null;
  }
  if (process.stdin.isTTY) return null;
  const bytes = [];
  const one = Buffer.alloc(1);
  try {
    for (let i = 0; i < 65536; i++) {
      const read = fs.readSync(0, one, 0, 1, null);
      if (read <= 0 || one[0] === 10) break;
      bytes.push(one[0]);
    }
  } catch {
    return null;
  }
  if (bytes.length === 0) return null;
  // A pipe can carry two kinds of first line: the launcher's bootstrap payload, or the first
  // JSON-RPC frame of a client that knows nothing about any bootstrap. Only a payload that
  // actually names a bridge endpoint is claimed here; anything else — including a perfectly
  // valid `initialize` — goes back on stdin so the MCP transport reads it. Consuming that frame
  // left the server mute for every stock MCP client: the handshake arrived, was parsed as a
  // bootstrap, and never reached the protocol layer.
  let parsed = null;
  try {
    parsed = JSON.parse(Buffer.from(bytes).toString('utf8'));
  } catch {
    parsed = null;
  }
  const isBootstrapPayload =
    parsed !== null &&
    typeof parsed === 'object' &&
    !Array.isArray(parsed) &&
    !('jsonrpc' in parsed) &&
    !('method' in parsed) &&
    (typeof parsed.port === 'number' || typeof parsed.token === 'string' || typeof parsed.secret === 'string');
  if (!isBootstrapPayload) {
    // Replay the exact bytes, newline included: the transport has not read stdin yet, so the
    // unshift lands before its first read and the frame arrives intact.
    process.stdin.unshift(Buffer.concat([Buffer.from(bytes), Buffer.from([10])]));
    return null;
  }
  bootstrapChannelCache = parsed;
  return bootstrapChannelCache;
}

function resolveBridgeCandidates() {
  // Fail-closed, bootstrap-only authority: the OMP proxy connects exclusively to
  // the explicit bridge endpoint supplied via environment. It MUST NOT discover
  // bridge credentials from disk — ambient endpoint discovery is the fail-open
  // vector dual-plane eliminates.
  const parsedBootstrap = (() => {
    const fromChannel = rawBootstrapFromChannel();
    if (fromChannel && typeof fromChannel.port === 'number' && fromChannel.port > 0) return fromChannel;
    if (process.env.ANTIFAN_ATTACHMENT_SECRET) {
      const port = parseInt(process.env.ANTIFAN_MCP_PORT || '20129', 10);
      if (port > 0) {
        return {
          port,
          host: process.env.ANTIFAN_HOST || '127.0.0.1',
          token: process.env.ANTIFAN_ATTACHMENT_SECRET,
          secret: process.env.ANTIFAN_ATTACHMENT_SECRET,
          runId: process.env.ANTIFAN_RUN_ID,
          attemptId: process.env.ANTIFAN_ATTEMPT_ID,
          projectId: process.env.ANTIFAN_PROJECT_ID,
          workspaceId: process.env.ANTIFAN_WORKSPACE_ID,
        };
      }
    }
    return null;
  })();

  if (!parsedBootstrap) return [];

  const host = parsedBootstrap.host || '127.0.0.1';
  const port = parsedBootstrap.port;
  const token = parsedBootstrap.token || parsedBootstrap.secret || '';
  return [
    {
      source: 'env',
      host,
      port,
      token,
      secret: parsedBootstrap.secret || token,
      pid: parsedBootstrap.ownerPid,
      pidAlive: parsedBootstrap.ownerPid ? true : null,
      startedAt: 0,
      isDev: Boolean(parsedBootstrap.isDev),
    },
  ];
}

// Disk discovery is delegated to the launcher's single candidate authority
// (`./antifan-agent.cjs`); the proxy keeps no filesystem or credential-discovery
// logic of its own. Failover discovery runs for EVERY proxy spawn — terminal-
// scoped or hand-invoked from an external shell/IDE — because the bridge still
// authenticates every candidate (challenge/response + bearer) before any
// dispatch; the terminal env only decides affinity, not reachability. A
// candidate whose published pid is provably dead is dropped here so a stale
// record never costs a connect timeout. Which instance is discovered is the
// launcher's rule: a pinned ANTIFAN_DATA_ROOT / ANTIFAN_CONFIG_DIR confines the
// scan to that instance (harnesses and tests pin a tempdir to fail closed).
const getAgentLauncher = lazy(() => require('./antifan-agent.cjs'));
function discoverLocalCandidates() {
  return getAgentLauncher().resolveBridgeCandidates();
}
function compareBridgeCandidates(a, b) {
  return getAgentLauncher().compareCandidates(a, b);
}

function resolveFailoverCandidates() {
  const pinnedCandidates = resolveBridgeCandidates().map((c) => ({ ...c, pinned: true, provenance: 'env' }));
  const seen = new Set(pinnedCandidates.map((c) => `${c.host}:${c.port}`));
  const discovered = discoverLocalCandidates()
    .filter((c) => !seen.has(`${c.host}:${c.port}`))
    // `pidAlive === false` is the launcher's verdict that the publishing process is
    // gone; `null` (unknown pid) stays eligible and is settled by the connect itself.
    .filter((c) => c.pidAlive !== false);
  // Single-instance invariant: the app exits on a second process, so the bridge
  // this session already bootstrapped against is always a legitimate failover
  // candidate — reconnecting to it reuses the existing secret, no disk discovery.
  const boot = getBootstrap();
  if (boot && boot.port && (boot.secret || boot.token)) {
    const key = `127.0.0.1:${boot.port}`;
    if (!seen.has(key)) {
      pinnedCandidates.push({ host: '127.0.0.1', port: boot.port, token: boot.token || boot.secret, pinned: true, provenance: 'bootstrap' });
    }
  }
  return [...pinnedCandidates, ...discovered].sort(compareBridgeCandidates);
}

// The owner the desktop reclaims a dead session through. A renewal that names no pid
// leaves the registry with a binding it can never prove is orphaned (its close gate
// keeps counting the record as live use, so the window can never close). The caller's
// declared pid wins; ANTIFAN_OWNER_PID follows; the final fallback is the agent client
// process that spawned this bridge — never this bridge process itself, whose own death
// would make the binding look owned by a corpse nobody watches.
function resolveOwnerPid(declared) {
  if (declared) return declared;
  const fromEnv = process.env.ANTIFAN_OWNER_PID ? parseInt(process.env.ANTIFAN_OWNER_PID, 10) : undefined;
  if (fromEnv) return fromEnv;
  const ppid = process.ppid;
  return typeof ppid === 'number' && Number.isInteger(ppid) && ppid > 0 ? ppid : undefined;
}

function getBootstrap() {
  if (dynamicBootstrap && dynamicBootstrap.secret) {
    if (currentAuthorityRevision) {
      dynamicBootstrap.authorityRevision = currentAuthorityRevision;
    }
    return { ...dynamicBootstrap, ownerPid: resolveOwnerPid(dynamicBootstrap.ownerPid) };
  }
  const fromChannel = rawBootstrapFromChannel();
  if (fromChannel) {
    const b = fromChannel;
    if (b.authorityRevision && !currentAuthorityRevision) {
      currentAuthorityRevision = b.authorityRevision;
    }
    return {
      ...b,
      tabId: process.env.ANTIFAN_BOUND_TAB_ID || b.tabId || undefined,
      authorityRevision: currentAuthorityRevision || b.authorityRevision,
      ownerPid: resolveOwnerPid(b.ownerPid),
    };
  }
  if (process.env.ANTIFAN_ATTACHMENT_SECRET) {
    if (process.env.ANTIFAN_AUTHORITY_REVISION && !currentAuthorityRevision) {
      currentAuthorityRevision = process.env.ANTIFAN_AUTHORITY_REVISION;
    }
    return {
      port: parseInt(process.env.ANTIFAN_MCP_PORT || '20129', 10),
      secret: process.env.ANTIFAN_ATTACHMENT_SECRET,
      attachmentId: process.env.ANTIFAN_ATTACHMENT_ID,
      tabId: process.env.ANTIFAN_BOUND_TAB_ID || undefined,
      authorityRevision: currentAuthorityRevision || process.env.ANTIFAN_AUTHORITY_REVISION,
      runId: process.env.ANTIFAN_RUN_ID,
      attemptId: process.env.ANTIFAN_ATTEMPT_ID,
      projectId: process.env.ANTIFAN_PROJECT_ID,
      workspaceId: process.env.ANTIFAN_WORKSPACE_ID,
      ownerPid: resolveOwnerPid(undefined),
    };
  }
  return null;
}

function peekBootstrapNonBlocking(env = process.env) {
  const isProcessEnv = env === process.env;
  if (isProcessEnv) {
    const snap = dynamicBootstrap;
    if (snap && snap.secret) {
      return {
        ...snap,
        ...(currentAuthorityRevision ? { authorityRevision: currentAuthorityRevision } : {}),
        ownerPid: resolveOwnerPid(snap.ownerPid),
      };
    }
  }
  let cachedChannel = isProcessEnv && bootstrapChannelRead ? bootstrapChannelCache : null;
  if (!cachedChannel) {
    const rawEnvBootstrap = env?.ANTIFAN_MCP_BOOTSTRAP;
    if (typeof rawEnvBootstrap === 'string' && rawEnvBootstrap.trim()) {
      try {
        cachedChannel = JSON.parse(rawEnvBootstrap);
      } catch {
        cachedChannel = null;
      }
    }
  }
  if (cachedChannel && typeof cachedChannel === 'object' && !Array.isArray(cachedChannel)) {
    return {
      ...cachedChannel,
      tabId: env?.ANTIFAN_BOUND_TAB_ID || cachedChannel.tabId || undefined,
      authorityRevision: (isProcessEnv ? currentAuthorityRevision : undefined) || cachedChannel.authorityRevision,
      ownerPid: resolveOwnerPid(cachedChannel.ownerPid),
    };
  }
  if (env?.ANTIFAN_ATTACHMENT_SECRET) {
    return {
      port: parseInt(env.ANTIFAN_MCP_PORT || '20129', 10),
      secret: env.ANTIFAN_ATTACHMENT_SECRET,
      attachmentId: env.ANTIFAN_ATTACHMENT_ID,
      tabId: env.ANTIFAN_BOUND_TAB_ID || undefined,
      authorityRevision: (isProcessEnv ? currentAuthorityRevision : undefined) || env.ANTIFAN_AUTHORITY_REVISION,
      runId: env.ANTIFAN_RUN_ID,
      attemptId: env.ANTIFAN_ATTEMPT_ID,
      projectId: env.ANTIFAN_PROJECT_ID,
      workspaceId: env.ANTIFAN_WORKSPACE_ID,
      ownerPid: resolveOwnerPid(undefined),
    };
  }
  return null;
}

// A 401 from /api/artifacts/* is an authority problem, never an artifact problem: the attachment
// secret this process holds was revoked because the host rotated its epoch (restart/autoheal) and
// the caller's `bootstrap` snapshot predates that rotation. Other statuses are the artifact's own
// answer and must not trigger a re-handshake.
const ARTIFACT_AUTH_FAILURE = /unauthorized|invalid or expired attachment secret|attachment_secret_required|inactive or expired attachment record/i;

/**
 * Fetch raw binary artifact Buffer over HTTP from BridgeServer using single-header authentication
 * and the shared keep-alive HTTP agent.
 *
 * The authority may rotate mid-call (`ensureDispatchSocket` autoheals and replaces the process
 * bootstrap), which leaves the `bootstrap` passed in here stale. Without recovery the artifact read
 * fails with `Unauthorized: Invalid or expired attachment secret` for every screenshot/inspect
 * payload until the MCP process itself is restarted, even though the dispatch path already healed.
 * So on an auth-class failure, re-handshake once and retry with the authority the bridge hands back.
 */
async function fetchArtifactBuffer(bootstrap, artifactId) {
  function fetchChunk(auth, offset = 0, limit = 1024 * 1024) {
    return new Promise((resolve, reject) => {
      const { http, agent } = getHttpTransport();
      const options = {
        hostname: '127.0.0.1',
        port: auth.port,
        path: `/api/artifacts/${encodeURIComponent(artifactId)}?offset=${offset}&limit=${limit}`,
        method: 'GET',
        agent,
        headers: {
          'x-antifan-attachment-secret': auth.secret,
        },
      };

      const req = http.request(options, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const buffer = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
          if (res.statusCode !== 200) {
            let errMsg = `Artifact download failed with status ${res.statusCode}`;
            try {
              const errObj = JSON.parse(buffer.toString('utf8'));
              if (errObj && errObj.error) errMsg = errObj.error;
            } catch {}
            const err = new Error(JSON.stringify({ code: 'ARTIFACT_READ_ERROR', message: errMsg }));
            err.authFailure = res.statusCode === 401 || ARTIFACT_AUTH_FAILURE.test(errMsg);
            return reject(err);
          }
          const hasMore = res.headers['x-artifact-has-more'] === 'true';
          const totalBytes = parseInt(res.headers['x-artifact-total-bytes'] || '0', 10) || buffer.length;
          const mimeType = res.headers['content-type'] || 'image/png';
          resolve({
            buffer,
            hasMore,
            totalBytes,
            mimeType,
          });
        });
      });
      req.setTimeout(30000, () => {
        req.destroy(new Error('ARTIFACT_STREAM_TIMEOUT'));
      });

      req.on('error', (err) => {
        reject(new Error(JSON.stringify({ code: 'ARTIFACT_FETCH_ERROR', message: `Artifact fetch failed: ${err.message}` })));
      });

      req.end();
    });
  }

  async function downloadAll(auth) {
    const collectedChunks = [];
    let currentOffset = 0;
    let finalMimeType = 'application/octet-stream';
    const CHUNK_SIZE = 1024 * 1024;

    while (true) {
      const chunkRes = await fetchChunk(auth, currentOffset, CHUNK_SIZE);
      collectedChunks.push(chunkRes.buffer);
      finalMimeType = chunkRes.mimeType;
      currentOffset += chunkRes.buffer.length;

      if (!chunkRes.hasMore || chunkRes.buffer.length === 0) {
        break;
      }
    }

    return {
      buffer: collectedChunks.length === 1 ? collectedChunks[0] : Buffer.concat(collectedChunks),
      mimeType: finalMimeType,
    };
  }

  // Read with the authority THIS call dispatched under. Artifacts are run/attempt scoped
  // (the bridge answers ATTACHMENT_MISMATCH otherwise) and every autoheal mints a fresh
  // run/attempt pair, so a heal performed for some OTHER concurrent invocation must not be
  // preferred here: its authority would 403 against an artifact this call's stager wrote,
  // and a 403 is not an auth failure, so the recovery below would never run.
  const initialAuth = (bootstrap && bootstrap.secret) ? bootstrap : getBootstrap();
  if (!initialAuth || !initialAuth.port || !initialAuth.secret) {
    throw new Error(JSON.stringify({
      code: 'ARTIFACT_READ_ERROR',
      message: 'Unauthorized: Missing attachment bootstrap authority for artifact download',
    }));
  }
  try {
    return await downloadAll(initialAuth);
  } catch (err) {
    if (!err || !err.authFailure) throw err;
    process.stderr.write('[AntiFan MCP] Artifact read refused the held attachment secret; forcing session renewal...\n');
    let refreshed = null;
    try {
      refreshed = await autohealSession({ forceRenewal: true });
    } catch (healErr) {
      process.stderr.write(`[AntiFan MCP] Artifact autoheal failed: ${healErr.message}\n`);
    }
    if (refreshed && refreshed.secret) {
      try {
        return await downloadAll(refreshed);
      } catch (retryErr) {
        if (!retryErr || !retryErr.authFailure || refreshed.secret !== initialAuth.secret) {
          throw retryErr;
        }
        process.stderr.write('[AntiFan MCP] Artifact read still returned 401 after same-secret renewal; forcing fresh pairing...\n');
        let rePaired = null;
        try {
          rePaired = await autohealSession({ skipReuse: true });
        } catch (repairErr) {
          process.stderr.write(`[AntiFan MCP] Artifact re-pair failed: ${repairErr.message}\n`);
        }
        if (rePaired && rePaired.secret && rePaired.secret !== initialAuth.secret) {
          return await downloadAll(rePaired);
        }
        throw retryErr;
      }
    }
    const latest = getBootstrap();
    if (!latest || !latest.secret || latest.secret === initialAuth.secret) throw err;
    return await downloadAll(latest);
  }
}

async function fetchArtifactBinary(bootstrap, artifactId) {
  const { buffer, mimeType } = await fetchArtifactBuffer(bootstrap, artifactId);
  return {
    data: buffer.toString('base64'),
    mimeType,
  };
}

// An advertised tool name is authoritative whenever the catalogue registers that
// same name: the capability is reached by dispatching it unchanged (`|| method`
// below). Only a genuine rename belongs here — a row whose target equals its key
// is a no-op that hides which registration actually executes, and a row that
// redirects a name the catalogue already owns silently swaps the server's
// semantics for the target's (anti.browser.tabs.list is window-wide by default;
// browser.list-tabs is session-scoped). `scripts/check-mcp-budget-dominance.mjs`
// fails the compile on a no-op row or on a target the catalogue does not
// register, and REPORTS every row that shadows a registration the catalogue
// already owns: those form the deferred routing sweep, each needing its own
// behaviour-preserving proof, and anti.browser.tabs.list was one instance.
const CAPABILITY_MAP = Object.freeze({
  'anti.browser.tabs.create': 'browser.open-tab',
  'anti.browser.tabs.activate': 'browser.switch-tab',
  'anti.browser.tabs.close': 'browser.close-tab',
  'anti.browser.rebind_target': 'browser.rebind-target',
  'anti.browser.set_automation_target': 'browser.set-automation-target',
  'anti.browser.navigate': 'browser.navigate',
  'anti.browser.reload': 'browser.reload',
  'anti.inspect.dom': 'browser.dom',
  'anti.inspect.console': 'browser.diagnostics',
  'anti.browser.set_viewport': 'browser.set-viewport',
  'anti.browser.get_viewport': 'browser.get-viewport',
  'anti.agent.cursor.click': 'browser.agent-click',
  'anti.agent.cursor.move': 'browser.agent-move',
  'anti.agent.cursor.type': 'browser.agent-type',
  'anti.agent.cursor.scroll': 'browser.agent-scroll',
  'anti.agent.cursor.hover': 'browser.agent-hover',
  'anti.agent.cursor.highlight': 'browser.agent-highlight',
  'anti.agent.cursor.clear': 'browser.agent-clear',
  'anti.inspect.styles': 'browser.inspect_styles',
  'anti.inspect.region': 'browser.inspect_region',
  'anti.trace.interaction': 'browser.trace_interaction',
  'anti.inspect.page_inventory': 'browser.page-inventory',
  'anti.agent.sequence': 'browser.agent-sequence',
  // browser_find / browser_press_key were removed from the catalogue per
  // AGENTS.md §3.1 (namespace isolation): the browser_* snake_case namespace
  // belongs to standalone Playwright MCP. Canonical names are browser.find
  // and browser.keyboard-press.
  'anti.artifact.read': 'artifact.read',
  'artifact_read': 'artifact.read',
  'anti.artifact.stat': 'artifact.stat',
  'artifact_stat': 'artifact.stat',
  'anti.theme.export_clean': 'browser.dump_dom',
  'anti.browser.dump_dom': 'browser.dump_dom',
  'anti.theme.qa_validate': 'theme.qa_validate',
  'anti.theme.debug_bundle': 'theme.debug_bundle',
  'anti.browser.promote_baseline': 'browser.promote-baseline',
});

// ---------------------------------------------------------------------------
// Super Core: local evidence/provenance store (packages/super-core). These
// capabilities are served by this process — they never reach the bridge dispatch
// socket — but the store itself runs in a worker thread. node:sqlite is
// synchronous: opening the file and the first queries over a large store take
// hundreds of ms to seconds, and on this thread that stalled every browser and
// terminal call queued behind a core.* call. The worker keeps this event loop
// free; core calls still run one after another inside it, exactly as before.
// ANTIFAN_CORE_INLINE=1 runs the store on this thread instead (a store double
// installed through require.cache is only visible there).
// Unavailable Core returns {available:false} for advisory calls and refuses
// receipt-required actions.
let coreInstance = null;
function coreDbPath() {
  return process.env.SUPER_CORE_DB
    || require('node:path').join(__dirname, '..', '.super-core', 'core.db');
}
function getCore() {
  if (coreInstance) return coreInstance;
  try {
    const { openCore } = require('../packages/super-core/dist/index.js');
    coreInstance = openCore(coreDbPath());
    return coreInstance;
  } catch (e) {
    return null;
  }
}
// Body of the core worker. It is serialized into the worker, so it may reference
// nothing from this module: everything it needs arrives through workerData.
function coreWorkerBody() {
  const { parentPort, workerData } = require('node:worker_threads');
  let core = null;
  const open = () => {
    if (core) return core;
    try {
      core = require(workerData.distEntry).openCore(workerData.dbPath);
      return core;
    } catch (e) {
      return null;
    }
  };
  if (workerData && workerData.prewarm) {
    setImmediate(() => {
      open();
    });
  }
  parentPort.on('message', (msg) => {
    if (!msg) return;
    if (msg.kind === 'prewarm') {
      open();
      return;
    }
    if (msg.kind === 'close') {
      try { if (core && typeof core.close === 'function') core.close(); } catch {}
      core = null;
      try { parentPort.postMessage({ kind: 'closed' }); } catch {}
      try { parentPort.close(); } catch {}
      return;
    }
    const { id, storeMethod, args } = msg;
    const store = open();
    if (!store) return parentPort.postMessage({ id, status: 'unavailable' });
    if (typeof store[storeMethod] !== 'function') return parentPort.postMessage({ id, status: 'no-method' });
    try {
      return parentPort.postMessage({ id, status: 'ok', value: store[storeMethod](...args) });
    } catch (err) {
      return parentPort.postMessage({
        id,
        status: 'error',
        message: err && err.message !== undefined ? String(err.message) : String(err),
        code: err && err.code,
        name: err && err.name,
      });
    }
  });
}
let coreWorker = null;
let coreWorkerDbPath = null;
let coreWorkerIdleTimer = null;
let coreWorkerClosingPromise = null;
let coreCallSeq = 0;
let corePrewarmScheduled = false;
const corePending = new Map();
function coreDistEntryPath() {
  return require('node:path').join(__dirname, '..', 'packages', 'super-core', 'dist', 'index.js');
}
function isEphemeralMemoryCoreDb(dbPath) {
  if (typeof dbPath !== 'string') return false;
  const trimmed = dbPath.trim().toLowerCase();
  return trimmed === ':memory:' || /(?:^|[?&])mode=memory(?:&|$)/.test(trimmed);
}
function resolveCoreWorkerIdleMs() {
  const raw = process.env.ANTIFAN_CORE_WORKER_IDLE_MS;
  if (typeof raw !== 'string' || !raw.trim()) return 180_000;
  const parsed = Number(raw.trim());
  if (parsed === 0) return 0;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 180_000;
}
function clearCoreWorkerIdleTimer() {
  if (!coreWorkerIdleTimer) return;
  clearTimeout(coreWorkerIdleTimer);
  coreWorkerIdleTimer = null;
}
function armCoreWorkerIdleTimer(targetWorker) {
  clearCoreWorkerIdleTimer();
  const idleMs = resolveCoreWorkerIdleMs();
  if (idleMs <= 0 || corePending.size > 0 || coreWorker !== targetWorker || isEphemeralMemoryCoreDb(coreWorkerDbPath)) {
    return;
  }
  coreWorkerIdleTimer = setTimeout(() => {
    coreWorkerIdleTimer = null;
    if (coreWorker === targetWorker && corePending.size === 0 && typeof targetWorker.__closeGracefully === 'function') {
      targetWorker.__closeGracefully();
    }
  }, idleMs);
  if (typeof coreWorkerIdleTimer.unref === 'function') coreWorkerIdleTimer.unref();
}
function shouldPrewarmCoreWorker() {
  if (process.env.ANTIFAN_CORE_INLINE === '1') return false;
  const optIn = process.env.ANTIFAN_CORE_PREWARM === '1' || process.env.ANTIFAN_DISABLE_CORE_PREWARM === '0';
  if (!optIn) return false;
  if (!fs.existsSync(coreDistEntryPath())) return false;
  const explicitDb = typeof process.env.SUPER_CORE_DB === 'string' && process.env.SUPER_CORE_DB.trim();
  if (explicitDb) return true;
  return fs.existsSync(coreDbPath());
}
function schedulePrewarmCoreWorker() {
  if (corePrewarmScheduled || coreWorker || !shouldPrewarmCoreWorker()) return;
  corePrewarmScheduled = true;
  setImmediate(() => {
    try {
      if (!coreWorker && shouldPrewarmCoreWorker()) {
        ensureCoreWorker({ prewarm: true });
      }
    } catch {}
  });
}
function failCorePending(error) {
  const waiting = [...corePending.values()];
  corePending.clear();
  for (const w of waiting) w.reject(error);
}
function ensureCoreWorker(options = {}) {
  if (coreWorker) return coreWorker;
  const { Worker } = require('node:worker_threads');
  const dbPath = coreDbPath();
  const worker = new Worker(`(${coreWorkerBody.toString()})()`, {
    eval: true,
    workerData: {
      dbPath,
      distEntry: coreDistEntryPath(),
      prewarm: Boolean(options && options.prewarm),
    },
  });
  let intentionalClose = false;
  let forceTerminateTimer = null;
  let settleClosePromise = null;
  worker.__closeGracefully = () => {
    if (intentionalClose) return;
    intentionalClose = true;
    clearCoreWorkerIdleTimer();
    const closing = new Promise((resolve) => {
      settleClosePromise = resolve;
    });
    coreWorkerClosingPromise = closing;
    if (coreWorker === worker) {
      coreWorker = null;
      coreWorkerDbPath = null;
    }
    try {
      worker.postMessage({ kind: 'close' });
    } catch {
      if (settleClosePromise) { settleClosePromise(); settleClosePromise = null; }
      if (coreWorkerClosingPromise === closing) coreWorkerClosingPromise = null;
    }
    forceTerminateTimer = setTimeout(() => {
      try { worker.terminate().catch(() => {}); } catch {}
      if (settleClosePromise) { settleClosePromise(); settleClosePromise = null; }
      if (coreWorkerClosingPromise === closing) coreWorkerClosingPromise = null;
    }, 1500);
    if (typeof forceTerminateTimer.unref === 'function') forceTerminateTimer.unref();
  };
  // Referenced only while a call is in flight, so an idle worker never keeps the process alive.
  worker.unref();
  worker.on('message', (reply) => {
    if (reply && reply.kind === 'closed') return;
    const waiting = corePending.get(reply.id);
    if (!waiting) return;
    corePending.delete(reply.id);
    if (corePending.size === 0) {
      worker.unref();
      armCoreWorkerIdleTimer(worker);
    }
    waiting.resolve(reply);
  });
  const lost = (cause) => {
    if (forceTerminateTimer) {
      clearTimeout(forceTerminateTimer);
      forceTerminateTimer = null;
    }
    if (settleClosePromise) {
      settleClosePromise();
      settleClosePromise = null;
    }
    if (intentionalClose) {
      coreWorkerClosingPromise = null;
      if (coreWorker === worker) {
        coreWorker = null;
        coreWorkerDbPath = null;
      }
      return;
    }
    if (coreWorker === worker) {
      clearCoreWorkerIdleTimer();
      coreWorker = null;
      coreWorkerDbPath = null;
    }
    failCorePending(new Error(JSON.stringify({ code: 'CORE_WORKER_LOST', message: `Super Core worker ended before answering: ${cause}` })));
  };
  worker.on('error', (err) => lost(err && err.message ? err.message : String(err)));
  worker.on('exit', (exitCode) => lost(`exit code ${exitCode}`));
  coreWorker = worker;
  coreWorkerDbPath = dbPath;
  if (options && options.prewarm) {
    armCoreWorkerIdleTimer(worker);
  }
  return worker;
}
// One store call, answered as {status: 'unavailable' | 'no-method' | 'ok' | 'error', ...}.
async function callCoreStore(storeMethod, args) {
  if (process.env.ANTIFAN_CORE_INLINE === '1') {
    const core = getCore();
    if (!core) return { status: 'unavailable' };
    if (typeof core[storeMethod] !== 'function') return { status: 'no-method' };
    return { status: 'ok', value: core[storeMethod](...args) };
  }
  clearCoreWorkerIdleTimer();
  if (!coreWorker && coreWorkerClosingPromise) {
    try { await coreWorkerClosingPromise; } catch {}
  }
  const worker = ensureCoreWorker();
  return new Promise((resolve, reject) => {
    const id = ++coreCallSeq;
    corePending.set(id, { resolve, reject });
    worker.ref();
    worker.postMessage({ id, storeMethod, args });
  });
}
// core.* dispatch table: advertised name -> [store method, argument adapter].
// This table is the proxy's half of the single-source contract — the parity
// gate (check-mcp-budget-dominance.mjs) requires every advertised core.* tool
// to appear here, every entry's store method to exist on the real Core class,
// and the catalogue's own binding (core-capabilities.ts) to call the same
// method. A name missing here is unreachable; a method missing on the store
// is a phantom.
const getCoreDispatch = lazy(() => Object.freeze({
  'core.query': ['query', (p) => [p], false],
  'core.context_pack': ['contextPack', (p) => [p], false],
  'core.recommend': ['recommend', (p) => [p], true],
  'core.receipt': ['receipt', (p) => [p], true],
  'core.ingest_outcome': ['ingestOutcome', (p) => [p], true],
  'core.adjudicate': ['adjudicate', (p) => [p], true],
  'core.stats': ['stats', () => [], false],
  'core.health': ['health', (p) => [p], false],
  'core.reuse_metric': ['reuseMetric', (p) => [p], false],
  'core.domain': ['domain', (p) => [p.name], false],
  'core.invalidate': ['invalidate', (p) => [p], true],
  'core.revoke': ['revoke', (p) => [p], true],
  'core.snapshot': ['snapshot', (p) => [p.note], true],
  'core.rollback': ['rollback', (p) => [p.releaseId], true],
  // v4
  'core.record_experience_node': ['recordExperienceNode', (p) => [p], true],
  'core.record_experience_edge': ['recordExperienceEdge', (p) => [p], true],
  'core.experience_chain': ['experienceChain', (p) => [p.fromNodeId, p.depth], false],
  'core.record_anti_pattern': ['recordAntiPattern', (p) => [p], true],
  'core.anti_patterns': ['antiPatterns', (p) => [p], false],
  'core.record_workaround': ['recordWorkaround', (p) => [p], true],
  'core.workarounds': ['workarounds', (p) => [p], false],
  'core.record_fix_pattern': ['recordFixPattern', (p) => [p], true],
  'core.fix_patterns': ['fixPatterns', (p) => [p], false],
  'core.find_similar': ['findSimilar', (p) => [p], false],
  'core.classify_uncertainty': ['classifyUncertainty', (p) => [p], false],
  'core.decay_check': ['decayCheck', (p) => [p], false],
  'core.corpus_audit': ['corpusAudit', () => [], false],
  'core.candidates': ['candidates', (p) => [p], false],
  'core.knowledge_gaps': ['knowledgeGaps', (p) => [p], false],
  'core.check_phase_gate': ['checkPhaseGate', (p) => [p.phase, p.gate], false],
  'core.resolve_conflict': ['resolveConflict', (p) => [p], true],
  'core.record_regression': ['recordRegression', (p) => [p], true],
  'core.replay_regression': ['replayRegression', (p) => [p.regressionId], true],
  'core.record_observation': ['recordObservation', (p) => [p], true],
  'core.record_principle': ['recordPrinciple', (p) => [p], true],
  'core.principles': ['principles', (p) => [p], false],
  'core.record_hidden_requirement': ['recordHiddenRequirement', (p) => [p], true],
  'core.hidden_requirements': ['hiddenRequirements', (p) => [p], false],
  'core.record_commercial': ['recordCommercial', (p) => [p], true],
  'core.commercial_intel': ['commercialIntel', (p) => [p], false],
  'core.record_tool': ['recordTool', (p) => [p], true],
  'core.tool_intel': ['toolIntel', (p) => [p], false],
  'core.record_archetype': ['recordArchetype', (p) => [p], true],
  'core.archetypes': ['archetypes', (p) => [p], false],
  'core.record_platform_semantic': ['recordPlatformSemantic', (p) => [p], true],
  'core.platform_semantics': ['platformSemantics', (p) => [p], false],
  'core.record_practice_parity': ['recordPracticeParity', (p) => [p], true],
  'core.practice_parity': ['practiceParity', (p) => [p], false],
  'core.record_skill_version': ['recordSkillVersion', (p) => [p], true],
  'core.skill_genealogy': ['skillGenealogy', (p) => [p], false],
  'core.context_pack_v2': ['contextPackV2', (p) => [p], false],
  'core.receipt_v2': ['receiptV2', (p) => [p], true],
  'core.mark_injected': ['markInjected', (p) => [p], true],
  'core.reinforce': ['reinforce', (p) => [p], true],
  'core.search_index': ['searchIndex', (p) => [p], false],
  'core.timeline': ['timeline', (p) => [p], false],
  'core.get_many': ['getMany', (p) => [p], false],
  'core.record_unknown': ['recordUnknown', (p) => [p], true],
  'core.update_unknown': ['updateUnknown', (p) => [p], true],
  'core.unknowns': ['unknowns', (p) => [p], false],
  'core.adjudicate_batch': ['adjudicateBatch', (p) => [p], true],
  'core.upsert_session_summary': ['upsertSessionSummary', (p) => [p], true],
  'core.last_summary': ['lastSummary', (p) => [p], false],
}));
async function invokeCore(method, params) {
  // Mutability is declared in CORE_DISPATCH, next to each store binding, so a new
  // dispatch entry cannot silently miss a hand-maintained side list — which is how
  // replay_regression and record_observation ended up returning a soft
  // `{available:false}` for a write the caller believed had landed.
  const entry = getCoreDispatch()[method];
  if (!entry) throw new Error(`unknown core capability: ${method}`);
  const [storeMethod, adapt] = entry;
  const reply = await callCoreStore(storeMethod, adapt(params || {}));
  if (reply.status === 'unavailable') {
    if (entry[2]) {
      throw new Error(JSON.stringify({ code: 'CORE_UNAVAILABLE', message: `Super Core store unavailable; mutating action ${method} refused` }));
    }
    return { available: false, reason: 'super-core package not built or db unreachable', method };
  }
  if (reply.status === 'no-method') {
    throw new Error(JSON.stringify({ code: 'CAPABILITY_NOT_FOUND', message: `Super Core store has no method ${storeMethod} for ${method}` }));
  }
  if (reply.status === 'error') {
    const err = new Error(reply.message);
    if (reply.name) err.name = reply.name;
    if (reply.code !== undefined) err.code = reply.code;
    throw err;
  }
  return reply.value;
}

// ─── Phase 5: core.* proxy attempt store — emitter ──────────────────────────
// The control-plane invocation ledger has ZERO core.* frames: a local core.*
// call returns in-process at the wrap point inside invoke() below, BEFORE
// invocation identity is minted, so no ledger frame is ever written for it.
// This section is that missing population's own store — provenance 'omp-proxy',
// unit 'proxy-attempt' — and it stays separate on purpose: nothing may sum it
// into ledger rates, or mix it into a success-rate percentage.
//
// Two properties this section must never lose:
//   1. The outcome is observed from the SETTLED promise. invokeCore is async, so
//      a `finally` around the un-awaited call fires at promise-return time and
//      would record every failure as 'ok'; a bare `.catch` on the un-awaited
//      promise is dead code. The wrap below uses .then(onOk, onErr).
//   2. The target directory comes ONLY from ANTIFAN_PROXY_TELEMETRY_DIR, which
//      the app injects when it spawns scripts/antifan-agent.cjs. Absent ⇒ write
//      nothing and say so once. There is no default and no plausible-path
//      fallback; the anti-pattern this refuses to copy is SUPER_CORE_DB above,
//      which defaults to a repo-relative location.
//
// Module scope stays free of I/O: the compile-time budget gate
// scripts/check-mcp-budget-dominance.mjs require()s this module before it does
// anything else, so an import-time probe or write would put a store on the
// build path. The directory is re-read per emit; nothing is probed at import.
const coreAttemptPath = require('node:path');
const CORE_ATTEMPT_DIR_ENV = 'ANTIFAN_PROXY_TELEMETRY_DIR';
const CORE_ATTEMPT_PROVENANCE = 'omp-proxy';
const CORE_ATTEMPT_UNIT = 'proxy-attempt';
const CORE_ATTEMPT_SCHEMA = 1;
const CORE_ATTEMPT_FILE_PREFIX = 'core-attempts-';
// One data file per pid, so two proxies can never interleave partial lines in
// one file: active is `core-attempts-<pid>.jsonl`, a rotated one carries a
// timestamp before the extension.
const CORE_ATTEMPT_ACTIVE_FILE = /^core-attempts-\d+\.jsonl$/;
const CORE_ATTEMPT_ROTATED_FILE = /^core-attempts-\d+\..+\.jsonl$/;
// method / requestedAs are caller-derived. They are admitted only in tool-name
// form (at most 128 chars); a value that does not fit is REFUSED and counted in
// the store, never truncated-and-written. That refusal is the deliberate
// contrast with the house pattern (fallback-recorder bounds every string,
// invocation-ledger rejects an oversized frame): a truncated tool name would
// silently attribute an attempt to a capability that does not exist.
const CORE_ATTEMPT_TOOL_NAME = /^[A-Za-z0-9._:-]{1,128}$/;
const CORE_ATTEMPT_MAX_ERROR_CODE = 64;
const CORE_ATTEMPT_MAX_RECORD_BYTES = 4096;
const CORE_ATTEMPT_MAX_QUEUE = 256;
// Launch paths that can and cannot carry ANTIFAN_PROXY_TELEMETRY_DIR, verified
// by reading the tree (declarations, not bare line numbers, because this plan's
// edits shift them):
//   CAN    — scripts/antifan-agent.cjs: the bridge mints the directory in its
//            `antifan.cli.startSession` response (src/main/bridge/
//            bridge-server.ts, the `respond(true, {...})` payload), and the
//            launcher forwards it in `childEnv` → `spawnAgentChild`. childEnv
//            spreads the sanitized parent environment and this key is NOT
//            scrubbed like the bridge token, so a caller that pre-sets it sends
//            the value into the agent's whole subtree — documented as a
//            limitation of this phase, not relied on as a guarantee.
//   CANNOT — package.json bin "antifan-mcp" (`./scripts/antifan-omp-mcp.cjs`):
//            no injector at this entry point. It inherits a value only when its
//            own parent process tree was launched by scripts/antifan-agent.cjs
//            (that is the subtree limitation above, not an injection here).
//   CANNOT — package.json script "mcp" (`node scripts/antifan-omp-mcp.cjs`):
//            same, no injector at this entry point.
//   CANNOT — Codex: ~/.codex/config.toml registers no AntiFan MCP server, and
//            src/main/agent/codex-execution-backend.ts builds its child env
//            from the Electron main process environment, which never holds this
//            key (the app mints it only into the launcher's childEnv).
//   CANNOT — scripts/generate-mcp-capability-map.mjs spawns the proxy directly
//            with `{...process.env}`; no injector at this entry point.
// 0 attempts means "not yet instrumented", never "unused"; and because
// unknown-capability and abandoned calls are attempts too, any rate derived
// from this store is a pessimistic bound.
const CORE_ATTEMPT_LAUNCH_PATHS = Object.freeze([
  Object.freeze({
    path: 'scripts/antifan-agent.cjs',
    canCarry: true,
    evidence: 'startSession response field proxyTelemetryDir -> childEnv -> spawnAgentChild (the only injector; the value then reaches the agent subtree)',
  }),
  Object.freeze({
    path: 'package.json bin "antifan-mcp"',
    canCarry: false,
    evidence: 'no injector at this entry point; inherits a value only from a parent tree launched by scripts/antifan-agent.cjs',
  }),
  Object.freeze({
    path: 'package.json script "mcp"',
    canCarry: false,
    evidence: 'no injector at this entry point; inherits a value only from a parent tree launched by scripts/antifan-agent.cjs',
  }),
  Object.freeze({
    path: 'Codex (~/.codex/config.toml)',
    canCarry: false,
    evidence: 'no AntiFan MCP server registered; the codex child env mirrors the Electron main process env, which never holds this key',
  }),
  Object.freeze({
    path: 'scripts/generate-mcp-capability-map.mjs',
    canCarry: false,
    evidence: 'spawns the proxy with {...process.env}; inherits a value only from an injected parent tree',
  }),
]);

let coreAttemptQueue = [];
let coreAttemptDrainRunning = false;
let coreAttemptDrops = 0;
let coreAttemptUnavailableNotified = false;
let coreAttemptInstrumentedSince = null;
let coreAttemptLimitsCache = null;
let coreAttemptRotationSeq = 0;

// Rotation names carry the pid (two proxies share one directory) plus a
// timestamp and a monotonic per-process sequence, so two rotations in the same
// millisecond cannot rename onto each other and silently drop a file.
function coreAttemptRotationSuffix() {
  coreAttemptRotationSeq += 1;
  return `${new Date().toISOString().replace(/[:.]/g, '-')}-${coreAttemptRotationSeq}`;
}

// Bounds are per process and lazily read: the phase fixes the shape (a byte cap
// per file plus a retained-file ring) but no number, so the numbers are
// declared here and overridable, clamped, by the two env keys. A byte cap alone
// mints files without limit, which is the exact uncapped pattern the ring
// exists to stop.
function coreAttemptLimits() {
  if (coreAttemptLimitsCache) return coreAttemptLimitsCache;
  const bounded = (raw, fallback, min, max) => {
    const parsed = Number.parseInt(String(raw === undefined || raw === null ? '' : raw), 10);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.min(Math.max(parsed, min), max);
  };
  coreAttemptLimitsCache = Object.freeze({
    maxFileBytes: bounded(process.env.ANTIFAN_PROXY_TELEMETRY_MAX_BYTES, 262144, 4096, 67108864),
    retainedFiles: bounded(process.env.ANTIFAN_PROXY_TELEMETRY_RETAINED_FILES, 5, 1, 64),
  });
  return coreAttemptLimitsCache;
}

function coreAttemptResolveDir() {
  const raw = process.env[CORE_ATTEMPT_DIR_ENV];
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed ? trimmed : null;
}

function coreAttemptHeaderLine() {
  return {
    kind: 'header',
    schema: CORE_ATTEMPT_SCHEMA,
    provenance: CORE_ATTEMPT_PROVENANCE,
    unit: CORE_ATTEMPT_UNIT,
    pid: process.pid,
    instrumentedSince: coreAttemptInstrumentedSince || new Date().toISOString(),
  };
}

function coreAttemptBoundToolName(value) {
  const text = typeof value === 'string'
    ? value
    : (value === undefined || value === null ? '' : String(value));
  return CORE_ATTEMPT_TOOL_NAME.test(text) ? text : null;
}

// errorCode is store/Error-derived, not caller-typed, so the phase caps it
// rather than refusing the record for it: the attempt itself stays visible.
function coreAttemptBoundErrorCode(value) {
  if (typeof value !== 'string' || value === '') return null;
  return value.slice(0, CORE_ATTEMPT_MAX_ERROR_CODE);
}

// The code is derived from the settled rejection, defensively, in this order:
//   a. an attached `Error.code` (what the phase's rule assumed, and what a
//      future invokeCore change would provide);
//   b. the code the refuser already put in its JSON message body — invokeCore
//      builds every store refusal as `new Error(JSON.stringify({ code, … }))`
//      (see invokeCore above) and attaches no `.code`, so without this step the
//      histogram collapses CORE_UNAVAILABLE, CAPABILITY_NOT_FOUND and
//      unknown-capability into a single content-free 'ERROR' bucket;
//   c. the literal fallback 'ERROR', meaning "no code derivable" — a weaker
//      claim than "the call failed generically".
// Reading the message is reading data the thrower already serialized; the
// caller's error object is never touched, and a non-JSON or code-less message
// degrades to (c) instead of guessing. The result goes through the same 64-char
// cap as any other error code.
function coreAttemptDeriveErrorCode(err) {
  if (err && typeof err.code === 'string' && err.code) return coreAttemptBoundErrorCode(err.code);
  if (err && typeof err.message === 'string') {
    try {
      const parsed = JSON.parse(err.message);
      if (parsed && typeof parsed.code === 'string' && parsed.code) {
        return coreAttemptBoundErrorCode(parsed.code);
      }
    } catch {
      // Not a JSON message: fall through to the literal fallback.
    }
  }
  return coreAttemptBoundErrorCode('ERROR');
}

function coreAttemptRefusalLine(reason, attempt, bytes) {
  return `${JSON.stringify({
    kind: 'refusal',
    timestamp: new Date().toISOString(),
    reason,
    bytes: Number.isFinite(bytes) ? bytes : null,
    requestedAs: coreAttemptBoundToolName(attempt && attempt.requestedAs),
    provenance: CORE_ATTEMPT_PROVENANCE,
    unit: CORE_ATTEMPT_UNIT,
    pid: process.pid,
  })}\n`;
}

function enqueueCoreAttemptLine(dir, line) {
  if (coreAttemptQueue.length >= CORE_ATTEMPT_MAX_QUEUE) {
    // Bounded queue: drop with a counter instead of growing without limit. The
    // counter is persisted by the writer, so a flood is visible, not silent.
    coreAttemptDrops += 1;
    return;
  }
  coreAttemptQueue.push({ dir, line, bytes: Buffer.byteLength(line, 'utf8'), inFlight: false });
  void drainCoreAttemptQueue();
}

async function coreAttemptPrepareFile(dir, incomingBytes) {
  await fs.promises.mkdir(dir, { recursive: true });
  const file = coreAttemptPath.join(dir, `${CORE_ATTEMPT_FILE_PREFIX}${process.pid}.jsonl`);
  let stats = await fs.promises.stat(file).catch(() => null);
  if (stats && stats.size > 0 && stats.size + incomingBytes > coreAttemptLimits().maxFileBytes) {
    await coreAttemptRotate(dir, file);
    stats = null;
  }
  if (!stats || stats.size === 0) {
    if (!coreAttemptInstrumentedSince) coreAttemptInstrumentedSince = new Date().toISOString();
    await fs.promises.appendFile(file, `${JSON.stringify(coreAttemptHeaderLine())}\n`, 'utf8');
  }
  return file;
}

async function coreAttemptRotate(dir, activeFile) {
  const limits = coreAttemptLimits();
  const rotated = coreAttemptPath.join(dir, `${CORE_ATTEMPT_FILE_PREFIX}${process.pid}.${coreAttemptRotationSuffix()}.jsonl`);
  await fs.promises.rename(activeFile, rotated);
  const entries = await fs.promises.readdir(dir).catch(() => []);
  const rotatedFiles = [];
  for (const name of entries) {
    // Another pid's ACTIVE file is never a rotation candidate: pruning it would
    // delete a live proxy's data file (the per-pid name is what keeps two
    // proxies apart, it is not a rotation slot).
    if (CORE_ATTEMPT_ACTIVE_FILE.test(name) || !CORE_ATTEMPT_ROTATED_FILE.test(name)) continue;
    const full = coreAttemptPath.join(dir, name);
    const stats = await fs.promises.stat(full).catch(() => null);
    if (!stats || !stats.isFile()) continue;
    rotatedFiles.push({ name, full, mtimeMs: Number.isFinite(stats.mtimeMs) ? stats.mtimeMs : 0 });
  }
  rotatedFiles.sort((a, b) => (a.mtimeMs - b.mtimeMs) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  while (rotatedFiles.length > limits.retainedFiles) {
    const oldest = rotatedFiles.shift();
    await fs.promises.unlink(oldest.full).catch(() => {});
  }
}

async function drainCoreAttemptQueue() {
  if (coreAttemptDrainRunning) return;
  coreAttemptDrainRunning = true;
  try {
    while (coreAttemptQueue.length > 0) {
      const item = coreAttemptQueue[0];
      const file = await coreAttemptPrepareFile(item.dir, item.bytes).catch(() => null);
      if (file) {
        // `inFlight` is raised only for the append itself, so the process-end
        // flush below can still write a record whose rotation/prepare step was
        // interrupted without risking a duplicate line.
        item.inFlight = true;
        try {
          await fs.promises.appendFile(file, item.line, 'utf8');
        } catch {
          // A telemetry write that fails is dropped, never rethrown at a caller.
        } finally {
          item.inFlight = false;
        }
      }
      coreAttemptQueue.shift();
    }
    if (coreAttemptDrops > 0) {
      const dropped = coreAttemptDrops;
      coreAttemptDrops = 0;
      const dir = coreAttemptResolveDir();
      if (dir) {
        const line = `${JSON.stringify({
          kind: 'drop',
          timestamp: new Date().toISOString(),
          reason: 'QUEUE_BOUND_EXCEEDED',
          count: dropped,
          provenance: CORE_ATTEMPT_PROVENANCE,
          unit: CORE_ATTEMPT_UNIT,
          pid: process.pid,
        })}\n`;
        const file = await coreAttemptPrepareFile(dir, Buffer.byteLength(line, 'utf8')).catch(() => null);
        if (file) await fs.promises.appendFile(file, line, 'utf8').catch(() => {});
      }
    }
  } finally {
    coreAttemptDrainRunning = false;
  }
}

// Process-end flush. `beforeExit` drains asynchronously (awaiting keeps the loop
// alive until the writes land); `exit` cannot await, so it writes the records
// that were never handed to the async writer synchronously. A record already
// in flight at `exit` is not rewritten: a duplicate line would corrupt counts,
// and the async append is a single syscall issued microseconds earlier.
// The exit path is NOT the dispatch path, so a synchronous call here does not
// violate the no-sync-fs rule; it may push the active file slightly past its
// byte cap, which is bounded by the 4 KiB record budget and the file ring.
function flushCoreAttemptsSync() {
  try {
    const pending = coreAttemptQueue.filter((item) => !item.inFlight);
    if (pending.length > 0) {
      const limits = coreAttemptLimits();
      for (const item of pending) {
        try {
          fs.mkdirSync(item.dir, { recursive: true });
          const file = coreAttemptPath.join(item.dir, `${CORE_ATTEMPT_FILE_PREFIX}${process.pid}.jsonl`);
          let stats = fs.statSync(file, { throwIfNoEntry: false }) || null;
          if (stats && stats.size > 0 && stats.size + item.bytes > limits.maxFileBytes) {
            try {
              fs.renameSync(file, coreAttemptPath.join(item.dir, `${CORE_ATTEMPT_FILE_PREFIX}${process.pid}.${coreAttemptRotationSuffix()}.jsonl`));
              stats = null;
            } catch {}
          }
          if (!stats || stats.size === 0) {
            if (!coreAttemptInstrumentedSince) coreAttemptInstrumentedSince = new Date().toISOString();
            fs.appendFileSync(file, `${JSON.stringify(coreAttemptHeaderLine())}\n`, 'utf8');
          }
          fs.appendFileSync(file, item.line, 'utf8');
        } catch {}
      }
      coreAttemptQueue = coreAttemptQueue.filter((item) => item.inFlight);
    }
    if (coreAttemptDrops > 0) {
      const dropped = coreAttemptDrops;
      coreAttemptDrops = 0;
      const dir = coreAttemptResolveDir();
      if (dir) {
        try {
          fs.mkdirSync(dir, { recursive: true });
          const file = coreAttemptPath.join(dir, `${CORE_ATTEMPT_FILE_PREFIX}${process.pid}.jsonl`);
          fs.appendFileSync(file, `${JSON.stringify({
            kind: 'drop',
            timestamp: new Date().toISOString(),
            reason: 'QUEUE_BOUND_EXCEEDED',
            count: dropped,
            provenance: CORE_ATTEMPT_PROVENANCE,
            unit: CORE_ATTEMPT_UNIT,
            pid: process.pid,
          })}\n`, 'utf8');
        } catch {}
      }
    }
  } catch {
    // Process end must not throw.
  }
}

/**
 * One bounded attempt record per core.* dispatch. Never throws into the
 * dispatch path and never awaits: the record is queued and written by the async
 * writer, so the caller's result and timing are untouched.
 *
 * @param {{ method?: string, requestedAs?: string, attemptKind?: string,
 *           outcome?: string, errorCode?: string, durationMs?: number }} attempt
 */
function emitCoreAttempt(attempt) {
  try {
    const dir = coreAttemptResolveDir();
    if (!dir) {
      if (!coreAttemptUnavailableNotified) {
        coreAttemptUnavailableNotified = true;
        const unavailable = {
          code: 'proxyTelemetryUnavailable',
          message: `${CORE_ATTEMPT_DIR_ENV} is not set for this process, so core.* proxy attempts are not recorded. ` +
            'This proxy was not launched by scripts/antifan-agent.cjs (the bin "antifan-mcp" and "npm run mcp" spawn it directly), ' +
            'and there is no fallback directory by design.',
        };
        process.stderr.write(`${JSON.stringify(unavailable)}\n`);
      }
      return;
    }
    const record = attempt && typeof attempt === 'object' ? attempt : {};
    // instrumentedSince is the moment this process first had somewhere to write,
    // so it precedes every record timestamp in the store rather than the header
    // write that happens a few milliseconds later.
    if (!coreAttemptInstrumentedSince) coreAttemptInstrumentedSince = new Date().toISOString();
    const method = coreAttemptBoundToolName(record.method);
    const requestedAs = coreAttemptBoundToolName(record.requestedAs);
    if (!method || !requestedAs) {
      // Refusals are counted as first-class refusal records in the store, not as
      // a header field: the header is the first line of an append-only file and
      // cannot be rewritten without a compaction this store does not do.
      enqueueCoreAttemptLine(dir, coreAttemptRefusalLine(
        method ? 'REQUESTED_AS_NOT_BOUNDABLE' : 'METHOD_NOT_BOUNDABLE',
        record,
        null,
      ));
      return;
    }
    const line = `${JSON.stringify({
      kind: 'attempt',
      timestamp: new Date().toISOString(),
      method,
      requestedAs,
      attemptKind: record.attemptKind === 'unknown-capability' ? 'unknown-capability' : 'dispatched',
      outcome: record.outcome === 'ok' ? 'ok' : 'error',
      errorCode: coreAttemptBoundErrorCode(record.errorCode) || undefined,
      durationMs: Number.isFinite(record.durationMs) && record.durationMs >= 0 ? Math.round(record.durationMs) : 0,
      provenance: CORE_ATTEMPT_PROVENANCE,
      unit: CORE_ATTEMPT_UNIT,
      pid: process.pid,
    })}\n`;
    const bytes = Buffer.byteLength(line, 'utf8');
    if (bytes > CORE_ATTEMPT_MAX_RECORD_BYTES) {
      enqueueCoreAttemptLine(dir, coreAttemptRefusalLine('RECORD_OVER_BUDGET', record, bytes));
      return;
    }
    enqueueCoreAttemptLine(dir, line);
  } catch {
    // Telemetry never throws into the dispatch path.
  }
}

process.on('beforeExit', () => { void drainCoreAttemptQueue(); });
process.on('exit', () => { flushCoreAttemptsSync(); });

// ─── Phase 5: core.* proxy attempt store — reader (--core-attempts) ─────────
// Read-only, synchronous, CLI-only: this never runs on the dispatch path and
// never writes (it does not create the directory it is asked to read). It is
// the consumer that makes the emitter telemetry rather than a write-only
// artifact; scripts/antifan-mcp-dispatch-account.cjs reaches it with
//   node scripts/antifan-omp-mcp.cjs --core-attempts --json [--dir <store>]
// and the envelope below is the shared contract for that section.
function coreAttemptPercentile(sorted, quantile) {
  if (sorted.length === 0) return null;
  const rank = Math.min(sorted.length - 1, Math.max(0, Math.ceil(quantile * sorted.length) - 1));
  return sorted[rank];
}

function readCoreAttemptStore(dirInput) {
  const asked = typeof dirInput === 'string' && dirInput.trim() ? dirInput.trim() : null;
  const report = {
    unit: CORE_ATTEMPT_UNIT,
    provenance: CORE_ATTEMPT_PROVENANCE,
    status: 'UNMEASURED',
    reasonCode: 'NO_STORE_DIR',
    // Absolute store path: this is a CLI/stdout affordance only. The Hub
    // payload carries a display label, never an absolute path.
    storePath: null,
    files: 0,
    perFile: [],
    attempts: 0,
    ok: 0,
    error: 0,
    dispatched: 0,
    unknownCapability: 0,
    errorCodes: {},
    durationMs: { p50: null, p95: null, samples: 0 },
    refusals: 0,
    drops: 0,
    unparseableLines: 0,
    instrumentedSince: null,
    launchPaths: CORE_ATTEMPT_LAUNCH_PATHS,
    note: '0 attempts means "not yet instrumented", never "unused"; unknown-capability and abandoned calls are attempts too, so any rate derived from this store is a pessimistic bound. In the errorCode histogram, ERROR means "no code derivable from the rejection" (no Error.code and no code in a JSON message), which is a weaker claim than "the call failed generically".',
  };
  if (!asked) return report;
  report.storePath = coreAttemptPath.resolve(asked);
  let entries;
  try {
    entries = fs.readdirSync(asked);
  } catch {
    report.reasonCode = 'STORE_ABSENT';
    return report;
  }
  const durations = [];
  for (const name of entries.slice().sort()) {
    // Active and rotated files are one store: a rotation must not hide history.
    if (!CORE_ATTEMPT_ACTIVE_FILE.test(name) && !CORE_ATTEMPT_ROTATED_FILE.test(name)) continue;
    const full = coreAttemptPath.join(asked, name);
    let text;
    try {
      if (!fs.statSync(full, { throwIfNoEntry: false })?.isFile()) continue;
      text = fs.readFileSync(full, 'utf8');
    } catch {
      report.unparseableLines += 1;
      continue;
    }
    report.files += 1;
    let fileAttempts = 0;
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        report.unparseableLines += 1;
        continue;
      }
      if (!record || typeof record !== 'object') {
        report.unparseableLines += 1;
        continue;
      }
      if (record.kind === 'header') {
        if (typeof record.instrumentedSince === 'string' &&
          (report.instrumentedSince === null || record.instrumentedSince < report.instrumentedSince)) {
          report.instrumentedSince = record.instrumentedSince;
        }
        continue;
      }
      if (record.kind === 'refusal') {
        report.refusals += 1;
        continue;
      }
      if (record.kind === 'drop') {
        report.drops += Number.isFinite(record.count) ? record.count : 1;
        continue;
      }
      if (record.kind !== 'attempt') {
        report.unparseableLines += 1;
        continue;
      }
      report.attempts += 1;
      fileAttempts += 1;
      if (record.attemptKind === 'unknown-capability') report.unknownCapability += 1;
      else report.dispatched += 1;
      if (record.outcome === 'error') {
        report.error += 1;
        const code = typeof record.errorCode === 'string' && record.errorCode ? record.errorCode : '(none)';
        report.errorCodes[code] = (report.errorCodes[code] || 0) + 1;
      } else {
        report.ok += 1;
      }
      if (Number.isFinite(record.durationMs)) durations.push(record.durationMs);
    }
    report.perFile.push({ file: name, attempts: fileAttempts });
  }
  durations.sort((a, b) => a - b);
  report.durationMs = {
    // Nearest-rank on the sorted samples: ceil(q * n) - 1.
    p50: coreAttemptPercentile(durations, 0.5),
    p95: coreAttemptPercentile(durations, 0.95),
    samples: durations.length,
  };
  if (report.attempts > 0) {
    report.status = 'MEASURED';
    report.reasonCode = null;
  } else if (report.files > 0) {
    report.reasonCode = 'NO_ATTEMPTS';
  }
  return report;
}

function formatCoreAttemptReport(report) {
  const lines = [];
  lines.push(`core-attempts: ${report.status}${report.reasonCode ? ` (${report.reasonCode})` : ''}`);
  lines.push(`store: ${report.storePath || '(none provided — pass --dir or set ANTIFAN_PROXY_TELEMETRY_DIR)'}`);
  lines.push(`instrumentedSince: ${report.instrumentedSince || '(none)'}`);
  lines.push(`files: ${report.files}  attempts: ${report.attempts}  ok: ${report.ok}  error: ${report.error}`);
  lines.push(`dispatched: ${report.dispatched}  unknown-capability: ${report.unknownCapability}`);
  lines.push(`durationMs p50: ${report.durationMs.p50 === null ? 'UNMEASURED' : report.durationMs.p50}  p95: ${report.durationMs.p95 === null ? 'UNMEASURED' : report.durationMs.p95}  samples: ${report.durationMs.samples}`);
  const codes = Object.keys(report.errorCodes).sort();
  lines.push(`errorCode histogram: ${codes.length === 0 ? '(none)' : codes.map((code) => `${code}=${report.errorCodes[code]}`).join(' ')}`);
  lines.push(`refusals: ${report.refusals}  drops: ${report.drops}  unparseable lines: ${report.unparseableLines}`);
  for (const entry of report.perFile) lines.push(`  ${entry.file}: ${entry.attempts}`);
  lines.push(`note: ${report.note}`);
  lines.push('launch paths:');
  for (const entry of report.launchPaths) {
    lines.push(`  ${entry.canCarry ? 'CAN   ' : 'CANNOT'} ${entry.path} — ${entry.evidence}`);
  }
  return `${lines.join('\n')}\n`;
}

const isFixerSession = process.env.ANTIFAN_FIXER_SESSION === 'true' ||
  process.env.ANTIFAN_FIXER_SESSION === '1' ||
  process.argv.includes('--fixer');

// The fixer's permitted surface is policy, not a local constant: it lives beside the other B-Lite
// audits so the launcher, the pre-tool hook and the merge gate cannot drift into three lists.
// A module that does not yield the list refuses the fixer session outright — an unstated surface
// would silently widen to whatever the bridge grants, which is the failure this filter exists to stop.
let fixerToolSurface = null;
if (isFixerSession) {
  try {
    fixerToolSurface = createRequire(__filename)('../.canary/tools/fix-loop/audits.mjs').DEFAULT_PERMITTED_TOOLS;
  } catch {}
  if (!Array.isArray(fixerToolSurface) || fixerToolSurface.length === 0) {
    console.error('TOOL_SURFACE_POLICY_UNLOADABLE: .canary/tools/fix-loop/audits.mjs did not yield DEFAULT_PERMITTED_TOOLS; refusing to launch a fixer session whose permitted tool surface is unstated.');
    process.exit(1);
  }
}

const GRANT_RANKS = Object.freeze({ read: 1, write: 2, execute: 3, eval: 4 });

function resolveP0IdentityMode(env = process.env) {
  const raw = typeof env?.ANTIFAN_P0_IDENTITY_MODE === 'string'
    ? env.ANTIFAN_P0_IDENTITY_MODE.trim().toLowerCase()
    : '';
  return raw === 'enforce' ? 'enforce' : 'warn';
}

function resolveSessionGrantInfo(env = process.env, argv = process.argv) {
  const envGrant = nonEmptyString(env?.ANTIFAN_SESSION_GRANT);
  if (envGrant) {
    return { grant: envGrant, explicit: true, source: 'env', defaultImplicitGrantWarn: false };
  }
  const grantArg = Array.isArray(argv)
    ? argv.find((a) => typeof a === 'string' && a.startsWith('--grant='))
    : undefined;
  const argGrant = grantArg ? nonEmptyString(grantArg.slice('--grant='.length)) : undefined;
  if (argGrant) {
    return { grant: argGrant, explicit: true, source: 'argv', defaultImplicitGrantWarn: false };
  }
  if (resolveP0IdentityMode(env) === 'enforce') {
    return { grant: 'read', explicit: false, source: 'default-enforce', defaultImplicitGrantWarn: false };
  }
  return {
    grant: 'eval',
    explicit: false,
    source: 'default-warn',
    defaultImplicitGrantWarn: !hasAntiFanTerminalContext(env),
  };
}

function resolveSessionGrant(env = process.env, argv = process.argv) {
  return resolveSessionGrantInfo(env, argv).grant;
}

// A capability policy that cannot be read must not widen the surface: an unreadable
// JSON allow-list or forbid-list used to fall through to a comma split of the raw
// text, which yields patterns like `["anti.*"` that match nothing, so every tool
// stayed callable. Unreadable lists now resolve to "nothing allowed" / "everything
// forbidden", reported once per variable on stderr.
const reportedUnreadableCapabilityLists = new Set();

function parseCapabilityList(raw, label) {
  const text = raw.trim();
  if (!text.startsWith('[')) return text.split(',').map((s) => s.trim()).filter(Boolean);
  let reason;
  try {
    const parsed = JSON.parse(text);
    // Blank entries match nothing, so `[""]` must count as an empty list, not as a list.
    if (Array.isArray(parsed) && parsed.every((p) => typeof p === 'string')) return parsed.map((s) => s.trim()).filter(Boolean);
    reason = 'expected a JSON array of strings';
  } catch (err) {
    reason = err instanceof Error ? err.message : String(err);
  }
  if (!reportedUnreadableCapabilityLists.has(label)) {
    reportedUnreadableCapabilityLists.add(label);
    console.error(`[antifan-mcp] ${label} is unreadable (${reason}); refusing every capability`);
  }
  return null;
}

// An allow-list that was set but names nothing (`[]`, `[""]`, `,`) allows nothing; an
// empty array would otherwise read as "no allow-list" and permit every tool.
function asAllowList(list) {
  if (list === null) return ['!*'];
  return list.length === 0 ? ['!*'] : list;
}

// Named tool profiles (scripts/mcp-profiles.json): ANTIFAN_TOOL_PROFILE=qa,leader expands to an allow-list so a
// caller pays only for the tools it uses. Opt-in: the default stays the full list. An unknown or unreadable
// profile resolves to "nothing allowed" (fail closed), reported once on stderr, never to "everything".
const reportedBadProfiles = new Set();
let activeToolProfileOverride = undefined;
function loadToolProfiles() {
  try {
    const parsed = JSON.parse(fs.readFileSync(require('node:path').join(__dirname, 'mcp-profiles.json'), 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}
function getActiveToolProfile() {
  if (activeToolProfileOverride !== undefined) {
    return activeToolProfileOverride || 'full';
  }
  const argv = process.argv.find((a) => typeof a === 'string' && a.startsWith('--tool-profile='));
  const raw = String(process.env.ANTIFAN_TOOL_PROFILE || (argv ? argv.slice('--tool-profile='.length) : '')).trim();
  return raw || 'full';
}
function resolveToolProfile() {
  let raw;
  if (activeToolProfileOverride !== undefined) {
    raw = activeToolProfileOverride;
  } else {
    const argv = process.argv.find((a) => typeof a === 'string' && a.startsWith('--tool-profile='));
    raw = String(process.env.ANTIFAN_TOOL_PROFILE || (argv ? argv.slice('--tool-profile='.length) : '')).trim();
  }
  if (!raw || raw === 'full') return undefined;
  const profiles = loadToolProfiles();
  const patterns = [];
  for (const name of raw.split(',').map((s) => s.trim()).filter(Boolean)) {
    if (name === 'full') return undefined;
    const list = profiles && profiles[name];
    if (!Array.isArray(list) || list.length === 0 || !list.every((p) => typeof p === 'string')) {
      if (!reportedBadProfiles.has(name)) {
        reportedBadProfiles.add(name);
        console.error(`[antifan-mcp] tool profile '${name}' is unknown or unreadable; refusing every capability`);
      }
      return ['!*'];
    }
    patterns.push(...list);
  }
  return patterns.length > 0 ? patterns : ['!*'];
}
async function setToolProfile(profile, targetServer = server) {
  const prevNames = (await listTools(undefined, undefined, targetServer)).tools.map((t) => t.name);
  if (profile === undefined || profile === null) {
    activeToolProfileOverride = undefined;
  } else if (typeof profile !== 'string') {
    throw new Error('INVALID_TOOL_PROFILE: profile must be a string, null, or undefined');
  } else {
    const trimmed = profile.trim();
    if (!trimmed || trimmed === 'full') {
      activeToolProfileOverride = '';
    } else {
      const profiles = loadToolProfiles();
      const parts = trimmed.split(',').map((s) => s.trim()).filter(Boolean);
      for (const name of parts) {
        if (name === 'full') continue;
        const list = profiles && profiles[name];
        if (!Array.isArray(list) || list.length === 0 || !list.every((p) => typeof p === 'string')) {
          throw new Error(`INVALID_TOOL_PROFILE: unknown tool profile '${name}'`);
        }
      }
      activeToolProfileOverride = parts.includes('full') ? '' : parts.join(',');
    }
  }
  const nextNames = (await listTools(undefined, undefined, targetServer)).tools.map((t) => t.name);
  const changed = prevNames.length !== nextNames.length || prevNames.some((n, i) => n !== nextNames[i]);
  let notified = false;
  if (changed && targetServer && typeof targetServer.notifyToolsListChanged === 'function') {
    notified = await targetServer.notifyToolsListChanged();
  }
  return { profile: getActiveToolProfile(), changed, notified, toolCount: nextNames.length };
}

function resolveAllowedCapabilities() {
  if (isFixerSession) {
    return [...fixerToolSurface];
  }
  if (process.env.ANTIFAN_ALLOWED_CAPABILITIES || process.env.ANTIFAN_ALLOWED_CAPABILITY_NAMES) {
    const label = process.env.ANTIFAN_ALLOWED_CAPABILITIES ? 'ANTIFAN_ALLOWED_CAPABILITIES' : 'ANTIFAN_ALLOWED_CAPABILITY_NAMES';
    return asAllowList(parseCapabilityList(process.env[label], label));
  }
  const allowArg = process.argv.find((a) => typeof a === 'string' && (a.startsWith('--allowed-capabilities=') || a.startsWith('--allow-capabilities=')));
  if (allowArg) {
    const label = allowArg.slice(0, allowArg.indexOf('='));
    return asAllowList(parseCapabilityList(allowArg.slice(allowArg.indexOf('=') + 1), label));
  }
  const profileList = resolveToolProfile();
  if (profileList) return profileList;
  return undefined;
}

function resolveForbiddenCapabilities() {
  if (process.env.ANTIFAN_FORBIDDEN_CAPABILITIES || process.env.ANTIFAN_FORBIDDEN_CAPABILITY_NAMES) {
    const label = process.env.ANTIFAN_FORBIDDEN_CAPABILITIES ? 'ANTIFAN_FORBIDDEN_CAPABILITIES' : 'ANTIFAN_FORBIDDEN_CAPABILITY_NAMES';
    return parseCapabilityList(process.env[label], label) ?? ['*'];
  }
  const forbidArg = process.argv.find((a) => typeof a === 'string' && a.startsWith('--forbidden-capabilities='));
  if (forbidArg) {
    return parseCapabilityList(forbidArg.slice(forbidArg.indexOf('=') + 1), '--forbidden-capabilities') ?? ['*'];
  }
  return undefined;
}

function matchCapabilityPattern(name, pattern) {
  const trimmed = pattern.trim();
  if (trimmed === '*' || trimmed === name) return true;
  if (!trimmed.includes('*') && !trimmed.includes('?')) return name === trimmed;
  const escaped = trimmed
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`).test(name);
}

function matchesExactPattern(name, pat) {
  return !pat.includes('*') && !pat.includes('?') && name === pat;
}

function isCapabilityPermitted(name, allowedCaps, forbiddenCaps, rawDeprecatedAlias) {
  const mapped = CAPABILITY_MAP[name];
  const deprecatedAliases = DEPRECATED_ALIASES_BY_CANONICAL.get(name) || [];
  if (forbiddenCaps && forbiddenCaps.length > 0) {
    for (const pat of forbiddenCaps) {
      if (matchCapabilityPattern(name, pat)) return false;
      if (mapped && matchCapabilityPattern(mapped, pat)) return false;
      if (rawDeprecatedAlias && matchCapabilityPattern(rawDeprecatedAlias, pat)) return false;
      if (deprecatedAliases.some((alias) => matchesExactPattern(alias, pat))) return false;
    }
  }
  if (allowedCaps && allowedCaps.length > 0) {
    let hasPositive = false;
    let allowedPositive = false;
    for (const rawPat of allowedCaps) {
      const pat = rawPat.trim();
      if (!pat) continue;
      if (pat.startsWith('!')) {
        const negated = pat.slice(1);
        if (matchCapabilityPattern(name, negated)) return false;
        if (mapped && matchCapabilityPattern(mapped, negated)) return false;
        if (rawDeprecatedAlias && matchCapabilityPattern(rawDeprecatedAlias, negated)) return false;
        if (deprecatedAliases.some((alias) => matchesExactPattern(alias, negated))) return false;
      } else {
        hasPositive = true;
        if (matchCapabilityPattern(name, pat)) allowedPositive = true;
        if (mapped && matchCapabilityPattern(mapped, pat)) allowedPositive = true;
        if (rawDeprecatedAlias && matchesExactPattern(rawDeprecatedAlias, pat)) allowedPositive = true;
      }
    }
    if (hasPositive && !allowedPositive) return false;
  }
  return true;
}

function nonEmptyString(value) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function resolveTerminalSessionId(env = process.env) {
  return (
    nonEmptyString(env.ANTIFAN_TERMINAL_AFFINITY_SESSION_ID) ||
    nonEmptyString(env.ANTIFAN_TERMINAL_PARENT_SESSION_ID) ||
    nonEmptyString(env.ANTIFAN_TERMINAL_SESSION_ID)
  );
}

function resolveAttachmentHomeTerminal(record) {
  if (!record || typeof record !== 'object') return undefined;
  return (
    nonEmptyString(record.homeTerminalId) ||
    nonEmptyString(record.originTerminalSessionId) ||
    nonEmptyString(record.terminalSessionId)
  );
}

function hasAntiFanTerminalContext(env = process.env) {
  if (resolveTerminalSessionId(env)) return true;
  if (resolveAttachmentHomeTerminal(dynamicBootstrap)) return true;
  if (bootstrapChannelRead && resolveAttachmentHomeTerminal(bootstrapChannelCache)) return true;
  const rawBootstrap = env.ANTIFAN_MCP_BOOTSTRAP;
  if (typeof rawBootstrap === 'string' && rawBootstrap.trim()) {
    try {
      const parsed = JSON.parse(rawBootstrap);
      if (resolveAttachmentHomeTerminal(parsed)) return true;
    } catch {}
  }
  return false;
}

function isTerminalToolName(name) {
  if (typeof name !== 'string') return false;
  const resolved = CAPABILITY_MAP[name] || name;
  return (
    name.startsWith('terminal.') ||
    name.startsWith('terminal_') ||
    resolved.startsWith('terminal.') ||
    resolved.startsWith('terminal_')
  );
}

function readDeclaredIdentityFromEnv(env = process.env) {
  const declaredProjectId = nonEmptyString(env?.ANTIFAN_PROJECT_ID);
  const declaredWorkspaceId = nonEmptyString(env?.ANTIFAN_WORKSPACE_ID);
  const declaredShopId = nonEmptyString(env?.ANTIFAN_SHOP_ID);
  const declaredEnvironment = nonEmptyString(env?.ANTIFAN_ENVIRONMENT);
  const terminalSessionId = resolveTerminalSessionId(env);
  const actorId = nonEmptyString(env?.ANTIFAN_ACTOR_ID);
  const taskId = nonEmptyString(env?.ANTIFAN_TASK_ID);
  const dispatchId = nonEmptyString(env?.ANTIFAN_DISPATCH_ID);
  const explicitRole = nonEmptyString(env?.ANTIFAN_ACTOR_ROLE);
  const role = explicitRole || (terminalSessionId ? 'antifan-terminal' : 'external-mcp');
  const rawEnvPid = nonEmptyString(env?.ANTIFAN_OWNER_PID);
  const parsedEnvPid = rawEnvPid ? parseInt(rawEnvPid, 10) : undefined;
  const ownerPid = (Number.isInteger(parsedEnvPid) && parsedEnvPid > 0 ? parsedEnvPid : undefined)
    ?? resolveOwnerPid(undefined)
    ?? process.pid;
  const actor = {
    clientClass: 'mcp',
    ...(actorId ? { actorId } : {}),
    ...(taskId ? { taskId } : {}),
    ...(dispatchId ? { dispatchId } : {}),
    ...(role ? { role } : {}),
    ownerPid,
    originTerminalSessionId: terminalSessionId ?? null,
  };
  return {
    declaredProjectId,
    declaredWorkspaceId,
    declaredShopId,
    declaredEnvironment,
    actor,
  };
}

// ─── Client Dispatch Ceiling and Failure Classification (contract §2.6) ─────
// The server owns the per-capability response budget: policy.timeoutMs is one
// total budget, split by capability-transport.ts into an execution deadline plus
// a reserved cancellation-ack grace, and the transport answers
// EXECUTION_TIMEOUT_PENDING_CLEANUP if the handler is still releasing resources
// when the TOTAL budget expires. So the client owns exactly one number — a
// ceiling that must exceed the catalogue's largest policy — which makes every
// capability bounded server-side first and lets the client observe a typed
// terminal (or pending-cleanup) receipt instead of abandoning the invocation and
// replaying unknown work.
//
// A per-tool table used to live here and rotted silently: theme.debug_bundle
// carries a 60 s policy and had no entry, so the 30 s default fired first. The
// dominance of this ceiling over the catalogue is now asserted at compile time
// by scripts/check-mcp-budget-dominance.mjs, which also refuses a re-introduced
// per-tool table that under-cuts it. Never re-add one by hand.
const DEFAULT_CLIENT_TIMEOUT_MS = 240000;

// Operation outcomes, never transport faults: they describe what the capability
// did, so no reconnect, authority autoheal, or replay may follow them.
const OPERATION_TIMEOUT_CODES = new Set(['TIMEOUT', 'EXECUTION_TIMEOUT', 'EXECUTION_TIMEOUT_PENDING_CLEANUP']);

// Only transport/auth faults may retry, and only with the original identity.
const RETRYABLE_TRANSPORT_CODES = new Set([
  'CONNECTION_CLOSED',
  'CONNECTION_ERROR',
  'CONNECTION_FAILED',
  'AUTHENTICATION_DENIED',
  'UNAUTHORIZED',
  'UNAUTHENTICATED',
  'REVISION_STALE',
  'ATTACHMENT_INVALID',
  'BOOTSTRAP_INVALID',
  'PAIRING_CHALLENGE_FAILED',
  'PAIRING_EXCHANGE_FAILED',
]);

function transportError(code, message, details) {
  const err = new Error(typeof message === 'string' && message.length > 0 ? message : code);
  err.code = code;
  if (details !== undefined) err.details = details;
  return err;
}

function isRetryableTransportError(err) {
  const code = err && typeof err.code === 'string' ? err.code : '';
  if (OPERATION_TIMEOUT_CODES.has(code)) return false;
  // Revocation and a suspended connection past grace also report ATTACHMENT_STALE.
  if (code === 'ATTACHMENT_STALE') {
    return err.details?.cause === 'ttl-expired' || /\bAttachment [\w-]+ has expired\b/.test(err.message || '');
  }
  if (RETRYABLE_TRANSPORT_CODES.has(code)) return true;
  const text = String((err && err.message) || err || '');
  if (OPERATION_TIMEOUT_CODES.has(text)) return false;
  return /CONNECTION_CLOSED|CONNECTION_ERROR|CONNECTION_FAILED|Unauthorized|missing or invalid token|AUTHENTICATION_DENIED|WebSocket closed/i.test(text);
}

/**
 * One invocation identity per logical call. `idempotencyKey` is the ledger join
 * key; it is minted once and reused across eligible transport retries so a retry
 * joins the original invocation instead of minting a new one.
 */
function resolveInvocationIdentity(callerRequestId, params) {
  const p = params && typeof params === 'object' ? params : {};
  const explicitKey = typeof p.idempotencyKey === 'string' && p.idempotencyKey.trim() ? p.idempotencyKey.trim() : null;
  const explicitRequest = typeof p.requestId === 'string' && p.requestId.trim() ? p.requestId.trim() : null;
  const caller = callerRequestId !== undefined && callerRequestId !== null && String(callerRequestId).trim()
    ? String(callerRequestId).trim()
    : null;
  return {
    requestId: explicitRequest || (caller ? `req-mcp-${caller}` : `req-${getCrypto().randomUUID()}`),
    idempotencyKey: explicitKey || (caller ? `idem-mcp-${caller}` : `idem-${getCrypto().randomUUID()}`),
  };
}

function persistAuthorityRevision(revision) {
  if (typeof revision === 'string' && revision.startsWith('rev_')) {
    currentAuthorityRevision = revision;
  }
}

/**
 * Nonterminal surface for EXECUTION_TIMEOUT_PENDING_CLEANUP: the invocation owns
 * resources and has no terminal receipt yet. It is joinable only by its own
 * identity (re-issue with the same idempotencyKey).
 */
function buildPendingCleanupResult(payload, entry) {
  const details = payload && typeof payload.details === 'object' && payload.details !== null ? payload.details : {};
  const invocationId = typeof details.invocationId === 'string'
    ? details.invocationId
    : (typeof payload.invocationId === 'string' ? payload.invocationId : null);
  return {
    _type: 'PENDING_CLEANUP',
    code: 'EXECUTION_TIMEOUT_PENDING_CLEANUP',
    message: typeof payload.message === 'string' && payload.message
      ? payload.message
      : 'Capability execution timed out with owned-resource cleanup still pending. No terminal receipt exists yet.',
    invocationId,
    cleanupPending: true,
    terminal: false,
    joinableBy: 'idempotencyKey',
    requestId: entry.requestId,
    idempotencyKey: entry.idempotencyKey,
  };
}

// Catalogue effect parity is enforced by check-mcp-budget-dominance.mjs.
const READ_SAFE_CAPABILITIES = Object.freeze({
  'anti.browser.tabs.list': true,
  'anti.browser.tabs.get': true,
  'anti.project.list': true,
  'connector.list': true,
  'anti.inspect.dom': true,
  'anti.inspect.console': true,
  'anti.screenshot.viewport': true,
  'anti.screenshot.full_page': true,
  'anti.reference.capture': true,
  'anti.browser.get_viewport': true,
  'device.list': true,
  'device.status': true,
  'device.screenshot': true,
  'device.wait': true,
  'theme.qa_validate': true,
  'theme.debug_bundle': true,
  'theme.settings_check': true,
  'theme.assert_cart': true,
  'theme.resolve_product': true,
  'theme.cockpit_list': true,
  'theme.cockpit_findings': true,
  'theme.cockpit_report': true,
  'anti.inspect.snapshot': true,
  'anti.inspect.styles': true,
  'anti.inspect.region': true,
  'anti.visual.compare': true,
  'anti.qa.visual_quality': true,
  'anti.qa.pdp_contract': true,
  'anti.qa.page_structure': true,
  'anti.qa.pick_product': true,
  'anti.perf.lighthouse_result': true,
  'anti.diagnostics.memory': true,
  'anti.automation.list': true,
  'anti.automation.runs': true,
  'theme.package_check': true,
  'anti.inspect.page_inventory': true,
  'anti.inspect.style_diff': true,
  'anti.spec.validate_gate': true,
  'anti.artifact.read': true,
  'anti.artifact.stat': true,
  'browser.wait': true,
  'anti.browser.extract': true,
  'file.read': true,
  'anti.theme.resolve_element': true,
  'anti.inspect.matched_styles': true,
  'anti.inspect.responsive_matrix': true,
  'anti.verification.list': true,
  'core.query': true,
  'core.context_pack': true,
  'core.recommend': true,
  'core.stats': true,
  'core.health': true,
  'core.reuse_metric': true,
  'core.domain': true,
  'core.experience_chain': true,
  'core.anti_patterns': true,
  'core.workarounds': true,
  'core.fix_patterns': true,
  'core.find_similar': true,
  'core.classify_uncertainty': true,
  'core.decay_check': true,
  'core.corpus_audit': true,
  'core.candidates': true,
  'core.search_index': true,
  'core.timeline': true,
  'core.get_many': true,
  'core.unknowns': true,
  'core.last_summary': true,
  'core.knowledge_gaps': true,
  'core.check_phase_gate': true,
  'core.principles': true,
  'core.hidden_requirements': true,
  'core.commercial_intel': true,
  'core.tool_intel': true,
  'core.archetypes': true,
  'core.platform_semantics': true,
  'core.practice_parity': true,
  'core.skill_genealogy': true,
  'core.context_pack_v2': true,
  'terminal.wait': true,
  'terminal.list': true,
  'anti.sheet.extract': true,
  'anti.sheet.find_rows': true,
  'anti.inspect.network': true,
  'anti.inspect.layout': true,
  'anti.inspect.font': true,
  'browser.list-device-presets': true,
});

// Idempotent write capabilities safe to replay if the WebSocket drops and autoheal
// rotates to a new attachmentId. Kept strictly separate from READ_SAFE_CAPABILITIES
// so the 1:1 parity check (READ_SAFE_CAPABILITIES === effect:'read' === readOnlyHint)
// stays invariant.
const IDEMPOTENT_REPLAY_CAPABILITIES = Object.freeze({
  'anti.browser.set_viewport': true,
  'browser.set-viewport': true,
  'anti.browser.dump_dom': true,
  'browser.dump_dom': true,
  'anti.media.freeze': true,
  'browser.media-freeze': true,
});

const READ_SAFE_CANONICAL = new Set(
  Object.keys(READ_SAFE_CAPABILITIES).map((name) => CAPABILITY_MAP[name] || name)
);

function isReplaySafeAcrossAttachment(method, mapped) {
  const normalizedMethod = resolveCanonicalToolName(method);
  const canonical = mapped || CAPABILITY_MAP[normalizedMethod] || normalizedMethod;
  return Boolean(
    READ_SAFE_CAPABILITIES[normalizedMethod] ||
    READ_SAFE_CAPABILITIES[canonical] ||
    READ_SAFE_CANONICAL.has(canonical) ||
    IDEMPOTENT_REPLAY_CAPABILITIES[normalizedMethod] ||
    IDEMPOTENT_REPLAY_CAPABILITIES[canonical]
  );
}

// ─── Multiplexed Persistent Dispatch Socket ──────────────────────────────────
let dispatchWs = null;
let dispatchConnecting = null;
const pendingDispatchCalls = new Map(); // id -> { ws, transmitted, signedAttachmentId, requestId, idempotencyKey, resolve, reject, timer }

function dispatchSocketHasPendingCall(ws) {
  for (const entry of pendingDispatchCalls.values()) {
    if (entry && entry.ws === ws) return true;
  }
  return false;
}

// Half-open only counts while the socket is idle: a main process blocked on heavy work cannot
// answer a ping, yet a request in flight on that socket has its own deadline.
function isDispatchSocketStaleHalfOpen(ws) {
  if (!ws || !ws._pingSentAt) return false;
  const pongTimeoutMs = Math.max(Number(process.env.ANTIFAN_DISPATCH_PONG_TIMEOUT_MS) || 30_000, 100);
  if (Date.now() - ws._pingSentAt <= pongTimeoutMs) return false;
  return !dispatchSocketHasPendingCall(ws);
}

function stopDispatchPing(ws) {
  if (ws && ws._dispatchPingTimer) {
    clearInterval(ws._dispatchPingTimer);
    ws._dispatchPingTimer = null;
  }
}

function wireDispatchSocket(ws) {
  ws._lastActivityAt = Date.now();
  ws._pingSentAt = 0;
  const pingIntervalMs = Math.max(Number(process.env.ANTIFAN_DISPATCH_PING_MS) || 15_000, 250);
  if (typeof ws.ping === 'function') {
    ws.on('pong', () => {
      ws._lastActivityAt = Date.now();
      ws._pingSentAt = 0;
    });
    ws._dispatchPingTimer = setInterval(() => {
      if (ws.readyState !== WS_OPEN) {
        stopDispatchPing(ws);
        return;
      }
      if (isDispatchSocketStaleHalfOpen(ws)) {
        stopDispatchPing(ws);
        try { ws.terminate ? ws.terminate() : ws.close(); } catch {}
        return;
      }
      if (!ws._pingSentAt && Date.now() - ws._lastActivityAt >= pingIntervalMs) {
        ws._pingSentAt = Date.now();
        try { ws.ping(); } catch {}
      }
    }, Math.min(pingIntervalMs, 5_000));
    ws._dispatchPingTimer.unref?.();
  }

  ws.on('message', (raw) => {
    ws._lastActivityAt = Date.now();
    ws._pingSentAt = 0;
    try {
      const response = JSON.parse(raw.toString());
      if (!response || !response.id) {
        return;
      }
      const payload = response.data && typeof response.data === 'object' ? response.data : null;
      if (payload && ws === dispatchWs) {
        const rev = payload.replacementAuthorityRevision || payload.authorityRevision;
        if (rev) {
          persistAuthorityRevision(rev);
        }
      }
      if (!pendingDispatchCalls.has(response.id)) {
        return;
      }
      const entry = pendingDispatchCalls.get(response.id);
      pendingDispatchCalls.delete(response.id);
      clearTimeout(entry.timer);
      if (response.success) {
        if (response.data && typeof response.data === 'object') {
          // A late response riding a superseded socket must not persist the OLD
          // authority's revision into the healed session — only the live
          // dispatch socket's answers may move currentAuthorityRevision.
          if (ws === dispatchWs) {
            persistAuthorityRevision(response.data.authorityRevision || response.data.replacementAuthorityRevision);
          }
          const bindingMeta = ws === dispatchWs ? acceptBindingChanged(response.data.bindingChanged) : undefined;
          if (response.data.data !== undefined) {
            entry.resolve(response.data.data, bindingMeta);
            return;
          }
          entry.resolve(response.data, bindingMeta);
          return;
        }
        entry.resolve(response.data);
      } else {
        const payload = response.data && typeof response.data === 'object' ? response.data : {};
        if (ws === dispatchWs) persistAuthorityRevision(payload.replacementAuthorityRevision || payload.authorityRevision);
        const code = typeof payload.code === 'string' && payload.code
          ? payload.code
          : (typeof response.error === 'string' && response.error.includes(':')
            ? response.error.slice(0, response.error.indexOf(':'))
            : 'CAPABILITY_ERROR');
        if (code === 'EXECUTION_TIMEOUT_PENDING_CLEANUP') {
          // Nonterminal: the invocation still owns resources. Surface the typed
          // pending state; never reject into the retry path.
          process.stderr.write(`[MCP Proxy RPC Pending Cleanup] ${JSON.stringify(response)}\n`);
          entry.resolve(buildPendingCleanupResult(payload, entry));
          return;
        }
        process.stderr.write(`[MCP Proxy RPC Error] ${JSON.stringify(response)}\n`);
        const errorText = typeof response.error === 'string' && response.error
          ? response.error
          : JSON.stringify(payload.code ? payload : { code: 'CAPABILITY_ERROR', message: 'AntiFan RPC failed' });
        const rejection = transportError(code, errorText, { ...payload.details, transmitted: entry.transmitted, signedAttachmentId: entry.signedAttachmentId });
        applyRetryHints(rejection, readRetryHints(payload, payload.details, response));
        entry.reject(rejection);
      }
    } catch {}
  });

  ws.once('error', (err) => {
    stopDispatchPing(ws);
    if (dispatchWs === ws) dispatchWs = null;
    for (const [id, entry] of pendingDispatchCalls) {
      if (entry.ws !== ws) continue;
      clearTimeout(entry.timer);
      pendingDispatchCalls.delete(id);
      entry.reject(transportError('CONNECTION_ERROR', JSON.stringify({ code: 'CONNECTION_ERROR', message: `Dispatch WebSocket error: ${err.message}` }),
        { transmitted: entry.transmitted, signedAttachmentId: entry.signedAttachmentId, socket: ws }));
    }
  });

  ws.once('close', (code, reason) => {
    stopDispatchPing(ws);
    if (dispatchWs === ws) dispatchWs = null;
    const reasonText = reason && reason.length ? reason.toString() : '';
    const detail = `Dispatch WebSocket closed while request in flight (code=${code}${reasonText ? `, reason=${reasonText}` : ''})`;
    for (const [id, entry] of pendingDispatchCalls) {
      if (entry.ws !== ws) continue;
      clearTimeout(entry.timer);
      pendingDispatchCalls.delete(id);
      const diagnostic = { code: 'CONNECTION_CLOSED', message: detail, closeCode: code, closeReason: reasonText || undefined };
      // A bare 4001 reads as a credential fault. When the last recovery recorded why it could not
      // restore authority, that reason travels with the close so the label is never the whole story.
      if (code === 4001 && lastAutohealFailures.length > 0) diagnostic.details = { autohealCause: composeAutohealCause() };
      entry.reject(transportError('CONNECTION_CLOSED', JSON.stringify(diagnostic),
        { transmitted: entry.transmitted, signedAttachmentId: entry.signedAttachmentId, closeCode: code, socket: ws }));
    }
  });
}

// ─── Pairing availability contract ───────────────────────────────────────────
// The bridge mints pairing challenges into a SMALL on-disk queue and only used to refill it when a
// consumer asked, paying a PowerShell DACL cost (~10 s on this host) inside the request. Measured
// live with five concurrent pairs against the running app: 24.4 s / 22.6 s / 4.3 s / 3.8 s / 4.0 s.
// The pairing socket below gives up at 15 s, so those clients abandoned a bridge that was alive and
// a second away from answering — and then reported it as DOWN. Two independent defences live here,
// and they compose:
//   1. every pairing failure is CLASSIFIED, so a policy refusal is never retried while a transient
//      stall always is, and the real reason reaches the caller instead of one fixed string; and
//   2. retries are JITTERED, so N clients that all fail at the same instant do not re-ask in
//      lockstep and rebuild the very burst that caused the failure.
const PAIRING_ATTEMPT_LIMIT = 4;
const PAIRING_ATTEMPT_TIMEOUT_MS = 8000;
const PAIRING_TOTAL_BUDGET_MS = 30000;
const PAIRING_RETRY_BASE_MS = 250;
const PAIRING_RETRY_CAP_MS = 4000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Full jitter: the delay is drawn from [ceiling/2, ceiling]. A fixed exponential schedule would
// merely re-synchronise the herd it exists to break up.
function pairingBackoffMs(attempt) {
  const ceiling = Math.min(PAIRING_RETRY_CAP_MS, PAIRING_RETRY_BASE_MS * Math.pow(2, attempt));
  return Math.round(ceiling / 2 + Math.random() * (ceiling / 2));
}

// Refusals a retry cannot fix, because they describe the REQUEST rather than the moment: the grant
// name is wrong, the client class does not match, the code was revoked. Retrying one of these would
// hammer the bridge, still fail, and hide a real policy error behind a timeout. Everything else — a
// stalled socket, a depleted queue, a 5xx, or a code consumed or expired before we could spend it —
// is a transient availability fact and is retried with a FRESH challenge. A refused connection ends
// THIS pairing exchange; no socket exists to hold while the restarted bridge comes back, so the
// caller proceeds to failover/retry rather than burning four challenges against nothing.
// A retry never re-presents the previous code, so the single-use guarantee is untouched: the bridge
// still refuses the old code with 409, and this process never sends it twice.
const TERMINAL_PAIRING_ERRORS = new Set([
  'PAIRING_GRANT_UNKNOWN',
  'PAIRING_GRANT_CEILING_EXCEEDED',
  'PAIRING_CLIENT_CLASS_MISMATCH',
  'PAIRING_CLIENT_ID_MISMATCH',
  'PAIRING_CODE_REVOKED',
  'INVALID_PAIRING_REQUEST',
  'INVALID_CLIENT_CLASS',
  'LAN_ACCESS_FORBIDDEN',
  'SECRETS_IN_URL_FORBIDDEN',
  'PAYLOAD_TOO_LARGE',
  'TERMINAL_TAB_CLOSED',
  'BRIDGE_UNREACHABLE',
  'TARGET_STALE',
  'TERMINAL_SCOPE_UNRESOLVED',
  'PROJECT_MISMATCH',
  'WORKSPACE_MISMATCH',
  'POLICY_DENIED',
  'PROJECT_IDENTITY_REQUIRED',
  'SHOP_IDENTITY_MISMATCH',
  'ENVIRONMENT_MISMATCH',
]);

function pairingFailureParts(err) {
  return {
    msg: err && err.message ? String(err.message) : String(err || ''),
    status: err && typeof err.status === 'number' ? err.status : null,
    errorCode: err && typeof err.errorCode === 'string' ? err.errorCode : null,
  };
}

function isTerminalPairingFailure(err) {
  const { msg, errorCode } = pairingFailureParts(err);
  if (errorCode && TERMINAL_PAIRING_ERRORS.has(errorCode)) return true;
  for (const code of TERMINAL_PAIRING_ERRORS) {
    if (msg.includes(code)) return true;
  }
  if (/ECONNREFUSED/i.test(msg) || /ECONNREFUSED/i.test(errorCode || '')) return true;
  return false;
}

// 'ECONNREFUSED' means nothing is listening (bridge not running). A timeout or a depleted queue
// means the bridge IS listening and could not serve pairing in time. Those two need opposite
// responses from an operator, so they must not collapse into one string.
function classifyPairingFailure(err) {
  const { msg, status, errorCode } = pairingFailureParts(err);
  if (status === 404 || errorCode === 'CHALLENGE_QUEUE_DEPLETED' || /CHALLENGE_QUEUE_DEPLETED/i.test(msg)) {
    return 'PAIRING_QUEUE_DEPLETED';
  }
  if (/ECONNREFUSED|ECONNRESET|EPIPE|EHOSTUNREACH|ENETUNREACH/i.test(msg)) return 'BRIDGE_UNREACHABLE';
  if (/ECONNREFUSED|ECONNRESET|EPIPE/i.test(errorCode || '')) return 'BRIDGE_UNREACHABLE';
  if (/timeout|ETIMEDOUT/i.test(msg)) return 'PAIRING_TIMEOUT';
  if (status !== null && status >= 500) return 'BRIDGE_ERROR';
  if (errorCode) return errorCode;
  return 'PAIRING_FAILED';
}

function describePairingFailure(err) {
  const { msg, status, errorCode } = pairingFailureParts(err);
  const label = errorCode || (status !== null ? `HTTP ${status}` : classifyPairingFailure(err));
  return `${label}: ${msg}`.trim();
}

function httpJsonPost(host, port, requestPath, payload, timeoutMs = PAIRING_ATTEMPT_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const postData = JSON.stringify(payload || {});
    const { http, agent } = getHttpTransport();
    const req = http.request({
      hostname: host,
      port: port,
      path: requestPath,
      method: 'POST',
      agent,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(postData),
      },
    }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        try {
          const parsed = JSON.parse(data || '{}');
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            resolve(parsed);
          } else {
            const msg = parsed.message || parsed.error || `HTTP ${res.statusCode}`;
            const err = new Error(typeof msg === 'string' ? msg : JSON.stringify(msg));
            // Carry the typed reason, not just the prose: the classifier and the CONNECTION_FAILED
            // cause both key off these, and re-deriving them from a message string is guesswork.
            err.status = typeof res.statusCode === 'number' ? res.statusCode : null;
            err.errorCode = typeof parsed.error === 'string' ? parsed.error : null;
            if (parsed && typeof parsed.details === 'object' && parsed.details !== null) err.details = parsed.details;
            reject(err);
          }
        } catch {
          reject(new Error(`Failed to parse JSON response (${res.statusCode}): ${data}`));
        }
      });
    });
    req.setTimeout(timeoutMs, () => {
      const err = new Error(`Pairing request timeout after ${timeoutMs}ms (${requestPath})`);
      err.errorCode = 'PAIRING_TIMEOUT';
      req.destroy(err);
    });
    req.on('error', (err) => {
      reject(err);
    });
    req.write(postData);
    req.end();
  });
}

// One pairing attempt per iteration, each with its OWN freshly claimed challenge. The retry exists
// because the bridge can legitimately need a moment to refill its small challenge queue while other
// clients pair; it does not relax any check, and it never re-sends a code the bridge already saw.
async function performPairingExchange(host, port, options = {}) {
  const budgetMs = typeof options.budgetMs === 'number' ? options.budgetMs : PAIRING_TOTAL_BUDGET_MS;
  const deadline = Date.now() + budgetMs;
  let lastError = null;

  for (let attempt = 0; attempt < PAIRING_ATTEMPT_LIMIT; attempt++) {
    if (attempt > 0) {
      const waitMs = pairingBackoffMs(attempt - 1);
      process.stderr.write(
        `[AntiFan Pairing] attempt ${attempt + 1}/${PAIRING_ATTEMPT_LIMIT} for ${host}:${port} in ${waitMs}ms after ` +
          `${describePairingFailure(lastError)}\n`
      );
      await sleep(waitMs);
    }

    try {
      const challenge = await httpJsonPost(host, port, '/api/pairing/challenge', {});
      const code = challenge?.code;
      if (!challenge?.success || !code) {
        const err = new Error(`PAIRING_CHALLENGE_FAILED: ${challenge?.message || challenge?.error || 'No challenge code returned'}`);
        err.errorCode = 'PAIRING_CHALLENGE_FAILED';
        throw err;
      }
      const proxyBuild = getProxyBuild();
      const grantInfo = resolveSessionGrantInfo();
      const declared = readDeclaredIdentityFromEnv();
      const boot = peekBootstrapNonBlocking();
      const terminalSessionId = resolveTerminalSessionId();
      const ownerPid = resolveOwnerPid(boot?.ownerPid);
      const hintTabId = !terminalSessionId ? nonEmptyString(options && options.tabId) : undefined;
      const hintProjectId = !terminalSessionId ? nonEmptyString(options && options.projectId) : undefined;
      const effectiveDeclaredProjectId = declared.declaredProjectId || hintProjectId;
      const exchange = await httpJsonPost(host, port, '/api/pairing/exchange', {
        code,
        clientClass: 'mcp',
        // Declare the authority this session needs. Omitting it lets the bridge fall back to a silent
        // 'write' grant (warn) or 'read' grant (enforce), which then refuses eval/write capabilities
        // with a POLICY_DENIED that never mentions the grant.
        requestedGrant: grantInfo.grant,
        grantExplicit: grantInfo.explicit,
        defaultImplicitGrantWarn: grantInfo.defaultImplicitGrantWarn,
        proxyBuild,
        ...(ownerPid !== undefined ? { ownerPid } : {}),
        tabId: nonEmptyString(process.env.ANTIFAN_BOUND_TAB_ID) || hintTabId || undefined,
        terminalSessionId,
        projectId: effectiveDeclaredProjectId || boot?.projectId,
        workspaceId: declared.declaredWorkspaceId || boot?.workspaceId,
        declaredProjectId: effectiveDeclaredProjectId,
        declaredWorkspaceId: declared.declaredWorkspaceId,
        declaredShopId: declared.declaredShopId,
        declaredEnvironment: declared.declaredEnvironment,
        actor: declared.actor,
        cwd: process.cwd(),
        autoProject: !terminalSessionId && !effectiveDeclaredProjectId && !hintTabId && !process.env.ANTIFAN_BOUND_TAB_ID,
      });
      if (exchange?.proxyStale === true) {
        process.stderr.write(
          `[AntiFan Pairing] proxy build mismatch: this process is running an older antifan-omp-mcp.cjs ` +
          `than the bridge ships (proxy ${proxyBuild}, expected ${exchange.proxyBuild}). ` +
          `Relaunch the MCP session to pick up current dispatch behavior.\n`
        );
      }
      if (!exchange?.success || !exchange?.secret) {
        const err = new Error(`PAIRING_EXCHANGE_FAILED: ${exchange?.message || exchange?.error || 'No secret returned'}`);
        err.errorCode = 'PAIRING_EXCHANGE_FAILED';
        throw err;
      }
      assertGrantNotDowngraded(exchange);
      return exchange;
    } catch (err) {
      lastError = err;
      if (isTerminalPairingFailure(err)) throw err;
      if (Date.now() >= deadline) break;
    }
  }

  const fatal = new Error(
    `PAIRING_UNAVAILABLE after ${PAIRING_ATTEMPT_LIMIT} attempts against ${host}:${port}: ${describePairingFailure(lastError)}`
  );
  fatal.errorCode = classifyPairingFailure(lastError);
  fatal.cause = lastError;
  throw fatal;
}

// A silent downgrade is indistinguishable from "the tool is not permitted" once the agent is deep in
// a run, so surface it at pairing time instead.
function assertGrantNotDowngraded(exchange) {
  const requested = resolveSessionGrant();
  const granted = exchange?.grant;
  if (!(requested in GRANT_RANKS) || !(granted in GRANT_RANKS)) return;
  if (GRANT_RANKS[granted] < GRANT_RANKS[requested]) {
    process.stderr.write(
      `ANTIFAN_GRANT_DOWNGRADED: requested grant '${requested}' but the bridge granted '${granted}'; ` +
        'eval-risk capabilities will be refused with POLICY_DENIED.\n'
    );
  }
}

// ─── Autoheal diagnostics and live-authority reuse ───────────────────────────
// Why this exists: `CONNECTION_FAILED: Unable to connect to live AntiFan Desktop bridge after
// autoheal` was thrown no matter WHAT actually went wrong — a refused socket, a pairing queue with
// no code left, an exchange that answered 429. Each per-candidate reason was written to stderr
// (which an MCP stdio host discards) and then dropped, so an operator looking at a bridge that was
// serving other clients read "down". The reasons are now retained and composed into the error the
// caller sees, so the message names the underlying cause instead of hiding it.
let lastAutohealFailure = null;
let lastAutohealFailures = [];

function rememberAutohealFailure(text) {
  lastAutohealFailure = text;
  lastAutohealFailures.push(text);
  if (lastAutohealFailures.length > 8) lastAutohealFailures.shift();
}

// ─── Definitive refusals and diagnostic details ──────────────────────────────
// A pairing refusal that names a policy or scope fact (the terminal's project has no window, the
// target is gone) is not an availability fault: retrying it, or falling back to a held secret, can
// only surface a later, vaguer failure such as a 4001 close. The refusal is therefore remembered,
// stamped with the recovery run that produced it, so the call that triggered that recovery can
// report the real code instead of the transport symptom.
let lastDefinitiveRefusal = null; // { code, message, details, run }
let autohealRun = 0;

const DEFINITIVE_REFUSAL_RECOVERY = Object.freeze({
  TERMINAL_SCOPE_UNRESOLVED: 'Mở lại cửa sổ project của terminal này (Project Picker) hoặc chạy lại từ terminal đã gán project; chi tiết ở runtime/bridge-client-failures.jsonl',
  TARGET_STALE: 'gọi anti.browser.tabs.list rồi anti.browser.rebind_target',
  PROJECT_IDENTITY_REQUIRED: 'Đặt ANTIFAN_PROJECT_ID và ANTIFAN_SHOP_ID, đồng thời khai báo binding bằng lệnh: node scripts/antifan-project-binding.mjs set --project <projectId> --shop <haravan|sapo|shopify|non-shop>:<domain>',
  SHOP_IDENTITY_MISMATCH: 'Kiểm tra ANTIFAN_SHOP_ID khớp với binding đã khai báo bằng lệnh: node scripts/antifan-project-binding.mjs show --project <projectId>',
});

// BRIDGE_UNREACHABLE and ECONNREFUSED are availability facts (nothing is listening), never a verdict.
function definitiveRefusalCode(err) {
  const { msg, errorCode } = pairingFailureParts(err);
  if (errorCode && errorCode !== 'BRIDGE_UNREACHABLE' && TERMINAL_PAIRING_ERRORS.has(errorCode)) return errorCode;
  for (const code of TERMINAL_PAIRING_ERRORS) {
    if (code !== 'BRIDGE_UNREACHABLE' && msg.includes(code)) return code;
  }
  return null;
}

function definitiveRefusalError(prior) {
  const refusal = lastDefinitiveRefusal;
  const recovery = DEFINITIVE_REFUSAL_RECOVERY[refusal.code];
  const cause = composeAutohealCause();
  const details = {
    ...(refusal.details && typeof refusal.details === 'object' ? refusal.details : {}),
    cause,
    autohealCause: cause,
    ...(recovery ? { recovery } : {}),
    ...(prior ? { previousFailure: prior } : {}),
  };
  return transportError(refusal.code, JSON.stringify({ code: refusal.code, message: refusal.message, details }), details);
}

// The socket opened and the bridge then closed it as unauthorized: the shape of a refusal that was
// only discoverable at dispatch time.
function isDefinitiveCloseError(err) {
  if (!err || (err.code !== 'CONNECTION_CLOSED' && err.code !== 'CONNECTION_ERROR')) return false;
  const closeCode = err.details && err.details.closeCode;
  return closeCode === 4001 || closeCode === 4003;
}

// Merge keys into the JSON diagnostic an error carries as its message; a plain-text message is
// wrapped so the keys are never silently dropped.
function attachDiagnosticDetails(err, extra) {
  if (!err || !extra || Object.keys(extra).length === 0) return;
  let diagnostic = null;
  try {
    const parsed = JSON.parse(err.message);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) diagnostic = parsed;
  } catch {}
  if (!diagnostic) {
    diagnostic = { code: typeof err.code === 'string' ? err.code : 'CAPABILITY_ERROR', message: String((err && err.message) || err) };
  }
  diagnostic.details = { ...(diagnostic.details && typeof diagnostic.details === 'object' ? diagnostic.details : {}), ...extra };
  err.message = JSON.stringify(diagnostic);
}

// ─── Typed retry hints ───────────────────────────────────────────────────────
// A caller deciding whether and when to call again must not have to parse prose, so `retryable` and
// `retryAfterMs` travel as fields of the failure itself (the first source that carries a value wins).
function readRetryHints(...sources) {
  const hints = {};
  for (const source of sources) {
    if (!source || typeof source !== 'object') continue;
    if (hints.retryable === undefined && typeof source.retryable === 'boolean') hints.retryable = source.retryable;
    if (hints.retryAfterMs === undefined && typeof source.retryAfterMs === 'number' && Number.isFinite(source.retryAfterMs) && source.retryAfterMs >= 0) {
      hints.retryAfterMs = Math.round(source.retryAfterMs);
    }
  }
  return hints;
}

function applyRetryHints(err, hints) {
  if (!err || typeof err !== 'object') return;
  if (hints.retryable !== undefined) err.retryable = hints.retryable;
  if (hints.retryAfterMs !== undefined) err.retryAfterMs = hints.retryAfterMs;
}

/** Most tabs a refusal's text lists; the host already bounds the list it sends. */
const TAB_GUIDANCE_MAX_TABS = 8;

/**
 * The tab guidance a refusal carries in `details` (who closed the tab, the tabs the session may use,
 * the call to make next), as sentences. An agent reads only the text of a failed call, so guidance
 * left in `details` never reaches it. Empty when the refusal carries none, or when the message
 * already lists the tabs.
 */
function tabGuidanceText(details, message) {
  if (!details || typeof details !== 'object') return '';
  const parts = [];
  if (typeof details.closedBy === 'string' && details.closedBy) {
    const reason = typeof details.closeReason === 'string' && details.closeReason ? `: ${details.closeReason}` : '';
    parts.push(`That tab was closed by ${details.closedBy}${reason}.`);
  }
  const tabs = Array.isArray(details.usableTabs) ? details.usableTabs.filter((tab) => tab && typeof tab.id === 'string' && tab.id) : null;
  if (tabs && !/Tabs this session may use:/.test(String(message))) {
    parts.push(tabs.length > 0
      ? `Tabs this session may use: ${tabs.slice(0, TAB_GUIDANCE_MAX_TABS).map((tab) => (typeof tab.url === 'string' && tab.url ? `${tab.id} (${tab.url})` : tab.id)).join(', ')}.`
      : 'This session has no live tab it may use: open one with anti.browser.tabs.create {url, bind: false}.');
  }
  const next = details.nextCall && typeof details.nextCall === 'object' ? details.nextCall : null;
  if (next && next.args && typeof next.args === 'object') {
    const args = JSON.stringify(next.args);
    if (typeof next.tool === 'string' && next.tool) parts.push(`Next call: ${next.tool} ${args}.`);
    else if (typeof next.note === 'string' && next.note) parts.push(`Next: ${next.note} ${args}.`);
  }
  return parts.join(' ');
}

// The text a failed tool result carries. A failure that gives the caller nothing to act on (no hints,
// or only `retryable:false`) keeps its `CODE: message` text, so callers and hooks can match the
// prefix, followed by the tab guidance of its details when it has any; one that says to retry is
// delivered as a single JSON diagnostic naming the hints.
function failureText(error) {
  const message = error instanceof Error ? error.message : String(error);
  const guidance = message.trimStart().startsWith('{') ? '' : tabGuidanceText(error && error.details, message);
  const base = guidance ? `${message} ${guidance}` : message;
  const hints = readRetryHints(error);
  if (hints.retryable !== true && hints.retryAfterMs === undefined) return base;
  let diagnostic = null;
  try {
    const parsed = JSON.parse(base);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) diagnostic = parsed;
  } catch {}
  if (!diagnostic) {
    const prefix = /^([A-Z][A-Z0-9_]+):/.exec(base);
    const code = error && typeof error.code === 'string' && error.code ? error.code : prefix ? prefix[1] : 'CAPABILITY_ERROR';
    diagnostic = { code, message: base };
  }
  return JSON.stringify({ ...diagnostic, ...hints });
}

// What a recovery that ran its whole restart window without finding a bridge tells the caller.
function restartWindowHints() {
  return lastRestartWait
    ? { retryable: true, retryAfterMs: AUTOHEAL_RETRY_AFTER_MS, waitedMs: lastRestartWait.waitedMs }
    : null;
}

// A socket the bridge closed without a status (1005) before the frame was written is the signature of
// a bridge rebinding its listener. The frame never left, so one immediate retry on the same
// authority is safe and cheaper than a full recovery.
const QUICK_RETRY_DELAY_MS = 150;
function isQuickRetryClose(err) {
  const details = err && err.details;
  return Boolean(details && details.transmitted === false && (details.closeCode === 1005 || details.socketNotOpen === true));
}

function currentBootCandidate() {
  const boot = getBootstrap();
  return { host: (boot && typeof boot.host === 'string' && boot.host) || '127.0.0.1', port: boot ? boot.port : undefined };
}

// The bridge reports a bound-tab move it performed on the caller's behalf. A reply from an older
// bridge simply lacks the field, which leaves the binding as it was.
function acceptBindingChanged(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.newTabId !== 'string' || raw.newTabId.length === 0) return undefined;
  recordBoundTab(raw.newTabId);
  return {
    bindingChanged: {
      ...(typeof raw.oldTabId === 'string' && raw.oldTabId ? { oldTabId: raw.oldTabId } : {}),
      newTabId: raw.newTabId,
      reason: typeof raw.reason === 'string' && raw.reason ? raw.reason : 'unspecified',
    },
  };
}

// ─── Client-failure journal ──────────────────────────────────────────────────
// The launcher's own plane: every autoheal verdict this process reaches is
// appended to <ANTIFAN_DATA_ROOT>/runtime/bridge-client-failures.jsonl so the
// Manager's health surface can name WHICH terminal's agent is failing. The
// write is scoped by instance context: the data root arrives only when the
// app's TerminalManager spawned this session (injected beside
// ANTIFAN_TERMINAL_SESSION_ID/ANTIFAN_BRIDGE_*), so a hand-invoked or foreign
// proxy inherits nothing, writes nothing, and probes no app directories.
// (Candidate discovery itself is NOT env-gated — see resolveFailoverCandidates.)
// The Manager reads the identical path via
// StorageLocations.getRuntimeDir() = <dataRoot>/runtime.
const bridgeJournalPath = require('node:path');
// Inline copy of BRIDGE_CLIENT_FAILURE_JOURNAL_MAX_BYTES in
// src/main/bridge/bridge-health.ts: a .cjs script cannot import the TS module,
// so the same contract the QA-gate hook uses applies — the literal is
// duplicated and test/main/omp-mcp-adapter.test.ts pins it against the export.
const BRIDGE_CLIENT_FAILURE_JOURNAL_MAX_BYTES = 256 * 1024;

function bridgeClientFailuresPath() {
  const dataRoot = process.env.ANTIFAN_DATA_ROOT;
  if (typeof dataRoot !== 'string' || dataRoot.trim() === '') return null;
  return bridgeJournalPath.join(dataRoot, 'runtime', 'bridge-client-failures.jsonl');
}

// One JSON line { at, code, message, terminalSessionId, pid }; the reader in
// bridge-health.ts folds it into the banner. Synchronous and swallowed like
// the main lifecycle journal — a log line must never cost a real reconnect.
// Rotation keeps one generation: a file past the cap is renamed to .1 first.
function recordClientFailure(code, message) {
  try {
    const file = bridgeClientFailuresPath();
    if (!file) return;
    const line = JSON.stringify({
      at: Date.now(),
      code: String(code),
      message: String(message),
      terminalSessionId: process.env.ANTIFAN_TERMINAL_SESSION_ID || null,
      pid: process.pid,
    }) + '\n';
    const dir = bridgeJournalPath.dirname(file);
    try { fs.mkdirSync(dir, { recursive: true }); } catch {}
    try {
      if (fs.existsSync(file) && fs.statSync(file).size > BRIDGE_CLIENT_FAILURE_JOURNAL_MAX_BYTES) {
        const rotated = `${file}.1`;
        try { if (fs.existsSync(rotated)) fs.unlinkSync(rotated); } catch {}
        try { fs.renameSync(file, rotated); } catch {}
      }
    } catch {}
    fs.appendFileSync(file, line, 'utf8');
  } catch {
    // Best-effort telemetry: the caller's error path owns the process.
  }
}

// Availability facts, most specific first, without the duplicate socket errors that a
// pairing-then-held-secret retry produces (both attempts fail with the same message, but only one
// of them explains anything).
const PAIRING_CAUSE_PATTERN = /pairing unavailable|BRIDGE_NOT_RUNNING|CHALLENGE_QUEUE_DEPLETED|PAIRING_(?:QUEUE_DEPLETED|TIMEOUT|UNAVAILABLE|GRANT_|CLIENT_|CODE_)|ECONNREFUSED|ENOTFOUND/i;

function composeAutohealCause() {
  const seen = new Set();
  const unique = [];
  for (const entry of lastAutohealFailures) {
    if (seen.has(entry)) continue;
    seen.add(entry);
    unique.push(entry);
  }
  if (unique.length === 0) return 'no candidate answered';
  const leading = unique.filter((entry) => PAIRING_CAUSE_PATTERN.test(entry));
  const rest = unique.filter((entry) => !PAIRING_CAUSE_PATTERN.test(entry));
  return [...leading, ...rest].join(' | ');
}

// Minimal request/response over an already-open socket: the reuse probe needs exactly one verb and
// must not drag in the dispatch plumbing (pendingDispatchCalls, binding, heartbeats) that would then
// have to be unwound if the probe fails.
function wsRequest(ws, method, params, timeoutMs) {
  return new Promise((resolve, reject) => {
    const id = `probe-${getCrypto().randomUUID()}`;
    let settled = false;
    function cleanup() {
      clearTimeout(timer);
      ws.removeListener('message', onMessage);
      ws.removeListener('close', onClose);
      ws.removeListener('error', onError);
    }
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      const timeoutErr = new Error(`Probe timeout waiting for ${method}`);
      timeoutErr.transientTimeout = true;
      reject(timeoutErr);
    }, timeoutMs);
    function onClose(code, reason) {
      if (settled) return;
      settled = true;
      cleanup();
      const closeErr = new Error(`WebSocket closed (${code}) waiting for ${method}: ${reason || ''}`);
      closeErr.closeCode = code;
      reject(closeErr);
    }
    function onError(err) {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err instanceof Error ? err : new Error(String(err)));
    }
    function onMessage(raw) {
      let resp;
      try { resp = JSON.parse(raw.toString()); } catch { return; }
      if (!resp || resp.id !== id) return;
      if (settled) return;
      settled = true;
      cleanup();
      if (resp.success) resolve(resp.data);
      else reject(new Error(resp.error || `${method} refused`));
    }
    ws.on('message', onMessage);
    ws.once('close', onClose);
    ws.once('error', onError);
    try {
      ws.send(JSON.stringify({ id, method, params }));
    } catch (err) {
      if (!settled) {
        settled = true;
        cleanup();
        reject(err);
      }
    }
  });
}

// Reuse before re-pair. Everything the caller needs is already in hand: the attachment id, its
// secret, its authority revision and its bound tab. Minting a replacement costs a single-use pairing
// code — the scarcest thing in this system during a burst — and grants nothing that was not already
// held, so reuse can never widen authority. Re-pairing is required only when the host really did
// invalidate the attachment, which is what a rebuild does to every connected client at once.
// Liveness is proven twice over: the WebSocket upgrade itself (the bridge closes 4001 for an
// attachment that is not active and unexpired) and a bound `renewSession`, which touches no
// capability and carries the same attachment id and secret.
async function tryReuseLiveAttachment(candidate) {
  const existing = getBootstrap();
  if (!existing || !existing.secret || !existing.attachmentId) return null;
  if (Number(existing.port) !== Number(candidate.port)) return null;
  const connectTimeoutMs = Math.max(Number(process.env.ANTIFAN_REUSE_CONNECT_MS) || 5000, 100);
  const renewTimeoutMs = Math.max(Number(process.env.ANTIFAN_REUSE_RENEW_MS) || 8000, 100);

  for (let attempt = 0; attempt < 2; attempt += 1) {
    let ws = null;
    try {
      ws = new (getWebSocket())(`ws://${candidate.host}:${candidate.port}`, {
        headers: {
          Authorization: `Bearer ${existing.secret}`,
          'x-antifan-attachment-secret': existing.secret,
        },
      });
      await new Promise((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (!settled) {
            settled = true;
            try { ws.close(); } catch {}
            const timeoutErr = new Error('Attachment reuse probe timed out');
            timeoutErr.transientTimeout = true;
            reject(timeoutErr);
          }
        }, connectTimeoutMs);
        ws.once('open', () => { if (!settled) { settled = true; clearTimeout(timer); resolve(); } });
        ws.once('error', (err) => { if (!settled) { settled = true; clearTimeout(timer); reject(err); } });
        ws.once('close', (code, reason) => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            const closeErr = new Error(`Attachment reuse refused (${code}): ${reason || ''}`);
            closeErr.closeCode = code;
            reject(closeErr);
          }
        });
      });

      const renewed = await wsRequest(ws, 'antifan.cli.renewSession', {
        attachmentId: existing.attachmentId,
        secret: existing.secret,
        ownerPid: existing.ownerPid,
        extensionMs: 7_200_000,
      }, renewTimeoutMs);

      dynamicBootstrap = { ...existing, token: existing.token || existing.secret };
      const renewedHomeTerminal = resolveAttachmentHomeTerminal(renewed);
      if (renewedHomeTerminal) dynamicBootstrap.homeTerminalId = renewedHomeTerminal;
      if (existing.authorityRevision) currentAuthorityRevision = existing.authorityRevision;
      persistAuthorityRevision(renewed && renewed.authorityRevision);
      if (currentAuthorityRevision) dynamicBootstrap.authorityRevision = currentAuthorityRevision;
      const previousDispatch = dispatchWs;
      dispatchWs = ws;
      if (previousDispatch && previousDispatch !== ws) { try { previousDispatch.close(); } catch {} }
      wireDispatchSocket(ws);
      startHeartbeat(dynamicBootstrap);
      process.stderr.write(
        `[AntiFan Autoheal] Reused live attachment ${String(existing.attachmentId).slice(0, 24)}... on ` +
          `${candidate.host}:${candidate.port}; no pairing code spent.\n`
      );
      return dynamicBootstrap;
    } catch (reuseErr) {
      if (ws) { try { ws.close(); } catch {} }
      const msg = String((reuseErr && reuseErr.message) || reuseErr);
      const isAuthRefused = reuseErr?.closeCode === 4001 || msg.includes('(4001)') || msg.includes('401');
      const isRetryableTimeout = attempt === 0 && !isAuthRefused && (reuseErr?.transientTimeout || /timed out/i.test(msg));
      if (isRetryableTimeout) {
        continue;
      }
      rememberAutohealFailure(`${candidate.host}:${candidate.port} held authority not reusable (${msg})`);
      process.stderr.write(
        `[AntiFan Autoheal] Held authority not reusable on ${candidate.host}:${candidate.port}: ${msg}\n`
      );
      return null;
    }
  }
  return null;
}

// ─── Restart window ──────────────────────────────────────────────────────────
// A desktop restart takes ~10-20 s (`relaunched ... after Ns`). Every call inside that window used
// to fail at once: no endpoint discovered, or the bridge socket refused, and each pass journalled an
// outage the caller then had to retry by hand. A recovery whose every failure is "nothing is
// listening" now polls discovery until a candidate answers or the window closes. The window sits far
// under both the MCP client timeout (300 s in the harness config) and DEFAULT_CLIENT_TIMEOUT_MS, so
// the call that triggered it still finishes inside its own budget. A refusal the bridge GAVE (policy,
// scope, a pairing queue with no code left) is never waited on: waiting cannot change a verdict.
// Replay safety is untouched: the wait only delays the recovery; whether the frame may be replayed
// afterwards is still decided by `transmitted` and READ_SAFE_CAPABILITIES in invoke().
const AUTOHEAL_RESTART_WAIT_MS = 40_000;
const AUTOHEAL_RESTART_WAIT_MAX_MS = 120_000;
const AUTOHEAL_RESTART_POLL_MIN_MS = 500;
const AUTOHEAL_RESTART_POLL_MAX_MS = 2_000;
// After a window ran out, the next recoveries inside this span make one pass and do not wait again:
// one logical call retries a heal up to three times and must not multiply the window.
const AUTOHEAL_RESTART_COOLDOWN_MS = 10_000;
// What a caller that received the exhaustion error should wait before it calls again.
const AUTOHEAL_RETRY_AFTER_MS = 10_000;

function restartWaitBudgetMs() {
  const raw = process.env.ANTIFAN_AUTOHEAL_RESTART_WAIT_MS;
  if (raw !== undefined && raw !== '') {
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed >= 0) return Math.min(parsed, AUTOHEAL_RESTART_WAIT_MAX_MS);
  }
  return AUTOHEAL_RESTART_WAIT_MS;
}

// True when this error says nothing is listening on the endpoint (refused/reset socket), as opposed
// to a bridge that answered and declined. An HTTP status means something answered.
function isNothingListening(err) {
  if (!err || typeof err !== 'object') return false;
  if (typeof err.status === 'number') return false;
  const text = String(err.message || '');
  return err.code === 'ECONNREFUSED' || err.errorCode === 'BRIDGE_UNREACHABLE' || /ECONNREFUSED/i.test(text);
}

// One recovery's verdict is journalled once, when it is final. Per-pass records are held here so a
// restart that recovers inside the window leaves no outage row for a call that never saw one.
let autohealDeferred = [];
let autohealPassNothingListening = false;
// Set when a window ran out: { waitedMs, exhaustedAt }. Read by invoke() to annotate the error.
let lastRestartWait = null;

function deferAutohealReport(journalCode, text, stderrLine) {
  autohealDeferred.push({ journalCode, text, stderrLine });
}

function flushAutohealReports() {
  const pending = autohealDeferred;
  autohealDeferred = [];
  for (const entry of pending) {
    if (entry.journalCode) recordClientFailure(entry.journalCode, entry.text);
    if (entry.stderrLine) process.stderr.write(entry.stderrLine);
  }
}

// The bridge's frozen instance birth (`startedAt` in its discovery file). A change between two
// pairings means the desktop restarted; the next successful call reports it as `appRestartedAt`.
let knownBridgeStartedAt = 0;
let pendingAppRestartedAt = 0;

function noteBridgeStart(candidate) {
  const startedAt = candidate ? Number(candidate.startedAt) : 0;
  if (!Number.isFinite(startedAt) || startedAt <= 0) return;
  if (knownBridgeStartedAt > 0 && startedAt !== knownBridgeStartedAt) pendingAppRestartedAt = startedAt;
  knownBridgeStartedAt = startedAt;
}

// Remember the birth of the bridge this session is bootstrapped against, before any restart can
// replace its discovery file. Best effort: a missing record only means no restart can be reported.
function captureBridgeStartedAt() {
  if (knownBridgeStartedAt > 0) return;
  try {
    const boot = getBootstrap();
    if (!boot || !boot.port) return;
    const match = discoverLocalCandidates().find((c) => Number(c.port) === Number(boot.port) && Number(c.startedAt) > 0);
    if (match) knownBridgeStartedAt = Number(match.startedAt);
  } catch {}
}

function takeAppRestartedAt() {
  const value = pendingAppRestartedAt;
  pendingAppRestartedAt = 0;
  return value > 0 ? value : undefined;
}

let healInFlight = null;
let tabUpgradeInFlight = null;
async function autohealSession(options = {}) {
  const forceRenewal = Boolean(options && options.forceRenewal);
  const skipReuse = Boolean(options && options.skipReuse);
  const tabId = nonEmptyString(options && options.tabId);
  const projectId = nonEmptyString(options && options.projectId);
  const requireTab = Boolean(options && options.requireTab);
  if (healInFlight) {
    const existing = await healInFlight;
    if (!skipReuse && (!forceRenewal || (existing && existing.secret))) {
      if ((existing && existing.secret) || (!tabId && !projectId)) {
        return existing;
      }
    }
  }
  const run = autohealSessionOnce({ forceRenewal, skipReuse, tabId, projectId, requireTab }).finally(() => {
    if (healInFlight === run) healInFlight = null;
  });
  healInFlight = run;
  return run;
}
// ensureDispatchSocket can invoke this same single flight before invoke's outer
// healedOnce budget sees it. Sustained flapping is therefore bounded, not one
// recovery per dispatch frame; a caller can still hit the three-attempt invoke
// ceiling and a few pairing attempts per recovery.

async function autohealSessionOnce(options = {}) {
  const budgetMs = restartWaitBudgetMs();
  const cooling = lastRestartWait !== null && Date.now() - lastRestartWait.exhaustedAt < AUTOHEAL_RESTART_COOLDOWN_MS;
  // A window that ran out earlier and is no longer cooling must not label this recovery's failure.
  if (!cooling) lastRestartWait = null;
  const startedAt = Date.now();
  let pollMs = AUTOHEAL_RESTART_POLL_MIN_MS;
  captureBridgeStartedAt();
  for (;;) {
    const session = await autohealPass(options);
    if (session) {
      autohealDeferred = [];
      lastRestartWait = null;
      return session;
    }
    const refused = lastDefinitiveRefusal !== null && lastDefinitiveRefusal.run === autohealRun;
    const remainingMs = budgetMs - (Date.now() - startedAt);
    if (cooling || refused || !autohealPassNothingListening || remainingMs <= 0) {
      const waitedMs = Date.now() - startedAt;
      if (!cooling && !refused && autohealPassNothingListening && waitedMs >= budgetMs && budgetMs > 0) {
        lastRestartWait = { waitedMs, exhaustedAt: Date.now() };
      }
      flushAutohealReports();
      return null;
    }
    autohealDeferred = [];
    await sleep(Math.min(pollMs, remainingMs));
    pollMs = Math.min(Math.round(pollMs * 1.5), AUTOHEAL_RESTART_POLL_MAX_MS);
  }
}

function selectAutohealScopedTab(tabResult, boundEnvTabId) {
  if (!Array.isArray(tabResult) || tabResult.length === 0) return undefined;
  const scoped = tabResult.filter(
    (t) => t && typeof t.id === 'string' && t.id.trim().length > 0 && t.affiliated === true
  );
  if (scoped.length === 0) return undefined;
  const picked =
    (boundEnvTabId && scoped.find((t) => t.id === boundEnvTabId)) ||
    scoped.find((t) => t.isPrimaryTab === true) ||
    scoped.find((t) => t.attached === true) ||
    scoped[0];
  return picked && typeof picked.id === 'string' ? picked.id.trim() : undefined;
}

function parseAutohealRebindReceipt(resp, expectedTabId) {
  if (!resp || resp.success !== true || !resp.data || typeof resp.data !== 'object') return null;
  const outer = resp.data;
  if (outer.code) return null;
  const payload = outer.data && typeof outer.data === 'object' ? outer.data : outer;
  if (payload.success === false || payload.ok === false) return null;
  if (payload.success !== true && payload.ok !== true) return null;
  const rawTabId =
    (typeof payload.tabId === 'string' && payload.tabId.trim()) ||
    (typeof payload.target?.tabId === 'string' && payload.target.tabId.trim()) ||
    '';
  if (!rawTabId) return null;
  if (expectedTabId && rawTabId !== expectedTabId) return null;
  const authorityRevision =
    outer.replacementAuthorityRevision ||
    outer.authorityRevision ||
    payload.replacementAuthorityRevision ||
    payload.authorityRevision ||
    null;
  if (!authorityRevision) return null;
  return { tabId: rawTabId, authorityRevision };
}

function parseWsRpcError(method, resp, fallbackCode = 'BRIDGE_RPC_ERROR') {
  const dataObj = resp && resp.data && typeof resp.data === 'object' ? resp.data : null;
  let parsedJsonErr = null;
  if (resp && typeof resp.error === 'string' && resp.error.trim().startsWith('{')) {
    try { parsedJsonErr = JSON.parse(resp.error); } catch {}
  }
  const rawMessage =
    (typeof dataObj?.message === 'string' && dataObj.message) ||
    (typeof parsedJsonErr?.message === 'string' && parsedJsonErr.message) ||
    (typeof resp?.error === 'string' && resp.error) ||
    `${method} failed`;
  const codeMatch = typeof rawMessage === 'string' ? rawMessage.match(/^([A-Z][A-Z0-9_]+):\s*/) : null;
  const code =
    (typeof dataObj?.code === 'string' && dataObj.code) ||
    (typeof parsedJsonErr?.code === 'string' && parsedJsonErr.code) ||
    (codeMatch && codeMatch[1]) ||
    fallbackCode;
  const details = dataObj?.details ?? parsedJsonErr?.details;
  const payload = { code, message: rawMessage, ...(details !== undefined ? { details } : {}) };
  return transportError(code, JSON.stringify(payload), details);
}

function wsRpcRaw(ws, method, params, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    if (!ws || ws.readyState !== WS_OPEN) {
      reject(transportError('CONNECTION_CLOSED', JSON.stringify({
        code: 'CONNECTION_CLOSED',
        message: `WebSocket is not open for ${method}`,
      })));
      return;
    }
    const id = `rpc-${getCrypto().randomUUID()}`;
    let settled = false;
    function cleanup() {
      clearTimeout(timer);
      ws.removeListener('message', onMsg);
      ws.removeListener('close', onClose);
      ws.removeListener('error', onError);
    }
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      const timeoutErr = transportError('CONNECTION_TIMEOUT', JSON.stringify({
        code: 'CONNECTION_TIMEOUT',
        message: `${method} timeout`,
      }));
      timeoutErr.transientTimeout = true;
      reject(timeoutErr);
    }, timeoutMs);
    function onClose(code, reason) {
      if (settled) return;
      settled = true;
      cleanup();
      reject(transportError('CONNECTION_CLOSED', JSON.stringify({
        code: 'CONNECTION_CLOSED',
        message: `WebSocket closed (${code}) waiting for ${method}: ${reason || ''}`,
      }), { closeCode: code }));
    }
    function onError(err) {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err instanceof Error ? err : new Error(String(err)));
    }
    function onMsg(raw) {
      let resp;
      try { resp = JSON.parse(raw.toString()); } catch { return; }
      if (!resp || resp.id !== id) return;
      if (settled) return;
      settled = true;
      cleanup();
      if (resp.success === true) {
        resolve(resp);
      } else {
        reject(parseWsRpcError(method, resp));
      }
    }
    ws.on('message', onMsg);
    ws.once('close', onClose);
    ws.once('error', onError);
    try {
      ws.send(JSON.stringify({ id, method, params }));
    } catch (err) {
      if (!settled) {
        settled = true;
        cleanup();
        reject(err);
      }
    }
  });
}

async function tryRebindScopedTabOnSocket(ws, sessionCtx, boundEnvTabId) {
  if (!ws || ws.readyState !== WS_OPEN || !sessionCtx?.attachmentId || !sessionCtx?.secret) return null;
  try {
    const listResp = await wsRpcRaw(ws, 'antifan.capability.dispatch', {
      name: 'browser.list-tabs',
      attachmentId: sessionCtx.attachmentId,
      attachmentSecret: sessionCtx.secret,
      authorityRevision: sessionCtx.authorityRevision,
      params: {},
    }, 3000);
    const rawList = listResp?.data?.data ?? listResp?.data;
    const tabResult = Array.isArray(rawList) ? rawList : [];
    const candidateTabId = selectAutohealScopedTab(tabResult, boundEnvTabId) || boundEnvTabId;
    if (!candidateTabId) return null;
    const rebindResp = await wsRpcRaw(ws, 'antifan.capability.dispatch', {
      name: 'browser.rebind-target',
      attachmentId: sessionCtx.attachmentId,
      attachmentSecret: sessionCtx.secret,
      authorityRevision: sessionCtx.authorityRevision,
      params: { tabId: candidateTabId },
    }, 3000);
    return parseAutohealRebindReceipt(rebindResp, candidateTabId);
  } catch {
    return null;
  }
}

function isStaleTabStartSessionError(err) {
  const code = nonEmptyString(err && err.code) || nonEmptyString(err && err.data && err.data.code) || '';
  if (code === 'TAB_NOT_FOUND' || code === 'TARGET_STALE') return true;
  const msg = String((err && err.message) || err || '');
  return /\b(?:TAB_NOT_FOUND|TARGET_STALE)\b/.test(msg);
}

async function startSessionWithStaleTabRetry(ws, startParams) {
  try {
    return await wsRpcRaw(ws, 'antifan.cli.startSession', startParams, 5000);
  } catch (err) {
    const rejectedTabId = nonEmptyString(startParams && startParams.tabId);
    if (!rejectedTabId || !isStaleTabStartSessionError(err)) {
      throw err;
    }
    recordBoundTab(undefined);
    process.stderr.write(
      `[AntiFan Autoheal] startSession rejected stale tabId '${rejectedTabId}'; clearing bound tab and retrying without tabId.\n`
    );
    const retryParams = { ...startParams, tabId: undefined };
    return await wsRpcRaw(ws, 'antifan.cli.startSession', retryParams, 5000);
  }
}

function buildStartSessionParams({ pairedExchange, hintTabId, hintProjectId }) {
  const rawTerminalId = resolveTerminalSessionId();
  const rawGeneration = process.env.ANTIFAN_TERMINAL_AFFINITY_GENERATION || process.env.ANTIFAN_TERMINAL_GENERATION;
  const grantInfo = resolveSessionGrantInfo();
  const declared = readDeclaredIdentityFromEnv();
  const allowedCaps = resolveAllowedCapabilities();
  const forbiddenCaps = resolveForbiddenCapabilities();
  const effectiveHintTabId = !rawTerminalId ? nonEmptyString(hintTabId) : undefined;
  const effectiveHintProjectId = !rawTerminalId ? nonEmptyString(hintProjectId) : undefined;
  const startParams = {
    backendId: 'cli',
    grant: grantInfo.grant,
    grantExplicit: grantInfo.explicit,
    defaultImplicitGrantWarn: grantInfo.defaultImplicitGrantWarn,
    cwd: process.cwd(),
    tabId: nonEmptyString(process.env.ANTIFAN_BOUND_TAB_ID) || effectiveHintTabId || undefined,
    attachmentId: pairedExchange?.attachmentId || undefined,
    projectId: declared.declaredProjectId || pairedExchange?.projectId || effectiveHintProjectId || undefined,
    workspaceId: declared.declaredWorkspaceId || pairedExchange?.workspaceId || undefined,
    declaredProjectId: declared.declaredProjectId || effectiveHintProjectId || undefined,
    declaredWorkspaceId: declared.declaredWorkspaceId,
    declaredShopId: declared.declaredShopId || pairedExchange?.shopId || undefined,
    declaredEnvironment: declared.declaredEnvironment,
    actor: declared.actor,
    terminalSessionId: rawTerminalId,
    terminalGeneration: rawGeneration ? String(rawGeneration).trim() : undefined,
  };
  if (allowedCaps && allowedCaps.length > 0) {
    startParams.allowedCapabilityNames = allowedCaps;
  }
  if (forbiddenCaps && forbiddenCaps.length > 0) {
    startParams.forbiddenCapabilityNames = forbiddenCaps;
  }
  return startParams;
}

function applySessionBootstrap(session, candidate, pairedExchange, opts = {}) {
  const hadTerminalContext = hasAntiFanTerminalContext();
  const resolvedTabId = nonEmptyString(session?.tabId);
  const homeTerminalId = resolveAttachmentHomeTerminal(session) || resolveAttachmentHomeTerminal(pairedExchange);
  const ownerPid = resolveOwnerPid(undefined) ?? (typeof session?.ownerPid === 'number' ? session.ownerPid : undefined);
  dynamicBootstrap = {
    port: candidate.port,
    host: candidate.host,
    secret: session.secret,
    attachmentId: session.attachmentId,
    authorityRevision: session.authorityRevision,
    runId: session.runId,
    attemptId: session.attemptId,
    projectId: session.projectId,
    workspaceId: session.workspaceId,
    ...(resolvedTabId ? { tabId: resolvedTabId } : {}),
    token: candidate.token || session.secret,
    sessionStarted: Boolean(opts.sessionStarted),
    tabProvisionDeferred: Boolean(opts.tabProvisionDeferred && !resolvedTabId),
    ...((session.shopId || pairedExchange?.shopId) ? { shopId: session.shopId || pairedExchange?.shopId } : {}),
    ...((session.environment || pairedExchange?.environment) ? { environment: session.environment || pairedExchange?.environment } : {}),
    ...((session.grant || pairedExchange?.grant) ? { grant: session.grant || pairedExchange?.grant } : {}),
    ...(homeTerminalId ? { homeTerminalId } : {}),
    // A pairing-minted session carries no declared owner (startSession answers
    // `runtimePid` — the bridge's own pid, which must never be bound as owner), so
    // resolve here: env declaration first, then the spawning agent client pid.
    // Heartbeats read `bootstrap.ownerPid` verbatim; a missing one persists a
    // binding nothing can reclaim.
    ...(ownerPid !== undefined ? { ownerPid } : {}),
  };
  currentAuthorityRevision = session.authorityRevision;
  if (hadTerminalContext !== hasAntiFanTerminalContext() && server && typeof server.isInitialized === 'function' && server.isInitialized()) {
    void server.notifyToolsListChanged();
  }

  // The healed endpoint may be a different instance than the one this session
  // was pinned to: say so, and rebind to the tab that instance actually gave us
  // (the previously bound tab does not exist there).
  const rawPinnedPid = parseInt(process.env.ANTIFAN_BRIDGE_PID || '', 10);
  const pinnedPid = Number.isInteger(rawPinnedPid) && rawPinnedPid > 0 ? rawPinnedPid : null;
  const answeredPid = typeof session.runtimePid === 'number' && Number.isInteger(session.runtimePid) && session.runtimePid > 0
    ? session.runtimePid
    : null;
  if (pinnedPid !== null && answeredPid !== pinnedPid) {
    process.stderr.write(`[AntiFan Autoheal] FOREIGN_INSTANCE_ATTACH: pinned pid ${pinnedPid} did not answer; attached to ${candidate.host}:${candidate.port} (pid ${answeredPid === null ? 'unknown' : answeredPid})\n`);
  }
  // Through the owner, not the env alone: `resolveBoundTabId` reads the
  // observed override first, so writing only the env would leave an override
  // recorded by an earlier switch/rebind/open naming a tab on the instance we
  // just failed over from, and every omitted-tabId call would ride it.
  // For tabless pairing sessions we must NOT call recordBoundTab(undefined), because
  // that deletes a caller-supplied ANTIFAN_BOUND_TAB_ID; only clear stale overrides.
  if (resolvedTabId) {
    recordBoundTab(resolvedTabId);
  } else if (!nonEmptyString(process.env.ANTIFAN_BOUND_TAB_ID)) {
    boundTabOverride = null;
  }
  return dynamicBootstrap;
}

async function provisionTabOnLiveSocket(ws, currentBoot, options = {}) {
  const hintTabId = nonEmptyString(options && options.hintTabId);
  const hintProjectId = nonEmptyString(options && options.hintProjectId);
  const boundEnvTabId = nonEmptyString(process.env.ANTIFAN_BOUND_TAB_ID) || (!resolveTerminalSessionId() ? hintTabId : undefined);
  const receipt = await tryRebindScopedTabOnSocket(ws, currentBoot, boundEnvTabId);
  if (receipt) {
    const nextBoot = {
      ...currentBoot,
      authorityRevision: receipt.authorityRevision,
      tabId: receipt.tabId,
      tabProvisionDeferred: false,
    };
    dynamicBootstrap = nextBoot;
    currentAuthorityRevision = receipt.authorityRevision;
    persistAuthorityRevision(receipt.authorityRevision);
    recordBoundTab(receipt.tabId);
    return nextBoot;
  }
  const startResp = await startSessionWithStaleTabRetry(
    ws,
    buildStartSessionParams({ pairedExchange: currentBoot, hintTabId, hintProjectId })
  );
  const session = startResp?.data;
  if (!session || !session.attachmentId || !session.secret || !session.authorityRevision || !session.tabId) {
    const missing = [
      !session?.attachmentId && 'attachmentId',
      !session?.secret && 'secret',
      !session?.authorityRevision && 'authorityRevision',
      !session?.tabId && 'tabId',
    ].filter(Boolean).join(', ');
    const err = new Error(`BOOTSTRAP_INVALID: Bridge startSession response missing mandatory fields (${missing})`);
    err.code = 'BOOTSTRAP_INVALID';
    throw err;
  }
  const nextBoot = applySessionBootstrap(
    session,
    { port: currentBoot.port, host: currentBoot.host, token: currentBoot.token || session.secret },
    currentBoot,
    { sessionStarted: true, tabProvisionDeferred: false }
  );
  if (heartbeatTimer === null || nextBoot.attachmentId !== currentBoot.attachmentId || nextBoot.secret !== currentBoot.secret) {
    stopHeartbeat();
    startHeartbeat(nextBoot);
  }
  return nextBoot;
}

async function ensureBoundTabOnLiveSession(currentBoot, hint = {}) {
  if (tabUpgradeInFlight) {
    return tabUpgradeInFlight;
  }
  const run = (async () => {
    const currentResolved = resolveBoundTabId((getBootstrap() || currentBoot)?.tabId);
    if (currentResolved) {
      return getBootstrap() || currentBoot;
    }
    const ws = await ensureDispatchSocket(currentBoot);
    const latestBoot = getBootstrap() || currentBoot;
    if (resolveBoundTabId(latestBoot?.tabId)) {
      return latestBoot;
    }
    return provisionTabOnLiveSocket(ws, latestBoot, {
      hintTabId: hint?.tabId,
      hintProjectId: hint?.projectId,
    });
  })().finally(() => {
    if (tabUpgradeInFlight === run) tabUpgradeInFlight = null;
  });
  tabUpgradeInFlight = run;
  return run;
}

async function autohealPass(options = {}) {
  const skipReuse = Boolean(options && options.skipReuse);
  const hintTabId = nonEmptyString(options && options.tabId);
  const hintProjectId = nonEmptyString(options && options.projectId);
  const requireTab = Boolean(options && options.requireTab);
  const envBoundTabId = nonEmptyString(process.env.ANTIFAN_BOUND_TAB_ID);
  const effectiveHintTabId = !resolveTerminalSessionId() ? hintTabId : undefined;
  const mustProvisionTab = requireTab || Boolean(envBoundTabId) || Boolean(effectiveHintTabId);
  const candidates = resolveFailoverCandidates();
  lastAutohealFailures = [];
  autohealRun += 1;
  lastDefinitiveRefusal = null;
  autohealPassNothingListening = false;
  if (candidates.length === 0) {
    const noCandidateCause = 'BRIDGE_NOT_RUNNING: no live endpoint discovered (no pin or discovery file names a running process)';
    rememberAutohealFailure(noCandidateCause);
    deferAutohealReport('BRIDGE_NOT_RUNNING', noCandidateCause, 'MCP_BRIDGE_OFFLINE: AntiFan Desktop Bridge is not running (no candidates discovered).\n');
    autohealPassNothingListening = true;
    return null;
  }
  let failedCandidates = 0;
  let refusedCandidates = 0;
  for (const candidate of candidates) {
    let ws = null;
    try {
      // Reuse first: a client that already holds live authority never needs a pairing code, so a
      // restart only costs a re-pair for the clients whose attachment was actually invalidated.
      const reused = skipReuse ? null : await tryReuseLiveAttachment(candidate);
      if (reused) {
        noteBridgeStart(candidate);
        if (mustProvisionTab && reused.tabProvisionDeferred === true && !resolveBoundTabId(reused.tabId) && dispatchWs && dispatchWs.readyState === WS_OPEN) {
          return await provisionTabOnLiveSocket(dispatchWs, reused, { hintTabId, hintProjectId });
        }
        return reused;
      }

      let authSecret = candidate.token || '';
      let pairedExchange = null;
      try {
        pairedExchange = await performPairingExchange(candidate.host, candidate.port, { tabId: hintTabId, projectId: hintProjectId });
        authSecret = pairedExchange.secret;
        if (pairedExchange && pairedExchange.recoveredStaleAnchor === true) {
          recordBoundTab(undefined);
        }
      } catch (pairErr) {
        // Keep the reason in BOTH branches. Falling through to a held secret is still worth ONE
        // attempt (the bridge may accept it), but the pairing failure is what actually explains the
        // outage, and the socket error that follows it would otherwise be the only thing recorded —
        // which is how "all pairing codes were consumed or the queue was too slow" degraded into a
        // bare "Unexpected server response" that names nothing.
        const pairingCause = `${candidate.host}:${candidate.port} pairing unavailable (${describePairingFailure(pairErr)})`;
        rememberAutohealFailure(pairingCause);
        const refusalCode = definitiveRefusalCode(pairErr);
        if (refusalCode) {
          lastDefinitiveRefusal = {
            code: refusalCode,
            message: pairingFailureParts(pairErr).msg,
            details: (pairErr && (pairErr.details ?? pairErr.data)) || undefined,
            run: autohealRun,
          };
        }
        if (!authSecret) throw pairErr;
        process.stderr.write(
          `[AntiFan Autoheal] Pairing refused on ${candidate.host}:${candidate.port} ` +
            `(${describePairingFailure(pairErr)}); retrying once with the held secret.\n`
        );
      }

      const wsUrl = `ws://${candidate.host}:${candidate.port}`;
      const headers = {};
      if (pairedExchange && pairedExchange.secret) {
        headers['x-antifan-attachment-secret'] = pairedExchange.secret;
        headers['Authorization'] = `Bearer ${pairedExchange.secret}`;
      } else if (authSecret) {
        headers['Authorization'] = `Bearer ${authSecret}`;
        headers['x-antifan-attachment-secret'] = authSecret;
      }
      ws = new (getWebSocket())(wsUrl, { headers });

      await new Promise((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (!settled) {
            settled = true;
            try { ws.close(); } catch {}
            reject(new Error('Autoheal WebSocket timeout'));
          }
        }, 15000);

        ws.once('open', () => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve();
          }
        });
        ws.once('error', (err) => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(err);
          }
        });
        ws.once('close', (code, reason) => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(new Error(`Autoheal WebSocket closed early (${code}): ${reason || ''}`));
          }
        });
      });

      const needsTabForPairing = mustProvisionTab || Boolean(pairedExchange?.recoveredStaleAnchor);
      let session = null;
      let sessionStarted = false;
      if (pairedExchange && pairedExchange.secret && pairedExchange.attachmentId && !pairedExchange.recoveredStaleAnchor) {
        const pairedHomeTerminalId = resolveAttachmentHomeTerminal(pairedExchange);
        const buildPairingSession = (resolvedTabId, authorityRevision) => ({
          attachmentId: pairedExchange.attachmentId,
          secret: pairedExchange.secret,
          authorityRevision: authorityRevision ?? pairedExchange.authorityRevision,
          ...(resolvedTabId ? { tabId: resolvedTabId } : {}),
          runId: pairedExchange.runId,
          attemptId: pairedExchange.attemptId,
          projectId: pairedExchange.projectId,
          workspaceId: pairedExchange.workspaceId,
          ...(pairedExchange.shopId ? { shopId: pairedExchange.shopId } : {}),
          ...(pairedExchange.environment ? { environment: pairedExchange.environment } : {}),
          ...(pairedExchange.grant ? { grant: pairedExchange.grant } : {}),
          ...(pairedHomeTerminalId ? { homeTerminalId: pairedHomeTerminalId } : {}),
        });
        if (!needsTabForPairing) {
          session = buildPairingSession(undefined, pairedExchange.authorityRevision);
        } else {
          const boundEnvTabId = envBoundTabId || effectiveHintTabId;
          const receipt = await tryRebindScopedTabOnSocket(ws, pairedExchange, boundEnvTabId);
          if (receipt) {
            pairedExchange.authorityRevision = receipt.authorityRevision;
            session = buildPairingSession(receipt.tabId, receipt.authorityRevision);
          }
        }
        // Only fall through to startSession when a tab is genuinely needed and no affiliated
        // tab resolved, or when recovery needs a fresh tab after a bridge restart.
      }
      if (!session) {
        const startResp = await startSessionWithStaleTabRetry(
          ws,
          buildStartSessionParams({
            pairedExchange,
            hintTabId: pairedExchange && pairedExchange.recoveredStaleAnchor ? undefined : hintTabId,
            hintProjectId,
          })
        );
        session = startResp?.data;
        sessionStarted = true;
      }
      const tabRequiredNow = needsTabForPairing || sessionStarted;
      if (!session || !session.attachmentId || !session.secret || !session.authorityRevision || (tabRequiredNow && !session.tabId)) {
        const missing = [
          !session?.attachmentId && 'attachmentId',
          !session?.secret && 'secret',
          !session?.authorityRevision && 'authorityRevision',
          tabRequiredNow && !session?.tabId && 'tabId',
        ].filter(Boolean).join(', ');
        const err = new Error(`BOOTSTRAP_INVALID: Bridge startSession response missing mandatory fields (${missing})`);
        err.code = 'BOOTSTRAP_INVALID';
        throw err;
      }

      applySessionBootstrap(session, candidate, pairedExchange, {
        sessionStarted,
        tabProvisionDeferred: !needsTabForPairing && !sessionStarted && !nonEmptyString(session?.tabId),
      });

      // Wire the dispatch socket before the heartbeat so no recovery path can
      // observe an unbound dispatcher while the binding is being rebound.
      const previousDispatch = dispatchWs;
      dispatchWs = ws;
      if (previousDispatch && previousDispatch !== ws) { try { previousDispatch.close(); } catch {} }
      wireDispatchSocket(ws);
      startHeartbeat(dynamicBootstrap);
      noteBridgeStart(candidate);
      return dynamicBootstrap;
    } catch (err) {
      if (ws && ws !== dispatchWs) {
        try { ws.close(); } catch {}
      }
      failedCandidates += 1;
      if (isNothingListening(err)) refusedCandidates += 1;
      const candidateCause = `${candidate.host}:${candidate.port} connect failed (${err.message})`;
      rememberAutohealFailure(candidateCause);
      deferAutohealReport('CONNECT_FAILED', candidateCause, `[AntiFan Autoheal] Candidate ${candidate.host}:${candidate.port} failed: ${err.message}\n`);
      const refusalCode = definitiveRefusalCode(err);
      if (refusalCode && !lastDefinitiveRefusal) {
        lastDefinitiveRefusal = {
          code: refusalCode,
          message: pairingFailureParts(err).msg,
          details: (err && (err.details ?? err.data)) || undefined,
          run: autohealRun,
        };
      }
      // A definitive refusal is this bridge's verdict about THIS client (scope, project, policy).
      // Trying the next candidate would hand the terminal to another instance's bridge, which is
      // an authority leak, not a recovery; only availability failures fall through.
      if (lastDefinitiveRefusal && lastDefinitiveRefusal.run === autohealRun) break;
    }
  }
  // Every candidate tried and every one refused the connection: nothing is listening yet, the shape
  // of a desktop that is restarting. A single answering bridge that declined is not that shape.
  autohealPassNothingListening = failedCandidates === candidates.length && refusedCandidates === failedCandidates;
  // Pairing reasons name the actual availability fact — no codes left, the queue too slow, the
  // bridge restarting. A socket error that follows one only says the retry with a stale secret also
  // failed, so it must not be allowed to lead the message and bury the cause.
  const cause = composeAutohealCause();
  lastAutohealFailure = cause;
  // The prefix is kept because other tooling greps for it; the sentence after it is now true. A
  // refused connection means nothing is listening; a pairing timeout or a depleted queue means the
  // bridge IS listening and could not grant access in the client's budget. Reporting the second as
  // "failed to connect" is the misleading-availability defect this whole path exists to remove.
  const allRefused = lastAutohealFailures.length > 0
    && lastAutohealFailures.every((f) => /BRIDGE_UNREACHABLE|BRIDGE_NOT_RUNNING|ECONNREFUSED|ECONNRESET|EPIPE|not running|no (live )?endpoint discovered/i.test(f));
  const offlineMessage =
    (allRefused
      ? 'AntiFan Desktop Bridge is not listening'
      : 'AntiFan Desktop Bridge is up but did not grant access (this is NOT a down bridge)') +
    ` — ${cause}`;
  deferAutohealReport('MCP_BRIDGE_OFFLINE', offlineMessage, `MCP_BRIDGE_OFFLINE: ${offlineMessage}\n`);
  return null;
}

async function ensureDispatchSocket(bootstrap, healOptions) {
  if (backgroundFallbackTimer) startBackgroundServices();
  if (dispatchWs && dispatchWs.readyState === WS_OPEN) {
    return dispatchWs;
  }
  if (dispatchConnecting) {
    return dispatchConnecting;
  }

  dispatchConnecting = (async () => {
    if (bootstrap && bootstrap.port && (bootstrap.token || bootstrap.secret)) {
      try {
        const authHeaders = {};
        if (bootstrap.secret) {
          authHeaders['X-Antifan-Attachment-Secret'] = bootstrap.secret;
          authHeaders['Authorization'] = `Bearer ${bootstrap.secret}`;
        }
        if (bootstrap.token && !authHeaders['Authorization']) {
          authHeaders['Authorization'] = `Bearer ${bootstrap.token}`;
        }
        const url = `ws://127.0.0.1:${bootstrap.port}`;

        const ws = new (getWebSocket())(url, { headers: authHeaders });
        await new Promise((resolve, reject) => {
          let settled = false;
          const connectTimer = setTimeout(() => {
            if (!settled) {
              settled = true;
              try { ws.close(); } catch {}
              reject(new Error('Connection timeout'));
            }
          }, 3000);

          ws.once('open', () => {
            if (!settled) {
              settled = true;
              clearTimeout(connectTimer);
              resolve();
            }
          });
          ws.once('error', (err) => {
            if (!settled) {
              settled = true;
              clearTimeout(connectTimer);
              reject(err);
            }
          });
          ws.once('close', (code) => {
            if (!settled) {
              settled = true;
              clearTimeout(connectTimer);
              reject(new Error(`Closed early with code ${code}`));
            }
          });
        });

        const previousDispatch = dispatchWs;
        dispatchWs = ws;
        if (previousDispatch && previousDispatch !== ws) { try { previousDispatch.close(); } catch {} }
        wireDispatchSocket(ws);
        return ws;
      } catch (err) {
        process.stderr.write(`[AntiFan MCP] Initial connection failed (${err.message}). Autohealing...\n`);
      }
    }

    const healed = await autohealSession(healOptions || { requireTab: false });
    if (healed && dispatchWs && dispatchWs.readyState === WS_OPEN) {
      return dispatchWs;
    }

    // The underlying cause is the whole point of this error, so it travels WITH it. The original
    // leading sentence is preserved because callers match on it, but the trailing clause now says
    // whether the bridge was refused, unreachable, or simply unable to hand out pairing codes —
    // three different operator responses that used to be one indistinguishable string.
    const failureCause = lastAutohealFailure || 'no candidate answered';
    const restartHints = restartWindowHints();
    const failure = transportError('CONNECTION_FAILED', JSON.stringify({
      code: 'CONNECTION_FAILED',
      message: `Unable to connect to live AntiFan Desktop bridge after autoheal: ${failureCause}`,
      reason: failureCause,
      candidates: lastAutohealFailures.slice(),
      ...(restartHints ? restartHints : {}),
    }), restartHints ? { waitedMs: restartHints.waitedMs, retryAfterMs: restartHints.retryAfterMs } : undefined);
    applyRetryHints(failure, restartHints || {});
    throw failure;
  })().finally(() => {
    dispatchConnecting = null;
  });

  return dispatchConnecting;
}

/**
 * The live target a refusal names for an ambient tab id THIS proxy injected, or null
 * when the refusal is not a stale default. The desktop reports a tab that no longer
 * exists as an unknown target and carries the session's live target alongside it, so
 * the retarget keys on that shape rather than on the error code: a refusal from a
 * different guard, or one aimed at an id the caller chose, is left alone.
 */
function retargetableAmbientTabId(err, injectedAmbientTabId, ambientTargetField) {
  if (!ambientTargetField || !injectedAmbientTabId) return null;
  const details = err && typeof err === 'object' && err.details && typeof err.details === 'object' ? err.details : null;
  const requested = details && typeof details.requestedTabId === 'string' ? details.requestedTabId : '';
  const live = details && typeof details.liveTabId === 'string' ? details.liveTabId : '';
  if (requested !== injectedAmbientTabId || !live || live === requested) return null;
  return live;
}

/**
 * True when the refusal carries the host's record of who closed the tab the caller named. Such a tab
 * is gone, so a rebind to it is refused too, and that refusal describes the dead id as a tab of
 * another project or session; the original one says what happened.
 */
function refusalNamesClosedTab(err) {
  const details = err && typeof err === 'object' && err.details && typeof err.details === 'object' ? err.details : null;
  return Boolean(details && typeof details.closedBy === 'string' && details.closedBy.length > 0);
}

// The first catalogue miss for an advertised tool asks the app which names it registered (the
// `catalogue.digest` answer) and reports every advertised-but-unregistered tool once, instead of
// leaving the session to discover them one failed call at a time. The probe is event-driven on
// purpose: a probe on every tools/list would add a dispatch to every session, healthy or not.
// An app that predates the digest is reported once as stale; a session filter that forbids it, or no
// live bridge, leave the probe silent and the per-call hint still covers those.
const CATALOGUE_MISS_MESSAGE = /^(?:Unknown capability:|Capability '[^']*' not found in catalogue)/;

/**
 * An app that predates `catalogue.digest` answers the probe with a catalogue miss for the digest
 * itself. That is the clearest evidence the running build is older than this proxy, so it is reported
 * instead of being swallowed with the other probe failures.
 */
function isDigestUnsupported(err) {
  if (!err || err.code !== 'CAPABILITY_NOT_FOUND') return false;
  const text = String(err.message || '');
  return text.includes('catalogue.digest') && /Unknown capability:|not found in catalogue/.test(text);
}

function createStaleAppReporter(write) {
  let reported = false;
  return (err) => {
    if (reported || !isDigestUnsupported(err)) return false;
    reported = true;
    write('[AntiFan MCP] The running AntiFan Desktop build does not answer catalogue.digest, so it is older than this proxy and cannot list which advertised tools it registers. Calls to tools added since fail with CAPABILITY_NOT_FOUND until you restart AntiFan Desktop to load the current build.');
    return true;
  };
}

const reportStaleApp = createStaleAppReporter((line) => process.stderr.write(`${line}\n`));

const AUTO_BIND_REFUSALS = new Set(['TARGET_REQUIRED', 'TARGET_MISMATCH']);

/** The single live tab the app offers to rebind to when the bound one is gone; empty when it names none. */
function autoBindCandidateOf(err) {
  if (!err || !AUTO_BIND_REFUSALS.has(err.code)) return '';
  let details = err.details && typeof err.details === 'object' ? err.details : null;
  if (!details || typeof details.autoBindCandidate !== 'string') {
    try {
      const diagnostic = JSON.parse(err.message);
      details = diagnostic && diagnostic.details && typeof diagnostic.details === 'object' ? diagnostic.details : null;
    } catch {
      details = null;
    }
  }
  return details && typeof details.autoBindCandidate === 'string' ? details.autoBindCandidate.trim() : '';
}

/**
 * Rewrites a catalogue miss for a tool this proxy advertises into the restart remedy. The code stays
 * CAPABILITY_NOT_FOUND (fallback rules key on it). A host-level gap ("... is not supported by host")
 * carries neither the typed marker nor a catalogue text, so it keeps its own message.
 */
function annotateCatalogueMiss(err, method, mapped) {
  if (!err || err.code !== 'CAPABILITY_NOT_FOUND' || !getDefinitions().some(([defName]) => defName === method)) return false;
  try {
    const diagnostic = JSON.parse(err.message);
    const typedMiss = Boolean(diagnostic.details && diagnostic.details.catalogueMiss === true);
    if (!typedMiss && !CATALOGUE_MISS_MESSAGE.test(String(diagnostic.message || ''))) return false;
    if (diagnostic.details && diagnostic.details.bridgePredatesProxy === true) return true;
    diagnostic.message = `${diagnostic.message || 'Capability not found'} — '${method}' is advertised by this MCP proxy but the running AntiFan Desktop build does not register '${mapped}' yet; restart AntiFan Desktop to load it.`;
    diagnostic.details = { ...diagnostic.details, bridgePredatesProxy: true, capability: method, routedTo: mapped };
    err.message = JSON.stringify(diagnostic);
    return true;
  } catch {
    return false;
  }
}

/** Advertised tool names whose bridge name the running app does not register; core.* is served in-process. */
function catalogueSkew(registeredNames) {
  const registered = new Set(registeredNames);
  const missing = [];
  for (const [name] of getDefinitions()) {
    const mapped = CAPABILITY_MAP[name] || name;
    if (mapped.startsWith('core.') || registered.has(mapped)) continue;
    if (!missing.includes(name)) missing.push(name);
  }
  return missing;
}

function createCatalogueSkewReporter(write) {
  let reported = false;
  return (missing) => {
    if (reported || !Array.isArray(missing) || missing.length === 0) return false;
    reported = true;
    const shown = missing.slice(0, 12).join(', ');
    const rest = missing.length > 12 ? ` and ${missing.length - 12} more` : '';
    write(`[AntiFan MCP] This proxy advertises ${missing.length} tool(s) the running AntiFan Desktop build does not register: ${shown}${rest}. Calls to them fail with CAPABILITY_NOT_FOUND until you restart AntiFan Desktop to load the current build.`);
    return true;
  };
}

const reportCatalogueSkew = createCatalogueSkewReporter((line) => process.stderr.write(`${line}\n`));
let catalogueProbeStarted = false;

async function probeCatalogueOnce() {
  if (catalogueProbeStarted) return;
  const boot = getBootstrap();
  if (!boot || !boot.secret) return;
  catalogueProbeStarted = true;
  try {
    const answer = await invoke('catalogue.digest', {});
    const payload = answer && Array.isArray(answer.names) ? answer : answer && answer.data;
    if (payload && Array.isArray(payload.names)) reportCatalogueSkew(catalogueSkew(payload.names));
  } catch (err) {
    reportStaleApp(err);
  }
}

// Parameter aliases: field names agents routinely guess for these tools (audited
// INVALID_ARGUMENT refusals) map onto the advertised field, in order. Each row is
// [from, to, kind, alsoAbsent]: the alias applies only when `to` and every field in
// `alsoAbsent` carry no usable value, and `from` is of the declared kind ('string'
// or 'string[]'). `alsoAbsent` covers an exclusive argument group: terminal.write
// takes exactly one of input | key | keys, so `{text, keys}` must not become a call
// that types text AND sends keystrokes into the PTY. Anything else is left for the
// capability to refuse, so an alias never turns a malformed call into an acting
// one. Every applied alias is reported back as `aliasApplied`.
const SESSION_ID_ALIASES = [['id', 'sessionId', 'string', []], ['terminal', 'sessionId', 'string', []], ['terminalId', 'sessionId', 'string', []], ['session', 'sessionId', 'string', []]];
const FILE_TARGET_ALIASES = [['files', 'filePaths', 'string[]', []], ['paths', 'filePaths', 'string[]', []], ['ref', 'refOrSelector', 'string', []], ['selector', 'refOrSelector', 'string', []]];
const FILE_UPLOAD_ALIASES = [['files', 'filePaths', 'string|string[]', []], ['paths', 'filePaths', 'string|string[]', []], ['ref', 'refOrSelector', 'string', []], ['selector', 'refOrSelector', 'string', []]];
// submit is deliberately not aliased onto anything: it would change what is typed into the PTY.
const PARAMETER_ALIASES = Object.freeze({
  'terminal.write': [...SESSION_ID_ALIASES, ['text', 'input', 'string', ['key', 'keys', 'message']]],
  'terminal.close': SESSION_ID_ALIASES,
  'terminal.resize': SESSION_ID_ALIASES,
  'terminal.wait': SESSION_ID_ALIASES.map(([from, to, kind]) => [from, to, kind, ['sessionIds']]),
  'anti.agent.file_upload': FILE_UPLOAD_ALIASES,
  'anti.agent.drop': FILE_TARGET_ALIASES,
  'anti.agent.set_control': ['checked', 'desired', 'expected', 'value', 'on'].map((from) => [from, 'state', 'boolean|string', []]),
});
function usableAliasValue(value) {
  if (typeof value === 'string') return value.trim() !== '';
  return Array.isArray(value) && value.length > 0;
}
// 'boolean|string' is a value that may legitimately be false: only undefined, null and a blank string are absent.
function hasAliasTarget(value, kind) {
  if (kind === 'boolean|string') return typeof value === 'boolean' || (typeof value === 'string' && value.trim() !== '');
  return usableAliasValue(value);
}
function aliasSourceOfKind(value, kind) {
  if (kind === 'string|string[]') {
    if (typeof value === 'string') return value.trim() !== '';
    return Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === 'string' && item.trim() !== '');
  }
  if (kind === 'string[]') return Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === 'string' && item.trim() !== '');
  if (kind === 'boolean|string') return hasAliasTarget(value, kind);
  return typeof value === 'string' && value.trim() !== '';
}

// Value normalisers: exact spellings agents routinely guess for an enumerated or structured
// argument map onto the legal value. Anything else is passed through untouched, so an unknown
// value still reaches the capability, which refuses it. Each applied change is reported in
// aliasApplied as { from: 'field=value', to: 'field=value' }.
const TERMINAL_KEY_SPELLINGS = Object.freeze({
  enter: 'enter', return: 'enter', cr: 'enter',
  esc: 'esc', escape: 'esc', tab: 'tab',
  up: 'up', arrowup: 'up', 'arrow-up': 'up', arrow_up: 'up',
  down: 'down', arrowdown: 'down', 'arrow-down': 'down', arrow_down: 'down',
  left: 'left', arrowleft: 'left', 'arrow-left': 'left', arrow_left: 'left',
  right: 'right', arrowright: 'right', 'arrow-right': 'right', arrow_right: 'right',
  'ctrl-c': 'ctrl-c', 'ctrl+c': 'ctrl-c', ctrl_c: 'ctrl-c', '^c': 'ctrl-c',
});
const TERMINAL_EXTRA_SESSION_ALIASES = ['session_id', 'terminal_id', 'paneId', 'pane_id', 'pane'];
const TERMINAL_EXTRA_INPUT_ALIASES = ['command', 'cmd', 'data'];
function canonicalTerminalKey(value) {
  return typeof value === 'string' ? TERMINAL_KEY_SPELLINGS[value.trim().toLowerCase()] : undefined;
}
function normalizeTerminalKeys(next, applied) {
  if (!usableAliasValue(next.sessionId)) {
    for (const from of TERMINAL_EXTRA_SESSION_ALIASES) {
      if (typeof next[from] === 'string' && next[from].trim() !== '') {
        next.sessionId = next[from].trim();
        delete next[from];
        applied.push({ from, to: 'sessionId' });
        break;
      }
    }
  } else if (typeof next.sessionId === 'string' && next.sessionId !== next.sessionId.trim()) {
    const trimmed = next.sessionId.trim();
    applied.push({ from: 'sessionId=' + next.sessionId, to: 'sessionId=' + trimmed });
    next.sessionId = trimmed;
  }
  const hasAnyWriteForm =
    usableAliasValue(next.input) ||
    usableAliasValue(next.message) ||
    usableAliasValue(next.key) ||
    usableAliasValue(next.keys);
  if (!hasAnyWriteForm) {
    const presentExtra = TERMINAL_EXTRA_INPUT_ALIASES.filter((from) => typeof next[from] === 'string' && next[from].trim() !== '');
    if (presentExtra.length === 1) {
      const from = presentExtra[0];
      next.input = next[from];
      delete next[from];
      applied.push({ from, to: 'input' });
    }
  }
  if (typeof next.message === 'string' && /(?:\r\n|\r|\n)+$/.test(next.message)) {
    const stripped = next.message.replace(/(?:\r\n|\r|\n)+$/, '');
    if (stripped.trim() !== '') {
      next.message = stripped;
      applied.push({ from: 'message(trailing newline)', to: 'message' });
    }
  }
  const exclusiveOfKey =
    !usableAliasValue(next.input) &&
    !usableAliasValue(next.message) &&
    !usableAliasValue(next.text) &&
    !TERMINAL_EXTRA_INPUT_ALIASES.some((from) => usableAliasValue(next[from]));
  if (exclusiveOfKey && Array.isArray(next.key) && next.key.length > 0 && next.keys === undefined) {
    next.keys = next.key;
    delete next.key;
    applied.push({ from: 'key', to: 'keys' });
  } else if (exclusiveOfKey && typeof next.keys === 'string' && next.keys.trim() !== '' && next.key === undefined) {
    next.keys = [next.keys];
    applied.push({ from: 'keys(string)', to: 'keys(array)' });
  }
  const single = canonicalTerminalKey(next.key);
  if (single && single !== next.key) {
    applied.push({ from: 'key=' + next.key, to: 'key=' + single });
    next.key = single;
  }
  if (Array.isArray(next.keys) && next.keys.length > 0 && next.keys.every((item) => canonicalTerminalKey(item))) {
    const changed = next.keys.map((item, index) => [index, item, canonicalTerminalKey(item)]).filter(([, item, canon]) => item !== canon);
    if (changed.length > 0) {
      next.keys = next.keys.map((item) => canonicalTerminalKey(item));
      for (const [index, item, canon] of changed) applied.push({ from: 'keys[' + index + ']=' + item, to: 'keys[' + index + ']=' + canon });
    }
  }
}
function valueSpellingNormalizer(field, spellings) {
  return (next, applied) => {
    const value = next[field];
    if (typeof value !== 'string') return;
    const canonical = spellings[value.trim().toLowerCase()];
    if (canonical === undefined || canonical === value) return;
    applied.push({ from: field + '=' + value, to: field + '=' + canonical });
    next[field] = canonical;
  };
}
const WAIT_UNTIL_SPELLINGS = Object.freeze({ networkidle: 'load', 'network-idle': 'load', networkidle0: 'load', networkidle2: 'load', none: 'commit' });
const WAIT_CONDITION_SPELLINGS = Object.freeze({
  page_loaded: 'document_loaded', 'page-loaded': 'document_loaded',
  'url-changed': 'url_match', url_changed: 'url_match',
  'network-idle': 'network_idle', networkidle: 'network_idle',
});
// The responsive matrix wants objects; every field but width has a default, so a bare integer width is { width }.
function normalizeCustomBreakpoints(next, applied) {
  if (!Array.isArray(next.customBreakpoints) || !next.customBreakpoints.some((item) => Number.isInteger(item))) return;
  next.customBreakpoints = next.customBreakpoints.map((item, index) => {
    if (!Number.isInteger(item)) return item;
    applied.push({ from: 'customBreakpoints[' + index + ']=' + item, to: 'customBreakpoints[' + index + '].width=' + item });
    return { width: item };
  });
}
function cssStringEscape(value) {
  return value.replace(/[\\"]/g, '\\$&').replace(/\n/g, '\\a ').replace(/\r/g, '\\d ').replace(/\f/g, '\\c ');
}
// A locator that carries null/blank keys or only a selector or placeholder is a mis-shaped
// ref/selector, not a semantic locator. Empty keys are dropped; a locator left with only
// selector (or only placeholder) becomes the top-level selector, but only when no ref or
// selector is already present, so the ref/selector/locator exclusivity is never bent.
function normalizeLocator(next, applied) {
  const locator = next.locator;
  if (!locator || typeof locator !== 'object' || Array.isArray(locator)) return;
  const kept = {};
  for (const [key, value] of Object.entries(locator)) {
    if (value === null || (typeof value === 'string' && value.trim() === '')) {
      applied.push({ from: 'locator.' + key + '=' + (value === null ? 'null' : '""'), to: '(dropped)' });
    } else {
      kept[key] = value;
    }
  }
  const keys = Object.keys(kept);
  const targetFree = !usableAliasValue(next.ref) && !usableAliasValue(next.selector);
  if (keys.length === 0) {
    delete next.locator;
    applied.push({ from: 'locator', to: '(dropped: empty)' });
  } else if (targetFree && keys.length === 1 && keys[0] === 'selector' && typeof kept.selector === 'string') {
    next.selector = kept.selector;
    delete next.locator;
    applied.push({ from: 'locator.selector', to: 'selector' });
  } else if (targetFree && keys.length === 1 && keys[0] === 'placeholder' && typeof kept.placeholder === 'string') {
    next.selector = '[placeholder="' + cssStringEscape(kept.placeholder) + '"]';
    delete next.locator;
    applied.push({ from: 'locator.placeholder', to: 'selector' });
  } else if (keys.length !== Object.keys(locator).length) {
    next.locator = kept;
  }
}
// A wait carrying only a duration has no condition to bound, so the duration is promoted to the
// timeout form the capability infers its condition from. Beside a target or a condition the same
// field stays the bound of that wait and is passed through untouched.
const WAIT_FORM_FIELDS = ['condition', 'type', 'selector', 'ref', 'urlPattern', 'url', 'minGeneration', 'timeout', 'ms'];
function normalizeWaitDuration(next, applied) {
  if (typeof next.timeoutMs !== 'number' || !Number.isFinite(next.timeoutMs)) return;
  const namesAForm = WAIT_FORM_FIELDS.some((field) => {
    const value = next[field];
    return value !== undefined && value !== null && !(typeof value === 'string' && value.trim() === '');
  });
  if (namesAForm) return;
  next.timeout = next.timeoutMs;
  applied.push({ from: 'timeoutMs=' + next.timeoutMs, to: 'timeout=' + next.timeoutMs });
}
function parseSingleOrMultiAssetList(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) return parsed;
      } catch {}
    }
  }
  return null;
}
function normalizeAwaitCdnSyncArgs(next, applied) {
  if (usableAliasValue(next.assetPath) || usableAliasValue(next.asset)) return;
  for (const field of ['file', 'filePath', 'path', 'assetUrl', 'url']) {
    if (typeof next[field] === 'string' && next[field].trim() !== '') {
      next.assetPath = next[field].trim();
      delete next[field];
      applied.push({ from: field, to: 'assetPath' });
      return;
    }
  }
  for (const listField of ['paths', 'files', 'assets']) {
    const list = parseSingleOrMultiAssetList(next[listField]);
    if (list && list.length === 1 && typeof list[0] === 'string' && list[0].trim() !== '') {
      next.assetPath = list[0].trim();
      delete next[listField];
      applied.push({ from: listField + '[0]', to: 'assetPath' });
      return;
    }
  }
}
const FILE_UPLOAD_EXTRA_PATH_ALIASES = ['filePath', 'path', 'file'];
const FILE_UPLOAD_KNOWN_FIELDS = new Set([
  'refOrSelector', 'filePaths', 'viaFileChooser', 'workspaceRoot', 'tabId', 'paneId',
  'files', 'paths', 'filePath', 'path', 'file', 'ref', 'selector',
  'callerRequestId', 'idempotencyKey', 'requestId',
]);
const CONTROL_CHAR_RE = /[\x00-\x1f]/;
function normalizeUploadPathString(raw) {
  const trimmed = raw.trim();
  if (CONTROL_CHAR_RE.test(trimmed)) return trimmed;
  let value = trimmed;
  if (/^file:\/\//i.test(value)) {
    value = value.replace(/^file:\/\//i, '');
    if (/^localhost\//i.test(value)) value = value.slice('localhost'.length);
    if (/^\/[a-zA-Z]:[\\/]/.test(value)) value = value.slice(1);
    try {
      value = decodeURIComponent(value);
    } catch {}
  }
  const isUnc = /^\\\\|^\/\//.test(value);
  value = value.replace(/\\/g, '/').replace(/\/+/g, '/');
  if (isUnc && !value.startsWith('//')) value = '/' + value;
  return value;
}
function normalizeFileUploadArgs(next, applied) {
  if (!usableAliasValue(next.filePaths)) {
    for (const field of FILE_UPLOAD_EXTRA_PATH_ALIASES) {
      const value = next[field];
      if (aliasSourceOfKind(value, 'string|string[]')) {
        next.filePaths = typeof value === 'string' ? [value] : [...value];
        delete next[field];
        applied.push({ from: field, to: 'filePaths' });
        break;
      }
    }
  }
  if (typeof next.refOrSelector === 'string') {
    const trimmed = next.refOrSelector.trim();
    if (trimmed !== '' && trimmed !== next.refOrSelector) {
      next.refOrSelector = trimmed;
      applied.push({ from: 'refOrSelector(trimmed)', to: 'refOrSelector' });
    }
  }
  if (typeof next.filePaths === 'string' && next.filePaths.trim() !== '') {
    next.filePaths = [next.filePaths];
    applied.push({ from: 'filePaths(string)', to: 'filePaths(array)' });
  }
  if (Array.isArray(next.filePaths) && next.filePaths.length > 0) {
    let changed = false;
    const normalizedList = next.filePaths.map((item, index) => {
      if (typeof item !== 'string' || item.trim() === '' || CONTROL_CHAR_RE.test(item)) return item;
      const norm = normalizeUploadPathString(item);
      if (norm !== item) {
        changed = true;
        applied.push({ from: 'filePaths[' + index + ']', to: norm });
      }
      return norm;
    });
    if (changed) next.filePaths = normalizedList;
  }
}
const FALLBACK_RESULT_VALUES = new Set(['SUCCESS', 'FAILED', 'SKIPPED']);
function normalizeFallbackResultValue(next, applied) {
  if (typeof next.fallbackResult !== 'string') return;
  const raw = next.fallbackResult;
  const upper = raw.trim().toUpperCase();
  if (FALLBACK_RESULT_VALUES.has(upper) && upper !== raw) {
    next.fallbackResult = upper;
    applied.push({ from: `fallbackResult=${raw}`, to: `fallbackResult=${upper}` });
  }
}
const getValueNormalizers = lazy(() => {
  const table = {
    'terminal.write': [normalizeTerminalKeys],
    'anti.agent.file_upload': [normalizeFileUploadArgs],
    'anti.browser.navigate': [valueSpellingNormalizer('waitUntil', WAIT_UNTIL_SPELLINGS)],
    'browser.wait': [valueSpellingNormalizer('condition', WAIT_CONDITION_SPELLINGS), valueSpellingNormalizer('type', WAIT_CONDITION_SPELLINGS), normalizeWaitDuration],
    'anti.inspect.responsive_matrix': [normalizeCustomBreakpoints],
    'anti.theme.await_cdn_sync': [normalizeAwaitCdnSyncArgs],
    'anti.telemetry.record_fallback': [normalizeFallbackResultValue],
  };
  table['anti.browser.wait'] = table['browser.wait'];
  for (const [name, , properties] of getDefinitions()) {
    if (properties && properties.locator) table[name] = [...(table[name] || []), normalizeLocator];
  }
  return Object.freeze(table);
});

function normalizeParameterAliases(method, params) {
  const canonical = resolveCanonicalToolName(method);
  const aliases = PARAMETER_ALIASES[canonical] || PARAMETER_ALIASES[method] || [];
  const table = getValueNormalizers();
  const normalizers = table[canonical] || table[method] || [];
  const source = params && typeof params === 'object' && !Array.isArray(params) ? params : {};
  if (aliases.length === 0 && normalizers.length === 0) return { params: source, aliasApplied: [] };
  const next = { ...source };
  const aliasApplied = [];
  for (const [from, to, kind, alsoAbsent] of aliases) {
    if (hasAliasTarget(next[to], kind) || alsoAbsent.some((field) => usableAliasValue(next[field]))) continue;
    if (!aliasSourceOfKind(next[from], kind)) continue;
    next[to] = next[from];
    delete next[from];
    aliasApplied.push({ from, to });
  }
  for (const normalize of normalizers) normalize(next, aliasApplied);
  return { params: aliasApplied.length > 0 ? next : source, aliasApplied };
}
function attachAliasApplied(result, aliasApplied) {
  if (!aliasApplied || aliasApplied.length === 0) return result;
  if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
  return { ...result, aliasApplied };
}
// A refusal that names the arguments still leaves a caller guessing the shape of a legal call,
// so every "requires ..." refusal carries one minimal call built from the row itself — the
// required list, one of its forms and the declared type of each field — never a hand-written
// example. The value table supplies only what a type cannot say: which selector, which path,
// which step, which line of input.
const EXAMPLE_FIELD_VALUES = Object.freeze({
  assetPath: 'assets/theme.css',
  selector: '#main',
  refOrSelector: '#main',
  ref: '@e1',
  url: 'https://example.test/',
  urlPattern: 'example.test',
  input: 'echo ok',
  text: 'hello',
  message: 'hello',
  sessionId: '<sessionId>',
  filePaths: ['C:/path/to/file.txt'],
  steps: [{ type: 'click', selector: '#main' }],
  actions: [{ type: 'click', selector: '#main' }],
  key: 'enter',
  keys: ['enter'],
});
// An example longer than this stops teaching the shape and starts costing the caller tokens on
// every refusal, so a call that cannot fit is left without one.
const EXAMPLE_MAX_CHARS = 160;
const EXAMPLE_ADDRESS_FIELDS = ['refOrSelector', 'ref', 'selector'];
function exampleValueFor(field, spec) {
  if (Object.prototype.hasOwnProperty.call(EXAMPLE_FIELD_VALUES, field)) return EXAMPLE_FIELD_VALUES[field];
  if (spec && Array.isArray(spec.enum) && spec.enum.length > 0) return spec.enum[0];
  const declared = spec && (Array.isArray(spec.type) ? spec.type[0] : spec.type);
  if (declared === 'number' || declared === 'integer') return /Ms$/.test(field) ? 3000 : 1;
  if (declared === 'boolean') return true;
  if (declared === 'array') return [];
  if (declared === 'object') {
    const nested = (spec && spec.properties) || {};
    const requiredFields = spec && Array.isArray(spec.required) ? spec.required : [];
    return Object.fromEntries(requiredFields.map((name) => [name, exampleValueFor(name, nested[name])]));
  }
  return '...';
}
// The fields the example fills: the row's required fields, one legal form (the first whose fields
// are plain values — an enum's first value only makes sense beside another field), and the tool's
// own element address when the form names no target.
function exampleCallFor(row) {
  const [, , properties, required, forms] = row;
  const declared = properties || {};
  const plain = (field) => !Array.isArray(declared[field] && declared[field].enum);
  const groups = argumentForms(forms).filter((group) => Array.isArray(group.required) && group.required.length > 0 && group.required.every((field) => field in declared));
  const form = groups.find((group) => group.required.every(plain)) || groups[0] || { required: [] };
  const fields = [...new Set([...(Array.isArray(required) ? required : []), ...form.required])];
  if (fields.length === 0) return null;
  const address = fields.some((field) => EXAMPLE_ADDRESS_FIELDS.includes(field))
    ? undefined
    : EXAMPLE_ADDRESS_FIELDS.find((field) => field in declared && plain(field));
  const render = (names) => JSON.stringify(Object.fromEntries(names.map((field) => [field, exampleValueFor(field, declared[field])])));
  let example = render(address ? [...fields, address] : fields);
  if (example.length > EXAMPLE_MAX_CHARS && address) example = render(fields);
  return example.length <= EXAMPLE_MAX_CHARS ? example : null;
}
// A core.* store ignores a field name it does not declare, and the host's own pre-dispatch check
// can only report the first missing field it sees. A caller that guessed the vocabulary therefore
// gets the whole accepted set — required fields marked — plus the names the tool does not take.
const TRANSPORT_ONLY_FIELDS = ['callerRequestId', 'idempotencyKey', 'requestId'];
function coreAcceptedFieldsNote(method, row, params) {
  if (!String(method).startsWith('core.')) return '';
  const declared = row[2] || {};
  const names = Object.keys(declared);
  if (names.length === 0) return '';
  const required = new Set(Array.isArray(row[3]) ? row[3] : []);
  const supplied = params && typeof params === 'object' && !Array.isArray(params) ? Object.keys(params) : [];
  const unknown = supplied.filter((field) => !(field in declared) && !TRANSPORT_ONLY_FIELDS.includes(field) && params[field] !== undefined);
  return 'Accepted fields: ' + names.map((field) => (required.has(field) ? field + ' (required)' : field)).join(', ') + '. ' +
    (unknown.length > 0 ? 'Not accepted: ' + unknown.join(', ') + '. ' : '');
}
const CAPABILITY_ERROR_HINTS = Object.freeze({
  'anti.agent.file_upload': 'Hint: pass filePaths: string[] or a single path string (aliases: files, paths, filePath, path, file) and refOrSelector (aliases: ref, selector). Use forward slashes (E:/...) or doubled backslashes (E:\\\\...) on Windows.',
  'terminal.write':
    'Hint: pass sessionId (aliases: id, terminal, terminalId, session, session_id, terminal_id, paneId) and one of: ' +
    'message for an OMP pane ({"sessionId":"<id>","message":"your instruction"}), ' +
    'input ending in "\\r" for a shell ({"sessionId":"<id>","input":"echo ok\\r"}), ' +
    'or keys for an ask dialog ({"sessionId":"<id>","keys":["down","enter"]}).',
  'anti.theme.await_cdn_sync': 'Hint: pass assetPath (e.g. "assets/theme.css", "theme.css", or a CDN asset URL); optional workspaceRoot/themeRoot/cwd inside the bound workspace; .liquid assets require expectContains or expectNotContains.',
});
async function invoke(rawMethod, params = {}, callerRequestId, meta) {
  const deprecated = resolveDeprecatedToolAlias(rawMethod);
  const method = resolveCanonicalToolName(rawMethod);
  // terminal.write has no submit flag. Dropping it silently would type the text and send no
  // Enter, so the call is refused before any alias or dispatch, naming the forms that do submit.
  if (method === 'terminal.write' && params && typeof params === 'object' && Object.prototype.hasOwnProperty.call(params, 'submit')) {
    throw new Error(JSON.stringify({
      code: 'INVALID_ARGUMENT',
      message: "terminal.write has no 'submit' argument, so nothing was written. To submit a line end input with \"\\r\"; a Leader may instead send message, or keys:[\"enter\"] as its own call.",
      details: { capability: method, unsupported: ['submit'] },
    }));
  }
  if (deprecated) {
    emitDeprecatedToolAliasWarning(rawMethod, deprecated);
  }
  const { params: normalized, aliasApplied } = normalizeParameterAliases(method, params);
  const result = await invokeResolved(method, normalized, callerRequestId, meta, deprecated ? deprecated.alias : undefined);
  return attachAliasApplied(result, aliasApplied);
}

async function invokeResolved(method, params = {}, callerRequestId, meta, rawDeprecatedAlias) {
  // Per-call view of the recovery state: a refusal only counts when a recovery run begun after this
  // call started produced it, so an old refusal never relabels an unrelated failure.
  const healRunAtStart = autohealRun;
  const refusalOfThisCall = () => (lastDefinitiveRefusal && lastDefinitiveRefusal.run > healRunAtStart ? lastDefinitiveRefusal : null);
  const invokeMeta = meta && typeof meta === 'object' ? meta : null;
  const allowedCaps = resolveAllowedCapabilities();
  const forbiddenCaps = resolveForbiddenCapabilities();
  if (!isCapabilityPermitted(method, allowedCaps, forbiddenCaps, rawDeprecatedAlias)) {
    const err = new Error(`REFUSED_TOOL_SURFACE: Capability '${method}' is forbidden by session tool surface policy`);
    err.code = 'REFUSED_TOOL_SURFACE';
    throw err;
  }
  // Required-field contract is enforced before any dispatch (bridge or local):
  // the advertised schema is a promise published by this surface.
  const advertisedDef = getDefinitions().find(([defName]) => defName === method) || [];
  const declaredRequired = advertisedDef[3] || [];
  const missingRequiredEarly = declaredRequired.filter((field) => {
    const value = params[field];
    if (value === undefined || value === null) return true;
    return typeof value === 'string' && value.trim() === '';
  });
  if (missingRequiredEarly.length > 0) {
    const example = exampleCallFor(advertisedDef);
    const hint = CAPABILITY_ERROR_HINTS[method] ? `${CAPABILITY_ERROR_HINTS[method]} ` : '';
    const unrecognizedNote = method === 'anti.agent.file_upload'
      ? (() => {
        const unknown = Object.keys(params || {}).filter((field) => !FILE_UPLOAD_KNOWN_FIELDS.has(field) && params[field] !== undefined);
        return unknown.length > 0 ? `Unrecognized field(s): ${unknown.join(', ')}. ` : '';
      })()
      : '';
    const declaredProps = advertisedDef?.[2] || {};
    const formattedMissingEarly = missingRequiredEarly.map((field) => {
      const spec = declaredProps[field];
      if (spec && Array.isArray(spec.enum) && spec.enum.length > 0) {
        return `${field} (one of: ${spec.enum.join(', ')})`;
      }
      return field;
    });
    throw new Error(JSON.stringify({
      code: 'INVALID_ARGUMENT',
      message: `Capability '${method}' requires ${formattedMissingEarly.join(', ')}, and this call supplied no usable value for ${missingRequiredEarly.length === 1 ? 'it' : 'them'}. ` +
        'The field is refused rather than defaulted, because a default would act on a target the caller never named. ' +
        coreAcceptedFieldsNote(method, advertisedDef, params) +
        unrecognizedNote +
        hint +
        `Supply ${missingRequiredEarly.length === 1 ? 'the field' : 'the fields'} explicitly and retry.` +
        (example ? ` Example: ${example}` : ''),
      details: { capability: method, missing: missingRequiredEarly },
    }));
  }
  if (method === 'anti.agent.file_upload') {
    const example = exampleCallFor(advertisedDef);
    const hint = CAPABILITY_ERROR_HINTS[method] ? `${CAPABILITY_ERROR_HINTS[method]} ` : '';
    const exampleSuffix = example ? ` Example: ${example}` : '';
    if (typeof params.refOrSelector !== 'string' || params.refOrSelector.trim() === '') {
      throw new Error(JSON.stringify({
        code: 'INVALID_ARGUMENT',
        message: `Capability '${method}' requires 'refOrSelector' to be a non-empty string (received ${typeof params.refOrSelector}). ${hint.trimEnd()}${exampleSuffix}`,
        details: { capability: method, invalid: ['refOrSelector'] },
      }));
    }
    const fp = params.filePaths;
    if (!Array.isArray(fp) || fp.length === 0) {
      const received = Array.isArray(fp) ? 'empty array' : typeof fp;
      throw new Error(JSON.stringify({
        code: 'INVALID_ARGUMENT',
        message: `Capability '${method}' requires 'filePaths' to be a non-empty path string or string[] (received ${received}). ${hint.trimEnd()}${exampleSuffix}`,
        details: { capability: method, invalid: ['filePaths'] },
      }));
    }
    for (let i = 0; i < fp.length; i++) {
      const item = fp[i];
      if (typeof item !== 'string' || item.trim() === '') {
        const desc = typeof item === 'string' ? 'empty string' : typeof item;
        throw new Error(JSON.stringify({
          code: 'INVALID_ARGUMENT',
          message: `Capability '${method}' requires every entry in 'filePaths' to be a non-empty string (filePaths[${i}] is ${desc}). ${hint.trimEnd()}${exampleSuffix}`,
          details: { capability: method, invalid: ['filePaths'] },
        }));
      }
      if (CONTROL_CHAR_RE.test(item)) {
        throw new Error(JSON.stringify({
          code: 'INVALID_ARGUMENT',
          message: `Capability '${method}' rejected 'filePaths[${i}]': path contains a control character (likely an unescaped Windows backslash such as \\t, \\n, \\r, \\b, or \\f). Use forward slashes (E:/...) or doubled backslashes (E:\\\\...).${exampleSuffix}`,
          details: { capability: method, invalid: ['filePaths'] },
        }));
      }
    }
    if (params.viaFileChooser !== undefined && typeof params.viaFileChooser !== 'boolean') {
      throw new Error(JSON.stringify({
        code: 'INVALID_ARGUMENT',
        message: `Capability '${method}' requires 'viaFileChooser' to be a boolean (received ${typeof params.viaFileChooser}).${exampleSuffix}`,
        details: { capability: method, invalid: ['viaFileChooser'] },
      }));
    }
    if (params.workspaceRoot !== undefined && (typeof params.workspaceRoot !== 'string' || params.workspaceRoot.trim() === '')) {
      throw new Error(JSON.stringify({
        code: 'INVALID_ARGUMENT',
        message: `Capability '${method}' requires 'workspaceRoot' to be a non-empty string.${exampleSuffix}`,
        details: { capability: method, invalid: ['workspaceRoot'] },
      }));
    }
    if (params.paneId !== undefined && params.paneId !== 'desktop' && params.paneId !== 'mobile') {
      throw new Error(JSON.stringify({
        code: 'INVALID_ARGUMENT',
        message: `Capability '${method}' requires 'paneId' to be 'desktop' or 'mobile'.${exampleSuffix}`,
        details: { capability: method, invalid: ['paneId'] },
      }));
    }
  } else if (method === 'anti.agent.drop' && 'filePaths' in params) {
    const fp = params.filePaths;
    const validFilePaths = Array.isArray(fp) && fp.length > 0 && fp.every((item) => typeof item === 'string' && item.trim().length > 0);
    if (!validFilePaths) {
      const example = exampleCallFor(advertisedDef);
      const hint = CAPABILITY_ERROR_HINTS[method] ? `${CAPABILITY_ERROR_HINTS[method]} ` : '';
      throw new Error(JSON.stringify({
        code: 'INVALID_ARGUMENT',
        message: `Capability '${method}' requires filePaths: string[] (non-empty array of file paths). ${hint}` +
          (example ? `Example: ${example}` : ''),
        details: { capability: method, invalid: ['filePaths'] },
      }));
    }
  }
  if (method === 'anti.theme.await_cdn_sync' && !usableAliasValue(params.assetPath) && !usableAliasValue(params.asset)) {
    for (const listField of ['paths', 'files', 'assets']) {
      const list = parseSingleOrMultiAssetList(params[listField]);
      if (list && list.length > 1) {
        const example = exampleCallFor(advertisedDef);
        throw new Error(JSON.stringify({
          code: 'INVALID_ARGUMENT',
          message: `Capability '${method}' polls one asset at a time (received ${list.length} items in '${listField}'). Call once per asset with assetPath.` +
            (example ? ` Example: ${example}` : ''),
          details: { capability: method, invalid: [listField], ...(example ? { example } : {}) },
        }));
      }
    }
  }
  // Mutually exclusive argument forms (`oneOf: [{ required: [...] }, ...]`): the
  // flat list above cannot express "one of these shapes", so a definition may
  // carry the groups as a fifth element. The call is accepted when at least one
  // group's members are all present with usable values; supplying members of
  // several groups at once still passes here, because which combination is
  // legal is the capability's own refusal to make.
  const declaredOneOf = argumentForms(advertisedDef[4]);
  if (declaredOneOf.length > 0) {
    const usable = (field) => {
      const value = params[field];
      return !(value === undefined || value === null || (typeof value === 'string' && value.trim() === ''));
    };
    const satisfied = declaredOneOf.some((group) => {
      const members = group && Array.isArray(group.required) ? group.required : [];
      return members.length > 0 && members.every(usable);
    });
    if (!satisfied) {
      const forms = declaredOneOf
        .map((group) => (group && Array.isArray(group.required) ? group.required.join(' + ') : ''))
        .filter((form) => form.length > 0);
      const example = exampleCallFor(advertisedDef);
      const blankFieldNote =
        method === 'terminal.write'
          ? (typeof params.input === 'string' && params.input.trim() === ''
              ? 'Field "input" was empty or whitespace-only (to press bare Enter as a Leader, pass key: "enter"). '
              : typeof params.message === 'string' && params.message.trim() === ''
                ? 'Field "message" was empty or whitespace-only. '
                : '')
          : '';
      const hint = CAPABILITY_ERROR_HINTS[method] ? ` ${CAPABILITY_ERROR_HINTS[method]}` : '';
      throw new Error(JSON.stringify({
        code: 'INVALID_ARGUMENT',
        message: `Capability '${method}' requires one of: ${forms.join(' | ')}. ` +
          blankFieldNote +
          'None of the advertised argument forms was fully supplied, so the call is refused rather than dispatched with an ambiguous payload.' +
          hint +
          (example ? ` Example: ${example}` : ''),
        details: { capability: method, oneOf: forms, ...(example ? { example } : {}) },
      }));
    }
  }
  // Local core.* capabilities: the Super Core evidence store is a local SQLite
  // database, not a bridge capability. Handle in-process BEFORE the bootstrap
  // gate — a local store must not depend on the desktop bridge being live.
  const mappedEarly = CAPABILITY_MAP[method] || method;
  if (mappedEarly.startsWith('core.')) {
    // One bounded proxy-attempt record per core.* dispatch, emitted from the
    // SETTLED promise. invokeCore is async, so a `finally` here would fire at
    // promise-return time and record every failure as 'ok', and a `.catch` on
    // the un-awaited promise would be dead code. The same promise is returned,
    // so the caller's result value, error object and timing are untouched; the
    // emitter is synchronous, bounded, queue-backed, and nothing waits on its
    // append. The raw caller name and the post-CAPABILITY_MAP name are both in
    // scope only here, which is why the emitter is not inside invokeCore.
    const coreAttemptStartedAt = Date.now();
    const coreEntry = getCoreDispatch()[mappedEarly];
    const isCoreWrite = Boolean(coreEntry && coreEntry[2]);
    const coreAttemptPromise = isCoreWrite
      ? invokeCoreWriteWithP0Gate(mappedEarly, params, coreAttemptStartedAt)
      : invokeCore(mappedEarly, params);
    const coreAttemptContext = {
      method: mappedEarly,
      requestedAs: typeof method === 'string' ? method : String(method),
      attemptKind: coreEntry ? 'dispatched' : 'unknown-capability',
    };
    coreAttemptPromise.then(
      () => emitCoreAttempt({
        ...coreAttemptContext,
        outcome: 'ok',
        durationMs: Date.now() - coreAttemptStartedAt,
      }),
      (err) => emitCoreAttempt({
        ...coreAttemptContext,
        outcome: 'error',
        // Derived from the settled rejection: `.code` if present, else the code
        // the refuser serialized into its JSON message (invokeCore attaches
        // none), else 'ERROR' = "no code derivable". invokeCore and the caller's
        // error object are untouched.
        errorCode: coreAttemptDeriveErrorCode(err),
        durationMs: Date.now() - coreAttemptStartedAt,
      }),
    ).catch(() => {});
    return coreAttemptPromise;
  }
  const ambientTargetField = ambientTargetFieldFor(method);
  // A deferred attachment has no authority even when the request supplies a tab.
  // Provision through the signed rebind/startSession path, never the foreground tab.
  const callRequiresTab = Boolean(ambientTargetField);
  const rawParamTabId = nonEmptyString(params?.tabId);
  const callAutohealHint = {
    tabId: rawParamTabId && rawParamTabId.toLowerCase() !== 'auto' ? rawParamTabId : undefined,
    projectId: nonEmptyString(params?.projectId),
    requireTab: callRequiresTab,
  };
  let bootstrap = getBootstrap();
  if (!bootstrap || !bootstrap.secret) {
    try {
      await autohealSession(callAutohealHint);
    } catch (err) {
      process.stderr.write(`[AntiFan MCP] Autoheal failed: ${err.message}\n`);
    }
    bootstrap = getBootstrap();
    if (!bootstrap || !bootstrap.secret) {
      const noGrantCause = `AntiFan Desktop Bridge did not grant access — ${lastAutohealFailure || 'no candidate answered'}`;
      recordClientFailure('MCP_BRIDGE_OFFLINE', noGrantCause);
      process.stderr.write(`MCP_BRIDGE_OFFLINE: ${noGrantCause}\n`);
      const restartHints = restartWindowHints();
      const contextFailure = transportError('MCP_CONTEXT_REQUIRED', JSON.stringify({
        code: 'MCP_CONTEXT_REQUIRED',
        message: `OMP MCP proxy requires an authoritative Main bootstrap; ${noGrantCause}`,
        details: { autohealCause: lastAutohealFailure || 'no candidate answered', transmitted: false, ...(restartHints ? { waitedMs: restartHints.waitedMs } : {}) },
        ...(restartHints ? { retryable: true, retryAfterMs: restartHints.retryAfterMs } : {}),
      }));
      applyRetryHints(contextFailure, restartHints || {});
      throw contextFailure;
    }
  }
  if (callRequiresTab && bootstrap.tabProvisionDeferred === true && !resolveBoundTabId(bootstrap.tabId)) {
    bootstrap = await ensureBoundTabOnLiveSession(bootstrap, callAutohealHint);
  }

  const mapped = CAPABILITY_MAP[method] || method;
  // One ceiling for every capability: the server's own budget is the bound, and
  // it is the server that answers first (see DEFAULT_CLIENT_TIMEOUT_MS).
  const timeoutMs = DEFAULT_CLIENT_TIMEOUT_MS;
  // Invocation identity is minted ONCE per logical call, outside the retryable
  // dispatch function: an eligible transport retry resends the same
  // requestId/idempotencyKey and therefore joins the original ledger entry
  // instead of minting a new invocation. A retarget retry is not a transport
  // retry — see the catch below — so it re-mints instead of joining.
  let identity = resolveInvocationIdentity(callerRequestId, params);
  // Transport-only arguments are consumed here and never forwarded to the
  // capability. The remaining params are frozen for the life of the invocation so
  // a retry stays digest-identical to the original (the ledger joins on digest).
  const effectiveParams = { ...params };
  delete effectiveParams.idempotencyKey;
  delete effectiveParams.requestId;
  delete effectiveParams.callerRequestId;
  const boundTabId = resolveBoundTabId(bootstrap.tabId);
  // The advertised schema is a promise published by THIS surface, enforced at
  // invoke head (before bridge or local dispatch). `0`, `false` and non-empty
  // strings are real values; only absent, null and blank count as omitted.
  // Reaching here means every required field is genuinely present, so the
  // convenience default below can only ever apply to a tool whose schema keeps
  // the field optional. The default is opt-in per advertised row: only a
  // capability that declares an ambient target field (row element 5) receives
  // the bound tab. A field that predicates over stored records instead of
  // naming the tab to act on — anti.verification.list's tabId filter — declares
  // no ambient field, so an omitted value stays omitted and the call is
  // dispatched unscoped.
  const ambientTargetSuppliedByCaller = Boolean(ambientTargetField && effectiveParams[ambientTargetField]);
  if (ambientTargetField && !effectiveParams[ambientTargetField] && boundTabId) {
    effectiveParams[ambientTargetField] = boundTabId;
  }
  let injectedAmbientTabId = ambientTargetField && !ambientTargetSuppliedByCaller && typeof effectiveParams[ambientTargetField] === 'string'
    ? effectiveParams[ambientTargetField]
    : null;
  if (mapped === 'artifact.read') {
    const rawLimit = typeof params.limit === 'number' && params.limit > 0 ? params.limit : 32768;
    effectiveParams.limit = Math.min(rawLimit, 32768); // Bounded chunk size: <= 32 KiB per frame
  }
  if (
    (mapped === 'theme.style_override' || mapped === 'anti.theme.style_override' || method === 'theme.style_override' || method === 'anti.theme.style_override') &&
    (effectiveParams.operation === 'remove' || effectiveParams.operation === 'revert')
  ) {
    effectiveParams.operation = 'clear';
  }
  let everTransmitted = false;
  let lastTransmittedAttachmentId = null;
  const sendDispatch = async (currentBoot) => {
    let ws;
    try {
      ws = await ensureDispatchSocket(currentBoot, callAutohealHint);
    } catch (err) {
      // This rejection object may be shared by every invoke awaiting the same
      // dispatchConnecting — stamp a copy, never mutate the shared error, so
      // each caller carries ITS OWN signedAttachmentId into diagnostics.
      const connectFailure = transportError(err.code || 'CONNECTION_ERROR', String((err && err.message) || err), { ...(err && err.details), transmitted: false, signedAttachmentId: currentBoot.attachmentId });
      applyRetryHints(connectFailure, readRetryHints(err));
      throw connectFailure;
    }
    // ensureDispatchSocket may have autohealed: it replaces dynamicBootstrap with
    // the healed authority while `currentBoot` still names the stale one. Sign the
    // envelope with the live bootstrap or the dispatch carries a dead secret.
    const liveBoot = getBootstrap();
    let boot = liveBoot && liveBoot.secret ? liveBoot : currentBoot;
    if (callRequiresTab && boot.tabProvisionDeferred === true && !resolveBoundTabId(boot.tabId)) {
      boot = await ensureBoundTabOnLiveSession(boot, callAutohealHint);
    }
    if (everTransmitted && boot.attachmentId !== lastTransmittedAttachmentId && !isReplaySafeAcrossAttachment(method, mapped)) {
      throw transportError('EXECUTION_UNCERTAIN', JSON.stringify({
        code: 'EXECUTION_UNCERTAIN',
        message: 'The call may have executed before authority changed. Refused to replay under another attachment; inspect the result before deliberately reissuing it.',
        details: { method: mapped, idempotencyKey: identity.idempotencyKey },
      }));
    }
    const gainedDeferredTab = Boolean(currentBoot.tabProvisionDeferred && !boot.tabProvisionDeferred && !injectedAmbientTabId);
    if (!everTransmitted && (boot.attachmentId !== currentBoot.attachmentId || gainedDeferredTab) && ambientTargetField && !ambientTargetSuppliedByCaller) {
      const target = resolveBoundTabId(boot.tabId);
      if (target) effectiveParams[ambientTargetField] = target;
      else delete effectiveParams[ambientTargetField];
      injectedAmbientTabId = target || null;
      identity = resolveInvocationIdentity(undefined, {});
    }
    const id = getCrypto().randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingDispatchCalls.delete(id);
        // Client budget exhaustion is an operation outcome, not a transport
        // fault: never reconnect and never replay. The server still owns the
        // invocation; a late response is discarded by the unknown-id guard in
        // wireDispatchSocket and leaves the socket usable.
        reject(transportError('TIMEOUT', JSON.stringify({ code: 'TIMEOUT', message: `AntiFan RPC timed out: ${mapped}` })));
      }, timeoutMs);

      pendingDispatchCalls.set(id, {
        ws,
        method,
        capability: mapped,
        transmitted: false,
        signedAttachmentId: boot.attachmentId,
        requestId: identity.requestId,
        idempotencyKey: identity.idempotencyKey,
        resolve: (data, resolveMeta) => {
          const targetTabId =
            (data && typeof data === 'object' && typeof data.tabId === 'string' && data.tabId) ||
            (data && typeof data === 'object' && data.target && typeof data.target.tabId === 'string' && data.target.tabId) ||
            effectiveParams.tabId;
          if (
            (mapped === 'browser.switch-tab' || mapped === 'browser.rebind-target' || mapped === 'browser.set-automation-target') &&
            typeof targetTabId === 'string' && targetTabId.length > 0
          ) {
            recordBoundTab(targetTabId);
            if (dynamicBootstrap) {
              dynamicBootstrap.tabId = targetTabId;
              dynamicBootstrap.tabProvisionDeferred = false;
            }
          } else if (mapped === 'browser.open-tab' && data && typeof data === 'object' && typeof data.tabId === 'string' && effectiveParams.bind !== false) {
            // The session adopts the tab it opens, so the new tab becomes the target an
            // omitted-tabId call rides - the same rotation the authority performs. `bind:false`
            // opens the tab without that hand-over, so the default must stay where it was.
            recordBoundTab(data.tabId);
            if (dynamicBootstrap) {
              dynamicBootstrap.tabId = data.tabId;
              dynamicBootstrap.tabProvisionDeferred = false;
            }
          } else if (mapped === 'browser.close-tab' && data && typeof data === 'object' && data.closed === true) {
            // Closing a tab moves the session when the closed tab was the one the client
            // was defaulting to: the port hands back the replacement it adopted
            // (`failoverTabId`) and the authority has already rotated to it. Without this
            // the default keeps naming a dead tab, and every later call that omits tabId
            // is refused as an unknown target. A close with no replacement clears the
            // default instead of fabricating one, so the next call rides the authority.
            // The comparison re-resolves the default at response time rather than reusing
            // the invoke-head snapshot: a switch/rebind/open that settled while this close
            // was in flight already recorded a newer decision, and replaying this close's
            // failover over it would resurrect a stale binding.
            const closedTabId = typeof data.tabId === 'string' ? data.tabId : '';
            if (closedTabId && closedTabId === resolveBoundTabId(boot.tabId)) {
              recordBoundTab(data.failoverTabId);
              if (dynamicBootstrap) {
                const nextFailover = nonEmptyString(data.failoverTabId);
                if (nextFailover) dynamicBootstrap.tabId = nextFailover;
                else delete dynamicBootstrap.tabId;
              }
            }
          }
          if (resolveMeta && resolveMeta.bindingChanged && invokeMeta) invokeMeta.bindingChanged = resolveMeta.bindingChanged;
          resolve(data);
        },
        reject,
        timer,
      });

      try {
        // A socket that is no longer open or missed its pong deadline drops the frame without
        // raising: sending would record a transmission that never happened. Refuse here so the
        // frame is known to be unsent.
        if (ws.readyState !== WS_OPEN || isDispatchSocketStaleHalfOpen(ws)) {
          stopDispatchPing(ws);
          if (dispatchWs === ws) dispatchWs = null;
          try { ws.terminate ? ws.terminate() : ws.close(); } catch {}
          throw transportError('CONNECTION_ERROR', `Dispatch WebSocket is not live (readyState=${ws.readyState})`, { socketNotOpen: true, socket: ws });
        }
        ws.send(JSON.stringify({
          id,
          method: 'antifan.capability.dispatch',
          params: {
            name: mapped,
            params: effectiveParams,
            requestId: identity.requestId,
            idempotencyKey: identity.idempotencyKey,
            attachmentId: boot.attachmentId,
            attachmentSecret: boot.secret,
            authorityRevision: currentAuthorityRevision || boot.authorityRevision,
            attachmentClaims: {
              attachmentSecret: boot.secret,
              attachmentId: boot.attachmentId,
              authorityRevision: currentAuthorityRevision || boot.authorityRevision,
              runId: boot.runId,
              attemptId: boot.attemptId,
              projectId: boot.projectId,
              workspaceId: boot.workspaceId,
              ownerPid: boot.ownerPid,
            },
          },
        }));
        everTransmitted = true;
        lastTransmittedAttachmentId = boot.attachmentId;
        const entry = pendingDispatchCalls.get(id);
        if (entry) entry.transmitted = true;
      } catch (err) {
        clearTimeout(timer);
        pendingDispatchCalls.delete(id);
        reject(transportError('CONNECTION_ERROR', String(err.message || err), { ...(err && err.details), transmitted: false, signedAttachmentId: boot.attachmentId }));
      }
    });
  };

  let healedOnce = false;
  let staleRefreshes = 0;
  let quickRetried = false;
  let retargetedOnce = false;
  let rebindAttempted = false;
  let currentBoot = bootstrap;
  let previousFailure = null;
  // A caller that names a tab other than the bound one is making an explicit
  // same-project retarget request; the proxy performs it as a real
  // browser.rebind-target call (CAS lease rotation, server-side scope check)
  // instead of forcing the agent to issue it by hand. Nothing is widened: a tab
  // outside the session's project still refuses (PROJECT_MISMATCH surfaces
  // unchanged), and it never applies to the rebind/switch tools themselves.
  const explicitRequestedTabId = ambientTargetSuppliedByCaller ? effectiveParams[ambientTargetField] : null;
  const autoRebindEligible = Boolean(
    explicitRequestedTabId && typeof explicitRequestedTabId === 'string'
    && mapped !== 'browser.rebind-target' && mapped !== 'browser.switch-tab' && mapped !== 'browser.set-automation-target'
  );
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await sendDispatch(currentBoot);
    } catch (err) {
      const liveTarget = retargetableAmbientTabId(err, injectedAmbientTabId, ambientTargetField);
      if (liveTarget && !retargetedOnce && attempt < 2) {
        retargetedOnce = true;
        recordBoundTab(liveTarget);
        effectiveParams[ambientTargetField] = liveTarget;
        injectedAmbientTabId = liveTarget;
        identity = resolveInvocationIdentity(undefined, {});
        continue;
      }
      if (
        autoRebindEligible && !rebindAttempted && attempt < 2
        && err && err.code === 'TARGET_MISMATCH'
      ) {
        rebindAttempted = true;
        // The rebind runs through invoke so policy, ledger and bound-tab recording
        // apply; its own refusal (PROJECT_MISMATCH, TARGET_STALE, ...) wins over
        // the original mismatch because it names the real boundary. The one
        // exception is a tab the host recorded as closed: the original says so.
        try {
          await invoke('anti.browser.rebind_target', { tabId: explicitRequestedTabId });
        } catch (rebindErr) {
          throw refusalNamesClosedTab(err) ? err : rebindErr;
        }
        everTransmitted = false;
        lastTransmittedAttachmentId = null;
        identity = resolveInvocationIdentity(undefined, {});
        continue;
      }
      const autoBindCandidate = autoBindCandidateOf(err);
      if (
        autoBindCandidate && !rebindAttempted && attempt < 2
        && mapped !== 'browser.rebind-target' && mapped !== 'browser.switch-tab' && mapped !== 'browser.set-automation-target'
      ) {
        rebindAttempted = true;
        await invoke('anti.browser.rebind_target', { tabId: autoBindCandidate });
        if (ambientTargetField && !ambientTargetSuppliedByCaller) {
          effectiveParams[ambientTargetField] = autoBindCandidate;
          injectedAmbientTabId = autoBindCandidate;
        }
        everTransmitted = false;
        lastTransmittedAttachmentId = null;
        identity = resolveInvocationIdentity(undefined, {});
        continue;
      }
      // The host refuses a stale revision before it claims the invocation, so resending is safe even
      // for a mutation. Re-reading the revision from the same attachment needs no pairing code; two
      // rotations in a row are tolerated, a third is a real failure.
      if (err && err.code === 'REVISION_STALE' && staleRefreshes < 2 && attempt < 2) {
        staleRefreshes += 1;
        previousFailure = { code: 'REVISION_STALE', refresh: staleRefreshes, ...(previousFailure ? { earlier: previousFailure } : {}) };
        const refreshed = await tryReuseLiveAttachment(currentBootCandidate());
        if (refreshed) {
          currentBoot = refreshed;
          continue;
        }
      }
      if (!quickRetried && attempt < 2 && isQuickRetryClose(err)) {
        quickRetried = true;
        previousFailure = { code: err.code, closeCode: err.details?.closeCode, transmitted: false, signedAttachmentId: err.details?.signedAttachmentId, quickRetry: true };
        const closedSocket = err.details?.socket;
        if (closedSocket) {
          if (dispatchWs === closedSocket) dispatchWs = null;
          try { closedSocket.close(); } catch {}
        }
        await sleep(QUICK_RETRY_DELAY_MS);
        continue;
      }
      if (!isRetryableTransportError(err) || healedOnce || attempt === 2) {
        if (refusalOfThisCall() && isDefinitiveCloseError(err)) throw definitiveRefusalError(previousFailure);
        const extra = {};
        if (previousFailure) extra.previousFailure = previousFailure;
        if (isRetryableTransportError(err) && (healedOnce || err.code === 'CONNECTION_FAILED') && lastAutohealFailures.length > 0) {
          extra.autohealCause = composeAutohealCause();
          extra.autohealCandidates = lastAutohealFailures.slice();
        }
        // The call is refused AFTER a restart window ran out: say whether the frame ever left and
        // when it is worth calling again, so the caller never has to guess from the prose.
        if (err && err.code === 'CONNECTION_FAILED' && err.details && typeof err.details.waitedMs === 'number') {
          extra.transmitted = everTransmitted;
          extra.waitedMs = err.details.waitedMs;
          extra.retryAfterMs = err.details.retryAfterMs;
        }
        attachDiagnosticDetails(err, extra);
        if (annotateCatalogueMiss(err, method, mapped)) void probeCatalogueOnce();
        throw err;
      }
      healedOnce = true;
      previousFailure = { code: err.code, closeCode: err.details?.closeCode, transmitted: err.details?.transmitted, signedAttachmentId: err.details?.signedAttachmentId };
      process.stderr.write(`[AntiFan MCP] Connection or auth issue detected (${String(err.message || err)}). Autohealing...\n`);
      const failedSocket = err.details?.socket;
      if (failedSocket) {
        if (dispatchWs === failedSocket) dispatchWs = null;
        try { failedSocket.close(); } catch {}
      }
      const healed = await autohealSession(err.code === 'ATTACHMENT_STALE'
        ? { ...callAutohealHint, skipReuse: true, tabId: callAutohealHint.tabId || injectedAmbientTabId }
        : callAutohealHint);
      if (!healed || !healed.secret) {
        if (refusalOfThisCall()) throw definitiveRefusalError(previousFailure);
        continue;
      }
      currentBoot = healed;
      const transmitted = err.details?.transmitted;
      if (transmitted === false) {
        let changed = false;
        if (ambientTargetField && !ambientTargetSuppliedByCaller) {
          const target = resolveBoundTabId(healed.tabId);
          // Remint identity only when the ambient target actually moved: same
          // target means byte-identical params, and keeping the existing
          // idempotencyKey preserves joinability across the recovery.
          if (target !== injectedAmbientTabId) {
            if (target) effectiveParams[ambientTargetField] = target;
            else delete effectiveParams[ambientTargetField];
            injectedAmbientTabId = target || null;
            identity = resolveInvocationIdentity(undefined, {});
          }
        }
      } else if (healed.attachmentId !== err.details?.signedAttachmentId && !isReplaySafeAcrossAttachment(method, mapped)) {
        throw transportError('EXECUTION_UNCERTAIN', JSON.stringify({
          code: 'EXECUTION_UNCERTAIN',
          message: 'The call may have executed before the connection died. Refused to replay under a recovered attachment; inspect the result before deliberately reissuing it.',
          details: { method: mapped, idempotencyKey: identity.idempotencyKey },
        }));
      }
    }
  }
  // Unreachable today (attempt===2 forces the throw branch above); guards any
  // future continue-path from silently resolving a tool call to undefined.
  throw transportError('CONNECTION_ERROR', JSON.stringify({ code: 'CONNECTION_ERROR', message: `AntiFan RPC exhausted retries: ${mapped}` }));
}

// ─── Dedicated Isolated Heartbeat Channel ────────────────────────────────────
let heartbeatTimer = null;
let heartbeatWs = null;
let heartbeatBusy = false;
let heartbeatFailureLogged = false;
let heartbeatReconnectTimer = null;
let heartbeatPendingTimer = null;

function clearHeartbeatPending() {
  if (heartbeatPendingTimer) {
    clearTimeout(heartbeatPendingTimer);
    heartbeatPendingTimer = null;
  }
}

function stopHeartbeat() {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
  if (heartbeatReconnectTimer) {
    clearTimeout(heartbeatReconnectTimer);
    heartbeatReconnectTimer = null;
  }
  clearHeartbeatPending();
  if (heartbeatWs) {
    try { heartbeatWs.close(); } catch {}
    heartbeatWs = null;
  }
  heartbeatBusy = false;
}

function heartbeatUrl(bootstrap) {
  return `ws://127.0.0.1:${bootstrap.port}`;
}

function scheduleHeartbeatReconnect(bootstrap) {
  if (heartbeatTimer === null || heartbeatReconnectTimer) return;
  heartbeatReconnectTimer = setTimeout(() => {
    heartbeatReconnectTimer = null;
    if (heartbeatTimer === null) return;
    if (!heartbeatWs && !heartbeatBusy) {
      ensureHeartbeatSocket(bootstrap, (ws) => renewBinding(bootstrap, ws));
    }
  }, 5000);
  heartbeatReconnectTimer.unref?.();
}

function isHeavyRpcName(name) {
  if (typeof name !== 'string' || !name) return false;
  return (
    name.includes('full_page') ||
    name.includes('fullpage') ||
    name.includes('qa_validate') ||
    name.includes('visual.compare') ||
    name.includes('layout.compare_candidates') ||
    name.includes('cockpit_scan') ||
    name.includes('batch_matrix') ||
    name.includes('perf.lighthouse') ||
    name === 'terminal.wait' ||
    name.includes('browser.navigate') ||
    name.includes('browser.reload') ||
    name.includes('browser.evaluate') ||
    name === 'browser.eval' ||
    name.includes('screenshot.viewport') ||
    name === 'browser.screenshot'
  );
}

function hasHeavyInFlightRpc() {
  for (const entry of pendingDispatchCalls.values()) {
    if (entry && (isHeavyRpcName(entry.capability) || isHeavyRpcName(entry.method))) {
      return true;
    }
  }
  return false;
}

function renewBinding(bootstrap, ws) {
  if (!bootstrap || !bootstrap.secret || !bootstrap.attachmentId || !ws) return;
  if (ws.readyState !== WS_OPEN) return;
  heartbeatBusy = true;
  clearHeartbeatPending();
  const pendingTimeoutMs = Math.max(Number(process.env.ANTIFAN_HEARTBEAT_PENDING_MS) || 5_000, 50);
  const heavyGraceMs = Math.max(Number(process.env.ANTIFAN_HEARTBEAT_HEAVY_GRACE_MS) || 30_000, 100);
  const startedAt = Date.now();
  const armPendingClose = (delayMs) => {
    clearHeartbeatPending();
    heartbeatPendingTimer = setTimeout(() => {
      heartbeatPendingTimer = null;
      if (!heartbeatBusy || heartbeatWs !== ws) return;
      const elapsed = Date.now() - startedAt;
      if (hasHeavyInFlightRpc() && elapsed < heavyGraceMs) {
        armPendingClose(Math.min(pendingTimeoutMs, heavyGraceMs - elapsed));
        return;
      }
      try { ws.close(); } catch {}
    }, delayMs);
    heartbeatPendingTimer.unref?.();
  };
  armPendingClose(pendingTimeoutMs);
  try {
    ws.send(JSON.stringify({
      id: 'hb',
      method: 'antifan.cli.renewSession',
      params: {
        attachmentId: bootstrap.attachmentId,
        secret: bootstrap.secret,
        ownerPid: bootstrap.ownerPid,
        extensionMs: 7_200_000,
      },
    }));
  } catch (sendErr) {
    process.stderr.write(`[antifan-omp] heartbeat send failed: ${sendErr.message}\n`);
    clearHeartbeatPending();
    heartbeatBusy = false;
    try { ws.close(); } catch {}
  }
}

function ensureHeartbeatSocket(bootstrap, onOpen) {
  if (heartbeatWs) {
    if (onOpen && heartbeatWs.readyState === WS_OPEN) onOpen(heartbeatWs);
    return heartbeatWs;
  }
  if (!bootstrap || !bootstrap.secret || !bootstrap.attachmentId) return null;
  const authHeaders = {};
  if (bootstrap.secret) {
    authHeaders['X-Antifan-Attachment-Secret'] = bootstrap.secret;
    authHeaders['Authorization'] = `Bearer ${bootstrap.secret}`;
  }
  if (bootstrap.token && !authHeaders['Authorization']) {
    authHeaders['Authorization'] = `Bearer ${bootstrap.token}`;
  }
  let ws;
  try {
    ws = new (getWebSocket())(heartbeatUrl(bootstrap), { headers: authHeaders });
  } catch {
    return null;
  }
  heartbeatWs = ws;
  ws.on('message', (raw) => {
    let response;
    try {
      response = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (response.id !== 'hb') return;
    clearHeartbeatPending();
    heartbeatFailureLogged = false;
    heartbeatBusy = false;
    if (!response.success) {
      process.stderr.write(`[antifan-omp] heartbeat renew failed: ${typeof response.error === 'string' ? response.error : JSON.stringify(response.error || {})}\n`);
    }
  });
  ws.once('error', (err) => {
    if (!heartbeatFailureLogged) {
      heartbeatFailureLogged = true;
      process.stderr.write(`[antifan-omp] heartbeat error: ${err.message}\n`);
    }
  });
  ws.once('close', (code) => {
    clearHeartbeatPending();
    const wasCurrent = heartbeatWs === ws;
    if (wasCurrent) heartbeatWs = null;
    heartbeatBusy = false;
    // 4001/4003 is the bridge refusing this held secret, not a dropped link:
    // redialing with the same secret can only be refused again, so stop instead
    // of refusing forever every 5 s. The next tool call hits the same refusal
    // on its dispatch socket and autoheals, which restarts the heartbeat.
    if (code === 4001 || code === 4003) {
      if (wasCurrent && heartbeatTimer !== null) {
        process.stderr.write(`[antifan-omp] heartbeat stopped: bridge refused the held attachment secret (close ${code}); the next tool call re-establishes authority\n`);
        stopHeartbeat();
      }
      return;
    }
    if (heartbeatTimer !== null) scheduleHeartbeatReconnect(bootstrap);
  });
  if (onOpen) ws.once('open', () => { if (heartbeatWs === ws) onOpen(ws); });
  return ws;
}

function startHeartbeat(bootstrap) {
  if (!bootstrap || !bootstrap.secret || !bootstrap.attachmentId) return;
  stopHeartbeat(); // idempotent re-bind: never leave two intervals or a stale binding
  ensureHeartbeatSocket(bootstrap, (ws) => renewBinding(bootstrap, ws));
  const heartbeatIntervalMs = Math.max(Number(process.env.ANTIFAN_HEARTBEAT_MS) || 30_000, 50);
  heartbeatTimer = setInterval(() => {
    if (heartbeatBusy) return;
    ensureHeartbeatSocket(bootstrap, (ws) => renewBinding(bootstrap, ws));
  }, heartbeatIntervalMs);
  heartbeatTimer.unref?.();
}

// ─── Lightweight JSON-RPC 2.0 MCP Server (Zero-SDK Critical Path) ──────────
// The proxy publishes raw JSON Schemas and enforces parameter contracts itself,
// so loading @modelcontextprotocol/sdk (+ zod/v4-mini + ajv, ~910 ms cold) was
// pure startup tax. Keep the exact Server / StdioServerTransport contract here.
const LATEST_PROTOCOL_VERSION = '2025-11-25';
const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze([
  LATEST_PROTOCOL_VERSION,
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
  '2024-10-07',
]);
const STDIO_MAX_BUFFER_SIZE = 10 * 1024 * 1024;

class LiteStdioTransport {
  constructor(stdin = process.stdin, stdout = process.stdout, options = {}) {
    this._stdin = stdin;
    this._stdout = stdout;
    this._maxBufferSize = options.maxBufferSize ?? STDIO_MAX_BUFFER_SIZE;
    this._started = false;
    this._buffer = null;
    this._framing = null;
    this.onmessage = null;
    this.onerror = null;
    this.onclose = null;
    this._ondata = (chunk) => {
      try {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
        const nextSize = (this._buffer ? this._buffer.length : 0) + buf.length;
        if (nextSize > this._maxBufferSize) {
          this._buffer = null;
          throw new Error(`ReadBuffer exceeded maximum size of ${this._maxBufferSize} bytes`);
        }
        this._buffer = this._buffer ? Buffer.concat([this._buffer, buf]) : buf;
        this._drainBuffer();
      } catch (err) {
        this.onerror?.(err);
        void this.close().catch(() => {});
      }
    };
    this._onerror = (err) => {
      this.onerror?.(err);
    };
  }

  async start() {
    if (this._started) {
      throw new Error('StdioServerTransport already started!');
    }
    this._started = true;
    this._stdin.on('data', this._ondata);
    this._stdin.on('error', this._onerror);
  }

  _drainBuffer() {
    while (this._buffer && this._buffer.length > 0) {
      let start = 0;
      while (
        start < this._buffer.length &&
        (this._buffer[start] === 0x0a || this._buffer[start] === 0x0d || this._buffer[start] === 0x20 || this._buffer[start] === 0x09)
      ) {
        start += 1;
      }
      if (start > 0) {
        this._buffer = this._buffer.subarray(start);
        if (this._buffer.length === 0) {
          this._buffer = null;
          break;
        }
      }

      if (this._buffer[0] !== 0x7b) {
        const headSample = this._buffer.subarray(0, Math.min(this._buffer.length, 64)).toString('ascii');
        if (/^(?:content-length|content-type):/i.test(headSample)) {
          let sepIdx = this._buffer.indexOf('\r\n\r\n');
          let sepLen = 4;
          if (sepIdx === -1) {
            sepIdx = this._buffer.indexOf('\n\n');
            sepLen = 2;
          }
          if (sepIdx === -1) break;
          const headerText = this._buffer.toString('ascii', 0, sepIdx);
          const match = /content-length:\s*(\d+)/i.exec(headerText);
          if (!match) {
            this._buffer = this._buffer.subarray(sepIdx + sepLen);
            this.onerror?.(new Error('Invalid Content-Length header'));
            continue;
          }
          const bodyLen = Number.parseInt(match[1], 10);
          const bodyStart = sepIdx + sepLen;
          if (this._buffer.length < bodyStart + bodyLen) break;
          const jsonText = this._buffer.toString('utf8', bodyStart, bodyStart + bodyLen);
          this._buffer = this._buffer.subarray(bodyStart + bodyLen);
          if (this._buffer.length === 0) this._buffer = null;
          this._framing = 'content-length';
          this._emitRaw(jsonText);
          continue;
        }
      }

      const nl = this._buffer.indexOf(0x0a);
      if (nl === -1) break;
      const line = this._buffer.toString('utf8', 0, nl).replace(/\r$/, '');
      this._buffer = this._buffer.subarray(nl + 1);
      if (this._buffer.length === 0) this._buffer = null;
      if (!line.trim()) continue;
      if (!this._framing) this._framing = 'newline';
      this._emitRaw(line);
    }
  }

  _emitRaw(rawText) {
    let message;
    try {
      message = JSON.parse(rawText);
    } catch (err) {
      this.onmessage?.({ __parseError: err instanceof Error ? err.message : String(err) });
      return;
    }
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      this.onmessage?.({ __invalidRequest: true });
      return;
    }
    this.onmessage?.(message);
  }

  async close() {
    this._stdin.off('data', this._ondata);
    this._stdin.off('error', this._onerror);
    if (this._stdin.listenerCount('data') === 0) {
      this._stdin.pause?.();
    }
    this._buffer = null;
    this.onclose?.();
  }

  send(message) {
    return new Promise((resolve) => {
      const payload = JSON.stringify(message);
      const wire = this._framing === 'content-length'
        ? `Content-Length: ${Buffer.byteLength(payload, 'utf8')}\r\n\r\n${payload}`
        : `${payload}\n`;
      if (this._stdout.write(wire)) {
        resolve();
      } else {
        this._stdout.once('drain', resolve);
      }
    });
  }
}

class LiteMcpServer {
  constructor(serverInfo, options = {}) {
    this._serverInfo = serverInfo || { name: 'antifan-omp', version: '1.0.0' };
    this._capabilities = options.capabilities ?? {};
    this._instructions = options.instructions;
    this._requestHandlers = new Map();
    this._notificationHandlers = new Map();
    this._clientCapabilities = undefined;
    this._clientVersion = undefined;
    this._protocolVersion = undefined;
    this._initialized = false;
    this.transport = null;
    this.oninitialized = null;
    this.onclose = null;
    this.onerror = null;
  }

  setRequestHandler(methodOrSchema, handler) {
    let method = typeof methodOrSchema === 'string' ? methodOrSchema : null;
    if (!method && methodOrSchema && typeof methodOrSchema === 'object') {
      const shape = methodOrSchema.shape || methodOrSchema._def?.shape;
      const resolvedShape = typeof shape === 'function' ? shape() : shape;
      const lit = resolvedShape?.method;
      method = lit?.value ?? lit?._def?.value ?? (Array.isArray(lit?._def?.values) ? lit._def.values[0] : null);
    }
    if (!method || typeof method !== 'string') {
      throw new Error('Request handler method must be a non-empty string');
    }
    this._requestHandlers.set(method, handler);
  }

  setNotificationHandler(method, handler) {
    if (typeof method === 'string' && method) {
      this._notificationHandlers.set(method, handler);
    }
  }

  getCapabilities() {
    return this._capabilities;
  }

  getClientCapabilities() {
    return this._clientCapabilities;
  }

  getClientVersion() {
    return this._clientVersion;
  }

  getProtocolVersion() {
    return this._protocolVersion;
  }

  isInitialized() {
    return this._initialized;
  }

  async sendNotification(method, params) {
    if (!this.transport || typeof method !== 'string' || !method) return false;
    await this._send({
      jsonrpc: '2.0',
      method,
      ...(params !== undefined ? { params } : {}),
    });
    return true;
  }

  async notifyToolsListChanged() {
    return this.sendNotification('notifications/tools/list_changed');
  }

  async connect(transport) {
    this.transport = transport;
    transport.onmessage = (message) => {
      void this._onMessage(message);
    };
    transport.onerror = (err) => {
      this.onerror?.(err);
    };
    transport.onclose = () => {
      this.onclose?.();
    };
    await transport.start();
  }

  async close() {
    if (this.transport) {
      const t = this.transport;
      this.transport = null;
      await t.close();
    }
  }

  async _send(payload) {
    if (!this.transport) return;
    try {
      await this.transport.send(payload);
    } catch (err) {
      this.onerror?.(err);
    }
  }

  async _onMessage(message) {
    if (!message || typeof message !== 'object') return;
    if (message.__parseError) {
      await this._send({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: `Parse error: ${message.__parseError}` },
      });
      return;
    }
    if (message.__invalidRequest || typeof message.method !== 'string') {
      if (message.id !== undefined && message.id !== null) {
        await this._send({
          jsonrpc: '2.0',
          id: message.id,
          error: { code: -32600, message: 'Invalid Request' },
        });
      }
      return;
    }

    const hasId = Object.prototype.hasOwnProperty.call(message, 'id') && message.id !== undefined;
    if (!hasId) {
      if (message.method === 'notifications/initialized') {
        this._initialized = true;
        try {
          await Promise.resolve(this.oninitialized?.());
        } catch (err) {
          this.onerror?.(err);
        }
        return;
      }
      const notifHandler = this._notificationHandlers.get(message.method);
      if (notifHandler) {
        try {
          await Promise.resolve(notifHandler(message));
        } catch (err) {
          this.onerror?.(err);
        }
      }
      return;
    }

    const id = message.id;
    const params = message.params && typeof message.params === 'object' ? message.params : {};
    try {
      const result = await this._dispatchRequest(message.method, params, id);
      await this._send({ jsonrpc: '2.0', id, result });
    } catch (err) {
      const code = typeof err?.rpcCode === 'number' ? err.rpcCode : -32603;
      const msg = err instanceof Error ? err.message : String(err);
      await this._send({ jsonrpc: '2.0', id, error: { code, message: msg } });
    }
  }

  async _dispatchRequest(method, params, requestId) {
    if (method === 'initialize') {
      const requestedVersion = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
      this._clientCapabilities = params.capabilities;
      this._clientVersion = params.clientInfo;
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requestedVersion)
        ? requestedVersion
        : LATEST_PROTOCOL_VERSION;
      this._protocolVersion = protocolVersion;
      return {
        protocolVersion,
        capabilities: this.getCapabilities(),
        serverInfo: this._serverInfo,
        ...(this._instructions ? { instructions: this._instructions } : {}),
      };
    }
    if (method === 'ping') return {};
    if (method === 'resources/list') return { resources: [] };
    if (method === 'resources/templates/list') return { resourceTemplates: [] };
    if (method === 'prompts/list') return { prompts: [] };

    const handler = this._requestHandlers.get(method);
    if (!handler) {
      const err = new Error(`Method not found: ${method}`);
      err.rpcCode = -32601;
      throw err;
    }
    if (method === 'tools/call') {
      if (typeof params.name !== 'string' || !params.name) {
        const err = new Error('Invalid tools/call request: missing tool name');
        err.rpcCode = -32602;
        throw err;
      }
    }
    return await Promise.resolve(handler({ method, params }, { requestId }));
  }
}

let server = null;

function createMcpServer() {
  const mcpServer = new LiteMcpServer({ name: 'antifan-omp', version: '1.0.0' }, { capabilities: { tools: { listChanged: true } } });
  mcpServer.setRequestHandler('tools/list', (req, extra) => listTools(req, extra, mcpServer));
  mcpServer.setRequestHandler('tools/call', (req, extra) => callTool(req, extra, mcpServer));
  return mcpServer;
}

// Some MCP clients render a tool whose input schema carries a top-level oneOf/anyOf as "args =
// unknown", hiding every argument. The alternative required-groups therefore never reach the
// advertised schema; they are stated in the description, and the server still validates them (the
// catalogue schema and invoke() keep the rule).
function argumentFormsNote(forms) {
  const groups = argumentForms(forms)
    .map((group) => (group && Array.isArray(group.required) ? group.required.join(' + ') : ''))
    .filter(Boolean);
  if (groups.length === 0) return '';
  return ` Provide ${Array.isArray(forms) ? 'exactly one' : 'at least one'} of: ${groups.join(' | ')}.`;
}

// Action capabilities report a step that did nothing in the result body (`clicked:false`,
// `success:false`) instead of throwing. Delivered as a plain success, the body is easy to skip and
// the agent carries on; the body stays intact and the result is flagged `isError`.
const ACTION_OUTCOME_FLAG = Object.freeze({
  'browser.agent-click': 'clicked',
  'browser.agent-type': 'typed',
  'browser.agent-scroll': 'scrolled',
  'browser.agent-hover': 'hovered',
  'browser.agent-move': 'moved',
  'browser.agent-highlight': 'highlighted',
  'browser.agent-clear': 'cleared',
  'browser.agent-sequence': 'success',
  'anti.agent.set_control': 'applied',
  'browser.agent-set-control': 'applied',
  'browser.sequence': 'success',
});

function actionOutcomeFailed(name, data) {
  const canonical = resolveCanonicalToolName(name);
  const flag = ACTION_OUTCOME_FLAG[CAPABILITY_MAP[canonical] || canonical];
  return Boolean(flag && data && typeof data === 'object' && data[flag] === false);
}

// The schema an agent host validates a call against is derived from the definition row, the
// alias table and the relaxation table below; the rows themselves stay in parity with the app
// catalogue. A relaxed schema only lets the call reach invoke(), whose own gates (required
// fields after aliasing, argument forms) and the capability stay the enforcement: a call that
// truly lacks a field still fails, with the short proxy error instead of the host's.
function joinDescription(base, note) {
  const head = typeof base === 'string' ? base.trim().replace(/\.$/, '') : '';
  return head ? head + '. ' + note : note;
}
// Drop the closed enum on a field; the legal values move into its description.
function openEnum(sep = ', ') {
  return (spec) => {
    const { enum: legal, ...rest } = spec;
    return { ...rest, description: joinDescription(spec.description, legal.join(sep)) };
  };
}
function relaxLocator(spec) {
  const { anyOf, description: _desc, ...rest } = spec;
  const properties = { ...rest.properties };
  for (const field of ['role', 'name', 'text']) {
    if (properties[field]) properties[field] = { ...properties[field], type: ['string', 'null'] };
  }
  return { ...rest, properties };
}
const getPublishRelaxations = lazy(() => {
  const waitFields = {
    condition: openEnum('|'),
    type: (spec) => {
      const { enum: _legal, ...rest } = spec;
      return rest;
    },
  };
  const table = {
    'terminal.write': {
      key: openEnum('|'),
      keys: (spec) => ({ ...spec, items: { type: 'string' }, description: joinDescription(spec.description, spec.items.enum.join('|')) }),
    },
    'anti.telemetry.record_fallback': {
      fallbackResult: openEnum(', '),
    },
    'anti.browser.navigate': { waitUntil: openEnum('|') },
    'browser.wait': waitFields,
    'anti.agent.file_upload': {
      filePaths: (spec) => ({
        anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
        ...(spec.description ? { description: spec.description } : {}),
      }),
    },
    'anti.agent.sequence': {
      actions: (spec) => spec,
      steps: () => ({ type: 'array', items: { type: 'object' } }),
    },
    'anti.inspect.console': { level: () => ({ type: ['number', 'string'] }) },
    'anti.inspect.responsive_matrix': {
      customBreakpoints: ({ description: _d, ...spec }) => ({ ...spec, items: { type: ['integer', 'object'] }, description: '{width,height,mobile,id,name}|int' }),
    },
  };
  for (const [name, , properties] of getDefinitions()) {
    if (properties && properties.locator) table[name] = { ...(table[name] || {}), locator: relaxLocator };
  }
  return Object.freeze(table);
});
// Some MCP hosts (such as Antigravity / Agy CLI) validate tool names against
// `^[a-zA-Z0-9_-]{1,64}$` and drop every dotted capability name at session start.
// Build a collision-free reverse lookup so underscored names can be published to
// those clients and mapped back to their canonical dotted names on tools/call.
const getSafeToolNames = lazy(() => {
  const map = new Map();
  for (const [name] of getDefinitions()) {
    const safe = name.replace(/\./g, '_');
    if (safe !== name && !map.has(safe)) map.set(safe, name);
  }
  // Common shortened spellings agents guess for file upload.
  if (!map.has('anti_file_upload')) map.set('anti_file_upload', 'anti.agent.file_upload');
  if (!map.has('anti.file_upload')) map.set('anti.file_upload', 'anti.agent.file_upload');
  return map;
});

const SAFE_TOOL_NAME_CLIENT_RE = /antigravity|jetski|gemini|codeium|windsurf|\bagy\b/i;

function resolveCanonicalToolName(name) {
  if (typeof name !== 'string') return name;
  const deprecated = resolveDeprecatedToolAlias(name);
  if (deprecated) return deprecated.canonical;
  return getSafeToolNames().get(name) || name;
}

function shouldUseSafeToolNames(targetServer = server) {
  const mode = String(process.env.ANTIFAN_MCP_TOOL_NAMING || '').trim().toLowerCase();
  if (mode === 'underscore' || mode === 'safe') return true;
  if (mode === 'dotted' || mode === 'canonical') return false;
  if (process.argv.includes('--safe-tool-names')) return true;
  const activeServer = targetServer || server;
  const clientName = activeServer && typeof activeServer.getClientVersion === 'function'
    ? activeServer.getClientVersion()?.name
    : undefined;
  return typeof clientName === 'string' && SAFE_TOOL_NAME_CLIENT_RE.test(clientName);
}

function publishedTool([name, description, properties, required, forms], useSafeNames = false) {
  const aliases = PARAMETER_ALIASES[name] || [];
  const relaxations = getPublishRelaxations()[name] || {};
  const published = { ...properties };
  for (const [field, relax] of Object.entries(relaxations)) {
    if (published[field]) published[field] = relax(published[field]);
  }
  const requiredFields = Array.isArray(required) ? required : [];
  const aliasedRequired = requiredFields.filter((field) => aliases.some(([, to]) => to === field));
  const publishedRequired = requiredFields.filter((field) => !aliasedRequired.includes(field));
  const requiredNote = aliasedRequired.length === 0
    ? ''
    : ' Required: ' + requiredFields.map((field) => {
      const names = aliases.filter(([, to]) => to === field).map(([from]) => from);
      return names.length > 0 ? field + ' (or ' + names.join(', ') + ')' : field;
    }).join(', ') + '.';
  const annotations = getToolAnnotations()[name];
  const baseDesc = typeof description === 'string' ? description.trim() : '';
  const extraNote = argumentFormsNote(forms) + requiredNote;
  const fullDesc = extraNote && baseDesc && !/[.!?]$/.test(baseDesc)
    ? `${baseDesc}.${extraNote}`
    : `${baseDesc}${extraNote}`;
  return {
    name: useSafeNames ? name.replace(/\./g, '_') : name,
    description: fullDesc,
    inputSchema: {
      type: 'object',
      properties: published,
      ...(publishedRequired.length > 0 ? { required: publishedRequired } : {}),
    },
    ...(annotations ? { annotations } : {}),
  };
}

async function listTools(_request, _extra, targetServer) {
  const allowedCaps = resolveAllowedCapabilities();
  const forbiddenCaps = resolveForbiddenCapabilities();
  const includeTerminalTools = hasAntiFanTerminalContext();
  const filteredDefs = getDefinitions().filter(([name]) => {
    if (!includeTerminalTools && isTerminalToolName(name)) return false;
    if (allowedCaps || forbiddenCaps) {
      return isCapabilityPermitted(name, allowedCaps, forbiddenCaps);
    }
    return true;
  });
  const useSafeNames = shouldUseSafeToolNames(targetServer);
  return {
    tools: filteredDefs.map((def) => publishedTool(def, useSafeNames)),
  };
}

// A page script returns whatever the page produced: a bare string, a number, null, an object. Passed
// through as-is, a string result is indistinguishable from a diagnostic message and `null` from an
// empty reply, so every evaluate-family result is delivered as one stable JSON envelope. Errors are
// never wrapped; they keep their own typed diagnostic.
const EVALUATE_ENVELOPE_TOOLS = new Set([
  'anti.browser.evaluate',
  'anti.inspect.eval',
  'browser.evaluate',
  'antifan_evaluate',
  'anti.browser.evaluate_frame',
]);

function isEvaluateTool(name) {
  const canonical = resolveCanonicalToolName(name);
  return EVALUATE_ENVELOPE_TOOLS.has(canonical) || EVALUATE_ENVELOPE_TOOLS.has(CAPABILITY_MAP[canonical]);
}

function evaluateValueType(value) {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  const type = typeof value;
  return type === 'string' || type === 'number' || type === 'boolean' ? type : 'object';
}

// The bridge reports three things about an evaluation next to the page's own value: the in-page
// serializer cut it (`truncated`, `truncatedReasons`), the tab never answered its render-surface
// probe (`surface.probeTimedOut`), or the caller's `timeoutMs` was clamped to the ceiling (`clamped`,
// `requestedTimeoutMs`, `timeoutMs`, `message`); and a script that moved the page has no value at all
// (`navigated`, `newUrl`, `scriptMayHaveRun`). Wrapped whole they would sit inside `value`, mixed with
// whatever object the script returned. They are recognised by their exact key set and value types, so
// a page object that only resembles them stays page data.
const BRIDGE_EVAL_CLAMP_KEYS = ['clamped', 'requestedTimeoutMs', 'timeoutMs', 'message'];
const BRIDGE_EVAL_FLAG_KEYS = new Set(['value', 'truncated', 'truncatedReasons', 'surface', ...BRIDGE_EVAL_CLAMP_KEYS]);
const NAVIGATED_EVAL_KEYS = new Set(['navigated', 'newUrl', 'scriptMayHaveRun']);

function isPlainRecord(data) {
  return Boolean(data) && typeof data === 'object' && !Array.isArray(data);
}

function isNavigatedEvalResult(data) {
  if (!isPlainRecord(data)) return false;
  if (!Object.keys(data).every((key) => NAVIGATED_EVAL_KEYS.has(key))) return false;
  return data.navigated === true && data.scriptMayHaveRun === true && (!('newUrl' in data) || typeof data.newUrl === 'string');
}

function isBridgeEvalFlags(data) {
  if (!isPlainRecord(data)) return false;
  const keys = Object.keys(data);
  if (!keys.every((key) => BRIDGE_EVAL_FLAG_KEYS.has(key))) return false;
  const hasSurface = 'surface' in data;
  const hasTruncated = 'truncated' in data || 'truncatedReasons' in data;
  const hasClamp = BRIDGE_EVAL_CLAMP_KEYS.some((key) => key in data);
  if (!hasSurface && !hasTruncated && !hasClamp) return false;
  if (hasClamp && !(data.clamped === true && Number.isFinite(data.requestedTimeoutMs) && Number.isFinite(data.timeoutMs) && typeof data.message === 'string')) return false;
  if (hasSurface) {
    const surface = data.surface;
    if (!isPlainRecord(surface) || Object.keys(surface).length !== 1 || surface.probeTimedOut !== true) return false;
  }
  if (hasTruncated && !(data.truncated === true && Array.isArray(data.truncatedReasons))) return false;
  return true;
}

function wrapEvaluateResult(data) {
  // A bridge that already answers in the envelope shape is not wrapped a second time.
  if (data && typeof data === 'object' && data.ok === true && 'value' in data && typeof data.valueType === 'string') return data;
  if (isNavigatedEvalResult(data)) return { ok: true, ...data };
  if (isBridgeEvalFlags(data)) {
    const { value, ...flags } = data;
    return { ok: true, value, valueType: evaluateValueType(value), ...flags };
  }
  return { ok: true, value: data, valueType: evaluateValueType(data) };
}

const STRUCTURED_CONTENT_MIN_PROTOCOL = '2025-06-18';
function supportsStructuredContent(protocolVersion) {
  return typeof protocolVersion === 'string' && protocolVersion >= STRUCTURED_CONTENT_MIN_PROTOCOL;
}
function resolveCallProtocolVersion(extra, targetServer) {
  if (extra && typeof extra.protocolVersion === 'string') return extra.protocolVersion;
  const active = targetServer || server;
  if (active && typeof active.getProtocolVersion === 'function') return active.getProtocolVersion();
  return undefined;
}
function attachStructuredContent(response, payload, protocolVersion) {
  if (supportsStructuredContent(protocolVersion) && isPlainRecord(payload)) {
    return { ...response, structuredContent: payload };
  }
  return response;
}

async function callTool(request, extra, targetServer) {
  const meta = {};
  const result = await runCallTool(request, extra, meta, targetServer);
  // The bridge moved this session's bound tab while serving the call. The change travels in the
  // result's `_meta` so the content stays exactly the one payload the capability produced: a
  // trailing text block made an otherwise valid JSON result unparseable for the caller.
  if (meta.bindingChanged && result && typeof result === 'object') {
    result._meta = { ...(result._meta && typeof result._meta === 'object' ? result._meta : {}), bindingChanged: meta.bindingChanged };
  }
  // The desktop restarted since the last pairing: the first call that succeeds afterwards says so.
  if (result && typeof result === 'object' && result.isError !== true) {
    const appRestartedAt = takeAppRestartedAt();
    if (appRestartedAt !== undefined) {
      result._meta = { ...(result._meta && typeof result._meta === 'object' ? result._meta : {}), appRestartedAt };
    }
  }
  return result;
}

async function runCallTool(request, extra, meta, targetServer) {
  try {
    let bootstrap = getBootstrap();
    const callerRequestId = extra && (typeof extra.requestId === 'string' || typeof extra.requestId === 'number')
      ? String(extra.requestId)
      : undefined;
    const protocolVersion = resolveCallProtocolVersion(extra, targetServer);
    const rawName = request.params.name;
    const canonicalName = resolveCanonicalToolName(rawName);
    const data = await invoke(rawName, request.params.arguments || {}, callerRequestId, meta);
    if (!bootstrap || !bootstrap.secret) {
      bootstrap = getBootstrap();
    }
    // Nonterminal pending-cleanup: the invocation still owns resources and has no
    // receipt yet. Surface it as a typed non-error result carrying the identity
    // required to join (re-issue with the same idempotencyKey).
    if (data && typeof data === 'object' && data._type === 'PENDING_CLEANUP') {
      return attachStructuredContent(
        { content: [{ type: 'text', text: JSON.stringify(data) }] },
        data,
        protocolVersion
      );
    }
    // For stat tools, directly return raw ArtifactRef metadata without hydration
    const isStat = canonicalName === 'anti.artifact.stat' ||
      canonicalName === 'artifact.stat' ||
      canonicalName === 'artifact_stat';
    if (isStat) {
      return attachStructuredContent(
        { content: [{ type: 'text', text: JSON.stringify(data) }] },
        data,
        protocolVersion
      );
    }
    if (isEvaluateTool(canonicalName)) {
      const wrapped = wrapEvaluateResult(data);
      return attachStructuredContent(
        { content: [{ type: 'text', text: JSON.stringify(wrapped) }] },
        wrapped,
        protocolVersion
      );
    }

    // Screenshot capabilities return an evidence envelope ({ok, artifactRef,
    // receipt, sha256, byteLength}); older builds returned the raw ArtifactRef.
    // Both shapes resolve through the same artifact fetch.
    const ref = data && typeof data === 'object' && data.artifactRef && typeof data.artifactRef === 'object'
      ? data.artifactRef
      : data;
    const isScreenshotCapability = canonicalName === 'anti.screenshot.viewport' ||
      canonicalName === 'antifan_screenshot' ||
      canonicalName === 'anti.screenshot.full_page' ||
      canonicalName === 'anti.screenshot.fullpage' ||
      canonicalName === 'antifan_screenshot_full_page';

    // Handle ArtifactRef resolution from ArtifactStore for content-fetching capabilities
    if (ref && typeof ref === 'object' && typeof ref.id === 'string' && ref.id.startsWith('artifact-')) {
      const isImage = isScreenshotCapability ||
        (typeof ref.mime === 'string' && ref.mime.startsWith('image/'));
      if (isImage) {
        const wantsInline = request.params?.arguments?.inline !== false;
        const metadata = imageArtifactMetadata(ref, data);
        const metadataText = JSON.stringify(metadata);

        if (!wantsInline) {
          return attachStructuredContent(
            {
              content: [
                {
                  type: 'text',
                  text: metadataText,
                },
              ],
            },
            metadata,
            protocolVersion
          );
        }

        const artifactPayload = await fetchArtifactBinary(bootstrap, ref.id);
        const imageResp = resolveImageArtifactResponse(ref, artifactPayload, metadataText);
        return imageResp.isError ? imageResp : attachStructuredContent(imageResp, metadata, protocolVersion);
      }

      // If text artifact exceeds 64 KiB, return ArtifactRef metadata to prevent stdio pipe saturation
      const byteSize = typeof ref.byteLength === 'number'
        ? ref.byteLength
        : (typeof ref.bytes === 'number' ? ref.bytes : (typeof data.byteLength === 'number' ? data.byteLength : null));
      if (byteSize !== null && byteSize >= 65536) {
        const refPayload = {
          _type: 'ArtifactRef',
          id: ref.id,
          byteLength: byteSize,
          sha256: ref.sha256 || data.sha256,
          mime: ref.mime || data.mime || 'text/plain',
          message: 'Large payload (>=64KB) preserved as ArtifactRef to prevent stdio buffer saturation. Read via artifact.read or HTTP endpoint.',
        };
        return attachStructuredContent(
          {
            content: [
              {
                type: 'text',
                text: JSON.stringify(refPayload),
              },
            ],
          },
          refPayload,
          protocolVersion
        );
      }

      // Small text artifact (<64KB): decode UTF-8 directly from raw Buffer (no base64 round-trip)
      const artifactPayload = await fetchArtifactBuffer(bootstrap, ref.id);
      if (artifactPayload.buffer.length >= 65536) {
        const refPayload = {
          _type: 'ArtifactRef',
          id: ref.id,
          byteLength: artifactPayload.buffer.length,
          sha256: ref.sha256 || data.sha256,
          mime: ref.mime || data.mime || 'text/plain',
          message: 'Large payload (>=64KB) preserved as ArtifactRef to prevent stdio buffer saturation. Read via artifact.read or HTTP endpoint.',
        };
        return attachStructuredContent(
          {
            content: [
              {
                type: 'text',
                text: JSON.stringify(refPayload),
              },
            ],
          },
          refPayload,
          protocolVersion
        );
      }
      const textContent = artifactPayload.buffer.toString('utf8');
      return { content: [{ type: 'text', text: textContent }] };
    }

    if (isScreenshotCapability) {
      throw new Error(JSON.stringify({ code: 'CAPABILITY_ERROR', message: 'Expected ArtifactRef metadata from screenshot capability' }));
    }

    const failed = actionOutcomeFailed(canonicalName, data);
    const response = {
      ...(failed ? { isError: true } : {}),
      content: [{ type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data) }],
    };
    return failed ? response : attachStructuredContent(response, data, protocolVersion);
  } catch (error) {
    return { isError: true, content: [{ type: 'text', text: failureText(error) }] };
  }
}

/**
 * What an image capture returns as text: the staged artifact (id, path, size, hash, mime) and, when
 * the call asked for `saveTo`, the workspace file the host wrote (`savedTo`), so the caller need not
 * list the folder to learn the save happened. `data` is the host envelope, `ref` its artifact ref.
 */
function imageArtifactMetadata(ref, data) {
  const envelope = data && typeof data === 'object' ? data : {};
  const artifactPath = ref.path || envelope.path;
  const byteSize = typeof ref.byteLength === 'number'
    ? ref.byteLength
    : (typeof ref.bytes === 'number' ? ref.bytes : (typeof envelope.byteLength === 'number' ? envelope.byteLength : undefined));
  const sha = ref.sha256 || envelope.sha256;
  const mimeType = (typeof ref.mime === 'string' && ref.mime) || (typeof envelope.mime === 'string' ? envelope.mime : 'image/png');
  return {
    _type: 'ArtifactRef',
    id: ref.id,
    ...(artifactPath ? { path: artifactPath } : {}),
    ...(byteSize !== undefined ? { byteLength: byteSize } : {}),
    ...(sha ? { sha256: sha } : {}),
    mime: mimeType,
    ...(typeof envelope.savedTo === 'string' && envelope.savedTo ? { savedTo: envelope.savedTo } : {}),
  };
}

function resolveImageArtifactResponse(data, artifactPayload, metadataText) {
  if (!artifactPayload || !artifactPayload.data || artifactPayload.data.length === 0) {
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: `Error: EMPTY_ARTIFACT: Image artifact payload is empty (0 bytes) for artifact '${data && data.id ? data.id : 'unknown'}'.`,
        },
      ],
    };
  }
  const detectedMime = artifactPayload.data.startsWith('/9j/')
    ? 'image/jpeg'
    : artifactPayload.data.startsWith('iVBORw0KGgo')
    ? 'image/png'
    : artifactPayload.data.startsWith('UklGR')
    ? 'image/webp'
    : (artifactPayload.mimeType || (data && data.mime) || 'image/png');
  const content = [];
  if (metadataText) {
    content.push({
      type: 'text',
      text: metadataText,
    });
  }
  content.push({
    type: 'image',
    data: artifactPayload.data,
    mimeType: detectedMime,
  });
  return { content };
}

let backgroundFallbackTimer = null;
function startBackgroundServices() {
  clearTimeout(backgroundFallbackTimer);
  backgroundFallbackTimer = null;
  // An earlier autoheal has already armed its own heartbeat and noted the
  // new bridge's birth. Never tear down that socket to start it a second time.
  if (dynamicBootstrap) return;
  startHeartbeat(getBootstrap());
  captureBridgeStartedAt();
}

if (require.main === module) {
  // Reader entry for the core.* proxy attempt store (Phase 5). It is a plain
  // CLI surface on this file — never an advertised MCP tool — so the stdio
  // server is not started for it:
  //   node scripts/antifan-omp-mcp.cjs --core-attempts [--json] [--dir <store>]
  // The store directory comes from --dir or ANTIFAN_PROXY_TELEMETRY_DIR only:
  // there is no repo-relative fallback, and an unavailable directory renders
  // UNMEASURED naming the mechanism instead of probing a guess.
  if (process.argv.includes('--core-attempts')) {
    const dirIndex = process.argv.indexOf('--dir');
    const dirArg = dirIndex !== -1 && process.argv[dirIndex + 1] ? process.argv[dirIndex + 1] : null;
    const storeReport = readCoreAttemptStore(dirArg || process.env[CORE_ATTEMPT_DIR_ENV]);
    if (process.argv.includes('--json')) {
      process.stdout.write(`${JSON.stringify(storeReport, null, 2)}\n`);
    } else {
      process.stdout.write(formatCoreAttemptReport(storeReport));
    }
    process.exit(0);
  }
  // Read the bootstrap channel BEFORE the MCP transport attaches to stdin: the transport would
  // otherwise consume a piped first line as a JSON-RPC frame.
  const bootstrap = rawBootstrapFromChannel();
  if (process.stdin.isTTY && !bootstrap) {
    const candidates = resolveBridgeCandidates();
    if (candidates.length === 0) {
      recordClientFailure('MCP_BRIDGE_OFFLINE', 'AntiFan Desktop Bridge is not running.');
      process.stderr.write('MCP_BRIDGE_OFFLINE: AntiFan Desktop Bridge is not running.\n');
      process.exit(1);
    }
  }
  server = createMcpServer();
  server.oninitialized = () => {
    schedulePrewarmCoreWorker();
  };
  // A pre-attached session must renew even without a tool call. A bare proxy
  // owns no lease: the first successful pairing starts its heartbeat instead.
  if (bootstrap || process.env.ANTIFAN_ATTACHMENT_SECRET) {
    backgroundFallbackTimer = setTimeout(startBackgroundServices, 40);
    backgroundFallbackTimer.unref?.();
  }
  // Registration stays deferred until the first tool call: an MCP client process may outlive
  // many projects, so pairing eagerly at start would attach the session to whichever project
  // happens to be active.
  server.connect(new LiteStdioTransport())
    .catch((error) => {
      stopHeartbeat();
      // Deliberately NOT journaled: a stdio transport-attach failure can happen
      // while the bridge is healthy, so a journal row here would report an
      // outage the bridge never had. The journal is scoped to bridge-state
      // failures only.
      process.stderr.write(`MCP_BRIDGE_OFFLINE: ${error}\n`);
      process.exit(1);
    });
}

module.exports = {
  resolveImageArtifactResponse,
  imageArtifactMetadata,
  fetchArtifactBuffer,
  fetchArtifactBinary,
  get HTTP_KEEP_ALIVE_AGENT() { return getHttpTransport().agent; },
  get HTTPS_KEEP_ALIVE_AGENT() {
    if (!httpsAgent) {
      const https = require('node:https');
      httpsAgent = new https.Agent(KEEP_ALIVE_OPTIONS);
    }
    return httpsAgent;
  },
  get definitions() { return getDefinitions(); },
  CAPABILITY_MAP,
  annotateCatalogueMiss,
  catalogueSkew,
  createCatalogueSkewReporter,
  createStaleAppReporter,
  autoBindCandidateOf,
  failureText,
  get CORE_DISPATCH() { return getCoreDispatch(); },
  invoke,
  normalizeParameterAliases,
  attachAliasApplied,
  invokeCore,
  DEFAULT_CLIENT_TIMEOUT_MS,
  isEvaluateTool,
  wrapEvaluateResult,
  isQuickRetryClose,
  definitiveRefusalCode,
  callTool,
  supportsStructuredContent,
  READ_SAFE_CAPABILITIES,
  IDEMPOTENT_REPLAY_CAPABILITIES,
  isReplaySafeAcrossAttachment,
  ambientTargetFieldFor,
  recordClientFailure,
  bridgeClientFailuresPath,
  listTools,
  setToolProfile,
  getActiveToolProfile,
  DEPRECATED_TOOL_ALIASES,
  resolveDeprecatedToolAlias,
  resolveCanonicalToolName,
  shouldUseSafeToolNames,
  hasAntiFanTerminalContext,
  isTerminalToolName,
  actionOutcomeFailed,
  argumentFormsNote,
  createMcpServer,
  LiteMcpServer,
  LiteStdioTransport,
  isHeavyRpcName,
  hasHeavyInFlightRpc,
  isDispatchSocketStaleHalfOpen,
  pendingDispatchCalls,
  wireDispatchSocket,
  stopDispatchPing,
  shouldPrewarmCoreWorker,
  schedulePrewarmCoreWorker,
  isEphemeralMemoryCoreDb,
  getCoreWorkerStateForTesting: () => ({
    alive: Boolean(coreWorker),
    pending: corePending.size,
    idleTimerArmed: Boolean(coreWorkerIdleTimer),
  }),
  resolveP0IdentityMode,
  resolveSessionGrant,
  resolveSessionGrantInfo,
  readDeclaredIdentityFromEnv,
  resolveCoreAuditDataRoot,
  peekBootstrapNonBlocking,
  flushCoreWriteAuditEvents,
  shutdown,
};

const coreAuditPath = require('node:path');

function normalizeCoreAuditDataRoot(rawRoot) {
  const resolved = coreAuditPath.resolve(rawRoot);
  return coreAuditPath.basename(resolved).toLowerCase() === 'control-plane-v2'
    ? coreAuditPath.dirname(resolved)
    : resolved;
}

function resolveCoreAuditDataRoot(env = process.env) {
  const envDataRoot = nonEmptyString(env?.ANTIFAN_DATA_ROOT);
  if (envDataRoot) return normalizeCoreAuditDataRoot(envDataRoot);
  const envConfigDir = nonEmptyString(env?.ANTIFAN_CONFIG_DIR);
  if (envConfigDir) return coreAuditPath.dirname(coreAuditPath.resolve(envConfigDir));

  const candidateConfigDirs = [
    coreAuditPath.join('E:', 'Work', '.antifan-data', 'config'),
    coreAuditPath.join('E:\\', 'Work', '.antifan-data', 'config'),
    coreAuditPath.join('E:', '.antifan-data', 'config'),
    coreAuditPath.join('D:', 'Work', '.antifan-data', 'config'),
    env?.APPDATA ? coreAuditPath.join(env.APPDATA, 'AntiFan', 'data', 'config') : null,
    env?.APPDATA ? coreAuditPath.join(env.APPDATA, 'antifan-browser-desktop', 'data', 'config') : null,
    env?.LOCALAPPDATA ? coreAuditPath.join(env.LOCALAPPDATA, 'antifan-data', 'config') : null,
  ].filter(Boolean);
  const bridgeNames = ['bridge-dev.json', 'bridge.json', 'antifan_bridge_dev.json', 'antifan_bridge.json'];
  for (const dir of candidateConfigDirs) {
    for (const fileName of bridgeNames) {
      try {
        if (fs.existsSync(coreAuditPath.join(dir, fileName))) {
          return coreAuditPath.dirname(coreAuditPath.resolve(dir));
        }
      } catch {}
    }
  }
  for (const dir of [
    coreAuditPath.join('E:', 'Work', '.antifan-data'),
    coreAuditPath.join('E:\\', 'Work', '.antifan-data'),
    coreAuditPath.join('E:', '.antifan-data'),
  ]) {
    try {
      if (fs.existsSync(dir)) return coreAuditPath.resolve(dir);
    } catch {}
  }
  const coreAuditOs = require('node:os');
  const appData = env?.APPDATA || (process.platform === 'win32' ? coreAuditPath.join(coreAuditOs.homedir(), 'AppData', 'Roaming') : coreAuditOs.homedir());
  return coreAuditPath.join(appData, 'AntiFan', 'data');
}

function coreWriteCanonicalJson(val) {
  if (val === null || typeof val !== 'object') return JSON.stringify(val);
  if (Array.isArray(val)) return `[${val.map((item) => coreWriteCanonicalJson(item)).join(',')}]`;
  const keys = Object.keys(val).filter((k) => val[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${coreWriteCanonicalJson(val[k])}`).join(',')}}`;
}

function coreWriteParamDigest(params) {
  try {
    return `sha256:${getCrypto().createHash('sha256').update(coreWriteCanonicalJson(params ?? {}), 'utf8').digest('hex')}`;
  } catch {
    return undefined;
  }
}

const CORE_AUDIT_SAFE_TARGET_KEYS = [
  'entryId', 'claimId', 'path', 'skillId', 'releaseId', 'regressionId',
  'kind', 'platform', 'task', 'taskType', 'practice', 'name', 'id',
  'fromNodeId', 'toNodeId', 'projectId', 'workspaceId', 'scope', 'status', 'version',
];

function redactCoreWriteTarget(params) {
  if (!params || typeof params !== 'object' || Array.isArray(params)) return undefined;
  const out = {};
  let count = 0;
  for (const key of CORE_AUDIT_SAFE_TARGET_KEYS) {
    const val = params[key];
    if (typeof val === 'string' && val.trim()) {
      out[key] = val.trim().slice(0, 120);
      count++;
    } else if (typeof val === 'number' && Number.isFinite(val)) {
      out[key] = val;
      count++;
    } else if (typeof val === 'boolean') {
      out[key] = val;
      count++;
    }
  }
  return count > 0 ? out : undefined;
}

const preparedCoreAuditDirs = new Set();
const pendingCoreAuditQueue = [];
let coreAuditDrainPromise = null;

async function ensureCoreAuditDirAsync(dir) {
  if (preparedCoreAuditDirs.has(dir)) return;
  await fs.promises.mkdir(dir, { recursive: true });
  if (preparedCoreAuditDirs.size >= 128) {
    preparedCoreAuditDirs.clear();
  }
  preparedCoreAuditDirs.add(dir);
}

async function drainCoreWriteAuditQueue() {
  while (pendingCoreAuditQueue.length > 0) {
    const first = pendingCoreAuditQueue[0];
    const batch = [pendingCoreAuditQueue.shift()];
    while (pendingCoreAuditQueue.length > 0 && pendingCoreAuditQueue[0].filePath === first.filePath) {
      batch.push(pendingCoreAuditQueue.shift());
    }
    const payload = batch.map((entry) => entry.line).join('');
    try {
      await ensureCoreAuditDirAsync(first.auditDir);
      try {
        await fs.promises.appendFile(first.filePath, payload, 'utf8');
      } catch (err) {
        if (err && err.code === 'ENOENT') {
          preparedCoreAuditDirs.delete(first.auditDir);
          await ensureCoreAuditDirAsync(first.auditDir);
          await fs.promises.appendFile(first.filePath, payload, 'utf8');
        } else {
          throw err;
        }
      }
    } catch {
      // Best-effort audit sink: never throw.
    } finally {
      for (const entry of batch) {
        entry.resolve();
      }
    }
  }
}

function scheduleCoreAuditDrain() {
  if (coreAuditDrainPromise) return;
  coreAuditDrainPromise = Promise.resolve()
    .then(() => drainCoreWriteAuditQueue())
    .finally(() => {
      coreAuditDrainPromise = null;
      if (pendingCoreAuditQueue.length > 0) {
        scheduleCoreAuditDrain();
      }
    });
}

function enqueueCoreWriteAuditEvent(event, env = process.env) {
  let auditDir;
  let filePath;
  let line;
  try {
    const dataRoot = resolveCoreAuditDataRoot(env);
    auditDir = coreAuditPath.join(dataRoot, 'control-plane-v2', 'audit');
    const datePart = typeof event?.ts === 'string' && /^\d{4}-\d{2}-\d{2}/.test(event.ts)
      ? event.ts.slice(0, 10)
      : new Date().toISOString().slice(0, 10);
    filePath = coreAuditPath.join(auditDir, `mcp-audit-${datePart}.jsonl`);
    line = `${JSON.stringify(event)}\n`;
  } catch {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    pendingCoreAuditQueue.push({ auditDir, filePath, line, resolve });
    scheduleCoreAuditDrain();
  });
}

async function flushCoreWriteAuditEvents() {
  while (coreAuditDrainPromise || pendingCoreAuditQueue.length > 0) {
    if (coreAuditDrainPromise) {
      await coreAuditDrainPromise;
    } else {
      await drainCoreWriteAuditQueue();
    }
  }
}

function effectiveCoreWriteGrant(grantInfo, boot) {
  const bootGrant = nonEmptyString(boot?.grant);
  if (bootGrant && (bootGrant in GRANT_RANKS) && (grantInfo.grant in GRANT_RANKS)) {
    return GRANT_RANKS[bootGrant] < GRANT_RANKS[grantInfo.grant] ? bootGrant : grantInfo.grant;
  }
  return grantInfo.grant;
}

function buildCoreWriteAuditEvent({ method, params, grant, boot, declared, outcome, wouldDeny, errorCode, durationMs }) {
  const projectId = nonEmptyString(boot?.projectId) || declared.declaredProjectId;
  const workspaceId = nonEmptyString(boot?.workspaceId) || declared.declaredWorkspaceId;
  const shopId = nonEmptyString(boot?.shopId) || declared.declaredShopId;
  const environment = nonEmptyString(boot?.environment) || declared.declaredEnvironment;
  const safeEnv = environment === 'dev' || environment === 'staging' || environment === 'production'
    ? environment
    : undefined;
  const paramDigest = coreWriteParamDigest(params);
  const redactedTarget = redactCoreWriteTarget(params);
  return {
    ts: new Date().toISOString(),
    kind: 'core-write',
    invocationId: `core-${getCrypto().randomUUID()}`,
    ...(nonEmptyString(boot?.attachmentId) ? { attachmentId: boot.attachmentId } : {}),
    actor: declared.actor,
    identity: {
      ...(projectId ? { projectId } : {}),
      ...(workspaceId ? { workspaceId } : {}),
      ...(shopId ? { shopId } : {}),
      ...(safeEnv ? { environment: safeEnv } : {}),
    },
    action: {
      capability: method,
      risk: 'write',
      grant,
      ...(paramDigest ? { paramDigest } : {}),
      ...(redactedTarget ? { redactedTarget } : {}),
    },
    approvalId: null,
    outcome,
    ...(wouldDeny ? { wouldDeny: true } : {}),
    errorCode: errorCode ?? null,
    durationMs,
  };
}

async function invokeCoreWriteWithP0Gate(method, params, startedAt) {
  const mode = resolveP0IdentityMode();
  const grantInfo = resolveSessionGrantInfo();
  const boot = peekBootstrapNonBlocking();
  const declared = readDeclaredIdentityFromEnv();
  const effectiveGrant = effectiveCoreWriteGrant(grantInfo, boot);
  const effectiveRank = GRANT_RANKS[effectiveGrant] || 0;
  const insufficientGrant = effectiveRank < GRANT_RANKS.write;
  const implicitExternalWarn = mode === 'warn' && grantInfo.defaultImplicitGrantWarn;
  const wouldBeDenied = insufficientGrant || implicitExternalWarn;

  if (mode === 'enforce' && insufficientGrant) {
    const message =
      `POLICY_DENIED: Core write capability '${method}' requires session grant >= 'write' (current grant='${effectiveGrant}'). ` +
      'Set ANTIFAN_SESSION_GRANT=write (or pass --grant=write) for agents authorized to mutate Super Core.';
    await enqueueCoreWriteAuditEvent(buildCoreWriteAuditEvent({
      method,
      params,
      grant: effectiveGrant,
      boot,
      declared,
      outcome: 'denied',
      wouldDeny: false,
      errorCode: 'POLICY_DENIED',
      durationMs: Date.now() - startedAt,
    }));
    throw new Error(JSON.stringify({
      code: 'POLICY_DENIED',
      message,
      details: { capability: method, capabilityRisk: 'write', sessionGrant: effectiveGrant, mode },
    }));
  }

  try {
    const value = await invokeCore(method, params);
    await enqueueCoreWriteAuditEvent(buildCoreWriteAuditEvent({
      method,
      params,
      grant: effectiveGrant,
      boot,
      declared,
      outcome: wouldBeDenied ? 'would-deny' : 'completed',
      wouldDeny: wouldBeDenied,
      errorCode: wouldBeDenied ? 'POLICY_DENIED' : null,
      durationMs: Date.now() - startedAt,
    }));
    return value;
  } catch (err) {
    await enqueueCoreWriteAuditEvent(buildCoreWriteAuditEvent({
      method,
      params,
      grant: effectiveGrant,
      boot,
      declared,
      outcome: 'failed',
      wouldDeny: wouldBeDenied,
      errorCode: coreAttemptDeriveErrorCode(err),
      durationMs: Date.now() - startedAt,
    }));
    throw err;
  }
}

function shutdown() {
  if (backgroundFallbackTimer) {
    clearTimeout(backgroundFallbackTimer);
    backgroundFallbackTimer = null;
  }
  stopHeartbeat();
  clearCoreWorkerIdleTimer();
  if (corePending.size > 0) {
    failCorePending(new Error(JSON.stringify({ code: 'SHUTDOWN', message: 'MCP server shutting down' })));
  }
  if (coreWorker) {
    try {
      if (typeof coreWorker.__closeGracefully === 'function') coreWorker.__closeGracefully();
      else void coreWorker.terminate();
    } catch {}
    coreWorker = null;
    coreWorkerDbPath = null;
  }
  if (dispatchWs) {
    const boot = getBootstrap();
    if (
      dispatchWs.readyState === WS_OPEN &&
      boot &&
      boot.attachmentId &&
      boot.secret &&
      boot.runId &&
      boot.attemptId &&
      (boot.sessionStarted === true || Boolean(nonEmptyString(boot.tabId)))
    ) {
      try {
        dispatchWs.send(JSON.stringify({
          id: `end-${getCrypto().randomUUID()}`,
          method: 'antifan.cli.endSession',
          params: {
            runId: boot.runId,
            attemptId: boot.attemptId,
            attachmentId: boot.attachmentId,
            secret: boot.secret,
            outcome: 'completed',
          },
        }));
      } catch {}
    }
    try { dispatchWs.close(); } catch {}
    dispatchWs = null;
  }
  for (const [, entry] of pendingDispatchCalls.entries()) {
    clearTimeout(entry.timer);
    entry.reject(new Error(JSON.stringify({ code: 'SHUTDOWN', message: 'MCP server shutting down' })));
  }
  pendingDispatchCalls.clear();
  if (server) {
    try { server.close(); } catch {}
  }
  try { httpTransport?.agent.destroy(); } catch {}
  try { httpsAgent?.destroy(); } catch {}
}

process.stdin.on('close', shutdown);
process.stdout.on('error', shutdown);
process.stderr.on('error', shutdown);
process.on('SIGINT', () => { shutdown(); process.exit(130); });
process.on('SIGTERM', () => { shutdown(); process.exit(143); });
