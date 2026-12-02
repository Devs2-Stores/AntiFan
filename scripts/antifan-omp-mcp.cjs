#!/usr/bin/env node
const crypto = require('node:crypto');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const http = require('node:http');
const WS_OPEN = 1;
let cachedWebSocketCtor = null;
function getWebSocket() {
  if (!cachedWebSocketCtor) {
    cachedWebSocketCtor = require('ws').WebSocket;
  }
  return cachedWebSocketCtor;
}

// Hash of this script file, computed once at module load so the digest always
// describes the bytes this process executes — never the on-disk upgrade that a
// stale process would otherwise self-report as current on re-pair.
const PROXY_BUILD = (() => {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(__filename)).digest('hex').slice(0, 16);
  } catch {
    return undefined;
  }
})();

// One entry of baselineViewports: the compareReceiptId of an anti.visual.compare result (the host reads
// the numbers from its own comparison ledger) or the legacy caller-asserted numbers.
const BASELINE_VIEWPORT_ENTRY = { type: 'object', properties: { compareReceiptId: { type: 'string', description: 'compareReceiptId returned by anti.visual.compare for this size' }, mismatchPercent: { type: 'number' }, passed: { type: 'boolean' } } };

// Semantic element locator shared by the pointer, type, set-control and sequence rows.
const LOCATOR_PROPERTY = { type: 'object', description: 'Semantic element locator used instead of ref/selector: at least one of role, name or text. Zero matches fails with LOCATOR_NOT_FOUND, several with LOCATOR_AMBIGUOUS (candidates listed; narrow with within or pick one with nth)', properties: { role: { type: 'string', description: 'ARIA role or implicit role of the element (button, link, textbox, checkbox, ...)' }, name: { type: 'string', description: 'Accessible name of the element' }, text: { type: 'string', description: 'Visible text the element contains' }, nth: { type: 'number', description: 'Zero-based index among several matches' }, within: { type: 'string', description: 'CSS selector of the container to search inside' } }, anyOf: [{ required: ['role'] }, { required: ['name'] }, { required: ['text'] }] };

const EXPECT_NAVIGATION_PROPERTIES = { expectNavigation: { type: 'boolean', description: 'Fail with a reason when the action did not start a navigation within navigationTimeoutMs (default off)' }, navigationTimeoutMs: { type: 'number', description: 'Window to observe a navigation in milliseconds (100-15000, default 3000)' } };

const QA_VALIDATE_PROPERTIES = {
  tabId: { type: 'string' },
  workspaceRoot: { type: 'string' },
  expectedUrl: { type: 'string', description: 'Expected route URL of the bound tab; a host/theme/path mismatch fails closed instead of QA-ing the wrong page' },
  annotationId: { type: 'string', description: 'Annotation ID this run verifies; recorded on the workspace receipt' },
  multiBreakpoint: { type: 'boolean', description: 'Sweep 320/375/768/1024/1440/1920/2560 (default on). true makes unmeasured widths an evidence gap (INCONCLUSIVE); false opts out' },
  profile: { type: 'string', enum: ['audit', 'build-strict'], description: 'build-strict (default): contrast below WCAG AA, sub-24px tap targets, invisible click blockers, floating widgets over controls and the contract-threshold registry rules FAIL the run, and unmeasured scans are evidence gaps. audit: findings.visualQuality is reported but never fails the run' },
  thresholds: { type: 'object', description: 'Contract thresholds the registry rules grade against (kit registry/thresholds.json shape). Optional: omitted, the workspace contract typeScale and then the built-in defaults (12/24) apply and the receipt records thresholdsSource', properties: { minTextPx: { type: 'number' }, minTapHitPx: { type: 'number' }, titleScale: { type: 'object', description: 'Allowed [min,max] px per heading level (h1..h4)' }, inputHeightBandPx: { type: 'number', description: 'Maximum height spread between inputs of one form (default 4)' } } },
  coverageFloor: { type: 'number', description: 'Minimum measured/expected scan-family share (0..1). Below it a green run is QA_INCONCLUSIVE. Defaults to 1 under build-strict, 0 under audit' },
  waivers: { type: 'array', description: 'Accepted visual-quality rule exceptions; each needs a rule id and a reason and is echoed on the report and receipt', items: { type: 'object', properties: { rule: { type: 'string' }, reason: { type: 'string' } }, required: ['rule', 'reason'] } },
  ignoreSelectors: { type: 'array', items: { type: 'string' }, description: 'Selectors whose subtree mutations are excluded from the DOM-quiet settle predicate (for example a live countdown). Echoed on the receipt' },
  settle: { type: 'object', description: 'Per-call settle barrier overrides', properties: { scopeSelector: { type: 'string' }, ignoreSelectors: { type: 'array', items: { type: 'string' } }, networkTimeoutMs: { type: 'number' }, fontsTimeoutMs: { type: 'number' }, imagesTimeoutMs: { type: 'number' }, domTimeoutMs: { type: 'number' }, totalTimeoutMs: { type: 'number' } } },
  expectedStatus: { type: 'number', description: 'HTTP status the contract screen declares for this route (for example 404 on a not-found screen). A document returning exactly that status is not reported as ROUTE_404; echoed on the receipt' },
  baselineViewports: { type: 'object', description: 'Visual-compare evidence per standard size (desktop 1100+, tablet 768-1100, mobile below 768). Pass {compareReceiptId} from an anti.visual.compare result: the host reads the numbers from its own comparison ledger, so a receipt-backed run can be CERTIFIED. Legacy {mismatchPercent, passed} is still accepted but is caller-asserted and caps the run at STRUCTURAL. The QA matrix ANDs the numbers with its own verdict, so they can only downgrade. Not the multi-breakpoint sweep (that is multiBreakpoint)', properties: { desktop: BASELINE_VIEWPORT_ENTRY, tablet: BASELINE_VIEWPORT_ENTRY, mobile: BASELINE_VIEWPORT_ENTRY } },
  allowNonTheme: { type: 'boolean', description: 'Accept a workspaceRoot without theme markers (layout/theme.liquid, config/settings_schema.json, config/settings.html) for a plain-folder run; otherwise such a root is refused with WORKSPACE_NOT_THEME and no receipt is written' },
  greenfield: { type: 'object', description: 'Declare that no visual baseline exists yet for this storefront (a new build). The run records the reason and the observed baseline state on the receipt; it is refused when baselines already exist for the route', properties: { reason: { type: 'string', description: 'Why the run has no baseline to compare against' } }, required: ['reason'] },
  scope: { type: 'object', description: 'The part of the page this run is about. selectors are resolved on the live page; when everything inside them is clean the run can earn CERTIFIED_SCOPED while the page verdict stays as measured. files is a label recorded on the receipt, not a selector. Ignored when annotationId decides the scope; a scoped result never unlocks the QA gate', properties: { selectors: { type: 'array', items: { type: 'string' } }, files: { type: 'array', items: { type: 'string' } } } },
  denseHeaderSweep: { type: 'boolean', description: 'Also sweep the widths between the standard breakpoints (700-1300) for header geometry. Default: on under build-strict, off under audit' },
};

const SWEEP_VIEWPORTS_PROPERTY = { type: 'array', maxItems: 5, description: 'Extra viewport sizes appended to the standard widths, for example landscape phone {w:667,h:375}, laptop {w:1366,h:600}, short phone {w:375,h:350}. At most 5 entries; w and h are integers between 200 and 3000 CSS px', items: { type: 'object', properties: { w: { type: 'number' }, h: { type: 'number' } }, required: ['w', 'h'] } };

const PROBE_TAB_PROPERTIES = { tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } };

// One sequence step shape, shared by the `actions` argument and its `steps` alias.
const SEQUENCE_STEP_TYPES = ['navigate', 'click', 'type', 'scroll', 'hover', 'pressKey', 'wait', 'screenshot', 'snapshot'];
const SEQUENCE_STEPS_PROPERTY = { type: 'array', description: 'Ordered array of action steps to execute sequentially', items: { type: 'object', properties: { type: { type: 'string', enum: SEQUENCE_STEP_TYPES }, action: { type: 'string', enum: SEQUENCE_STEP_TYPES, description: 'Alias of type' }, url: { type: 'string' }, ref: { type: 'string' }, selector: { type: 'string' }, locator: LOCATOR_PROPERTY, ...EXPECT_NAVIGATION_PROPERTIES, x: { type: 'number' }, y: { type: 'number' }, text: { type: 'string' }, clear: { type: 'boolean' }, deltaY: { type: 'number' }, key: { type: 'string' }, modifiers: { type: 'array', items: { type: 'string' } }, waitMs: { type: 'number', description: 'Pause length for wait steps (1-10000 ms, default 100)' }, timeoutMs: { type: 'number', description: 'Navigation budget for navigate steps in milliseconds (1000-60000, default 10000)' }, settleMs: { type: 'number' }, format: { type: 'string', enum: ['jpeg', 'png'] }, quality: { type: 'number' } }, anyOf: [{ required: ['type'] }, { required: ['action'] }] } };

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

