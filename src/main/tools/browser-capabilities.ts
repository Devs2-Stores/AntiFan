import * as fs from 'node:fs';
import * as path from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { BrowserTarget, CapabilityRequestContext, AuthenticatedCapabilityContext, CapabilityError, CapabilityEffectPolicyInput, CapabilityRisk, ReceiptBinding, digestText, assertNoReparseTraversal, assertWorkspaceContained } from '../../shared/control-plane-contracts';
import { parseCookieJarParam } from '../browser/cookie-jar';
import { BrowserControlPort, BrowserWaitCondition, BrowserWaitParams, buildRefLookupExpression, ResponsiveBreakpointOption, VISUAL_COMPARE_EXECUTION_BUDGET_MS, VISUAL_COMPARE_CANCELLATION_ACK_MS, FULL_PAGE_CAPTURE_EXECUTION_BUDGET_MS, FULL_PAGE_CAPTURE_CANCELLATION_ACK_MS, VIEWPORT_CAPTURE_EXECUTION_BUDGET_MS, VIEWPORT_CAPTURE_CANCELLATION_ACK_MS, REFERENCE_CAPTURE_EXECUTION_BUDGET_MS, REFERENCE_CAPTURE_CANCELLATION_ACK_MS, BROWSER_WAIT_INVOCATION_BUDGET_MS, BROWSER_WAIT_MAX_TIMEOUT_MS, BROWSER_EVAL_INVOCATION_BUDGET_MS, BROWSER_EVAL_MAX_TIMEOUT_MS } from './browser-control-port';
import { LIST_TAB_FIELDS, isLocalFileNavigationUrl, isLocalDocumentTarget, type BrowserWaitResult, type CheckedEvalResult } from './browser-control-port';
import { CapabilityCatalogue } from './capability-catalogue';
import { resolveCallerWorkspaceRoot } from './file-capabilities';
import { PlatformDetector } from '../qa/scanners/platform-detector';
import { loadOrBootstrapBaseline, evaluateSettingsRatchet, type SettingsFinding } from '../qa/settings-ratchet';
import { LiquidErrorScanner } from '../qa/scanners/liquid-error-scanner';
import { LayoutOverflowEngine } from '../qa/scanners/layout-overflow-engine';
import { HsGateRules, HsEvaluationResult } from '../qa/rules/hs-gate-rules';
import {
  AUTH_ROUTE_RE,
  classifyQaWaivers,
  collectReceiptFindings,
  QA_RECEIPT_MAX_FINDINGS,
  computeScopedCriticalCount,
  resolveAnnotationTargetSelector,
  type QaReceiptFinding,
  type ThemeQaWorkflow,
  type ThemeQaReport,
  type QaThresholds,
  type QaWaiver,
  type QaSettleOverrides,
  type QaProfile,
  type ThemeQaMode,
} from '../qa/theme-qa-workflow';
import { STOREFRONT_PASSWORD_RECOVERY, isStorefrontPasswordUrl } from '../qa/theme-qa-workflow';
import { dispositionFor, isRebindableStale, type RefusalDisposition } from '../qa/qa-state';
import { boundQaReportResponse } from '../qa/qa-response-bounds';
import { acquireQaRunLockWithWait, DEFAULT_QA_BUSY_WAIT_MS, MAX_QA_BUSY_WAIT_MS, type QaRunLockHandle } from '../qa/qa-run-lock';
import { isChildWorkspaceRoot, normalizeWorkspaceRootKey, parseBaselineViewportsInput, resolveBaselineViewports, viewportNameForWidth, type BaselineViewportsInput, type ResolvedBaselineViewports } from '../qa/baseline-provenance';
import { COMPARE_DEFAULT_TOLERANCE_PERCENT, mintCompareReceipt, type CompareReceiptRecord } from '../qa/compare-receipt-store';
import { ThemeQaRepairCoordinator } from '../qa/theme-qa-repair-coordinator';
import type { CockpitPort } from './cockpit-port';
import { registerCockpitCapabilities } from './cockpit-capabilities';
import { confineWorkspaceRoot, confineWorkspaceRootStrict, extraFileRoots, extraRootNameRefusal, isLeaderLedgerFileName, EXTRA_ROOT_NO_OVERWRITE_EXTENSIONS, TRANSIENT_ASSET_5XX_CODE } from '../qa/diagnostics-filter';
import { DEFAULT_QA_PROFILE } from '../qa/qa-thresholds';
import { assertThemeWorkspaceRoot, assessWorkspaceRoot, describeNonThemeRoot, WORKSPACE_NOT_THEME_CODE } from '../qa/workspace-markers';
import { registerQaProbeCapabilities } from './qa-probe-capabilities';
import { registerSheetCapabilities } from './sheet-capabilities';
import { registerConnectorCapabilities } from './connector-capabilities';
import { registerPerfCapabilities } from './perf-capabilities';
import { registerExtractCapabilities } from './extract-capabilities';
import { registerProjectCapabilities } from './project-capabilities';
import { unlockStorefront } from './storefront-unlock';
import { recordFallbackTelemetry, FallbackTelemetryPayload } from '../telemetry/fallback-recorder';
import { IssueRegister, VerificationVerdict } from '../session/issue-register';
import { VerificationEvaluator, deriveFailureSignature, resolvePreviousLifecycle } from '../verification/verification-evaluator';
import { VerificationClaim, EvidenceSampleBundle, InteractionBaseline, THEME_METRICS } from '../verification/verification-contract';
import { ProofTemplateRegistry, ClaimCategory } from '../verification/proof-templates';
import { ThemeSourceMapper, isAuthoritativeSourceCandidate } from '../browser/theme-source-mapper';
import { CssCascadeAnalyzer } from '../browser/css-cascade-analyzer';
import { createThemeEvidenceEnvelope } from './theme-evidence-envelope';
import { checkRouteIdentity, normalizeRoutePath } from '../verification/visual-capture';
import { installActionGuards } from './action-effects';
import { ReceiptStore } from '../session/receipt-store';
import { VerificationCircuitBreaker } from '../verification/circuit-breaker';
import { DEADLINES } from '../../shared/deadline-chain';
import { DEFAULT_SWEEP_BREAKPOINTS } from '../browser/sweep-viewports';
import { transformFormattedSnapshot } from '../browser/semantic-ref-types';

/** Time the platform grants a cancelled QA run to tear down after its policy timeout; the run lock outlives the policy by this much. */
const QA_RUN_LOCK_GRACE_MS = 30_000;

const SWEEP_WIDTHS_LABEL = DEFAULT_SWEEP_BREAKPOINTS.map((bp) => bp.width).join(', ');

function resolveRepoRoot(): string {
  let dir = __dirname;
  for (let i = 0; i < 8; i++) {
    if (fs.existsSync(path.join(dir, 'scripts', 'lib', 'theme-checks.mjs'))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return process.cwd();
}

function isHaravanThemeWorkspace(workspaceRoot: string): boolean {
  if (!workspaceRoot || !fs.existsSync(workspaceRoot)) return false;
  if (fs.existsSync(path.join(workspaceRoot, '.haravan-cli_local.json'))) return true;
  if (fs.existsSync(path.join(workspaceRoot, 'config', 'settings.html'))) return true;
  try {
    const detected = PlatformDetector.detectFromWorkspace(workspaceRoot);
    if (detected.platform === 'haravan') return true;
  } catch {}
  return false;
}

function getThemeHierarchyScript(): string {
  return `(() => {
    const template = document.documentElement?.getAttribute('data-template')
      || document.body?.getAttribute('data-template')
      || document.querySelector('meta[name="template"]')?.getAttribute('content')
      || undefined;
    const selector = [
      'header', 'nav', 'main', 'section', 'article', 'aside', 'footer',
      '[data-section-id]', '[data-section-type]', '[data-component]', '[data-section]',
      'section[id^="shopify-section-"]', 'section[id^="haravan-section-"]'
    ].join(', ');
    const sections = Array.from(document.querySelectorAll(selector))
      .slice(0, 200)
      .map((element) => ({
        id: element.getAttribute('data-section-id') || element.getAttribute('data-component') || element.id || undefined,
        type: element.getAttribute('data-section-type') || element.getAttribute('data-component') || element.tagName.toLowerCase(),
        tag: element.tagName.toLowerCase(),
      }));
    return { template, sections };
  })()`;
}
function getProductResolverScript(handle?: string): string {
  const handleJson = JSON.stringify(handle || '');
  return `(async () => {
    try {
      let targetHandle = ${handleJson};
      if (!targetHandle) {
        const pathSegments = window.location.pathname.split('/').filter(Boolean);
        const prodIdx = pathSegments.findIndex((seg) => seg === 'products' || seg === 'san-pham' || seg === 'product');
        if (prodIdx !== -1 && pathSegments[prodIdx + 1]) {
          targetHandle = pathSegments[prodIdx + 1].split('?')[0].split('#')[0];
        }
      }
      let productData = null;
      // 1. Structured JSON-LD / schema.org detection (universal)
      const ldScripts = Array.from(document.querySelectorAll('script[type="application/ld+json"]'));
      for (const s of ldScripts) {
        if (!s.textContent) continue;
        try {
          const parsed = JSON.parse(s.textContent);
          const items = Array.isArray(parsed) ? parsed : (parsed['@graph'] ? parsed['@graph'] : [parsed]);
          const prod = items.find((it) => it && (it['@type'] === 'Product' || it['@type']?.includes?.('Product')));
          if (prod) {
            const priceVal = prod.offers ? (Array.isArray(prod.offers) ? prod.offers[0]?.price : prod.offers.price) : undefined;
            const avail = prod.offers ? (Array.isArray(prod.offers) ? prod.offers[0]?.availability : prod.offers.availability) : undefined;
            productData = {
              handle: targetHandle || prod.sku || (prod.name ? prod.name.toLowerCase().replace(/[^a-z0-9]+/g, '-') : 'product'),
              title: prod.name,
              vendor: typeof prod.brand === 'object' ? prod.brand?.name : (prod.brand || prod.manufacturer),
              price: priceVal ? (typeof priceVal === 'number' ? priceVal : parseFloat(String(priceVal).replace(/[^0-9.]/g, ''))) : undefined,
              compare_at_price: undefined,
              available: avail ? String(avail).includes('InStock') : true,
              variants: [],
              featured_image: Array.isArray(prod.image) ? prod.image[0] : (typeof prod.image === 'object' ? prod.image?.url : prod.image),
            };
            break;
          }
        } catch {}
      }
      // 2. Standard e-commerce DOM JSON script blocks
      if (!productData) {
        const scriptEl = document.querySelector('script[type="application/json"][data-product-json], script[type="application/json"][id*="ProductJson"]');
        if (scriptEl && scriptEl.textContent) {
          try {
            const parsed = JSON.parse(scriptEl.textContent);
            productData = Array.isArray(parsed) ? parsed[0] : parsed;
          } catch {}
        }
      }
      // 3. Storefront runtime window globals
      if (!productData && window.meta && window.meta.product) {
        productData = window.meta.product;
      }
      if (!productData && window.product) {
        productData = window.product;
      }
      // 4. Delegated platform endpoint fallback if handle is detected
      if (!productData && targetHandle) {
        const isShopifyOrHaravan = Boolean(window.Shopify || window.Haravan || window.theme || document.querySelector('link[href*="hstatic.net"], link[href*="cdn.shopify.com"]'));
        if (isShopifyOrHaravan) {
          try {
            const res = await fetch('/products/' + encodeURIComponent(targetHandle) + '.js');
            if (res.ok) {
              productData = await res.json();
            }
          } catch {}
        }
      }
      if (productData) {
        return {
          ok: true,
          handle: targetHandle || productData.handle,
          title: productData.title || productData.name,
          vendor: productData.vendor || productData.brand,
          price: productData.price,
          compare_at_price: productData.compare_at_price,
          available: productData.available,
          variantsCount: Array.isArray(productData.variants) ? productData.variants.length : 1,
          variants: Array.isArray(productData.variants) ? productData.variants.map((v) => ({
            id: v.id,
            title: v.title,
            price: v.price,
            compare_at_price: v.compare_at_price,
            sku: v.sku,
            available: v.available,
            featured_image: v.featured_image ? (typeof v.featured_image === 'string' ? v.featured_image : v.featured_image.src) : undefined,
          })) : [],
          options: productData.options || [],
        };
      }
      return {
        ok: false,
        error: 'No product metadata or structured schema found on current page',
        url: window.location.href,
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  })()`;
}

/**
 * `browser.screenshot` and `anti.screenshot.viewport` are viewport-only
 * capabilities. `anti.screenshot.full_page` is the single canonical full-page
 * capability; silently capturing viewport pixels for a fullPage request would
 * mislabel evidence, so the request is rejected with a typed error.
 */
export function assertViewportOnlyScreenshot(capability: string, fullPage: unknown): void {
  if (fullPage === true) {
    throw new CapabilityError(
      'INVALID_ARGUMENT',
      `${capability} is viewport-only and rejects fullPage: true; use anti.screenshot.full_page for canonical full-page evidence`
    );
  }
}

export function makeBrowserPolicy(options: {
  effect: CapabilityEffectPolicyInput['effect'];
  risk: CapabilityRisk;
  requiresBrowserTarget?: boolean;
  lane?: CapabilityEffectPolicyInput['schedulerLane'];
  timeoutMs?: number;
  duplicateMode?: CapabilityEffectPolicyInput['duplicateMode'];
  ownerCancellationBehavior?: CapabilityEffectPolicyInput['ownerCancellationBehavior'];
  subscriberDisconnectBehavior?: CapabilityEffectPolicyInput['subscriberDisconnectBehavior'];
  cancellationAckTimeoutMs?: number;
  receiptReadPermission?: CapabilityRisk;
}): CapabilityEffectPolicyInput {
  const reqTarget = Boolean(options.requiresBrowserTarget);
  const defaultLane = reqTarget ? (options.risk === 'read' ? 'short-passive' : 'viewport-gate') : 'unbounded';
  const ownerCancellation = options.ownerCancellationBehavior || (options.effect === 'read' ? 'abort-immediate' : 'drain-and-persist');
  const subscriberDisconnect = options.subscriberDisconnectBehavior || (ownerCancellation === 'abort-immediate' ? 'abort-when-unobserved' : 'detach-and-continue');
  const timeoutMs = options.timeoutMs || 30_000;
  const cancellationAckTimeoutMs = options.cancellationAckTimeoutMs || Math.min(timeoutMs, 5_000);
  return {
    effect: options.effect,
    risk: options.risk,
    requiresBrowserTarget: reqTarget,
    schedulerLane: options.lane || defaultLane,
    duplicateMode: options.duplicateMode || (options.effect === 'destructive-mutation' ? 'reject-concurrent' : 'in-process-join'),
    recordedVisibility: 'tenant-scoped',
    receiptReadPermission: options.receiptReadPermission || options.risk,
    timeoutMs,
    retentionPolicy: 'run-durable',
    ownerCancellationBehavior: ownerCancellation,
    subscriberDisconnectBehavior: subscriberDisconnect,
    cancellationAckTimeoutMs,
    policyVersion: 1,
  };
}

/**
 * Terminal verdict recorded on a workspace QA receipt. `QA_INCONCLUSIVE` is the only
 * honest verdict when the workflow never returned a structured report (any throw),
 * which is what makes the receipt writable on the failure path at all.
 */
export type QaReceiptVerdict = 'QA_PASSED' | 'QA_FAILED' | 'QA_INCONCLUSIVE';

/** Bound on a non-CapabilityError thrown value recorded as `errorCode`. */
const QA_RECEIPT_ERROR_CODE_MAX = 200;
/** Bound on the human-readable message recorded as `errorMessage`. */
const QA_RECEIPT_ERROR_MESSAGE_MAX = 2000;

/** `String(value)` cannot be trusted on a hostile thrown object; it may throw itself. */
export function safeErrorText(value: unknown): string {
  try {
    return String(value);
  } catch {
    return 'UNKNOWN_ERROR';
  }
}

/**
 * A throw terminates the QA call without a report, so no pass/fail can be claimed.
 * The parameter is accepted (not ignored) so callers can extend the classification
 * per error class without changing the call site.
 */
export function classifyTerminalVerdict(_err: unknown): 'QA_INCONCLUSIVE' {
  return 'QA_INCONCLUSIVE';
}

/** Leading `UPPER_SNAKE:` token of a message, e.g. `CAPTURE_TIMEOUT: Page.captureScreenshot ...`. */
const QA_RECEIPT_LEADING_CODE = /^([A-Z][A-Z0-9_]{2,}):/;

/**
 * Machine-readable code for the receipt, so a consumer gate can branch on the failure
 * class instead of parsing prose. Ordered by reliability:
 *   1. `CapabilityError.code` — the control-plane's own taxonomy.
 *   2. Any other typed error carrying a non-empty string `code` — the production
 *      `CAPTURE_TIMEOUT` evidence is thrown as a `CaptureError` (`visual-capture.ts`),
 *      not a `CapabilityError`, and duck-typing is what keeps `errorCode:
 *      "CAPTURE_TIMEOUT"` true on the real path.
 *   3. A leading `UPPER_SNAKE:` token of the message (`CAPTURE_TIMEOUT: ...`).
 *   4. `String(err)`, truncated so one hostile thrown value cannot bloat the receipt.
 */
export function extractErrorCode(err: unknown): string {
  if (err instanceof CapabilityError) return err.code;
  if (err && typeof err === 'object') {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string' && code.trim()) return code.slice(0, QA_RECEIPT_ERROR_CODE_MAX);
  }
  const message = err instanceof Error ? err.message : safeErrorText(err);
  const leading = QA_RECEIPT_LEADING_CODE.exec(message.trim());
  if (leading?.[1]) return leading[1];
  return safeErrorText(err).slice(0, QA_RECEIPT_ERROR_CODE_MAX);
}

/** Human-readable detail for the receipt; `null` when the thrown value carries none. */
export function extractErrorMessage(err: unknown): string | null {
  if (err instanceof Error) return err.message.slice(0, QA_RECEIPT_ERROR_MESSAGE_MAX);
  const text = safeErrorText(err);
  return text ? text.slice(0, QA_RECEIPT_ERROR_MESSAGE_MAX) : null;
}

/** Profile `theme.qa_validate` grades under when the caller names none. */
export const DEFAULT_QA_VALIDATE_PROFILE: QaProfile = DEFAULT_QA_PROFILE;
const QA_SETTLE_TIMEOUT_KEYS = ['networkTimeoutMs', 'fontsTimeoutMs', 'imagesTimeoutMs', 'domTimeoutMs', 'totalTimeoutMs'] as const;
const QA_SETTLE_TIMEOUT_MAX_MS = 120_000;
const QA_MAX_LISTED_ITEMS = 50;
const QA_MAX_SELECTOR_CHARS = 200;
const QA_THRESHOLD_KEYS = ['minTextPx', 'minTapHitPx'] as const;

export interface QaValidateOptions {
  /** quick runs the no-sweep structural pass that can never certify; certified is the full cycle. */
  mode?: ThemeQaMode;
  thresholds?: QaThresholds;
  waivers: QaWaiver[];
  settle?: QaSettleOverrides;
  coverageFloor?: number;
  profile?: QaProfile;
  expectedStatus?: number;
  /** Declared greenfield run: the caller states why no visual baseline exists. */
  greenfield?: { reason: string };
  /** Visual-compare evidence per standard size: receipt ids the host resolves, or legacy caller-asserted numbers. */
  baselineViewports?: BaselineViewportsInput;
  /** The part of the page this run is about; only `selectors` are resolved on the live page, `files` is a label. */
  scope?: { selectors?: string[]; files?: string[] };
  denseHeaderSweep?: boolean;
}

function invalidQaArgument(message: string): CapabilityError {
  return new CapabilityError('INVALID_ARGUMENT', `theme.qa_validate: ${message}`);
}

/** The one description of the baseline object, shared by theme.qa_validate and its alias. */
const BASELINE_VIEWPORTS_DESCRIPTION =
  'Visual-compare evidence per standard size (desktop 1100+, tablet 768-1100, mobile below 768). Pass {compareReceiptId} from an anti.visual.compare result: the host reads the numbers from its own comparison ledger, so a receipt-backed run can be CERTIFIED. Legacy {mismatchPercent, passed} is still accepted but is caller-asserted and caps the run at STRUCTURAL. The QA matrix ANDs the numbers with its own verdict, so they can only downgrade. Not the multi-breakpoint sweep (that is multiBreakpoint)';

/** Per-size entry of baselineViewports: a ledger receipt id, or the legacy caller-asserted numbers. */
function baselineViewportEntrySchema(): Record<string, unknown> {
  return {
    type: 'object',
    properties: {
      compareReceiptId: { type: 'string', description: 'compareReceiptId returned by anti.visual.compare for this size' },
      mismatchPercent: { type: 'number' },
      passed: { type: 'boolean' },
    },
  };
}

function baselineViewportsSchema(): Record<string, unknown> {
  return {
    type: 'object',
    description: BASELINE_VIEWPORTS_DESCRIPTION,
    properties: {
      desktop: baselineViewportEntrySchema(),
      tablet: baselineViewportEntrySchema(),
      mobile: baselineViewportEntrySchema(),
    },
  };
}

/** Scope and header-sweep inputs shared by theme.qa_validate and its alias. */
function qaScopeProperties(): Record<string, unknown> {
  return {
    scope: {
      type: 'object',
      description: 'The part of the page this run is about. selectors are resolved on the live page; when everything inside them is clean the run can earn CERTIFIED_SCOPED while the page verdict stays as measured. files is a label recorded on the receipt, not a selector. Ignored when annotationId decides the scope; a scoped result never unlocks the QA gate',
      properties: {
        selectors: { type: 'array', items: { type: 'string' } },
        files: { type: 'array', items: { type: 'string' } },
      },
    },
    denseHeaderSweep: { type: 'boolean', description: 'Also sweep the widths between the standard breakpoints (700-1300) for header geometry. Default: on under build-strict, off under audit' },
  };
}

const TITLE_LEVELS = ['h1', 'h2', 'h3', 'h4'] as const;

function parseTitleScale(value: unknown): Record<'h1' | 'h2' | 'h3' | 'h4', [number, number]> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalidQaArgument('thresholds.titleScale must be an object with h1, h2, h3 and h4');
  const raw = value as Record<string, unknown>;
  const out = {} as Record<'h1' | 'h2' | 'h3' | 'h4', [number, number]>;
  for (const level of TITLE_LEVELS) {
    const range = raw[level];
    if (!Array.isArray(range) || range.length !== 2 || range.some((n) => typeof n !== 'number' || !Number.isFinite(n) || n <= 0) || (range[0] as number) > (range[1] as number)) {
      throw invalidQaArgument(`thresholds.titleScale.${level} must be [min, max] positive numbers with min <= max`);
    }
    out[level] = [range[0] as number, range[1] as number];
  }
  return out;
}

const VIEWPORT_MIN_PX = 200;
const VIEWPORT_MAX_PX = 3000;
const VIEWPORTS_MAX_ENTRIES = 5;

/** Schema fragment for the optional extra sweep sizes of the responsive and batch matrix tools. */
const VIEWPORTS_SCHEMA = {
  type: 'array',
  maxItems: VIEWPORTS_MAX_ENTRIES,
  description: `Extra viewport sizes appended to the standard widths, e.g. landscape phone {w:667,h:375}, laptop {w:1366,h:600}, short phone {w:375,h:350}. At most ${VIEWPORTS_MAX_ENTRIES} entries, w and h ${VIEWPORT_MIN_PX}-${VIEWPORT_MAX_PX} CSS px`,
  items: {
    type: 'object',
    properties: { w: { type: 'number' }, h: { type: 'number' } },
    required: ['w', 'h'],
  },
};

/** Validates the `viewports: [{w,h}]` array; absent means "standard sizes only". */
export function parseViewportsParam(value: unknown, capability: string): Array<{ w: number; h: number }> | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length === 0 || value.length > VIEWPORTS_MAX_ENTRIES) {
    throw new CapabilityError('INVALID_ARGUMENT', `${capability}: viewports must be an array of 1-${VIEWPORTS_MAX_ENTRIES} {w,h} entries`);
  }
  return value.map((entry, index) => {
    const item = entry as { w?: unknown; h?: unknown } | null;
    const w = item?.w;
    const h = item?.h;
    const inRange = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= VIEWPORT_MIN_PX && n <= VIEWPORT_MAX_PX;
    if (!item || typeof item !== 'object' || !inRange(w) || !inRange(h)) {
      throw new CapabilityError('INVALID_ARGUMENT', `${capability}: viewports[${index}] needs integer w and h between ${VIEWPORT_MIN_PX} and ${VIEWPORT_MAX_PX}`);
    }
    return { w, h };
  });
}

function readSelectorList(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.length > QA_MAX_LISTED_ITEMS) throw invalidQaArgument(`${field} must be an array of at most ${QA_MAX_LISTED_ITEMS} selectors`);
  return value.map((item) => {
    if (typeof item !== 'string' || !item.trim() || item.length > QA_MAX_SELECTOR_CHARS) throw invalidQaArgument(`${field} entries must be non-empty strings of at most ${QA_MAX_SELECTOR_CHARS} characters`);
    return item.trim();
  });
}

/** Validates and normalizes the caller-tunable qa_validate inputs; any malformed value is refused, never defaulted. */
export function parseQaValidateOptions(params: Record<string, unknown>): QaValidateOptions {
  const out: QaValidateOptions = { waivers: [] };

  if (params.viewports !== undefined) {
    throw new CapabilityError('INVALID_ARGUMENT', 'theme.qa_validate: viewports was renamed to baselineViewports ({desktop,tablet,mobile} visual-compare results); theme.qa_validate takes no sweep list, use multiBreakpoint or anti.inspect.responsive_matrix {viewports:[{w,h}]} for custom sizes', {
      capability: 'theme.qa_validate',
      renamedField: { from: 'viewports', to: 'baselineViewports' },
    });
  }

  if (params.mode !== undefined) {
    if (params.mode !== 'quick' && params.mode !== 'certified') throw invalidQaArgument("mode must be 'quick' or 'certified'");
    out.mode = params.mode;
  }

  if (params.profile !== undefined) {
    if (params.profile !== 'audit' && params.profile !== 'build-strict') throw invalidQaArgument("profile must be 'audit' or 'build-strict'");
    out.profile = params.profile;
  }

  if (params.thresholds !== undefined) {
    const raw = params.thresholds as Record<string, unknown> | null;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw invalidQaArgument('thresholds must be an object');
    const thresholds = {} as Record<string, number>;
    for (const key of QA_THRESHOLD_KEYS) {
      const value = raw[key];
      if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) throw invalidQaArgument(`thresholds.${key} must be a positive number`);
      thresholds[key] = value;
    }
    const extras: { titleScale?: Record<'h1' | 'h2' | 'h3' | 'h4', [number, number]>; inputHeightBandPx?: number } = {};
    if (raw.titleScale !== undefined) extras.titleScale = parseTitleScale(raw.titleScale);
    if (raw.inputHeightBandPx !== undefined) {
      const band = raw.inputHeightBandPx;
      if (typeof band !== 'number' || !Number.isFinite(band) || band <= 0 || band > 64) throw invalidQaArgument('thresholds.inputHeightBandPx must be a number between 0 and 64');
      extras.inputHeightBandPx = band;
    }
    out.thresholds = { ...thresholds, ...extras } as unknown as QaThresholds;
  }

  if (params.coverageFloor !== undefined) {
    const floor = params.coverageFloor;
    if (typeof floor !== 'number' || !Number.isFinite(floor) || floor < 0 || floor > 1) throw invalidQaArgument('coverageFloor must be a number between 0 and 1');
    out.coverageFloor = floor;
  }

  if (params.waivers !== undefined) {
    if (!Array.isArray(params.waivers) || params.waivers.length > QA_MAX_LISTED_ITEMS) throw invalidQaArgument(`waivers must be an array of at most ${QA_MAX_LISTED_ITEMS} {rule, reason} entries`);
    out.waivers = params.waivers.map((entry) => {
      const item = entry as { rule?: unknown; reason?: unknown } | null;
      if (!item || typeof item !== 'object' || typeof item.rule !== 'string' || !item.rule.trim() || typeof item.reason !== 'string' || !item.reason.trim()) {
        throw invalidQaArgument('each waiver needs a non-empty rule and a non-empty reason');
      }
      return { rule: item.rule.trim().slice(0, 80), reason: item.reason.trim().slice(0, 500) };
    });
  }

  if (params.expectedStatus !== undefined) {
    const status = params.expectedStatus;
    if (typeof status !== 'number' || !Number.isInteger(status) || status < 100 || status > 599) throw invalidQaArgument('expectedStatus must be an HTTP status code between 100 and 599');
    out.expectedStatus = status;
  }

  const settle: QaSettleOverrides = {};
  if (params.settle !== undefined) {
    const raw = params.settle as Record<string, unknown> | null;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw invalidQaArgument('settle must be an object');
    if (raw.scopeSelector !== undefined) {
      if (typeof raw.scopeSelector !== 'string' || !raw.scopeSelector.trim() || raw.scopeSelector.length > QA_MAX_SELECTOR_CHARS) throw invalidQaArgument('settle.scopeSelector must be a non-empty selector string');
      settle.scopeSelector = raw.scopeSelector.trim();
    }
    if (raw.ignoreSelectors !== undefined) settle.ignoreSelectors = readSelectorList(raw.ignoreSelectors, 'settle.ignoreSelectors');
    for (const key of QA_SETTLE_TIMEOUT_KEYS) {
      const value = raw[key];
      if (value === undefined) continue;
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 1 || value > QA_SETTLE_TIMEOUT_MAX_MS) throw invalidQaArgument(`settle.${key} must be a number between 1 and ${QA_SETTLE_TIMEOUT_MAX_MS}`);
      settle[key] = value;
    }
  }
  if (params.ignoreSelectors !== undefined) {
    const top = readSelectorList(params.ignoreSelectors, 'ignoreSelectors');
    settle.ignoreSelectors = [...(settle.ignoreSelectors ?? []), ...top.filter((s) => !(settle.ignoreSelectors ?? []).includes(s))];
  }
  if (Object.keys(settle).length > 0) out.settle = settle;

  if (params.greenfield !== undefined) {
    const raw = params.greenfield as Record<string, unknown> | null;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw invalidQaArgument('greenfield must be an object {reason}');
    if (typeof raw.reason !== 'string' || !raw.reason.trim()) throw invalidQaArgument('greenfield.reason must be a non-empty string naming why no visual baseline exists');
    out.greenfield = { reason: raw.reason.trim().slice(0, 500) };
  }

  const baselineViewports = parseBaselineViewportsInput(params.baselineViewports, 'theme.qa_validate');
  if (baselineViewports) out.baselineViewports = baselineViewports;

  if (params.scope !== undefined) {
    const raw = params.scope as Record<string, unknown> | null;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw invalidQaArgument('scope must be an object {selectors, files}');
    const scope: { selectors?: string[]; files?: string[] } = {};
    if (raw.selectors !== undefined) scope.selectors = readSelectorList(raw.selectors, 'scope.selectors');
    if (raw.files !== undefined) scope.files = readSelectorList(raw.files, 'scope.files');
    if (!scope.selectors?.length && !scope.files?.length) throw invalidQaArgument('scope needs at least one selector in selectors or one path in files');
    out.scope = scope;
  }

  if (params.denseHeaderSweep !== undefined) {
    if (typeof params.denseHeaderSweep !== 'boolean') throw invalidQaArgument('denseHeaderSweep must be a boolean');
    out.denseHeaderSweep = params.denseHeaderSweep;
  }
  return out;
}

/** The most baseline ids a refusal message lists; the full count travels beside them. */
export const GREENFIELD_BASELINE_ID_LIMIT = 3;

/** Origin of a live tab URL; null for about:blank and other opaque origins. */
export function originOfUrl(url: string | undefined | null): string | null {
  if (!url) return null;
  try {
    const origin = new URL(url).origin;
    return origin === 'null' ? null : origin;
  } catch {
    return null;
  }
}

/** Route path of a live tab URL without trailing slashes (`/` for the home page); null when the URL is unusable. */
export function pathnameOfUrl(url: string | undefined | null): string | null {
  if (!url) return null;
  try {
    return normalizeRoutePath(new URL(url).pathname);
  } catch {
    return null;
  }
}

/** Origin of the page a baseline was captured on, or null when its manifest recorded none usable. */
function baselineManifestOrigin(manifest: { captureStateMini?: unknown }): string | null {
  const mini = manifest.captureStateMini;
  if (!mini || typeof mini !== 'object' || !('observedUrl' in mini)) return null;
  return typeof mini.observedUrl === 'string' ? originOfUrl(mini.observedUrl) : null;
}

/** At most `GREENFIELD_BASELINE_ID_LIMIT` ids plus the total, for refusal messages and details. */
export function summarizeBaselineIds(ids: readonly string[]): { baselineIds: string[]; total: number; listed: string } {
  const baselineIds = ids.slice(0, GREENFIELD_BASELINE_ID_LIMIT);
  const total = ids.length;
  const listed = total > baselineIds.length ? `${baselineIds.join(', ')} and ${total - baselineIds.length} more` : baselineIds.join(', ');
  return { baselineIds, total, listed };
}

/**
 * Ids of the promoted visual baselines that stand in the way of a greenfield run for the caller's
 * workspace / theme root.
 *
 * Scoping order:
 *   1. Workspace + project must match.
 *   2. When a baseline manifest records an explicit `workspaceRoot` and the caller names a
 *      `workspaceRoot`, only baselines belonging to that theme root count (and origin still narrows).
 *   3. When a baseline manifest records an `observedUrl` origin, another storefront origin is skipped.
 *   4. A legacy baseline with neither `workspaceRoot` nor `origin` still blocks the primary/bound
 *      workspace root (or any call whose origin/root is unknown), but does NOT block a distinct
 *      child theme root inside a multi-theme project once the child's storefront origin is known
 *      (and `resolveBaselineViewports` refuses to certify a child root with such a legacy baseline).
 *   5. An unreadable store or corrupt manifest fails closed.
 */
export function listPromotedBaselineIds(
  browser: BrowserControlPort,
  context: {
    workspaceId?: string;
    projectId?: string;
    origin?: string | null;
    workspaceRoot?: string | null;
    boundWorkspaceRoot?: string | null;
  }
): string[] {
  const authority = browser.baselineAuthority;
  if (!authority || typeof authority.getBaselineDir !== 'function') {
    throw new CapabilityError('EXECUTION_ERROR', 'The promoted baseline store is not available, so a greenfield run cannot prove that no baseline exists', {
      recovery: 'run theme.qa_validate without greenfield and supply baselineViewports from an anti.visual.compare against a promoted baseline',
    });
  }
  if (!context.workspaceId) {
    throw new CapabilityError('WORKSPACE_UNBOUND', 'A greenfield run needs the bound workspace to look up its promoted baselines');
  }
  const dir = authority.getBaselineDir(context.workspaceId);
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((name) => /^vbase_[a-zA-Z0-9_-]+\.json$/.test(name));
  } catch (err) {
    throw new CapabilityError('EXECUTION_ERROR', `The promoted baseline directory could not be read: ${(err as Error).message}`, {
      recovery: 'repair the baseline store, or run theme.qa_validate without greenfield',
    });
  }
  const callerRootKey = normalizeWorkspaceRootKey(context.workspaceRoot);
  const isChildRoot = isChildWorkspaceRoot(context.workspaceRoot, context.boundWorkspaceRoot);
  const found: string[] = [];
  for (const name of names) {
    const id = name.slice(0, -'.json'.length);
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) as {
        workspaceId?: unknown;
        projectId?: unknown;
        workspaceRoot?: unknown;
        captureStateMini?: unknown;
      };
      const sameWorkspace = manifest.workspaceId === undefined || manifest.workspaceId === context.workspaceId;
      const sameProject = typeof manifest.projectId !== 'string' || !context.projectId || manifest.projectId === context.projectId;
      if (!sameWorkspace || !sameProject) continue;
      const recordedOrigin = baselineManifestOrigin(manifest);
      const recordedRootKey = typeof manifest.workspaceRoot === 'string' ? normalizeWorkspaceRootKey(manifest.workspaceRoot) : null;
      if (recordedRootKey && callerRootKey) {
        if (recordedRootKey !== callerRootKey) continue;
        if (context.origin && recordedOrigin && recordedOrigin !== context.origin) continue;
        found.push(id);
        continue;
      }
      if (recordedOrigin) {
        if (context.origin && recordedOrigin !== context.origin) continue;
        found.push(id);
        continue;
      }
      if (isChildRoot && context.origin) continue;
      found.push(id);
    } catch {
      // An unreadable manifest still names a baseline that was promoted here: never read it as absence.
      found.push(id);
    }
  }
  return found.sort();
}

/** Arguments of the agent type capability and its aliases. */
interface AgentTypeParams {
  selector?: string;
  ref?: string;
  text?: string;
  fromEnv?: string;
  secret?: boolean;
  clear?: boolean;
  trusted?: boolean;
  force?: boolean;
  actionTimeoutMs?: number;
  tabId?: string;
  paneId?: 'desktop' | 'mobile';
}

const ACTION_TIMEOUT_PROPERTY = { type: 'number', description: 'Actionability auto-wait timeout in ms (200-10000, default 1500)' };

function agentTypeInputSchema(): Record<string, unknown> {
  return {
    type: 'object',
    properties: {
      selector: { type: 'string' },
      ref: { type: 'string' },
      locator: locatorSchema(),
      ...expectNavigationProperties(),
      text: { type: 'string' },
      fromEnv: { type: 'string', description: 'Name of a main-process environment variable (ANTIFAN_SECRET_ prefix only) whose value is typed instead of `text`, so a password or token never passes through tool arguments, receipts or logs. Mutually exclusive with `text`; implies secret' },
      secret: { type: 'boolean', description: 'Mark the typed text as sensitive: the field is masked in screenshots and snapshots and the value is kept out of receipts' },
      clear: { type: 'boolean', description: 'Select the field content and delete it before typing; with clear:true and no text (or text:"") the field is only emptied' },
      trusted: { type: 'boolean' },
      force: { type: 'boolean', description: 'Skip the occlusion and animation-stability gates for a knowingly covered or endlessly animating target' },
      actionTimeoutMs: ACTION_TIMEOUT_PROPERTY,
      x: { type: 'number', description: 'Type into the element at this viewport point: a trusted click lands there first and the text goes to the field it focuses. Requires y; cannot be combined with ref/selector/locator' },
      y: { type: 'number', description: 'Vertical CSS pixel of the point for x' },
      tabId: { type: 'string' },
      paneId: { type: 'string', enum: ['desktop', 'mobile'] },
    },
    // Forms that may be combined (`text` with `clear`); text and fromEnv still exclude each other in the port.
    // `clear` alone is a form because emptying a field types nothing and the presence gate treats text:"" as absent.
    anyOf: [{ required: ['text'] }, { required: ['fromEnv'] }, { required: ['clear'] }],
  };
}

const FORCE_PROPERTY = { type: 'boolean', description: 'Skip the occlusion and animation-stability gates for a knowingly covered or endlessly animating target' };

/** Input schema of the agent move capability and its aliases. */
function agentMoveInputSchema(): Record<string, unknown> {
  return {
    type: 'object',
    properties: {
      selector: { type: 'string' }, ref: { type: 'string' }, locator: locatorSchema(),
      x: { type: 'number' }, y: { type: 'number' }, label: { type: 'string' },
      force: FORCE_PROPERTY,
      tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] },
    },
  };
}

/** Input schema of the agent click capability and its aliases. */
function agentClickInputSchema(): Record<string, unknown> {
  return {
    type: 'object',
    properties: {
      selector: { type: 'string' }, ref: { type: 'string' }, locator: locatorSchema(),
      x: { type: 'number' }, y: { type: 'number' }, label: { type: 'string' },
      trusted: { type: 'boolean' },
      force: FORCE_PROPERTY,
      actionTimeoutMs: ACTION_TIMEOUT_PROPERTY,
      ...expectNavigationProperties(),
      tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] },
    },
  };
}

/** Input schema of the agent hover capability and its aliases. */
function agentHoverInputSchema(): Record<string, unknown> {
  return {
    type: 'object',
    properties: {
      selector: { type: 'string' }, ref: { type: 'string' }, locator: locatorSchema(),
      x: { type: 'number' }, y: { type: 'number' }, label: { type: 'string' },
      force: FORCE_PROPERTY,
      actionTimeoutMs: ACTION_TIMEOUT_PROPERTY,
      ...expectNavigationProperties(),
      tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] },
    },
  };
}

const NETWORK_INSPECT_DESCRIPTION = 'Read the tab\'s recorded network requests (method, URL, status, timing, failure, redirect chain, allowlisted headers) filtered by URL pattern, method, status class, resource type or sequence. Response and request bodies are never captured. Use sinceSeq with the returned highestSeq to read only new entries.';

/** Arguments of the network inspection capability and its alias. */
interface InspectNetworkParams {
  tabId?: string;
  paneId?: 'desktop' | 'mobile';
  urlPattern?: string;
  method?: string;
  status?: number | string;
  resourceType?: string;
  sinceSeq?: number;
  limit?: number;
  includeHeaders?: boolean;
  includeBodies?: boolean;
}

function inspectNetworkInputSchema(): Record<string, unknown> {
  return {
    type: 'object',
    properties: {
      tabId: { type: 'string' },
      paneId: { type: 'string', enum: ['desktop', 'mobile'] },
      urlPattern: { type: 'string', description: 'Case-insensitive URL substring, or /regex/flags' },
      method: { type: 'string', description: 'HTTP method, for example POST' },
      status: { description: 'Exact status code (number), "failed" / "error", or a class: "2xx", "3xx", "4xx", "5xx"', anyOf: [{ type: 'number' }, { type: 'string' }] },
      resourceType: { type: 'string', description: 'xhr, fetch, document, script, stylesheet, image, font, ...' },
      sinceSeq: { type: 'number', description: 'Return only entries recorded after this sequence number' },
      limit: { type: 'number', description: 'Entries to return (1-500, default 100)' },
      includeHeaders: { type: 'boolean', description: 'Include allowlisted request/response headers (default true); false drops all headers' },
      includeBodies: { type: 'boolean', description: 'Bodies are never captured; true is refused' },
    },
  };
}

/** Refuses malformed filters up front; the port re-validates the values it interprets. */
function parseInspectNetworkParams(capability: string, params: InspectNetworkParams): InspectNetworkParams {
  const input = params ?? {};
  if (input.status !== undefined && typeof input.status !== 'number' && typeof input.status !== 'string') {
    throw new CapabilityError('INVALID_ARGUMENT', `${capability}: status must be a number or a string such as "failed" or "4xx"`);
  }
  if (input.limit !== undefined && (typeof input.limit !== 'number' || !Number.isInteger(input.limit) || input.limit < 1 || input.limit > 500)) {
    throw new CapabilityError('INVALID_ARGUMENT', `${capability}: limit must be an integer from 1 to 500`);
  }
  if (input.sinceSeq !== undefined && (typeof input.sinceSeq !== 'number' || !Number.isInteger(input.sinceSeq) || input.sinceSeq < 0)) {
    throw new CapabilityError('INVALID_ARGUMENT', `${capability}: sinceSeq must be a non-negative integer`);
  }
  for (const key of ['urlPattern', 'method', 'resourceType'] as const) {
    if (input[key] !== undefined && (typeof input[key] !== 'string' || !input[key])) {
      throw new CapabilityError('INVALID_ARGUMENT', `${capability}: ${key} must be a non-empty string`);
    }
  }
  return input;
}

const SET_CONTROL_DESCRIPTION = 'Set a checkbox, radio, switch, toggle or aria-checked/pressed control to a desired state and read it back: clicks only when the observed state differs, so repeating the call never flips it twice. Returns applied, changed, desired and the before/observed control state.';

/** Arguments of the set-control capability and its alias. */
interface SetControlParams {
  ref?: string;
  selector?: string;
  locator?: Record<string, unknown>;
  state?: boolean | string;
  trusted?: boolean;
  force?: boolean;
  actionTimeoutMs?: number;
  tabId?: string;
  paneId?: 'desktop' | 'mobile';
}

function setControlInputSchema(): Record<string, unknown> {
  return {
    type: 'object',
    properties: {
      ref: { type: 'string', description: 'Semantic reference token (@e1) of the control' },
      selector: { type: 'string', description: 'CSS selector of the control' },
      locator: locatorSchema(),
      state: { description: 'Desired state: true/false or "on"/"off", "true"/"false", "checked"/"unchecked", "yes"/"no", "1"/"0", "selected", "pressed"', anyOf: [{ type: 'boolean' }, { type: 'string' }] },
      trusted: { type: 'boolean' },
      force: FORCE_PROPERTY,
      actionTimeoutMs: ACTION_TIMEOUT_PROPERTY,
      tabId: { type: 'string' },
      paneId: { type: 'string', enum: ['desktop', 'mobile'] },
    },
    required: ['state'],
    oneOf: [{ required: ['ref'] }, { required: ['selector'] }, { required: ['locator'] }],
  };
}

/** Arguments of the switch-tab capability and its aliases. */
interface SwitchTabParams {
  tabId?: string;
  restoreWindow?: boolean;
}

function switchTabInputSchema(): Record<string, unknown> {
  return {
    type: 'object',
    properties: {
      tabId: { type: 'string' },
      restoreWindow: { type: 'boolean', description: 'Restore the tab\'s host window when it is minimized or hidden, without taking focus. Without it a hidden window stays hidden and the result reports rendered:false with hostWindowHidden:true' },
    },
    required: ['tabId'],
  };
}

function switchTabFromParams(
  browser: BrowserControlPort,
  params: SwitchTabParams,
  context: CapabilityRequestContext | AuthenticatedCapabilityContext
): unknown {
  if (params?.restoreWindow !== undefined && typeof params.restoreWindow !== 'boolean') {
    throw new CapabilityError('INVALID_ARGUMENT', 'restoreWindow must be a boolean');
  }
  const authCtx = context as Partial<AuthenticatedCapabilityContext>;
  return browser.switchTab(String(params?.tabId || ''), {
    target: context.browserTarget as BrowserTarget,
    attachmentId: authCtx.attachmentId,
    runId: authCtx.runId,
    attemptId: authCtx.attemptId,
    isAgent: Boolean(authCtx.attachmentId),
    ...(params?.restoreWindow === true ? { restoreWindow: true } : {}),
  });
}

/** Arguments of the file upload capability and its aliases. */
interface FileUploadParams {
  refOrSelector?: unknown;
  ref?: unknown;
  selector?: unknown;
  filePaths?: unknown;
  files?: unknown;
  paths?: unknown;
  filePath?: unknown;
  path?: unknown;
  file?: unknown;
  workspaceRoot?: unknown;
  viaFileChooser?: unknown;
  tabId?: string;
  paneId?: 'desktop' | 'mobile';
}

interface NormalizedFileUploadParams {
  refOrSelector: string;
  filePaths: string[];
  workspaceRoot?: string;
  workspaceRootAuthoritative?: boolean;
  viaFileChooser?: boolean;
  tabId?: string;
  paneId?: 'desktop' | 'mobile';
}

const FILE_UPLOAD_EXAMPLE = '{"refOrSelector":"#main","filePaths":["C:/path/to/file.txt"]}';
const FILE_UPLOAD_ACCEPTED_KEYS =
  "target: 'refOrSelector' | 'ref' | 'selector'; files: 'filePaths' | 'files' | 'paths' | 'filePath' | 'path' | 'file' (string or string[]); optional: 'viaFileChooser' (boolean), 'workspaceRoot' (string), 'tabId', 'paneId' ('desktop'|'mobile')";
const FILE_UPLOAD_CONTROL_CHAR_RE = /[\x00-\x1f]/;

function normalizeUploadPathEntry(raw: string): string {
  const trimmed = raw.trim();
  if (FILE_UPLOAD_CONTROL_CHAR_RE.test(trimmed)) return trimmed;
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

function sameWorkspacePath(a: string, b: string): boolean {
  const norm = (p: string): string => {
    const resolved = path.resolve(p);
    let real = resolved;
    try {
      real = fs.realpathSync(resolved);
    } catch {}
    return process.platform === 'win32' ? real.toLowerCase() : real;
  };
  return norm(a) === norm(b);
}

/**
 * Accepts canonical fields plus common agent aliases (ref/selector, files/paths/filePath/path/file),
 * wraps a single file path string into a 1-element array, normalizes Windows slashes and file:// URIs,
 * and emits actionable INVALID_ARGUMENT errors naming the exact bad parameter + a valid Example.
 */
export function normalizeFileUploadParams(raw: FileUploadParams | undefined | null): NormalizedFileUploadParams {
  const p: FileUploadParams = raw && typeof raw === 'object' ? raw : {};
  const rawTarget =
    p.refOrSelector !== undefined ? p.refOrSelector :
    p.ref !== undefined ? p.ref :
    p.selector;
  if (typeof rawTarget !== 'string' || !rawTarget.trim()) {
    throw new CapabilityError(
      'INVALID_ARGUMENT',
      `file_upload: field 'refOrSelector' (alias 'ref'/'selector') must be a non-empty string (received ${rawTarget === undefined ? 'undefined' : typeof rawTarget}). Accepted keys - ${FILE_UPLOAD_ACCEPTED_KEYS}. Example: ${FILE_UPLOAD_EXAMPLE}`,
      { invalid: ['refOrSelector'], example: FILE_UPLOAD_EXAMPLE }
    );
  }
  const refOrSelector = rawTarget.trim();

  const rawFiles =
    p.filePaths !== undefined ? p.filePaths :
    p.files !== undefined ? p.files :
    p.paths !== undefined ? p.paths :
    p.filePath !== undefined ? p.filePath :
    p.path !== undefined ? p.path :
    p.file;

  const list = typeof rawFiles === 'string'
    ? (rawFiles.trim() ? [rawFiles] : [])
    : Array.isArray(rawFiles)
      ? rawFiles
      : null;

  if (!list || list.length === 0) {
    const received = rawFiles === undefined ? 'undefined' : Array.isArray(rawFiles) ? 'empty array' : typeof rawFiles === 'string' ? 'empty string' : typeof rawFiles;
    throw new CapabilityError(
      'INVALID_ARGUMENT',
      `file_upload: field 'filePaths' (alias 'files'/'paths'/'filePath'/'path'/'file') must be a non-empty path string or string[] (received ${received}). Accepted keys - ${FILE_UPLOAD_ACCEPTED_KEYS}. Example: ${FILE_UPLOAD_EXAMPLE}`,
      { invalid: ['filePaths'], example: FILE_UPLOAD_EXAMPLE }
    );
  }

  const filePaths: string[] = [];
  for (let i = 0; i < list.length; i++) {
    const entry = list[i];
    if (typeof entry !== 'string' || !entry.trim()) {
      const desc = typeof entry === 'string' ? 'empty string' : typeof entry;
      throw new CapabilityError(
        'INVALID_ARGUMENT',
        `file_upload: every entry in 'filePaths' must be a non-empty string (filePaths[${i}] is ${desc}). Accepted keys - ${FILE_UPLOAD_ACCEPTED_KEYS}. Example: ${FILE_UPLOAD_EXAMPLE}`,
        { invalid: ['filePaths'], example: FILE_UPLOAD_EXAMPLE }
      );
    }
    if (FILE_UPLOAD_CONTROL_CHAR_RE.test(entry)) {
      throw new CapabilityError(
        'INVALID_ARGUMENT',
        `file_upload rejected field 'filePaths[${i}]': path contains a control character (U+${(entry.match(FILE_UPLOAD_CONTROL_CHAR_RE)![0].charCodeAt(0)).toString(16).padStart(4, '0')}), likely an unescaped backslash in a Windows path inside JSON (\\t, \\n, \\r, \\b, \\f became control characters). Use forward slashes (E:/...) or doubled backslashes (E:\\\\...). Accepted keys - ${FILE_UPLOAD_ACCEPTED_KEYS}. Example: ${FILE_UPLOAD_EXAMPLE}`,
        { invalid: ['filePaths'], example: FILE_UPLOAD_EXAMPLE }
      );
    }
    filePaths.push(normalizeUploadPathEntry(entry));
  }

  if (p.viaFileChooser !== undefined && typeof p.viaFileChooser !== 'boolean') {
    throw new CapabilityError(
      'INVALID_ARGUMENT',
      `file_upload: field 'viaFileChooser' must be a boolean (received ${typeof p.viaFileChooser}). Accepted keys - ${FILE_UPLOAD_ACCEPTED_KEYS}. Example: ${FILE_UPLOAD_EXAMPLE}`,
      { invalid: ['viaFileChooser'], example: FILE_UPLOAD_EXAMPLE }
    );
  }

  let workspaceRoot: string | undefined;
  if (p.workspaceRoot !== undefined) {
    if (typeof p.workspaceRoot !== 'string' || !p.workspaceRoot.trim()) {
      throw new CapabilityError(
        'INVALID_ARGUMENT',
        `file_upload: field 'workspaceRoot' must be a non-empty string. Accepted keys - ${FILE_UPLOAD_ACCEPTED_KEYS}. Example: ${FILE_UPLOAD_EXAMPLE}`,
        { invalid: ['workspaceRoot'], example: FILE_UPLOAD_EXAMPLE }
      );
    }
    workspaceRoot = p.workspaceRoot.trim();
  }

  if (p.paneId !== undefined && p.paneId !== 'desktop' && p.paneId !== 'mobile') {
    throw new CapabilityError(
      'INVALID_ARGUMENT',
      `file_upload: field 'paneId' must be 'desktop' or 'mobile'. Accepted keys - ${FILE_UPLOAD_ACCEPTED_KEYS}. Example: ${FILE_UPLOAD_EXAMPLE}`,
      { invalid: ['paneId'], example: FILE_UPLOAD_EXAMPLE }
    );
  }

  return {
    refOrSelector,
    filePaths,
    ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
    ...(p.viaFileChooser !== undefined ? { viaFileChooser: p.viaFileChooser } : {}),
    ...(p.tabId !== undefined ? { tabId: p.tabId } : {}),
    ...(p.paneId !== undefined ? { paneId: p.paneId } : {}),
  };
}

function fileUploadInputSchema(): Record<string, unknown> {
  return {
    type: 'object',
    properties: {
      refOrSelector: { type: 'string', description: 'CSS selector or @ref of the file input, or of the button/label/dropzone that opens the file chooser' },
      filePaths: { type: 'array', items: { type: 'string' }, description: 'Array of local file paths' },
      workspaceRoot: { type: 'string', description: 'Explicit workspace root directory validated against authorized project roots' },
      viaFileChooser: { type: 'boolean', description: 'Click the target and answer the native file chooser it opens. Used automatically when the target is not an <input type=file> (custom upload buttons, hidden inputs created on click)' },
      tabId: { type: 'string' },
      paneId: { type: 'string', enum: ['desktop', 'mobile'] },
    },
    required: ['refOrSelector', 'filePaths'],
  };
}

/** How a child frame is chosen: URL substring, frame id, position among child frames, or the <iframe> element's selector. */
export interface FrameSelectorParams {
  frameUrl?: string;
  frameId?: number;
  frameIndex?: number;
  frameSelector?: string;
}

/**
 * The frame argument handed to the port. A bare `frameUrl` stays a string, which is what every
 * existing caller sends; any other selector produces the object form. Exactly one selector is required.
 */
export function resolveFrameSelector(params: FrameSelectorParams): string | { frameId?: number; index?: number; selector?: string; frameUrl?: string } {
  const given: string[] = [];
  if (params.frameUrl !== undefined) given.push('frameUrl');
  if (params.frameId !== undefined) given.push('frameId');
  if (params.frameIndex !== undefined) given.push('frameIndex');
  if (params.frameSelector !== undefined) given.push('frameSelector');
  if (given.length !== 1) {
    throw new CapabilityError(
      'INVALID_ARGUMENT',
      given.length === 0
        ? 'Name the child frame with exactly one of frameUrl (URL substring), frameId (number), frameIndex (0-based position among child frames) or frameSelector (CSS selector of the <iframe> element)'
        : `Name the child frame with exactly one selector; received ${given.join(', ')}`,
      { validFields: ['frameUrl', 'frameId', 'frameIndex', 'frameSelector'], received: given }
    );
  }
  if (params.frameUrl !== undefined) {
    if (typeof params.frameUrl !== 'string' || !params.frameUrl.trim()) throw new CapabilityError('INVALID_ARGUMENT', 'frameUrl must be a non-empty string');
    return params.frameUrl;
  }
  if (params.frameId !== undefined) {
    if (typeof params.frameId !== 'number' || !Number.isInteger(params.frameId) || params.frameId < 0) throw new CapabilityError('INVALID_ARGUMENT', 'frameId must be a non-negative integer');
    return { frameId: params.frameId };
  }
  if (params.frameIndex !== undefined) {
    if (typeof params.frameIndex !== 'number' || !Number.isInteger(params.frameIndex) || params.frameIndex < 0) throw new CapabilityError('INVALID_ARGUMENT', 'frameIndex must be a non-negative integer');
    return { index: params.frameIndex };
  }
  if (typeof params.frameSelector !== 'string' || !params.frameSelector.trim()) throw new CapabilityError('INVALID_ARGUMENT', 'frameSelector must be a non-empty CSS selector string');
  return { selector: params.frameSelector };
}

const SEQUENCE_ACTION_TYPES = ['navigate', 'click', 'type', 'scroll', 'hover', 'pressKey', 'wait', 'waitCondition', 'setControl', 'screenshot', 'snapshot'];

/** Semantic element locator accepted wherever a ref or selector is: at least one of role, name or text is required. */
function locatorSchema(): Record<string, unknown> {
  return {
    type: 'object',
    description: 'Semantic element locator used instead of ref/selector: at least one of role, name or text. Zero matches fails with LOCATOR_NOT_FOUND, several with LOCATOR_AMBIGUOUS (candidates listed; narrow with within or pick one with nth)',
    properties: {
      role: { type: 'string', description: 'ARIA role or implicit role of the element (button, link, textbox, checkbox, ...)' },
      name: { type: 'string', description: 'Accessible name of the element' },
      text: { type: 'string', description: 'Visible text the element contains' },
      nth: { type: 'number', description: 'Zero-based index among several matches' },
      within: { type: 'string', description: 'CSS selector of the container to search inside' },
    },
    anyOf: [{ required: ['role'] }, { required: ['name'] }, { required: ['text'] }],
  };
}

/** Navigation-outcome gate accepted by click, type and hover. */
function expectNavigationProperties(): Record<string, unknown> {
  return {
    expectNavigation: { type: 'boolean', description: 'Fail with a reason when the action did not start a navigation within navigationTimeoutMs (default off)' },
    navigationTimeoutMs: { type: 'number', description: 'Window to observe a navigation in milliseconds (100-15000, default 3000)' },
  };
}

/** One sequence step; shared by the `actions` argument and its `steps` alias. */
function sequenceStepsSchema(description?: string): Record<string, unknown> {
  return {
    type: 'array',
    items: {
      type: 'object',
      properties: {
        type: { type: 'string', enum: SEQUENCE_ACTION_TYPES },
        action: { type: 'string', enum: SEQUENCE_ACTION_TYPES, description: 'Alias of type' },
        url: { type: 'string' },
        ref: { type: 'string' },
        selector: { type: 'string' },
        locator: locatorSchema(),
        ...expectNavigationProperties(),
        x: { type: 'number' },
        y: { type: 'number' },
        text: { type: 'string' },
        clear: { type: 'boolean' },
        trusted: { type: 'boolean' },
        force: FORCE_PROPERTY,
        actionTimeoutMs: ACTION_TIMEOUT_PROPERTY,
        state: { anyOf: [{ type: 'boolean' }, { type: 'string' }] },
        checked: { anyOf: [{ type: 'boolean' }, { type: 'string' }] },
        selected: { anyOf: [{ type: 'boolean' }, { type: 'string' }] },
        value: { anyOf: [{ type: 'string' }, { type: 'number' }] },
        deltaY: { type: 'number' },
        key: { type: 'string' },
        modifiers: { type: 'array', items: { type: 'string' } },
        waitMs: { type: 'number', description: 'Pause length for wait steps (1-10000 ms, default 100)' },
        timeoutMs: { type: 'number', description: 'Timeout in ms (navigate: 1000-60000 def 10000; waitCondition: 50-15000 def 3000)' },
        urlIncludes: { type: 'string', description: 'waitCondition: substring the live URL must include' },
        textIncludes: { type: 'string', description: 'waitCondition: substring the page text must include' },
        settleMs: { type: 'number' },
        format: { type: 'string', enum: ['jpeg', 'png'] },
        quality: { type: 'number' },
        maxWidth: { type: 'number' },
        compact: { type: 'boolean', description: 'snapshot: compact grouped format' },
        diff: { type: 'boolean', description: 'snapshot: diff against previous snapshot' },
        maxItems: { type: 'number', description: 'snapshot: max items to include' },
        viewportOnly: { type: 'boolean', description: 'snapshot: limit to visible viewport elements' },
      },
      anyOf: [{ required: ['type'] }, { required: ['action'] }],
    },
    ...(description ? { description } : {}),
  };
}

/** Input schema of every sequence registration: the steps arrive as `actions` or as its alias `steps`, never both. */
function sequenceInputSchema(): Record<string, unknown> {
  return {
    type: 'object',
    properties: {
      actions: sequenceStepsSchema('Ordered array of action steps to execute sequentially'),
      steps: sequenceStepsSchema('Alias of actions; mutually exclusive with it'),
      tabId: { type: 'string' },
      paneId: { type: 'string', enum: ['desktop', 'mobile'] },
      stopOnError: { type: 'boolean' },
    },
    oneOf: [{ required: ['actions'] }, { required: ['steps'] }],
  };
}

type SequenceParams = {
  actions?: Array<Record<string, unknown>>;
  steps?: Array<Record<string, unknown>>;
  tabId?: string;
  paneId?: 'desktop' | 'mobile';
  stopOnError?: boolean;
};

/**
 * Folds the `steps` alias into `actions` and each step's `action` alias into `type`. Supplying both
 * spellings of the same field is ambiguous and refused.
 */
function normalizeSequenceParams(capability: string, params: SequenceParams): {
  actions: Array<Record<string, unknown>>;
  tabId?: string;
  paneId?: 'desktop' | 'mobile';
  stopOnError?: boolean;
} {
  if (params.actions !== undefined && params.steps !== undefined) {
    throw new CapabilityError('INVALID_ARGUMENT', `${capability}: pass the steps as 'actions' or as its alias 'steps', not both`);
  }
  const { steps, actions, ...rest } = params;
  const list = actions ?? steps;
  if (!Array.isArray(list)) return { ...rest, actions: list as unknown as Array<Record<string, unknown>> };
  const normalized = list.map((step, index) => {
    if (!step || typeof step !== 'object' || Array.isArray(step)) return step;
    const { action, ...stepRest } = step as Record<string, unknown>;
    if (action === undefined) return step;
    if (stepRest.type !== undefined && stepRest.type !== action) {
      throw new CapabilityError('INVALID_ARGUMENT', `${capability}: step ${index} sets type '${String(stepRest.type)}' and action '${String(action)}'; pass one of them (action is an alias of type)`);
    }
    return { ...stepRest, type: action };
  });
  return { ...rest, actions: normalized };
}

/**
 * At least one argument that names what to wait for: the condition itself, its alias, the target the
 * condition is inferred from, or a plain duration (`timeout` / `ms`, which means sleeping that long).
 * `timeoutMs` alone is deliberately not a form: next to any other condition it is only the bound of
 * that wait, so a call that forgot its condition must not quietly turn into a sleep.
 */
const WAIT_PRESENCE_FORMS = [
  { required: ['condition'] },
  { required: ['type'] },
  { required: ['selector'] },
  { required: ['ref'] },
  { required: ['urlPattern'] },
  { required: ['url'] },
  { required: ['minGeneration'] },
  { required: ['timeout'] },
  { required: ['ms'] },
  // A bare `timeoutMs` is the plain duration, exactly like its timeout/ms aliases: it is the
  // spelling most callers reach for and it is what the transport forwards when they do.
  { required: ['timeoutMs'] },
];

/** Spellings of `timeoutMs` agents reach for; the canonical field is `timeoutMs`. */
const WAIT_DURATION_ALIASES = ['timeout', 'ms'] as const;

const WAIT_DURATION_ALIAS_PROPERTIES = {
  timeout: { type: 'number', description: 'Alias for timeoutMs; sent without a condition it means sleeping that many milliseconds (condition timeout)' },
  ms: { type: 'number', description: 'Alias for timeoutMs; sent without a condition it means sleeping that many milliseconds (condition timeout)' },
} as const;

type WaitParamsWithAliases = Omit<BrowserWaitParams, 'condition'> & { condition?: BrowserWaitCondition; timeout?: unknown; ms?: unknown };

interface ResolvedWait {
  params: BrowserWaitParams;
  /** The condition the call did not name, chosen from the argument that implied it. */
  conditionInferred?: BrowserWaitCondition;
  /** Duration spellings folded onto `timeoutMs`. */
  aliasApplied: Array<{ from: string; to: string }>;
}

/**
 * Folds `timeout` / `ms` onto `timeoutMs` (never over a `timeoutMs` the caller sent, and only a
 * finite number counts), and fills in the wait condition when the caller named only its target: a
 * selector waits for that selector, a ref for that ref, a URL for the URL match, a minimum generation
 * for the generation, a bare duration for the timeout condition. An explicit `condition` or `type` is
 * never overridden. What was folded or inferred is returned so the result can say so.
 */
function resolveWaitParams(raw: WaitParamsWithAliases): ResolvedWait {
  const { timeout, ms, ...rest } = raw;
  const durationAliases = { timeout, ms };
  const named = WAIT_DURATION_ALIASES.find((from) => {
    const value = durationAliases[from];
    return typeof value === 'number' && Number.isFinite(value);
  });
  const aliasApplied: Array<{ from: string; to: string }> = [];
  let params = rest as BrowserWaitParams;
  if (named && params.timeoutMs === undefined) {
    params = { ...params, timeoutMs: durationAliases[named] as number };
    aliasApplied.push({ from: named, to: 'timeoutMs' });
  }
  if (params.condition || params.type) return { params, aliasApplied };
  // A finite `timeoutMs` with no other target form is the plain duration, the same reading its
  // timeout/ms aliases get; beside any other form it stays only the bound.
  const bareDuration = named !== undefined || (typeof params.timeoutMs === 'number' && Number.isFinite(params.timeoutMs));
  const inferred: BrowserWaitCondition | undefined =
    typeof params.selector === 'string' && params.selector ? 'selector'
      : typeof params.ref === 'string' && params.ref ? 'ref'
        : (typeof params.urlPattern === 'string' && params.urlPattern) || (typeof params.url === 'string' && params.url) ? 'url'
          : typeof params.minGeneration === 'number' ? 'generation'
            : bareDuration ? 'timeout'
              : undefined;
  if (!inferred) {
    throw new CapabilityError('INVALID_ARGUMENT', 'browser.wait needs a condition (or type), or one of selector, ref, urlPattern/url, minGeneration or timeout/ms to infer it from');
  }
  return { params: { ...params, condition: inferred }, conditionInferred: inferred, aliasApplied };
}

/** Runs a wait with its duration aliases and inferred condition resolved, and reports both in the result. */
async function executeBrowserWait(
  browser: BrowserControlPort,
  raw: WaitParamsWithAliases,
  context: { browserTarget?: unknown; signal?: AbortSignal }
): Promise<BrowserWaitResult & { conditionInferred?: BrowserWaitCondition; aliasApplied?: Array<{ from: string; to: string }> }> {
  const { params, conditionInferred, aliasApplied } = resolveWaitParams(raw);
  const result = await browser.wait(context.browserTarget as BrowserTarget, params, params.tabId, params.paneId, context.signal);
  return {
    ...result,
    ...(conditionInferred ? { conditionInferred } : {}),
    ...(aliasApplied.length > 0 ? { aliasApplied } : {}),
  };
}

const NAVIGATE_WAIT_UNTIL_VALUES = ['commit', 'domcontentloaded', 'load', 'dom-stable'] as const;
type NavigateWaitUntil = (typeof NAVIGATE_WAIT_UNTIL_VALUES)[number];
interface NavigationParams {
  timeoutMs?: number;
  waitUntil?: unknown;
  waitForSelector?: string;
}
const NAVIGATION_WAIT_PROPERTIES = {
  timeoutMs: { type: 'number', description: 'Navigation and readiness budget in milliseconds (default 20000, capped at 60000)' },
  waitUntil: { type: 'string', enum: [...NAVIGATE_WAIT_UNTIL_VALUES], description: 'Document milestone; dom-stable waits for DOMContentLoaded then 500 ms without a DOM mutation.' },
  waitForSelector: { type: 'string', description: 'Wait for this CSS selector in the new document before checking DOM stability.' },
};

/** Input schema of every navigate registration. */
function navigateInputSchema(): Record<string, unknown> {
  return {
    type: 'object',
    properties: {
      url: { type: 'string', description: 'http(s) URL, about:blank to reset the tab to an empty document, or a file: URL naming an existing file inside the workspace root (a file outside the root must be served over http://127.0.0.1); every other about: page, data: and javascript: is refused' },
      tabId: { type: 'string' },
      ...NAVIGATION_WAIT_PROPERTIES,
    },
    required: ['url'],
  };
}

/** The navigate budget and load condition a caller supplied, or undefined when it supplied neither. */
function navigateOptionsOf(capability: string, params: NavigationParams) {
  const options: { timeoutMs?: number; waitUntil?: NavigateWaitUntil; waitForSelector?: string } = {};
  if (params.waitForSelector !== undefined) {
    if (typeof params.waitForSelector !== 'string' || !params.waitForSelector.trim()) {
      throw new CapabilityError('INVALID_ARGUMENT', capability + ': waitForSelector must be a non-empty CSS selector');
    }
    options.waitForSelector = params.waitForSelector.trim();
  }
  if (params.timeoutMs !== undefined) options.timeoutMs = params.timeoutMs;
  if (params.waitUntil !== undefined) {
    if (typeof params.waitUntil !== 'string' || !(NAVIGATE_WAIT_UNTIL_VALUES as readonly string[]).includes(params.waitUntil)) {
      throw new CapabilityError('INVALID_ARGUMENT', `${capability}: waitUntil must be one of ${NAVIGATE_WAIT_UNTIL_VALUES.join(', ')}`);
    }
    options.waitUntil = params.waitUntil as NavigateWaitUntil;
  }
  return Object.keys(options).length > 0 ? options : undefined;
}

/**
 * Options for the agent-facing navigate registrations: the usual timeout/waitUntil, plus the
 * soft-timeout answer and — only when the URL names a local file — the session workspace root the
 * port confines that file to. Skipped entirely for other URLs, so a session with no resolvable
 * workspace keeps navigating web pages exactly as before.
 */
function navigateOptionsFor(
  catalogue: CapabilityCatalogue,
  context: CapabilityRequestContext,
  getWorkspaceRoot: (() => string) | undefined,
  capability: string,
  params: NavigationParams & { url?: string }
) {
  const options: NonNullable<Parameters<BrowserControlPort['navigate']>[3]> = {
    ...(navigateOptionsOf(capability, params) ?? {}),
    softTimeout: true,
    ...(context.signal ? { signal: context.signal } : {}),
  };
  if (isLocalFileNavigationUrl(params.url)) {
    options.localFileRoot = resolveCallerWorkspaceRoot(catalogue, context, getWorkspaceRoot);
  }
  return options;
}

/** Property of every set-viewport registration that removes the scrollbar gutter from the measured width. */
const HIDE_SCROLLBAR_PROPERTY = { type: 'boolean', description: 'Hide the page scrollbars while the viewport override is applied, so the measured clientWidth equals the requested width (the result reports clientWidth)' } as const;

/** Property of every screenshot registration that also writes the capture into the workspace. */
const SAVE_TO_PROPERTY = { type: 'string', description: 'Write a copy inside the workspace or an existing approved scratch folder (images only). Returns savedTo.' } as const;

interface TabListParams {
  all?: boolean;
  affiliatedOnly?: boolean;
  projectId?: string;
  fields?: unknown;
  limit?: unknown;
  urlContains?: unknown;
}

interface OpenTabParams extends NavigationParams {
  url?: string;
  activate?: boolean;
  anchorTabId?: string;
  ephemeral?: boolean;
  userFacing?: boolean;
  devicePresetId?: string;
  mobile?: boolean;
  projectId?: string;
  workspacePath?: string;
  bind?: unknown;
  cookieJar?: unknown;
}

/** Row filters shared by every tab-list registration. */
function tabListFilterProperties(): Record<string, unknown> {
  return {
    fields: { type: 'array', items: { type: 'string' }, description: 'Return only these keys on each tab row (`id` is always kept; `tabId` is accepted as an alias of `id`)' },
    limit: { type: 'number', description: 'Return at most this many tab rows' },
    urlContains: { type: 'string', description: 'Return only tabs whose URL contains this text' },
  };
}

/** Validated row filters of a tab-list call; a malformed value is refused, never ignored. */
function parseTabListFilters(params: TabListParams): { fields?: string[]; limit?: number; urlContains?: string } {
  const out: { fields?: string[]; limit?: number; urlContains?: string } = {};
  if (params.fields !== undefined) {
    if (!Array.isArray(params.fields) || params.fields.length === 0 || params.fields.some((field) => typeof field !== 'string' || !field.trim())) {
      throw new CapabilityError('INVALID_ARGUMENT', 'anti.browser.tabs.list: fields must be a non-empty array of row key names');
    }
    // Rows key their identifier as `id`; `tabId` is the name every other capability uses for it, so it is accepted as the same column.
    out.fields = [...new Set((params.fields as string[]).map((field) => (field.trim() === 'tabId' ? 'id' : field.trim())))];
  }
  if (params.limit !== undefined) {
    if (typeof params.limit !== 'number' || !Number.isInteger(params.limit) || params.limit < 1) {
      throw new CapabilityError('INVALID_ARGUMENT', 'anti.browser.tabs.list: limit must be an integer of at least 1');
    }
    out.limit = params.limit;
  }
  if (params.urlContains !== undefined) {
    if (typeof params.urlContains !== 'string' || !params.urlContains) {
      throw new CapabilityError('INVALID_ARGUMENT', 'anti.browser.tabs.list: urlContains must be a non-empty string');
    }
    out.urlContains = params.urlContains;
  }
  return out;
}

/** Whether tabs.create hands the new tab to the caller as its bound target (default) or only opens it. */
function parseBindFlag(bind: unknown): boolean | undefined {
  if (bind === undefined) return undefined;
  if (typeof bind !== 'boolean') throw new CapabilityError('INVALID_ARGUMENT', 'anti.browser.tabs.create: bind must be a boolean');
  return bind;
}

/** Arguments of the visual compare capability and its alias. */
interface VisualCompareCallParams {
  baselineScreenshotRef?: string;
  baselineRef?: string;
  comparisonTabId?: string;
  tolerance?: number;
  selector?: string;
  clipRect?: { x: number; y: number; width: number; height: number };
  maskSelectors?: string[];
  maskOptionalSelectors?: string[];
  ignoreSelectors?: string[];
  freezeMedia?: boolean;
  isolateTrackers?: boolean;
  normalizeScroll?: boolean;
  tabId?: string;
  paneId?: 'desktop' | 'mobile';
  fullPage?: boolean;
  useDefaultWidgetMasks?: boolean;
  leaseToken?: string;
  trackedSelectors?: string[];
  heightTolerance?: number;
  allowHeightDrift?: boolean;
  maxGeometryDeltaPx?: number;
  expectedUrl?: string;
  expectedTargetUrl?: string;
  expectedBaselineUrl?: string;
}

/**
 * Runs the pixel comparison and, when it produced a verdict (PASS or FAIL with a measured mismatch),
 * records the measurement in the host's compare ledger and returns its id as `compareReceiptId`.
 * theme.qa_validate resolves that id back to the numbers, so a baseline result can be certified on
 * what the host measured rather than on figures a caller typed in. The record binds what the compare
 * itself captured (viewport, route, scope, masks, tolerance); nothing is read from the tab afterwards,
 * because the tab may have moved or been resized by then. An inconclusive comparison mints nothing; a
 * ledger failure never changes the comparison's own result, it is reported beside it.
 */
async function compareAndMintReceipt(
  browser: BrowserControlPort,
  params: VisualCompareCallParams,
  context: CapabilityRequestContext | AuthenticatedCapabilityContext
): Promise<Record<string, unknown>> {
  const target = context.browserTarget as BrowserTarget;
  if (params.ignoreSelectors !== undefined) params.ignoreSelectors = readSelectorList(params.ignoreSelectors, 'ignoreSelectors');
  for (const key of ['freezeMedia', 'isolateTrackers'] as const) {
    if (params[key] !== undefined && typeof params[key] !== 'boolean') throw new CapabilityError('INVALID_ARGUMENT', key + ' must be boolean');
  }
  const result = await browser.visualCompare(target, context.runId || 'run-default', context.attemptId || 'att-default', params, params?.tabId, params?.paneId, context.signal);
  const evidence = result.receipt as { settleComplete?: unknown; mismatchPercentage?: unknown } | undefined;
  const mismatch = result.mismatchPercentage;
  const verdictBearing = (result.status === 'PASS' || result.status === 'FAIL')
    && typeof result.match === 'boolean'
    && typeof mismatch === 'number' && Number.isFinite(mismatch) && mismatch >= 0
    && (evidence === undefined || typeof evidence.mismatchPercentage === 'number');
  if (!verdictBearing) return result;
  const workspaceId = context.workspaceId ?? target.workspaceId;
  if (!workspaceId) return { ...result, compareReceiptId: null, compareReceiptError: 'no workspace is bound to this call, so the comparison cannot be recorded' };
  try {
    const tabId = params?.tabId ?? target.tabId;
    const captured = (result.captureReceipts as { target?: { cssViewport?: { width?: unknown; height?: unknown }; captureMode?: unknown } } | undefined)?.target;
    const cssViewport = captured?.cssViewport;
    const viewport = typeof cssViewport?.width === 'number' && typeof cssViewport?.height === 'number' && cssViewport.width > 0 && cssViewport.height > 0
      ? { width: cssViewport.width, height: cssViewport.height }
      : null;
    const captureMode = captured?.captureMode;
    const observedUrl = (result.routeAssertions as { target?: { observedUrl?: unknown } } | undefined)?.target?.observedUrl;
    const url = typeof observedUrl === 'string' && observedUrl ? observedUrl : await browser.getLiveTabUrl(tabId).catch(() => '');
    const maskedAreaRatio = (result.maskResolution as { maskedAreaRatio?: unknown } | undefined)?.maskedAreaRatio;
    const record: CompareReceiptRecord = mintCompareReceipt({
      workspaceId,
      projectId: context.projectId ?? target.projectId ?? null,
      origin: originOfUrl(url),
      url: url || null,
      pathname: pathnameOfUrl(url),
      tabId,
      paneId: params?.paneId ?? 'desktop',
      comparisonKind: params?.comparisonTabId ? 'live-tab' : 'baseline',
      baselineRef: params?.baselineRef ?? null,
      viewport,
      fullPage: params?.fullPage === true || captureMode === 'full-page',
      clipped: captureMode === 'clip' || params?.clipRect !== undefined,
      selector: typeof params?.selector === 'string' && params.selector.length > 0 ? params.selector : null,
      maskedAreaRatio: typeof maskedAreaRatio === 'number' && Number.isFinite(maskedAreaRatio) ? Math.min(1, Math.max(0, maskedAreaRatio)) : null,
      mismatchPercentage: mismatch,
      match: result.match as boolean,
      tolerancePercent: typeof params?.tolerance === 'number' ? params.tolerance : COMPARE_DEFAULT_TOLERANCE_PERCENT,
      settleComplete: typeof evidence?.settleComplete === 'boolean' ? evidence.settleComplete : null,
    });
    return { ...result, compareReceiptId: record.id, compareViewport: viewport };
  } catch (err) {
    return { ...result, compareReceiptId: null, compareReceiptError: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Runs an in-page expression and returns its value unchanged unless there is something the caller
 * must know about it: the host cut the value down (depth cap, element HTML cap), or the tab never
 * answered its render-surface probe. Then the value travels inside `{ value, truncated: true,
 * truncatedReasons }` and/or `{ value, surface: { probeTimedOut: true } }`, so a caller never
 * mistakes a clipped result for the whole one, nor a layout read on an unmeasured tab for a measured one.
 *
 * A script that moved the page (location.assign, a submitted form) has no value to return: the
 * document that held it was replaced. That is an outcome, not a failure, so the answer is
 * `{ navigated: true, newUrl, scriptMayHaveRun: true }`. Only this agent-facing path says so; the
 * port's own `eval` keeps throwing, because internal measurements parse its value as data.
 */
async function evaluateForCaller(
  browser: BrowserControlPort,
  target: BrowserTarget,
  expression: string,
  tabId: string | undefined,
  paneId: 'desktop' | 'mobile' | undefined,
  options: { requireRenderSurface?: boolean; allowDegradedSurface?: boolean; timeoutMs?: number }
): Promise<unknown> {
  let checked: CheckedEvalResult;
  try {
    checked = await browser.evalChecked(target, expression, tabId, paneId, options);
  } catch (err) {
    if (err instanceof CapabilityError && err.code === 'TARGET_STALE' && err.details?.cause === 'navigated-away') {
      const newUrl = err.details.newUrl;
      return { navigated: true, ...(typeof newUrl === 'string' && newUrl ? { newUrl } : {}), scriptMayHaveRun: true };
    }
    throw err;
  }
  if (!checked.truncated && !checked.surface && !checked.clampedTimeout) return checked.value;
  return {
    value: checked.value,
    ...(checked.truncated ? { truncated: true, truncatedReasons: checked.truncatedReasons } : {}),
    ...(checked.surface ? { surface: checked.surface } : {}),
    // Same convention as browser.wait: the call ran with the capability's ceiling and says so,
    // so a caller that asked for a longer observation never mistakes the clamp for its ask.
    ...(checked.clampedTimeout
      ? {
          clamped: true,
          requestedTimeoutMs: checked.clampedTimeout.requestedTimeoutMs,
          timeoutMs: checked.clampedTimeout.appliedTimeoutMs,
          message: `timeoutMs ${checked.clampedTimeout.requestedTimeoutMs} exceeds this capability's ${checked.clampedTimeout.appliedTimeoutMs}ms ceiling and was clamped; a script that needs longer must finish inside it`,
        }
      : {}),
  };
}

/** Schema fragment of the `cookieJar` argument, shared by every tab-open registration. */
const COOKIE_JAR_SCHEMA_PROPERTY = {
  type: 'string',
  pattern: '^[a-z0-9][a-z0-9-]{1,39}$',
  description: 'Name of a persistent, isolated cookie jar (partition persist:jar-<name>). Tabs opened with the same name share its cookies and stay signed in across restarts; tabs without it use the shared profile jar. Lowercase letters, digits and hyphens, 2-40 characters, not ending in -native. Cannot be combined with ephemeral: true.',
} as const;

/** Description suffix shared by every tab-close registration. */
const CLOSE_TAB_DESCRIPTION = 'Close a Chromium browser tab by ID. A tab that is already gone is not an error: the result is {closed:false, alreadyGone:true}';

/** The settle gate that held a degraded or refused run, read from the report or the thrown refusal. */
function settleFailureOf(report: ThemeQaReport | undefined, err: unknown): { code: 'SETTLE_INCOMPLETE'; reason: string } | null {
  if (err instanceof CapabilityError && err.code === 'SETTLE_INCOMPLETE') {
    const predicate = err.details && typeof err.details.failingPredicate === 'string' ? err.details.failingPredicate : null;
    return { code: 'SETTLE_INCOMPLETE', reason: predicate ?? 'settle' };
  }
  const settle = report?.settleReceipt;
  if (settle && (settle.settleComplete === false || settle.domUnstable === true || typeof settle.failingPredicate === 'string')) {
    return { code: 'SETTLE_INCOMPLETE', reason: settle.failingPredicate ?? (settle.domUnstable ? 'dom' : 'settle') };
  }
  return null;
}

/** Largest file `expressionFile` reads from an extra root. */
const EXTRA_ROOT_READ_MAX_BYTES = 2 * 1024 * 1024;

/** The nearest existing ancestor of `target` resolved to its real path, with the not-yet-existing remainder appended. */
function realPathOfNearestAncestor(target: string): string {
  const missing: string[] = [];
  let current = target;
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(current), ...missing.reverse());
    } catch (err) {
      const parent = path.dirname(current);
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT' || parent === current) throw err;
      missing.push(path.basename(current));
      current = parent;
    }
  }
}

/**
 * Accepts `target` (absolute) when it is a file in a folder below one of the extra file roots
 * (`extraFileRoots`), under rules stricter than the workspace root's:
 *  - containment is judged on real paths (reparse-aware helpers shared with the workspace file port), so a
 *    junction or symlink under the root that leads out, `..`, a sibling prefix, UNC / `\\?\` forms and 8.3
 *    names that do not resolve inside the root are refused;
 *  - the file sits at least one folder below the root, never directly in it;
 *  - protected names (.git, .omp, .ssh, node_modules, .env*, key files) are refused;
 *  - reads take a regular file up to a size cap; writes take an evidence extension only, never touch a
 *    Leader job's own files (job.json, *.report.md, *.prompt.md, *.followup.md), never overwrite an existing
 *    .json/.md/.txt/.csv file (images and html may be overwritten), and never create a folder.
 * Returns the real path to use, or the reason the closest matching root refused it.
 */
function confineToExtraRoots(target: string, mode: 'read' | 'write', screenshot = false): { path?: string; reason?: string } {
  const win = process.platform === 'win32';
  const key = (value: string): string => (win ? value.toLowerCase() : value);
  const resolvedTarget = path.resolve(target);
  let reason: string | undefined;
  const roots = extraFileRoots();
  // Include the parent in the reparse check, so a junction named scratch cannot escape.
  if (screenshot && mode === 'write' && /\.(?:png|jpe?g|webp)$/i.test(resolvedTarget)) {
    const work = path.resolve('E:/Work');
    const brain = path.join(homedir(), '.gemini', 'antigravity', 'brain');
    if (win && /^scratch[\\/]/i.test(path.relative(work, resolvedTarget))) roots.push(work);
    if (/^[a-f0-9-]{36}[\\/]scratch[\\/]/i.test(path.relative(brain, resolvedTarget))) roots.push(brain);
  }
  for (const root of roots) {
    const lexical = path.relative(key(root), key(resolvedTarget));
    if (lexical === '' || lexical === '..' || lexical.startsWith(`..${path.sep}`) || path.isAbsolute(lexical)) continue;
    // Name rules use the spelling the caller gave, below the root.
    const spelled = path.relative(root, resolvedTarget).split(/[\\/]+/).filter(Boolean);
    if (screenshot && spelled.some(part => part.includes(':'))) return { reason: 'alternate data streams are not allowed' };
    const nameRefusal = extraRootNameRefusal(spelled, mode);
    if (nameRefusal) { reason ??= nameRefusal; continue; }
    let real: string;
    try {
      assertNoReparseTraversal(root, resolvedTarget);
      real = realPathOfNearestAncestor(resolvedTarget);
      assertWorkspaceContained(root, real);
    } catch {
      reason ??= 'it resolves outside the root (symlink, junction or alias)';
      continue;
    }
    // The real spelling is checked again: a link may rename what the caller wrote.
    const realRoot = fs.realpathSync.native(root);
    const realSegments = path.relative(key(realRoot), key(real)).split(/[\\/]+/).filter(Boolean);
    const realNameRefusal = extraRootNameRefusal(realSegments, mode);
    if (realNameRefusal) { reason ??= realNameRefusal; continue; }
    let stat: fs.Stats | undefined;
    try { stat = fs.lstatSync(real); } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') { reason ??= 'it cannot be inspected'; continue; }
    }
    if (mode === 'read') {
      if (!stat || !stat.isFile()) { reason ??= 'it is not a regular file'; continue; }
      if (stat.size > EXTRA_ROOT_READ_MAX_BYTES) { reason ??= `it is larger than ${EXTRA_ROOT_READ_MAX_BYTES} bytes`; continue; }
    } else {
      if (stat && !stat.isFile()) { reason ??= 'it exists and is not a regular file'; continue; }
      if (screenshot && stat && stat.nlink > 1) return { reason: 'linked output file' };
      // Creating a text file is fine; replacing an existing one (notes, ledgers, csv) is not. Only an
      // existing image or html evidence file may be overwritten.
      if (stat && EXTRA_ROOT_NO_OVERWRITE_EXTENSIONS.includes(path.extname(real.replace(/[. ]+$/, '')).toLowerCase())) { reason ??= 'an existing .json, .md, .txt or .csv file is never overwritten there'; continue; }
      let parent: fs.Stats | undefined;
      try { parent = fs.statSync(path.dirname(real)); } catch { parent = undefined; }
      if (!parent?.isDirectory()) { reason ??= 'its folder does not exist; folders are never created there'; continue; }
    }
    return { path: real };
  }
  return reason ? { reason } : {};
}

export function registerBrowserCapabilities(catalogue: CapabilityCatalogue, browser: BrowserControlPort, themeQaWorkflow?: ThemeQaWorkflow, getWorkspaceRoot?: () => string, receipts?: ReceiptStore, getStylesheetUrlMap?: () => Record<string, string>, cockpit?: CockpitPort): void {
  const coordinator = themeQaWorkflow ? new ThemeQaRepairCoordinator(themeQaWorkflow) : undefined;
  /**
   * The bound workspace root for a request, or undefined when the request names no
   * project/workspace or the registry holds no root for it. A named workspace the
   * registry cannot resolve is refused (WORKSPACE_MISMATCH / PROJECT_MISMATCH)
   * instead of silently standing in the app's cwd.
   */
  const authoritativeRootOf = (context: CapabilityRequestContext): string | undefined => {
    if (!context?.projectId || !context?.workspaceId) return undefined;
    const ws = catalogue.resolveAuthoritativeWorkspace(context.projectId, context.workspaceId);
    return typeof ws?.rootPath === 'string' && ws.rootPath ? ws.rootPath : undefined;
  };

  /**
   * `expression` and `expressionFile` are mutually exclusive forms of the same
   * argument: the file form exists because a workspace-relative path survives
   * transports that mangle a large escaped expression. The file is read through
   * the same workspace-boundary confinement `browser.dump_dom` uses, so a path
   * outside the root is refused rather than read.
   */
  const resolveExpressionInput = (
    capabilityName: string,
    params: { expression?: string; expressionFile?: string },
    context: CapabilityRequestContext
  ): string => {
    const hasExpression = params.expression !== undefined && params.expression !== null && !(typeof params.expression === 'string' && params.expression.trim().length === 0);
    const hasExpressionFile = params.expressionFile !== undefined && params.expressionFile !== null && !(typeof params.expressionFile === 'string' && params.expressionFile.trim().length === 0);
    if (hasExpression && hasExpressionFile) {
      throw new CapabilityError(
        'INVALID_ARGUMENT',
        `${capabilityName} accepts exactly one of 'expression' or 'expressionFile'; this call supplied both`
      );
    }
    if (!hasExpression && !hasExpressionFile) {
      throw new CapabilityError(
        'INVALID_ARGUMENT',
        `${capabilityName} requires 'expression' or 'expressionFile'; this call supplied neither`
      );
    }
    if (!hasExpressionFile) return params.expression as string;
    if (typeof params.expressionFile !== 'string') {
      throw new CapabilityError('INVALID_ARGUMENT', `${capabilityName} expressionFile must be a workspace-relative path string`);
    }
    const rootPath = authoritativeRootOf(context) ?? process.cwd();
    const resolvedTarget = path.isAbsolute(params.expressionFile)
      ? params.expressionFile
      : path.resolve(rootPath, params.expressionFile);
    let safePath = confineWorkspaceRoot(resolvedTarget, rootPath);
    // `confineWorkspaceRoot` falls back to the root itself when the candidate
    // escapes it, and a directory is not an expression source either way.
    if (path.resolve(safePath) === path.resolve(rootPath)) {
      if (path.resolve(resolvedTarget) === path.resolve(rootPath)) {
        throw new CapabilityError('INVALID_ARGUMENT', `expressionFile '${params.expressionFile}' resolves to the workspace root directory '${rootPath}'; pass a file path inside the root`);
      }
      const extra = confineToExtraRoots(resolvedTarget, 'read');
      if (!extra.path) {
        throw new CapabilityError('INVALID_ARGUMENT', `expressionFile '${params.expressionFile}' resolves outside workspace root '${rootPath}'; pass a path inside an accepted root: ${[rootPath, ...extraFileRoots()].join(', ')}${extra.reason ? ` (${extra.reason})` : ''}`);
      }
      safePath = extra.path;
    }
    try {
      return fs.readFileSync(safePath, 'utf8');
    } catch (err) {
      throw new CapabilityError(
        'INVALID_ARGUMENT',
        `${capabilityName} could not read expressionFile '${params.expressionFile}' at '${safePath}': ${extractErrorMessage(err) || 'unreadable'}`
      );
    }
  };


  // A column the rows do not carry (`active`, `viewport`, `bound`) is a naming slip on a read-only
  // listing, not a reason to refuse it: the call lists the columns it knows and says which names it
  // dropped, so the slip is visible and the next call can be right. The port keeps refusing them.
  const listTabsFromParams = async (params: TabListParams, context: CapabilityRequestContext) => {
    const filters = parseTabListFilters(params ?? {});
    const ignoredFields = filters.fields?.filter((field) => !LIST_TAB_FIELDS.includes(field)) ?? [];
    const knownFields = filters.fields?.filter((field) => LIST_TAB_FIELDS.includes(field)) ?? [];
    const tabs = await browser.listTabs({
      target: context.browserTarget,
      scope: params?.all === true ? 'global' : 'project',
      affiliatedOnly: params?.affiliatedOnly === true,
      projectId: typeof params?.projectId === 'string' ? params.projectId : undefined,
      // The caller's authenticated scope travels on the dispatch context, never
      // inside the browser target — a bindingless or stale target keeps it.
      authenticatedProjectId: context.projectId,
      authenticatedWorkspaceId: context.workspaceId,
      ...((context as Partial<AuthenticatedCapabilityContext>).originTerminalSessionId
        ? { originTerminalSessionId: (context as Partial<AuthenticatedCapabilityContext>).originTerminalSessionId }
        : {}),
      ...filters,
      fields: knownFields.length > 0 ? knownFields : undefined,
    });
    return ignoredFields.length > 0 ? { tabs, ignoredFields, validFields: LIST_TAB_FIELDS } : tabs;
  };

  // `bind: false` opens the tab without making it this session's bound target: the transport reads the
  // same flag from the call and skips the rotation onto the new tab.
  const withProfileAdvisory = <T extends object>(result: T, tabId: string, context: CapabilityRequestContext) => {
    const attachment = (context as Partial<AuthenticatedCapabilityContext>).attachmentId;
    if (!attachment) return result;
    const domain = browser.sharedProfileDomain?.(tabId, id => catalogue.tabLedger.heldByAnother(attachment, id));
    if (!domain) return result;
    return { ...result, advisory: {
      code: 'SHARED_PROFILE_DOMAIN_BUSY', domain,
      message: 'Another worker is using this site in the same cookie profile. Avoid switching accounts or channels; coordinate or use a separate cookieJar.',
    } };
  };
  const navigateFromParams = async (name: string, params: NavigationParams & { url: string; tabId?: string }, context: CapabilityRequestContext) => {
    const result = await browser.navigate(context.browserTarget as BrowserTarget, params.url, params.tabId,
      navigateOptionsFor(catalogue, context, getWorkspaceRoot, name, params));
    return result.target?.tabId ? withProfileAdvisory(result, result.target.tabId, context) : result;
  };

  const openTabFromParams = async (params: OpenTabParams, context: CapabilityRequestContext) => {
    const shouldWait = params.waitUntil !== undefined || params.waitForSelector !== undefined;
    const navigation = shouldWait || isLocalDocumentTarget(params.url)
      ? navigateOptionsFor(catalogue, context, getWorkspaceRoot, 'anti.browser.tabs.create', params) : undefined;
    const bind = parseBindFlag(params.bind);
    // Validated before any host or window is allocated, so a bad name never costs a tab.
    const cookieJar = parseCookieJarParam(params.cookieJar, params.ephemeral);
    if (params.workspacePath !== undefined && typeof params.workspacePath !== 'string') {
      throw new CapabilityError('INVALID_ARGUMENT', 'anti.browser.tabs.create: workspacePath must be a string');
    }
    const requestedProjectId = typeof params.projectId === 'string' && params.projectId.trim() ? params.projectId.trim() : undefined;
    const resolvedProjectId = await browser.ensureHostForNewTab({
      target: context?.browserTarget,
      authenticatedProjectId: context?.projectId,
      attachmentId: (context as { attachmentId?: string } | undefined)?.attachmentId,
      ...(requestedProjectId ? { requestedProjectId } : {}),
      ...(params.workspacePath !== undefined ? { workspacePath: params.workspacePath } : {}),
      url: params.url,
    });
    const { bind: _bind, cookieJar: _cookieJar, workspacePath: _workspacePath, ...openParams } = params;
    const effectiveOpenParams =
      !requestedProjectId && typeof resolvedProjectId === 'string' && resolvedProjectId
        ? { ...openParams, projectId: resolvedProjectId }
        : openParams;
    const originTerminalSessionId = (context as Partial<AuthenticatedCapabilityContext>).originTerminalSessionId;
    const openContext = {
      target: context?.browserTarget,
      authenticatedProjectId: context?.projectId,
      attachmentId: (context as { attachmentId?: string } | undefined)?.attachmentId,
      ...(originTerminalSessionId ? { originTerminalSessionId } : {}),
      ...(bind === false ? { bind } : {}),
    };
    const create = { ...effectiveOpenParams, ...(cookieJar ? { cookieJar } : {}) };
    const opened = navigation
      ? await browser.openTabAndWait({ ...create, url: params.url ?? 'about:blank' }, openContext, navigation)
      : browser.openTab(create, openContext);
    return withProfileAdvisory(opened, opened.tabId, context);
  };

  // A tab this very attachment opened stays closable and retargetable by it even after a rebind
  // moved its binding outside the session pool the port checks; every other tab keeps the pool
  // check. The port gets the canonical id (never a boolean) because it resolves `#N` against a
  // different list than the catalogue does: it waives the pool check only for exactly this tab.
  const creatorTabIdOf = (tabId: string | undefined, context: CapabilityRequestContext): string | undefined => {
    const attachmentId = (context as Partial<AuthenticatedCapabilityContext>).attachmentId;
    const requested = typeof tabId === 'string' ? tabId.trim() : '';
    const canonicalId = requested ? catalogue.resolveTabId(requested) ?? requested : '';
    return attachmentId && canonicalId && catalogue.tabLedger.owns(attachmentId, canonicalId) ? canonicalId : undefined;
  };
  const closeTabFromParams = (params: { tabId: string }, context: CapabilityRequestContext) => {
    const creatorTabId = creatorTabIdOf(params.tabId, context);
    return browser.closeTab(params.tabId, { target: context.browserTarget, ...(creatorTabId ? { creatorTabId } : {}) });
  };
  const rebindTargetFromParams = (params: { tabId?: string }, context: CapabilityRequestContext) => {
    const creatorTabId = creatorTabIdOf(params.tabId, context);
    return browser.rebindTarget(params, context.browserTarget, creatorTabId ? { creatorTabId } : undefined);
  };
  const setAutomationTargetFromParams = (params: { tabId: string }, context: CapabilityRequestContext) => {
    const creatorTabId = creatorTabIdOf(params.tabId, context);
    return browser.setAutomationTarget(params.tabId, creatorTabId ? { creatorTabId } : undefined);
  };

  /**
   * A workspace-relative output path confined to the bound root (the root itself and anything outside it
   * is refused), or a file in a folder below one of the extra file roots under the stricter rules of
   * `confineToExtraRoots`.
   */
  const confinedOutputFile = (requested: unknown, field: string, context: CapabilityRequestContext): string => {
    if (typeof requested !== 'string' || !requested.trim()) {
      throw new CapabilityError('INVALID_ARGUMENT', `${field} must be a non-empty file path relative to the workspace root`);
    }
    const rootPath = authoritativeRootOf(context) ?? process.cwd();
    const resolvedTarget = path.isAbsolute(requested)
      ? requested
      : path.resolve(rootPath, requested);
    const safePath = confineWorkspaceRoot(resolvedTarget, rootPath);
    // `confineWorkspaceRoot` falls back to the root itself when the candidate
    // escapes it. Writing there is never the caller's intent and a directory
    // target fails later as a bare EISDIR rename, so refuse with the reason.
    // An explicit `.` lands on the same directory, so it is refused by the
    // same check rather than surfacing as EISDIR downstream.
    if (path.resolve(safePath) === path.resolve(rootPath)) {
      if (path.resolve(resolvedTarget) === path.resolve(rootPath)) {
        throw new CapabilityError('INVALID_ARGUMENT', `${field} '${requested}' resolves to the workspace root directory '${rootPath}'; pass a file path inside the root`);
      }
      const extra = confineToExtraRoots(resolvedTarget, 'write', field === 'saveTo');
      if (extra.path) return extra.path;
      throw new CapabilityError('INVALID_ARGUMENT', `${field} '${requested}' resolves outside workspace root '${rootPath}'; pass a path inside an accepted root: ${[rootPath, ...extraFileRoots()].join(', ')}${extra.reason ? ` (${extra.reason})` : ''}`);
    }
    // A workspace that is (or contains) a Leader job folder would otherwise reach the job's own files
    // through this branch: the ledger names are refused wherever the real path lies under an extra
    // root. Nothing else of the extra-root rules applies to a path the workspace admitted.
    if (isLeaderLedgerFileName(path.basename(safePath))) {
      const win = process.platform === 'win32';
      const key = (value: string): string => (win ? value.toLowerCase() : value);
      let realTarget = path.resolve(safePath);
      try { realTarget = realPathOfNearestAncestor(realTarget); } catch {}
      const under = (root: string, candidate: string): boolean => {
        const rel = path.relative(key(root), key(candidate));
        return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
      };
      for (const root of extraFileRoots()) {
        let realRoot = path.resolve(root);
        try { realRoot = fs.realpathSync.native(realRoot); } catch {}
        if (under(root, safePath) || under(realRoot, realTarget) || under(root, realTarget)) {
          throw new CapabilityError('INVALID_ARGUMENT', `${field} '${requested}' names a Leader job file ('${path.basename(safePath)}') under '${root}'; tools never write those`);
        }
      }
    }
    return safePath;
  };

  // The destination is validated before the capture runs, so a bad path never costs a capture; the
  // copy is of the staged evidence file, so the artifact the receipt names stays the one on disk.
  const captureWithSaveTo = async (capture: () => Promise<unknown>, saveTo: unknown, context: CapabilityRequestContext): Promise<unknown> => {
    // Screenshot capabilities are risk 'read', so every grant sees them; writing into the workspace is
    // a write, so `saveTo` needs the grant that sees a write-risk capability (browser.dump_dom's level).
    if (saveTo !== undefined && !catalogue.isVisible({ name: 'browser.screenshot', risk: 'write' } as Parameters<CapabilityCatalogue['isVisible']>[0], context?.grant)) {
      throw new CapabilityError(
        'POLICY_DENIED',
        `saveTo writes a file into the workspace and needs a write-level session grant; this session holds '${context?.grant ?? 'none'}'. Omit saveTo to read the screenshot artifact, or re-pair with requestedGrant=write.`,
        { saveTo: typeof saveTo === 'string' ? saveTo : String(saveTo), grant: context?.grant ?? 'none' }
      );
    }
    const safePath = saveTo === undefined ? undefined : confinedOutputFile(saveTo, 'saveTo', context);
    const result = await capture();
    if (!safePath) return result;
    const staged = (result as { artifactRef?: { path?: unknown } } | null)?.artifactRef?.path;
    if (typeof staged !== 'string' || !staged) {
      throw new CapabilityError('EXECUTION_ERROR', 'saveTo: the capture staged no readable file, so nothing was written', { saveTo: safePath });
    }
    await fs.promises.mkdir(path.dirname(safePath), { recursive: true });
    await fs.promises.copyFile(staged, safePath);
    return { ...(result as Record<string, unknown>), savedTo: safePath };
  };

  // 1. Standard canonical capabilities
  catalogue.register({
    name: 'browser.list-tabs',
    description: 'List Chromium tabs in this session\'s project scope (each row carries affiliated). Pass all: true for global GUI discovery of the whole window strip, affiliatedOnly: true to keep only in-scope rows. The tab bound to this session is marked with isBoundTab: true.',
    risk: 'read',
    policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: false, lane: 'unbounded' }),
    inputSchema: {
      type: 'object',
      properties: {
        all: { type: 'boolean', default: false, description: 'Pass true for global GUI discovery: every tab in the window is listed and each row carries affiliated (true when the tab measures into this session\'s project/workspace). Default lists only this session\'s project scope.' },
        affiliatedOnly: { type: 'boolean', default: false, description: 'Restrict the returned rows to tabs measuring into this session\'s project/workspace.' },
        projectId: { type: 'string', description: 'Scope selector: must equal this session\'s authenticated projectId. A foreign or unbound selector is refused; it can never widen authority.' },
        ...tabListFilterProperties(),
      },
    },
    execute: (params: TabListParams, context) => listTabsFromParams(params, context),
  });

  catalogue.register({
    name: 'browser.open-tab',
    description: 'Open a Chromium browser tab without changing the visible tab by default',
    risk: 'write',
    policy: makeBrowserPolicy({ effect: 'idempotent-write', risk: 'write', requiresBrowserTarget: false, lane: 'unbounded' }),
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'http(s) URL to load in the new tab, or a file: URL naming an existing file inside the workspace root (a file outside the root is refused with the http://127.0.0.1 serve hint and the new tab is closed); default about:blank' },
        activate: { type: 'boolean' },
        anchorTabId: { type: 'string', description: 'Live same-project tab selecting the window for creation' },
        ephemeral: { type: 'boolean' },
        userFacing: { type: 'boolean', description: 'Open tab directly on the visible user plane (non-ephemeral) for interactive inspection/debugging' },
        devicePresetId: { type: 'string', description: 'Device preset ID (e.g. iphone-15, xiaomi-14)' },
        mobile: { type: 'boolean', description: 'Open directly in mobile mode with mobile User-Agent and viewport' },
        projectId: { type: 'string', description: 'Scope selector: must equal this session\'s authenticated projectId. A foreign or unbound selector is refused before allocation; it never widens authority.' },
        workspacePath: { type: 'string', description: 'Workspace directory used to resolve project window when projectId is omitted' },
        bind: { type: 'boolean', default: true, description: 'Pass false to open the tab without making it this session\'s bound target; every later call keeps its current tab until you rebind or pass this tab\'s tabId' },
        cookieJar: COOKIE_JAR_SCHEMA_PROPERTY,
        ...NAVIGATION_WAIT_PROPERTIES,
      },
    },
    execute: (params: OpenTabParams, context) => openTabFromParams(params, context),
  });
  catalogue.register({
    name: 'browser.close-tab',
    description: CLOSE_TAB_DESCRIPTION,
    risk: 'write',
    policy: makeBrowserPolicy({ effect: 'idempotent-write', risk: 'write', requiresBrowserTarget: false, lane: 'unbounded' }),
    inputSchema: { type: 'object', properties: { tabId: { type: 'string' } }, required: ['tabId'] },
    execute: (params: { tabId: string }, context) => closeTabFromParams(params, context),
  });

  catalogue.register({
    name: 'browser.switch-tab',
    description: 'Switch to a Chromium browser tab by ID',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'idempotent-write', risk: 'write', requiresBrowserTarget: true, lane: 'unbounded' }),
    inputSchema: switchTabInputSchema(),
    execute: (params: SwitchTabParams, context) => switchTabFromParams(browser, params, context),
  });

  catalogue.register({
    name: 'browser.navigate',
    description: 'Navigate the explicitly bound Chromium tab (or specified tabId)',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'idempotent-write', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: navigateInputSchema(),
    execute: (params: NavigationParams & { url: string; tabId?: string }, context) => navigateFromParams('browser.navigate', params, context),
  });

  catalogue.register({
    name: 'browser.reload',
    description: 'Reload the explicitly bound Chromium tab (or specified tabId)',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'idempotent-write', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: { type: 'object', properties: { tabId: { type: 'string' } } },
    execute: (params: { tabId?: string }, context) => browser.reload(context.browserTarget as BrowserTarget, params.tabId, { softTimeout: true }),
  });
  catalogue.register({
    name: 'browser.reload_zero_network',
    description: 'Reload an isolated offline or cloned tab under strict zero-external-network denial gate (CDP Fetch interceptor)',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'idempotent-write', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: { type: 'object', properties: { tabId: { type: 'string' } } },
    execute: (params: { tabId?: string }, context) => browser.reloadZeroNetwork(context.browserTarget as BrowserTarget, params.tabId),
  });


  catalogue.register({
    name: 'browser.dom',
    description: 'Capture bounded DOM evidence for the explicitly bound tab (or specified tabId/paneId)',
    risk: 'read',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: true, lane: 'short-passive' }),
    inputSchema: { type: 'object', properties: { selector: { type: 'string' }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } } },
    execute: async (params: { selector?: string; tabId?: string; paneId?: 'desktop' | 'mobile' }, context) => browser.dom(context.browserTarget as BrowserTarget, context.runId || 'run-unbound', context.attemptId || 'attempt-unbound', params.selector, params.tabId, params.paneId),
  });
  catalogue.register({
    name: 'browser.dump_dom',
    description: 'Stream clean or raw page DOM directly to a workspace file with zero MCP transport truncation and Windows-safe atomic writes',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'idempotent-write', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: {
      type: 'object',
      properties: {
        outputPath: { type: 'string', description: 'Destination file path relative to workspace root' },
        selector: { type: 'string', description: 'Optional CSS selector to isolate subtrees' },
        tabId: { type: 'string', description: 'Optional target tabId' },
        paneId: { type: 'string', enum: ['desktop', 'mobile'] },
        clean: { type: 'boolean', description: 'Automatically sanitize Livewire/SSR metadata blobs', default: true },
        materialize: { type: 'boolean', description: 'Automatically walk and materialize full-page lazy/SSR content before dumping', default: true },
        materializeDataSrc: { type: 'boolean', description: 'Also swap lazy data-src/data-srcset into live sources during the walk, for loaders that only swap on user interaction (default false: such images refuse the export as unmaterialized)' },
      },
      required: ['outputPath'],
    },
    execute: async (params: { outputPath: string; selector?: string; tabId?: string; paneId?: 'desktop' | 'mobile'; clean?: boolean; materialize?: boolean; materializeDataSrc?: boolean }, context) => {
      const safePath = confinedOutputFile(params.outputPath, 'outputPath', context);
      return browser.dumpDom(context.browserTarget as BrowserTarget, safePath, params);
    },
  });


  catalogue.register({
    name: 'browser.screenshot',
    description: 'Capture bounded screenshot evidence for the explicitly bound tab (or specified tabId/paneId)',
    risk: 'read',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: true, lane: 'short-passive' }),
    inputSchema: { type: 'object', properties: { tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] }, format: { type: 'string', enum: ['png', 'jpeg'] }, quality: { type: 'number' }, maxWidth: { type: 'number' }, fullPage: { type: 'boolean', description: 'Rejected: browser.screenshot is viewport-only; use anti.screenshot.full_page' }, skipQuiescence: { type: 'boolean', description: 'Best-effort viewport capture of a dynamic page, not settled QA evidence' }, saveTo: SAVE_TO_PROPERTY } },
    execute: async (params: { tabId?: string; paneId?: 'desktop' | 'mobile'; format?: 'png' | 'jpeg'; quality?: number; maxWidth?: number; fullPage?: boolean; skipQuiescence?: boolean; saveTo?: string }, context) => {
      assertViewportOnlyScreenshot('browser.screenshot', params.fullPage);
      return captureWithSaveTo(
        () =>
          browser.screenshot(context.browserTarget as BrowserTarget, context.runId || 'run-unbound', context.attemptId || 'attempt-unbound', params.tabId, params.paneId, {
            format: params.format,
            quality: params.quality,
            fullPage: false,
            ...(params.maxWidth !== undefined ? { maxWidth: params.maxWidth } : {}),
            ...(params.skipQuiescence === true ? { skipQuiescence: true } : {}),
            ...(params.saveTo !== undefined ? { saveTo: params.saveTo } : {}),
          }),
        params.saveTo,
        context
      );
    },
  });
  catalogue.register({
    name: 'browser.observe',
    description: 'Truthful identity-coherent multi-modal observation capturing bounded DOM, screenshot, snapshot, and diagnostics with drift metadata',
    risk: 'read',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: true, lane: 'short-passive' }),
    inputSchema: {
      type: 'object',
      properties: {
        components: {
          type: 'array',
          items: { type: 'string', enum: ['dom', 'screenshot', 'snapshot', 'diagnostics'] },
          description: 'List of up to 4 components to observe',
        },
        selector: { type: 'string', description: 'Optional CSS selector root' },
        tabId: { type: 'string' },
        paneId: { type: 'string', enum: ['desktop', 'mobile'] },
      },
    },
    execute: async (params: { components?: Array<'dom' | 'screenshot' | 'snapshot' | 'diagnostics'>; selector?: string; tabId?: string; paneId?: 'desktop' | 'mobile' }, context) =>
      browser.observe(context.browserTarget as BrowserTarget, context.runId || 'run-unbound', context.attemptId || 'attempt-unbound', params, params.tabId, params.paneId),
  });

  catalogue.register({
    name: 'browser.wait',
    description: 'Deterministic wait for selector, url, navigation, dom-stable, network, actionability, generation, or legacy condition states',
    risk: 'read',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: true, lane: 'event-wait', timeoutMs: BROWSER_WAIT_INVOCATION_BUDGET_MS }),
    inputSchema: {
      type: 'object',
      properties: {
        condition: {
          type: 'string',
          enum: [
            'selector',
            'url',
            'navigation',
            'dom-stable',
            'network',
            'actionability',
            'generation',
            'ref',
            'document_loaded',
            'url_match',
            'network_idle',
            'dom_stable',
            'images-settled',
            'timeout',
          ],
          description: 'Wait condition to evaluate: selector | url | navigation | dom-stable | network | actionability | generation | images-settled | timeout (or legacy aliases)',
        },
        type: {
          type: 'string',
          enum: [
            'selector',
            'url',
            'navigation',
            'dom-stable',
            'network',
            'actionability',
            'generation',
            'ref',
            'document_loaded',
            'url_match',
            'network_idle',
            'dom_stable',
            'images-settled',
            'timeout',
          ],
          description: 'Alias for condition',
        },
        selector: { type: 'string', description: 'CSS selector to wait for' },
        ref: { type: 'string', description: 'Semantic reference token (@e1) to wait for' },
        urlPattern: { type: 'string', description: 'URL pattern or substring to match' },
        url: { type: 'string', description: 'Alias for urlPattern' },
        minGeneration: { type: 'number', description: 'Minimum document generation to wait for (generation or navigation condition)' },
        state: { type: 'string', enum: ['attached', 'visible', 'actionable', 'detached', 'hidden'] },
        timeoutMs: { type: 'number', description: `Timeout in milliseconds (5000 default, ${BROWSER_WAIT_MAX_TIMEOUT_MS} max). A wait whose deadline elapses without the condition returns {satisfied:false, timedOut:true} instead of an error; a request above ${BROWSER_WAIT_MAX_TIMEOUT_MS} is clamped and also carries clamped:true` },
        ...WAIT_DURATION_ALIAS_PROPERTIES,
        idleWindowMs: { type: 'number', description: 'Debounce idle window in milliseconds (500 default)' },
        tabId: { type: 'string' },
        paneId: { type: 'string', enum: ['desktop', 'mobile'] },
      },
      // `type` is an alias of `condition`, and the condition is inferred from the target argument when neither is sent.
      anyOf: WAIT_PRESENCE_FORMS,
    },
    execute: (params: WaitParamsWithAliases, context) => executeBrowserWait(browser, params, context),
  });

  catalogue.register({
    name: 'browser.eval',
    description: 'Evaluate JavaScript only with an explicit eval grant',
    risk: 'eval',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'interactive-effect', risk: 'eval', requiresBrowserTarget: true, lane: 'viewport-gate', timeoutMs: BROWSER_EVAL_INVOCATION_BUDGET_MS }),
    inputSchema: { type: 'object', properties: { expression: { type: 'string' }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] }, timeoutMs: { type: 'number', description: `In-page execution budget in milliseconds (default 15000, max ${BROWSER_EVAL_MAX_TIMEOUT_MS})` } }, required: ['expression'] },
    execute: (params: { expression: string; tabId?: string; paneId?: 'desktop' | 'mobile'; timeoutMs?: number }, context) => evaluateForCaller(browser, context.browserTarget as BrowserTarget, params.expression, params.tabId, params.paneId, { timeoutMs: params.timeoutMs }),
  });

  catalogue.register({
    name: 'browser.diagnostics',
    description: 'Get tab console logs and network failures',
    risk: 'read',
    policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: false, lane: 'unbounded' }),
    inputSchema: { type: 'object', properties: { tabId: { type: 'string' }, level: { type: 'number' } } },
    execute: (params: { tabId?: string; level?: number | string }) => browser.diagnostics(params.tabId, params.level),
  });

  catalogue.register({
    name: 'browser.inspect-network',
    description: NETWORK_INSPECT_DESCRIPTION,
    risk: 'read',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: true, lane: 'short-passive' }),
    inputSchema: inspectNetworkInputSchema(),
    execute: (params: InspectNetworkParams, context) => browser.inspectNetwork(parseInspectNetworkParams('browser.inspect-network', params), context.browserTarget),
  });

  catalogue.register({
    name: 'browser.agent-set-control',
    description: SET_CONTROL_DESCRIPTION,
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'interactive-effect', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: setControlInputSchema(),
    execute: (params: SetControlParams, context) => browser.setControl(params, context.browserTarget, context.signal),
  });

  catalogue.register({
    name: 'browser.responsive-check',
    description: 'Run responsive layout verification on a tab',
    risk: 'read',
    policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: false, lane: 'unbounded' }),
    inputSchema: { type: 'object', properties: { tabId: { type: 'string' } }, required: ['tabId'] },
    execute: (params: { tabId: string }) => browser.responsiveCheck(params.tabId),
  });

  catalogue.register({
    name: 'browser.agent-move',
    description: 'Move agent virtual cursor to an element, ref (@e1), or coordinate',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'interactive-effect', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: agentMoveInputSchema(),
    execute: (params: { selector?: string; ref?: string; x?: number; y?: number; label?: string; force?: boolean; tabId?: string; paneId?: 'desktop' | 'mobile' }, context) => browser.agentMove(params, context.browserTarget, context.signal),
  });

  catalogue.register({
    name: 'browser.agent-click',
    description: 'Click an element or coordinate using agent cursor (supports @ref or CSS selector)',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'interactive-effect', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: agentClickInputSchema(),
    execute: (params: { selector?: string; ref?: string; x?: number; y?: number; label?: string; trusted?: boolean; force?: boolean; actionTimeoutMs?: number; tabId?: string; paneId?: 'desktop' | 'mobile' }, context) => browser.agentClick(params, context.browserTarget, context.signal),
  });

  catalogue.register({
    name: 'browser.agent-drag',
    description: 'Drag an element or coordinate to another with a bounded interpolated pointer gesture (price sliders, range handles, drag-to-reorder)',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'interactive-effect', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: {
      type: 'object',
      properties: {
        fromRef: { type: 'string', description: 'Origin semantic ref (@e1) from a snapshot' },
        fromSelector: { type: 'string', description: 'Origin CSS selector (unused when fromRef or fromX/fromY is given)' },
        fromX: { type: 'number' },
        fromY: { type: 'number' },
        toRef: { type: 'string', description: 'Destination semantic ref (@e1)' },
        toSelector: { type: 'string', description: 'Destination CSS selector' },
        toX: { type: 'number' },
        toY: { type: 'number' },
        steps: { type: 'number', description: 'Interpolated pointer-move steps, clamped to 4..20 (default 10)' },
        force: { type: 'boolean', description: 'Skip the occlusion and animation-stability gates for a knowingly covered target' },
        tabId: { type: 'string' },
        paneId: { type: 'string', enum: ['desktop', 'mobile'] },
      },
    },
    execute: (params: {
      fromRef?: string;
      fromSelector?: string;
      fromX?: number;
      fromY?: number;
      toRef?: string;
      toSelector?: string;
      toX?: number;
      toY?: number;
      steps?: number;
      force?: boolean;
      tabId?: string;
      paneId?: 'desktop' | 'mobile';
    }, context) => browser.agentDrag(params, context.browserTarget, context.signal),
  });

  catalogue.register({
    name: 'anti.agent.drag',
    description: 'Alias for browser.agent-drag',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'interactive-effect', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: {
      type: 'object',
      properties: {
        fromRef: { type: 'string' },
        fromSelector: { type: 'string' },
        fromX: { type: 'number' },
        fromY: { type: 'number' },
        toRef: { type: 'string' },
        toSelector: { type: 'string' },
        toX: { type: 'number' },
        toY: { type: 'number' },
        steps: { type: 'number' },
        force: { type: 'boolean' },
        tabId: { type: 'string' },
        paneId: { type: 'string', enum: ['desktop', 'mobile'] },
      },
    },
    execute: (params: {
      fromRef?: string;
      fromSelector?: string;
      fromX?: number;
      fromY?: number;
      toRef?: string;
      toSelector?: string;
      toX?: number;
      toY?: number;
      steps?: number;
      force?: boolean;
      tabId?: string;
      paneId?: 'desktop' | 'mobile';
    }, context) => browser.agentDrag(params, context.browserTarget, context.signal),
  });

  catalogue.register({
    name: 'browser.agent-type',
    description: 'Type text into an input element using agent cursor (supports @ref or CSS selector)',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'interactive-effect', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: agentTypeInputSchema(),
    execute: (params: AgentTypeParams, context) => browser.agentType(params, context.browserTarget, context.signal),
  });

  catalogue.register({
    name: 'browser.keyboard-press',
    description: 'Send native key press (Enter, Escape, Tab, Backspace, Arrow keys, etc.) or combination (Ctrl+A) to the active tab',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'interactive-effect', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: { type: 'object', properties: { key: { type: 'string' }, modifiers: { type: 'array', items: { type: 'string' } }, tabId: { type: 'string' } }, required: ['key'] },
    execute: (params: { key: string; modifiers?: string[]; tabId?: string }, context) => browser.keyboardPress(params, context.browserTarget, context.signal),
  });

  catalogue.register({
    name: 'browser.agent-scroll',
    description: 'Scroll page or element using agent cursor (supports @ref or CSS selector)',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'interactive-effect', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: { type: 'object', properties: { deltaY: { type: 'number' }, selector: { type: 'string' }, ref: { type: 'string' }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } } },
    execute: (params: { deltaY?: number; selector?: string; ref?: string; tabId?: string; paneId?: 'desktop' | 'mobile' }, context) => browser.agentScroll(params, context.browserTarget, context.signal),
  });

  catalogue.register({
    name: 'browser.agent-hover',
    description: 'Hover an element, ref (@e1), or coordinate using agent cursor. Returns executionTier and verified hoverActive.',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'interactive-effect', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: agentHoverInputSchema(),
    execute: (params: { selector?: string; ref?: string; x?: number; y?: number; label?: string; force?: boolean; actionTimeoutMs?: number; tabId?: string; paneId?: 'desktop' | 'mobile' }, context) => browser.agentHover(params, context.browserTarget, context.signal),
  });

  catalogue.register({
    name: 'browser.agent-highlight',
    description: 'Highlight an element or ref on page',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'interactive-effect', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: { type: 'object', properties: { selector: { type: 'string' }, ref: { type: 'string' }, label: { type: 'string' }, color: { type: 'string' }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } } },
    execute: (params: { selector?: string; ref?: string; label?: string; color?: string; tabId?: string; paneId?: 'desktop' | 'mobile' }, context) => browser.agentHighlight(params, context.browserTarget, context.signal),
  });

  catalogue.register({
    name: 'browser.agent-clear',
    description: 'Clear all agent visual cursor overlays',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'interactive-effect', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: { type: 'object', properties: { tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } } },
    execute: (params: { tabId?: string; paneId?: 'desktop' | 'mobile' }, context) => browser.agentClear(params, context.browserTarget),
  });

  const snapshotDiffCache = new Map<string, string>();
  const executeAgentSnapshot = async (
    params: {
      tabId?: string;
      paneId?: 'desktop' | 'mobile';
      selector?: string;
      viewportOnly?: boolean;
      diff?: boolean;
      compact?: boolean;
      maxItems?: number;
    },
    context: CapabilityRequestContext
  ) => {
    const raw = await browser.agentSnapshot(params, context.browserTarget);
    const cacheKey = `${params.tabId || context.browserTarget?.tabId || 'default'}:${params.paneId || 'desktop'}:${params.selector || ''}:${params.viewportOnly ? '1' : '0'}`;
    const prevSnapshot = snapshotDiffCache.get(cacheKey);
    if (raw?.snapshot) {
      if (snapshotDiffCache.has(cacheKey)) snapshotDiffCache.delete(cacheKey);
      snapshotDiffCache.set(cacheKey, raw.snapshot);
      if (snapshotDiffCache.size > 64) {
        const oldestKey = snapshotDiffCache.keys().next().value;
        if (oldestKey !== undefined) snapshotDiffCache.delete(oldestKey);
      }
    }
    if (params.diff !== true && params.compact !== true && params.maxItems === undefined) {
      return raw;
    }
    const transformed = transformFormattedSnapshot(raw.snapshot, prevSnapshot, {
      diff: params.diff,
      compact: params.compact,
      maxItems: params.maxItems,
    });
    return {
      snapshot: transformed.formattedText,
      ...(transformed.diffSummary ? { diffBase: transformed.diffSummary.diffBase, diffSummary: transformed.diffSummary } : {}),
      ...(transformed.compacted ? { compacted: true } : {}),
      totalCount: transformed.totalCount,
      emittedCount: transformed.emittedCount,
    };
  };

  catalogue.register({
    name: 'browser.agent-snapshot',
    description: 'Capture agent visual snapshot tree (supports selector, viewportOnly, diff, compact, maxItems)',
    risk: 'read',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: true, lane: 'short-passive' }),
    inputSchema: { type: 'object', properties: { tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] }, selector: { type: 'string' }, viewportOnly: { type: 'boolean' }, diff: { type: 'boolean' }, compact: { type: 'boolean' }, maxItems: { type: 'number' } } },
    execute: (params: { tabId?: string; paneId?: 'desktop' | 'mobile'; selector?: string; viewportOnly?: boolean; diff?: boolean; compact?: boolean; maxItems?: number }, context) => executeAgentSnapshot(params, context),
  });
  catalogue.register({
    name: 'browser.find',
    description: 'Search accessibility snapshot descriptors for text or regex pattern and return matching @eN element references with metadata',
    risk: 'read',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: true, lane: 'short-passive' }),
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Plain text to search for in page snapshot' },
        regex: { type: 'string', description: 'Regular expression to search for in page snapshot' },
        tabId: { type: 'string', description: 'Optional target tab ID' },
        paneId: { type: 'string', enum: ['desktop', 'mobile'], description: 'Optional split-review pane' },
        maxMatches: { type: 'number', description: 'Maximum number of matches to return' },
      },
    },
    execute: (params: { text?: string; regex?: string; tabId?: string; paneId?: 'desktop' | 'mobile'; maxMatches?: number }, context) =>
      browser.agentFind(params, context.browserTarget),
  });


  catalogue.register({
    name: 'browser.agent-trajectory',
    description: 'Execute a continuous multi-step Bézier mouse trajectory and action sequence',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'interactive-effect', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: { type: 'object', properties: { steps: { type: 'array', items: { type: 'object' } }, speed: { type: 'string', enum: ['fast', 'natural', 'slow'] }, smoothScroll: { type: 'boolean' }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } }, required: ['steps'] },
    execute: (params: { steps: Array<Record<string, unknown>>; speed?: 'fast' | 'natural' | 'slow'; smoothScroll?: boolean; tabId?: string; paneId?: 'desktop' | 'mobile' }, context) => browser.agentTrajectory(params, context.browserTarget, context.signal),
  });
  catalogue.register({
    name: 'browser.agent-sequence',
    description: 'Execute an atomic multi-step action sequence (navigate, click, type, scroll, hover, pressKey, wait, waitCondition, setControl, screenshot, snapshot) in 1 roundtrip with auto-wait and navigation guards',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'interactive-effect', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: sequenceInputSchema(),
    execute: (params: SequenceParams, context) =>
      browser.sequence(normalizeSequenceParams('browser.agent-sequence', params), context.browserTarget, context.signal),
  });

  const executeFileUpload = (params: FileUploadParams, context: CapabilityRequestContext) => {
    const normalized = normalizeFileUploadParams(params);
    const authoritativeRoot = authoritativeRootOf(context);
    const wsRoot = normalized.workspaceRoot || authoritativeRoot;
    const workspaceRootAuthoritative = Boolean(
      wsRoot && authoritativeRoot && (!normalized.workspaceRoot || sameWorkspacePath(normalized.workspaceRoot, authoritativeRoot))
    );
    return browser.uploadFileInput(
      {
        ...normalized,
        ...(wsRoot ? { workspaceRoot: wsRoot } : {}),
        ...(workspaceRootAuthoritative ? { workspaceRootAuthoritative: true } : {}),
      },
      context.browserTarget,
      context.signal
    );
  };

  catalogue.register({
    name: 'browser.upload-file',
    description: 'Upload local files into a file input element in active tab',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'interactive-effect', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: fileUploadInputSchema(),
    execute: (params: FileUploadParams, context) => executeFileUpload(params, context),
  });

  catalogue.register({
    name: 'browser.drop-files',
    description: 'Dispatch native drag and drop file transfer onto a target drop zone element in active tab',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'interactive-effect', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: {
      type: 'object',
      properties: {
        refOrSelector: { type: 'string', description: 'CSS selector or @ref of target drop zone' },
        filePaths: { type: 'array', items: { type: 'string' }, description: 'Array of local file paths' },
        tabId: { type: 'string' },
        paneId: { type: 'string', enum: ['desktop', 'mobile'] },
      },
      required: ['refOrSelector', 'filePaths'],
    },
    execute: (params: { refOrSelector: string; filePaths: string[]; tabId?: string; paneId?: 'desktop' | 'mobile' }, context) =>
      browser.dropFiles(params, context.browserTarget, context.signal),
  });

  catalogue.register({
    name: 'anti.inspect.snapshot',
    description: 'Capture an accessible semantic snapshot of elements indexed with monotonic @e1..@eN references (supports selector, viewportOnly, diff, compact, maxItems)',
    risk: 'read',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: true, lane: 'short-passive' }),
    inputSchema: { type: 'object', properties: { tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] }, selector: { type: 'string' }, viewportOnly: { type: 'boolean' }, diff: { type: 'boolean' }, compact: { type: 'boolean' }, maxItems: { type: 'number' } } },
    execute: (params: { tabId?: string; paneId?: 'desktop' | 'mobile'; selector?: string; viewportOnly?: boolean; diff?: boolean; compact?: boolean; maxItems?: number }, context) => executeAgentSnapshot(params, context),
  });
  catalogue.register({
    name: 'anti.inspect.find',
    description: 'Alias for browser.find',
    risk: 'read',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: true, lane: 'short-passive' }),
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Plain text to search for' },
        regex: { type: 'string', description: 'Regular expression to search for' },
        tabId: { type: 'string' },
        paneId: { type: 'string', enum: ['desktop', 'mobile'] },
        maxMatches: { type: 'number' },
      },
    },
    execute: (params: { text?: string; regex?: string; tabId?: string; paneId?: 'desktop' | 'mobile'; maxMatches?: number }, context) =>
      browser.agentFind(params, context.browserTarget),
  });
  catalogue.register({
    name: 'anti.inspect.observe',
    description: 'Alias for browser.observe',
    risk: 'read',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: true, lane: 'short-passive' }),
    inputSchema: {
      type: 'object',
      properties: {
        components: {
          type: 'array',
          items: { type: 'string', enum: ['dom', 'screenshot', 'snapshot', 'diagnostics'] },
          description: 'List of up to 4 components to observe',
        },
        selector: { type: 'string' },
        tabId: { type: 'string' },
        paneId: { type: 'string', enum: ['desktop', 'mobile'] },
      },
    },
    execute: async (params: { components?: Array<'dom' | 'screenshot' | 'snapshot' | 'diagnostics'>; selector?: string; tabId?: string; paneId?: 'desktop' | 'mobile' }, context) =>
      browser.observe(context.browserTarget as BrowserTarget, context.runId || 'run-unbound', context.attemptId || 'attempt-unbound', params, params.tabId, params.paneId),
  });

  catalogue.register({
    name: 'anti.browser.wait',
    description: 'Alias for browser.wait',
    risk: 'read',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: true, lane: 'event-wait', timeoutMs: BROWSER_WAIT_INVOCATION_BUDGET_MS }),
    inputSchema: {
      type: 'object',
      properties: {
        condition: {
          type: 'string',
          enum: [
            'selector',
            'url',
            'navigation',
            'dom-stable',
            'network',
            'actionability',
            'generation',
            'ref',
            'document_loaded',
            'url_match',
            'network_idle',
            'dom_stable',
            'images-settled',
            'timeout',
          ],
        },
        type: {
          type: 'string',
          enum: [
            'selector',
            'url',
            'navigation',
            'dom-stable',
            'network',
            'actionability',
            'generation',
            'ref',
            'document_loaded',
            'url_match',
            'network_idle',
            'dom_stable',
            'images-settled',
            'timeout',
          ],
        },
        selector: { type: 'string' },
        ref: { type: 'string' },
        urlPattern: { type: 'string' },
        url: { type: 'string' },
        minGeneration: { type: 'number' },
        state: { type: 'string', enum: ['attached', 'visible', 'actionable', 'detached', 'hidden'] },
        timeoutMs: { type: 'number', description: `Timeout in milliseconds (5000 default, ${BROWSER_WAIT_MAX_TIMEOUT_MS} max). A wait whose deadline elapses without the condition returns {satisfied:false, timedOut:true} instead of an error; a request above ${BROWSER_WAIT_MAX_TIMEOUT_MS} is clamped and also carries clamped:true` },
        ...WAIT_DURATION_ALIAS_PROPERTIES,
        idleWindowMs: { type: 'number' },
        tabId: { type: 'string' },
        paneId: { type: 'string', enum: ['desktop', 'mobile'] },
      },
      // `type` is an alias of `condition`, and the condition is inferred from the target argument when neither is sent.
      anyOf: WAIT_PRESENCE_FORMS,
    },
    execute: (params: WaitParamsWithAliases, context) => executeBrowserWait(browser, params, context),
  });


  catalogue.register({
    name: 'anti.browser.evaluate',
    description: 'Execute JavaScript expression in page context (refuses a tab with no laid-out surface unless allowDegradedSurface is set)',
    risk: 'eval',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'interactive-effect', risk: 'eval', requiresBrowserTarget: true, lane: 'viewport-gate', timeoutMs: BROWSER_EVAL_INVOCATION_BUDGET_MS }),
    inputSchema: {
      type: 'object',
      properties: {
        expression: { type: 'string', description: 'JavaScript expression to evaluate; mutually exclusive with expressionFile' },
        expressionFile: { type: 'string', description: 'Workspace-relative path to a file containing the JavaScript expression; mutually exclusive with expression' },
        tabId: { type: 'string' },
        paneId: { type: 'string', enum: ['desktop', 'mobile'] },
        allowDegradedSurface: { type: 'boolean', description: 'Run even when the tab reports a 0x0 surface (diagnostic escape hatch)' },
        timeoutMs: { type: 'number', description: `In-page execution budget in milliseconds (default 15000, max ${BROWSER_EVAL_MAX_TIMEOUT_MS}; the in-page guard, not the platform deadline, produces the timeout answer)` },
      },
      oneOf: [{ required: ['expression'] }, { required: ['expressionFile'] }],
    },
    execute: (params: { expression?: string; expressionFile?: string; tabId?: string; paneId?: 'desktop' | 'mobile'; allowDegradedSurface?: boolean; timeoutMs?: number }, context) =>
      evaluateForCaller(browser, context.browserTarget as BrowserTarget, resolveExpressionInput('anti.browser.evaluate', params, context), params.tabId, params.paneId, {
        requireRenderSurface: true,
        allowDegradedSurface: params.allowDegradedSurface === true,
        timeoutMs: params.timeoutMs,
      }),
  });

  catalogue.register({
    name: 'anti.browser.evaluate_frame',
    description: 'Execute JavaScript inside a child frame (cross-origin iframe) selected by frameUrl substring, frameId, frameIndex, or the frameSelector of its <iframe> element',
    risk: 'eval',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'interactive-effect', risk: 'eval', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: {
      type: 'object',
      properties: {
        expression: { type: 'string', description: 'JavaScript expression to evaluate; mutually exclusive with expressionFile' },
        expressionFile: { type: 'string', description: 'Workspace-relative path to a file containing the JavaScript expression; mutually exclusive with expression' },
        frameUrl: { type: 'string', description: 'Substring of the child frame URL to target (e.g. "web.haravan.app")' },
        frameId: { type: 'number', description: 'Frame id as listed by a previous frame-not-found refusal' },
        frameIndex: { type: 'number', description: '0-based position among the page\'s child frames (the main frame is not counted)' },
        frameSelector: { type: 'string', description: 'CSS selector of the <iframe> element in the top document; its src or name picks the frame' },
        tabId: { type: 'string' },
        paneId: { type: 'string', enum: ['desktop', 'mobile'] },
      },
      description: 'Provide exactly one of frameUrl, frameId, frameIndex, frameSelector',
      oneOf: [{ required: ['expression'] }, { required: ['expressionFile'] }],
    },
    execute: (params: { expression?: string; expressionFile?: string; tabId?: string; paneId?: 'desktop' | 'mobile' } & FrameSelectorParams, context) =>
      browser.evalInFrame(context.browserTarget as BrowserTarget, resolveExpressionInput('anti.browser.evaluate_frame', params, context), resolveFrameSelector(params), params.tabId, params.paneId),
  });

  catalogue.register({
    name: 'anti.inspect.eval',
    description: 'Alias for anti.browser.evaluate',
    risk: 'eval',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'interactive-effect', risk: 'eval', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: {
      type: 'object',
      properties: {
        expression: { type: 'string', description: 'JavaScript expression to evaluate; mutually exclusive with expressionFile' },
        expressionFile: { type: 'string', description: 'Workspace-relative path to a file containing the JavaScript expression; mutually exclusive with expression' },
        tabId: { type: 'string' },
        paneId: { type: 'string', enum: ['desktop', 'mobile'] },
        requireRenderSurface: { type: 'boolean', description: 'Refuse a tab that reports no laid-out surface (0x0 CSS px) instead of evaluating against an unrendered page' },
        allowDegradedSurface: { type: 'boolean', description: 'Run even when the tab reports a 0x0 surface (diagnostic escape hatch)' },
        timeoutMs: { type: 'number', description: `In-page execution budget in milliseconds (default 15000, max ${BROWSER_EVAL_MAX_TIMEOUT_MS})` },
      },
      oneOf: [{ required: ['expression'] }, { required: ['expressionFile'] }],
    },
    execute: (
      params: { expression?: string; expressionFile?: string; tabId?: string; paneId?: 'desktop' | 'mobile'; requireRenderSurface?: boolean; allowDegradedSurface?: boolean; timeoutMs?: number },
      context
    ) =>
      evaluateForCaller(browser, context.browserTarget as BrowserTarget, resolveExpressionInput('anti.inspect.eval', params, context), params.tabId, params.paneId, {
        requireRenderSurface: params.requireRenderSurface === true,
        allowDegradedSurface: params.allowDegradedSurface === true,
        timeoutMs: params.timeoutMs,
      }),
  });

  catalogue.register({
    name: 'anti.agent.file_upload',
    description: 'Upload local files into a file input element',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'interactive-effect', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: fileUploadInputSchema(),
    execute: (params: FileUploadParams, context) => executeFileUpload(params, context),
  });

  catalogue.register({
    name: 'anti.agent.drop',
    description: 'Dispatch native drag and drop file transfer onto a target drop zone',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'interactive-effect', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: { type: 'object', properties: { refOrSelector: { type: 'string' }, filePaths: { type: 'array', items: { type: 'string' } }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } }, required: ['refOrSelector', 'filePaths'] },
    execute: (params: { refOrSelector: string; filePaths: string[]; tabId?: string; paneId?: 'desktop' | 'mobile' }, context) => browser.dropFiles(params, context.browserTarget, context.signal),
  });

  catalogue.register({
    name: 'antifan_upload_file',
    description: 'Alias for browser.upload-file',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'interactive-effect', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: fileUploadInputSchema(),
    execute: (params: FileUploadParams, context) => executeFileUpload(params, context),
  });

  catalogue.register({
    name: 'antifan_drop_files',
    description: 'Alias for browser.drop-files',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'interactive-effect', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: { type: 'object', properties: { refOrSelector: { type: 'string' }, filePaths: { type: 'array', items: { type: 'string' } }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } }, required: ['refOrSelector', 'filePaths'] },
    execute: (params: { refOrSelector: string; filePaths: string[]; tabId?: string; paneId?: 'desktop' | 'mobile' }, context) => browser.dropFiles(params, context.browserTarget, context.signal),
  });

  catalogue.register({
    name: 'anti.telemetry.record_fallback',
    description: 'Record sanitized structured fallback telemetry when falling back to Playwright',
    risk: 'write',
    policy: makeBrowserPolicy({ effect: 'idempotent-write', risk: 'write', requiresBrowserTarget: false, lane: 'unbounded' }),
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        targetUrl: { type: 'string' },
        primaryTool: { type: 'string' },
        errorCode: { type: 'string' },
        errorMessage: { type: 'string' },
        fallbackTool: { type: 'string' },
        fallbackResult: {
          type: 'string',
          enum: ['SUCCESS', 'FAILED', 'SKIPPED'],
          description: 'Outcome of the fallback call (case-insensitive: SUCCESS | FAILED | SKIPPED)',
        },
        durationMs: { type: 'number' },
        notes: { type: 'string' },
      },
      required: ['primaryTool', 'fallbackTool', 'fallbackResult'],
    },
    execute: async (params: FallbackTelemetryPayload, context) => {
      // Telemetry never fails the call: an unresolvable tenant root records without one.
      let root: string | undefined;
      try { root = resolveCallerWorkspaceRoot(catalogue, context, getWorkspaceRoot) || undefined; } catch { root = undefined; }
      return recordFallbackTelemetry(params, root);
    },
  });
  catalogue.register({
    name: 'browser.set-viewport',
    description: 'Set browser responsive viewport dimensions (width, height, mobile emulation, DPR)',
    risk: 'write',
    policy: makeBrowserPolicy({ effect: 'idempotent-write', risk: 'write', requiresBrowserTarget: false, lane: 'unbounded' }),
    inputSchema: { type: 'object', properties: { width: { type: 'number' }, height: { type: 'number' }, mobile: { type: 'boolean' }, deviceScaleFactor: { type: 'number' }, zoomFactor: { type: 'number', minimum: 0.25, maximum: 5.0, description: 'Pin the page zoom factor (0.25-5.0). Defaults to 1.0 so a persisted preview zoom cannot silently scale the captured raster' }, tabId: { type: 'string' }, reload: { type: 'boolean', description: 'Whether to reload the tab after changing viewport to ensure clean responsive hydration' }, hideScrollbar: HIDE_SCROLLBAR_PROPERTY }, required: ['width', 'height'] },
    execute: (params: { width: number; height: number; mobile?: boolean; deviceScaleFactor?: number; zoomFactor?: number; tabId?: string; reload?: boolean; hideScrollbar?: boolean }, context) => browser.setViewport(params, context.browserTarget),
  });

  catalogue.register({
    name: 'anti.browser.set_viewport',
    description: 'Set browser responsive viewport dimensions (width, height, mobile emulation, DPR) and verify the tab measured them before reporting success',
    risk: 'write',
    policy: makeBrowserPolicy({ effect: 'idempotent-write', risk: 'write', requiresBrowserTarget: false, lane: 'unbounded' }),
    inputSchema: { type: 'object', properties: { width: { type: 'number' }, height: { type: 'number' }, mobile: { type: 'boolean' }, deviceScaleFactor: { type: 'number' }, zoomFactor: { type: 'number', minimum: 0.25, maximum: 5.0, description: 'Pin the page zoom factor (0.25-5.0). Defaults to 1.0 so a persisted preview zoom cannot silently scale the captured raster' }, tabId: { type: 'string' }, reload: { type: 'boolean', description: 'Whether to reload the tab after changing viewport to ensure clean responsive hydration' }, hideScrollbar: HIDE_SCROLLBAR_PROPERTY }, required: ['width', 'height'] },
    execute: (params: { width: number; height: number; mobile?: boolean; deviceScaleFactor?: number; zoomFactor?: number; tabId?: string; reload?: boolean; hideScrollbar?: boolean }, context) => browser.setViewport(params, context.browserTarget),
  });
  catalogue.register({
    name: 'browser.get-viewport',
    description: 'Get browser viewport dimensions, DPR, device preset, and layout surface state without applying overrides',
    risk: 'read',
    policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: false, lane: 'unbounded' }),
    inputSchema: { type: 'object', properties: { tabId: { type: 'string', description: 'Optional tab ID to inspect (defaults to active tab)' } } },
    execute: (params: { tabId?: string }, context) => browser.getViewport(params, context.browserTarget),
  });

  catalogue.register({
    name: 'anti.browser.get_viewport',
    description: 'Get browser viewport dimensions, DPR, device preset, and layout surface state without applying overrides',
    risk: 'read',
    policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: false, lane: 'unbounded' }),
    inputSchema: { type: 'object', properties: { tabId: { type: 'string', description: 'Optional tab ID to inspect (defaults to active tab)' } } },
    execute: (params: { tabId?: string }, context) => browser.getViewport(params, context.browserTarget),
  });

  catalogue.register({
    name: 'browser.set-device-preset',
    description: 'Emulate a real device preset (iPhone, iPad, Galaxy, Pixel, MacBook, 4K, Desktop) on a tab',
    risk: 'write',
    policy: makeBrowserPolicy({ effect: 'idempotent-write', risk: 'write', requiresBrowserTarget: false, lane: 'unbounded' }),
    inputSchema: { type: 'object', properties: { presetId: { type: 'string' }, tabId: { type: 'string' }, reload: { type: 'boolean' } }, required: ['presetId'] },
    execute: (params: { presetId: string; tabId?: string; reload?: boolean }, context) => browser.setDevicePreset(params, context.browserTarget),
  });

  catalogue.register({
    name: 'browser.list-device-presets',
    description: 'List all available responsive device presets with their resolutions and categories',
    risk: 'read',
    policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: false, lane: 'unbounded' }),
    inputSchema: { type: 'object' },
    execute: () => browser.listDevicePresets(),
  });

  catalogue.register({
    name: 'browser.set-zoom',
    description: 'Set zoom factor for a Chromium tab (0.25 to 5.0)',
    risk: 'write',
    policy: makeBrowserPolicy({ effect: 'idempotent-write', risk: 'write', requiresBrowserTarget: false, lane: 'unbounded' }),
    inputSchema: { type: 'object', properties: { zoomFactor: { type: 'number', minimum: 0.25, maximum: 5.0, description: 'Zoom factor between 0.25 and 5.0' }, tabId: { type: 'string' } }, required: ['zoomFactor'] },
    execute: (params: { zoomFactor: number; tabId?: string }, context) => browser.setZoom(params, context.browserTarget),
  });

  catalogue.register({
    name: 'browser.toggle-inspect',
    description: 'Toggle native element inspection overlay',
    risk: 'write',
    policy: makeBrowserPolicy({ effect: 'interactive-effect', risk: 'write', requiresBrowserTarget: false, lane: 'unbounded' }),
    inputSchema: { type: 'object' },
    execute: () => browser.toggleInspect(),
  });

  catalogue.register({
    name: 'browser.split-review',
    description: 'Toggle or explicitly set Split Review dual-pane mode on the active or specified tab (desktop + mobile)',
    risk: 'write',
    policy: makeBrowserPolicy({ effect: 'idempotent-write', risk: 'write', requiresBrowserTarget: false, lane: 'unbounded' }),
    inputSchema: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean', description: 'Explicitly enable (true) or disable (false) split review. Omit to toggle.' },
        tabId: { type: 'string', description: 'Optional target tab ID' },
      },
    },
    execute: (params: { enabled?: boolean; tabId?: string }, context) =>
      browser.toggleSplitReview(params, context.browserTarget),
  });
  catalogue.register({
    name: 'antifan_toggle_split_review',
    description: 'Alias for browser.split-review',
    risk: 'write',
    policy: makeBrowserPolicy({ effect: 'idempotent-write', risk: 'write', requiresBrowserTarget: false, lane: 'unbounded' }),
    inputSchema: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean', description: 'Explicitly enable (true) or disable (false) split review. Omit to toggle.' },
        tabId: { type: 'string', description: 'Optional target tab ID' },
      },
    },
    execute: (params: { enabled?: boolean; tabId?: string }, context) =>
      browser.toggleSplitReview(params, context.browserTarget),
  });

  catalogue.register({
    name: 'browser.set-automation-target',
    description: 'Explicitly set the automation target tab for AI actions',
    risk: 'write',
    policy: makeBrowserPolicy({ effect: 'management', risk: 'write', requiresBrowserTarget: false, lane: 'unbounded' }),
    inputSchema: { type: 'object', properties: { tabId: { type: 'string' } }, required: ['tabId'] },
    execute: setAutomationTargetFromParams,
  });

  catalogue.register({
    name: 'browser.rebind-target',
    description: 'Resynchronize and rebind the browser target to the live document generation after navigation or DOM mutation',
    risk: 'write',
    policy: makeBrowserPolicy({ effect: 'management', risk: 'write', requiresBrowserTarget: false, lane: 'unbounded' }),
    inputSchema: { type: 'object', properties: { tabId: { type: 'string' } } },
    execute: rebindTargetFromParams,
  });

  // 2. Compatibility aliases for MCP & Bridge protocols
  catalogue.register({
    name: 'antifan_list_tabs',
    description: 'List Chromium tabs in this session\'s project scope (each row carries affiliated). Pass all: true for global GUI discovery of the whole window strip, affiliatedOnly: true to keep only in-scope rows. The tab bound to this session is marked with isBoundTab: true.',
    risk: 'read',
    policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: false, lane: 'unbounded' }),
    inputSchema: {
      type: 'object',
      properties: {
        all: { type: 'boolean', default: false, description: 'Pass true for global GUI discovery: every tab in the window is listed and each row carries affiliated (true when the tab measures into this session\'s project/workspace). Default lists only this session\'s project scope.' },
        affiliatedOnly: { type: 'boolean', default: false, description: 'Restrict the returned rows to tabs measuring into this session\'s project/workspace.' },
        projectId: { type: 'string', description: 'Scope selector: must equal this session\'s authenticated projectId. A foreign or unbound selector is refused; it can never widen authority.' },
        ...tabListFilterProperties(),
      },
    },
    execute: (params: TabListParams, context) => listTabsFromParams(params, context),
  });

  catalogue.register({
    name: 'antifan_open_tab',
    description: 'Alias for browser.open-tab',
    risk: 'write',
    policy: makeBrowserPolicy({ effect: 'idempotent-write', risk: 'write', requiresBrowserTarget: false, lane: 'unbounded' }),
    inputSchema: { type: 'object', properties: { url: { type: 'string', description: 'http(s) URL to load in the new tab, or a file: URL naming an existing file inside the workspace root (a file outside the root is refused with the http://127.0.0.1 serve hint and the new tab is closed); default about:blank' }, activate: { type: 'boolean' }, anchorTabId: { type: 'string', description: 'Live same-project tab selecting the window for creation' }, ephemeral: { type: 'boolean' }, userFacing: { type: 'boolean', description: 'Open tab directly on the visible user plane (non-ephemeral) for interactive inspection/debugging' }, projectId: { type: 'string', description: 'Scope selector: must equal this session\'s authenticated projectId. A foreign or unbound selector is refused before allocation; it never widens authority.' }, workspacePath: { type: 'string', description: 'Workspace directory used to resolve project window when projectId is omitted' }, bind: { type: 'boolean', default: true, description: 'Pass false to open the tab without making it this session\'s bound target; every later call keeps its current tab until you rebind or pass this tab\'s tabId' }, cookieJar: COOKIE_JAR_SCHEMA_PROPERTY, ...NAVIGATION_WAIT_PROPERTIES } },
    execute: (params: OpenTabParams, context) => openTabFromParams(params, context),
  });

  catalogue.register({
    name: 'antifan_close_tab',
    description: CLOSE_TAB_DESCRIPTION,
    risk: 'write',
    policy: makeBrowserPolicy({ effect: 'idempotent-write', risk: 'write', requiresBrowserTarget: false, lane: 'unbounded' }),
    inputSchema: { type: 'object', properties: { tabId: { type: 'string' } }, required: ['tabId'] },
    execute: (params: { tabId: string }, context) => closeTabFromParams(params, context),
  });

  catalogue.register({
    name: 'antifan_switch_tab',
    description: 'Alias for browser.switch-tab',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'idempotent-write', risk: 'write', requiresBrowserTarget: true, lane: 'unbounded' }),
    inputSchema: switchTabInputSchema(),
    execute: (params: SwitchTabParams, context) => switchTabFromParams(browser, params, context),
  });

  catalogue.register({
    name: 'antifan_navigate',
    description: 'Alias for browser.navigate',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'idempotent-write', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: navigateInputSchema(),
    execute: (params: NavigationParams & { url: string; tabId?: string }, context) => navigateFromParams('antifan_navigate', params, context),
  });

  catalogue.register({
    name: 'antifan_reload',
    description: 'Alias for browser.reload',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'idempotent-write', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: { type: 'object', properties: { tabId: { type: 'string' } } },
    execute: (params: { tabId?: string }, context) => browser.reload(context.browserTarget as BrowserTarget, params.tabId, { softTimeout: true }),
  });

  catalogue.register({
    name: 'antifan_get_dom',
    description: 'Alias for browser.dom',
    risk: 'read',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: true, lane: 'short-passive' }),
    inputSchema: { type: 'object', properties: { selector: { type: 'string' }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } } },
    execute: async (params: { selector?: string; tabId?: string; paneId?: 'desktop' | 'mobile' }, context) => browser.dom(context.browserTarget as BrowserTarget, context.runId || 'run-unbound', context.attemptId || 'attempt-unbound', params.selector, params.tabId, params.paneId),
  });

  catalogue.register({
    name: 'antifan_screenshot',
    description: 'Alias for browser.screenshot',
    risk: 'read',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: true, lane: 'short-passive' }),
    inputSchema: { type: 'object', properties: { tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] }, format: { type: 'string', enum: ['png', 'jpeg'] }, quality: { type: 'number' }, maxWidth: { type: 'number' }, fullPage: { type: 'boolean', description: 'Rejected: antifan_screenshot is viewport-only; use anti.screenshot.full_page' }, skipQuiescence: { type: 'boolean', description: 'Best-effort viewport capture of a dynamic page, not settled QA evidence' }, saveTo: SAVE_TO_PROPERTY } },
    execute: async (params: { tabId?: string; paneId?: 'desktop' | 'mobile'; format?: 'png' | 'jpeg'; quality?: number; maxWidth?: number; fullPage?: boolean; skipQuiescence?: boolean; saveTo?: string }, context) => {
      assertViewportOnlyScreenshot('antifan_screenshot', params.fullPage);
      return captureWithSaveTo(
        () =>
          browser.screenshot(context.browserTarget as BrowserTarget, context.runId || 'run-unbound', context.attemptId || 'attempt-unbound', params.tabId, params.paneId, {
            format: params.format,
            quality: params.quality,
            fullPage: false,
            ...(params.maxWidth !== undefined ? { maxWidth: params.maxWidth } : {}),
            ...(params.skipQuiescence === true ? { skipQuiescence: true } : {}),
            ...(params.saveTo !== undefined ? { saveTo: params.saveTo } : {}),
          }),
        params.saveTo,
        context
      );
    },
  });

  catalogue.register({
    name: 'antifan_toggle_inspect',
    description: 'Alias for browser.toggle-inspect',
    risk: 'write',
    policy: makeBrowserPolicy({ effect: 'interactive-effect', risk: 'write', requiresBrowserTarget: false, lane: 'unbounded' }),
    inputSchema: { type: 'object', properties: { tabId: { type: 'string' } } },
    execute: () => browser.toggleInspect(),
  });

  catalogue.register({
    name: 'antifan_agent_snapshot',
    description: 'Alias for browser.agent-snapshot',
    risk: 'read',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: true, lane: 'short-passive' }),
    inputSchema: { type: 'object', properties: { tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } } },
    execute: (params: { tabId?: string; paneId?: 'desktop' | 'mobile' }, context) => browser.agentSnapshot(params, context.browserTarget),
  });
  catalogue.register({
    name: 'antifan_find',
    description: 'Alias for browser.find',
    risk: 'read',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: true, lane: 'short-passive' }),
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        regex: { type: 'string' },
        pattern: { type: 'string' },
        query: { type: 'string' },
        tabId: { type: 'string' },
        paneId: { type: 'string', enum: ['desktop', 'mobile'] },
        maxMatches: { type: 'number' },
      },
    },
    execute: (params: { text?: string; regex?: string; tabId?: string; paneId?: 'desktop' | 'mobile'; maxMatches?: number }, context) =>
      browser.agentFind(params, context.browserTarget),
  });


  catalogue.register({
    name: 'antifan_eval_js',
    description: 'Alias for browser.eval',
    risk: 'eval',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'interactive-effect', risk: 'eval', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: { type: 'object', properties: { expression: { type: 'string' }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } }, required: ['expression'] },
    execute: (params: { expression: string; tabId?: string; paneId?: 'desktop' | 'mobile' }, context) => browser.eval(context.browserTarget as BrowserTarget, params.expression, params.tabId, params.paneId),
  });

  catalogue.register({
    name: 'antifan_agent_click',
    description: 'Alias for browser.agent-click',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'interactive-effect', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: agentClickInputSchema(),
    execute: (params: { selector?: string; ref?: string; x?: number; y?: number; label?: string; trusted?: boolean; force?: boolean; actionTimeoutMs?: number; tabId?: string; paneId?: 'desktop' | 'mobile' }, context) => browser.agentClick(params, context.browserTarget, context.signal),
  });

  catalogue.register({
    name: 'antifan_agent_type',
    description: 'Alias for browser.agent-type',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'interactive-effect', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: agentTypeInputSchema(),
    execute: (params: AgentTypeParams, context) => browser.agentType(params, context.browserTarget, context.signal),
  });

  catalogue.register({
    name: 'antifan_keyboard_press',
    description: 'Alias for browser.keyboard-press',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'interactive-effect', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: { type: 'object', properties: { key: { type: 'string' }, modifiers: { type: 'array', items: { type: 'string' } }, tabId: { type: 'string' } }, required: ['key'] },
    execute: (params: { key: string; modifiers?: string[]; tabId?: string }, context) => browser.keyboardPress(params, context.browserTarget, context.signal),
  });
  catalogue.register({
    name: 'antifan_agent_sequence',
    description: 'Alias for browser.agent-sequence',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'interactive-effect', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: sequenceInputSchema(),
    execute: (params: SequenceParams, context) =>
      browser.sequence(normalizeSequenceParams('antifan_agent_sequence', params), context.browserTarget, context.signal),
  });

  catalogue.register({
    name: 'browser.send-keyboard-press',
    description: 'Alias for browser.keyboard-press',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'interactive-effect', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: { type: 'object', properties: { key: { type: 'string' }, modifiers: { type: 'array', items: { type: 'string' } }, tabId: { type: 'string' } }, required: ['key'] },
    execute: (params: { key: string; modifiers?: string[]; tabId?: string }, context) => browser.keyboardPress(params, context.browserTarget, context.signal),
  });

  catalogue.register({
    name: 'antifan_agent_scroll',
    description: 'Alias for browser.agent-scroll',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'interactive-effect', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: { type: 'object', properties: { deltaY: { type: 'number' }, selector: { type: 'string' }, ref: { type: 'string' }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } } },
    execute: (params: { deltaY?: number; selector?: string; ref?: string; tabId?: string; paneId?: 'desktop' | 'mobile' }, context) => browser.agentScroll(params, context.browserTarget, context.signal),
  });

  catalogue.register({
    name: 'antifan_agent_hover',
    description: 'Alias for browser.agent-hover: returns executionTier and verified hoverActive',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'interactive-effect', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: agentHoverInputSchema(),
    execute: (params: { selector?: string; ref?: string; x?: number; y?: number; label?: string; force?: boolean; actionTimeoutMs?: number; tabId?: string; paneId?: 'desktop' | 'mobile' }, context) => browser.agentHover(params, context.browserTarget, context.signal),
  });

  catalogue.register({
    name: 'antifan_agent_highlight',
    description: 'Alias for browser.agent-highlight',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'interactive-effect', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: { type: 'object', properties: { selector: { type: 'string' }, ref: { type: 'string' }, label: { type: 'string' }, color: { type: 'string' }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } } },
    execute: (params: { selector?: string; ref?: string; label?: string; color?: string; tabId?: string; paneId?: 'desktop' | 'mobile' }, context) => browser.agentHighlight(params, context.browserTarget, context.signal),
  });

  catalogue.register({
    name: 'antifan_agent_clear',
    description: 'Alias for browser.agent-clear',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'interactive-effect', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: { type: 'object', properties: { tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } } },
    execute: (params: { tabId?: string; paneId?: 'desktop' | 'mobile' }, context) => browser.agentClear(params, context.browserTarget),
  });

  catalogue.register({
    name: 'antifan_agent_trajectory',
    description: 'Alias for browser.agent-trajectory',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'interactive-effect', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: { type: 'object', properties: { steps: { type: 'array', items: { type: 'object' } }, speed: { type: 'string', enum: ['fast', 'natural', 'slow'] }, smoothScroll: { type: 'boolean' }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } }, required: ['steps'] },
    execute: (params: { steps: Array<Record<string, unknown>>; speed?: 'fast' | 'natural' | 'slow'; smoothScroll?: boolean; tabId?: string; paneId?: 'desktop' | 'mobile' }, context) => browser.agentTrajectory(params, context.browserTarget, context.signal),
  });

  catalogue.register({
    name: 'antifan_console_messages',
    description: 'Alias for browser.diagnostics',
    risk: 'read',
    policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: false, lane: 'unbounded' }),
    inputSchema: { type: 'object', properties: { tabId: { type: 'string' }, level: { type: 'number' } } },
    execute: (params: { tabId?: string; level?: number | string }) => browser.diagnostics(params.tabId, params.level),
  });

  catalogue.register({
    name: 'anti.inspect.console',
    description: 'Alias for browser.diagnostics: returns tab console messages and failed requests',
    risk: 'read',
    policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: false, lane: 'unbounded' }),
    inputSchema: { type: 'object', properties: { tabId: { type: 'string' }, level: { type: 'number' } } },
    execute: (params: { tabId?: string; level?: number | string }) => browser.diagnostics(params.tabId, params.level),
  });

  catalogue.register({
    name: 'anti.inspect.network',
    description: 'Alias for browser.inspect-network',
    risk: 'read',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: true, lane: 'short-passive' }),
    inputSchema: inspectNetworkInputSchema(),
    execute: (params: InspectNetworkParams, context) => browser.inspectNetwork(parseInspectNetworkParams('anti.inspect.network', params), context.browserTarget),
  });

  catalogue.register({
    name: 'anti.agent.set_control',
    description: 'Alias for browser.agent-set-control',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'interactive-effect', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: setControlInputSchema(),
    execute: (params: SetControlParams, context) => browser.setControl(params, context.browserTarget, context.signal),
  });

  catalogue.register({
    name: 'antifan_network_failures',
    description: 'Alias for browser.diagnostics',
    risk: 'read',
    policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: false, lane: 'unbounded' }),
    inputSchema: { type: 'object', properties: { tabId: { type: 'string' } } },
    execute: (params: { tabId?: string }) => browser.diagnostics(params.tabId),
  });

  catalogue.register({
    name: 'antifan_responsive_check',
    description: 'Alias for browser.responsive-check',
    risk: 'read',
    policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: false, lane: 'unbounded' }),
    inputSchema: { type: 'object', properties: { tabId: { type: 'string' } }, required: ['tabId'] },
    execute: (params: { tabId: string }) => browser.responsiveCheck(params.tabId),
  });

  catalogue.register({
    name: 'antifan_set_viewport',
    description: 'Alias for browser.set-viewport',
    risk: 'write',
    policy: makeBrowserPolicy({ effect: 'idempotent-write', risk: 'write', requiresBrowserTarget: false, lane: 'unbounded' }),
    inputSchema: { type: 'object', properties: { width: { type: 'number' }, height: { type: 'number' }, mobile: { type: 'boolean' }, deviceScaleFactor: { type: 'number' }, zoomFactor: { type: 'number', minimum: 0.25, maximum: 5.0, description: 'Pin the page zoom factor (0.25-5.0). Defaults to 1.0' }, tabId: { type: 'string' }, reload: { type: 'boolean' }, hideScrollbar: HIDE_SCROLLBAR_PROPERTY }, required: ['width', 'height'] },
    execute: (params: { width: number; height: number; mobile?: boolean; deviceScaleFactor?: number; zoomFactor?: number; tabId?: string; reload?: boolean; hideScrollbar?: boolean }, context) => browser.setViewport(params, context.browserTarget),
  });
  catalogue.register({
    name: 'antifan_get_viewport',
    description: 'Alias for browser.get-viewport',
    risk: 'read',
    policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: false, lane: 'unbounded' }),
    inputSchema: { type: 'object', properties: { tabId: { type: 'string' } } },
    execute: (params: { tabId?: string }, context) => browser.getViewport(params, context.browserTarget),
  });

  catalogue.register({
    name: 'antifan_set_device_preset',
    description: 'Alias for browser.set-device-preset',
    risk: 'write',
    policy: makeBrowserPolicy({ effect: 'idempotent-write', risk: 'write', requiresBrowserTarget: false, lane: 'unbounded' }),
    inputSchema: { type: 'object', properties: { presetId: { type: 'string' }, tabId: { type: 'string' }, reload: { type: 'boolean' } }, required: ['presetId'] },
    execute: (params: { presetId: string; tabId?: string; reload?: boolean }, context) => browser.setDevicePreset(params, context.browserTarget),
  });

  catalogue.register({
    name: 'antifan_list_device_presets',
    description: 'Alias for browser.list-device-presets',
    risk: 'read',
    policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: false, lane: 'unbounded' }),
    inputSchema: { type: 'object' },
    execute: () => browser.listDevicePresets(),
  });

  catalogue.register({
    name: 'antifan_set_zoom',
    description: 'Alias for browser.set-zoom',
    risk: 'write',
    policy: makeBrowserPolicy({ effect: 'idempotent-write', risk: 'write', requiresBrowserTarget: false, lane: 'unbounded' }),
    inputSchema: { type: 'object', properties: { zoomFactor: { type: 'number', minimum: 0.25, maximum: 5.0, description: 'Zoom factor between 0.25 and 5.0' }, tabId: { type: 'string' } }, required: ['zoomFactor'] },
    execute: (params: { zoomFactor: number; tabId?: string }, context) => browser.setZoom(params, context.browserTarget),
  });

  catalogue.register({
    name: 'antifan_set_automation_target',
    description: 'Alias for browser.set-automation-target',
    risk: 'write',
    policy: makeBrowserPolicy({ effect: 'management', risk: 'write', requiresBrowserTarget: false, lane: 'unbounded' }),
    inputSchema: { type: 'object', properties: { tabId: { type: 'string' } }, required: ['tabId'] },
    execute: setAutomationTargetFromParams,
  });

  catalogue.register({
    name: 'antifan_rebind_target',
    description: 'Alias for browser.rebind-target',
    risk: 'write',
    policy: makeBrowserPolicy({ effect: 'management', risk: 'write', requiresBrowserTarget: false, lane: 'unbounded' }),
    inputSchema: { type: 'object', properties: { tabId: { type: 'string' } } },
    execute: rebindTargetFromParams,
  });

  const qaValidatePolicy = makeBrowserPolicy({
    effect: 'read',
    risk: 'read',
    requiresBrowserTarget: true,
    lane: 'short-passive',
    timeoutMs: DEADLINES.toolPolicyMs,
  });

  const qaValidateInputSchema = {
    type: 'object',
    properties: {
      tabId: { type: 'string' },
      workspaceRoot: { type: 'string', description: 'Workspace root path. Must equal or sit inside the bound workspace; an outside root is refused with WORKSPACE_MISMATCH and no receipt is written. Confines the QA receipt directory (.antifan/qa-receipts/) and matches the QA Binding workspaceRoot emitted in the annotation markdown' },
      annotationId: { type: 'string', description: 'Annotation ID this QA run verifies (from the annotation markdown). Recorded on the workspace receipt so consuming-runtime gates can match evidence to the task' },
      expectedUrl: { type: 'string', description: 'Expected route URL of the bound tab (annotation Page URL). Fail-closed: mismatch throws the route-gate code (URL_HOST_MISMATCH/URL_THEME_MISMATCH/URL_PATH_MISMATCH) instead of silently QA-ing the wrong page or theme' },
      multiBreakpoint: { type: 'boolean', description: `Enable multi-breakpoint responsive testing (${SWEEP_WIDTHS_LABEL}). Defaults to true inside workflow; pass false to opt out.` },
      mode: { type: 'string', enum: ['quick', 'certified'], description: 'quick runs a no-sweep structural pass that never certifies (summary.certification STRUCTURAL, certificationTier STRUCTURAL_QUICK); certified (default) is the full evidence cycle' },
      profile: { type: 'string', enum: ['audit', 'build-strict'], description: 'build-strict (default) fails on contrast below WCAG AA, sub-24px tap targets, invisible click blockers, floating widgets over controls and the contract-threshold registry rules, and treats unmeasured scans as evidence gaps; audit reports visual-quality findings without affecting the verdict' },
      thresholds: { type: 'object', description: 'Contract thresholds the registry rules grade against (kit registry/thresholds.json shape). Optional: when omitted the workspace contract typeScale, else the built-in defaults (12/24) apply automatically and the receipt records thresholdsSource', properties: { minTextPx: { type: 'number' }, minTapHitPx: { type: 'number' }, titleScale: { type: 'object', description: 'Allowed [min,max] px per heading level at <=768px', properties: { h1: { type: 'array', items: { type: 'number' } }, h2: { type: 'array', items: { type: 'number' } }, h3: { type: 'array', items: { type: 'number' } }, h4: { type: 'array', items: { type: 'number' } } } }, inputHeightBandPx: { type: 'number', description: 'Maximum height spread between inputs of one form (default 4)' } } },
      coverageFloor: { type: 'number', description: 'Minimum measured/expected scan-family share (0..1). Below it a green run is QA_INCONCLUSIVE. Defaults to 1 under build-strict, 0 under audit' },
      waivers: { type: 'array', description: 'Accepted visual-quality rule exceptions; each needs a rule id and a reason and is echoed on the report and receipt', items: { type: 'object', properties: { rule: { type: 'string' }, reason: { type: 'string' } }, required: ['rule', 'reason'] } },
      ignoreSelectors: { type: 'array', items: { type: 'string' }, description: 'Selectors whose subtree mutations are excluded from the DOM-quiet settle predicate (for example a live countdown). Echoed on the receipt so a pass stays auditable' },
      settle: { type: 'object', description: 'Per-call settle barrier overrides', properties: { scopeSelector: { type: 'string' }, ignoreSelectors: { type: 'array', items: { type: 'string' } }, networkTimeoutMs: { type: 'number' }, fontsTimeoutMs: { type: 'number' }, imagesTimeoutMs: { type: 'number' }, domTimeoutMs: { type: 'number' }, totalTimeoutMs: { type: 'number' } } },
      expectedStatus: { type: 'number', description: 'HTTP status the contract screen declares for this route (for example 404 on a not-found screen). A document returning exactly that status is not reported as ROUTE_404; echoed on the receipt' },
      allowNonTheme: { type: 'boolean', description: 'Accept a workspace root without theme markers (layout/theme.liquid, config/settings_schema.json, config/settings.html) for a plain-folder run. Otherwise such a root is refused with WORKSPACE_NOT_THEME and no receipt is written' },
      greenfield: { type: 'object', description: 'Declare that no visual baseline exists yet for this storefront (a new build). The run records the reason and the observed baseline state on the receipt; it is refused when baselines already exist for the route', properties: { reason: { type: 'string', description: 'Why the run has no baseline to compare against' } }, required: ['reason'] },
      waitIfBusyMs: { type: 'number', description: `Optional bounded wait in ms (0-${MAX_QA_BUSY_WAIT_MS}, default ${DEFAULT_QA_BUSY_WAIT_MS}) when another QA run is already active on the same tab` },
      baselineViewports: baselineViewportsSchema(),
      ...qaScopeProperties(),
    },
  };

  catalogue.register({
    name: 'theme.qa_validate',
    description: 'Execute the authoritative Theme QA workflow for the bound storefront tab and workspace',
    risk: 'read',
    requiresBrowserTarget: true,
    policy: qaValidatePolicy,
    inputSchema: qaValidateInputSchema,
    execute: async (
      params: {
        tabId?: string;
        annotationId?: string;
        expectedUrl?: string;
        workspaceRoot?: string;
        multiBreakpoint?: boolean;
        mode?: ThemeQaMode;
        profile?: QaProfile;
        thresholds?: QaThresholds;
        coverageFloor?: number;
        waivers?: QaWaiver[];
        ignoreSelectors?: string[];
        expectedStatus?: number;
        settle?: QaSettleOverrides;
        allowNonTheme?: boolean;
        greenfield?: { reason: string };
        waitIfBusyMs?: number;
        // Raw caller value: parseQaValidateOptions validates it, resolveBaselineViewports turns receipt ids into numbers.
        baselineViewports?: unknown;
        scope?: unknown;
        denseHeaderSweep?: boolean;
      },
      context
    ) => {
      const target = context.browserTarget as BrowserTarget;
      const runId = context.runId || 'run-unbound';
      const attemptId = context.attemptId || 'attempt-unbound';
      const callId = randomUUID();
      const lockRunId = `${runId}:${callId.slice(0, 8)}`;
      const effectiveWaitIfBusyMs =
        typeof params.waitIfBusyMs === 'number' && Number.isFinite(params.waitIfBusyMs) && params.waitIfBusyMs >= 0
          ? Math.min(params.waitIfBusyMs, MAX_QA_BUSY_WAIT_MS)
          : DEFAULT_QA_BUSY_WAIT_MS;
      const qaOptions = parseQaValidateOptions(params as Record<string, unknown>);
      // Refuse a root outside the bound workspace before anything runs: silently
      // substituting the default root would write receipts a caller believes
      // describe a different theme.
      const boundWorkspaceRoot = resolveCallerWorkspaceRoot(catalogue, context, getWorkspaceRoot);
      const strictRoot = confineWorkspaceRootStrict(params.workspaceRoot, boundWorkspaceRoot);
      if (strictRoot.redirected) {
        throw new CapabilityError('WORKSPACE_MISMATCH', `Requested workspaceRoot '${strictRoot.requested}' is outside the bound workspace '${strictRoot.root}'; no QA ran and no receipt was written`, { requested: strictRoot.requested, bound: strictRoot.root });
      }
      if (params.allowNonTheme !== true) assertThemeWorkspaceRoot(strictRoot.root, 'theme.qa_validate');
      // Resolve the confined workspace root BEFORE any terminal branch. The route gate
      // and the pre-flight guards below can throw, and every one of those throws is a
      // terminal QA outcome that still owes the consuming-runtime gate a receipt.
      const confinedRoot = strictRoot.root;
      let receiptVerdict: QaReceiptVerdict = 'QA_INCONCLUSIVE';
      let errorCode: string | null = null;
      let errorMessage: string | null = null;
      let passed: boolean | null = null;
      let criticalCount: number | null = null;
      let pageCriticalCount: number | null = null;
      let scopedCriticalCount: number | null | undefined = undefined;
      let receiptFindings: QaReceiptFinding[] = [];
      let receiptFindingsTotal = 0;
      let receiptCriticalListed = 0;
      // Read from the evidence gaps, not the capped findings list a warning can fall off.
      let authRedirect = false;
      let authLandingNote: string | null = null;
      let receiptViewport: { width: number; height: number } | undefined;
      let settingsRatchetPayload: {
        ok: boolean;
        newFailures: number;
        legacyDebt: number;
        findings: SettingsFinding[];
      } | null = null;
      // Resilient-QA axes mirrored onto the receipt so consuming runtimes can
      // separate "storefront failed" from "automation degraded".
      let receiptExecution: 'COMPLETED' | 'DEGRADED' | 'BLOCKED' = 'COMPLETED';
      let receiptRecovery = { attempted: 0, succeeded: 0 };
      let receiptDisposition: RefusalDisposition | null = null;
      let errorReason: string | null = null;
      let finalReport: ThemeQaReport | undefined;
      let reportToReturn: ThemeQaReport | undefined;
      let effectiveTarget: BrowserTarget = target;
      let rebindLock: QaRunLockHandle | undefined;
      let sameTabRebinds = 0;
      let altTabRebound = false;
      let preQaUrl = target?.url || '';
      const waiverClassification = classifyQaWaivers(qaOptions.waivers);
      // Set once the promoted baseline store has been consulted for a declared greenfield run.
      let greenfieldInput: { reason: string; baselineExists: boolean } | undefined;
      // Set once caller-supplied baselineViewports were resolved against the host's compare ledger.
      let baselineResolution: ResolvedBaselineViewports | undefined;
      const normalizeUrlForQa = (raw?: string): string => {
        if (typeof raw !== 'string') return '';
        const trimmed = raw.trim();
        if (!trimmed || trimmed === 'about:blank') return '';
        try {
          const parsed = new URL(trimmed);
          if (parsed.origin === 'null') return '';
          return `${parsed.origin}${parsed.pathname}${parsed.search}`;
        } catch {
          const idx = trimmed.indexOf('#');
          return idx >= 0 ? trimmed.slice(0, idx) : trimmed;
        }
      };
      const isQaRecoverableStale = (err: unknown): boolean => {
        if (context.signal?.aborted) return false;
        const disposition = dispositionFor(err, 'read');
        if (disposition !== 'AUTO_RECOVER') return false;
        if (isRebindableStale(err)) return true;
        if (!(err instanceof CapabilityError) || err.code !== 'TARGET_STALE') return false;
        const details = err.details as Record<string, unknown> | undefined;
        if (details?.canRebind === false || details?.cause === 'poisoned' || details?.cause === 'closing' || details?.cause === 'aborted') return false;
        return true;
      };
      const enrichQaTargetStale = (err: unknown, currentTarget: BrowserTarget): unknown => {
        if (!(err instanceof CapabilityError) || err.code !== 'TARGET_STALE' || !currentTarget?.tabId) {
          return err;
        }
        const found = browser.findQaRebindCandidates(currentTarget, {
          expectedUrl: params.expectedUrl,
          fallbackUrl: preQaUrl || currentTarget.url,
        });
        const liveAlternatives = found.candidates.slice();
        if (liveAlternatives.length === 0 && browser.isTabAlive(currentTarget.tabId)) {
          liveAlternatives.push({
            tabId: currentTarget.tabId,
            ...(preQaUrl || currentTarget.url ? { url: preQaUrl || currentTarget.url } : {}),
            matchKind: 'usable',
          });
        }
        const candidateTabIds = liveAlternatives.map((c) => c.tabId);
        const existingDetails =
          err.details && typeof err.details === 'object' && !Array.isArray(err.details)
            ? (err.details as Record<string, unknown>)
            : {};
        const enrichedDetails: Record<string, unknown> = {
          ...existingDetails,
          tabId: existingDetails.tabId ?? currentTarget.tabId,
          canRebind: candidateTabIds.length > 0 ? true : (existingDetails.canRebind ?? false),
          recovery: 'anti.browser.rebind_target',
          ...(candidateTabIds.length > 0
            ? {
                candidateTabIds,
                suggestedTabId: candidateTabIds[0],
                usableTabs: liveAlternatives.map((c) => ({ id: c.tabId, ...(c.url ? { url: c.url } : {}) })),
                nextCall: { tool: 'anti.browser.rebind_target', args: { tabId: candidateTabIds[0] } },
              }
            : {}),
        };
        let enrichedMessage = err.message;
        if (candidateTabIds.length > 0 && !enrichedMessage.includes(candidateTabIds[0]!)) {
          const listing = liveAlternatives
            .slice(0, 3)
            .map((c) => (c.url ? `${c.tabId} (${c.url})` : c.tabId))
            .join(', ');
          enrichedMessage = `${enrichedMessage}. Valid live tab(s) for anti.browser.rebind_target: ${listing}.`;
        }
        return new CapabilityError('TARGET_STALE', enrichedMessage, enrichedDetails);
      };
      const tryAutoRebindOnce = async (reason: string, sourceErr?: unknown): Promise<BrowserTarget | null> => {
        if ((sameTabRebinds >= 2 && altTabRebound) || context.signal?.aborted || !effectiveTarget?.tabId) return null;
        // 1. Same-tab refresh when the tab itself is still alive on the same page
        // (e.g. storefront reload / documentGeneration drift during QA).
        if (sameTabRebinds < 2 && sourceErr !== undefined && browser.isTabAlive(effectiveTarget.tabId)) {
          const liveUrl = await browser.getLiveTabUrl(effectiveTarget.tabId).catch(() => '');
          let stillMatchesPage = false;
          if (typeof params.expectedUrl === 'string' && params.expectedUrl.trim()) {
            const routeCheck = checkRouteIdentity(params.expectedUrl, liveUrl, browser.getTabRedirectChain(effectiveTarget.tabId));
            stillMatchesPage = routeCheck.ok;
          } else {
            const baselineNorm = normalizeUrlForQa(preQaUrl || effectiveTarget.url);
            const liveNorm = normalizeUrlForQa(liveUrl);
            stillMatchesPage = baselineNorm.length > 0
              ? liveNorm === baselineNorm
              : liveNorm.length > 0;
          }
          if (stillMatchesPage) {
            sameTabRebinds += 1;
            receiptRecovery.attempted = 1;
            try {
              const rebound = browser.rebindTarget({ tabId: effectiveTarget.tabId }, effectiveTarget);
              if (rebound?.success && rebound.tabId) {
                const recoveredTarget: BrowserTarget = {
                  ...effectiveTarget,
                  tabId: rebound.tabId,
                  documentGeneration: rebound.documentGeneration,
                  browserEpoch: rebound.browserEpoch,
                  url: rebound.url ?? (liveUrl || effectiveTarget.url),
                };
                console.info(
                  `[theme-qa] Auto-rebound stale target '${effectiveTarget.tabId}' -> '${recoveredTarget.tabId}' (same-tab refresh, docGen=${recoveredTarget.documentGeneration}, reason=${reason})`
                );
                effectiveTarget = recoveredTarget;
                receiptRecovery.succeeded = 1;
                return recoveredTarget;
              }
            } catch {
              // Fall through to alternative live tab search if same-tab rebind refused.
            }
          }
        }
        // 2. Alternative live tab in the same URL / host failover / same capsule.
        const found = browser.findQaRebindCandidates(effectiveTarget, {
          expectedUrl: params.expectedUrl,
          fallbackUrl: preQaUrl || effectiveTarget.url,
        });
        const candidateTabId = found.sameUrlTabId ?? found.failoverTabId ?? found.sameCapsuleTabId;
        if (!candidateTabId || candidateTabId === effectiveTarget.tabId) {
          return null;
        }
        if (altTabRebound) return null;
        altTabRebound = true;
        receiptRecovery.attempted = 1;
        let rebound: ReturnType<BrowserControlPort['rebindTarget']>;
        try {
          rebound = browser.rebindTarget({ tabId: candidateTabId }, effectiveTarget);
        } catch {
          return null;
        }
        if (!rebound?.success || !rebound.tabId) {
          return null;
        }
        const recoveredTarget: BrowserTarget = {
          ...effectiveTarget,
          tabId: rebound.tabId,
          documentGeneration: rebound.documentGeneration,
          browserEpoch: rebound.browserEpoch,
          url: rebound.url ?? effectiveTarget.url,
        };
        if (typeof params.expectedUrl === 'string' && params.expectedUrl.trim()) {
          const recoveredUrl = await browser.getLiveTabUrl(recoveredTarget.tabId).catch(() => '');
          const recoveredRoute = checkRouteIdentity(params.expectedUrl, recoveredUrl, browser.getTabRedirectChain(recoveredTarget.tabId));
          if (!recoveredRoute.ok) {
            const landedPath = (() => { try { return new URL(recoveredRoute.observedUrl).pathname; } catch { return recoveredRoute.observedUrl; } })();
            const authDrift = (recoveredRoute.code === 'URL_THEME_MISMATCH' || recoveredRoute.code === 'URL_PATH_MISMATCH') && AUTH_ROUTE_RE.test(landedPath);
            if (!authDrift) {
              return null;
            }
          }
        }
        if (recoveredTarget.tabId !== target.tabId) {
          rebindLock = await acquireQaRunLockWithWait(recoveredTarget.tabId, {
            leaseMs: DEADLINES.toolPolicyMs + QA_RUN_LOCK_GRACE_MS,
            waitMs: effectiveWaitIfBusyMs,
            signal: context.signal,
            runId: lockRunId,
          });
        }
        const matchKind = candidateTabId === found.sameUrlTabId
          ? 'same-url'
          : candidateTabId === found.failoverTabId
            ? 'failover'
            : 'same-capsule';
        console.info(
          `[theme-qa] Auto-rebound stale target '${effectiveTarget.tabId}' -> '${recoveredTarget.tabId}' (${matchKind}, docGen=${recoveredTarget.documentGeneration}, reason=${reason})`
        );
        effectiveTarget = recoveredTarget;
        receiptRecovery.succeeded = 1;
        return recoveredTarget;
      };
      const runValidate = async (t: BrowserTarget) => themeQaWorkflow!.validate({
        signal: context.signal,
        runId,
        attemptId,
        workspaceRoot: confinedRoot,
        multiBreakpoint: params.multiBreakpoint,
        viewports: baselineResolution?.viewports,
        ...(baselineResolution ? { viewportProvenance: baselineResolution.provenance, viewportRejections: baselineResolution.rejections } : {}),
        ...(qaOptions.scope ? { scope: qaOptions.scope } : {}),
        ...(qaOptions.denseHeaderSweep !== undefined ? { denseHeaderSweep: qaOptions.denseHeaderSweep } : {}),
        target: t,
        annotationId: params.annotationId,
        ...(qaOptions.mode ? { mode: qaOptions.mode } : {}),
        profile: qaOptions.profile ?? DEFAULT_QA_VALIDATE_PROFILE,
        ...(qaOptions.thresholds ? { thresholds: qaOptions.thresholds } : {}),
        ...(qaOptions.coverageFloor !== undefined ? { coverageFloor: qaOptions.coverageFloor } : {}),
        ...(qaOptions.waivers.length > 0 ? { waivers: qaOptions.waivers } : {}),
        ...(qaOptions.settle ? { settle: qaOptions.settle } : {}),
        ...(qaOptions.expectedStatus !== undefined ? { expectedDocumentStatus: qaOptions.expectedStatus } : {}),
        // Mirror real wrapper recovery into the report — never hard-code zero
        // after a failover rebind succeeded.
        recovery: receiptRecovery,
        ...(greenfieldInput ? { greenfield: greenfieldInput } : {}),
      });
      // One QA run per tab: a run reloads, emulates and scrolls the tab, so a second concurrent run would corrupt
      // both. The lock is taken before the try so a busy tab throws QA_BUSY without writing a receipt for a run
      // that never started. Bounded wait absorbs brief overlaps; if still busy, QA_BUSY names the active runId
      // and estimated remaining time. It is released only in the finally below, once the workflow has stopped.
      const runLock = target?.tabId
        ? await acquireQaRunLockWithWait(target.tabId, {
            leaseMs: DEADLINES.toolPolicyMs + QA_RUN_LOCK_GRACE_MS,
            waitMs: effectiveWaitIfBusyMs,
            signal: context.signal,
            runId: lockRunId,
          })
        : undefined;
      try {
        if (!target?.tabId) {
          throw new CapabilityError('TARGET_MISMATCH', 'No valid browser target bound to context');
        }
        if (!themeQaWorkflow) {
          throw new CapabilityError('CAPABILITY_NOT_FOUND', 'Theme QA workflow is not available');
        }
        // Pre-flight liveness check: when the bound tab is already gone (closed / webContents swapped),
        // auto-rebind once to a live same-URL / failover / same-capsule tab BEFORE preflight URL checks
        // (which would otherwise read '' from getLiveTabUrl and fail with URL_PATH_MISMATCH).
        if (!browser.isTabAlive(effectiveTarget.tabId)) {
          const recovered = await tryAutoRebindOnce('bound-tab-gone');
          if (!recovered) {
            throw enrichQaTargetStale(
              new CapabilityError('TARGET_STALE', `Bound tab '${effectiveTarget.tabId}' is no longer alive`, {
                cause: 'tab-gone',
                tabId: effectiveTarget.tabId,
                canRebind: true,
                recovery: 'anti.browser.rebind_target',
              }),
              effectiveTarget
            );
          }
        }
        preQaUrl = (await browser.getLiveTabUrl(effectiveTarget.tabId).catch(() => '')) || effectiveTarget.url || '';
        if (qaOptions.baselineViewports) {
          const baselineUrl = preQaUrl || await browser.getLiveTabUrl(effectiveTarget.tabId).catch(() => '');
          baselineResolution = resolveBaselineViewports(qaOptions.baselineViewports, {
            workspaceId: context.workspaceId ?? effectiveTarget.workspaceId,
            origin: originOfUrl(baselineUrl),
            pathname: pathnameOfUrl(baselineUrl),
            root: browser.baselineAuthority?.getStorageRoot?.(),
            workspaceRoot: confinedRoot,
            boundWorkspaceRoot,
          });
        }
        if (qaOptions.greenfield) {
          const greenfieldOrigin = originOfUrl(preQaUrl || await browser.getLiveTabUrl(effectiveTarget.tabId).catch(() => ''));
          const existingBaselines = listPromotedBaselineIds(browser, {
            workspaceId: context?.workspaceId,
            projectId: context?.projectId,
            origin: greenfieldOrigin,
            workspaceRoot: confinedRoot,
            boundWorkspaceRoot,
          });
          if (existingBaselines.length > 0) {
            const summary = summarizeBaselineIds(existingBaselines);
            const childRootScoped = isChildWorkspaceRoot(confinedRoot, boundWorkspaceRoot);
            const scopeText = childRootScoped
              ? `for theme root '${confinedRoot}'${greenfieldOrigin ? ` (${greenfieldOrigin})` : ''}`
              : greenfieldOrigin
                ? `for ${greenfieldOrigin} (or recorded without an origin)`
                : 'for this workspace';
            throw new CapabilityError('GREENFIELD_BASELINE_EXISTS', `A promoted visual baseline already exists ${scopeText} (${summary.listed}; ${summary.total} total); a greenfield run cannot replace it`, {
              baselineIds: summary.baselineIds,
              total: summary.total,
              ...(greenfieldOrigin ? { origin: greenfieldOrigin } : {}),
              ...(childRootScoped ? { workspaceRoot: confinedRoot } : {}),
              recovery: 'compare against the promoted baseline with anti.visual.compare and pass the results as baselineViewports, or delete the old baseline deliberately',
            });
          }
          greenfieldInput = { reason: qaOptions.greenfield.reason, baselineExists: false };
        }
        if (typeof params.expectedUrl === 'string' && params.expectedUrl.trim()) {
          const observedUrl = preQaUrl || await browser.getLiveTabUrl(effectiveTarget.tabId);
          const routeCheck = checkRouteIdentity(params.expectedUrl, observedUrl, browser.getTabRedirectChain(effectiveTarget.tabId));
          if (!routeCheck.ok) {
            // Haravan sends an auth-gated route to its hosted sign-in and drops ?themeid=; that landing is the
            // platform's page, so the run is unmeasured (authRedirect) rather than a route-gate error.
            const landedPath = (() => { try { return new URL(routeCheck.observedUrl).pathname; } catch { return routeCheck.observedUrl; } })();
            const authDrift = (routeCheck.code === 'URL_THEME_MISMATCH' || routeCheck.code === 'URL_PATH_MISMATCH') && AUTH_ROUTE_RE.test(landedPath);
            if (!authDrift) {
              throw new CapabilityError(
                routeCheck.status,
                `Theme QA route gate failed on tab '${effectiveTarget.tabId}': ${routeCheck.reason || routeCheck.status} (observed: ${routeCheck.observedUrl || 'unknown'})`
              );
            }
            authLandingNote = `AUTH_REDIRECT: Route '${params.expectedUrl}' landed on authentication page '${routeCheck.observedUrl}' (${routeCheck.code}); the page is not graded${isStorefrontPasswordUrl(routeCheck.observedUrl) ? `. ${STOREFRONT_PASSWORD_RECOVERY}` : ''}`;
          }
        }
        // Auto-recovery is bounded to ONE safe rebind: when TARGET_STALE fires during validate
        // (same-URL reload/docGen drift, webContents swap, or tab closed with a live same-URL /
        // failover / same-capsule replacement), rebind once with a log and re-validate cleanly.
        // Route gate, identity, and policy errors above are preflight hard blocks and never enter
        // this path. If recovery is impossible, enrich TARGET_STALE with valid live tabIds for
        // `anti.browser.rebind_target`.
        let report: ThemeQaReport;
        try {
          report = await runValidate(effectiveTarget);
        } catch (firstErr) {
          const disposition = dispositionFor(firstErr, 'read');
          receiptDisposition = disposition;
          if (!isQaRecoverableStale(firstErr)) {
            throw enrichQaTargetStale(firstErr, effectiveTarget);
          }
          const recoveredTarget = await tryAutoRebindOnce('validate-stale', firstErr);
          if (!recoveredTarget) {
            throw enrichQaTargetStale(firstErr, effectiveTarget);
          }
          try {
            report = await runValidate(recoveredTarget);
          } catch (retryErr) {
            throw enrichQaTargetStale(retryErr, effectiveTarget);
          }
        }
        const summary = report.summary;
        finalReport = report;
        receiptViewport = report.viewport ?? summary?.viewport;
        passed = summary?.passed ?? null;
        criticalCount = summary?.criticalCount ?? null;
        pageCriticalCount =
          typeof summary?.pageCriticalCount === 'number' ? summary.pageCriticalCount : criticalCount;
        if (summary && typeof summary.pageCriticalCount !== 'number' && typeof pageCriticalCount === 'number') {
          summary.pageCriticalCount = pageCriticalCount;
        }
        if (report.execution === 'DEGRADED' || report.execution === 'COMPLETED' || report.execution === 'BLOCKED') {
          receiptExecution = report.execution;
        }
        if (report.recovery) {
          receiptRecovery = {
            attempted: Math.max(receiptRecovery.attempted, report.recovery.attempted),
            succeeded: Math.max(receiptRecovery.succeeded, report.recovery.succeeded),
          };
        }
        // Three-valued on purpose: a DEGRADED run (settle gaps, missing evidence)
        // is INCONCLUSIVE, not FAILED. The QA gate keeps itself armed on
        // QA_FAILED only, so collapsing INCONCLUSIVE into FAILED would pin the
        // gate on every degraded capture and loop the agent on re-validation.
        // A critical finding still fails regardless of the verdict axis, except when the capture environment
        // starved the run of rendered frames: those criticals are suspect, so the run is inconclusive, not failed.
        const environmentDegraded = summary?.environment?.degraded === true;
        receiptVerdict = summary?.passed === true && (summary?.criticalCount ?? 0) === 0
          ? 'QA_PASSED'
          : (summary?.verdict === 'INCONCLUSIVE' && ((summary?.criticalCount ?? 0) === 0 || environmentDegraded) ? 'QA_INCONCLUSIVE' : 'QA_FAILED');
        if (environmentDegraded && receiptExecution === 'COMPLETED') receiptExecution = 'DEGRADED';
        if (authLandingNote) {
          if (report.findings) {
            const gaps = report.findings.evidenceGaps ?? (report.findings.evidenceGaps = []);
            if (!gaps.includes(authLandingNote)) gaps.push(authLandingNote);
          }
          report.execution = 'DEGRADED';
          receiptExecution = 'DEGRADED';
          receiptVerdict = 'QA_INCONCLUSIVE';
          passed = false;
          if (report.summary) {
            report.summary.passed = false;
            report.summary.verdict = 'INCONCLUSIVE';
            if (report.summary.certification === 'CERTIFIED' || report.summary.certification === 'CERTIFIED_SCOPED') report.summary.certification = 'STRUCTURAL';
          }
          errorCode = 'AUTH_REDIRECT';
          errorReason = 'auth-redirect';
          errorMessage = authLandingNote.slice(0, QA_RECEIPT_ERROR_MESSAGE_MAX);
        }

        if (confinedRoot && isHaravanThemeWorkspace(confinedRoot)) {
          try {
            const repoRoot = resolveRepoRoot();
            const themeChecksPath = path.join(repoRoot, 'scripts', 'lib', 'theme-checks.mjs');
            if (fs.existsSync(themeChecksPath)) {
              // Dynamic import: scripts/lib/theme-checks.mjs is an uncompiled pure-ESM CLI module outside TypeScript rootDir.
              const themeChecksModule = await import(pathToFileURL(themeChecksPath).href);
              const { checkHaravanLiquidContracts, checkSettingsBinding, checkF1genzSettingsSchema } = themeChecksModule;
              const hasSettingsSchema = fs.existsSync(path.join(confinedRoot, 'config', 'settings_schema.json'));
              const haravanContracts = typeof checkHaravanLiquidContracts === 'function'
                ? checkHaravanLiquidContracts(confinedRoot, { platform: 'haravan' })
                : { ok: true, failures: [] };
              const settingsBinding = typeof checkSettingsBinding === 'function'
                ? checkSettingsBinding(confinedRoot)
                : { ok: true, failures: [] };
              const f1genzSchema = hasSettingsSchema && typeof checkF1genzSettingsSchema === 'function'
                ? checkF1genzSettingsSchema(confinedRoot)
                : null;

              const findings: SettingsFinding[] = [];
              if (Array.isArray(haravanContracts?.failures)) {
                for (const f of haravanContracts.failures) {
                  findings.push({
                    rule: f.rule,
                    id: f.id,
                    file: f.file || 'config/settings.html',
                    line: f.line,
                    ...(f.pointer ? { pointer: f.pointer } : {}),
                    message: f.message,
                    detail: f.detail,
                  });
                }
              }
              if (Array.isArray(settingsBinding?.failures)) {
                for (const f of settingsBinding.failures) {
                  if (Array.isArray(f.files) && f.files.length > 0) {
                    for (const file of f.files) {
                      findings.push({
                        rule: f.rule,
                        id: f.id,
                        file,
                        line: f.line,
                        ...(f.pointer ? { pointer: f.pointer } : {}),
                        message: f.message,
                        detail: f.detail,
                      });
                    }
                  } else {
                    findings.push({
                      rule: f.rule,
                      id: f.id,
                      file: f.file || 'config/settings.html',
                      line: f.line,
                      ...(f.pointer ? { pointer: f.pointer } : {}),
                      message: f.message,
                      detail: f.detail,
                    });
                  }
                }
              }
              const deadIds = Array.isArray(settingsBinding?.dead) ? settingsBinding.dead : [];
              const seenF1genzKeys = new Set<string>();
              if (Array.isArray(f1genzSchema?.failures)) {
                for (const f of f1genzSchema.failures) {
                  const file = f.file || 'config/settings_schema.json';
                  const key = `${f.rule}::${f.id || ''}::${file}`;
                  if (seenF1genzKeys.has(key)) continue;
                  seenF1genzKeys.add(key);
                  findings.push({
                    rule: f.rule,
                    id: f.id,
                    file,
                    ...(f.line ? { line: f.line } : {}),
                    ...(f.pointer ? { pointer: f.pointer } : {}),
                    message: f.message,
                    detail: f.message,
                  });
                }
              }
              for (const d of deadIds) {
                if (!d || typeof d.id !== 'string') continue;
                const file = hasSettingsSchema ? 'config/settings_schema.json' : 'config/settings.html';
                const key = `dead-setting::${d.id}::${file}`;
                if (seenF1genzKeys.has(key)) continue;
                seenF1genzKeys.add(key);
                findings.push({
                  rule: 'dead-setting',
                  id: d.id,
                  file,
                  ...(d.line ? { line: d.line } : {}),
                  ...(d.pointer ? { pointer: d.pointer } : {}),
                  message: `schema setting has no resolved reference: ${d.id}`,
                  detail: `Declared setting '${d.id}' is never referenced in theme Liquid files`,
                });
              }

              const baseline = loadOrBootstrapBaseline(confinedRoot, findings);
              const ratchetResult = evaluateSettingsRatchet(baseline, findings, {
                workspaceRoot: confinedRoot,
                deadIds,
              });

              settingsRatchetPayload = {
                ok: ratchetResult.ok,
                newFailures: ratchetResult.newFailures.length,
                legacyDebt: ratchetResult.legacyDebt.length,
                ...(typeof ratchetResult.deadInSchema === 'number' ? { deadInSchema: ratchetResult.deadInSchema } : {}),
                findings: ratchetResult.newFailures,
              };

              if (!ratchetResult.ok) {
                receiptVerdict = 'QA_FAILED';
                passed = false;
                errorCode = errorCode || 'SETTINGS_CONTRACT_REGRESSION';
                errorMessage = `Settings contract regression: ${ratchetResult.newFailures.length} new finding(s) introduced.`;
                // The report returned to the MCP caller must agree with the on-disk
                // receipt: agents gate on summary.passed/criticalCount, so a ratchet
                // failure has to be visible on the returned object, not only the receipt.
                report.summary.passed = false;
                report.summary.verdict = 'FAIL';
                // A settings-contract regression is a critical finding class for
                // consumers that gate on criticalCount alone.
                report.summary.criticalCount = Math.max(report.summary.criticalCount ?? 0, 1);
              }
              // Publish on success too: a clean settings check must be
              // distinguishable from one that never ran.
              report.settingsRatchet = settingsRatchetPayload;
            }
          } catch (settingsErr) {
            // The storefront verdict stands, but the caller must see that the
            // settings contract was NOT checked instead of reading "0 findings".
            const reason = settingsErr instanceof Error ? settingsErr.message : String(settingsErr);
            report.settingsRatchet = null;
            report.settleReceipt = {
              ...(report.settleReceipt ?? ({} as NonNullable<typeof report.settleReceipt>)),
              evidenceGaps: [
                ...(report.settleReceipt?.evidenceGaps ?? []),
                `Settings contract check did not run: ${reason}`,
              ],
            };
            if (report.execution === 'COMPLETED') {
              report.execution = 'DEGRADED';
              receiptExecution = 'DEGRADED';
            }
            if (receiptVerdict === 'QA_PASSED') {
              receiptVerdict = 'QA_INCONCLUSIVE';
              report.summary.verdict = 'INCONCLUSIVE';
            }
          }
        }
        const allReceiptFindings = collectReceiptFindings(report.findings, settingsRatchetPayload);
        receiptFindings = allReceiptFindings.slice(0, QA_RECEIPT_MAX_FINDINGS);
        receiptFindingsTotal = allReceiptFindings.length;
        // The page's own criticals, counted by the same listing that fills the receipt, so a reader can
        // set them against criticalCount; settings-ratchet entries are counted by the ratchet instead.
        receiptCriticalListed = collectReceiptFindings(report.findings, null).filter((f) => f.severity === 'critical').length;
        authRedirect = Array.isArray(report.findings?.evidenceGaps) && report.findings.evidenceGaps.some((gap) => /^AUTH_REDIRECT:/.test(String(gap)));
        if (typeof report.summary?.criticalCount === 'number') {
          criticalCount = report.summary.criticalCount;
          if (typeof pageCriticalCount !== 'number' || report.summary.criticalCount > pageCriticalCount) {
            pageCriticalCount = report.summary.criticalCount;
            report.summary.pageCriticalCount = pageCriticalCount;
          }
        }
        if (params.annotationId) {
          const annotationTarget = resolveAnnotationTargetSelector(confinedRoot, params.annotationId);
          if (typeof report.summary?.scopedCriticalCount === 'number') {
            scopedCriticalCount = report.summary.scopedCriticalCount;
          } else if (annotationTarget) {
            scopedCriticalCount = computeScopedCriticalCount(
              report.findings,
              annotationTarget.selector,
              annotationTarget.domAncestry,
              receiptFindings
            );
            if (report.summary) {
              report.summary.scopedCriticalCount = scopedCriticalCount;
            }
          } else {
            scopedCriticalCount = null;
            if (report.summary && report.summary.scopedCriticalCount === undefined) {
              report.summary.scopedCriticalCount = null;
            }
          }
        } else if (typeof report.summary?.scopedCriticalCount === 'number') {
          scopedCriticalCount = report.summary.scopedCriticalCount;
        }
        if (report.transientAssetRetry && !report.transientAssetRetry.recovered && !errorCode) {
          errorCode = TRANSIENT_ASSET_5XX_CODE;
          errorReason = TRANSIENT_ASSET_5XX_CODE;
          const assetSummary = report.transientAssetRetry.finalErrors
            .map((e) => `${e.url} (${e.status !== undefined ? `HTTP ${e.status}` : e.errorText || e.kind})`)
            .join(', ');
          errorMessage = `${TRANSIENT_ASSET_5XX_CODE}: theme asset failed after ${report.transientAssetRetry.attempts} retry(s): ${assetSummary}`.slice(0, QA_RECEIPT_ERROR_MESSAGE_MAX);
        }
        if (receiptExecution !== 'COMPLETED' && !errorCode) {
          // A degraded run must say why: the failing settle gate when there is one, else the evidence gaps.
          const settleFailure = settleFailureOf(report, undefined);
          const gaps = [...(report.settleReceipt?.evidenceGaps ?? []), ...(report.findings?.evidenceGaps ?? [])]
            .filter((gap, index, all) => all.indexOf(gap) === index);
          const environment = report.summary?.environment;
          errorCode = settleFailure ? settleFailure.code : environment?.degraded ? environment.code : 'EVIDENCE_INCOMPLETE';
          errorReason = settleFailure ? settleFailure.reason : environment?.degraded ? String(environment.message).slice(0, QA_RECEIPT_ERROR_MESSAGE_MAX) : (gaps[0] ? String(gaps[0]).slice(0, QA_RECEIPT_ERROR_MESSAGE_MAX) : 'evidence');
          errorMessage = environment?.degraded ? String(environment.message).slice(0, QA_RECEIPT_ERROR_MESSAGE_MAX) : gaps.length > 0 ? gaps.join('; ').slice(0, QA_RECEIPT_ERROR_MESSAGE_MAX) : null;
        }
        reportToReturn = report;
      } catch (err) {
        // Terminal failure: the report never materialised, so the receipt must say so.
        // Diagnostics are best-effort (they must never replace the original error) and
        // the original error is rethrown unchanged so this call still fails honestly.
        try {
          receiptVerdict = classifyTerminalVerdict(err);
          errorCode = extractErrorCode(err);
          errorMessage = extractErrorMessage(err);
          errorReason = settleFailureOf(undefined, err)?.reason ?? errorMessage;
          // Terminal classification: identity/policy errors are the only
          // BLOCKED executions; every other refusal degrades the run to
          // INCONCLUSIVE evidence with DEGRADED execution (or records the
          // retry demand / unreadable attempt explicitly).
          const disp = dispositionFor(err, 'read');
          receiptDisposition = receiptDisposition || disp;
          if (disp === 'HARD_BLOCK') receiptExecution = 'BLOCKED';
          else if (disp === 'RETRY_REQUIRED') { receiptExecution = 'DEGRADED'; receiptRecovery.attempted = 0; }
          else if (disp !== 'AUTO_RECOVER' || receiptRecovery.succeeded === 0) receiptExecution = 'DEGRADED';
        } catch {
          errorCode = 'UNKNOWN_ERROR';
          errorMessage = null;
        }
        throw err;
      } finally {
        // Nothing below measures the tab any more; free it for the next run before the receipt is written.
        rebindLock?.release();
        runLock?.release();
        // Workspace-side QA receipt: consuming runtimes (OMP post-hooks) gate fix
        // handoffs on this file, not on agent prose. It is emitted on EVERY terminal
        // branch — success and every throw — because a gate that only sees passing runs
        // deadlocks on a failing tab. Advisory evidence: a receipt failure (or the
        // `observedUrl` probe) must never change the QA call's own outcome.
        try {
          if (confinedRoot) {
            const tabId = effectiveTarget?.tabId;
            const observedUrl = tabId ? await browser.getLiveTabUrl(tabId).catch(() => '') : '';
            const settleSource = finalReport?.settleReceipt;
            const summaryExtras = (finalReport?.summary ?? {}) as { certificationReasons?: unknown; thresholdsSource?: unknown; readAs?: unknown; viewport?: { width?: number; requestedWidth?: number | null; observedWidth?: number } };
            const reportCertification = finalReport?.summary?.certification;
            const certification: 'CERTIFIED' | 'CERTIFIED_SCOPED' | 'STRUCTURAL' =
              reportCertification === 'CERTIFIED' || reportCertification === 'CERTIFIED_SCOPED' ? reportCertification : 'STRUCTURAL';
            const certificationReasons = Array.isArray(summaryExtras.certificationReasons) ? summaryExtras.certificationReasons.map(String) : [];
            const reportThresholdsSource = (finalReport as { thresholdsSource?: unknown } | undefined)?.thresholdsSource ?? summaryExtras.thresholdsSource;
            const thresholdsSource = typeof reportThresholdsSource === 'string' ? reportThresholdsSource : null;
            const observedWidth = summaryExtras.viewport?.observedWidth ?? receiptViewport?.width;
            const receiptViewportDetail = receiptViewport || typeof observedWidth === 'number'
              ? { ...(receiptViewport ?? {}), requestedWidth: summaryExtras.viewport?.requestedWidth ?? null, observedWidth: observedWidth ?? null }
              : null;
            const receipt = {
              receiptVersion: '1.3',
              runId,
              attemptId,
              callId,
              annotationId: params.annotationId || null,
              tabId: tabId || null,
              documentGeneration: effectiveTarget?.documentGeneration ?? null,
              browserEpoch: (effectiveTarget as { browserEpoch?: number } | undefined)?.browserEpoch ?? null,
              expectedUrl: params.expectedUrl || null,
              expectedStatus: qaOptions.expectedStatus ?? null,
              observedUrl: observedUrl || null,
              workspaceRoot: confinedRoot,
              workspaceRootRequested: strictRoot.requested || null,
              workspaceRootRedirected: strictRoot.redirected,
              profile: finalReport?.profile ?? null,
              certification,
              qaMode: finalReport?.qaMode ?? qaOptions.mode ?? 'certified',
              certificationTier: finalReport?.summary?.certificationTier ?? certification,
              certificationReasons,
              ...(typeof summaryExtras.readAs === 'string' && summaryExtras.readAs ? { readAs: summaryExtras.readAs } : {}),
              thresholdsSource,
              scope: qaOptions.mode === 'quick' ? 'quick' : params.annotationId ? 'annotation' : certification === 'CERTIFIED' ? 'certified' : 'structural',
              // What backed a CERTIFIED verdict and where each baseline number came from: the QA gate only
              // accepts a baseline-backed certification whose three sizes are all compare-receipt backed.
              ...(finalReport?.summary?.certificationBasis ? { certificationBasis: finalReport.summary.certificationBasis } : {}),
              ...(finalReport?.summary?.baselineProvenance ? { baselineProvenance: finalReport.summary.baselineProvenance } : {}),
              ...(baselineResolution && baselineResolution.rejections.length > 0 ? { baselineRejections: baselineResolution.rejections } : {}),
              certificationScope: finalReport?.summary?.certificationScope ?? 'page',
              ...(qaOptions.scope ? { declaredScope: qaOptions.scope } : {}),
              ...(finalReport?.summary?.environment ? { environment: finalReport.summary.environment } : {}),
              ...(typeof finalReport?.summary?.unlistedCriticalCount === 'number' ? { unlistedCriticalCount: finalReport.summary.unlistedCriticalCount } : {}),
              measuredRules: finalReport?.measuredRules ?? [],
              coverage: finalReport?.coverage ?? null,
              coverageFloor: finalReport?.coverageFloor ?? null,
              verdict: receiptVerdict,
              execution: receiptExecution,
              recovery: receiptRecovery,
              ...(finalReport?.transientAssetRetry ? { transientAssetRetry: finalReport.transientAssetRetry } : {}),
              disposition: receiptDisposition,
              errorCode,
              errorMessage,
              errorReason,
              timingsMs: { phaseMs: finalReport?.summary?.phaseMs ?? null, scannerMs: finalReport?.summary?.scannerMs ?? null },
              settle: settleSource
                ? {
                    settleComplete: settleSource.settleComplete ?? null,
                    failingPredicate: settleSource.failingPredicate ?? null,
                    domUnstable: settleSource.domUnstable === true,
                    evidenceGaps: settleSource.evidenceGaps ?? [],
                    ignoreSelectors: settleSource.ignoreSelectors ?? [],
                    retries: settleSource.settleRetries ?? 0,
                    scopeSelector: settleSource.scopeSelector ?? null,
                  }
                : null,
              waivers: finalReport?.waivers ?? waiverClassification.accepted,
              passed,
              criticalCount,
              pageCriticalCount,
              ...(scopedCriticalCount !== undefined ? { scopedCriticalCount } : {}),
              authRedirect,
              findings: receiptFindings,
              findingsTotal: receiptFindingsTotal,
              findingsTruncated: receiptFindingsTotal > receiptFindings.length,
              criticalListed: receiptCriticalListed,
              ignoredWaivers: finalReport?.ignoredWaivers ?? waiverClassification.ignored,
              ...(receiptViewportDetail ? { viewport: receiptViewportDetail } : {}),
              createdAt: new Date().toISOString(),
            };
            if (settingsRatchetPayload) {
              (receipt as Record<string, unknown>).settingsRatchet = settingsRatchetPayload;
            }
            const receiptsDir = path.join(confinedRoot, '.antifan', 'qa-receipts');
            fs.mkdirSync(receiptsDir, { recursive: true });
            const safeRunId = String(receipt.runId).replace(/[^a-zA-Z0-9_-]/g, '_');
            const receiptPath = path.join(receiptsDir, `${Date.now()}-${safeRunId}-${callId.slice(0, 8)}.json`);
            fs.writeFileSync(receiptPath, JSON.stringify(receipt, null, 2), 'utf8');
            if (finalReport) finalReport.receipt = { written: true, path: receiptPath };
          }
        } catch {
          if (finalReport) {
            finalReport.receipt = { written: false, code: 'RECEIPT_WRITE_FAILED' };
            // A run whose evidence file could not be persisted cannot be certified: the consuming gate would find nothing.
            if (finalReport.summary && (finalReport.summary.certification === 'CERTIFIED' || finalReport.summary.certification === 'CERTIFIED_SCOPED')) finalReport.summary.certification = 'STRUCTURAL';
          }
        }
        // The toolbar row mirrors what this call returns (certification included, so after the receipt step).
        // Publishing is advisory: a host that cannot take it never changes the QA call's outcome.
        if (finalReport && effectiveTarget?.tabId && cockpit) {
          try {
            cockpit.publishThemeQaState(effectiveTarget.tabId, finalReport);
          } catch {
            // The row stays as it was.
          }
        }
      }
      return boundQaReportResponse(reportToReturn as ThemeQaReport);
    },
  });

  catalogue.register({
    name: 'theme.qa_repair.begin',
    description: 'Begin a safe theme repair session: creates immutable R0 snapshot and validates Round 1 baseline',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'idempotent-write', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: { type: 'object' },
    execute: async (_params: Record<string, unknown>, context) => {
      const target = context.browserTarget as BrowserTarget;
      if (!context.runId || !context.attemptId) {
        throw new CapabilityError('UNAUTHENTICATED', 'runId and attemptId context are required for repair session');
      }
      const authWs = catalogue.resolveAuthoritativeWorkspace(
        context.projectId || target.projectId,
        context.workspaceId || target.workspaceId
      );
      if (!coordinator) throw new CapabilityError('CAPABILITY_NOT_FOUND', 'Theme repair coordinator is not available');
      return coordinator.begin({
        workspaceRoot: authWs.rootPath,
        target,
        runId: context.runId,
        attemptId: context.attemptId,
      });
    },
  });

  catalogue.register({
    name: 'theme.qa_repair.verify',
    description: 'Verify a repair against fresh workspace revision and baseline findings; failed checks retain a bounded retry session, regressions roll back to R0, exhausted repairs return blocked',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'idempotent-write', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: { type: 'object', properties: { sessionId: { type: 'string' } }, required: ['sessionId'] },
    execute: async (params: { sessionId: string }, context) => {
      const target = context.browserTarget as BrowserTarget;
      // Write-class capability: require an authenticated attempt context. The coordinator mints
      // its own per-verification attempt id, so the caller's id is deliberately not forwarded.
      if (!context.attemptId) {
        throw new CapabilityError('UNAUTHENTICATED', 'attemptId context is required for verify session');
      }
      if (!coordinator) throw new CapabilityError('CAPABILITY_NOT_FOUND', 'Theme repair coordinator is not available');
      return coordinator.verify({
        sessionId: params.sessionId,
        target,
      });
    },
  });

  catalogue.register({
    name: 'theme.qa_rollback',
    description: 'Roll back an active repair session to its initial R0 baseline',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({
      effect: 'destructive-mutation',
      risk: 'write',
      requiresBrowserTarget: true,
      lane: 'viewport-gate',
      duplicateMode: 'reject-concurrent',
      ownerCancellationBehavior: 'abort-immediate',
      subscriberDisconnectBehavior: 'abort-when-unobserved',
    }),
    inputSchema: { type: 'object', properties: { sessionId: { type: 'string' } }, required: ['sessionId'] },
    execute: async (params: { sessionId: string }, context) => {
      const target = context.browserTarget as BrowserTarget;
      if (!coordinator) throw new CapabilityError('CAPABILITY_NOT_FOUND', 'Theme repair coordinator is not available');
      return coordinator.rollback({
        sessionId: params.sessionId,
        target,
      });
    },
  });

  catalogue.register({
    name: 'antifan_theme_qa_repair_begin',
    description: 'Alias for theme.qa_repair.begin',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'idempotent-write', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: { type: 'object' },
    execute: (params: Record<string, unknown>, context) => catalogue.get('theme.qa_repair.begin')!.execute(params, context),
  });

  catalogue.register({
    name: 'antifan_theme_qa_repair_verify',
    description: 'Alias for theme.qa_repair.verify',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'idempotent-write', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: { type: 'object', properties: { sessionId: { type: 'string' } }, required: ['sessionId'] },
    execute: (params: Record<string, unknown>, context) => catalogue.get('theme.qa_repair.verify')!.execute(params, context),
  });

  catalogue.register({
    name: 'antifan_theme_qa_rollback',
    description: 'Alias for theme.qa_rollback',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({
      effect: 'destructive-mutation',
      risk: 'write',
      requiresBrowserTarget: true,
      lane: 'viewport-gate',
      duplicateMode: 'reject-concurrent',
      ownerCancellationBehavior: 'abort-immediate',
      subscriberDisconnectBehavior: 'abort-when-unobserved',
    }),
    inputSchema: { type: 'object', properties: { sessionId: { type: 'string' } }, required: ['sessionId'] },
    execute: (params: Record<string, unknown>, context) => catalogue.get('theme.qa_rollback')!.execute(params, context),
  });
  // theme.cockpit_* family: registered only when the host actually wired a
  // CockpitPort (the gate and headless builds pass none — the registrations
  // must not exist in a catalogue that cannot execute them).
  if (cockpit) registerCockpitCapabilities(catalogue, cockpit, browser);
  registerQaProbeCapabilities(catalogue, browser, getWorkspaceRoot);
  registerSheetCapabilities(catalogue, browser);
  registerConnectorCapabilities(catalogue, browser.connectors);
  registerPerfCapabilities(catalogue, browser, getWorkspaceRoot);
  registerExtractCapabilities(catalogue, browser);
  registerProjectCapabilities(catalogue, browser, getWorkspaceRoot);

  catalogue.register({
    name: 'theme.assert_cart',
    description: 'Assert passive storefront AJAX cart contract telemetry without adding synthetic items',
    risk: 'read',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: true, lane: 'short-passive' }),
    inputSchema: { type: 'object', properties: { tabId: { type: 'string' } } },
    execute: async (params: { tabId?: string }, context) => {
      const value = await browser.eval(context.browserTarget as BrowserTarget, HsGateRules.getBrowserCartAssertionScript(), params.tabId);
      return HsGateRules.evaluateCartTelemetry(value);
    },
  });

  catalogue.register({
    name: 'theme.debug_bundle',
    description: 'Return a single atomic bundle containing platform metadata, active template/section hierarchy, zero-Liquid error scan, layout overflow deltaX, and passive cart telemetry',
    risk: 'read',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: true, lane: 'short-passive', timeoutMs: 60_000 }),
    inputSchema: { type: 'object', properties: { tabId: { type: 'string' } } },
    execute: async (params: { tabId?: string }, context) => {
      const target = context.browserTarget as BrowserTarget;
      const domResult = await browser.dom(target, context.runId || 'run-unbound', context.attemptId || 'attempt-unbound', undefined, params.tabId);
      let rawHtml = '';
      if (typeof domResult === 'string') {
        rawHtml = domResult;
      } else if (domResult && typeof domResult === 'object' && 'id' in domResult && browser.artifacts && typeof (browser.artifacts as any).readTextById === 'function') {
        try {
          rawHtml = (browser.artifacts as any).readTextById(domResult.id, context).text;
        } catch {
          rawHtml = '';
        }
      }
      const platform = PlatformDetector.detect(undefined, undefined, rawHtml);
      const liquid = LiquidErrorScanner.scanHtmlString(rawHtml);
      const evidenceGaps: string[] = [];
      let overflow: { measured: boolean; unmeasuredReason?: string; hasOverflow: boolean; deltaX: number; culprits: unknown[] } = {
        measured: false,
        unmeasuredReason: 'Layout overflow scan did not run',
        hasOverflow: false,
        deltaX: 0,
        culprits: [],
      };
      const markOverflowUnmeasured = (reason: string): void => {
        overflow = { measured: false, unmeasuredReason: reason, hasOverflow: false, deltaX: 0, culprits: [] };
        evidenceGaps.push(`Layout overflow not measured: ${reason}`);
      };
      try {
        const evalOverflow = await browser.eval(target, LayoutOverflowEngine.getBrowserScanScript('active'), params.tabId, undefined, { requireRenderSurface: true });
        const record = evalOverflow && typeof evalOverflow === 'object' && !Array.isArray(evalOverflow)
          ? (evalOverflow as Record<string, unknown>)
          : undefined;
        const measured = record !== undefined
          && record.measured !== false
          && typeof record.clientWidth === 'number' && Number.isFinite(record.clientWidth) && record.clientWidth > 0
          && typeof record.hasOverflow === 'boolean'
          && typeof record.deltaX === 'number' && Number.isFinite(record.deltaX) && record.deltaX >= 0
          && Array.isArray(record.culprits);
        if (record && measured) {
          overflow = { measured: true, hasOverflow: record.hasOverflow as boolean, deltaX: record.deltaX as number, culprits: record.culprits as unknown[] };
        } else {
          markOverflowUnmeasured(LayoutOverflowEngine.readUnmeasuredReason(evalOverflow) ?? 'the scanned tab returned no usable viewport measurement');
        }
      } catch (error) {
        markOverflowUnmeasured(error instanceof Error ? error.message : String(error));
      }
      let hsRules = HsGateRules.evaluateHtml(rawHtml, platform.platform);
      try { const evalHs = await browser.eval(target, HsGateRules.getBrowserEvaluationScript(platform.platform), params.tabId); if (evalHs && typeof evalHs === 'object' && 'passed' in evalHs) hsRules = evalHs as HsEvaluationResult; } catch {}
      let templateHierarchy: unknown = { template: undefined, sections: [] };
      try { templateHierarchy = await browser.eval(target, getThemeHierarchyScript(), params.tabId) || templateHierarchy; } catch {}
      let cartTelemetry = hsRules.cartTelemetry;
      if (!cartTelemetry) { try { const value = await browser.eval(target, HsGateRules.getBrowserCartAssertionScript(), params.tabId); cartTelemetry = HsGateRules.evaluateCartTelemetry(value); } catch {} }
      const effectiveTarget = params.tabId && typeof params.tabId === 'string' && params.tabId.trim().length > 0 && params.tabId.trim() !== target?.tabId
        ? { ...target, tabId: params.tabId.trim() }
        : target;
      return { target: effectiveTarget, platform, templateHierarchy, liquid, overflow, cartTelemetry, hsRules, evidenceGaps, timestamp: Date.now() };
    },
  });

  catalogue.register({
    name: 'antifan_theme_qa_validate',
    description: 'Alias for theme.qa_validate',
    risk: 'read',
    requiresBrowserTarget: true,
    policy: qaValidatePolicy,
    inputSchema: qaValidateInputSchema,
    execute: (params: Record<string, unknown>, context) => catalogue.get('theme.qa_validate')!.execute(params, context),
  });

  catalogue.register({
    name: 'antifan_theme_debug_bundle',
    description: 'Alias for theme.debug_bundle',
    risk: 'read',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: true, lane: 'short-passive', timeoutMs: 60_000 }),
    inputSchema: { type: 'object', properties: { tabId: { type: 'string' } } },
    execute: (params: Record<string, unknown>, context) => catalogue.get('theme.debug_bundle')!.execute(params, context),
  });
  catalogue.register({
    name: 'theme.resolve_product',
    description: 'Auto-resolve complete storefront product variant matrix, pricing, SKU, and availability',
    risk: 'read',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: true, lane: 'short-passive', timeoutMs: 30_000 }),
    inputSchema: { type: 'object', properties: { handle: { type: 'string' }, tabId: { type: 'string' } } },
    execute: async (params: { handle?: string; tabId?: string }, context) => {
      const target = context.browserTarget as BrowserTarget;
      return browser.eval(target, getProductResolverScript(params.handle), params.tabId);
    },
  });

  catalogue.register({
    name: 'anti.theme.resolve_product',
    description: 'Alias for theme.resolve_product',
    risk: 'read',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: true, lane: 'short-passive', timeoutMs: 30_000 }),
    inputSchema: { type: 'object', properties: { handle: { type: 'string' }, tabId: { type: 'string' } } },
    execute: (params: Record<string, unknown>, context) => catalogue.get('theme.resolve_product')!.execute(params, context),
  });

  catalogue.register({
    name: 'storefront.resolve_product',
    description: 'Alias for theme.resolve_product',
    risk: 'read',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: true, lane: 'short-passive', timeoutMs: 30_000 }),
    inputSchema: { type: 'object', properties: { handle: { type: 'string' }, tabId: { type: 'string' } } },
    execute: (params: Record<string, unknown>, context) => catalogue.get('theme.resolve_product')!.execute(params, context),
  });

  catalogue.register({
    name: 'antifan_theme_resolve_product',
    description: 'Alias for theme.resolve_product',
    risk: 'read',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: true, lane: 'short-passive', timeoutMs: 30_000 }),
    inputSchema: { type: 'object', properties: { handle: { type: 'string' }, tabId: { type: 'string' } } },
    execute: (params: Record<string, unknown>, context) => catalogue.get('theme.resolve_product')!.execute(params, context),
  });
  const unlockStorefrontPolicy = makeBrowserPolicy({ effect: 'interactive-effect', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate', timeoutMs: 45_000 });
  const unlockStorefrontSchema = {
    type: 'object',
    properties: {
      tabId: { type: 'string', description: 'Target tab ID' },
      password: { type: 'string', description: 'Storefront password; omit on Haravan to try the workspace default once, required on Shopify' },
      platform: { type: 'string', enum: ['haravan', 'shopify'], description: 'Override platform detection' },
    },
  };
  const unlockStorefrontDescription = 'Open a /password-protected storefront on the bound tab with one form submission (per-host single-flight, cooldown after a rejection or HTTP 429). Haravan: default password tried once if password is omitted; Shopify: password required. Never touches CAPTCHA/Turnstile.';
  catalogue.register({
    name: 'theme.unlock_storefront',
    description: unlockStorefrontDescription,
    risk: 'write',
    requiresBrowserTarget: true,
    policy: unlockStorefrontPolicy,
    inputSchema: unlockStorefrontSchema,
    execute: (params: Record<string, unknown>, context) => unlockStorefront(browser, context.browserTarget as BrowserTarget, params),
  });
  catalogue.register({
    name: 'anti.theme.unlock_storefront',
    description: 'Alias for theme.unlock_storefront',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: unlockStorefrontPolicy,
    inputSchema: unlockStorefrontSchema,
    execute: (params: Record<string, unknown>, context) => catalogue.get('theme.unlock_storefront')!.execute(params, context),
  });
  catalogue.register({
    name: 'theme.style_override',
    description: 'In-memory ephemeral CSS stylesheet override for safe theme testing without writing files to disk (bypasses CLI watchers). Automatically scoped to page memory.',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'idempotent-write', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: {
      type: 'object',
      properties: {
        operation: { type: 'string', enum: ['apply', 'clear', 'remove', 'revert'], description: 'apply injects/replaces the override; clear (synonyms: remove, revert) removes it' },
        id: { type: 'string', description: 'Unique identifier for the stylesheet element (e.g. "sticky-header-fix")' },
        css: { type: 'string', description: 'CSS rules to inject when operation is apply' },
        tabId: { type: 'string', description: 'Target tab ID' },
        paneId: { type: 'string', enum: ['desktop', 'mobile'], description: 'Target pane ID in split review mode' },
      },
      required: ['operation'],
    },
    execute: async (params: { operation: 'apply' | 'clear' | 'remove' | 'revert'; id?: string; css?: string; tabId?: string; paneId?: 'desktop' | 'mobile' }, context) => {
      const target = context.browserTarget as BrowserTarget;
      if (params.operation === 'apply') {
        if (!params.id || typeof params.id !== 'string' || !params.id.trim()) {
          throw new CapabilityError('INVALID_ARGUMENT', 'id is required when operation is "apply"');
        }
        const styleId = `__antifan_override_${params.id.trim().replace(/[^a-zA-Z0-9_-]/g, '_')}`;
        const cssContent = params.css || '';
        const script = `(() => {
          let el = document.getElementById(${JSON.stringify(styleId)});
          if (!el) {
            el = document.createElement('style');
            el.id = ${JSON.stringify(styleId)};
            el.setAttribute('data-antifan-override', 'true');
            (document.head || document.documentElement).appendChild(el);
          }
          el.textContent = ${JSON.stringify(cssContent)};
          // Elements the override's selectors reach right now (media rules count only while they match):
          // zero means the CSS applied but styles nothing, so the caller does not read a no-op as a fix.
          const matched = new Set();
          const collect = (rules) => {
            for (const rule of Array.from(rules || [])) {
              if (rule.selectorText) {
                try { document.querySelectorAll(rule.selectorText).forEach((node) => matched.add(node)); } catch {}
              } else if (rule.cssRules) {
                if (rule.media && !window.matchMedia(rule.media.mediaText).matches) continue;
                collect(rule.cssRules);
              }
            }
          };
          try { collect(el.sheet && el.sheet.cssRules); } catch {}
          return { applied: true, id: ${JSON.stringify(params.id)}, byteLength: ${Buffer.byteLength(cssContent, 'utf8')}, url: location.href, matchedElements: matched.size };
        })()`;
        const applied = await browser.eval(target, script, params.tabId, params.paneId);
        const appliedTabId = typeof params.tabId === 'string' && params.tabId.trim() ? params.tabId.trim() : target.tabId;
        return applied && typeof applied === 'object' ? { ...(applied as Record<string, unknown>), tabId: appliedTabId } : applied;
      }
      if (!params.id || !params.id.trim()) {
        const script = `(() => {
          const elements = document.querySelectorAll('style[data-antifan-override="true"], style[id^="__antifan_override_"]');
          const count = elements.length;
          elements.forEach(el => el.remove());
          return { cleared: true, clearedCount: count };
        })()`;
        return browser.eval(target, script, params.tabId, params.paneId);
      }
      const styleId = `__antifan_override_${params.id.trim().replace(/[^a-zA-Z0-9_-]/g, '_')}`;
      const script = `(() => {
        const el = document.getElementById(${JSON.stringify(styleId)});
        if (el) { el.remove(); return { cleared: true, id: ${JSON.stringify(params.id)} }; }
        return { cleared: false, id: ${JSON.stringify(params.id)}, message: 'Override element not found' };
      })()`;
      return browser.eval(target, script, params.tabId, params.paneId);
    },
  });

  catalogue.register({
    name: 'anti.theme.style_override',
    description: 'Alias for theme.style_override: in-memory ephemeral CSS stylesheet override for safe theme testing without writing files to disk',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'idempotent-write', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: {
      type: 'object',
      properties: {
        operation: { type: 'string', enum: ['apply', 'clear', 'remove', 'revert'], description: 'apply injects/replaces the override; clear (synonyms: remove, revert) removes it' },
        id: { type: 'string', description: 'Unique identifier for the stylesheet element' },
        css: { type: 'string', description: 'CSS rules to inject when operation is apply' },
        tabId: { type: 'string', description: 'Target tab ID' },
        paneId: { type: 'string', enum: ['desktop', 'mobile'], description: 'Target pane ID in split review mode' },
      },
      required: ['operation'],
    },
    execute: (params: Record<string, unknown>, context) => catalogue.get('theme.style_override')!.execute(params as { operation: 'apply' | 'clear' | 'remove' | 'revert'; id?: string; css?: string; tabId?: string; paneId?: 'desktop' | 'mobile' }, context),
  });

  // 3. anti.* aliases for unified client / bridge execution
  catalogue.register({
    name: 'anti.browser.tabs.list',
    description: 'List Chromium tabs in this session\'s project scope (each row carries affiliated: true when the tab measures into this session\'s project/workspace, including hibernated tabs whose views are parked). Pass all: true for global GUI discovery of the whole window strip, affiliatedOnly: true to keep only in-scope rows. The tab bound to this session is marked with isBoundTab: true.',
    risk: 'read',
    policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: false, lane: 'unbounded' }),
    inputSchema: {
      type: 'object',
      properties: {
        all: { type: 'boolean', default: false, description: 'Pass true for global GUI discovery: every tab in the window is listed and each row carries affiliated. Default lists only this session\'s project scope.' },
        affiliatedOnly: { type: 'boolean', default: false, description: 'Restrict the returned rows to tabs measuring into this session\'s project/workspace.' },
        projectId: { type: 'string', description: 'Scope selector: must equal this session\'s authenticated projectId. A foreign or unbound selector is refused; it can never widen authority.' },
        ...tabListFilterProperties(),
      }
    },
    execute: (params: TabListParams, context) => listTabsFromParams(params, context),
  });
  catalogue.register({
    name: 'anti.browser.tabs.get',
    description: 'Read a single tab row in this session\'s project scope by tabId (same row shape and scope checks as tabs.list rows; refused for tabs outside the authenticated project/workspace).',
    risk: 'read',
    policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: false, lane: 'unbounded' }),
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Tab ID to read; omit to read this session\'s bound tab.' },
        projectId: { type: 'string', description: 'Scope selector: must equal this session\'s authenticated projectId. A foreign or unbound selector is refused; it can never widen authority.' },
      },
    },
    execute: (params: { tabId?: string; projectId?: string }, context) => browser.getTab(context.browserTarget, typeof params?.tabId === 'string' ? params.tabId : '', {
      projectId: typeof params?.projectId === 'string' ? params.projectId : undefined,
      authenticatedProjectId: context.projectId,
      authenticatedWorkspaceId: context.workspaceId,
      ...((context as Partial<AuthenticatedCapabilityContext>).originTerminalSessionId
        ? { originTerminalSessionId: (context as Partial<AuthenticatedCapabilityContext>).originTerminalSessionId }
        : {}),
    }),
  });
  catalogue.register({
    name: 'anti.browser.tabs.create',
    description: 'Alias for browser.open-tab',
    risk: 'write',
    policy: makeBrowserPolicy({ effect: 'idempotent-write', risk: 'write', requiresBrowserTarget: false, lane: 'unbounded' }),
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'http(s) URL to load in the new tab, or a file: URL naming an existing file inside the workspace root (a file outside the root is refused with the http://127.0.0.1 serve hint and the new tab is closed); default about:blank' },
        activate: { type: 'boolean' },
        anchorTabId: { type: 'string', description: 'Live same-project tab selecting the window for creation' },
        ephemeral: { type: 'boolean' },
        userFacing: { type: 'boolean', description: 'Open tab directly on the visible user plane (non-ephemeral) for interactive inspection/debugging' },
        devicePresetId: { type: 'string', description: 'Device preset ID (e.g. iphone-15, xiaomi-14)' },
        mobile: { type: 'boolean', description: 'Open directly in mobile mode with mobile User-Agent and viewport' },
        projectId: { type: 'string', description: 'Scope selector: must equal this session\'s authenticated projectId. A foreign or unbound selector is refused before allocation; it never widens authority.' },
        workspacePath: { type: 'string', description: 'Workspace directory used to resolve project window when projectId is omitted' },
        bind: { type: 'boolean', default: true, description: 'Pass false to open the tab without making it this session\'s bound target; every later call keeps its current tab until you rebind or pass this tab\'s tabId' },
        cookieJar: COOKIE_JAR_SCHEMA_PROPERTY,
        ...NAVIGATION_WAIT_PROPERTIES,
      },
    },
    execute: (params: OpenTabParams, context) => openTabFromParams(params, context),
  });
  catalogue.register({
    name: 'anti.browser.tabs.activate',
    description: 'Alias for browser.switch-tab',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'idempotent-write', risk: 'write', requiresBrowserTarget: true, lane: 'unbounded' }),
    inputSchema: switchTabInputSchema(),
    execute: (params: SwitchTabParams, context) => switchTabFromParams(browser, params, context),
  });
  catalogue.register({
    name: 'anti.browser.tabs.close',
    description: CLOSE_TAB_DESCRIPTION,
    risk: 'write',
    policy: makeBrowserPolicy({ effect: 'idempotent-write', risk: 'write', requiresBrowserTarget: false, lane: 'unbounded' }),
    inputSchema: { type: 'object', properties: { tabId: { type: 'string' } }, required: ['tabId'] },
    execute: (params: { tabId: string }, context) => closeTabFromParams(params, context),
  });

  catalogue.register({
    name: 'anti.browser.navigate',
    description: 'Alias for browser.navigate',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'idempotent-write', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: navigateInputSchema(),
    execute: (params: NavigationParams & { url: string; tabId?: string }, context) => navigateFromParams('anti.browser.navigate', params, context),
  });

  catalogue.register({
    name: 'anti.browser.reload',
    description: 'Alias for browser.reload',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'idempotent-write', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: { type: 'object', properties: { tabId: { type: 'string' } } },
    execute: (params: { tabId?: string }, context) => browser.reload(context.browserTarget as BrowserTarget, params.tabId, { softTimeout: true }),
  });

  catalogue.register({
    name: 'anti.inspect.dom',
    description: 'Alias for browser.dom',
    risk: 'read',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: true, lane: 'short-passive' }),
    inputSchema: { type: 'object', properties: { selector: { type: 'string' }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } } },
    execute: async (params: { selector?: string; tabId?: string; paneId?: 'desktop' | 'mobile' }, context) => browser.dom(context.browserTarget as BrowserTarget, context.runId || 'run-unbound', context.attemptId || 'attempt-unbound', params.selector, params.tabId, params.paneId),
  });

  catalogue.register({
    name: 'anti.reference.capture',
    description: 'Capture a reference from a live page: materialize lazily-mounted content, settle, then stage the settled DOM (and optionally a screenshot) so later measurements describe the page a comparator actually rasterizes',
    risk: 'read',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({
      effect: 'read',
      risk: 'read',
      requiresBrowserTarget: true,
      lane: 'short-passive',
      timeoutMs: REFERENCE_CAPTURE_EXECUTION_BUDGET_MS + REFERENCE_CAPTURE_CANCELLATION_ACK_MS,
      cancellationAckTimeoutMs: REFERENCE_CAPTURE_CANCELLATION_ACK_MS,
    }),
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string' },
        paneId: { type: 'string', enum: ['desktop', 'mobile'] },
        selector: { type: 'string', description: 'Scope the staged DOM to a selector (default: whole document)' },
        screenshot: { type: 'boolean', description: 'Also stage a viewport screenshot (default true)' },
        format: { type: 'string', enum: ['png', 'jpeg'] },
        quality: { type: 'number' },
        materializeDataSrc: { type: 'boolean', description: 'Also materialize images that carry only lazy data-src/data-srcset attributes (default false: they are counted as unmaterialized instead)' },
      },
    },
    execute: (params: { tabId?: string; paneId?: 'desktop' | 'mobile'; selector?: string; screenshot?: boolean; format?: 'png' | 'jpeg'; quality?: number; materializeDataSrc?: boolean }, context) =>
      browser.referenceCapture(context.browserTarget as BrowserTarget, context.runId || 'run-unbound', context.attemptId || 'attempt-unbound', params, context.signal),
  });

  catalogue.register({
    name: 'anti.screenshot.viewport',
    description: 'Capture high-fidelity viewport screenshot from live AntiFan Desktop GUI (supports desktop and mobile split panes, format: jpeg/png)',
    risk: 'read',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({
      effect: 'read',
      risk: 'read',
      requiresBrowserTarget: true,
      lane: 'short-passive',
      timeoutMs: VIEWPORT_CAPTURE_EXECUTION_BUDGET_MS + VIEWPORT_CAPTURE_CANCELLATION_ACK_MS,
      cancellationAckTimeoutMs: VIEWPORT_CAPTURE_CANCELLATION_ACK_MS,
    }),
    inputSchema: { type: 'object', properties: { tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] }, format: { type: 'string', enum: ['png', 'jpeg'] }, quality: { type: 'number' }, maxWidth: { type: 'number' }, fullPage: { type: 'boolean', description: 'Rejected: anti.screenshot.viewport is viewport-only; use anti.screenshot.full_page' }, inline: { type: 'boolean', description: 'When false, returns only artifact metadata and file path without base64 image data' }, skipQuiescence: { type: 'boolean', description: 'Best-effort viewport capture of a dynamic page, not settled QA evidence' }, saveTo: SAVE_TO_PROPERTY } },
    execute: async (params: { tabId?: string; paneId?: 'desktop' | 'mobile'; format?: 'png' | 'jpeg'; quality?: number; maxWidth?: number; fullPage?: boolean; inline?: boolean; skipQuiescence?: boolean; saveTo?: string }, context) => {
      assertViewportOnlyScreenshot('anti.screenshot.viewport', params.fullPage);
      return captureWithSaveTo(
        () =>
          browser.screenshot(context.browserTarget as BrowserTarget, context.runId || 'run-unbound', context.attemptId || 'attempt-unbound', params.tabId, params.paneId, {
            format: params.format,
            quality: params.quality,
            fullPage: false,
            ...(params.maxWidth !== undefined ? { maxWidth: params.maxWidth } : {}),
            ...(params.skipQuiescence === true ? { skipQuiescence: true } : {}),
            ...(params.saveTo !== undefined ? { saveTo: params.saveTo } : {}),
          }),
        params.saveTo,
        context
      );
    },
  });

  catalogue.register({
    name: 'anti.screenshot.full_page',
    description: 'Capture canonical CDP full-page evidence (entire document scroll height) and stage it under the evidence lease',
    risk: 'read',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({
      effect: 'read',
      risk: 'read',
      requiresBrowserTarget: true,
      lane: 'short-passive',
      timeoutMs: FULL_PAGE_CAPTURE_EXECUTION_BUDGET_MS + FULL_PAGE_CAPTURE_CANCELLATION_ACK_MS,
      cancellationAckTimeoutMs: FULL_PAGE_CAPTURE_CANCELLATION_ACK_MS,
    }),
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string' },
        paneId: { type: 'string', enum: ['desktop', 'mobile'] },
        format: { type: 'string', enum: ['png', 'jpeg'], description: 'png (default <= 8000 device px, or whenever saveTo ends in .png) or jpeg; pages > 8000 device px default to JPEG 85 unless format:"png" is set, and very tall pages are tiled and stitched' },
        quality: { type: 'number', description: 'JPEG quality 1-100 (default 85); ignored for png' },
        maxWidth: { type: 'number', description: 'Optional max output width in pixels (320-3840) for downscaling' },
        leaseToken: { type: 'string', description: 'Evidence-run artifact lease token from artifact.preflight; required while the run holds an exclusive lease' },
        expectedUrl: { type: 'string', description: 'Expected route URL for route identity gate assertion' },
        materializeDataSrc: { type: 'boolean', description: 'Swap lazy data-src/data-srcset into live sources before capture, for loaders that only swap on user interaction (default false: such images fail the imagesSettled gate with CAPTURE_NOT_READY)' },
        inline: { type: 'boolean', description: 'When false, returns only artifact metadata and file path without base64 image data' },
        saveTo: SAVE_TO_PROPERTY,
      },
    },
    execute: async (params: { tabId?: string; paneId?: 'desktop' | 'mobile'; format?: 'png' | 'jpeg'; quality?: number; maxWidth?: number; leaseToken?: string; expectedUrl?: string; materializeDataSrc?: boolean; inline?: boolean; saveTo?: string }, context) => {
      if (params.format !== undefined && params.format !== 'png' && params.format !== 'jpeg') {
        throw new CapabilityError('INVALID_ARGUMENT', `anti.screenshot.full_page format must be 'png' or 'jpeg', got '${String(params.format)}'`);
      }
      if (params.quality !== undefined && (typeof params.quality !== 'number' || !Number.isFinite(params.quality) || params.quality < 1 || params.quality > 100)) {
        throw new CapabilityError('INVALID_ARGUMENT', 'anti.screenshot.full_page quality must be a number between 1 and 100');
      }
      const saveToForcesPng = params.format === undefined && typeof params.saveTo === 'string' && /\.png$/i.test(params.saveTo.trim());
      const effectiveFormat = params.format ?? (saveToForcesPng ? 'png' : undefined);
      return captureWithSaveTo(() => browser.screenshotFullPage(
        context.browserTarget as BrowserTarget,
        context.runId || 'run-unbound',
        context.attemptId || 'attempt-unbound',
        params.tabId,
        params.paneId,
        {
          leaseToken: params.leaseToken,
          signal: context.signal,
          timeoutMs: FULL_PAGE_CAPTURE_EXECUTION_BUDGET_MS,
          expectedUrl: params.expectedUrl,
          materializeDataSrc: params.materializeDataSrc,
          ...(effectiveFormat ? { format: effectiveFormat } : {}),
          ...(params.quality !== undefined ? { quality: params.quality } : {}),
          ...(params.maxWidth !== undefined ? { maxWidth: params.maxWidth } : {}),
          ...(params.saveTo !== undefined ? { saveTo: params.saveTo } : {}),
        }
      ), params.saveTo, context);
    },
  });

  catalogue.register({
    name: 'anti.agent.cursor.click',
    description: 'Alias for browser.agent-click',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'interactive-effect', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: agentClickInputSchema(),
    execute: (params: { selector?: string; ref?: string; x?: number; y?: number; label?: string; trusted?: boolean; force?: boolean; actionTimeoutMs?: number; tabId?: string; paneId?: 'desktop' | 'mobile' }, context) => browser.agentClick(params, context.browserTarget, context.signal),
  });

  catalogue.register({
    name: 'anti.agent.cursor.type',
    description: 'Alias for browser.agent-type',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'interactive-effect', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: agentTypeInputSchema(),
    execute: (params: AgentTypeParams, context) => browser.agentType(params, context.browserTarget, context.signal),
  });

  catalogue.register({
    name: 'anti.agent.cursor.move',
    description: 'Alias for browser.agent-move',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'interactive-effect', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: agentMoveInputSchema(),
    execute: (params: { selector?: string; ref?: string; x?: number; y?: number; label?: string; force?: boolean; tabId?: string; paneId?: 'desktop' | 'mobile' }, context) => browser.agentMove(params, context.browserTarget, context.signal),
  });

  catalogue.register({
    name: 'anti.agent.cursor.hover',
    description: 'Alias for browser.agent-hover: returns executionTier and verified hoverActive',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'interactive-effect', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: agentHoverInputSchema(),
    execute: (params: { selector?: string; ref?: string; x?: number; y?: number; label?: string; force?: boolean; actionTimeoutMs?: number; tabId?: string; paneId?: 'desktop' | 'mobile' }, context) => browser.agentHover(params, context.browserTarget, context.signal),
  });

  catalogue.register({
    name: 'anti.agent.cursor.scroll',
    description: 'Alias for browser.agent-scroll',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'interactive-effect', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: { type: 'object', properties: { deltaY: { type: 'number' }, selector: { type: 'string' }, ref: { type: 'string' }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } } },
    execute: (params: { deltaY?: number; selector?: string; ref?: string; tabId?: string; paneId?: 'desktop' | 'mobile' }, context) => browser.agentScroll(params, context.browserTarget, context.signal),
  });

  catalogue.register({
    name: 'anti.agent.cursor.highlight',
    description: 'Alias for browser.agent-highlight',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'interactive-effect', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: { type: 'object', properties: { selector: { type: 'string' }, ref: { type: 'string' }, label: { type: 'string' }, color: { type: 'string' }, tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } } },
    execute: (params: { selector?: string; ref?: string; label?: string; color?: string; tabId?: string; paneId?: 'desktop' | 'mobile' }, context) => browser.agentHighlight(params, context.browserTarget, context.signal),
  });

  catalogue.register({
    name: 'anti.agent.cursor.clear',
    description: 'Alias for browser.agent-clear',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'interactive-effect', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: { type: 'object', properties: { tabId: { type: 'string' }, paneId: { type: 'string', enum: ['desktop', 'mobile'] } } },
    execute: (params: { tabId?: string; paneId?: 'desktop' | 'mobile' }, context) => browser.agentClear(params, context.browserTarget),
  });
  catalogue.register({
    name: 'anti.browser.dialog',
    description: "Read or answer the JavaScript dialog (alert / confirm / beforeunload) the bound tab shows. While one is open every other operation on the tab is refused with DIALOG_OPEN; action 'get' (alias 'read') reads it, 'accept' / 'dismiss' answer it. Answering a dialog the page no longer holds returns {open:false, stale:true} and frees the tab; NO_DIALOG_OPEN lists the tabs that do hold one in details.openDialogs. The native box left on screen is closed only when it is provably this dialog's (result nativeBox says which); a background tab's box is never closed.",
    risk: 'write',
    requiresBrowserTarget: true,
    // Unbounded, not viewport-gate: the click that opened the dialog may still hold the viewport lock.
    policy: makeBrowserPolicy({ effect: 'interactive-effect', risk: 'write', requiresBrowserTarget: true, lane: 'unbounded', timeoutMs: 15_000 }),
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['get', 'read', 'accept', 'dismiss'], description: "Defaults to 'get' (read the open dialog without answering it)" },
        tabId: { type: 'string' },
        paneId: { type: 'string', enum: ['desktop', 'mobile'] },
      },
    },
    execute: (params: { action?: 'get' | 'read' | 'accept' | 'dismiss'; tabId?: string; paneId?: 'desktop' | 'mobile' }, context) =>
      browser.jsDialog({ ...params, action: params.action === undefined || params.action === 'read' ? 'get' : params.action }, context.browserTarget as BrowserTarget),
  });

  catalogue.register({
    name: 'anti.agent.sequence',
    description: 'Execute an atomic multi-step action sequence (navigate, click, type, scroll, hover, pressKey, wait, waitCondition, setControl, screenshot, snapshot) in 1 roundtrip with auto-wait and navigation guards',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'interactive-effect', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: sequenceInputSchema(),
    execute: (params: SequenceParams, context) =>
      browser.sequence(normalizeSequenceParams('anti.agent.sequence', params), context.browserTarget, context.signal),
  });
  catalogue.register({
    name: 'browser.inspect_styles',
    description: 'Inspect computed CSS styles, box model, typography, layout, and CSS variables for an element (supports @ref or CSS selector)',
    risk: 'read',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: true, lane: 'short-passive' }),
    inputSchema: {
      type: 'object',
      properties: {
        selector: { type: 'string' },
        ref: { type: 'string' },
        properties: { type: 'array', items: { type: 'string' } },
        tabId: { type: 'string' },
        paneId: { type: 'string', enum: ['desktop', 'mobile'] },
      },
    },
    execute: (params: { selector?: string; ref?: string; properties?: string[]; tabId?: string; paneId?: 'desktop' | 'mobile' }, context) =>
      browser.inspectStyles(context.browserTarget as BrowserTarget, params, params?.tabId, params?.paneId),
  });

  catalogue.register({
    name: 'anti.inspect.styles',
    description: 'Alias for browser.inspect_styles',
    risk: 'read',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: true, lane: 'short-passive' }),
    inputSchema: {
      type: 'object',
      properties: {
        selector: { type: 'string' },
        ref: { type: 'string' },
        properties: { type: 'array', items: { type: 'string' } },
        tabId: { type: 'string' },
        paneId: { type: 'string', enum: ['desktop', 'mobile'] },
      },
    },
    execute: (params: { selector?: string; ref?: string; properties?: string[]; tabId?: string; paneId?: 'desktop' | 'mobile' }, context) =>
      browser.inspectStyles(context.browserTarget as BrowserTarget, params, params?.tabId, params?.paneId),
  });

  catalogue.register({
    name: 'browser.inspect_layout',
    description: 'Inspect layout, box model (padding, margin, border), bounding rects, and typography for one or multiple selectors in a single atomic pass',
    risk: 'read',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: true, lane: 'short-passive' }),
    inputSchema: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'Single CSS selector to inspect' },
        selectors: { type: 'array', items: { type: 'string' }, description: 'Array of CSS selectors to inspect in a single pass' },
        tabId: { type: 'string', description: 'Optional tab ID' },
        paneId: { type: 'string', enum: ['desktop', 'mobile'], description: 'Optional split review pane' },
      },
    },
    execute: (params: { selector?: string; selectors?: string[]; tabId?: string; paneId?: 'desktop' | 'mobile' }, context) =>
      browser.inspectLayout(context.browserTarget as BrowserTarget, params, params?.tabId, params?.paneId),
  });

  catalogue.register({
    name: 'anti.inspect.layout',
    description: 'Alias for browser.inspect_layout',
    risk: 'read',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: true, lane: 'short-passive' }),
    inputSchema: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'Single CSS selector to inspect' },
        selectors: { type: 'array', items: { type: 'string' }, description: 'Array of CSS selectors to inspect in a single pass' },
        tabId: { type: 'string', description: 'Optional tab ID' },
        paneId: { type: 'string', enum: ['desktop', 'mobile'], description: 'Optional split review pane' },
      },
    },
    execute: (params: { selector?: string; selectors?: string[]; tabId?: string; paneId?: 'desktop' | 'mobile' }, context) =>
      browser.inspectLayout(context.browserTarget as BrowserTarget, params, params?.tabId, params?.paneId),
  });

  catalogue.register({
    name: 'browser.inspect_font',
    description: 'Inspect 100% accurate rendered typography & platform fonts (Skia/HarfBuzz via CDP) with fallback detection and Vietnamese glyph analysis',
    risk: 'read',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: true, lane: 'short-passive' }),
    inputSchema: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'CSS selector of the element to inspect' },
        ref: { type: 'string', description: 'Semantic reference of the element (@e1..@eN)' },
        tabId: { type: 'string', description: 'Optional target tab ID' },
        paneId: { type: 'string', enum: ['desktop', 'mobile'], description: 'Optional split-pane ID' },
      },
    },
    execute: (params: { selector?: string; ref?: string; tabId?: string; paneId?: 'desktop' | 'mobile' }, context) =>
      browser.inspectFont(context.browserTarget as BrowserTarget, params, params?.tabId, params?.paneId),
  });

  catalogue.register({
    name: 'anti.inspect.font',
    description: 'Alias for browser.inspect_font',
    risk: 'read',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: true, lane: 'short-passive' }),
    inputSchema: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'CSS selector of the element to inspect' },
        ref: { type: 'string', description: 'Semantic reference of the element (@e1..@eN)' },
        tabId: { type: 'string', description: 'Optional target tab ID' },
        paneId: { type: 'string', enum: ['desktop', 'mobile'], description: 'Optional split-pane ID' },
      },
    },
    execute: (params: { selector?: string; ref?: string; tabId?: string; paneId?: 'desktop' | 'mobile' }, context) =>
      browser.inspectFont(context.browserTarget as BrowserTarget, params, params?.tabId, params?.paneId),
  });

  catalogue.register({
    name: 'browser.get-matched-styles',
    description: 'Retrieve low-level Chromium CDP CSS.getMatchedStylesForNode response containing matched CSS rules and stylesheet IDs',
    risk: 'read',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: true, lane: 'short-passive' }),
    inputSchema: {
      type: 'object',
      properties: {
        nodeId: { type: 'number', description: 'CDP DOM Node ID if already known' },
        selector: { type: 'string', description: 'CSS selector of the element' },
        ref: { type: 'string', description: 'Semantic reference of the element (@e1..@eN)' },
        tabId: { type: 'string', description: 'Optional target tab ID' },
        paneId: { type: 'string', enum: ['desktop', 'mobile'], description: 'Optional split-pane ID' },
      },
    },
    execute: (params: { nodeId?: number; selector?: string; ref?: string; tabId?: string; paneId?: 'desktop' | 'mobile' }, context) =>
      browser.getMatchedStylesForNode(context.browserTarget as BrowserTarget, params, params?.tabId, params?.paneId),
  });

  catalogue.register({
    name: 'anti.inspect.cdp_matched_styles',
    description: 'Alias for browser.get-matched-styles',
    risk: 'read',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: true, lane: 'short-passive' }),
    inputSchema: {
      type: 'object',
      properties: {
        nodeId: { type: 'number', description: 'CDP DOM Node ID if already known' },
        selector: { type: 'string', description: 'CSS selector of the element' },
        ref: { type: 'string', description: 'Semantic reference of the element (@e1..@eN)' },
        tabId: { type: 'string', description: 'Optional target tab ID' },
        paneId: { type: 'string', enum: ['desktop', 'mobile'], description: 'Optional split-pane ID' },
      },
    },
    execute: (params: { nodeId?: number; selector?: string; ref?: string; tabId?: string; paneId?: 'desktop' | 'mobile' }, context) =>
      browser.getMatchedStylesForNode(context.browserTarget as BrowserTarget, params, params?.tabId, params?.paneId),
  });

  catalogue.register({
    name: 'anti.theme.resolve_element',
    description: 'Map rendered DOM element to local theme Liquid source template/snippet files with tri-state evidence and 2-signal confidence verification',
    risk: 'read',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: true, lane: 'short-passive' }),
    inputSchema: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'CSS selector of the target element' },
        ref: { type: 'string', description: 'Semantic reference of the target element (@e1..@eN)' },
        workspaceRoot: { type: 'string', description: 'Optional local theme workspace directory' },
        tabId: { type: 'string', description: 'Optional target tab ID' },
        paneId: { type: 'string', enum: ['desktop', 'mobile'], description: 'Optional split-pane ID' },
      },
    },
    execute: async (params: { selector?: string; ref?: string; workspaceRoot?: string; tabId?: string; paneId?: 'desktop' | 'mobile' }, context) => {
      let root = params.workspaceRoot;
      if (!root) {
        const candidate = getWorkspaceRoot ? resolveCallerWorkspaceRoot(catalogue, context, getWorkspaceRoot) : process.cwd();
        if (!candidate || candidate.includes('.antifan-data')) {
          const cwd = process.cwd();
          if (fs.existsSync(path.join(cwd, 'layout', 'theme.liquid')) || fs.existsSync(path.join(cwd, 'templates')) || fs.existsSync(path.join(cwd, 'sections'))) {
            root = cwd;
          } else {
            root = candidate;
          }
        } else {
          root = candidate;
        }
      }
      let classes: string[] = [];
      const attributes: Record<string, string> = {};
      const commentHints: string[] = [];
      const rawRef = typeof params.ref === 'string' ? params.ref.trim() : '';
      const rawSelector = typeof params.selector === 'string' ? params.selector.trim() : '';
      if (!rawRef && !rawSelector) {
        throw new CapabilityError('INVALID_ARGUMENT', 'anti.theme.resolve_element needs a selector or a snapshot ref (@eN) naming the element to map');
      }
      const normalizedRef = rawRef ? (rawRef.startsWith('@') ? rawRef : `@${rawRef}`) : '';
      // Snapshots mint refs as "@e" + an integer; anything else would be spliced into an
      // attribute selector and could match an unrelated element.
      if (normalizedRef && !/^@e\d+$/.test(normalizedRef)) {
        throw new CapabilityError('INVALID_ARGUMENT', `ref "${rawRef}" is not a snapshot ref (expected @eN, e.g. @e12)`);
      }
      // anti.inspect.snapshot keeps refs in the semantic registry (traversal path + fingerprint),
      // not on the DOM, so the page script walks the descriptor's path. The registry's
      // REF_STALE / REF_NOT_FOUND propagate; a host without a registry falls back to refs
      // stamped as data-antifan-ref="@eN" by the legacy snapshot.
      const descriptor = normalizedRef
        ? browser.semanticRefDescriptor(context.browserTarget as BrowserTarget, normalizedRef, params?.tabId, params?.paneId)
        : null;

      let elementMissing = false;
      try {
        const inspectScript = `(() => {
          const el = ${buildRefLookupExpression(descriptor ? { path: descriptor.path, tag: descriptor.fingerprint?.tag || null, id: descriptor.fingerprint?.id || descriptor.id || null } : null, normalizedRef, rawSelector)};
          if (!el) return null;
          const cls = typeof el.className === 'string' ? el.className.split(/\\s+/).filter(Boolean) : [];
          const attrs = {};
          for (let i = 0; i < el.attributes.length; i++) {
            const a = el.attributes[i];
            if (a.name.startsWith('data-') || a.name === 'id' || a.name === 'class') {
              attrs[a.name] = a.value;
            }
          }
          return { classes: cls, attributes: attrs, tagName: el.tagName.toLowerCase() };
        })()`;
        const raw = await browser.eval(context.browserTarget as BrowserTarget, inspectScript, params?.tabId, params?.paneId);
        if (raw === null) {
          elementMissing = true;
        } else if (raw && typeof raw === 'object') {
          const typedRaw = raw as { classes?: string[]; attributes?: Record<string, string> };
          if (Array.isArray(typedRaw.classes)) classes = typedRaw.classes;
          if (typedRaw.attributes) Object.assign(attributes, typedRaw.attributes);
        }
      } catch {}
      // A definitive miss must not degrade into a confident-looking mapping built from no evidence.
      if (elementMissing) {
        throw normalizedRef
          ? new CapabilityError('REF_NOT_FOUND', `No live element matches ref ${normalizedRef}${rawSelector ? ` and selector "${rawSelector}" matched nothing` : ''}; take a fresh anti.inspect.snapshot`)
          : new CapabilityError('SELECTOR_NOT_FOUND', `Selector "${rawSelector}" matched no element on the bound tab`);
      }

      return ThemeSourceMapper.mapElementToSource(root, {
        classes,
        attributes,
        commentHints,
      });
    },
  });

  catalogue.register({
    name: 'anti.inspect.matched_styles',
    description: 'Retrieve causality-aware CSS matched rules categorized into ACTIVE vs OVERRIDDEN with specificity calculation and Tiered DoD (PASS vs STRONG PASS)',
    risk: 'read',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: true, lane: 'short-passive' }),
    inputSchema: {
      type: 'object',
      properties: {
        nodeId: { type: 'number', description: 'CDP DOM Node ID if already known' },
        selector: { type: 'string', description: 'CSS selector of the target element' },
        ref: { type: 'string', description: 'Semantic reference of the target element (@e1..@eN)' },
        tabId: { type: 'string', description: 'Optional target tab ID' },
        paneId: { type: 'string', enum: ['desktop', 'mobile'], description: 'Optional split-pane ID' },
        stylesheetUrlMap: { type: 'object', description: 'Optional mapping of styleSheetId to source URL' },
      },
    },
    execute: async (params: { nodeId?: number; selector?: string; ref?: string; tabId?: string; paneId?: 'desktop' | 'mobile'; stylesheetUrlMap?: Record<string, string> }, context) => {
      const rawCdp = await browser.getMatchedStylesForNode(context.browserTarget as BrowserTarget, params, params?.tabId, params?.paneId);
      return CssCascadeAnalyzer.analyze(rawCdp, params?.stylesheetUrlMap);
    },
  });

  catalogue.register({
    name: 'anti.inspect.responsive_matrix',
    description: `Probe ${DEFAULT_SWEEP_BREAKPOINTS.length} standard responsive breakpoints (${SWEEP_WIDTHS_LABEL}px) in one atomic call, disambiguating documentOverflowX from targetOverflowX`,
    risk: 'read',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'Optional CSS selector of the component to measure across breakpoints' },
        tabId: { type: 'string', description: 'Optional target tab ID' },
        customBreakpoints: {
          type: 'array',
          items: { type: 'object' },
          description: 'Optional custom breakpoints ({ id, name, width, height, mobile, deviceScaleFactor })',
        },
        viewports: VIEWPORTS_SCHEMA,
      },
    },
    execute: async (
      params: {
        selector?: string;
        tabId?: string;
        viewports?: unknown;
        customBreakpoints?: Array<{
          id?: string;
          name?: string;
          width?: number;
          height?: number;
          mobile?: boolean;
          deviceScaleFactor?: number;
        }>;
      },
      context
    ) => {
      let normalizedCustomBreakpoints: ResponsiveBreakpointOption[] | undefined;
      const viewports = parseViewportsParam(params.viewports, 'anti.inspect.responsive_matrix');
      if (Array.isArray(params.customBreakpoints) && params.customBreakpoints.length > 0) {
        const seenIds: Record<string, true> = Object.create(null);
        normalizedCustomBreakpoints = params.customBreakpoints.map((bp, idx) => {
          if (
            !bp ||
            typeof bp !== 'object' ||
            typeof bp.width !== 'number' ||
            !Number.isFinite(bp.width) ||
            bp.width < 240 ||
            bp.width > 3840
          ) {
            const badWidth = bp && typeof bp === 'object' && 'width' in bp ? String(bp.width) : 'undefined';
            throw new CapabilityError(
              'INVALID_ARGUMENT',
              `customBreakpoints width ${badWidth} is out of range; expected a finite width between 240 and 3840`
            );
          }
          const width = Math.round(bp.width);
          const height =
            typeof bp.height === 'number' && Number.isFinite(bp.height) && bp.height >= 240 && bp.height <= 3840
              ? Math.round(bp.height)
              : width < 768
                ? 667
                : width < 1024
                  ? 1024
                  : width < 1440
                    ? 768
                    : 900;
          const mobile = typeof bp.mobile === 'boolean' ? bp.mobile : width < 768;
          const deviceScaleFactor =
            typeof bp.deviceScaleFactor === 'number' && Number.isFinite(bp.deviceScaleFactor) && bp.deviceScaleFactor > 0
              ? bp.deviceScaleFactor
              : width <= 1024
                ? 2
                : 1;
          const baseId = typeof bp.id === 'string' && bp.id.trim().length > 0 ? bp.id.trim() : `bp-${width}`;
          const modeTag = mobile ? 'mobile' : 'desktop';
          let id = baseId;
          if (seenIds[id]) {
            id = `${baseId}-${modeTag}`;
          }
          let suffix = idx + 1;
          while (seenIds[id]) {
            id = `${baseId}-${modeTag}-${suffix}`;
            suffix += 1;
          }
          seenIds[id] = true;
          return {
            id,
            name: typeof bp.name === 'string' && bp.name.trim().length > 0 ? bp.name.trim() : `${width}px`,
            width,
            height,
            mobile,
            deviceScaleFactor,
          };
        });
      }
      // Only the declared inputs go through: `perWidthScript` runs in the page and is not a caller option.
      const rawRes = await browser.responsiveCheck(
        {
          selector: params.selector,
          tabId: params.tabId,
          ...(normalizedCustomBreakpoints ? { customBreakpoints: normalizedCustomBreakpoints } : {}),
          ...(viewports ? { viewports } : {}),
        },
        context.browserTarget as BrowserTarget
      );
      const typedRaw = (rawRes && typeof rawRes === 'object') ? (rawRes as Record<string, unknown>) : {};
      const isOk = typedRaw.ok !== false;
      const breakpoints = (typedRaw.breakpoints && typeof typedRaw.breakpoints === 'object')
        ? (typedRaw.breakpoints as Record<string, Record<string, unknown>>)
        : {};
      const bpEntries = Object.values(breakpoints);
      const expectedCount = normalizedCustomBreakpoints ? normalizedCustomBreakpoints.length : DEFAULT_SWEEP_BREAKPOINTS.length + (viewports?.length ?? 0);

      const hasDocOverflow = bpEntries.some((b) => b.documentOverflowX === true || b.hasHorizontalOverflow === true);
      const hasTargetOverflow = bpEntries.some((b) => b.targetOverflowX === true);
      const allMeasured = isOk
        && bpEntries.length >= expectedCount
        && bpEntries.every((b) => b.emulationApplied !== false
          && (typeof b.documentOverflowX === 'boolean' || typeof b.hasHorizontalOverflow === 'boolean'));

      return createThemeEvidenceEnvelope({
        success: isOk,
        evidenceQuality: allMeasured ? 'HIGH' : 'LOW',
        data: rawRes,
        signals: {
          hasDocOverflow,
          hasTargetOverflow,
          allBreakpointsTested: allMeasured,
        },
      });
    },
  });

  catalogue.register({
    name: 'browser.style_override',
    description: 'Safely inject, update, remove, or clear temporary CSS overrides in page for non-destructive layout/style testing',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'idempotent-write', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: {
      type: 'object',
      properties: {
        css: { type: 'string', description: 'CSS rules to inject or update' },
        scopeId: { type: 'string', description: 'Scope identifier for this override (default: "default")' },
        action: { type: 'string', enum: ['apply', 'remove', 'clear'], description: 'Action: apply, remove, or clear' },
        tabId: { type: 'string', description: 'Optional tab ID' },
        paneId: { type: 'string', enum: ['desktop', 'mobile'], description: 'Optional split review pane' },
      },
    },
    execute: (params: { css?: string; scopeId?: string; action?: 'apply' | 'remove' | 'clear'; tabId?: string; paneId?: 'desktop' | 'mobile' }, context) =>
      browser.styleOverride(context.browserTarget as BrowserTarget, params, params?.tabId, params?.paneId),
  });

  catalogue.register({
    name: 'anti.browser.style_override',
    description: 'Alias for browser.style_override',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'idempotent-write', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: {
      type: 'object',
      properties: {
        css: { type: 'string', description: 'CSS rules to inject or update' },
        scopeId: { type: 'string', description: 'Scope identifier for this override (default: "default")' },
        action: { type: 'string', enum: ['apply', 'remove', 'clear'], description: 'Action: apply, remove, or clear' },
        tabId: { type: 'string', description: 'Optional tab ID' },
        paneId: { type: 'string', enum: ['desktop', 'mobile'], description: 'Optional split review pane' },
      },
    },
    execute: (params: { css?: string; scopeId?: string; action?: 'apply' | 'remove' | 'clear'; tabId?: string; paneId?: 'desktop' | 'mobile' }, context) =>
      browser.styleOverride(context.browserTarget as BrowserTarget, params, params?.tabId, params?.paneId),
  });

  catalogue.register({
    name: 'anti.theme.preview_css',
    description: 'Alias for browser.style_override',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'idempotent-write', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: {
      type: 'object',
      properties: {
        css: { type: 'string', description: 'CSS rules to inject or update' },
        scopeId: { type: 'string', description: 'Scope identifier for this override (default: "default")' },
        action: { type: 'string', enum: ['apply', 'remove', 'clear'], description: 'Action: apply, remove, or clear' },
        tabId: { type: 'string', description: 'Optional tab ID' },
        paneId: { type: 'string', enum: ['desktop', 'mobile'], description: 'Optional split review pane' },
      },
    },
    execute: (params: { css?: string; scopeId?: string; action?: 'apply' | 'remove' | 'clear'; tabId?: string; paneId?: 'desktop' | 'mobile' }, context) =>
      browser.styleOverride(context.browserTarget as BrowserTarget, params, params?.tabId, params?.paneId),
  });

  catalogue.register({
    name: 'browser.inspect_region',
    description: 'Inspect spatial region bounds, collecting intersecting visible DOM elements with coordinates and z-index',
    risk: 'read',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: true, lane: 'short-passive' }),
    inputSchema: {
      type: 'object',
      properties: {
        x: { type: 'number' },
        y: { type: 'number' },
        width: { type: 'number' },
        height: { type: 'number' },
        selector: { type: 'string' },
        ref: { type: 'string' },
        tabId: { type: 'string' },
        paneId: { type: 'string', enum: ['desktop', 'mobile'] },
      },
    },
    execute: (params: { x?: number; y?: number; width?: number; height?: number; selector?: string; ref?: string; tabId?: string; paneId?: 'desktop' | 'mobile' }, context) =>
      browser.inspectRegion(context.browserTarget as BrowserTarget, params, params?.tabId, params?.paneId),
  });

  catalogue.register({
    name: 'anti.inspect.region',
    description: 'Alias for browser.inspect_region',
    risk: 'read',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: true, lane: 'short-passive' }),
    inputSchema: {
      type: 'object',
      properties: {
        x: { type: 'number' },
        y: { type: 'number' },
        width: { type: 'number' },
        height: { type: 'number' },
        selector: { type: 'string' },
        ref: { type: 'string' },
        tabId: { type: 'string' },
        paneId: { type: 'string', enum: ['desktop', 'mobile'] },
      },
    },
    execute: (params: { x?: number; y?: number; width?: number; height?: number; selector?: string; ref?: string; tabId?: string; paneId?: 'desktop' | 'mobile' }, context) =>
      browser.inspectRegion(context.browserTarget as BrowserTarget, params, params?.tabId, params?.paneId),
  });

  catalogue.register({
    name: 'browser.trace_interaction',
    description: 'Trace an interactive action (click, hover, focus, type, scroll) capturing pre/post DOM changes, style deltas, and layout shifts',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'interactive-effect', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['click', 'hover', 'focus', 'type', 'scroll'] },
        selector: { type: 'string' },
        ref: { type: 'string' },
        text: { type: 'string' },
        deltaY: { type: 'number' },
        settleMs: { type: 'number' },
        tabId: { type: 'string' },
        paneId: { type: 'string', enum: ['desktop', 'mobile'] },
        motionSpec: { type: 'object', description: 'Expected motion specification (duration, easing, properties, amplitude)' },
      },
      required: ['action'],
    },
    execute: (params: { action: 'click' | 'hover' | 'focus' | 'type' | 'scroll'; selector?: string; ref?: string; text?: string; deltaY?: number; settleMs?: number; tabId?: string; paneId?: 'desktop' | 'mobile'; motionSpec?: any }, context) =>
      browser.traceInteraction(context.browserTarget as BrowserTarget, context.runId || 'run-default', context.attemptId || 'att-default', params, params?.tabId, params?.paneId, context.signal),
  });

  catalogue.register({
    name: 'anti.trace.interaction',
    description: 'Alias for browser.trace_interaction',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'interactive-effect', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['click', 'hover', 'focus', 'type', 'scroll'] },
        selector: { type: 'string' },
        ref: { type: 'string' },
        text: { type: 'string' },
        deltaY: { type: 'number' },
        settleMs: { type: 'number' },
        tabId: { type: 'string' },
        paneId: { type: 'string', enum: ['desktop', 'mobile'] },
        motionSpec: { type: 'object', description: 'Expected motion specification (duration, easing, properties, amplitude)' },
      },
      required: ['action'],
    },
    execute: (params: { action: 'click' | 'hover' | 'focus' | 'type' | 'scroll'; selector?: string; ref?: string; text?: string; deltaY?: number; settleMs?: number; tabId?: string; paneId?: 'desktop' | 'mobile'; motionSpec?: any }, context) =>
      browser.traceInteraction(context.browserTarget as BrowserTarget, context.runId || 'run-default', context.attemptId || 'att-default', params, params?.tabId, params?.paneId, context.signal),
  });
  catalogue.register({
    name: 'browser.visual_compare',
    description: 'Compare current viewport or tab against baseline screenshot with pixel-level diffing, element selection, dynamic masking, and configurable tolerance',
    risk: 'read',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({
      effect: 'read',
      risk: 'read',
      requiresBrowserTarget: true,
      lane: 'short-passive',
      timeoutMs: VISUAL_COMPARE_EXECUTION_BUDGET_MS + VISUAL_COMPARE_CANCELLATION_ACK_MS,
      cancellationAckTimeoutMs: VISUAL_COMPARE_CANCELLATION_ACK_MS,
    }),
    inputSchema: {
      type: 'object',
      properties: {
        baselineScreenshotRef: { type: 'string' },
        baselineRef: { type: 'string', description: 'Promoted baseline authority reference ID (Phase 6)' },
        comparisonTabId: { type: 'string' },
        tolerance: { type: 'number' },
        selector: { type: 'string' },
        clipRect: {
          type: 'object',
          properties: {
            x: { type: 'number' },
            y: { type: 'number' },
            width: { type: 'number' },
            height: { type: 'number' },
          },
        },
        maskSelectors: {
          type: 'array',
          items: { type: 'string' },
        },
        maskOptionalSelectors: {
          type: 'array',
          items: { type: 'string' },
          description: 'Additive: selectors that MAY match zero elements without failing the compare',
        },
        ignoreSelectors: { type: 'array', items: { type: 'string' } },
        freezeMedia: { type: 'boolean' },
        isolateTrackers: { type: 'boolean' },
        normalizeScroll: { type: 'boolean' },
        tabId: { type: 'string' },
        paneId: { type: 'string', enum: ['desktop', 'mobile'] },
        fullPage: { type: 'boolean', description: 'Capture entire document scroll height for full-page visual comparison' },
        useDefaultWidgetMasks: { type: 'boolean', description: 'Apply the implicit optional mask set (DEFAULT_STOREFRONT_WIDGETS plus iframe[id]). Default true; final fidelity runs pass false so generic selectors cannot hide first-party content' },
        leaseToken: { type: 'string', description: 'Evidence-run artifact lease token from artifact.preflight; required while the run holds an exclusive lease' },
        trackedSelectors: {
          type: 'array',
          items: { type: 'string' },
          description: 'Explicit list of component selectors to track for structural parity and cardinality authority',
        },
        heightTolerance: { type: 'number', description: 'Maximum acceptable height delta ratio (0.0 to 1.0) before triggering STRUCTURAL_TRUNCATION_DETECTED. Default 0.10' },
        allowHeightDrift: { type: 'boolean', description: 'When true, bypasses the hard STRUCTURAL_TRUNCATION failure gate and proceeds to section/pixel diff evaluation' },
        maxGeometryDeltaPx: { type: 'number', description: 'Maximum acceptable structural component geometry shift in pixels. On responsive mobile/tablet, defaults to 16px when pixel diff matches' },
        expectedUrl: { type: 'string', description: 'Expected route URL for target side. Load-bearing for a verdict: the route gate is fail-closed, so when no side declares an expectation the compare settles INCONCLUSIVE (URL_EXPECTATION_MISSING) instead of returning PASS/FAIL, and retrying without this parameter reproduces the identical refusal' },
        expectedTargetUrl: { type: 'string', description: 'Expected route URL for target side. Load-bearing for a verdict: the route gate is fail-closed, so when no side declares an expectation the compare settles INCONCLUSIVE (URL_EXPECTATION_MISSING) instead of returning PASS/FAIL, and retrying without this parameter reproduces the identical refusal' },
        expectedBaselineUrl: { type: 'string', description: 'Expected route URL for baseline side. Load-bearing for a verdict when comparing against a live comparison tab: the route gate is fail-closed, so omitting it settles the compare INCONCLUSIVE (URL_EXPECTATION_MISSING) instead of returning PASS/FAIL' },
      },
    },
    execute: (params: VisualCompareCallParams, context) => compareAndMintReceipt(browser, params, context),
  });

  catalogue.register({
    name: 'anti.visual.compare',
    description: 'Alias for browser.visual_compare with element selection, dynamic masking, and subpixel stabilization',
    risk: 'read',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({
      effect: 'read',
      risk: 'read',
      requiresBrowserTarget: true,
      lane: 'short-passive',
      timeoutMs: VISUAL_COMPARE_EXECUTION_BUDGET_MS + VISUAL_COMPARE_CANCELLATION_ACK_MS,
      cancellationAckTimeoutMs: VISUAL_COMPARE_CANCELLATION_ACK_MS,
    }),
    inputSchema: {
      type: 'object',
      properties: {
        baselineScreenshotRef: { type: 'string' },
        baselineRef: { type: 'string', description: 'Promoted baseline authority reference ID (Phase 6)' },
        comparisonTabId: { type: 'string' },
        tolerance: { type: 'number' },
        selector: { type: 'string' },
        clipRect: {
          type: 'object',
          properties: {
            x: { type: 'number' },
            y: { type: 'number' },
            width: { type: 'number' },
            height: { type: 'number' },
          },
        },
        maskSelectors: {
          type: 'array',
          items: { type: 'string' },
        },
        maskOptionalSelectors: {
          type: 'array',
          items: { type: 'string' },
          description: 'Additive: selectors that MAY match zero elements without failing the compare',
        },
        ignoreSelectors: { type: 'array', items: { type: 'string' } },
        freezeMedia: { type: 'boolean' },
        isolateTrackers: { type: 'boolean' },
        normalizeScroll: { type: 'boolean' },
        tabId: { type: 'string' },
        paneId: { type: 'string', enum: ['desktop', 'mobile'] },
        fullPage: { type: 'boolean', description: 'Capture entire document scroll height for full-page visual comparison' },
        useDefaultWidgetMasks: { type: 'boolean', description: 'Apply the implicit optional mask set (DEFAULT_STOREFRONT_WIDGETS plus iframe[id]). Default true; final fidelity runs pass false so generic selectors cannot hide first-party content' },
        leaseToken: { type: 'string', description: 'Evidence-run artifact lease token from artifact.preflight; required while the run holds an exclusive lease' },
        trackedSelectors: {
          type: 'array',
          items: { type: 'string' },
          description: 'Explicit list of component selectors to track for structural parity and cardinality authority',
        },
        heightTolerance: { type: 'number', description: 'Maximum acceptable height delta ratio (0.0 to 1.0) before triggering STRUCTURAL_TRUNCATION_DETECTED. Default 0.10' },
        allowHeightDrift: { type: 'boolean', description: 'When true, bypasses the hard STRUCTURAL_TRUNCATION failure gate and proceeds to section/pixel diff evaluation' },
        maxGeometryDeltaPx: { type: 'number', description: 'Maximum acceptable structural component geometry shift in pixels. On responsive mobile/tablet, defaults to 16px when pixel diff matches' },
        expectedUrl: { type: 'string', description: 'Expected route URL for target side. Load-bearing for a verdict: the route gate is fail-closed, so when no side declares an expectation the compare settles INCONCLUSIVE (URL_EXPECTATION_MISSING) instead of returning PASS/FAIL, and retrying without this parameter reproduces the identical refusal' },
        expectedTargetUrl: { type: 'string', description: 'Expected route URL for target side. Load-bearing for a verdict: the route gate is fail-closed, so when no side declares an expectation the compare settles INCONCLUSIVE (URL_EXPECTATION_MISSING) instead of returning PASS/FAIL, and retrying without this parameter reproduces the identical refusal' },
        expectedBaselineUrl: { type: 'string', description: 'Expected route URL for baseline side. Load-bearing for a verdict when comparing against a live comparison tab: the route gate is fail-closed, so omitting it settles the compare INCONCLUSIVE (URL_EXPECTATION_MISSING) instead of returning PASS/FAIL' },
      },
    },
    execute: (params: VisualCompareCallParams, context) => compareAndMintReceipt(browser, params, context),
  });
  catalogue.register({
    name: 'browser.promote-baseline',
    description: 'Canonically capture the current tab (or specified tabId) via CDP, stage screenshot artifact, and promote to an authoritative, immutable visual baseline reference (Phase 6, V-22)',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'idempotent-write', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Tab ID to capture and promote (defaults to bound tab)' },
        paneId: { type: 'string', enum: ['desktop', 'mobile'] },
        fullPage: { type: 'boolean', description: 'Capture the entire document as the promoted baseline; clipRect takes precedence when provided' },
        clipRect: {
          type: 'object',
          properties: {
            x: { type: 'number' },
            y: { type: 'number' },
            width: { type: 'number' },
            height: { type: 'number' },
          },
        },
        materializeDataSrc: { type: 'boolean', description: 'Swap data-src/data-srcset into live sources before capture so custom lazy loaders (e.g. Pancake) promote in one call; mutates the page — opt-in only' },
      },
    },
    execute: (params: { tabId?: string; paneId?: 'desktop' | 'mobile'; fullPage?: boolean; clipRect?: { x: number; y: number; width: number; height: number }; materializeDataSrc?: boolean }, context) => {
      return browser.promoteBaseline(context, params);
    },
  });

  catalogue.register({
    name: 'anti.visual.promote_baseline',
    description: 'Canonically capture the current tab (or specified tabId) via CDP, stage screenshot artifact, and promote to an authoritative, immutable visual baseline reference (Phase 6, V-22)',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'idempotent-write', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Tab ID to capture and promote (defaults to bound tab)' },
        paneId: { type: 'string', enum: ['desktop', 'mobile'] },
        fullPage: { type: 'boolean', description: 'Capture the entire document as the promoted baseline; clipRect takes precedence when provided' },
        clipRect: {
          type: 'object',
          properties: {
            x: { type: 'number' },
            y: { type: 'number' },
            width: { type: 'number' },
            height: { type: 'number' },
          },
        },
        materializeDataSrc: { type: 'boolean', description: 'Swap data-src/data-srcset into live sources before capture so custom lazy loaders (e.g. Pancake) promote in one call; mutates the page — opt-in only' },
      },
    },
    execute: (params: { tabId?: string; paneId?: 'desktop' | 'mobile'; fullPage?: boolean; clipRect?: { x: number; y: number; width: number; height: number }; materializeDataSrc?: boolean }, context) => {
      return browser.promoteBaseline(context, params);
    },
  });

  // ─── Semantic Sensory & Parity Capabilities ───
  catalogue.register({
    name: 'anti.media.freeze',
    description: 'Pause visual media and CSS animations without suspending application requestAnimationFrame scheduling; optional slider normalization is restored on unfreeze',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'interactive-effect', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: {
      type: 'object',
      properties: {
        freeze: { type: 'boolean', description: 'True to freeze media and pause animations; false to resume' },
        normalizeSliders: { type: 'boolean', description: 'Explicit opt-in to normalize sliders/carousels (defaults to false to preserve storefront layout)' },
        tabId: { type: 'string' },
        paneId: { type: 'string', enum: ['desktop', 'mobile'] },
      },
    },
    execute: (params: { freeze?: boolean; normalizeSliders?: boolean; tabId?: string; paneId?: 'desktop' | 'mobile' }, context) =>
      browser.freezeMedia(context.browserTarget as BrowserTarget, params, params?.tabId, params?.paneId),
  });
  catalogue.register({
    name: 'browser.media-freeze',
    description: 'Alias for anti.media.freeze',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'interactive-effect', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: {
      type: 'object',
      properties: {
        freeze: { type: 'boolean' },
        normalizeSliders: { type: 'boolean', description: 'Explicit opt-in to normalize sliders/carousels (defaults to false to preserve storefront layout)' },
        tabId: { type: 'string' },
        paneId: { type: 'string', enum: ['desktop', 'mobile'] },
      },
    },
    execute: (params: { freeze?: boolean; normalizeSliders?: boolean; tabId?: string; paneId?: 'desktop' | 'mobile' }, context) =>
      browser.freezeMedia(context.browserTarget as BrowserTarget, params, params?.tabId, params?.paneId),
  });
  catalogue.register({
    name: 'anti.inspect.page_inventory',
    description: 'Scan entire physical page structure from y=0 to scrollHeight, returning list of all sections, coordinates, heights, and layout groups (chống sót header/footer/newsletter). Refuses a tab with no laid-out surface unless allowDegradedSurface is set.',
    risk: 'read',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: true, lane: 'short-passive' }),
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string' },
        paneId: { type: 'string', enum: ['desktop', 'mobile'] },
        allowDegradedSurface: { type: 'boolean', description: 'Run even when the tab reports a 0x0 surface (diagnostic escape hatch; the page is not laid out, so every measured height is 0)' },
      },
    },
    execute: (params: { tabId?: string; paneId?: 'desktop' | 'mobile'; allowDegradedSurface?: boolean }, context) =>
      browser.pageInventory(context.browserTarget as BrowserTarget, params, params?.tabId, params?.paneId),
  });
  catalogue.register({
    name: 'anti.layout.compare_candidates',
    description: 'Compare 1-5 CSS candidates for one section beside the current design (baseline) at up to 3 widths, sequentially in the bound tab: apply CSS in memory, settle, capture the section, measure, remove. Returns per-width section captures and one contact sheet per width (columns left-to-right: baseline, then candidates in order; colour bar per column), deterministic breaks that disqualify (page overflow, section spill, clipped text, overlapping text) and penalties (contrast, tap targets, type-scale sprawl, misaligned edges, off-grid gaps), a ranking and a recommendation. Nothing is written to theme files; the stylesheet is removed and the viewport restored on every exit path.',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'interactive-effect', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate', timeoutMs: 120_000 }),
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string' },
        paneId: { type: 'string', enum: ['desktop', 'mobile'] },
        scopeSelector: { type: 'string', description: 'CSS selector of the section being redesigned' },
        candidates: {
          type: 'array',
          description: '1-5 candidates; css is injected after the theme stylesheets, so it overrides them',
          items: {
            type: 'object',
            properties: { id: { type: 'string' }, label: { type: 'string' }, css: { type: 'string' } },
            required: ['id', 'css'],
          },
        },
        breakpoints: { type: 'array', items: { type: 'number' }, description: 'CSS widths, at most 3 (default [375, 1440])' },
        settleMs: { type: 'number', description: 'Wait after applying each candidate (default 350, 100-2000)' },
        includeBaseline: { type: 'boolean', description: 'Include the current design as the first column (default true)' },
      },
      required: ['scopeSelector', 'candidates'],
    },
    execute: (params: Record<string, unknown>, context) =>
      browser.compareCandidates(
        context.browserTarget as BrowserTarget,
        params as unknown as Parameters<BrowserControlPort['compareCandidates']>[1],
        { runId: context.runId || 'run-unbound', attemptId: context.attemptId || 'attempt-unbound', signal: context.signal }
      ),
  });
  catalogue.register({
    name: 'anti.qa.state_matrix',
    description: 'Drive overlays (cart/menu/filter drawers, modals, quickview, dropdowns, mega menus) through OPEN -> MEASURE -> CLOSE with trusted CDP input. Open: visible, opacity >= 0.95, pointer-events, minimum size, inside viewport, not clipped/occluded, no content spill, scroll lock + focus inside + close control (dialogs), plus contrast/tap and image-frame grading inside the panel. Close: Escape, close control and backdrop each from a fresh open, then scroll lock released and focus returned. Failure codes include MODAL_UNSTYLED (critical for drawers/modals: UA-default fonts, buttons, links, tables or zero panel padding), IMAGE_LOW_RES (critical: an image in the open panel is upscaled >= 1.75x past its file pixels at the page devicePixelRatio) and CLOSE_ESCAPE_UNMEASURED (warning: the page was unfocused or the key was not delivered, so Escape was not graded). Safe mode always on: anchor navigation and form submits are blocked; add-to-cart/submit/checkout/foreign-origin controls are never triggers. Auto-discovers triggers or takes explicit {selector, panelSelector?, closeSelector?, kind?}.',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'interactive-effect', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate', timeoutMs: 120_000 }),
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string' },
        paneId: { type: 'string', enum: ['desktop', 'mobile'] },
        triggers: {
          type: 'array',
          description: 'Explicit overlays to exercise; omit to auto-discover from aria-controls / aria-haspopup / data-*-open / data-action="open-*"',
          items: {
            type: 'object',
            properties: {
              selector: { type: 'string' },
              panelSelector: { type: 'string' },
              closeSelector: { type: 'string' },
              kind: { type: 'string', enum: ['drawer', 'modal', 'dropdown', 'megamenu'] },
            },
            required: ['selector'],
          },
        },
        maxTriggers: { type: 'number', description: 'Overlays to exercise (default 8, max 12)' },
        settleMs: { type: 'number', description: 'Wait after each open/close input (default 450, 100-2000)' },
        closeMethods: { type: 'array', items: { type: 'string', enum: ['escape', 'close-button', 'backdrop'] } },
        gradeVisualQuality: { type: 'boolean', description: 'Grade contrast and tap targets inside each open panel (default true)' },
        autoPopulate: { type: 'string', enum: ['pdp'], description: 'pdp: also open size-guide / quick-view / share / review openers' },
      },
    },
    execute: (params: Record<string, unknown>, context) =>
      browser.stateMatrix(context.browserTarget as BrowserTarget, params as Parameters<BrowserControlPort['stateMatrix']>[1], context.signal),
  });
  catalogue.register({
    name: 'anti.qa.visual_quality',
    description: 'Measure WCAG AA text contrast (text over images/gradients reported as indeterminate), mobile tap targets (<24px WCAG 2.2 minimum, pseudo-element hit area included; inline links exempt) and floating widgets or transparent fixed layers covering text/controls at page top and page end. A timer-driven popup (toast, pop-sale card) that is still hidden when the scan starts is waited for (timedWidgetWaitMs) and graded once shown; one that never shows is reported in stats.timedWidgets and truncatedReasons, not as clean. Findings are warnings with selector, rect and measured values; scroll position is restored. `imageFrame` adds the image scan: image-crop, image-distorted and image-low-res (file pixels of currentSrc vs the object-fit box x devicePixelRatio capped at 2; warning from 1.33x upscale, critical from 1.75x, with the Haravan CDN size-suffix hint such as _compact -> _large).',
    risk: 'read',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: true, lane: 'short-passive', timeoutMs: 45_000 }),
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string' },
        paneId: { type: 'string', enum: ['desktop', 'mobile'] },
        mobile: { type: 'boolean', description: 'Force mobile tap-target rules on/off (default: viewport width <= 767px)' },
        skipPageEnd: { type: 'boolean', description: 'Check floating widgets only at the current scroll position, so the scan never scrolls' },
        timedWidgetWaitMs: { type: 'number', minimum: 0, maximum: 9000, description: 'Wait this long for a hidden timer-driven popup to show before grading it (default 9000; 0 disables)' },
        scopeSelector: { type: 'string', description: 'Grade contrast and tap targets inside this subtree only (e.g. an open drawer)' },
        allowDegradedSurface: { type: 'boolean', description: 'Run even when the tab reports a 0x0 surface (diagnostic escape hatch)' },
      },
    },
    execute: (params: { tabId?: string; paneId?: 'desktop' | 'mobile'; mobile?: boolean; skipPageEnd?: boolean; scopeSelector?: string; timedWidgetWaitMs?: number; allowDegradedSurface?: boolean }, context) =>
      browser.visualQuality(context.browserTarget as BrowserTarget, params),
  });
  catalogue.register({
    name: 'browser.page-inventory',
    description: 'Alias for anti.inspect.page_inventory',
    risk: 'read',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: true, lane: 'short-passive' }),
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string' },
        paneId: { type: 'string', enum: ['desktop', 'mobile'] },
        allowDegradedSurface: { type: 'boolean', description: 'Run even when the tab reports a 0x0 surface (diagnostic escape hatch; the page is not laid out, so every measured height is 0)' },
      },
    },
    execute: (params: { tabId?: string; paneId?: 'desktop' | 'mobile'; allowDegradedSurface?: boolean }, context) =>
      browser.pageInventory(context.browserTarget as BrowserTarget, params, params?.tabId, params?.paneId),
  });

  catalogue.register({
    name: 'anti.inspect.style_diff',
    description: 'Compare computed CSS styles and box-model metrics between elements on two tabs (or two selectors)',
    risk: 'read',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: true, lane: 'short-passive' }),
    inputSchema: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'CSS selector of target element on tab 1' },
        comparisonSelector: { type: 'string', description: 'CSS selector on tab 2 (defaults to selector)' },
        tabId: { type: 'string' },
        comparisonTabId: { type: 'string' },
        properties: { type: 'array', items: { type: 'string' }, description: 'CSS properties to compare' },
      },
      required: ['selector'],
    },
    execute: (params: { selector: string; comparisonSelector?: string; tabId?: string; comparisonTabId?: string; properties?: string[] }, context) =>
      browser.styleDiff(context.browserTarget as BrowserTarget, params),
  });

  catalogue.register({
    name: 'anti.spec.validate_gate',
    description: 'Validate HTML Specification against target page to certify HTML_SPEC_READY status before theme compilation',
    risk: 'read',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: true, lane: 'short-passive' }),
    inputSchema: {
      type: 'object',
      properties: {
        specTabId: { type: 'string', description: 'Actual tab ID of the HTML specification' },
        targetTabId: { type: 'string', description: 'Actual target tab ID (defaults to the bound tab)' },
        tolerance: { type: 'number', description: 'Visual/height tolerance percentage (default 5.0)' },
      },
      required: ['specTabId'],
    },
    execute: (params: { specTabId?: string; targetTabId?: string; tolerance?: number }, context) =>
      browser.validateSpecGate(context.browserTarget as BrowserTarget, params, context.signal),
  });

  // ─── Issue Register & Diagnostics Capabilities ───
  catalogue.register({
    name: 'anti.diagnostics.list_issues',
    description: 'List recorded issues, tool failures, and bypassed bugs from the durable issue register',
    risk: 'read',
    policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: false, lane: 'unbounded' }),
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['OPEN', 'RESOLVED', 'BYPASSED'] },
        severity: { type: 'string', enum: ['P0', 'P1', 'P2', 'P3'] },
        limit: { type: 'number' },
      },
    },
    execute: (params: { status?: string; severity?: string; limit?: number }) => {
      const issues = IssueRegister.getInstance().list(params);
      return { totalCount: issues.length, issues };
    },
  });
  catalogue.register({
    name: 'antifan_list_issues',
    description: 'Alias for anti.diagnostics.list_issues',
    risk: 'read',
    policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: false, lane: 'unbounded' }),
    inputSchema: { type: 'object' },
    execute: (params: { status?: string; severity?: string; limit?: number }) => {
      const issues = IssueRegister.getInstance().list(params);
      return { totalCount: issues.length, issues };
    },
  });

  catalogue.register({
    name: 'anti.diagnostics.record_issue',
    description: 'Record an observed issue, error, or tool failure into the durable issue register',
    risk: 'write',
    policy: makeBrowserPolicy({ effect: 'idempotent-write', risk: 'write', requiresBrowserTarget: false, lane: 'unbounded' }),
    inputSchema: {
      type: 'object',
      properties: {
        toolName: { type: 'string' },
        errorMessage: { type: 'string' },
        severity: { type: 'string', enum: ['P0', 'P1', 'P2', 'P3'] },
        errorCode: { type: 'string' },
        targetUrl: { type: 'string' },
        tabId: { type: 'string' },
        workaroundApplied: { type: 'string' },
        notes: { type: 'string' },
      },
      required: ['toolName', 'errorMessage'],
    },
    execute: (params: { toolName: string; errorMessage: string; severity?: 'P0' | 'P1' | 'P2' | 'P3'; errorCode?: string; targetUrl?: string; tabId?: string; workaroundApplied?: string; notes?: string }) => {
      const recorded = IssueRegister.getInstance().record({
        toolName: params.toolName,
        errorMessage: params.errorMessage,
        severity: params.severity || 'P2',
        errorCode: params.errorCode,
        targetUrl: params.targetUrl,
        tabId: params.tabId,
        workaroundApplied: params.workaroundApplied,
        status: params.workaroundApplied ? 'BYPASSED' : 'OPEN',
        notes: params.notes,
      });
      return { recorded: true, issue: recorded };
    },
  });

  catalogue.register({
    name: 'anti.diagnostics.resolve_issue',
    description: 'Mark an issue in the durable issue register as RESOLVED',
    risk: 'write',
    policy: makeBrowserPolicy({ effect: 'idempotent-write', risk: 'write', requiresBrowserTarget: false, lane: 'unbounded' }),
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        notes: { type: 'string' },
      },
      required: ['id'],
    },
    execute: (params: { id: string; notes?: string }) => {
      const resolved = IssueRegister.getInstance().resolve(params.id, params.notes);
      return { success: resolved };
    },
  });

  // ─── Native Google Sheet Extraction Capability ───
  catalogue.register({
    name: 'anti.sheet.extract',
    description: 'Directly extract row, range, or structured data from Google Sheets in <100ms via authenticated in-tab GViz protocol',
    risk: 'read',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Actual Google Sheets tab ID (defaults to the bound tab)' },
        row: { type: 'number', description: '1-indexed target row number (e.g. 34)' },
        gid: { type: 'string', description: 'Optional sheet GID override' },
      },
    },
    execute: async (params: { tabId?: string; row?: number; gid?: string }, context) => {
      const targetTabId = params.tabId;
      const targetRow = typeof params.row === 'number' && params.row > 0 ? params.row : undefined;
      const script = `(async () => {
        try {
          const url = window.location.href;
          const matchId = url.match(/\\/spreadsheets\\/d\\/([a-zA-Z0-9-_]+)/);
          if (!matchId) return { success: false, error: 'Current tab is not a Google Spreadsheet' };
          const sheetId = matchId[1];
          const explicitGid = ${JSON.stringify(params.gid || '')};
          const matchGid = explicitGid || (url.match(/[#&]gid=([0-9]+)/) || [])[1] || '0';

          // headers=0: without it GViz guesses a header block and joins the first
          // rows' cells into one header row, so row N no longer means sheet row N.
          const gvizUrl = '/spreadsheets/d/' + sheetId + '/gviz/tq?tqx=out:csv&headers=0&gid=' + matchGid;
          const res = await fetch(gvizUrl, { credentials: 'include' });
          if (!res.ok) return { success: false, status: res.status, error: 'GViz request returned HTTP ' + res.status };
          const csv = await res.text();

          function parseCsvRecords(text) {
            const rows = [];
            let row = [];
            let cur = '';
            let inQuotes = false;
            for (let i = 0; i < text.length; i++) {
              const c = text[i];
              if (c === '"') {
                if (inQuotes && text[i + 1] === '"') { cur += '"'; i++; }
                else { inQuotes = !inQuotes; }
              } else if (c === ',' && !inQuotes) {
                row.push(cur.trim());
                cur = '';
              } else if ((c === '\\r' || c === '\\n') && !inQuotes) {
                if (c === '\\r' && text[i + 1] === '\\n') i++;
                row.push(cur.trim());
                cur = '';
                // Blank rows inside the data stay: records[N - 1] is sheet row N.
                rows.push(row);
                row = [];
              } else {
                cur += c;
              }
            }
            if (cur.length > 0 || row.length > 0) {
              row.push(cur.trim());
              rows.push(row);
            }
            while (rows.length > 0 && !rows[rows.length - 1].some((cell) => cell.length > 0)) rows.pop();
            return rows;
          }

          const records = parseCsvRecords(csv);
          const headers = records[0] || [];

          if (${JSON.stringify(targetRow)}) {
            const rowIdx = ${JSON.stringify(targetRow)} - 1;
            if (records.length <= rowIdx) {
              return { success: false, error: 'Row ' + ${JSON.stringify(targetRow)} + ' exceeds total rows (' + records.length + ')' };
            }
            const cells = records[rowIdx];
            const rawRow = cells.join(' | ');
            const mapped = {};
            headers.forEach((h, idx) => {
              mapped[h || ('col_' + (idx + 1))] = cells[idx] || '';
            });
            return {
              success: true,
              sheetId,
              gid: matchGid,
              targetRow: ${JSON.stringify(targetRow)},
              totalRows: records.length,
              headers,
              data: mapped,
              raw: rawRow
            };
          }

          return {
            success: true,
            sheetId,
            gid: matchGid,
            totalRows: records.length,
            headers,
            rowsCount: records.length
          };
        } catch (err) {
          return { success: false, error: err.message };
        }
      })()`;

      return await browser.eval(context.browserTarget as BrowserTarget, script, targetTabId);
    },
  });
  catalogue.register({
    name: 'antifan_sheet_extract',
    description: 'Alias for anti.sheet.extract',
    risk: 'read',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string' },
        row: { type: 'number' },
        gid: { type: 'string' },
      },
    },
    execute: (params: { tabId?: string; row?: number; gid?: string }, context) => {
      const extractCap = catalogue.get('anti.sheet.extract');
      if (!extractCap) throw new CapabilityError('CAPABILITY_NOT_FOUND', 'anti.sheet.extract capability not found');
      return extractCap.execute(params, context);
    },
  });
  catalogue.register({
    name: 'anti.verification.record_claim',
    description: 'Record an agent or user claim into the durable register. All claims enter strictly as UNVERIFIED; callers cannot self-certify or pass forged verdicts.',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'idempotent-write', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: {
      properties: {
        claim: { type: 'string' },
        category: { type: 'string', enum: ['INTERACTION', 'LAYOUT', 'RESPONSIVE', 'CUSTOM', 'VISUAL'] },
        actor: { type: 'string', enum: ['agent', 'user'] },
        tabId: { type: 'string' },
        selector: { type: 'string' },
        expectedHeight: { type: 'number', description: 'Expected full page scroll height in pixels for LAYOUT parity verification' },
        expectedSections: { type: 'number', description: 'Expected number of visual structural sections for LAYOUT parity verification' },
        tolerance: { type: 'number', description: 'Allowed tolerance ratio (e.g. 0.05 for 5%)' },
        proofObligations: {
          type: 'array',
          maxItems: 50,
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              metric: { type: 'string' },
              tolerance: { type: 'number' },
              critical: { type: 'boolean' },
              expected: {},
            },
            required: ['metric'],
          },
        },
        linkedIssueId: { type: 'string' },
      },
      required: ['claim', 'tabId', 'category'],
    },
    execute: async (
      params: {
        claim: string;
        category?: ClaimCategory;
        actor?: 'agent' | 'user';
        tabId: string;
        selector?: string;
        expectedHeight?: number;
        expectedSections?: number;
        tolerance?: number;
        proofObligations?: Array<{ id?: string; metric: string; tolerance?: number; critical?: boolean; expected?: unknown }>;
        linkedIssueId?: string;
      },
      context
    ) => {
      if (!context.browserTarget) {
        throw new CapabilityError('TARGET_MISMATCH', 'Browser target is required to record and baseline a verification claim.');
      }
      if (context.browserTarget.tabId && params.tabId && context.browserTarget.tabId !== params.tabId) {
        throw new CapabilityError('TARGET_MISMATCH', `Claim target tab '${params.tabId}' does not match authorized browser target '${context.browserTarget.tabId}'.`);
      }
      if (!params.claim || !params.claim.trim()) {
        throw new CapabilityError('INVALID_ARGUMENT', 'Claim description cannot be empty.');
      }
      if (!params.tabId || !params.tabId.trim()) {
        throw new CapabilityError('INVALID_ARGUMENT', 'Target tabId is required.');
      }
      if (!params.category || !['INTERACTION', 'LAYOUT', 'RESPONSIVE', 'CUSTOM', 'VISUAL'].includes(params.category)) {
        throw new CapabilityError('INVALID_ARGUMENT', 'Claim category is required and must be one of: INTERACTION, LAYOUT, RESPONSIVE, CUSTOM, VISUAL.');
      }

      const validatedObligations: Array<{ id: string; metric: string; tolerance?: number; critical?: boolean; expected?: unknown }> = [];
      if (Array.isArray(params.proofObligations)) {
        if (params.proofObligations.length > 50) {
          throw new CapabilityError('INVALID_ARGUMENT', 'Exceeded maximum of 50 proof obligations per claim.');
        }
        for (let i = 0; i < params.proofObligations.length; i++) {
          const obl = params.proofObligations[i];
          if (!obl || typeof obl.metric !== 'string' || !obl.metric.trim()) {
            throw new CapabilityError('INVALID_ARGUMENT', `Obligation at index ${i} must have a non-empty metric string.`);
          }
          validatedObligations.push({
            id: obl.id || `obl-${i + 1}`,
            metric: obl.metric.trim(),
            tolerance: typeof obl.tolerance === 'number' ? obl.tolerance : undefined,
            expected: obl.expected,
            critical: Boolean(obl.critical),
          });
        }
      }

      if (params.category === 'CUSTOM') {
        if (ProofTemplateRegistry.isPurePresenceCheck(validatedObligations)) {
          throw new CapabilityError(
            'INVALID_ARGUMENT',
            'CUSTOM claims must include at least one discriminating behavioral, layout, or mutation metric; pure DOM presence checks (element_present:*) cannot prove completion.'
          );
        }
      } else {
        if (params.category === 'LAYOUT') {
          const customHeight = validatedObligations.find(
            (o) => o.id === 'obl-layout-height-parity' || o.metric === 'height_parity_delta'
          );
          const hasExpectedHeight =
            typeof params.expectedHeight === 'number' || typeof customHeight?.expected === 'number';
          if (!hasExpectedHeight) {
            throw new CapabilityError(
              'INVALID_ARGUMENT',
              'LAYOUT claims require expectedHeight (either via params.expectedHeight or within a height_parity_delta obligation) to establish a verifiable baseline.'
            );
          }
        }
        const augmented = ProofTemplateRegistry.augmentObligations(params.category, validatedObligations, {
          targetSelector: params.selector,
          expectedHeight: params.expectedHeight,
          expectedSections: params.expectedSections,
          tolerance: params.tolerance,
        });
        validatedObligations.length = 0;
        validatedObligations.push(...augmented);
      }
      const currentDocGen = browser.getDocumentGeneration(params.tabId) ?? 1;
      const currentMutationRev = browser.getMutationRevision ? (browser.getMutationRevision(params.tabId) ?? 1) : 1;
      const targetMutationRevision = params.category === 'INTERACTION' ? currentMutationRev + 1 : undefined;

      let interactionBaseline: InteractionBaseline | undefined;
      if (params.category === 'INTERACTION') {
        try {
          const sel = params.selector || '';
          interactionBaseline = (await browser.eval(
            context.browserTarget,
            `(() => {
              const sel = ${JSON.stringify(sel)};
              const el = sel ? document.querySelector(sel) : null;
              const hasActive = el ? (el.classList.contains('active') || el.classList.contains('open') || el.classList.contains('expanded') || el.getAttribute('aria-expanded') === 'true' || el.getAttribute('aria-selected') === 'true') : false;
              const hasOverlay = Boolean(document.querySelector('.modal.open, .modal.active, .drawer.open, .drawer.active, [aria-modal="true"], dialog[open], .popup.show, .dropdown-menu.show'));
              return {
                selector: sel,
                hasActive,
                hasOverlay,
                classSnapshot: el ? el.className : '',
                url: window.location.href,
              };
            })()`,
            params.tabId
          )) as InteractionBaseline;
        } catch (err: unknown) {
          if (context.signal?.aborted) throw err;
          throw new CapabilityError(
            'TARGET_STALE',
            `Failed to capture live interaction baseline for INTERACTION claim: ${String(err)}`
          );
        }
        if (!interactionBaseline) {
          throw new CapabilityError('TARGET_STALE', 'Interaction baseline probe returned empty state.');
        }
      }

      const claimObj: VerificationClaim = {
        id: `CLM-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
        claim: params.claim.trim(),
        actor: params.actor || 'agent',
        scope: { tabId: params.tabId.trim(), selector: params.selector },
        targetGeneration: currentDocGen,
        targetMutationRevision,
        interactionBaseline,
        proofObligations: validatedObligations,
      };

      const record = IssueRegister.getInstance().recordVerification({
        id: claimObj.id,
        claim: claimObj.claim,
        actor: claimObj.actor,
        scope: claimObj.scope,
        targetGeneration: claimObj.targetGeneration,
        targetMutationRevision: claimObj.targetMutationRevision,
        interactionBaseline: claimObj.interactionBaseline,
        proofObligations: claimObj.proofObligations,
        verdict: 'UNVERIFIED',
        linkedIssueId: params.linkedIssueId,
      });
      return record;
    },
  });

  catalogue.register({
    name: 'anti.verification.verify_claim',
    description: 'Authoritatively evaluate a registered claim against live browser ground-truth evidence. Computes verdict server-side via VerificationEvaluator.',
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'idempotent-write', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate' }),
    inputSchema: {
      type: 'object',
      properties: {
        claimId: { type: 'string' },
        witnessObservation: { type: 'string' },
        semanticFailureObservation: { type: 'string' },
      },
      required: ['claimId'],
    },
    execute: async (
      params: { claimId: string; witnessObservation?: string; semanticFailureObservation?: string },
      context
    ) => {
      const claim = IssueRegister.getInstance().getVerification(params.claimId);
      if (!claim) {
        throw new CapabilityError('INVALID_ARGUMENT', `Claim with ID '${params.claimId}' was not found in register.`);
      }

      if (!context.browserTarget) {
        throw new CapabilityError('TARGET_MISMATCH', 'Browser target is required for verification probe.');
      }
      if (context.browserTarget.tabId && claim.scope.tabId && context.browserTarget.tabId !== claim.scope.tabId) {
        throw new CapabilityError(
          'TARGET_MISMATCH',
          `Claim target tab '${claim.scope.tabId}' does not match authorized browser target '${context.browserTarget.tabId}'.`
        );
      }

      const target = context.browserTarget as BrowserTarget;
      const runId = context.runId || 'run-unbound';
      const attemptId = context.attemptId || 'attempt-unbound';
      const invocationId = 'invocationId' in context && typeof context.invocationId === 'string' && context.invocationId.trim()
        ? context.invocationId
        : undefined;
      if (receipts && !invocationId) {
        throw new CapabilityError('MCP_CONTEXT_REQUIRED', 'Receipt-enabled verification requires authenticated invocation identity.');
      }
      const receiptBinding: ReceiptBinding | undefined = receipts && invocationId
        ? {
            commandId: invocationId,
            promptDigest: digestText(`anti.verification.verify_claim:${claim.id}`),
            projectId: context.projectId,
            workspaceId: context.workspaceId,
            canonicalWorkspace: typeof getWorkspaceRoot === 'function' ? resolveCallerWorkspaceRoot(catalogue, context, getWorkspaceRoot) : process.cwd(),
            hostInstanceId: 'verification-engine',
            hostEpoch: 'hostEpoch' in context && typeof context.hostEpoch === 'number' ? context.hostEpoch : context.lease.hostEpoch,
            attemptId,
            backendSessionRef: `${'backendId' in context && typeof context.backendId === 'string' ? context.backendId : 'trusted'}:${runId}`,
          }
        : undefined;
      const previousLifecycle = resolvePreviousLifecycle(claim, runId);
      if (previousLifecycle?.state === 'STALEMATE' || previousLifecycle?.state === 'HALTED') {
        throw new CapabilityError('POLICY_DENIED', `Verification batch is ${previousLifecycle.state} and cannot be retried in the same run attempt.`, {
          claimId: claim.id,
          lifecycle: previousLifecycle,
        });
      }
      if (previousLifecycle?.state === 'VERIFIED' || previousLifecycle?.state === 'EXEMPTION_WAIVED') {
        if (receipts && receiptBinding) receipts.put(receiptBinding, 'completed', 'accepted-exact');
        return claim;
      }
      const tabId = claim.scope.tabId;
      const currentDocGen = browser.getDocumentGeneration(tabId) ?? 1;

      const samples: Array<{
        metric: string;
        actual: unknown;
        expected?: unknown;
        delta?: number;
        passed: boolean;
        message?: string;
      }> = [];

      for (const obl of claim.proofObligations) {
        if (context.signal?.aborted) {
          throw new CapabilityError('WAIT_ABORTED', 'Claim verification was aborted by execution control signal.');
        }
        try {
          if (obl.metric.startsWith('element_present:') || obl.metric.startsWith('dom.') || obl.metric === 'element.exists') {
            const selector = obl.metric.startsWith('element_present:')
              ? obl.metric.substring('element_present:'.length).trim() || claim.scope.selector || 'body'
              : claim.scope.selector || 'body';
            let exists = false;
            try {
              const waitResult = await browser.wait(
                target,
                { condition: 'selector', selector, tabId, timeoutMs: 1500 },
                tabId,
                undefined,
                context.signal
              );
              exists = Boolean(waitResult && waitResult.satisfied);
            } catch (err: unknown) {
              if (context.signal?.aborted || (err instanceof CapabilityError && err.code === 'WAIT_ABORTED')) {
                throw err;
              }
              exists = false;
            }
            samples.push({
              metric: obl.metric,
              actual: exists,
              expected: obl.expected ?? true,
              passed: exists === (obl.expected ?? true),
              message: exists ? `Element '${selector}' verified present in live DOM` : `Element '${selector}' not found in live DOM`,
            });
          } else if (obl.metric === 'observable_mutation_effect') {
            const targetMutationRev = claim.targetMutationRevision ?? 0;
            const currentMutationRev = browser.getMutationRevision ? (browser.getMutationRevision(tabId) ?? 1) : 1;
            const hasMutationAdvanced = currentMutationRev >= targetMutationRev;

            let currentState: InteractionBaseline | undefined;
            try {
              const selector = claim.scope.selector || '';
              currentState = (await browser.eval(
                target,
                `(() => {
                  const sel = ${JSON.stringify(selector)};
                  const el = sel ? document.querySelector(sel) : null;
                  const hasActive = el ? (el.classList.contains('active') || el.classList.contains('open') || el.classList.contains('expanded') || el.getAttribute('aria-expanded') === 'true' || el.getAttribute('aria-selected') === 'true') : false;
                  const hasOverlay = Boolean(document.querySelector('.modal.open, .modal.active, .drawer.open, .drawer.active, [aria-modal="true"], dialog[open], .popup.show, .dropdown-menu.show'));
                  return {
                    selector: sel,
                    hasActive,
                    hasOverlay,
                    classSnapshot: el ? el.className : '',
                    url: window.location.href,
                  };
                })()`,
                tabId
              )) as InteractionBaseline;
            } catch (err: unknown) {
              if (context.signal?.aborted) throw err;
              currentState = undefined;
            }
            const baseline = claim.interactionBaseline;
            const domChanged = Boolean(baseline) && (
              Boolean(currentState?.hasActive) !== Boolean(baseline?.hasActive) ||
              Boolean(currentState?.hasOverlay) !== Boolean(baseline?.hasOverlay) ||
              String(currentState?.classSnapshot || '') !== String(baseline?.classSnapshot || '') ||
              String(currentState?.url || '') !== String(baseline?.url || '')
            );

            const hasActiveTransition = Boolean(currentState?.hasActive || currentState?.hasOverlay);
            const passed = hasMutationAdvanced && domChanged && hasActiveTransition;

            samples.push({
              metric: obl.metric,
              actual: { generationAdvanced: hasMutationAdvanced, domChanged, hasActiveTransition, targetMutationRev, currentMutationRev, currentState },
              expected: true,
              passed,
              message: passed
                ? `Observable mutation confirmed: state transitioned from baseline (classes: '${baseline?.classSnapshot || 'none'}', overlay: ${baseline?.hasOverlay}) to active state (classes: '${currentState?.classSnapshot || 'none'}', overlay: ${currentState?.hasOverlay})`
                : (!hasMutationAdvanced
                    ? `No new gesture or mutation observed since claim was recorded (target revision: ${targetMutationRev}, current: ${currentMutationRev})`
                    : (!domChanged
                        ? 'Target DOM element and overlay state are identical to pre-action baseline (no transition occurred)'
                        : 'State changed but target did not reach active or overlay state')),
            });
          } else if (obl.metric === 'no_layout_overflow_bleed') {
            let bleedDelta = 999;
            try {
              const overflowRes = await browser.eval(
                target,
                `Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth)`,
                tabId
              );
              bleedDelta = typeof overflowRes === 'number' ? overflowRes : 999;
            } catch (err: unknown) {
              if (context.signal?.aborted) throw err;
              bleedDelta = 999;
            }
            const passed = bleedDelta <= 2;
            samples.push({
              metric: obl.metric,
              actual: bleedDelta,
              expected: 0,
              delta: bleedDelta,
              passed,
              message: passed ? 'Zero horizontal layout overflow bleed satisfied' : `Layout overflow bleed detected: ${bleedDelta}px`,
            });
          } else if (obl.metric === 'desktop_zero_overflow_bleed') {
            let passed = false;
            let msg = '';
            try {
              const resp = (await browser.responsiveCheck(tabId)) as Record<string, any>;
              const desktop = resp['desktop-laptop'];
              if (desktop && typeof desktop === 'object') {
                passed = !desktop.hasHorizontalOverflow;
                msg = passed
                  ? `Desktop (1440px) zero horizontal overflow confirmed (scrollW: ${desktop.scrollWidth}px, clientW: ${desktop.clientWidth}px)`
                  : `Desktop (1440px) layout overflow detected: scrollWidth ${desktop.scrollWidth}px > clientWidth ${desktop.clientWidth}px`;
              } else {
                passed = false;
                msg = 'Failed to obtain desktop emulation results from responsiveCheck';
              }
            } catch (err: unknown) {
              if (context.signal?.aborted) throw err;
              passed = false;
              msg = `Desktop responsive check failed: ${String(err)}`;
            }
            samples.push({
              metric: obl.metric,
              actual: passed,
              expected: true,
              passed,
              message: msg,
            });
          } else if (obl.metric === 'mobile_zero_overflow_bleed') {
            let passed = false;
            let msg = '';
            try {
              const resp = (await browser.responsiveCheck(tabId)) as Record<string, any>;
              const mobile = resp['mobile-iphone15'];
              if (mobile && typeof mobile === 'object') {
                passed = !mobile.hasHorizontalOverflow;
                msg = passed
                  ? `Mobile iPhone 15 (393px) zero horizontal overflow confirmed (scrollW: ${mobile.scrollWidth}px, clientW: ${mobile.clientWidth}px)`
                  : `Mobile iPhone 15 (393px) layout overflow detected: scrollWidth ${mobile.scrollWidth}px > clientWidth ${mobile.clientWidth}px`;
              } else {
                passed = false;
                msg = 'Failed to obtain mobile emulation results from responsiveCheck';
              }
            } catch (err: unknown) {
              if (context.signal?.aborted) throw err;
              passed = false;
              msg = `Mobile responsive check failed: ${String(err)}`;
            }
            samples.push({
              metric: obl.metric,
              actual: passed,
              expected: true,
              passed,
              message: msg,
            });
          } else if (obl.metric === 'section_inventory_count') {
            if (obl.expected === undefined || typeof obl.expected !== 'number') {
              samples.push({
                metric: obl.metric,
                actual: undefined,
                expected: undefined,
                passed: false,
                message: "Missing required 'expected' baseline for section_inventory_count obligation.",
              });
            } else {
              let count = 0;
              try {
                const inv = await browser.pageInventory(target, { tabId });
                count = Array.isArray(inv?.sections) ? inv.sections.length : 0;
              } catch (err: unknown) {
                if (context.signal?.aborted) throw err;
                count = 0;
              }
              const expected = obl.expected;
              const passed = count === expected;
              samples.push({
                metric: obl.metric,
                actual: count,
                expected,
                delta: Math.abs(count - expected),
                passed,
                message: passed ? `Section count matches expected (${count})` : `Section count mismatch: expected ${expected}, got ${count}`,
              });
            }
          } else if (obl.metric === 'height_parity_delta') {
            if (obl.expected === undefined || typeof obl.expected !== 'number') {
              samples.push({
                metric: obl.metric,
                actual: undefined,
                expected: undefined,
                passed: false,
                message: "Missing required 'expected' baseline for height_parity_delta obligation.",
              });
            } else {
              let scrollH = 0;
              try {
                const hRes = await browser.eval(target, `document.documentElement.scrollHeight`, tabId);
                scrollH = typeof hRes === 'number' ? hRes : 0;
              } catch (err: unknown) {
                if (context.signal?.aborted) throw err;
                scrollH = 0;
              }
              const expectedH = obl.expected;
              const delta = expectedH > 0 ? Math.abs(scrollH - expectedH) / expectedH : 0;
              const tolerance = obl.tolerance ?? 0.05;
              const passed = delta <= tolerance;
              samples.push({
                metric: obl.metric,
                actual: scrollH,
                expected: expectedH,
                delta,
                passed,
                message: passed
                  ? `Height parity within tolerance (${(delta * 100).toFixed(1)}% <= ${(tolerance * 100).toFixed(1)}%)`
                  : `Height parity delta exceeded: ${(delta * 100).toFixed(1)}% > ${(tolerance * 100).toFixed(1)}%`,
              });
            }
          } else if (obl.metric === 'touch_targets_actionable') {
            let actionable = false;
            try {
              const actRes = await browser.eval(
                target,
                `(() => {
                  const targets = Array.from(document.querySelectorAll('a, button, input, [role="button"]'));
                  if (targets.length === 0) return false;
                  return targets.some(t => {
                    const r = t.getBoundingClientRect();
                    return r.width > 0 && r.height > 0;
                  });
                })()`,
                tabId
              );
              actionable = Boolean(actRes);
            } catch (err: unknown) {
              if (context.signal?.aborted) throw err;
              actionable = false;
            }
            samples.push({
              metric: obl.metric,
              actual: actionable,
              expected: true,
              passed: actionable,
              message: actionable ? 'Touch and interaction targets are actionable' : 'No actionable interaction targets found',
            });
          } else if (obl.metric.startsWith('style.')) {
            const selector = claim.scope.selector || 'body';
            const prop = obl.metric.replace(/^style\./, '').trim();
            const camelProp = prop.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
            const styles = await browser.inspectStyles(target, { selector, tabId }, tabId);
            const actualVal = styles[prop] ?? styles[camelProp];

            if (actualVal === undefined) {
              samples.push({
                metric: obl.metric,
                actual: undefined,
                expected: obl.expected,
                passed: false,
                message: `CSS property '${prop}' not found in computed styles for selector '${selector}'`,
              });
            } else if (obl.expected !== undefined) {
              const normActual = String(actualVal).trim().toLowerCase();
              const normExpected = String(obl.expected).trim().toLowerCase();
              const passed = normActual === normExpected;
              samples.push({
                metric: obl.metric,
                actual: actualVal,
                expected: obl.expected,
                passed,
                message: passed
                  ? `Style '${prop}' matched expected '${obl.expected}'`
                  : `Style '${prop}' mismatch: expected '${obl.expected}', got '${actualVal}'`,
              });
            } else {
              samples.push({
                metric: obl.metric,
                actual: actualVal,
                expected: obl.expected,
                passed: false,
                message: `Style obligation '${obl.metric}' is underspecified: missing required expected value`,
              });
            }
          } else if (obl.metric.startsWith('theme.')) {
            if (obl.metric === THEME_METRICS.SOURCE_FILE_IDENTIFIED) {
              const root = typeof getWorkspaceRoot === 'function' ? resolveCallerWorkspaceRoot(catalogue, context, getWorkspaceRoot) : process.cwd();
              const sel = JSON.stringify(claim.scope.selector || 'body');
              let classes: string[] = [];
              let attributes: Record<string, string> = {};
              try {
                const raw = await browser.eval(
                  target,
                  `(() => {
                    const el = document.querySelector(${sel});
                    if (!el) return null;
                    const cls = typeof el.className === 'string' ? el.className.split(/\\s+/).filter(Boolean) : [];
                    const attrs = {};
                    for (let i = 0; i < el.attributes.length; i++) {
                      const a = el.attributes[i];
                      if (a.name.startsWith('data-') || a.name === 'id' || a.name === 'class') attrs[a.name] = a.value;
                    }
                    return { classes: cls, attributes: attrs };
                  })()`,
                  tabId
                );
                if (raw && typeof raw === 'object') {
                  const typed = raw as { classes?: string[]; attributes?: Record<string, string> };
                  if (Array.isArray(typed.classes)) classes = typed.classes;
                  if (typed.attributes) Object.assign(attributes, typed.attributes);
                }
              } catch {}
              const envelope = ThemeSourceMapper.mapElementToSource(root, { classes, attributes });
              const identified = envelope.success && isAuthoritativeSourceCandidate(envelope.data);
              samples.push({
                metric: obl.metric,
                actual: identified ? envelope.data?.primaryCandidate?.file : envelope.data?.selectionReason || 'none',
                expected: obl.expected ?? true,
                passed: identified,
                message: identified
                  ? `Theme source identified: ${envelope.data?.primaryCandidate?.file} (unique correlated HIGH)`
                  : `Theme source remains candidate-only for selector ${claim.scope.selector}: ${envelope.data?.selectionReason || 'no evidence'}`,
              });
            } else if (obl.metric === THEME_METRICS.CSS_ACTIVE_RULE_MATCHED || obl.metric === THEME_METRICS.CSS_STRONG_PASS_RESOLVED) {
              const urlMap = typeof getStylesheetUrlMap === 'function' ? getStylesheetUrlMap() : undefined;
              const styles = await browser.getMatchedStylesForNode(target, { selector: claim.scope.selector, tabId }, tabId);
              const envelope = CssCascadeAnalyzer.analyze(styles, urlMap);
              if (obl.metric === THEME_METRICS.CSS_ACTIVE_RULE_MATCHED) {
                const passed = envelope.success && (envelope.data?.activeRules.length ?? 0) > 0;
                samples.push({
                  metric: obl.metric,
                  actual: envelope.data?.activeRules.length ?? 0,
                  expected: obl.expected ?? true,
                  passed,
                  message: passed
                    ? `Isolated ${envelope.data?.activeRules.length} active CSS declarations`
                    : 'No active CSS declarations matched for selector',
                });
              } else {
                const passed = envelope.success && envelope.data?.definitionOfDone === 'STRONG PASS';
                samples.push({
                  metric: obl.metric,
                  actual: envelope.data?.definitionOfDone || 'FAILED',
                  expected: 'STRONG PASS',
                  passed,
                  message: passed ? 'CSS cascade resolved to STRONG PASS' : `CSS cascade DoD was ${envelope.data?.definitionOfDone}`,
                });
              }
            } else if (obl.metric === THEME_METRICS.RESPONSIVE_NO_TARGET_OVERFLOW || obl.metric === THEME_METRICS.RESPONSIVE_NO_DOC_OVERFLOW) {
              const res = await browser.responsiveCheck({ selector: claim.scope.selector, tabId }, target);
              const standardWidths = DEFAULT_SWEEP_BREAKPOINTS.map((bp) => bp.width);
              let hasTargetOverflow = false;
              let hasDocOverflow = false;
              let complete = false;

              if (res && typeof res === 'object' && 'breakpoints' in res && res.breakpoints && typeof res.breakpoints === 'object') {
                const bpValues = Object.values(res.breakpoints as Record<string, Record<string, unknown>>);
                const standardBpMap = new Map<number, Record<string, unknown>>();
                for (const bp of bpValues) {
                  if (typeof bp.width === 'number') {
                    standardBpMap.set(bp.width, bp);
                  }
                }

                let allValid = standardWidths.every((w) => standardBpMap.has(w));
                if (allValid) {
                  for (const w of standardWidths) {
                    const bp = standardBpMap.get(w)!;
                    const hasValidTarget = typeof bp.targetOverflowX === 'boolean';
                    const hasValidDoc = typeof bp.documentOverflowX === 'boolean' || typeof bp.hasHorizontalOverflow === 'boolean';
                    if (!hasValidTarget || !hasValidDoc) {
                      allValid = false;
                      break;
                    }
                  }
                }

                if (allValid) {
                  complete = true;
                  for (const w of standardWidths) {
                    const bp = standardBpMap.get(w)!;
                    if (bp.targetOverflowX === true) hasTargetOverflow = true;
                    if (bp.documentOverflowX === true || bp.hasHorizontalOverflow === true) hasDocOverflow = true;
                  }
                }
              }

              if (!complete) {
                samples.push({
                  metric: obl.metric,
                  actual: 'missing',
                  expected: true,
                  passed: false,
                  message: `Incomplete responsive telemetry: not all ${standardWidths.length} standard breakpoints (${SWEEP_WIDTHS_LABEL}) have explicit boolean overflow signals`,
                });
              } else if (obl.metric === THEME_METRICS.RESPONSIVE_NO_TARGET_OVERFLOW) {
                samples.push({
                  metric: obl.metric,
                  actual: !hasTargetOverflow,
                  expected: true,
                  passed: !hasTargetOverflow,
                  message: !hasTargetOverflow ? `Zero target horizontal overflow across all ${standardWidths.length} standard breakpoints` : 'Target horizontal overflow detected',
                });
              } else {
                samples.push({
                  metric: obl.metric,
                  actual: !hasDocOverflow,
                  expected: true,
                  passed: !hasDocOverflow,
                  message: !hasDocOverflow ? `Zero document horizontal overflow across all ${standardWidths.length} standard breakpoints` : 'Document horizontal overflow detected',
                });
              }
            }
          } else {
            samples.push({
              metric: obl.metric,
              actual: 'unsupported_metric',
              passed: false,
              message: `Metric '${obl.metric}' is not directly verifiable by server probe.`,
            });
          }
        } catch (err: unknown) {
          if (context.signal?.aborted || (err instanceof CapabilityError && err.code === 'WAIT_ABORTED')) {
            throw err;
          }
          samples.push({
            metric: obl.metric,
            actual: 'error',
            passed: false,
            message: String(err),
          });
        }
      }
      const currentMutationRev = browser.getMutationRevision ? (browser.getMutationRevision(tabId) ?? 1) : 1;
      const bundle: EvidenceSampleBundle = {
        documentGeneration: currentDocGen,
        mutationRevision: currentMutationRev,
        currentTabGeneration: currentDocGen,
        captureTimestamp: Date.now(),
        samples,
        semanticWitness: params.semanticFailureObservation
          ? { modelConfirmed: false, observations: [params.semanticFailureObservation] }
          : params.witnessObservation
            ? { modelConfirmed: true, observations: [params.witnessObservation] }
            : undefined,
      };

      const evalResult = VerificationEvaluator.evaluate(claim, bundle);
      // The circuit breaker's cross-attempt STALEMATE lever keys on a failure signature. Nothing
      // else in the engine supplies one, so it is derived here from the evidence this probe just
      // observed: a second REJECTED attempt on the same failed obligations halts the batch
      // instead of looping. Non-REJECTED verdicts return no signature and never advance it.
      const failureSignature = deriveFailureSignature(evalResult);
      const transition = VerificationCircuitBreaker.getInstance().recordAttempt(
        { runId, attemptId, claimId: claim.id },
        evalResult.verdict,
        evalResult.inconclusiveReason,
        previousLifecycle,
        invocationId,
        failureSignature ? { failureSignature } : undefined
      );
      const updated = IssueRegister.getInstance().updateVerificationVerdict(
        claim.id,
        evalResult.verdict,
        evalResult.proofProfile,
        evalResult.inconclusiveReason,
        transition.lifecycle
      );
      if (receipts && receiptBinding) {
        receipts.put(receiptBinding, 'completed', 'accepted-exact');
      }
      return updated || claim;
    },
  });

  catalogue.register({
    name: 'anti.verification.list',
    description: 'List recorded verification claims and their verdicts from the durable register',
    risk: 'read',
    policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: false, lane: 'unbounded' }),
    inputSchema: {
      type: 'object',
      properties: {
        verdict: { type: 'string', enum: ['VERIFIED', 'PARTIAL', 'REJECTED', 'INCONCLUSIVE', 'UNVERIFIED'] },
        actor: { type: 'string', enum: ['agent', 'user'] },
        tabId: { type: 'string' },
        stalemateState: { type: 'string', enum: ['ACTIVE', 'STALEMATE', 'EXEMPTION_WAIVED'] },
        limit: { type: 'number' },
      },
    },
    execute: (params: {
      verdict?: 'VERIFIED' | 'PARTIAL' | 'REJECTED' | 'INCONCLUSIVE' | 'UNVERIFIED';
      actor?: 'agent' | 'user';
      tabId?: string;
      stalemateState?: 'ACTIVE' | 'STALEMATE' | 'EXEMPTION_WAIVED';
      limit?: number;
    }) => {
      const list = IssueRegister.getInstance().listVerifications(params);
      return { totalCount: list.length, verifications: list };
    },
  });

  const resolveExplicitCdnThemeRoot = (params: {
    workspaceRoot?: string;
    themeRoot?: string;
    cwd?: string;
  }): { requestedRoot?: string; paramName: 'workspaceRoot' | 'themeRoot' | 'cwd' } => {
    const entries: Array<['workspaceRoot' | 'themeRoot' | 'cwd', string]> = [];
    for (const key of ['workspaceRoot', 'themeRoot', 'cwd'] as const) {
      const value = params[key];
      if (typeof value === 'string' && value.trim()) entries.push([key, value.trim()]);
    }
    if (entries.length === 0) return { requestedRoot: undefined, paramName: 'workspaceRoot' };
    const keyOf = (p: string): string => {
      const resolved = path.resolve(p);
      return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    };
    const [firstName, firstVal] = entries[0]!;
    const firstKey = keyOf(firstVal);
    for (const [, value] of entries.slice(1)) {
      if (keyOf(value) !== firstKey) {
        throw new CapabilityError(
          'INVALID_ARGUMENT',
          "anti.theme.await_cdn_sync: pass only one of 'workspaceRoot', 'themeRoot', or 'cwd' (received conflicting values). Example: { assetPath: \"assets/theme.css\", themeRoot: \"E:/path/to/theme\" }"
        );
      }
    }
    return { requestedRoot: firstVal, paramName: firstName };
  };

  const inferNestedThemeRootFromAsset = (rawAsset: string, boundRoot: string): string | undefined => {
    const trimmed = rawAsset.trim();
    if (!trimmed || !boundRoot.trim()) return undefined;
    if (/^https?:\/\//i.test(trimmed) || /^\/\//.test(trimmed)) return undefined;
    let absPath: string | null = null;
    if (/^file:\/\//i.test(trimmed)) {
      try { absPath = fileURLToPath(trimmed); } catch { return undefined; }
    } else if (/^[a-zA-Z]:[\\/]/.test(trimmed) || /^\\\\[^\\]/.test(trimmed) || path.isAbsolute(trimmed)) {
      absPath = trimmed;
    }
    if (!absPath) return undefined;
    const hashIdx = absPath.indexOf('#');
    if (hashIdx >= 0) absPath = absPath.slice(0, hashIdx);
    const queryIdx = absPath.indexOf('?');
    if (queryIdx >= 0) absPath = absPath.slice(0, queryIdx);
    const realBound = path.resolve(boundRoot);
    const resolvedAbs = path.resolve(absPath);
    const rel = path.relative(realBound, resolvedAbs);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return undefined;
    const relPosix = rel.replace(/\\/g, '/');
    const assetsMatch = relPosix.match(/^(.+?)\/assets\/.+$/i);
    if (!assetsMatch || !assetsMatch[1]) return undefined;
    const candidate = path.resolve(realBound, assetsMatch[1]);
    const confined = confineWorkspaceRootStrict(candidate, boundRoot);
    if (confined.redirected) return undefined;
    return assessWorkspaceRoot(confined.root).ok ? confined.root : undefined;
  };

  const listNestedThemeCandidates = (dir: string, limit = 3): string[] => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return [];
    }
    const candidates: string[] = [];
    let inspected = 0;
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      inspected += 1;
      if (inspected > 30) break;
      const child = path.join(dir, entry.name);
      if (assessWorkspaceRoot(child).ok) {
        candidates.push(child);
        if (candidates.length >= limit) break;
      }
    }
    return candidates;
  };

  catalogue.register({
    name: 'anti.theme.await_cdn_sync',
    description: 'Poll the storefront copy of one static asset until its SHA-256 matches the local workspace file, then optionally reload the bound tab. A .liquid file is never served as-is: pass expectContains / expectNotContains and the compiled asset (the name without .liquid) is polled until every expected string is present and every forbidden string is absent. Reads only inside the bound workspace; lastError says why a poll did not match.',
    // The optional reload changes the tab's document, so the declaration covers it: same class
    // as anti.browser.reload, never replayed as a read.
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'idempotent-write', risk: 'write', requiresBrowserTarget: true, lane: 'event-wait', timeoutMs: BROWSER_WAIT_INVOCATION_BUDGET_MS }),
    inputSchema: {
      type: 'object',
      properties: {
        assetPath: { type: 'string', description: 'Workspace-relative path, filename, absolute path inside workspace, or CDN URL (e.g. assets/theme.css or theme.css)' },
        asset: { type: 'string', description: 'Alias of assetPath' },
        workspaceRoot: { type: 'string', description: 'Explicit theme root inside the bound workspace' },
        themeRoot: { type: 'string', description: 'Alias of workspaceRoot (explicit theme directory inside the bound workspace)' },
        cwd: { type: 'string', description: 'Alias of workspaceRoot (caller working directory when pointing at the theme)' },
        allowNonTheme: { type: 'boolean', description: 'Accept a workspace root without theme markers (layout/theme.liquid, config/settings_schema.json, config/settings.html)' },
        timeoutMs: { type: 'number', description: 'Polling timeout in milliseconds (default 15000, max 25000)' },
        pollIntervalMs: { type: 'number' },
        reloadOnMatch: { type: 'boolean' },
        expectContains: { type: 'array', items: { type: 'string' }, description: 'Strings that must all appear in the served asset; required for .liquid assets, optional hash-match refinement otherwise' },
        expectNotContains: { type: 'array', items: { type: 'string' }, description: 'Strings that must all be absent from the served asset' },
        tabId: { type: 'string' },
        paneId: { type: 'string', enum: ['desktop', 'mobile'] },
      },
      anyOf: [{ required: ['assetPath'] }, { required: ['asset'] }],
    },
    execute: (params: { assetPath?: string; asset?: string; workspaceRoot?: string; themeRoot?: string; cwd?: string; allowNonTheme?: boolean; timeoutMs?: number; pollIntervalMs?: number; reloadOnMatch?: boolean; expectContains?: string[]; expectNotContains?: string[]; tabId?: string; paneId?: 'desktop' | 'mobile' }, context) => {
      // The host reads only `assetPath` and `workspaceRoot`, so aliases are folded in here and never forwarded.
      const { allowNonTheme, asset, themeRoot, cwd, ...rest } = params;
      if (
        asset !== undefined
        && rest.assetPath !== undefined
        && asset.trim() !== rest.assetPath.trim()
      ) {
        throw new CapabilityError(
          'INVALID_ARGUMENT',
          "anti.theme.await_cdn_sync: pass the asset as 'assetPath' or its alias 'asset', not two different values (e.g. { assetPath: \"assets/theme.css\" })"
        );
      }
      const rawAssetInput = (rest.assetPath ?? asset) as string;
      const syncParams = { ...rest, assetPath: rawAssetInput };
      const { requestedRoot, paramName } = resolveExplicitCdnThemeRoot({
        workspaceRoot: params.workspaceRoot,
        themeRoot,
        cwd,
      });
      const boundRoot = resolveCallerWorkspaceRoot(catalogue, context, getWorkspaceRoot);
      const inferredRoot = !requestedRoot && boundRoot && typeof rawAssetInput === 'string' && !assessWorkspaceRoot(boundRoot).ok
        ? inferNestedThemeRootFromAsset(rawAssetInput, boundRoot)
        : undefined;
      const strict = confineWorkspaceRootStrict(requestedRoot ?? inferredRoot, boundRoot);
      if (strict.redirected) {
        throw new CapabilityError(
          'WORKSPACE_MISMATCH',
          `Requested ${paramName} '${strict.requested}' is outside the bound workspace '${strict.root}'. ` +
            `Pass workspaceRoot (or themeRoot / cwd) equal to or inside '${strict.root}', ` +
            `pass assetPath relative to '${strict.root}' (e.g. "assets/theme.css"), ` +
            `or rebind the session to the target theme workspace.`,
          { requested: strict.requested, bound: strict.root, parameter: paramName }
        );
      }
      const looksLikeLiquid = typeof rawAssetInput === 'string' && /\.liquid(?:[?#].*)?$/i.test(rawAssetInput.trim());
      const skipThemeCheck = allowNonTheme === true || (looksLikeLiquid && !requestedRoot);
      if (!skipThemeCheck && strict.root.trim()) {
        const assessment = assessWorkspaceRoot(strict.root);
        if (!assessment.ok) {
          const themeCandidates = assessment.suggestion ? [] : listNestedThemeCandidates(strict.root);
          const effectiveBound = boundRoot || strict.root;
          const boundNote = ` Bound workspace is '${effectiveBound}'.`;
          const candidatesNote = themeCandidates.length > 0
            ? ` Theme folders found inside it: ${themeCandidates.map((c) => `'${c}'`).join(', ')}.`
            : '';
          const howToFix = assessment.suggestion
            ? ''
            : ` Pass workspaceRoot (or themeRoot / cwd) pointing to a theme folder inside '${effectiveBound}' (e.g. { assetPath: "assets/theme.css", themeRoot: "${themeCandidates[0] ?? '<path-to-theme>'}" }), rebind the tab, or pass allowNonTheme: true.`;
          throw new CapabilityError(
            WORKSPACE_NOT_THEME_CODE,
            `anti.theme.await_cdn_sync refused workspace root: ${describeNonThemeRoot(assessment)}${boundNote}${candidatesNote}${howToFix}`,
            {
              workspaceRoot: strict.root,
              boundWorkspace: effectiveBound,
              ...(assessment.suggestion ? { suggestion: assessment.suggestion } : {}),
              ...(themeCandidates.length > 0 ? { themeCandidates } : {}),
            }
          );
        }
      }
      return browser.awaitCdnSync(context.browserTarget as BrowserTarget, {
        ...syncParams,
        workspaceRoot: strict.root || undefined,
      });
    },
  });

  catalogue.register({
    name: 'anti.qa.batch_matrix',
    description: 'Sequentially navigate and sweep up to 20 routes of the bound storefront (same origin only) across responsive breakpoints in the bound tab, then return the tab to its starting page. A route with an unmeasured width reports passed: null. When routes x widths exceed the per-call budget, whole routes run in order and the result lists the rest in remainingRoutes: call again with exactly those routes.',
    // Navigates the bound tab route by route: the same class as anti.browser.navigate.
    risk: 'write',
    requiresBrowserTarget: true,
    policy: makeBrowserPolicy({ effect: 'idempotent-write', risk: 'write', requiresBrowserTarget: true, lane: 'viewport-gate', timeoutMs: 210_000 }),
    inputSchema: {
      type: 'object',
      properties: {
        routes: { type: 'array', items: { type: 'string' }, description: 'Storefront URLs or paths to scan sequentially in the bound tab' },
        breakpoints: { type: 'array', items: { type: 'number' }, description: `Viewport widths in CSS px (default [${SWEEP_WIDTHS_LABEL}])` },
        viewports: VIEWPORTS_SCHEMA,
        tabId: { type: 'string' },
      },
      required: ['routes'],
    },
    execute: (params: { routes: string[]; breakpoints?: number[]; viewports?: unknown; tabId?: string }, context) => {
      const viewports = parseViewportsParam(params.viewports, 'anti.qa.batch_matrix');
      return browser.runBatchMatrix(context.browserTarget as BrowserTarget, {
        routes: params.routes,
        breakpoints: params.breakpoints,
        tabId: params.tabId,
        ...(viewports ? { viewports } : {}),
      });
    },
  });

  // The expectUrl pre-action guard and the per-action effects summary wrap the write capabilities registered above.
  installActionGuards(catalogue, browser);
}

export function legacyContext(target: BrowserTarget, lease: CapabilityRequestContext['lease']): CapabilityRequestContext {
  return { lease, leaseToken: lease.token, projectId: target.projectId, workspaceId: target.workspaceId, browserTarget: target, grant: 'read' };
}