const definitions = [
  ['anti.browser.tabs.list', 'List tabs affiliated with the authenticated session project by default. Pass all: true for global GUI discovery; affiliated marks same-project entries, not a grant of action authority.', { all: { type: 'boolean', default: false, description: 'Opt in to global GUI discovery.' }, affiliatedOnly: { type: 'boolean', description: 'Restrict discovery to the authenticated project/workspace.' }, projectId: { type: 'string', description: 'Project selector; must match the authenticated session project.' }, fields: { type: 'array', items: { type: 'string' }, description: 'Return only these keys on each tab row (`id` is always kept; `tabId` is accepted as an alias of `id`)' }, limit: { type: 'number', description: 'Return at most this many tab rows' }, urlContains: { type: 'string', description: 'Return only tabs whose URL contains this text' } }],
  ['anti.browser.tabs.get', 'Read a single tab row in the authenticated session project scope by tabId (same row shape as tabs.list; refused for out-of-scope tabs). Omit tabId to read the bound tab.', { tabId: { type: 'string' }, projectId: { type: 'string', description: 'Project selector; must match the authenticated session project.' } }, [], [], 'tabId'],
  ['anti.browser.tabs.create', 'Open a tab in the authenticated anchor project/window without stealing focus by default.', { url: { type: 'string' }, activate: { type: 'boolean' }, anchorTabId: { type: 'string', description: 'Live same-project tab selecting the window for creation; obtain it with tabs.list.' }, ephemeral: { type: 'boolean' }, devicePresetId: { type: 'string', description: 'Device preset ID (e.g. iphone-15, xiaomi-14)' }, mobile: { type: 'boolean', description: 'Open directly in mobile mode with mobile User-Agent and viewport' }, projectId: { type: 'string', description: 'Project selector; must match authenticated anchor scope and cannot grant foreign authority.' }, bind: { type: 'boolean', description: 'true (default) makes the new tab this session\'s bound target; false opens it without changing the target of later calls that omit tabId' }, cookieJar: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{1,39}$', description: 'Name of a persistent, isolated cookie jar (partition persist:jar-<name>): tabs opened with the same name share its cookies and stay signed in across restarts, separate from the shared profile jar, so a second account of the same site can stay logged in at once. Not combinable with ephemeral. tabs.list / tabs.get rows report it as cookieJar.' } }],
  ['anti.browser.tabs.activate', 'Switch the active tab visible to the user in live AntiFan Desktop Browser GUI by tabId. A tab in a minimized or hidden host window stays unrendered unless restoreWindow:true restores that window without taking focus.', { tabId: { type: 'string' }, restoreWindow: { type: 'boolean', description: "Restore the tab's host window when it is minimized or hidden, without taking focus. Without it a hidden window stays hidden and the result reports rendered:false with hostWindowHidden:true" } }, ['tabId']],
  ['anti.browser.tabs.close', 'Close a tab in live AntiFan Desktop Browser GUI by tabId.', { tabId: { type: 'string' } }, ['tabId']],
  ['anti.browser.rebind_target', 'Rebind this session attachment to a live tabId after the bound tab detached or died. Use tabs.list to find a live tab, then rebind; subsequent calls target that tab.', { tabId: { type: 'string' } }, ['tabId']],
  ['anti.browser.set_automation_target', 'Set the primary automation target tab for this session (authority rotation via CAS).', { tabId: { type: 'string' } }, ['tabId']],
  ['anti.browser.navigate', 'Navigate active or background tab in live AntiFan Desktop Browser GUI.', { url: { type: 'string' }, tabId: { type: 'string' }, timeoutMs: { type: 'number', description: 'Navigation budget in milliseconds (default 20000, capped at 60000)' }, waitUntil: { type: 'string', enum: ['commit', 'domcontentloaded', 'load'], description: 'When navigate returns: commit (the response committed), domcontentloaded, or load (default). Use commit or domcontentloaded for a page whose load event never fires; the result carries loadState and committedUrl' } }, ['url'], [], 'tabId'],
  ['anti.browser.reload', 'Reload active or background tab in live AntiFan Desktop Browser GUI.', { tabId: { type: 'string' } }, [], [], 'tabId'],
  ['anti.inspect.dom', 'Read DOM elements and computed attributes from AntiFan Desktop tab (supports desktop and mobile split panes). Operates directly against background tab.', { selector: { type: 'string' }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } }, [], [], 'tabId'],
  ['anti.inspect.console', 'Get tab console messages and failed requests from the bound or specified tab.', { tabId: { type: 'string' }, level: { type: 'number' } }, [], [], 'tabId'],
  ['anti.inspect.network', "Read the tab's recorded network requests (method, URL, status, timing, failure, redirect chain, allowlisted headers) filtered by URL pattern, method, status class, resource type or sequence. Response and request bodies are never captured. Use sinceSeq with the returned highestSeq to read only new entries.", { ...PROBE_TAB_PROPERTIES, urlPattern: { type: 'string', description: 'Case-insensitive URL substring, or /regex/flags' }, method: { type: 'string', description: 'HTTP method, for example POST' }, status: { description: 'Exact status code (number), "failed" / "error", or a class: "2xx", "3xx", "4xx", "5xx"', anyOf: [{ type: 'number' }, { type: 'string' }] }, resourceType: { type: 'string', description: 'xhr, fetch, document, script, stylesheet, image, font, ...' }, sinceSeq: { type: 'number', description: 'Return only entries recorded after this sequence number' }, limit: { type: 'number', description: 'Entries to return (1-500, default 100)' }, includeHeaders: { type: 'boolean', description: 'Include allowlisted request/response headers (default true); false drops all headers' }, includeBodies: { type: 'boolean', description: 'Bodies are never captured; true is refused' } }, [], [], 'tabId'],
  ['anti.screenshot.viewport', 'Capture high-fidelity viewport screenshot from live AntiFan Desktop GUI (supports desktop and mobile split panes, format: jpeg/png). Viewport-only: full_page:true is rejected; use anti.screenshot.full_page for entire document height.', { tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] }, format: { type: 'string', enum: ['jpeg', 'png'] }, quality: { type: 'number' }, inline: { type: 'boolean', description: 'When false, returns only artifact metadata and file path without base64 image data' }, saveTo: { type: 'string', description: 'Also write the capture to this file path inside the workspace root (parent folders are created); a path outside the root is refused. The result adds savedTo' } }, [], [], 'tabId'],
  ['anti.screenshot.full_page', 'Capture full-page evidence (entire document scroll height) and stage it under the evidence lease. png (default) is validated as PNG bytes; jpeg stages a smaller file for very tall pages. A page taller than the single-capture limit is captured in tiles and stitched. materializeDataSrc:true swaps lazy data-src/data-srcset into live sources first (for loaders that only swap on user interaction; otherwise such images fail imagesSettled with CAPTURE_NOT_READY).', { tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] }, format: { type: 'string', enum: ['png', 'jpeg'] }, quality: { type: 'number', description: 'JPEG quality 1-100 (default 85); ignored for png' }, leaseToken: { type: 'string' }, expectedUrl: { type: 'string' }, materializeDataSrc: { type: 'boolean' }, inline: { type: 'boolean', description: 'When false, returns only artifact metadata and file path without base64 image data' }, saveTo: { type: 'string', description: 'Also write the capture to this file path inside the workspace root (parent folders are created); a path outside the root is refused. The result adds savedTo' } }, [], [], 'tabId'],
  ['anti.reference.capture', 'Capture a reference from a live page: materialize lazily-mounted content, settle, then stage the settled DOM (and optionally a screenshot) so later measurements describe the page a comparator actually rasterizes.', { tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] }, selector: { type: 'string' }, screenshot: { type: 'boolean' }, format: { type: 'string', enum: ['png', 'jpeg'] }, quality: { type: 'number' }, materializeDataSrc: { type: 'boolean', description: 'Also materialize images that carry only lazy data-src/data-srcset attributes (default false: counted as unmaterialized)' } }, [], [], 'tabId'],
  ['anti.browser.set_viewport', 'Set the bound tab viewport dimensions and device emulation, verified against the size the tab actually measures.', { width: { type: 'number' }, height: { type: 'number' }, mobile: { type: 'boolean' }, deviceScaleFactor: { type: 'number' }, tabId: { type: 'string' }, reload: { type: 'boolean' }, hideScrollbar: { type: 'boolean', description: 'Hide the page scrollbars while the viewport override is applied, so the measured clientWidth equals the requested width (the result reports clientWidth)' } }, ['width', 'height'], [], 'tabId'],
  ['anti.browser.get_viewport', 'Get the bound tab viewport dimensions, DPR, device preset, and layout surface state without applying overrides. Also reports hostWindowHidden and windowPresentation (visible, minimized, maximized) of the tab host window; a hidden window is restored with anti.browser.tabs.activate { restoreWindow: true }.', { tabId: { type: 'string' } }, [], [], 'tabId'],
  ['anti.agent.cursor.click', 'Move visual Agent Cursor and click an element in live AntiFan Desktop tab without stealing visual focus. Address the element with ref, selector, locator (role / name / text; never combined with ref or selector) or x/y. A click that starts a navigation succeeds and reports navigated, committedUrl and documentGeneration; expectNavigation:true fails with a reason when none starts. A target with no size is refused with TARGET_ZERO_SIZE. A trusted click whose mouse events never reach the page (no mousedown, mouseup or click observed) fails with CLICK_NOT_DELIVERED: retry with trusted:false or use anti.browser.evaluate.', { selector: { type: 'string' }, ref: { type: 'string' }, locator: LOCATOR_PROPERTY, x: { type: 'number' }, y: { type: 'number' }, label: { type: 'string' }, trusted: { type: 'boolean' }, force: { type: 'boolean', description: 'Skip the occlusion and animation-stability gates for a knowingly covered or endlessly animating target' }, ...EXPECT_NAVIGATION_PROPERTIES, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } }, [], [], 'tabId'],
  ['anti.agent.cursor.move', 'Move visible Agent Cursor without clicking in live AntiFan Desktop tab. Address the element with ref, selector, locator (role / name / text) or x/y.', { selector: { type: 'string' }, ref: { type: 'string' }, locator: LOCATOR_PROPERTY, x: { type: 'number' }, y: { type: 'number' }, label: { type: 'string' }, force: { type: 'boolean', description: 'Skip the occlusion and animation-stability gates for a knowingly covered or endlessly animating target' }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } }, [], [], 'tabId'],
  ['anti.agent.cursor.type', 'Move visual Agent Cursor and type into an input element in live AntiFan Desktop tab without stealing visual focus. Pass fromEnv (an ANTIFAN_SECRET_* variable of the AntiFan process) instead of text to type a password or token without it passing through tool arguments, receipts or logs; secret masks the field in screenshots and snapshots. clear:true empties the field first, and with no text (or text:"") only empties it. Address the field with ref, selector or locator (role / name / text; never combined with ref or selector). The field is read back after typing (verified / readBack); a secret field reports verified:null and never echoes the value. A zero-size field is still typeable; typing that starts a navigation succeeds with navigated, committedUrl and documentGeneration.', { selector: { type: 'string' }, ref: { type: 'string' }, locator: LOCATOR_PROPERTY, ...EXPECT_NAVIGATION_PROPERTIES, text: { type: 'string' }, fromEnv: { type: 'string', description: 'Name of a main-process environment variable (ANTIFAN_SECRET_ prefix only) typed instead of text; implies secret. Mutually exclusive with text' }, secret: { type: 'boolean', description: 'Mark the typed text as sensitive: masked in screenshots and snapshots, kept out of receipts' }, clear: { type: 'boolean', description: 'Select the field content and delete it before typing; with clear:true and no text (or text:"") the field is only emptied' }, trusted: { type: 'boolean' }, force: { type: 'boolean', description: 'Skip the occlusion and animation-stability gates for a knowingly covered or endlessly animating target' }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } }, [], { anyOf: [{ required: ['text'] }, { required: ['fromEnv'] }, { required: ['clear'] }] }, 'tabId'],
  ['anti.agent.cursor.scroll', 'Scroll active or background tab using visual Agent Cursor in live AntiFan Desktop tab.', { selector: { type: 'string' }, ref: { type: 'string' }, deltaY: { type: 'number' }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } }, [], [], 'tabId'],
  ['anti.agent.cursor.hover', 'Move visual Agent Cursor to hover over an element in live AntiFan Desktop tab. Address the element with ref, selector, locator (role / name / text; never combined with ref or selector) or x/y. A hover that starts a navigation succeeds and reports navigated, committedUrl and documentGeneration; expectNavigation:true fails with a reason when none starts.', { selector: { type: 'string' }, ref: { type: 'string' }, locator: LOCATOR_PROPERTY, x: { type: 'number' }, y: { type: 'number' }, label: { type: 'string' }, force: { type: 'boolean', description: 'Skip the occlusion and animation-stability gates for a knowingly covered or endlessly animating target' }, ...EXPECT_NAVIGATION_PROPERTIES, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } }, [], [], 'tabId'],
  ['anti.agent.cursor.highlight', 'Highlight a DOM element with visual Agent Cursor overlay in live AntiFan Desktop tab.', { selector: { type: 'string' }, ref: { type: 'string' }, label: { type: 'string' }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } }, [], [], 'tabId'],
  ['anti.agent.cursor.clear', 'Clear all active Agent Cursor overlays in live AntiFan Desktop tab.', { tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } }, [], [], 'tabId'],
  ['anti.agent.set_control', 'Set a checkbox, radio, switch, toggle or aria-checked/pressed control to a desired state and read it back: clicks only when the observed state differs, so repeating the call never flips it twice. Returns applied, changed, desired and the before/observed control state.', { ref: { type: 'string', description: 'Semantic reference token (@e1) of the control' }, selector: { type: 'string', description: 'CSS selector of the control' }, locator: LOCATOR_PROPERTY, state: { description: 'Desired state: true/false or "on"/"off", "true"/"false", "checked"/"unchecked", "yes"/"no", "1"/"0", "selected", "pressed"', anyOf: [{ type: 'boolean' }, { type: 'string' }] }, trusted: { type: 'boolean' }, force: { type: 'boolean', description: 'Skip the occlusion and animation-stability gates for a knowingly covered or endlessly animating target' }, ...PROBE_TAB_PROPERTIES }, ['state'], [{ required: ['ref'] }, { required: ['selector'] }, { required: ['locator'] }], 'tabId'],
  ['anti.browser.dialog', "Read or answer the JavaScript dialog (alert / confirm / beforeunload) the tab shows. While one is open every other call on the tab is refused with DIALOG_OPEN (click / type / navigate return dialog:{type,message,url} instead of hanging). action 'get' (alias 'read') reads it; 'accept' / 'dismiss' answer it. The native box left on screen is closed only when it is provably this dialog's (result nativeBox says which); a background tab's box is never closed.", { action: { type: 'string', enum: ['get', 'read', 'accept', 'dismiss'], description: "Defaults to 'get' (read the open dialog without answering it)" }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } }, [], [], 'tabId'],
  // Tier-2 device surface: the physical phone, driven directly over WebDriverAgent. These rows are
  // advertised under their catalogue names, so dispatch is unchanged and no routing row is needed.
  ['device.list', 'List iOS devices attached to this host (live enumeration over the USB multiplexer). Tier-2 surface: the real phone, not a Chromium pane.', {}],
  ['device.status', 'Read physical device readiness gates (attachment, trust, Developer Mode, UI Automation, WebDriverAgent) plus the current device binding. Reports absence honestly instead of failing, so "not set up" is never mistaken for "broken".', { deviceId: { type: 'string', description: 'Device UDID; omit when exactly one device is attached' } }],
  ['device.open_safari', 'Establish the Safari automation surface on the device (ensure the WebDriverAgent session) and return the bound device target, optionally deep-linking to a url.', { deviceId: { type: 'string', description: 'Device UDID; omit when exactly one device is attached' }, url: { type: 'string', description: 'Optional url to open on the device (deep-link; no load wait)' } }],
  ['device.navigate', 'Open a url in Safari on the real device. This is a deep-link: it returns immediately and never waits for load, so follow it with device.wait when a settled page matters.', { url: { type: 'string' } }, ['url']],
  ['device.reload', 'Re-open the last url this surface navigated to. WebDriverAgent exposes no refresh route and no URL readback, so reload is refused when no url is remembered.', {}],
  ['device.screenshot', 'Capture real-device screenshot evidence (the actual panel pixels a human would see) into the artifact store as a Tier-2 receipt.', {}],
  ['device.tap', 'Tap a point on the device panel. Coordinates are CSS points (the device viewport space), not raw pixels.', { x: { type: 'number' }, y: { type: 'number' } }, ['x', 'y']],
  ['device.swipe', 'Swipe on the device panel with a native gesture; momentum scrolling is produced by the device and nothing is emulated.', { x1: { type: 'number' }, y1: { type: 'number' }, x2: { type: 'number' }, y2: { type: 'number' }, durationMs: { type: 'number' } }, ['x1', 'y1', 'x2', 'y2']],
  ['device.type', 'Type text through the native keyboard into the currently focused field (tap the input first; WebDriverAgent types into the active element).', { text: { type: 'string' } }, ['text']],
  ['device.wait', "Wait on the real device: 'timeout' sleeps; 'page_loaded'/'stable' sample frames until rendering stops changing. That is a rendering heuristic, not a load or network-idle guarantee.", { type: { type: 'string', enum: ['timeout', 'page_loaded', 'stable'] }, value: { type: 'number', description: "Milliseconds for type 'timeout'" }, timeoutMs: { type: 'number' } }, ['type']],
  ['theme.qa_validate', 'Run the authoritative Theme QA verification workflow for the bound storefront tab and workspace. summary.verdict is the structural verdict; summary.certification (STRUCTURAL | CERTIFIED | CERTIFIED_SCOPED) and summary.matrixVerdict say whether the 8-dimension QA matrix certified it — a STRUCTURAL PASS has not measured interaction, visual fidelity or CWV. CERTIFIED needs a receipt-backed baseline for desktop, tablet and mobile: pass baselineViewports {compareReceiptId} from anti.visual.compare; hand-typed {mismatchPercent, passed} numbers are caller-asserted and give STRUCTURAL with BASELINE_NO_PROVENANCE. CERTIFIED_SCOPED needs scope.selectors that are clean on the live page and never unlocks the QA gate. When the tab\'s own rendering is starved and every observed failure depends on rendering, the verdict is INCONCLUSIVE with summary.environment instead of FAIL. A second run on a tab that is already being checked is refused with QA_BUSY (retryable).', QA_VALIDATE_PROPERTIES, [], [], 'tabId'],
  ['theme.debug_bundle', 'Return an atomic storefront diagnostic bundle with platform, Liquid, overflow, and HS findings.', { tabId: { type: 'string' } }, [], [], 'tabId'],
  ['theme.settings_check', 'Run offline Haravan theme settings, binding, and asset reference checks (settings_schema.json / settings.html against Liquid) without requiring a browser tab.', { workspaceRoot: { type: 'string', description: 'Theme workspace root; defaults to the authoritative workspace' }, files: { type: 'array', items: { type: 'string' }, description: 'Theme files (relative to workspaceRoot) whose findings to keep. Filters the result; it does not shorten the run. A path that escapes workspaceRoot is refused' }, changedSince: { type: ['string', 'number'], description: 'ISO timestamp or epoch milliseconds; keeps only findings for files modified at or after it. Filters the result; it does not shorten the run' } }],
  ['theme.assert_cart', 'Inspect passive storefront cart contract telemetry without adding synthetic items.', { tabId: { type: 'string' } }, [], [], 'tabId'],
  ['theme.resolve_product', 'Auto-resolve complete storefront product variant matrix, pricing, SKU, and availability.', { handle: { type: 'string' }, tabId: { type: 'string' } }, [], [], 'tabId'],
  ['theme.cockpit_list', 'Load the Theme QA checklist scope bound to this tab: items, progress, and per-page counts.', { scope: { type: 'string', description: 'Checklist scope assertion; must re-derive equal to the bound tab scope or the call is refused' }, tabId: { type: 'string' } }, [], [], 'tabId'],
  ['theme.cockpit_mark', 'Mark one Theme QA checklist item done or undone on the bound tab scope; optional note is capped at 1KB.', { itemId: { type: 'string' }, done: { type: 'boolean' }, note: { type: 'string' }, scope: { type: 'string', description: 'Checklist scope assertion; must re-derive equal to the bound tab scope or the call is refused' }, tabId: { type: 'string' } }, ['itemId', 'done'], [], 'tabId'],
  ['theme.cockpit_mark_page', 'Mark every checklist item on one page done or undone on the bound tab scope; unknown pages are refused.', { page: { type: 'string', description: 'A PAGE_DEFS key (home, collection, product, cart, blog, account, pages, qa-gate) or a page already present in the loaded scope' }, done: { type: 'boolean' }, scope: { type: 'string', description: 'Checklist scope assertion; must re-derive equal to the bound tab scope or the call is refused' }, tabId: { type: 'string' } }, ['page', 'done'], [], 'tabId'],
  ['theme.cockpit_add_item', 'Append one checklist item to the bound tab scope; a caller-supplied itemId makes a retried add a no-op.', { itemId: { type: 'string', description: 'Caller-chosen item id; re-adding the same id is a replay no-op' }, code: { type: 'string' }, name: { type: 'string' }, desc: { type: 'string' }, qaPoint: { type: 'string' }, page: { type: 'string', description: "Page key (default 'home'); must match the checklist page pattern" }, pathHint: { type: 'string', description: "Storefront route hint; defaults to the page's declared path" }, scope: { type: 'string', description: 'Checklist scope assertion; must re-derive equal to the bound tab scope or the call is refused' }, tabId: { type: 'string' } }, ['name'], [], 'tabId'],
  ['theme.cockpit_remove_item', 'Remove one checklist item from the bound tab scope; removing an absent id is a no-op.', { itemId: { type: 'string' }, scope: { type: 'string', description: 'Checklist scope assertion; must re-derive equal to the bound tab scope or the call is refused' }, tabId: { type: 'string' } }, ['itemId'], [], 'tabId'],
  ['theme.cockpit_scan', 'Navigate the bound tab to a checklist page route, run the authoritative Theme QA scan on it, then run the page probes for that route (home: page_structure + menu_depth; product: variant_image_probe + pdp_contract; cart: cart_contract, passive, it reads the quantity, remove and checkout controls and the checkout target but never clicks or changes the cart, and an empty cart is reported as not exercised; collection: menu_depth) and tick the checklist items those measurements decide; items the user changed during the scan are left alone. profile/thresholds/baselineViewports/multiBreakpoint are forwarded to the QA run; pick chooses the product page (max-variants, long-title, sold-out, no-image) instead of the first product link. The report carries certification: STRUCTURAL unless every baseline viewport is receipt-backed.', { page: { type: 'string', description: 'PAGE_DEFS page key; when omitted the tab is scanned on its current URL' }, url: { type: 'string', description: 'Optional explicit same-origin URL or /products/<handle> path to scan' }, workspaceRoot: { type: 'string', description: 'Workspace root assertion; a root outside the bound tab workspace is refused with WORKSPACE_MISMATCH and a root without theme markers with WORKSPACE_NOT_THEME' }, allowNonTheme: { type: 'boolean', description: 'Accept a workspace root without theme markers' }, tabId: { type: 'string' }, profile: QA_VALIDATE_PROPERTIES.profile, thresholds: QA_VALIDATE_PROPERTIES.thresholds, baselineViewports: { ...QA_VALIDATE_PROPERTIES.baselineViewports, description: 'Visual-compare evidence per size (desktop, tablet, mobile). Pass {compareReceiptId} from an anti.visual.compare result: the host reads the numbers from its own ledger, so a receipt-backed run can be CERTIFIED. Legacy {mismatchPercent, passed} is caller-asserted and caps the run at STRUCTURAL' }, multiBreakpoint: QA_VALIDATE_PROPERTIES.multiBreakpoint, waivers: QA_VALIDATE_PROPERTIES.waivers, pick: { type: 'string', enum: ['max-variants', 'long-title', 'sold-out', 'no-image'], description: 'With page=product and no url: crawl /collections/all and scan the product that best matches this strategy instead of the first product link' }, autoSeed: { type: 'boolean', description: 'For page=cart: when the cart is empty, seed 1 available product variant via /cart/add.js and reload /cart before running QA and cart_contract' } }, [], [], 'tabId'],
  ['theme.cockpit_findings', 'Read the latest Theme QA state row for the bound tab: status (idle, running, pass, fail, error), issueCount and report. issueCount is a number only when a finished run produced it (pass or fail). An idle, running or errored row returns issueCount: null and a reasonCode (QA_NOT_RUN, QA_RUNNING, or the failure code), so null never means that nothing was found.', { tabId: { type: 'string' } }, [], [], 'tabId'],
  ['theme.cockpit_report', 'Render the markdown progress report for the bound tab checklist scope (identical to the toolbar export).', { scope: { type: 'string', description: 'Checklist scope assertion; must re-derive equal to the bound tab scope or the call is refused' }, tabId: { type: 'string' } }, [], [], 'tabId'],
  ['theme.style_override', 'In-memory ephemeral CSS stylesheet override for safe theme testing without writing files to disk (bypasses CLI watchers). "remove" and "revert" are accepted as synonyms of "clear". id is required for apply; clear without id removes every AntiFan override on the tab.', { operation: { type: 'string', enum: ['apply', 'clear', 'remove', 'revert'] }, id: { type: 'string' }, css: { type: 'string' }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } }, ['operation'], [], 'tabId'],
  ['anti.agent.file_upload', 'Upload local files into a file input element in live AntiFan Desktop tab without native file dialogs. When the target is a button, label or dropzone instead of an <input type=file> (or viaFileChooser is true) the target is clicked and the native file chooser it opens is answered with the files.', { refOrSelector: { type: 'string' }, filePaths: { type: 'array', items: { type: 'string' } }, viaFileChooser: { type: 'boolean', description: 'Click the target and answer the native file chooser it opens' }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } }, ['refOrSelector', 'filePaths'], [], 'tabId'],
  ['anti.agent.drop', 'Dispatch native drag and drop file transfer onto a target drop zone element in live AntiFan Desktop tab.', { refOrSelector: { type: 'string' }, filePaths: { type: 'array', items: { type: 'string' } }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } }, ['refOrSelector', 'filePaths'], [], 'tabId'],
  ['anti.agent.drag', 'Drag a control (price slider, range handle, drag-to-reorder row) from one element/coordinate to another with a bounded interpolated pointer gesture. A press-and-release at the destination alone does not move a slider library.', { fromRef: { type: 'string', description: 'Origin semantic ref (@e1) from a snapshot' }, fromSelector: { type: 'string', description: 'Origin CSS selector' }, fromX: { type: 'number' }, fromY: { type: 'number' }, toRef: { type: 'string', description: 'Destination semantic ref (@e1)' }, toSelector: { type: 'string', description: 'Destination CSS selector' }, toX: { type: 'number' }, toY: { type: 'number' }, steps: { type: 'number', description: 'Interpolated pointer-move steps, clamped to 4..20 (default 10)' }, force: { type: 'boolean', description: 'Skip the occlusion and animation-stability gates for a knowingly covered target' }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } }, [], [], 'tabId'],
  ['anti.inspect.snapshot', 'Capture an accessible semantic snapshot of elements indexed with monotonic @e1..@eN references (supports selector and viewportOnly filtering).', { tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] }, selector: { type: 'string' }, viewportOnly: { type: 'boolean' } }, [], [], 'tabId'],
  ['anti.browser.evaluate', 'Execute JavaScript expression in page context with depth-capped circular protection. Refuses a tab with no laid-out surface (0x0 CSS px) unless allowDegradedSurface is set. A result cut by the serializer carries truncated: true. Note: the invocation deadline is 30 s (in-page cap 29 s; default 15 s via timeoutMs); an expression still running at the deadline returns PENDING_CLEANUP; split into smaller operations or poll again.', { expression: { type: 'string' }, expressionFile: { type: 'string', description: 'Workspace-relative path to a file containing the JavaScript expression; mutually exclusive with expression' }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] }, allowDegradedSurface: { type: 'boolean', description: 'Run even when the tab reports a 0x0 surface (diagnostic escape hatch; the page is not laid out and most measurements will be meaningless)' }, timeoutMs: { type: 'number', description: 'In-page execution budget in milliseconds (default 15000, max 29000; the in-page guard, not the platform deadline, produces the timeout answer)' } }, [], [{ required: ['expression'] }, { required: ['expressionFile'] }], 'tabId'],
  ['anti.browser.evaluate_frame', 'Execute JavaScript inside a child frame selected by exactly one of frameUrl (URL substring), frameId, frameIndex (0-based among child frames) or frameSelector (CSS selector of the <iframe> element).', { expression: { type: 'string' }, expressionFile: { type: 'string', description: 'Workspace-relative path to a file containing the JavaScript expression; mutually exclusive with expression' }, frameUrl: { type: 'string', minLength: 1 }, frameId: { type: 'number' }, frameIndex: { type: 'number' }, frameSelector: { type: 'string' }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } }, [], [{ required: ['expression'] }, { required: ['expressionFile'] }], 'tabId'],
  ['anti.telemetry.record_fallback', 'Record sanitized fallback telemetry when invoking Playwright after an AntiFan capability failure.', { primaryTool: { type: 'string' }, fallbackTool: { type: 'string' }, fallbackResult: { type: 'string', enum: ['SUCCESS', 'FAILED', 'SKIPPED'] }, sessionId: { type: 'string' }, targetUrl: { type: 'string' }, errorCode: { type: 'string' }, errorMessage: { type: 'string' }, durationMs: { type: 'number' }, notes: { type: 'string' } }, ['primaryTool', 'fallbackTool', 'fallbackResult']],
  ['anti.inspect.styles', 'Inspect computed CSS styles, box model, typography, layout, and CSS variables for an element (supports @ref or CSS selector).', { selector: { type: 'string' }, ref: { type: 'string' }, properties: { type: 'array', items: { type: 'string' } }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } }, [], [], 'tabId'],
  ['anti.inspect.region', 'Inspect spatial region bounds, collecting intersecting visible DOM elements with coordinates and z-index.', { x: { type: 'number' }, y: { type: 'number' }, width: { type: 'number' }, height: { type: 'number' }, selector: { type: 'string' }, ref: { type: 'string' }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } }, [], [], 'tabId'],
  ['anti.trace.interaction', 'Trace an interactive action (click, hover, focus, type, scroll) capturing pre/post DOM changes, style deltas, and layout shifts. beforeStyles carries the inherited CSS custom properties once; afterStyles.cssVariablesDelta lists only the custom properties the action changed.', { action: { type: 'string', enum: ['click', 'hover', 'focus', 'type', 'scroll'] }, selector: { type: 'string' }, ref: { type: 'string' }, text: { type: 'string' }, deltaY: { type: 'number' }, settleMs: { type: 'number' }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } }, ['action'], [], 'tabId'],
  ['anti.visual.compare', 'Compare current viewport or tab against baseline screenshot with pixel-level diffing, element selection, dynamic masking, and configurable tolerance. A verdict-bearing comparison against a baseline returns compareReceiptId and compareViewport: pass the id as baselineViewports.<desktop|tablet|mobile>.compareReceiptId to theme.qa_validate (a comparison between two live tabs is not baseline evidence).', { baselineScreenshotRef: { type: 'string' }, baselineRef: { type: 'string' }, comparisonTabId: { type: 'string' }, tolerance: { type: 'number' }, selector: { type: 'string' }, clipRect: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' }, width: { type: 'number' }, height: { type: 'number' } } }, maskSelectors: { type: 'array', items: { type: 'string' } }, maskOptionalSelectors: { type: 'array', items: { type: 'string' } }, normalizeScroll: { type: 'boolean' }, fullPage: { type: 'boolean', description: 'Capture and compare entire document scroll height' }, useDefaultWidgetMasks: { type: 'boolean' }, leaseToken: { type: 'string' }, trackedSelectors: { type: 'array', items: { type: 'string' } }, heightTolerance: { type: 'number' }, allowHeightDrift: { type: 'boolean' }, maxGeometryDeltaPx: { type: 'number' }, expectedUrl: { type: 'string' }, expectedTargetUrl: { type: 'string' }, expectedBaselineUrl: { type: 'string' }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } }, [], [], 'tabId'],
  ['browser.promote-baseline', 'Canonically capture the current tab (or specified tabId) via CDP, stage screenshot artifact, and promote it to an authoritative visual baseline reference.', { tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] }, fullPage: { type: 'boolean', description: 'Capture the entire document as the promoted baseline.' }, clipRect: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' }, width: { type: 'number' }, height: { type: 'number' } } }, materializeDataSrc: { type: 'boolean', description: 'Swap data-src/data-srcset into live sources before capture (opt-in; mutates the page)' } }, [], [], 'tabId'],
  ['anti.visual.promote_baseline', 'Alias for browser.promote-baseline: canonically capture and promote the current tab to an authoritative visual baseline reference.', { tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] }, fullPage: { type: 'boolean', description: 'Capture the entire document as the promoted baseline.' }, clipRect: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' }, width: { type: 'number' }, height: { type: 'number' } } }, materializeDataSrc: { type: 'boolean', description: 'Swap data-src/data-srcset into live sources before capture (opt-in; mutates the page)' } }, [], [], 'tabId'],
  ['anti.media.freeze', 'Freeze or unfreeze dynamic media (videos, audios, CSS animations) in tab to enable deterministic visual comparisons. Native requestAnimationFrame scheduling is left untouched, so RAF-driven motion requires the settle barrier instead.', { tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] }, freeze: { type: 'boolean', description: 'True to freeze media and pause animations; false to resume' } }, [], [], 'tabId'],
  ['anti.layout.compare_candidates', 'Compare 1-5 CSS candidates for one section beside the current design at up to 3 widths in one call (sequential, same tab, same data). Returns per-width section captures, one contact sheet per width (columns left-to-right: baseline then candidates in order, colour bar per column), breaks that disqualify (page overflow, section spill, clipped or overlapping text), penalties (contrast, tap targets, type-scale sprawl, misaligned edges, off-grid gaps), ranking and recommendation. Judge taste from the contact sheets; nothing is written to theme files.', { tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] }, scopeSelector: { type: 'string' }, candidates: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, label: { type: 'string' }, css: { type: 'string' } }, required: ['id', 'css'] } }, breakpoints: { type: 'array', items: { type: 'number' } }, settleMs: { type: 'number' }, includeBaseline: { type: 'boolean' } }, ['scopeSelector', 'candidates'], [], 'tabId'],
  ['anti.qa.state_matrix', 'Drive overlays (cart/menu/filter drawers, modals, quickview, dropdowns, mega menus) through OPEN -> MEASURE -> CLOSE with trusted input and report per-overlay failures: OVERLAY_NOT_OPENED, OVERLAY_TOO_SMALL, OVERLAY_OFFSCREEN, OVERLAY_CLIPPED, OVERLAY_TRANSPARENT, OVERLAY_OCCLUDED, CONTENT_OVERFLOWS_PANEL, CLOSE_ESCAPE_FAILED (Escape was delivered and the overlay stayed open), CLOSE_ESCAPE_UNMEASURED (the Escape probe could not be read or the page had no focus: not a failure), CLOSE_CONTROL_MISSING, CLOSE_BUTTON_FAILED, BODY_NOT_RESTORED (critical for drawers/modals) and SCROLL_NOT_LOCKED, FOCUS_NOT_MOVED, FOCUS_NOT_RETURNED, CLOSE_BACKDROP_FAILED (warnings), CLOSE_ESCAPE_FLAKY (warning: the overlay closed only on a repeated Escape), plus contrast/tap findings inside each open panel. Safe mode always on (no navigation, no submits, never add-to-cart/checkout). Omit triggers to auto-discover; autoPopulate:\'pdp\' also opens size-guide / quick-view / share / review openers.', { tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] }, triggers: { type: 'array', items: { type: 'object', properties: { selector: { type: 'string' }, panelSelector: { type: 'string' }, closeSelector: { type: 'string' }, kind: { type: 'string', enum: ['drawer', 'modal', 'dropdown', 'megamenu'] } }, required: ['selector'] } }, maxTriggers: { type: 'number' }, settleMs: { type: 'number' }, closeMethods: { type: 'array', items: { type: 'string', enum: ['escape', 'close-button', 'backdrop'] } }, gradeVisualQuality: { type: 'boolean' }, autoPopulate: { type: 'string', enum: ['pdp'], description: 'pdp: also open size-guide / quick-view / share / review openers when auto-discovering' } }, [], [], 'tabId'],
  ['anti.qa.visual_quality', 'Measure WCAG AA text contrast (text over images/gradients is indeterminate, never a violation), mobile tap targets (<24px WCAG 2.2 minimum, pseudo-element hit area included; inline links exempt) and floating widgets or transparent fixed layers covering text/controls at page top and page end. Use scopeSelector to grade an open drawer or modal. Findings are warnings; theme.qa_validate profile build-strict turns the serious ones into failures.', { tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] }, mobile: { type: 'boolean' }, skipPageEnd: { type: 'boolean', description: 'Check floating widgets only at the current scroll position, so the scan never scrolls' }, scopeSelector: { type: 'string' }, allowDegradedSurface: { type: 'boolean', description: 'Run even when the tab reports a 0x0 surface (diagnostic escape hatch)' } }, [], [], 'tabId'],
  ['anti.qa.variant_image_probe', 'On a product page click each option value (never add-to-cart or checkout) and compare the gallery image after the click with the variant featured_image from /products/<handle>.js. Findings: swatch-no-image-switch and variant-missing-featured-image (critical), option-values-excess (info). Clicks real controls, so the page state changes.', { ...PROBE_TAB_PROPERTIES, maxValues: { type: 'number', description: 'Option values to click (default 12, max 40)' }, productHandle: { type: 'string', description: 'Product handle when it cannot be read from the page URL' } }, [], [], 'tabId'],
  ['anti.qa.pdp_contract', 'Check that a product page carries its contract elements: size-guide opener (when a size option exists), variant selector, quantity, add-to-cart, buy-now, price, compare-at, SKU, availability, breadcrumb and related products. Reports measured:false on a non-product route.', { ...PROBE_TAB_PROPERTIES }, [], [], 'tabId'],
  ['anti.qa.cart_contract', 'Check the cart page: the quantity (+ / − / input), remove and checkout controls exist, and the checkout target is usable (checkout-target-invalid for /[object Object], undefined, empty or #). Passive by default: reads /cart.js and the controls and clicks nothing. exerciseCart:true clicks + then − on the first line, watches for the /cart/change|update request and the quantity change (cart-control-no-request when a click sends nothing) and puts the quantity back; allowRemove:true also clicks the remove control and adds the line back. An empty cart returns measured:false with QA_EMPTY_CART_NOT_EXERCISED unless autoSeed:true is set. Reports measured:false on a non-cart route.', { ...PROBE_TAB_PROPERTIES, exerciseCart: { type: 'boolean', description: 'Click + then − on the first cart line and restore the quantity (changes the cart temporarily)' }, allowRemove: { type: 'boolean', description: 'With exerciseCart: also click the remove control of the first line, then add the line back' }, autoSeed: { type: 'boolean', description: 'When the cart is empty, discover an available product variant, add 1 item via /cart/add.js and reload /cart before measuring' } }, [], [], 'tabId'],
  ['anti.qa.menu_depth', 'Hover or click the header menu (desktop) or open the drawer (mobile) and report how many levels render and are visible. expectedMaxDepth (from the admin navigation tree) above the rendered depth raises menu-level-not-rendered. Hovers real controls, so transient page state changes.', { ...PROBE_TAB_PROPERTIES, expectedMaxDepth: { type: 'number', description: 'Levels the navigation tree defines (1-6)' }, mobile: { type: 'boolean', description: 'Probe the mobile drawer instead of the desktop menu' } }, [], [], 'tabId'],
  ['anti.qa.page_structure', 'Classify the page sections (hero, category rail, product rail, banner, USP, testimonial, blog, newsletter, brands, footer) and grade the home structure rules: 6-10 sections, hero first, newsletter/brands after the first product rail, at most two consecutive banners, no repeated role back to back, footer last.', { ...PROBE_TAB_PROPERTIES, rules: { type: 'object', description: 'Overrides for the built-in home structure rules (merged over the defaults)' }, viewportHeight: { type: 'number', description: 'Viewport height in px for the page-height and first-product-rail rules (default: measured)' } }, [], [], 'tabId'],
  ['anti.qa.pick_product', 'Crawl product links from /collections/all and return the handles that best exercise a risky layout: max-variants, long-title, sold-out or no-image. Use the first handle as the product page for the PDP probes.', { ...PROBE_TAB_PROPERTIES, strategy: { type: 'string', enum: ['max-variants', 'long-title', 'sold-out', 'no-image'] }, sampleLimit: { type: 'number', description: 'Products to inspect (default 40, max 200)' } }, ['strategy'], [], 'tabId'],
  ['anti.perf.lighthouse', 'Run Lighthouse (DevTools engine) on a URL under an AntiFan tab\'s cookies, in a separate headless Chrome (the tab is untouched) - e.g. an unpublished Sapo theme via preview_theme_id. Returns scores, FCP/LCP/TBT/CLS/SI, environment.benchmarkIndex, lighthouseVersion and the JSON report path. May take 30-90 s: otherwise status running + a jobId for anti.perf.lighthouse_result. Cookies are never returned. Writes one new .json in the workspace.', { tabId: { type: 'string', description: 'Tab whose cookies are used (default: the bound tab)' }, url: { type: 'string', description: 'http(s) URL to audit (default: the tab current URL)' }, formFactor: { type: 'string', enum: ['mobile', 'desktop'], description: 'Default mobile' }, categories: { type: 'array', items: { type: 'string', enum: ['performance', 'accessibility', 'best-practices', 'seo'] }, description: 'Default ["performance"]' }, outputPath: { type: 'string', description: 'New .json file, one folder below the workspace root (default perf-reports/lighthouse-<time>-<formFactor>.json); protected names (node_modules, .git, .env*) are refused' }, expectRequestContains: { type: 'string', description: 'Count requests whose URL contains this text (e.g. "themes/1182261/assets") and report them as matchingRequests' }, timeoutMs: { type: 'number', description: 'Hard limit of the run, 30000-300000, default 180000' }, waitMs: { type: 'number', description: 'How long this call waits for the result, 0-25000, default 20000' } }, [], [], 'tabId'],
  ['anti.perf.lighthouse_result', 'Fetch the state/result of an anti.perf.lighthouse run by jobId, waiting up to waitMs for it to finish.', { jobId: { type: 'string' }, waitMs: { type: 'number', description: '0-25000, default 20000' } }, ['jobId']],
  ['theme.package_check', 'Offline dry run of a theme package before upload: required entries, residue and forbidden brand words, secret patterns, asset reference existence, settings schema shape and, with formBefore/formAfter, a Partners form diff (price changes, Notes without diacritics). Lists a zip without extracting it. Reads only inside the bound workspace.', { workspaceRoot: { type: 'string', description: 'Theme root; must equal or sit inside the bound workspace' }, zipPath: { type: 'string', description: 'Workspace-relative path of the exported zip to list and scan' }, expectedBrand: { type: 'string', description: 'Brand name the package must carry' }, forbiddenWords: { type: 'array', items: { type: 'string' }, description: 'Words (base-theme brand, client names) that must not appear' }, formBefore: { type: 'object', description: 'Partners form values before the edit (field -> value)' }, formAfter: { type: 'object', description: 'Partners form values after the edit (field -> value)' }, allowNonTheme: { type: 'boolean', description: 'Accept a workspace root without theme markers' } }],
  ['anti.inspect.page_inventory', 'Scan entire physical page structure from y=0 to scrollHeight, returning list of all sections, coordinates, heights, and layout groups (chống sót header/footer/newsletter).', { tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } }, [], [], 'tabId'],
  ['anti.inspect.style_diff', 'Compare computed CSS styles and box-model metrics between elements on two tabs (or two selectors).', { selector: { type: 'string', description: 'CSS selector of target element on tab 1' }, comparisonSelector: { type: 'string', description: 'CSS selector on tab 2 (defaults to selector)' }, tabId: { type: 'string' }, comparisonTabId: { type: 'string' }, properties: { type: 'array', items: { type: 'string' }, description: 'CSS properties to compare' } }, ['selector'], [], 'tabId'],
  ['anti.spec.validate_gate', 'Validate HTML Specification against target page to certify HTML_SPEC_READY status before theme compilation.', { specTabId: { type: 'string' }, targetTabId: { type: 'string' }, tolerance: { type: 'number' } }, ['specTabId']],
  ['anti.agent.sequence', 'Execute an atomic multi-step action sequence (navigate, click, type, scroll, hover, pressKey, wait, screenshot, snapshot) in 1 roundtrip with auto-wait and navigation guards. Supply the steps as `actions` or as its alias `steps`, never both. Each step names its kind with `type` or its alias `action` (never both with different values) and can address an element with ref, selector or locator. Pause with { "type": "wait", "waitMs": 600 } (1-10000 ms); press keys with { "type": "pressKey", "key": "Escape" }.', { actions: SEQUENCE_STEPS_PROPERTY, steps: { ...SEQUENCE_STEPS_PROPERTY, description: 'Alias of actions; mutually exclusive with it' }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] }, stopOnError: { type: 'boolean' } }, [], [{ required: ['actions'] }, { required: ['steps'] }], 'tabId'],
  ['anti.artifact.read', 'Read an authorized artifact by ID with bounded chunk size (clamped to max 32KB per frame).', { artifactId: { type: 'string' }, offset: { type: 'number' }, limit: { type: 'number' } }, ['artifactId']],
  ['anti.artifact.stat', 'Retrieve metadata and size information for an authorized artifact.', { artifactId: { type: 'string' } }, ['artifactId']],
  ['browser.set-viewport', 'Set the bound Chromium tab viewport dimensions and device emulation.', { width: { type: 'number' }, height: { type: 'number' }, mobile: { type: 'boolean' }, deviceScaleFactor: { type: 'number' }, tabId: { type: 'string' }, reload: { type: 'boolean' }, hideScrollbar: { type: 'boolean', description: 'Hide the page scrollbars while the viewport override is applied, so the measured clientWidth equals the requested width (the result reports clientWidth)' } }, ['width', 'height'], [], 'tabId'],
  ['browser.get-viewport', 'Get the bound Chromium tab viewport dimensions, DPR, device preset, and layout surface state without applying overrides.', { tabId: { type: 'string' } }, [], [], 'tabId'],
  ['browser.wait', 'Deterministic wait for selector, url, navigation, dom-stable, network, actionability, generation, images-settled, timeout, or legacy condition states. The condition is inferred from selector, ref, urlPattern/url or minGeneration when neither condition nor type is given, and from timeout, ms or a bare timeoutMs (a plain duration in milliseconds) as condition timeout; an explicit condition or type is never overridden. The result reports conditionInferred and aliasApplied (timeout/ms folded onto timeoutMs). A wait whose deadline elapses unmet answers { satisfied: false, timedOut: true, requestedTimeoutMs, maxTimeoutMs } instead of an error; clamped: true appears only when the request exceeded the cap.', { condition: { type: 'string', enum: ['selector', 'url', 'navigation', 'dom-stable', 'network', 'actionability', 'generation', 'ref', 'document_loaded', 'url_match', 'network_idle', 'dom_stable', 'images-settled', 'timeout'], description: 'Wait condition to evaluate: selector | url | navigation | dom-stable | network | actionability | generation | images-settled | timeout (or legacy aliases)' }, type: { type: 'string', enum: ['selector', 'url', 'navigation', 'dom-stable', 'network', 'actionability', 'generation', 'ref', 'document_loaded', 'url_match', 'network_idle', 'dom_stable', 'images-settled', 'timeout'], description: 'Alias for condition' }, selector: { type: 'string', description: 'CSS selector to wait for' }, ref: { type: 'string', description: 'Semantic reference token (@e1) to wait for' }, urlPattern: { type: 'string', description: 'URL pattern or substring to match' }, url: { type: 'string', description: 'Alias for urlPattern' }, minGeneration: { type: 'number', description: 'Minimum document generation to wait for (generation or navigation condition)' }, state: { type: 'string', enum: ['attached', 'visible', 'actionable', 'detached', 'hidden'] }, timeoutMs: { type: 'number', description: 'Timeout in milliseconds (5000 default, 30000 max); with no target or condition it is the duration to sleep (condition timeout)' }, timeout: { type: 'number', description: 'Alias for timeoutMs; sent without a condition it means sleeping that many milliseconds (condition timeout)' }, ms: { type: 'number', description: 'Alias for timeoutMs; sent without a condition it means sleeping that many milliseconds (condition timeout)' }, idleWindowMs: { type: 'number', description: 'Debounce idle window in milliseconds (500 default)' }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } }, [], { anyOf: [{ required: ['condition'] }, { required: ['type'] }, { required: ['selector'] }, { required: ['ref'] }, { required: ['urlPattern'] }, { required: ['url'] }, { required: ['minGeneration'] }, { required: ['timeout'] }, { required: ['ms'] }, { required: ['timeoutMs'] }] }, 'tabId'],
  ['file.read', 'Read a file relative to the authoritative workspace root.', { path: { type: 'string' }, maxBytes: { type: 'number' } }, ['path']],
  ['file.write', 'Write a file relative to the authoritative workspace root with boundary enforcement.', { path: { type: 'string' }, content: { type: 'string' } }, ['path', 'content']],
  ['anti.theme.resolve_element', 'Map a live DOM element to bounded, correlated local theme source candidates.', { selector: { type: 'string' }, ref: { type: 'string' }, workspaceRoot: { type: 'string' }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } }, [], [], 'tabId'],
  ['anti.inspect.matched_styles', 'Inspect live CDP matched CSS and classify active versus overridden declarations.', { nodeId: { type: 'number' }, selector: { type: 'string' }, ref: { type: 'string' }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] }, stylesheetUrlMap: { type: 'object' } }, [], [], 'tabId'],
  ['anti.inspect.responsive_matrix', 'Probe document and target overflow at the standard responsive widths 320, 375, 768, 1024, 1440, 1920 and 2560 (or customBreakpoints). viewports appends extra {w,h} sizes (landscape phone, short laptop) to the standard widths.', { selector: { type: 'string' }, tabId: { type: 'string' }, customBreakpoints: { type: 'array', items: { type: 'object' } }, viewports: SWEEP_VIEWPORTS_PROPERTY }, [], [], 'tabId'],
  ['anti.theme.await_cdn_sync', 'Poll the storefront copy of one static asset until its SHA-256 matches the local workspace file, then optionally reload the bound tab. A .liquid file is never served as-is: pass expectContains / expectNotContains and the compiled asset (the name without .liquid) is polled until every expected string is present and every forbidden string is absent. Reads only inside the bound workspace; lastError says why a poll did not match.', { assetPath: { type: 'string', description: 'Workspace-relative or filename asset path (e.g. assets/theme.css or theme.css)' }, asset: { type: 'string', description: 'Alias of assetPath' }, workspaceRoot: { type: 'string' }, allowNonTheme: { type: 'boolean', description: 'Accept a workspace root without theme markers' }, timeoutMs: { type: 'number', description: 'Polling timeout in milliseconds (default 15000, max 25000)' }, pollIntervalMs: { type: 'number' }, reloadOnMatch: { type: 'boolean' }, expectContains: { type: 'array', items: { type: 'string' }, description: 'Strings that must all appear in the served asset; required for .liquid assets, optional hash-match refinement otherwise' }, expectNotContains: { type: 'array', items: { type: 'string' }, description: 'Strings that must all be absent from the served asset' }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } }, [], { anyOf: [{ required: ['assetPath'] }, { required: ['asset'] }] }, 'tabId'],
  ['anti.qa.batch_matrix', 'Sequentially navigate and sweep up to 20 routes of the bound storefront (same origin only) across responsive breakpoints in the bound tab, then return the tab to its starting page. A route with an unmeasured width reports passed: null. When routes x widths exceed the per-call budget, whole routes run in order and the result lists the rest in remainingRoutes: call again with exactly those routes.', { routes: { type: 'array', items: { type: 'string' }, description: 'Storefront URLs or paths to scan sequentially in the bound tab' }, breakpoints: { type: 'array', items: { type: 'number' }, description: 'Viewport widths in CSS px (default [320, 375, 768, 1024, 1440, 1920, 2560])' }, viewports: SWEEP_VIEWPORTS_PROPERTY, tabId: { type: 'string' } }, ['routes'], [], 'tabId'],
  ['anti.verification.record_claim', 'Record a live verification claim as UNVERIFIED with explicit proof obligations.', { claim: { type: 'string' }, category: { type: 'string', enum: ['INTERACTION', 'LAYOUT', 'RESPONSIVE', 'CUSTOM', 'VISUAL'] }, actor: { type: 'string', enum: ['agent', 'user'] }, tabId: { type: 'string' }, selector: { type: 'string' }, expectedHeight: { type: 'number' }, expectedSections: { type: 'number' }, tolerance: { type: 'number' }, proofObligations: { type: 'array', maxItems: 50, items: { type: 'object', properties: { id: { type: 'string' }, metric: { type: 'string', description: 'Obligation metric identifier (required)' }, tolerance: { type: 'number' }, critical: { type: 'boolean' }, expected: {} }, required: ['metric'] } }, linkedIssueId: { type: 'string' } }, ['claim', 'tabId', 'category']],
  ['anti.verification.verify_claim', 'Evaluate a recorded claim against fresh live browser evidence and persist an authoritative receipt.', { claimId: { type: 'string' }, witnessObservation: { type: 'string' }, semanticFailureObservation: { type: 'string' } }, ['claimId']],
  ['anti.theme.export_clean', 'Materialize, sanitize (Livewire/SSR blobs and unhydrated modals stripped), and export clean static theme HTML directly to workspace file. materializeDataSrc:true also swaps lazy data-src/data-srcset into live sources during the walk.', { outputPath: { type: 'string' }, selector: { type: 'string' }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] }, clean: { type: 'boolean', default: true }, materialize: { type: 'boolean', default: true }, materializeDataSrc: { type: 'boolean' } }, ['outputPath'], [], 'tabId'],
  ['anti.browser.dump_dom', 'Stream clean or raw page DOM directly to a workspace file with zero MCP transport truncation and Windows-safe atomic writes. materializeDataSrc:true also swaps lazy data-src/data-srcset into live sources during the walk.', { outputPath: { type: 'string' }, selector: { type: 'string' }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] }, clean: { type: 'boolean', default: true }, materialize: { type: 'boolean', default: true }, materializeDataSrc: { type: 'boolean' } }, ['outputPath'], [], 'tabId'],
  ['anti.verification.list', 'List recorded verification claims and their current verdicts.', { verdict: { type: 'string', enum: ['VERIFIED', 'PARTIAL', 'REJECTED', 'INCONCLUSIVE', 'UNVERIFIED'] }, actor: { type: 'string', enum: ['agent', 'user'] }, tabId: { type: 'string' }, stalemateState: { type: 'string', enum: ['ACTIVE', 'STALEMATE', 'EXEMPTION_WAIVED'] }, limit: { type: 'number' } }],
  ['core.query', 'Query the local Super Core evidence store: anchored claims filtered by text/platform/unit/kind. Platform filter excludes untagged claims unless includeGlobal.', { text: { type: 'string' }, platform: { type: 'string' }, unitId: { type: 'string' }, unitIds: { type: 'array', items: { type: 'string' } }, kind: { type: 'string' }, limit: { type: 'number' }, includeGlobal: { type: 'boolean' } }],
  ['core.context_pack', 'Build a Context Pack for a task: relevant claims, unresolved conflicts, unknowns, permission scope. Packs dedupe on (task, platform, sessionId, scope). diagnostics=true piggybacks store hygiene (stale claims, knowledge gaps, PENDING adjudication candidates) onto the pack.', { task: { type: 'string' }, platform: { type: 'string' }, unitIds: { type: 'array', items: { type: 'string' } }, limit: { type: 'number' }, sessionId: { type: 'string' }, includeGlobal: { type: 'boolean' }, diagnostics: { type: 'boolean' }, scope: { type: 'string', description: 'Project root (absolute path) whose units rank first. A preference, not a filter: cross-project claims still fill the pack.' } }, ['task']],
  ['core.recommend', 'Recommend from evidence: Context Pack + recommendation or explicit abstention.', { task: { type: 'string' }, platform: { type: 'string' }, unitIds: { type: 'array', items: { type: 'string' } }, sessionId: { type: 'string' }, includeGlobal: { type: 'boolean' }, scope: { type: 'string', description: 'Project root (absolute path) whose units rank first. A preference, not a filter: cross-project claims still fill the pack.' } }, ['task']],
  ['core.receipt', 'Issue a Decision Receipt binding task context and evidence revisions. Refused when Core unavailable.', { task: { type: 'string' }, packId: { type: 'string' }, recommendation: { type: 'string' }, abstained: { type: 'boolean' } }, ['task', 'recommendation']],
  ['core.ingest_outcome', 'Ingest a verified outcome as a case + pending candidate (never auto-promoted). packIds links the case to the packs the task used.', { task: { type: 'string' }, context: { type: 'string' }, outcome: { type: 'string' }, verificationRef: { type: 'string' }, unitId: { type: 'string' }, platform: { type: 'string' }, packIds: { type: 'array', items: { type: 'string' } }, linkKind: { type: 'string', enum: ['session', 'leader-job', 'manual'] }, lesson: { type: 'string' }, projectRoot: { type: 'string' } }, ['task', 'outcome']],
  ['core.adjudicate', 'Adjudicate a candidate (PROMOTE/REJECT/SUPERSEDE) with explicit authority. Refused when Core unavailable.', { candidateId: { type: 'string' }, decision: { type: 'string', enum: ['PROMOTE', 'REJECT', 'SUPERSEDE'] }, authority: { type: 'string' }, rationale: { type: 'string' }, scope: { type: 'string', enum: ['production', 'acceptance-test'] } }, ['candidateId', 'decision', 'authority']],
  ['core.stats', 'Return Super Core store counts for verification.', {}],
  ['core.health', 'Aggregated Core Health: status, reasonCode, stats, audit, decay and phase gates. Read-only.', { staleDays: { type: 'number' } }],
  ['core.reuse_metric', 'Historical reuse for a task: found + injected + outcome-linked counts, each witnessed by rows. Read-only.', { task: { type: 'string' }, limit: { type: 'number' } }, ['task']],
  ['core.domain', 'Return a domain view (units, claims, eligible skills, gaps) or insufficient-evidence.', { name: { type: 'string' } }, ['name']],
  ['core.invalidate', 'Mark claims stale when their source changed or was deleted.', { entryId: { type: 'string' }, path: { type: 'string' } }],
  ['core.revoke', 'Revoke claims derived from a restricted source (permission propagation).', { entryId: { type: 'string' }, path: { type: 'string' } }],
  ['core.snapshot', 'Create a release snapshot for regression/rollback.', { note: { type: 'string' } }],
  ['core.rollback', 'Restore claims/candidates to a release snapshot.', { releaseId: { type: 'string' } }, ['releaseId']],
  // v4: Experience Graph
  ['core.record_experience_node', 'Record an experience graph node (CLIENT_REQUEST, PROJECT, TASK, CONTEXT, DECISION, IMPLEMENTATION, ARTIFACT, VERIFICATION, PRODUCTION, FEEDBACK, LESSON).', { kind: { type: 'string' }, refId: { type: 'string' }, label: { type: 'string' }, context: { type: 'string' } }, ['kind']],
  ['core.record_experience_edge', 'Record an experience graph edge between two nodes.', { fromNodeId: { type: 'string' }, toNodeId: { type: 'string' }, kind: { type: 'string' }, evidence: { type: 'string' } }, ['fromNodeId', 'toNodeId', 'kind']],
  ['core.experience_chain', 'Traverse the experience graph from a node (BFS, depth-bounded).', { fromNodeId: { type: 'string' }, depth: { type: 'number' } }, ['fromNodeId']],
  // v4: Anti-Pattern Library
  ['core.record_anti_pattern', 'Record an anti-pattern: what not to do, symptoms, evidence, affected platform, replacement.', { name: { type: 'string' }, whatNotToDo: { type: 'string' }, symptoms: { type: 'string' }, evidence: { type: 'string' }, affectedPlatform: { type: 'string' }, replacement: { type: 'string' } }, ['name']],
  ['core.anti_patterns', 'List anti-patterns, optionally filtered by platform/status. Newest first; pages of limit (default 100, max 1000) from offset.', { platform: { type: 'string' }, status: { type: 'string' }, limit: { type: 'number' }, offset: { type: 'number' } }],
  // v4: Workaround Library
  ['core.record_workaround', 'Record a workaround: problem, condition, solution, reason, platform, version, evidence.', { problem: { type: 'string' }, condition: { type: 'string' }, solution: { type: 'string' }, reason: { type: 'string' }, platform: { type: 'string' }, version: { type: 'string' }, evidence: { type: 'string' } }, ['problem']],
  ['core.workarounds', 'List workarounds, optionally filtered by platform/stillValid. Newest first; pages of limit (default 100, max 1000) from offset.', { platform: { type: 'string' }, stillValid: { type: 'boolean' }, limit: { type: 'number' }, offset: { type: 'number' } }],
  // v4: Fix Patterns
  ['core.record_fix_pattern', 'Record a fix pattern: before, after, why, evidence, lesson.', { before: { type: 'string' }, after: { type: 'string' }, why: { type: 'string' }, evidence: { type: 'string' }, lesson: { type: 'string' } }],
  ['core.fix_patterns', 'List fix patterns. Newest first; pages of limit (default 50, max 1000) from offset.', { platform: { type: 'string' }, limit: { type: 'number' }, offset: { type: 'number' } }],
  // v4: Case-Based Reasoning
  ['core.find_similar', 'Find similar claims, cases, decisions, anti-patterns, workarounds, fix patterns for a task. Platform filter excludes untagged rows unless includeGlobal.', { task: { type: 'string' }, platform: { type: 'string' }, limit: { type: 'number' }, includeGlobal: { type: 'boolean' } }, ['task']],
  // v4: Uncertainty Engine
  ['core.classify_uncertainty', 'Classify uncertainty level for a claim or task.', { claimId: { type: 'string' }, task: { type: 'string' } }],
  // v4: Knowledge Decay
  ['core.decay_check', 'Check for stale/aging claims beyond a threshold.', { staleDays: { type: 'number' } }],
  ['core.corpus_audit', 'Run a corpus completion audit (read-only evaluation).', {}],
  ['core.candidates', 'List adjudication candidates (default PENDING). triage=true adds age/duplicate/recommendation fields.', { status: { type: 'string' }, limit: { type: 'number' }, triage: { type: 'boolean' } }],
  ['core.mark_injected', 'Record the claim ids a pack actually rendered into a session (the only writer of claims.lastSeen).', { packId: { type: 'string' }, sessionId: { type: 'string' }, projectRoot: { type: 'string' }, claimIds: { type: 'array', items: { type: 'string' } } }, ['packId', 'claimIds']],
  ['core.reinforce', 'Reinforce claims that a verified outcome or receipt relied on (idempotent per UTC day).', { claimIds: { type: 'array', items: { type: 'string' } }, reason: { type: 'string', enum: ['outcome', 'receipt', 'manual'] }, day: { type: 'string' } }, ['claimIds', 'reason']],
  ['core.search_index', 'Index first: compact rows (id, kind, title, score) across claims/candidates. Fetch bodies only for chosen ids with core.get_many.', { text: { type: 'string' }, platform: { type: 'string' }, scope: { type: 'string' }, kinds: { type: 'array', items: { type: 'string' } }, limit: { type: 'number' } }, ['text']],
  ['core.timeline', 'Rows around an index id, ordered by time.', { anchorId: { type: 'string' }, before: { type: 'number' }, after: { type: 'number' } }, ['anchorId']],
  ['core.get_many', 'Full bodies and evidence anchors for ids chosen from core.search_index (max 50).', { ids: { type: 'array', items: { type: 'string' } }, maxIds: { type: 'number' } }, ['ids']],
  ['core.record_unknown', 'Record an open question Core could not verify (deduplicated by normalized question).', { domain: { type: 'string' }, question: { type: 'string' }, scope: { type: 'string' }, platform: { type: 'string' }, severity: { type: 'string', enum: ['low', 'medium', 'high', 'critical'] }, requiredAuthority: { type: 'string' }, requiredConfidence: { type: 'string' }, probes: { type: 'array', items: { type: 'object' } } }, ['domain', 'question']],
  ['core.update_unknown', 'Compare-and-swap update of an unknown (expectedRevision); resolve with evidence.', { unknownId: { type: 'string' }, expectedRevision: { type: 'number' }, status: { type: 'string', enum: ['open', 'investigating', 'blocked', 'contradicted', 'resolved'] }, severity: { type: 'string', enum: ['low', 'medium', 'high', 'critical'] }, supporting: { type: 'array', items: { type: 'string' } }, contradicting: { type: 'array', items: { type: 'string' } }, resolution: { type: 'object' } }, ['unknownId', 'expectedRevision']],
  ['core.unknowns', 'List recorded unknowns (open questions). Newest first.', { status: { type: 'string', enum: ['open', 'investigating', 'blocked', 'contradicted', 'resolved'] }, platform: { type: 'string' }, scope: { type: 'string' }, limit: { type: 'number', description: 'Rows per page (default 100; fix_patterns 50; max 1000)' }, offset: { type: 'number', description: 'Rows to skip, newest first' } }],
  ['core.adjudicate_batch', 'Adjudicate several candidates in one call; authority is mandatory and still human-granted.', { items: { type: 'array', items: { type: 'object' } }, authority: { type: 'string' }, scope: { type: 'string', enum: ['production', 'acceptance-test'] } }, ['items', 'authority']],
  ['core.upsert_session_summary', 'Store the summary of a session segment (request/investigated/learned/completed/nextSteps/notes).', { sessionId: { type: 'string' }, segment: { type: 'number' }, projectRoot: { type: 'string' }, request: { type: 'string' }, investigated: { type: 'string' }, learned: { type: 'string' }, completed: { type: 'string' }, nextSteps: { type: 'string' }, notes: { type: 'string' } }, ['sessionId']],
  ['core.last_summary', 'Newest stored session summary for a project root.', { projectRoot: { type: 'string' } }],
  ['core.knowledge_gaps', 'Classify per-platform knowledge gaps: NO_EVIDENCE (never had claims), STALE (claims exist, none fresh), CONFLICTED (claims + unresolved conflicts), NONE.', { staleDays: { type: 'number' } }],
  // v4: Phase Gates
  ['core.check_phase_gate', 'Check a phase gate (coverage, evidence, conflict, temporal, promotion, regression).', { phase: { type: 'string' }, gate: { type: 'string' } }, ['phase', 'gate']],
  ['core.resolve_conflict', 'Resolve or classify a conflict (GENERAL_RULE, CONTEXTUAL_RULE, LEGACY_RULE, EXCEPTION, CONFLICTED, UNRESOLVED).', { id: { type: 'string' }, classification: { type: 'string', enum: ['GENERAL_RULE', 'CONTEXTUAL_RULE', 'LEGACY_RULE', 'EXCEPTION', 'CONFLICTED', 'UNRESOLVED'] }, note: { type: 'string' }, resolved: { type: 'boolean' } }, ['id', 'classification']],
  // v4: Core Regression
  ['core.record_regression', 'Record a core regression definition; core.replay_regression re-executes its checks against live state and writes the result.', { newKnowledge: { type: 'string' }, affectedRules: { type: 'array', items: { type: 'string' } }, affectedCases: { type: 'array', items: { type: 'string' } }, affectedRecommendations: { type: 'array', items: { type: 'string' } }, checks: { type: 'array', items: { type: 'object' } } }],
  ['core.replay_regression', 'Re-execute a recorded regression\'s checks against live state and write replayResult + replayedAt.', { regressionId: { type: 'string' } }, ['regressionId']],
  ['core.record_observation', 'Record a raw observation (source, kind, payload) into the learning loop.', { source: { type: 'string' }, kind: { type: 'string' }, payload: {} }, ['source', 'kind']],
  // v4: Principles
  ['core.record_principle', 'Record a personal engineering principle. Needs source (where the lesson came from, e.g. "leader-session:2026-11-03:user correction about X") or derivedFrom (JSON list of anchors); a principle without either is refused.', { statement: { type: 'string' }, source: { type: 'string' }, derivedFrom: { type: 'string' } }, ['statement']],
  ['core.principles', 'List principles. Newest first; pages of limit (default 100, max 1000) from offset.', { status: { type: 'string' }, limit: { type: 'number' }, offset: { type: 'number' } }],
  // v4: Hidden Requirements
  ['core.record_hidden_requirement', 'Record a hidden requirement inferred from a task.', { task: { type: 'string' }, explicitReq: { type: 'string' }, inferredReq: { type: 'string' }, likelihood: { type: 'string' }, evidence: { type: 'string' } }, ['task']],
  ['core.hidden_requirements', 'List hidden requirements. Newest first; pages of limit (default 100, max 1000) from offset.', { task: { type: 'string' }, limit: { type: 'number' }, offset: { type: 'number' } }],
  // v4: Commercial Intelligence
  ['core.record_commercial', 'Record commercial intelligence for a task type.', { taskType: { type: 'string' }, quote: { type: 'number' }, scope: { type: 'string' }, estimate: { type: 'number' }, actual: { type: 'number' }, risk: { type: 'string' }, revisionCount: { type: 'number' } }, ['taskType']],
  ['core.commercial_intel', 'List commercial intelligence records. Newest first; pages of limit (default 100, max 1000) from offset.', { taskType: { type: 'string' }, limit: { type: 'number' }, offset: { type: 'number' } }],
  // v4: Tool Intelligence
  ['core.record_tool', 'Record tool intelligence.', { name: { type: 'string' }, problemSolved: { type: 'string' }, workflowStage: { type: 'string' }, inputs: { type: 'string' }, outputs: { type: 'string' }, failureModes: { type: 'string' }, timeSaved: { type: 'number' }, maintenanceCost: { type: 'number' }, roi: { type: 'number' }, usageFrequency: { type: 'string' } }, ['name']],
  ['core.tool_intel', 'List tool intelligence records. Newest first; pages of limit (default 100, max 1000) from offset.', { status: { type: 'string' }, limit: { type: 'number' }, offset: { type: 'number' } }],
  // v4: Archetypes
  ['core.record_archetype', 'Record a project archetype.', { name: { type: 'string' }, platform: { type: 'string' }, maturityLevel: { type: 'number' }, evidence: { type: 'array', items: { type: 'string' } } }, ['name']],
  ['core.archetypes', 'List archetypes. Newest first; pages of limit (default 100, max 1000) from offset.', { platform: { type: 'string' }, limit: { type: 'number' }, offset: { type: 'number' } }],
  // v4: Platform Semantics
  ['core.record_platform_semantic', 'Record a platform semantic fact.', { platform: { type: 'string' }, semanticRole: { type: 'string' }, propertyName: { type: 'string' }, cssFact: { type: 'string' }, semanticTruth: { type: 'string' }, evidence: { type: 'string' } }, ['platform', 'semanticRole']],
  ['core.platform_semantics', 'List platform semantics. Newest first; pages of limit (default 100, max 1000) from offset.', { platform: { type: 'string' }, semanticRole: { type: 'string' }, limit: { type: 'number' }, offset: { type: 'number' } }],
  // v4: Practice Parity
  ['core.record_practice_parity', 'Record declared vs observed practice parity.', { practice: { type: 'string' }, declared: { type: 'string' }, observed: { type: 'string' }, gap: { type: 'string' }, evidence: { type: 'string' } }, ['practice']],
  ['core.practice_parity', 'List practice parity records. Newest first; pages of limit (default 100, max 1000) from offset.', { practice: { type: 'string' }, limit: { type: 'number' }, offset: { type: 'number' } }],
  // v4: Skill Genealogy
  ['core.record_skill_version', 'Record a skill version/failure/fix/production event.', { skillId: { type: 'string' }, version: { type: 'string' }, failure: { type: 'string' }, fix: { type: 'string' }, production: { type: 'string' } }, ['skillId']],
  ['core.skill_genealogy', 'List skill version history.', { skillId: { type: 'string' } }, ['skillId']],
  // v4: Enriched Context Pack & Receipt
  ['core.context_pack_v2', 'Build an enriched Context Pack: claims + rules + historical cases + pitfalls + workarounds + recommended pattern + uncertainty + confidence.', { task: { type: 'string' }, platform: { type: 'string' }, unitIds: { type: 'array', items: { type: 'string' } }, limit: { type: 'number' }, sessionId: { type: 'string' }, includeGlobal: { type: 'boolean' }, scope: { type: 'string', description: 'Project root (absolute path) whose units rank first. A preference, not a filter: cross-project claims still fill the pack.' } }, ['task']],
  ['core.receipt_v2', 'Issue an enriched Decision Receipt: evidence revisions + why + historical cases + risks + alternatives + uncertainty + confidence.', { task: { type: 'string' }, packId: { type: 'string' }, recommendation: { type: 'string' }, abstained: { type: 'boolean' }, platform: { type: 'string' } }, ['task', 'recommendation']],
  // Terminal PTY sessions: registered under their own names, so dispatch is
  // unchanged and no routing row is needed.
  ['terminal.write', 'Write to one of your terminal split panes (never your own). Send input (plain text, newline submits); a Leader may instead send key, keys or message (a one-line chat message to a pane running the agent CLI). A sleeping pane is woken first. The result carries written, writtenAt (the afterEventAt for terminal.wait run-idle) and, for a prompt typed into an idle OMP, delivery started | pending | not_running; written:false means no live shell took the input: check terminal.list before retrying. A Leader may write to any live terminal except its own (a busy run needs force:true, an ended OMP shell:true). A worker\'s theme-CLI lines are judged like its bash tool: a refused one returns POLICY_DENIED with a REFUSED_THEME_* refusalCode; report NEEDS_INPUT to your Leader. A worker may type only plain text, Enter, Backspace, Tab, Esc and Ctrl-C; a line ending in a continuation (backtick, backslash, caret, pipe, ampersand, comma, open quote or bracket) or one that cannot be read back is refused: send prose to an agent pane with message, scripts via a file.', { sessionId: { type: 'string', description: 'Target terminal session ID' }, input: { type: 'string', description: 'Data/commands to write into PTY stdin (plain text; for Enter, Esc, Ctrl-C or the arrow keys a Leader passes key or keys instead)' }, key: { type: 'string', enum: ['enter', 'esc', 'ctrl-c', 'tab', 'up', 'down', 'right', 'left'], description: 'Leader only, instead of input: one key sent as the terminal sends it (enter, esc, ctrl-c, tab, up, down, left, right). Use it to close an OMP ask dialog (esc) or submit a prompt already sitting in the input box (enter)' }, keys: { type: 'array', items: { type: 'string', enum: ['enter', 'esc', 'ctrl-c', 'tab', 'up', 'down', 'right', 'left'] }, maxItems: 16, description: 'Leader only, instead of input: several keys in order, sent as one write (esc only as the last key: an Esc followed by another key in the same write reads as Alt+key). worker-status / wait-workers give the list that answers a worker\'s ask dialog as ask.questions[].answerKeys[option], e.g. ["down","down","enter"]' }, message: { type: 'string', description: 'Leader only, instead of input, key and keys: a one-line chat message to a pane whose foreground is the agent CLI' }, force: { type: 'boolean', description: 'Leader only: write even while the target OMP run is running (the input lands inside the running prompt)' }, shell: { type: 'boolean', description: 'Leader only: type into the terminal shell on purpose even though its OMP has ended (otherwise OMP_NOT_RUNNING; an input that begins with "omp " is always allowed)' }, deliveryWaitMs: { type: 'number', description: 'Leader only: how long to wait, after a prompt typed into an idle OMP, for a run to start (default 5000, maximum 7000, shortened to the call budget; 0 skips the check). The result then carries delivery "started", "pending" (not a failure) or "not_running"' } }, ['sessionId'], [{ required: ['input'] }, { required: ['key'] }, { required: ['keys'] }, { required: ['message'] }]],
  ['terminal.resize', 'Resize terminal rows and columns for one of your terminal split panes (the panes under the terminal you run in)', { sessionId: { type: 'string', description: 'Target terminal session ID' }, cols: { type: 'number', description: 'Terminal columns' }, rows: { type: 'number', description: 'Terminal rows' } }, ['sessionId', 'cols', 'rows']],
  ['terminal.wait', 'Wait for output-match pattern, process exit, silence, or run-idle on one of your terminal split panes (the panes under the terminal you run in). condition may be left out when pattern (output-match), silenceMs (silence), or sessionIds / minRunSeq / afterEventAt (run-idle) names it. run-idle waits until the OMP run in that terminal is idle, waiting for the user, or ended and returns the run snapshot; minRunSeq is the run counter the run must have reached, afterEventAt (pass the writtenAt of your terminal.write) counts only a run whose lastEventAt is newer than it and that completed at least one turn, so a leftover file or a fresh session that has not taken your prompt yet never satisfies it. run-idle also accepts sessionIds (up to 16 terminals) instead of sessionId and answers with the FIRST terminal whose run settled (sessionId, run, sessionIds); call again with the remaining ids for the next one. A SLEEPING session returns immediately with satisfied=false, sleeping=true and code=SESSION_SLEEPING instead of blocking: it is never woken here, write input to wake it. A wait whose own deadline elapses without the condition answers { satisfied: false, timedOut: true, lastSeq, ... } instead of an error; clamped=true appears only when the request exceeded the per-call maximum, returned as maxTimeoutMs', { sessionId: { type: 'string', description: 'Terminal session ID' }, sessionIds: { type: 'array', items: { type: 'string' }, description: 'run-idle only: wait for the first of up to 16 terminals whose run settles, instead of one sessionId' }, condition: { type: 'string', enum: ['output-match', 'exit', 'silence', 'run-idle'], description: 'Optional when pattern, silenceMs, sessionIds, minRunSeq or afterEventAt implies it' }, pattern: { type: 'string', description: 'Regex pattern for output-match' }, sessionGeneration: { type: 'number', description: 'Expected session incarnation' }, afterSeq: { type: 'number', description: 'Sequence cursor' }, silenceMs: { type: 'number', description: 'Silence duration threshold in milliseconds' }, minRunSeq: { type: 'number', description: 'run-idle only: the run counter the OMP run must have reached (runSeq from terminal.list / the run snapshot) before idle counts' }, afterEventAt: { type: 'number', description: 'run-idle only: epoch ms (the writtenAt of your terminal.write). Idle counts only once the run lastEventAt is newer than this and the run completed at least one turn' }, timeoutMs: { type: 'number', description: 'Wait deadline in milliseconds (default and maximum: the per-call maximum, returned as maxTimeoutMs). When it elapses the call answers timedOut=true with lastSeq to continue from through afterSeq; a longer request is shortened and also carries clamped=true' } }, []],
  ['terminal.list', 'List the terminal split panes you may drive: the panes under the terminal you run in (the Space panes such as a sync watcher, and panes you created). The terminal you run in, other terminals, and other projects\' terminals are never listed; `omittedOutOfScopeTerminals` counts them. A Leader terminal (marked by the user) instead lists every live terminal of every project except its own, each row adding `workerOf` (when it is one of your workers) and `run` (the OMP run state read from its run file: state, runSeq, ompSessionId, promptHead, lastEventAt, stale), plus `hookSha256` (the run-state hook build that terminal\'s OMP runs) and `hookOutdated` (true when that build differs from the installed one, or reports none: that OMP started before the hooks were reinstalled, so tell the user to restart it; absent when the installed build is unknown). `hooksStale` ([{ id, state, detail }], top level of a Leader result, present only when an OMP hook needs reinstalling) names each hook whose installed copy is MISSING, INSTALLED_CHANGED (differs from what the installer wrote), SOURCE_CHANGED (the source it was built from changed after install), SOURCES_UNREADABLE, or NOT_INSTALLED (the installer knows the hook but the manifest has no row for it): relay it to the user as a reinstall plus new OMP sessions, never run the installer yourself. `daemonOutdated` ({ running, staged, message }) appears for a Leader when the terminal daemon still runs an older bundle than the one staged on disk: relay it to the user as "cần khởi động lại daemon", never restart it yourself (a restart ends every live shell). Rows carry bounded wire summary and incarnation metadata; includeBuffer:false drops the raw output tail (`buffer`) from every row, for polling many terminals', { paged: { type: 'boolean', description: 'Whether to page buffers according to wire budget' }, includeBuffer: { type: 'boolean', description: 'false drops the raw output tail (`buffer`) from every row; default true' } }],
  ['terminal.create', 'Create a new terminal split pane under the terminal you run in (always a new pane, never the user\'s own split). You can only ever drive the panes under your own terminal, so this is the only way to get a shell. Close panes you no longer need with terminal.close. reuse:true returns your own idle pane for the same folder instead of a new one; use it only when that pane is idle, because a pane still running a command receives the input. A Leader terminal (marked by the user) that passes cwd without parentId instead mints a BASE terminal in the project that owns that folder, named by `name`, and registers it as its worker; `minted: { capsuleId }` in the result means this call created the folder\'s project capsule (none existed), which terminal.close { removeMintedProject: true } can remove again when the folder is under a Leader scratch folder. A split minted under a terminal a Leader drives is registered as that Leader\'s worker too, so the theme-push rules that apply to the worker apply in the split', { cwd: { type: 'string', description: 'Working directory of the new pane (defaults to your terminal\'s). A Leader: the project folder to mint the worker terminal in' }, name: { type: 'string', description: 'Leader only: the worker terminal\'s name, shown in the Worker board' }, capsuleId: { type: 'string', description: 'Ignored for an agent: a pane always inherits the workspace of the terminal it splits' }, parentId: { type: 'string', description: 'Omit. An agent always splits its own terminal; any other value is refused' }, initialCols: { type: 'number' }, initialRows: { type: 'number' }, reuse: { type: 'boolean', description: 'Return your own live pane for the same cwd instead of creating one (only when it is idle)' } }],
  ['terminal.close', 'Close one of YOUR terminal split panes (a pane under the terminal you run in) and safely terminate its process tree. The terminal you run in and every terminal outside it are refused. A Leader terminal (marked by the user) may close any live terminal of any project except its own, and with removeMintedProject:true also removes the manager project that THIS worker\'s terminal.create minted (the result carries `minted`), but only when the folder is under a Leader scratch folder and no other terminal still lives in that project; a project that existed before the placement is never touched. A capsule that placement minted and no project ever claimed is removed as itself (the folder on disk is untouched) once nothing else uses it, whatever folder it names. The outcome is `projectRemoval` { status: REMOVED | REMOVED_CAPSULE | NO_PROJECT | REFUSED | FAILED | SKIPPED, reason }', { sessionId: { type: 'string', description: 'Session ID to close' }, isSplit: { type: 'boolean', description: 'Ignored for an agent: a pane is always closed as a split' }, removeMintedProject: { type: 'boolean', description: 'Leader only: after closing, also remove the manager project this worker\'s terminal.create minted (result `minted`). Refused unless the folder is under a Leader scratch folder; never removes a project that existed before the placement' } }, ['sessionId']],
  ['anti.sheet.extract', 'Extract a Google Sheet feedback row or header summary directly via authenticated in-tab GViz CSV instead of running anti.browser.evaluate.', { tabId: { type: 'string' }, row: { type: 'number' }, gid: { type: 'string' } }, [], [], 'tabId'],
  ['anti.sheet.write_cell', 'Write one cell of a Google Sheet through its authenticated in-tab editor: the cell is selected through the Name Box and the selection is confirmed before typing, the header row is protected unless allowHeader is set, a supplied expectedPrevious must equal the live cell value, and the written value is read back from the spreadsheet itself (GViz CSV, not the editor) and returned with the previous one. A value with line breaks is typed with Alt+Enter and checked in the formula bar before the commit. mode append writes the live value plus value. success and verified are true only when the independent read-back matches (polled up to confirmTimeoutMs); a different value or a failed commit fails with SHEET_WRITE_UNVERIFIED, an edit Sheets refuses because the cell is protected fails with SHEET_PROTECTED_RANGE, a value not yet visible when the window ends returns success:false, verified:false with status SAVED_UNCONFIRMED (re-check with anti.sheet.extract; tabHidden marks a hidden tab whose autosave may not flush), and a formula returns success:true, verified:false with status FORMULA_EDITOR_CONFIRMED and reason formula-not-comparable. Mutating: never replayed after a possible execution.', { tabId: { type: 'string' }, cell: { type: 'string', description: 'A1 notation of the target cell, for example "F12"' }, value: { type: ['string', 'number', 'boolean'], description: 'Value to write' }, expectedPrevious: { type: ['string', 'number', 'boolean'], description: 'Optional precondition: the live cell value the caller last read' }, gid: { type: 'string', description: 'Sheet tab gid' }, allowHeader: { type: 'boolean', description: 'Allow writing to the header row' }, confirmTimeoutMs: { type: 'number', minimum: 0, maximum: 90000, description: 'Milliseconds to wait for the spreadsheet to show the saved value (default 45000, max 90000); a value still not visible then returns success:false, verified:false with status SAVED_UNCONFIRMED instead of an error' }, mode: { type: 'string', enum: ['replace', 'append'], description: 'replace (default) overwrites the cell; append writes the live value followed immediately by value (put any separator, such as a newline, inside value) and is refused when the editor and the saved spreadsheet disagree about the live value' } }, ['cell', 'value'], [], 'tabId'],
  ['anti.sheet.write_range', 'Write a block of cells (values: rows of values, starting at cell) by running the anti.sheet.write_cell pipeline once per cell, row by row, so every gate of a single write applies to every cell: confirmed selection, header protection, expectedPrevious, editor read-back and the independent GViz read-back. It stops at the first cell that is not confirmed and returns success:false with cells (the status of every cell attempted), failedAt and notAttempted; a formula cell is editor-confirmed (success stays true). Never a bulk paste. At most 100 cells and about 200 s per call: when the budget ends the answer carries stopped:\'budget\' and nextCell to continue from. Mutating: never replayed after a possible execution.', { tabId: { type: 'string' }, cell: { type: 'string', description: 'A1 notation of the top-left cell of the range, for example "F12"' }, values: { type: 'array', minItems: 1, maxItems: 100, items: { type: 'array', minItems: 1, items: { type: ['string', 'number', 'boolean'] } }, description: 'Rows of values, written row by row starting at cell (at most 100 cells per call)' }, expectedPrevious: { type: 'array', items: { type: 'array', items: { type: ['string', 'number', 'boolean'] } }, description: 'Optional precondition per cell, same shape as values: the live values the caller last read' }, gid: { type: 'string', description: 'Sheet tab gid' }, allowHeader: { type: 'boolean', description: 'Allow writing to the header row' }, confirmTimeoutMs: { type: 'number', minimum: 0, maximum: 90000, description: 'Per-cell milliseconds to wait for the spreadsheet to show the saved value (default 45000, max 90000)' }, mode: { type: 'string', enum: ['replace', 'append'], description: 'Applied to every cell; see anti.sheet.write_cell' } }, ['cell', 'values'], [], 'tabId'],
  ['anti.sheet.find_rows', 'Find the rows of a Google Sheet whose cells contain a query, in one authenticated in-tab GViz read (cache bypassed). Returns each matching row with its sheet row number, its cell values and the matched columns (1-indexed), plus headers, totalRows and matchCount. Restrict to a column letter or a header name with column; exact matches whole cells.', { tabId: { type: 'string' }, query: { type: 'string', description: 'Text to look for in the cells (case-insensitive substring unless exact or caseSensitive is set)' }, column: { type: 'string', description: 'Restrict the search to one column: a column letter such as "C" or the exact text of a header cell in row 1' }, gid: { type: 'string', description: 'Sheet tab gid (defaults to the open sheet tab)' }, exact: { type: 'boolean', description: 'Match a whole cell instead of a substring' }, caseSensitive: { type: 'boolean', description: 'Match case' }, limit: { type: 'number', minimum: 1, maximum: 200, description: 'Maximum rows returned (default 50, max 200); matchCount still counts every match' } }, ['query'], [], 'tabId'],
  ['anti.inspect.layout', 'Inspect computed bounding boxes, flex/grid layout, and visibility for one or more selectors instead of running anti.browser.evaluate.', { selector: { type: 'string' }, selectors: { type: 'array', items: { type: 'string' } }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } }, [], [], 'tabId'],
  ['anti.inspect.font', 'Inspect rendered platform fonts, fallback chains, and Vietnamese glyph coverage via CDP instead of running anti.browser.evaluate.', { selector: { type: 'string' }, ref: { type: 'string' }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } }, [], [], 'tabId'],
  ['browser.set-device-preset', 'Emulate a named responsive device preset (viewport, DPR, mobile UA, and touch) on a tab instead of manual set_viewport calls.', { presetId: { type: 'string' }, tabId: { type: 'string' }, reload: { type: 'boolean' } }, ['presetId'], [], 'tabId'],
  ['browser.list-device-presets', 'List all available responsive device presets (presetId, resolution, DPR, mobile flag, category) for browser.set-device-preset.', {}],
  ['theme.transaction.begin', 'Begin an atomic ThemeMutationSession: snapshot R0 and acquire the exclusive workspace transaction lock before CAS writes.', { context: { type: 'object', description: 'Theme workspace context', properties: { storeId: { type: 'string' }, storeDomain: { type: 'string' }, themeId: { type: 'string' }, workspaceRoot: { type: 'string' }, targetTabId: { type: 'string' }, platform: { type: 'string', enum: ['haravan', 'sapo', 'shopify'] } }, required: ['storeId', 'storeDomain', 'themeId', 'workspaceRoot', 'targetTabId', 'platform'] }, policy: { type: 'string', enum: ['HARD_FAIL_ROLLBACK', 'EXPLORATORY_HOLD', 'PERMISSIVE'] }, initialBrowserEpoch: { type: 'number' }, initialDocGen: { type: 'number' } }, ['context']],
  ['theme.transaction.write_cas', 'Write a theme file atomically via Compare-And-Swap within the active ThemeMutationSession.', { workspaceRoot: { type: 'string' }, relativePath: { type: 'string' }, content: { type: 'string' }, expectedSha256: { type: 'string' }, targetTabId: { type: 'string' } }, ['relativePath', 'content']],
  ['theme.transaction.await_sync_and_reload', 'Await hrv theme dev terminal upload acknowledgment and reload the bound tab so the transaction reaches state settled (required before settle("VERIFIED")); capture cursor via terminal.list BEFORE write_cas using the watcher session id (sessionId), sessionGeneration, and snapshotThroughSeq (baselineSeq).', { workspaceRoot: { type: 'string' }, cursor: { type: 'object', properties: { sessionId: { type: 'string' }, sessionGeneration: { type: 'number' }, baselineSeq: { type: 'number' } }, required: ['sessionId', 'sessionGeneration', 'baselineSeq'] }, pattern: { type: 'string' }, timeoutMs: { type: 'number' }, tabId: { type: 'string' } }, ['cursor'], [], 'tabId'],
  ['theme.transaction.settle', 'Settle the active ThemeMutationSession with VERIFIED (after await_sync_and_reload), REJECTED (auto-rolls back under HARD_FAIL_ROLLBACK), or HELD.', { workspaceRoot: { type: 'string' }, verdict: { type: 'string', enum: ['VERIFIED', 'REJECTED', 'HELD'] }, details: { type: 'object' } }, ['verdict']],
  ['theme.transaction.rollback', 'Roll back the active ThemeMutationSession to its R0 snapshot and release the workspace lock.', { workspaceRoot: { type: 'string' }, reason: { type: 'string' } }],
  ['theme.transaction.resolve_hold', 'Resolve a HELD quarantine ThemeMutationSession by rolling back to its R0 snapshot.', { workspaceRoot: { type: 'string' }, action: { type: 'string', enum: ['rollback'] }, reason: { type: 'string' } }, ['action']],
];

// Catalogue aliases: [alias, base]. An alias row is derived from its base row, so the two can
// never describe different arguments, and it keeps the base's replay safety. The alias carries
// the base's whole description: agents call the alias name, so the guidance must be on it.
// The name an alias is published under never changes.
const DEFINITION_ALIASES = Object.freeze([
  ['anti.browser.wait', 'browser.wait'],
  ['anti.theme.qa_validate', 'theme.qa_validate'],
  ['anti.theme.debug_bundle', 'theme.debug_bundle'],
  ['anti.theme.style_override', 'theme.style_override'],
  ['storefront.resolve_product', 'theme.resolve_product'],
]);
for (const [alias, base] of DEFINITION_ALIASES) {
  const baseRow = definitions.find(([name]) => name === base);
  if (!baseRow) throw new Error(`${base} definition is required to advertise its ${alias} alias`);
  // The alias carries the base's whole description: agents call the alias name, so the guidance must be on it
  // (pinned by test/unit/mcp-published-schema.test.mjs; collapsing it saves about 1 KB and was rejected).
  const aliasText = String(baseRow[1]);
  definitions.push([alias, `Alias of ${base}: ${aliasText.charAt(0).toLowerCase()}${aliasText.slice(1)}`, ...baseRow.slice(2)]);
}

// MCP annotations (readOnlyHint / destructiveHint / idempotentHint), generated from the catalogue policy by
// scripts/check-mcp-budget-dominance.mjs (--update-annotations) and verified there on every compile.
const MCP_ANNOTATIONS = (() => {
  try {
    return JSON.parse(fs.readFileSync(require('node:path').join(__dirname, 'mcp-annotations.json'), 'utf8'));
  } catch {
    return {};
  }
})();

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
  const row = definitions.find(([defName]) => defName === method);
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
let bridgeDiscoveryModule = null;
function loadBridgeDiscovery() {
  if (!bridgeDiscoveryModule) {
    bridgeDiscoveryModule = require('./antifan-agent.cjs');
  }
  return bridgeDiscoveryModule;
}
function discoverLocalCandidates() {
  return loadBridgeDiscovery().resolveBridgeCandidates();
}
function compareBridgeCandidates(a, b) {
  return loadBridgeDiscovery().compareCandidates(a, b);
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

// A 401 from /api/artifacts/* is an authority problem, never an artifact problem: the attachment
// secret this process holds was revoked because the host rotated its epoch (restart/autoheal) and
// the caller's `bootstrap` snapshot predates that rotation. Other statuses are the artifact's own
// answer and must not trigger a re-handshake.
const ARTIFACT_AUTH_FAILURE = /unauthorized|invalid or expired attachment secret|attachment_secret_required|inactive or expired attachment record/i;

/**
 * Fetch raw binary artifact bytes over HTTP from BridgeServer using single-header authentication.
 *
 * The authority may rotate mid-call (`ensureDispatchSocket` autoheals and replaces the process
 * bootstrap), which leaves the `bootstrap` passed in here stale. Without recovery the artifact read
 * fails with `Unauthorized: Invalid or expired attachment secret` for every screenshot/inspect
 * payload until the MCP process itself is restarted, even though the dispatch path already healed.
 * So on an auth-class failure, re-handshake once and retry with the authority the bridge hands back.
 */
async function fetchArtifactBinary(bootstrap, artifactId) {
  function fetchChunk(auth, offset = 0, limit = 1024 * 1024) {
    return new Promise((resolve, reject) => {
      const options = {
        hostname: '127.0.0.1',
        port: auth.port,
        path: `/api/artifacts/${encodeURIComponent(artifactId)}?offset=${offset}&limit=${limit}`,
        method: 'GET',
        headers: {
          'x-antifan-attachment-secret': auth.secret,
        },
      };

      const req = http.request(options, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const buffer = Buffer.concat(chunks);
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
      data: Buffer.concat(collectedChunks).toString('base64'),
      mimeType: finalMimeType,
    };
  }

  // Read with the authority THIS call dispatched under. Artifacts are run/attempt scoped
  // (the bridge answers ATTACHMENT_MISMATCH otherwise) and every autoheal mints a fresh
  // run/attempt pair, so a heal performed for some OTHER concurrent invocation must not be
  // preferred here: its authority would 403 against an artifact this call's stager wrote,
  // and a 403 is not an auth failure, so the recovery below would never run.
  try {
    return await downloadAll(bootstrap);
  } catch (err) {
    if (!err || !err.authFailure) throw err;
    process.stderr.write('[AntiFan MCP] Artifact read refused the held attachment secret; re-handshaking...\n');
    let refreshed = null;
    try {
      refreshed = await autohealSession();
    } catch (healErr) {
      process.stderr.write(`[AntiFan MCP] Artifact autoheal failed: ${healErr.message}\n`);
    }
    const authority = (refreshed && refreshed.secret) ? refreshed : getBootstrap();
    // Nothing new to present: surface the original refusal rather than replaying it.
    if (!authority || !authority.secret || authority.secret === bootstrap.secret) throw err;
    return await downloadAll(authority);
  }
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
  parentPort.on('message', ({ id, storeMethod, args }) => {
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
let coreCallSeq = 0;
const corePending = new Map();
function failCorePending(error) {
  const waiting = [...corePending.values()];
  corePending.clear();
  for (const w of waiting) w.reject(error);
}
function ensureCoreWorker() {
  if (coreWorker) return coreWorker;
  const { Worker } = require('node:worker_threads');
  const worker = new Worker(`(${coreWorkerBody.toString()})()`, {
    eval: true,
    workerData: {
      dbPath: coreDbPath(),
      distEntry: require('node:path').join(__dirname, '..', 'packages', 'super-core', 'dist', 'index.js'),
    },
  });
  // Referenced only while a call is in flight, so an idle worker never keeps the process alive.
  worker.unref();
  worker.on('message', (reply) => {
    const waiting = corePending.get(reply.id);
    if (!waiting) return;
    corePending.delete(reply.id);
    if (corePending.size === 0) worker.unref();
    waiting.resolve(reply);
  });
  const lost = (cause) => {
    if (coreWorker === worker) coreWorker = null;
    failCorePending(new Error(JSON.stringify({ code: 'CORE_WORKER_LOST', message: `Super Core worker ended before answering: ${cause}` })));
  };
  worker.on('error', (err) => lost(err && err.message ? err.message : String(err)));
  worker.on('exit', (exitCode) => lost(`exit code ${exitCode}`));
  coreWorker = worker;
  return worker;
}
// One store call, answered as {status: 'unavailable' | 'no-method' | 'ok' | 'error', ...}.
function callCoreStore(storeMethod, args) {
  if (process.env.ANTIFAN_CORE_INLINE === '1') {
    const core = getCore();
    if (!core) return Promise.resolve({ status: 'unavailable' });
    if (typeof core[storeMethod] !== 'function') return Promise.resolve({ status: 'no-method' });
    return Promise.resolve().then(() => ({ status: 'ok', value: core[storeMethod](...args) }));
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
const CORE_DISPATCH = Object.freeze({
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
});
async function invokeCore(method, params) {
  // Mutability is declared in CORE_DISPATCH, next to each store binding, so a new
  // dispatch entry cannot silently miss a hand-maintained side list — which is how
  // replay_regression and record_observation ended up returning a soft
  // `{available:false}` for a write the caller believed had landed.
  const entry = CORE_DISPATCH[method];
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

function resolveSessionGrant() {
  if (process.env.ANTIFAN_SESSION_GRANT) {
    return process.env.ANTIFAN_SESSION_GRANT;
  }
  const grantArg = process.argv.find((a) => typeof a === 'string' && a.startsWith('--grant='));
  if (grantArg) {
    return grantArg.slice('--grant='.length);
  }
  return 'eval';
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
function resolveToolProfile() {
  const argv = process.argv.find((a) => typeof a === 'string' && a.startsWith('--tool-profile='));
  const raw = String(process.env.ANTIFAN_TOOL_PROFILE || (argv ? argv.slice('--tool-profile='.length) : '')).trim();
  if (!raw) return undefined;
  let profiles = null;
  try {
    profiles = JSON.parse(fs.readFileSync(require('node:path').join(__dirname, 'mcp-profiles.json'), 'utf8'));
  } catch {}
  const patterns = [];
  for (const name of raw.split(',').map((s) => s.trim()).filter(Boolean)) {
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

function isCapabilityPermitted(name, allowedCaps, forbiddenCaps) {
  const mapped = CAPABILITY_MAP[name];
  if (forbiddenCaps && forbiddenCaps.length > 0) {
    for (const pat of forbiddenCaps) {
      if (matchCapabilityPattern(name, pat)) return false;
      if (mapped && matchCapabilityPattern(mapped, pat)) return false;
    }
  }
  if (allowedCaps && allowedCaps.length > 0) {
    let hasPositive = false;
    let allowedPositive = false;
    for (const rawPat of allowedCaps) {
      const pat = rawPat.trim();
      if (!pat) continue;
      if (pat.startsWith('!')) {
        if (matchCapabilityPattern(name, pat.slice(1))) return false;
        if (mapped && matchCapabilityPattern(mapped, pat.slice(1))) return false;
      } else {
        hasPositive = true;
        if (matchCapabilityPattern(name, pat)) allowedPositive = true;
        if (mapped && matchCapabilityPattern(mapped, pat)) allowedPositive = true;
      }
    }
    if (hasPositive && !allowedPositive) return false;
  }
  return true;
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
    requestId: explicitRequest || (caller ? `req-mcp-${caller}` : `req-${crypto.randomUUID()}`),
    idempotencyKey: explicitKey || (caller ? `idem-mcp-${caller}` : `idem-${crypto.randomUUID()}`),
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
  'anti.theme.qa_validate': true,
  'anti.theme.debug_bundle': true,
  'theme.assert_cart': true,
  'theme.resolve_product': true,
  'storefront.resolve_product': true,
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
  'theme.package_check': true,
  'anti.inspect.page_inventory': true,
  'anti.inspect.style_diff': true,
  'anti.spec.validate_gate': true,
  'anti.artifact.read': true,
  'anti.artifact.stat': true,
  'browser.get-viewport': true,
  'browser.wait': true,
  'anti.browser.wait': true,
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

// ─── Multiplexed Persistent Dispatch Socket ──────────────────────────────────
let dispatchWs = null;
let dispatchConnecting = null;
const pendingDispatchCalls = new Map(); // id -> { ws, transmitted, signedAttachmentId, requestId, idempotencyKey, resolve, reject, timer }

function wireDispatchSocket(ws) {
  ws.on('message', (raw) => {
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
    const req = http.request({
      hostname: host,
      port: port,
      path: requestPath,
      method: 'POST',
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
      // Self-hash read once at module load (PROXY_BUILD at file top): the bytes
      // this process actually executes, so a later on-disk upgrade cannot make
      // a stale proxy report a matching build on re-pair.
      const exchange = await httpJsonPost(host, port, '/api/pairing/exchange', {
        code,
        clientClass: 'mcp',
        // Declare the authority this session needs. Omitting it lets the bridge fall back to a silent
        // 'write' grant, which then refuses every eval-risk capability (anti.browser.evaluate,
        // anti.inspect.eval) with a POLICY_DENIED that never mentions the grant.
        requestedGrant: resolveSessionGrant(),
        proxyBuild: PROXY_BUILD,
        tabId: process.env.ANTIFAN_BOUND_TAB_ID || undefined,
        terminalSessionId: process.env.ANTIFAN_TERMINAL_AFFINITY_SESSION_ID || process.env.ANTIFAN_TERMINAL_PARENT_SESSION_ID || process.env.ANTIFAN_TERMINAL_SESSION_ID || undefined,
        projectId: getBootstrap()?.projectId,
        workspaceId: getBootstrap()?.workspaceId,
        cwd: process.cwd(),
      });
      if (exchange?.proxyStale === true) {
        process.stderr.write(
          `[AntiFan Pairing] proxy build mismatch: this process is running an older antifan-omp-mcp.cjs ` +
          `than the bridge ships (proxy ${PROXY_BUILD}, expected ${exchange.proxyBuild}). ` +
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
const GRANT_RANKS = { read: 1, write: 2, execute: 3, eval: 4 };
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
    const id = `probe-${crypto.randomUUID()}`;
    const timer = setTimeout(() => {
      ws.removeListener('message', onMessage);
      reject(new Error(`Probe timeout waiting for ${method}`));
    }, timeoutMs);
    function onMessage(raw) {
      let resp;
      try { resp = JSON.parse(raw.toString()); } catch { return; }
      if (!resp || resp.id !== id) return;
      clearTimeout(timer);
      ws.removeListener('message', onMessage);
      if (resp.success) resolve(resp.data);
      else reject(new Error(resp.error || `${method} refused`));
    }
    ws.on('message', onMessage);
    try {
      ws.send(JSON.stringify({ id, method, params }));
    } catch (err) {
      clearTimeout(timer);
      ws.removeListener('message', onMessage);
      reject(err);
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
  let ws = null;
  try {
    const WebSocket = getWebSocket();
    ws = new WebSocket(`ws://${candidate.host}:${candidate.port}`, {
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
          reject(new Error('Attachment reuse probe timed out'));
        }
      }, 3000);
      ws.once('open', () => { if (!settled) { settled = true; clearTimeout(timer); resolve(); } });
      ws.once('error', (err) => { if (!settled) { settled = true; clearTimeout(timer); reject(err); } });
      ws.once('close', (code, reason) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`Attachment reuse refused (${code}): ${reason || ''}`));
        }
      });
    });

    const renewed = await wsRequest(ws, 'antifan.cli.renewSession', {
      attachmentId: existing.attachmentId,
      secret: existing.secret,
      ownerPid: existing.ownerPid,
      extensionMs: 7_200_000,
    }, 4000);

    dynamicBootstrap = { ...existing, token: existing.token || existing.secret };
    if (existing.authorityRevision) currentAuthorityRevision = existing.authorityRevision;
    // The held revision can be one the host already rotated past: a set-target, navigate or
    // reload whose reply never reached this process. Restoring it would resend a revision the
    // host refuses REVISION_STALE again - on this retry and on every later call, since the
    // attachment stays alive and reuse keeps winning over re-pairing. The renewal answer is the
    // live revision of this same attachment (the socket is authenticated with its secret and the
    // bridge refuses a cross-attachment renewal), so adopting it widens nothing.
    persistAuthorityRevision(renewed && renewed.authorityRevision);
    if (currentAuthorityRevision) dynamicBootstrap.authorityRevision = currentAuthorityRevision;
    // Wire the dispatch socket before the heartbeat, exactly as the pairing path does, so no
    // recovery path can observe an unbound dispatcher while the binding is being restored.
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
    // Recorded, not merely logged: "the authority I held was rejected" and "the bridge is not
    // listening" are opposite facts, and only the first one means a restart invalidated us.
    rememberAutohealFailure(`${candidate.host}:${candidate.port} held authority not reusable (${reuseErr.message})`);
    process.stderr.write(
      `[AntiFan Autoheal] Held authority not reusable on ${candidate.host}:${candidate.port}: ${reuseErr.message}\n`
    );
    return null;
  }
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
function autohealSession() {
  if (!healInFlight) {
    healInFlight = autohealSessionOnce().finally(() => { healInFlight = null; });
  }
  return healInFlight;
}
// ensureDispatchSocket can invoke this same single flight before invoke's outer
// healedOnce budget sees it. Sustained flapping is therefore bounded, not one
// recovery per dispatch frame; a caller can still hit the three-attempt invoke
// ceiling and a few pairing attempts per recovery.

async function autohealSessionOnce() {
  const budgetMs = restartWaitBudgetMs();
  const cooling = lastRestartWait !== null && Date.now() - lastRestartWait.exhaustedAt < AUTOHEAL_RESTART_COOLDOWN_MS;
  // A window that ran out earlier and is no longer cooling must not label this recovery's failure.
  if (!cooling) lastRestartWait = null;
  const startedAt = Date.now();
  let pollMs = AUTOHEAL_RESTART_POLL_MIN_MS;
  captureBridgeStartedAt();
  for (;;) {
    const session = await autohealPass();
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

async function autohealPass() {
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
    try {
      // Reuse first: a client that already holds live authority never needs a pairing code, so a
      // restart only costs a re-pair for the clients whose attachment was actually invalidated.
      const reused = await tryReuseLiveAttachment(candidate);
      if (reused) {
        noteBridgeStart(candidate);
        return reused;
      }

      let authSecret = candidate.token || '';
      let pairedExchange = null;
      try {
        pairedExchange = await performPairingExchange(candidate.host, candidate.port);
        authSecret = pairedExchange.secret;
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
      const WebSocket = getWebSocket();
      const ws = new WebSocket(wsUrl, { headers });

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

      const rawTerminalId = process.env.ANTIFAN_TERMINAL_AFFINITY_SESSION_ID || process.env.ANTIFAN_TERMINAL_PARENT_SESSION_ID || process.env.ANTIFAN_TERMINAL_SESSION_ID;
      const hasTerminalScope = Boolean(rawTerminalId && String(rawTerminalId).trim());
      let session = null;
      if (
        pairedExchange &&
        pairedExchange.secret &&
        pairedExchange.attachmentId &&
        !pairedExchange.recoveredStaleAnchor &&
        !(hasTerminalScope && !pairedExchange.tabId)
      ) {
        let resolvedTabId = process.env.ANTIFAN_BOUND_TAB_ID;
        try {
          const tabListId = 'tabs-' + crypto.randomUUID();
          const tabResult = await new Promise((resolve) => {
            const timer = setTimeout(() => {
              ws.removeListener('message', onMsg);
              resolve(null);
            }, 3000);
            const onMsg = (raw) => {
              try {
                const resp = JSON.parse(raw.toString());
                if (resp && resp.id === tabListId) {
                  clearTimeout(timer);
                  ws.removeListener('message', onMsg);
                  resolve(resp.data?.data || resp.data || []);
                }
              } catch {}
            };
            ws.on('message', onMsg);
            ws.send(JSON.stringify({
              id: tabListId,
              method: 'antifan.capability.dispatch',
              params: {
                name: 'browser.list-tabs',
                attachmentId: pairedExchange.attachmentId,
                attachmentSecret: pairedExchange.secret,
                authorityRevision: pairedExchange.authorityRevision,
                params: { all: true },
              },
            }));
          });
          if (Array.isArray(tabResult) && tabResult.length > 0) {
            const attached = tabResult.find((t) => t.attached) || tabResult[0];
            if (attached && attached.id) {
              resolvedTabId = attached.id;
            }
          }
          if (resolvedTabId) {
            const rebindId = 'rebind-' + crypto.randomUUID();
            const rebindResult = await new Promise((resolve) => {
              const timer = setTimeout(() => {
                ws.removeListener('message', onMsg);
                resolve(null);
              }, 3000);
              const onMsg = (raw) => {
                try {
                  const resp = JSON.parse(raw.toString());
                  if (resp && resp.id === rebindId) {
                    clearTimeout(timer);
                    ws.removeListener('message', onMsg);
                    resolve(resp.data || null);
                  }
                } catch {}
              };
              ws.on('message', onMsg);
              ws.send(JSON.stringify({
                id: rebindId,
                method: 'antifan.capability.dispatch',
                params: {
                  name: 'browser.rebind-target',
                  attachmentId: pairedExchange.attachmentId,
                  attachmentSecret: pairedExchange.secret,
                  authorityRevision: pairedExchange.authorityRevision,
                  params: { tabId: resolvedTabId },
                },
              }));
            });
            const replacementRev = rebindResult?.replacementAuthorityRevision || rebindResult?.authorityRevision;
            if (replacementRev) {
              pairedExchange.authorityRevision = replacementRev;
            }
          }
        } catch {}
        if (resolvedTabId) {
          session = {
            attachmentId: pairedExchange.attachmentId,
            secret: pairedExchange.secret,
            authorityRevision: pairedExchange.authorityRevision,
            tabId: resolvedTabId,
            runId: pairedExchange.runId,
            attemptId: pairedExchange.attemptId,
            projectId: pairedExchange.projectId,
            workspaceId: pairedExchange.workspaceId,
          };
        }
        // No real tabId resolved (unbound pairing attachment, empty list-tabs):
        // fall through to startSession, which is self-scoped to this attachment
        // and provisions the dedicated agent tab. 'default-tab' was a phantom
        // id that passed validation and left the session permanently unbound.
      }
      if (!session) {
        const startId = 'autoheal-' + crypto.randomUUID();
        session = await new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            ws.removeListener('message', onMsg);
            reject(new Error('startSession timeout'));
          }, 5000);
          const onMsg = (raw) => {
            try {
              const resp = JSON.parse(raw.toString());
              if (resp && resp.id === startId) {
                clearTimeout(timer);
                ws.removeListener('message', onMsg);
                if (resp.success && resp.data) {
                  resolve(resp.data);
                } else {
                  reject(new Error(resp.error || 'startSession failed'));
                }
              }
            } catch {}
          };
          ws.on('message', onMsg);
          const rawTerminalId = process.env.ANTIFAN_TERMINAL_AFFINITY_SESSION_ID || process.env.ANTIFAN_TERMINAL_PARENT_SESSION_ID || process.env.ANTIFAN_TERMINAL_SESSION_ID;
          const rawGeneration = process.env.ANTIFAN_TERMINAL_AFFINITY_GENERATION || process.env.ANTIFAN_TERMINAL_GENERATION;
          const targetGrant = resolveSessionGrant();
          const allowedCaps = resolveAllowedCapabilities();
          const forbiddenCaps = resolveForbiddenCapabilities();
          const startParams = {
            backendId: 'cli',
            grant: targetGrant,
            ownerPid: resolveOwnerPid(undefined),
            ttlMs: 3600000,
            cwd: process.cwd(),
            attachmentId: pairedExchange?.attachmentId || undefined,
            terminalSessionId: rawTerminalId ? String(rawTerminalId).trim() : undefined,
            terminalGeneration: rawGeneration ? String(rawGeneration).trim() : undefined,
          };
          if (allowedCaps && allowedCaps.length > 0) {
            startParams.allowedCapabilityNames = allowedCaps;
          }
          if (forbiddenCaps && forbiddenCaps.length > 0) {
            startParams.forbiddenCapabilityNames = forbiddenCaps;
          }
          ws.send(JSON.stringify({
            id: startId,
            method: 'antifan.cli.startSession',
            params: startParams,
          }));
        });
      }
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
        tabId: session.tabId,
        token: candidate.token || session.secret,
        // A pairing-minted session carries no declared owner (startSession answers
        // `runtimePid` — the bridge's own pid, which must never be bound as owner), so
        // resolve here: env declaration first, then the spawning agent client pid.
        // Heartbeats read `bootstrap.ownerPid` verbatim; a missing one persists a
        // binding nothing can reclaim.
        ownerPid: resolveOwnerPid(undefined),
      };
      currentAuthorityRevision = session.authorityRevision;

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
      recordBoundTab(session.tabId);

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
      failedCandidates += 1;
      if (isNothingListening(err)) refusedCandidates += 1;
      const candidateCause = `${candidate.host}:${candidate.port} connect failed (${err.message})`;
      rememberAutohealFailure(candidateCause);
      deferAutohealReport('CONNECT_FAILED', candidateCause, `[AntiFan Autoheal] Candidate ${candidate.host}:${candidate.port} failed: ${err.message}\n`);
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

async function ensureDispatchSocket(bootstrap) {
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

        const WebSocket = getWebSocket();
        const ws = new WebSocket(url, { headers: authHeaders });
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

    const healed = await autohealSession();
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
  if (!err || err.code !== 'CAPABILITY_NOT_FOUND' || !definitions.some(([defName]) => defName === method)) return false;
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
  for (const [name] of definitions) {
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
// submit is deliberately not aliased onto anything: it would change what is typed into the PTY.
const PARAMETER_ALIASES = Object.freeze({
  'terminal.write': [...SESSION_ID_ALIASES, ['text', 'input', 'string', ['key', 'keys', 'message']]],
  'terminal.close': SESSION_ID_ALIASES,
  'terminal.resize': SESSION_ID_ALIASES,
  'terminal.wait': SESSION_ID_ALIASES.map(([from, to, kind]) => [from, to, kind, ['sessionIds']]),
  'anti.agent.file_upload': FILE_TARGET_ALIASES,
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
  if (kind === 'string[]') return Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === 'string' && item.trim() !== '');
  if (kind === 'boolean|string') return hasAliasTarget(value, kind);
  return typeof value === 'string' && value.trim() !== '';
}

// Value normalisers: exact spellings agents routinely guess for an enumerated or structured
// argument map onto the legal value. Anything else is passed through untouched, so an unknown
// value still reaches the capability, which refuses it. Each applied change is reported in
// aliasApplied as { from: 'field=value', to: 'field=value' }.
const TERMINAL_KEY_SPELLINGS = Object.freeze({
  enter: 'enter', return: 'enter', esc: 'esc', escape: 'esc', tab: 'tab', up: 'up', down: 'down', left: 'left', right: 'right',
  'ctrl-c': 'ctrl-c', 'ctrl+c': 'ctrl-c',
});
function canonicalTerminalKey(value) {
  return typeof value === 'string' ? TERMINAL_KEY_SPELLINGS[value.trim().toLowerCase()] : undefined;
}
function normalizeTerminalKeys(next, applied) {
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
const VALUE_NORMALIZERS = (() => {
  const table = {
    'terminal.write': [normalizeTerminalKeys],
    'anti.browser.navigate': [valueSpellingNormalizer('waitUntil', WAIT_UNTIL_SPELLINGS)],
    'browser.wait': [valueSpellingNormalizer('condition', WAIT_CONDITION_SPELLINGS), valueSpellingNormalizer('type', WAIT_CONDITION_SPELLINGS), normalizeWaitDuration],
    'anti.inspect.responsive_matrix': [normalizeCustomBreakpoints],
  };
  table['anti.browser.wait'] = table['browser.wait'];
  for (const [name, , properties] of definitions) {
    if (properties && properties.locator) table[name] = [...(table[name] || []), normalizeLocator];
  }
  return Object.freeze(table);
})();

function normalizeParameterAliases(method, params) {
  const aliases = PARAMETER_ALIASES[method] || [];
  const normalizers = VALUE_NORMALIZERS[method] || [];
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
async function invoke(method, params = {}, callerRequestId, meta) {
  // terminal.write has no submit flag. Dropping it silently would type the text and send no
  // Enter, so the call is refused before any alias or dispatch, naming the forms that do submit.
  if (method === 'terminal.write' && params && typeof params === 'object' && Object.prototype.hasOwnProperty.call(params, 'submit')) {
    throw new Error(JSON.stringify({
      code: 'INVALID_ARGUMENT',
      message: "terminal.write has no 'submit' argument, so nothing was written. To submit a line end input with \"\\r\"; a Leader may instead send message, or keys:[\"enter\"] as its own call.",
      details: { capability: method, unsupported: ['submit'] },
    }));
  }
  const { params: normalized, aliasApplied } = normalizeParameterAliases(method, params);
  const result = await invokeResolved(method, normalized, callerRequestId, meta);
  return attachAliasApplied(result, aliasApplied);
}

async function invokeResolved(method, params = {}, callerRequestId, meta) {
  // Per-call view of the recovery state: a refusal only counts when a recovery run begun after this
  // call started produced it, so an old refusal never relabels an unrelated failure.
  const healRunAtStart = autohealRun;
  const refusalOfThisCall = () => (lastDefinitiveRefusal && lastDefinitiveRefusal.run > healRunAtStart ? lastDefinitiveRefusal : null);
  const invokeMeta = meta && typeof meta === 'object' ? meta : null;
  const allowedCaps = resolveAllowedCapabilities();
  const forbiddenCaps = resolveForbiddenCapabilities();
  if (!isCapabilityPermitted(method, allowedCaps, forbiddenCaps)) {
    const err = new Error(`REFUSED_TOOL_SURFACE: Capability '${method}' is forbidden by session tool surface policy`);
    err.code = 'REFUSED_TOOL_SURFACE';
    throw err;
  }
  // Required-field contract is enforced before any dispatch (bridge or local):
  // the advertised schema is a promise published by this surface.
  const advertisedDef = definitions.find(([defName]) => defName === method) || [];
  const declaredRequired = advertisedDef[3] || [];
  const missingRequiredEarly = declaredRequired.filter((field) => {
    const value = params[field];
    if (value === undefined || value === null) return true;
    return typeof value === 'string' && value.trim() === '';
  });
  if (missingRequiredEarly.length > 0) {
    const example = exampleCallFor(advertisedDef);
    throw new Error(JSON.stringify({
      code: 'INVALID_ARGUMENT',
      message: `Capability '${method}' requires ${missingRequiredEarly.join(', ')}, and this call supplied no usable value for ${missingRequiredEarly.length === 1 ? 'it' : 'them'}. ` +
        'The field is refused rather than defaulted, because a default would act on a target the caller never named. ' +
        coreAcceptedFieldsNote(method, advertisedDef, params) +
        `Supply ${missingRequiredEarly.length === 1 ? 'the field' : 'the fields'} explicitly and retry.` +
        (example ? ` Example: ${example}` : ''),
      details: { capability: method, missing: missingRequiredEarly },
    }));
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
      throw new Error(JSON.stringify({
        code: 'INVALID_ARGUMENT',
        message: `Capability '${method}' requires one of: ${forms.join(' | ')}. ` +
          'None of the advertised argument forms was fully supplied, so the call is refused rather than dispatched with an ambiguous payload.' +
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
    const coreAttemptPromise = invokeCore(mappedEarly, params);
    const coreAttemptContext = {
      method: mappedEarly,
      requestedAs: typeof method === 'string' ? method : String(method),
      attemptKind: CORE_DISPATCH[mappedEarly] ? 'dispatched' : 'unknown-capability',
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
  let bootstrap = getBootstrap();
  if (!bootstrap || !bootstrap.secret) {
    try {
      await autohealSession();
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
  const ambientTargetField = ambientTargetFieldFor(method);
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
      ws = await ensureDispatchSocket(currentBoot);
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
    const boot = liveBoot && liveBoot.secret ? liveBoot : currentBoot;
    if (everTransmitted && boot.attachmentId !== lastTransmittedAttachmentId && !READ_SAFE_CAPABILITIES[method]) {
      throw transportError('EXECUTION_UNCERTAIN', JSON.stringify({
        code: 'EXECUTION_UNCERTAIN',
        message: 'The call may have executed before authority changed. Refused to replay under another attachment; inspect the result before deliberately reissuing it.',
        details: { method: mapped, idempotencyKey: identity.idempotencyKey },
      }));
    }
    if (!everTransmitted && boot.attachmentId !== currentBoot.attachmentId && ambientTargetField && !ambientTargetSuppliedByCaller) {
      const target = resolveBoundTabId(boot.tabId);
      if (target) effectiveParams[ambientTargetField] = target;
      else delete effectiveParams[ambientTargetField];
      injectedAmbientTabId = target || null;
      identity = resolveInvocationIdentity(undefined, {});
    }
    const id = crypto.randomUUID();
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
          } else if (mapped === 'browser.open-tab' && data && typeof data === 'object' && typeof data.tabId === 'string' && effectiveParams.bind !== false) {
            // The session adopts the tab it opens, so the new tab becomes the target an
            // omitted-tabId call rides - the same rotation the authority performs. `bind:false`
            // opens the tab without that hand-over, so the default must stay where it was.
            recordBoundTab(data.tabId);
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
            }
          }
          if (resolveMeta && resolveMeta.bindingChanged && invokeMeta) invokeMeta.bindingChanged = resolveMeta.bindingChanged;
          resolve(data);
        },
        reject,
        timer,
      });

      try {
        // A socket that is no longer open drops the frame without raising: sending would record a
        // transmission that never happened. Refuse here so the frame is known to be unsent.
        if (ws.readyState !== WS_OPEN) {
          throw transportError('CONNECTION_ERROR', `Dispatch WebSocket is not open (readyState=${ws.readyState})`, { socketNotOpen: true, socket: ws });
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
      const healed = await autohealSession();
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
      } else if (healed.attachmentId !== err.details?.signedAttachmentId && !READ_SAFE_CAPABILITIES[method]) {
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

function renewBinding(bootstrap, ws) {
  if (!bootstrap || !bootstrap.secret || !bootstrap.attachmentId || !ws) return;
  if (ws.readyState !== WS_OPEN) return;
  heartbeatBusy = true;
  clearHeartbeatPending();
  heartbeatPendingTimer = setTimeout(() => {
    try { ws.close(); } catch {}
  }, 5000);
  heartbeatPendingTimer.unref?.();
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
    const WebSocket = getWebSocket();
    ws = new WebSocket(heartbeatUrl(bootstrap), { headers: authHeaders });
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

// ─── MCP Server Initialization ───────────────────────────────────────────────
// Lightweight JSON-RPC 2.0 stdio MCP server. Replacing @modelcontextprotocol/sdk
// (which synchronously compiles >2,000 lines of Zod v4 schemas on startup, costing
// ~1.35 s per process) drops cold initialize latency from ~1.3 s to ~100 ms while
// keeping full wire compatibility with every MCP client (Agy CLI, OMP, SDK Client).
let server = null;

const MCP_LATEST_PROTOCOL_VERSION = '2025-11-25';
const MCP_SUPPORTED_PROTOCOL_VERSIONS = new Set([
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
  '2024-10-07',
]);

function prewarmDirectSession() {
  if (process.env.ANTIFAN_DISABLE_PREWARM === '1') return;
  if (getBootstrap()) return;
  if (!process.env.ANTIFAN_BRIDGE_PORT) return;
  if (healInFlight) return;
  healInFlight = (async () => {
    try {
      const session = await autohealPass();
      if (session) {
        autohealDeferred = [];
        lastRestartWait = null;
        return session;
      }
      // Pre-warm is best-effort: never pollute the failure journal or cooldown state
      // if the bridge is momentarily busy; a real tool call still runs full autoheal.
      autohealDeferred = [];
      lastRestartWait = null;
      return null;
    } catch {
      autohealDeferred = [];
      lastRestartWait = null;
      return null;
    }
  })().finally(() => {
    healInFlight = null;
  });
}

function createStdioTransport(input = process.stdin, output = process.stdout) {
  let buffer = '';
  let onMessage = null;
  let started = false;
  const onData = (chunk) => {
    buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    let nl;
    while ((nl = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, nl).replace(/\r$/, '');
      buffer = buffer.slice(nl + 1);
      if (!line.trim()) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (onMessage) onMessage(msg);
    }
  };
  return {
    setMessageHandler(fn) { onMessage = fn; },
    start() {
      if (started) return;
      started = true;
      input.on('data', onData);
      input.resume();
    },
    send(message) {
      try {
        output.write(JSON.stringify(message) + '\n');
      } catch {}
    },
    close() {
      if (!started) return;
      started = false;
      input.removeListener('data', onData);
    },
  };
}

function createMcpServer() {
  let clientVersion = undefined;
  let activeTransport = null;
  const serverInfo = { name: 'antifan-omp', version: '1.0.0' };
  const serverCapabilities = { tools: {} };

  async function dispatchMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
    const method = msg.method;
    if (typeof method !== 'string') return;

    if (!hasId) {
      if (method === 'notifications/initialized') {
        // Yield so an immediate tools/list frame sent right after initialized is
        // answered before the lazy require('ws') / pairing pre-warm runs.
        const timer = setTimeout(() => { prewarmDirectSession(); }, 25);
        timer.unref?.();
      }
      return;
    }

    const replyResult = (result) => {
      if (activeTransport) activeTransport.send({ jsonrpc: '2.0', id: msg.id, result });
    };
    const replyError = (code, message) => {
      if (activeTransport) activeTransport.send({ jsonrpc: '2.0', id: msg.id, error: { code, message } });
    };

    try {
      if (method === 'initialize') {
        const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
        clientVersion = params.clientInfo && typeof params.clientInfo === 'object' ? params.clientInfo : undefined;
        const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
        const protocolVersion = MCP_SUPPORTED_PROTOCOL_VERSIONS.has(requested)
          ? requested
          : MCP_LATEST_PROTOCOL_VERSION;
        replyResult({ protocolVersion, capabilities: serverCapabilities, serverInfo });
        return;
      }
      if (method === 'ping') {
        replyResult({});
        return;
      }
      if (method === 'tools/list') {
        const result = await listTools(msg);
        replyResult(result);
        return;
      }
      if (method === 'tools/call') {
        const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
        const result = await callTool({ params }, { requestId: msg.id });
        replyResult(result);
        return;
      }
      replyError(-32601, `Method not found: ${method}`);
    } catch (err) {
      replyError(-32603, err instanceof Error ? err.message : String(err));
    }
  }

  return {
    getClientVersion() {
      return clientVersion;
    },
    async connect(transport) {
      activeTransport = transport;
      transport.setMessageHandler((msg) => {
        void dispatchMessage(msg);
      });
      transport.start();
    },
    async close() {
      if (activeTransport) {
        activeTransport.close();
        activeTransport = null;
      }
    },
  };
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
  const flag = ACTION_OUTCOME_FLAG[CAPABILITY_MAP[name] || name];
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
function openEnum(extra) {
  return (spec) => {
    const { enum: legal, ...rest } = spec;
    return { ...rest, description: joinDescription(spec.description, 'Legal values: ' + legal.join(', ') + (extra ? '; ' + extra : '')) };
  };
}
function relaxLocator(spec) {
  const { anyOf, ...rest } = spec;
  const properties = { ...rest.properties };
  for (const field of ['role', 'name', 'text']) {
    if (properties[field]) properties[field] = { ...properties[field], type: ['string', 'null'] };
  }
  return { ...rest, properties, description: joinDescription(spec.description, 'Null or blank keys are ignored; a locator holding only selector or placeholder is read as the top-level selector') };
}
const PUBLISH_RELAXATIONS = (() => {
  const waitFields = {
    condition: openEnum('page_loaded is read as document_loaded, url-changed as url_match, network-idle as network_idle'),
    type: openEnum('page_loaded is read as document_loaded, url-changed as url_match, network-idle as network_idle'),
  };
  const table = {
    'terminal.write': {
      key: openEnum('ctrl+c, escape and return are read as ctrl-c, esc and enter'),
      keys: (spec) => ({ ...spec, items: { type: 'string' }, description: joinDescription(spec.description, 'Legal keys: ' + spec.items.enum.join(', ')) }),
    },
    'anti.browser.navigate': { waitUntil: openEnum('networkidle spellings are read as load, none as commit') },
    'browser.wait': waitFields,
    'anti.browser.wait': waitFields,
    'anti.inspect.console': { level: () => ({ type: ['number', 'string'], description: 'Console level filter: a number, or a level name such as "error"' }) },
    'anti.inspect.responsive_matrix': {
      customBreakpoints: (spec) => ({ ...spec, items: { type: ['integer', 'object'] }, description: joinDescription(spec.description, 'Each item is an object { id, name, width, height, mobile, deviceScaleFactor } or a bare integer width') }),
    },
  };
  for (const [name, , properties] of definitions) {
    if (properties && properties.locator) table[name] = { ...(table[name] || {}), locator: relaxLocator };
  }
  return Object.freeze(table);
})();
function aliasPropertySpec(kind) {
  if (kind === 'string[]') return { type: 'array', items: { type: 'string' } };
  if (kind === 'boolean|string') return { anyOf: [{ type: 'boolean' }, { type: 'string' }] };
  return { type: 'string' };
}
// Some MCP hosts (such as Antigravity / Agy CLI) validate tool names against
// `^[a-zA-Z0-9_-]{1,64}$` and drop every dotted capability name at session start.
// Build a collision-free reverse lookup so underscored names can be published to
// those clients and mapped back to their canonical dotted names on tools/call.
const SAFE_TOOL_NAME_TO_CANONICAL = (() => {
  const map = new Map();
  for (const [name] of definitions) {
    const safe = name.replace(/\./g, '_');
    if (safe !== name && !map.has(safe)) map.set(safe, name);
  }
  return map;
})();

const SAFE_TOOL_NAME_CLIENT_RE = /antigravity|jetski|gemini|codeium|windsurf|\bagy\b/i;

function resolveCanonicalToolName(name) {
  if (typeof name !== 'string') return name;
  return SAFE_TOOL_NAME_TO_CANONICAL.get(name) || name;
}

function shouldUseSafeToolNames() {
  const mode = String(process.env.ANTIFAN_MCP_TOOL_NAMING || '').trim().toLowerCase();
  if (mode === 'underscore' || mode === 'safe') return true;
  if (mode === 'dotted' || mode === 'canonical') return false;
  if (process.argv.includes('--safe-tool-names')) return true;
  const clientName = server && typeof server.getClientVersion === 'function'
    ? server.getClientVersion()?.name
    : undefined;
  return typeof clientName === 'string' && SAFE_TOOL_NAME_CLIENT_RE.test(clientName);
}

function publishedTool([name, description, properties, required, forms], useSafeNames = false) {
  const aliases = PARAMETER_ALIASES[name] || [];
  const relaxations = PUBLISH_RELAXATIONS[name] || {};
  const published = { ...properties };
  for (const [field, relax] of Object.entries(relaxations)) {
    if (published[field]) published[field] = relax(published[field]);
  }
  for (const [from, to, kind] of aliases) {
    if (!(from in published)) published[from] = { ...aliasPropertySpec(kind), description: 'alias of ' + to };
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
  const annotations = MCP_ANNOTATIONS[name];
  return {
    name: useSafeNames ? name.replace(/\./g, '_') : name,
    description: description + argumentFormsNote(forms) + requiredNote,
    inputSchema: {
      type: 'object',
      properties: published,
      ...(publishedRequired.length > 0 ? { required: publishedRequired } : {}),
    },
    ...(annotations ? { annotations } : {}),
  };
}

async function listTools() {
  const allowedCaps = resolveAllowedCapabilities();
  const forbiddenCaps = resolveForbiddenCapabilities();
  const filteredDefs = (allowedCaps || forbiddenCaps)
    ? definitions.filter(([name]) => isCapabilityPermitted(name, allowedCaps, forbiddenCaps))
    : definitions;
  const useSafeNames = shouldUseSafeToolNames();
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
  return EVALUATE_ENVELOPE_TOOLS.has(name) || EVALUATE_ENVELOPE_TOOLS.has(CAPABILITY_MAP[name]);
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

async function callTool(request, extra) {
  const meta = {};
  const result = await runCallTool(request, extra, meta);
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

async function runCallTool(request, extra, meta) {
  try {
    const bootstrap = getBootstrap();
    const callerRequestId = extra && (typeof extra.requestId === 'string' || typeof extra.requestId === 'number')
      ? String(extra.requestId)
      : undefined;
    const canonicalName = resolveCanonicalToolName(request.params.name);
    const data = await invoke(canonicalName, request.params.arguments || {}, callerRequestId, meta);
    // Nonterminal pending-cleanup: the invocation still owns resources and has no
    // receipt yet. Surface it as a typed non-error result carrying the identity
    // required to join (re-issue with the same idempotencyKey).
    if (data && typeof data === 'object' && data._type === 'PENDING_CLEANUP') {
      return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
    }
    // For stat tools, directly return raw ArtifactRef metadata without hydration
    const isStat = canonicalName === 'anti.artifact.stat' ||
      canonicalName === 'artifact.stat' ||
      canonicalName === 'artifact_stat';
    if (isStat) {
      return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
    }
    if (isEvaluateTool(canonicalName)) {
      return { content: [{ type: 'text', text: JSON.stringify(wrapEvaluateResult(data)) }] };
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
        const metadataText = JSON.stringify(metadata, null, 2);

        if (!wantsInline) {
          return {
            content: [
              {
                type: 'text',
                text: metadataText,
              },
            ],
          };
        }

        const artifactPayload = await fetchArtifactBinary(bootstrap, ref.id);
        return resolveImageArtifactResponse(ref, artifactPayload, metadataText);
      }

      // If text artifact exceeds 64 KiB, return ArtifactRef metadata to prevent stdio pipe saturation
      const byteSize = typeof ref.byteLength === 'number'
        ? ref.byteLength
        : (typeof ref.bytes === 'number' ? ref.bytes : (typeof data.byteLength === 'number' ? data.byteLength : null));
      if (byteSize !== null && byteSize >= 65536) {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                _type: 'ArtifactRef',
                id: ref.id,
                byteLength: byteSize,
                sha256: ref.sha256 || data.sha256,
                mime: ref.mime || data.mime || 'text/plain',
                message: 'Large payload (>=64KB) preserved as ArtifactRef to prevent stdio buffer saturation. Read via artifact.read or HTTP endpoint.',
              }, null, 2),
            },
          ],
        };
      }

      // Small text artifact (<64KB)
      const artifactPayload = await fetchArtifactBinary(bootstrap, ref.id);
      const textContent = Buffer.from(artifactPayload.data, 'base64').toString('utf8');
      if (textContent.length >= 65536) {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                _type: 'ArtifactRef',
                id: ref.id,
                byteLength: textContent.length,
                sha256: ref.sha256 || data.sha256,
                mime: ref.mime || data.mime || 'text/plain',
                message: 'Large payload (>=64KB) preserved as ArtifactRef to prevent stdio buffer saturation. Read via artifact.read or HTTP endpoint.',
              }, null, 2),
            },
          ],
        };
      }
      return { content: [{ type: 'text', text: textContent }] };
    }

    if (isScreenshotCapability) {
      throw new Error(JSON.stringify({ code: 'CAPABILITY_ERROR', message: 'Expected ArtifactRef metadata from screenshot capability' }));
    }

    return {
      ...(actionOutcomeFailed(request.params.name, data) ? { isError: true } : {}),
      content: [{ type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data) }],
    };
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
  server.connect(createStdioTransport())
    .then(() => {
      startHeartbeat(getBootstrap());
      captureBridgeStartedAt();
    })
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
  fetchArtifactBinary,
  definitions,
  CAPABILITY_MAP,
  annotateCatalogueMiss,
  catalogueSkew,
  createCatalogueSkewReporter,
  createStaleAppReporter,
  autoBindCandidateOf,
  failureText,
  CORE_DISPATCH,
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
  READ_SAFE_CAPABILITIES,
  ambientTargetFieldFor,
  recordClientFailure,
  bridgeClientFailuresPath,
  listTools,
  resolveCanonicalToolName,
  shouldUseSafeToolNames,
  actionOutcomeFailed,
  argumentFormsNote,
};

function shutdown() {
  stopHeartbeat();
  if (dispatchWs) {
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
}

process.stdin.on('close', shutdown);
process.stdout.on('error', shutdown);
process.stderr.on('error', shutdown);
process.on('SIGINT', () => { shutdown(); process.exit(130); });
process.on('SIGTERM', () => { shutdown(); process.exit(143); });
