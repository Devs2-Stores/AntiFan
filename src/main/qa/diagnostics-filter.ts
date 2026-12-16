import { isAbsolute, resolve } from 'node:path';

/**
 * AntiFan Browser Desktop — Shared Diagnostics Testability Filter
 * Single source of truth for origin classification and fail-fast gating,
 * used by BOTH the full ThemeQaWorkflow.validate path and the fallback quick
 * path (browser-capabilities.ts theme.qa_validate).
 *
 * Failure policy (Plan: QA Gate Trust, Red Team Session 1):
 * - Console level >= 3 from first-party/theme-asset sources => critical.
 * - Network failures (Chromium NetError < 0, except -3 aborted; or HTTP >= 400)
 *   from first-party/theme-asset sources => critical.
 * - Third-party noise (GTM, FB Pixel, chat widgets) => warnings only.
 * - isMainFrame network failure => critical unless ERR_ABORTED (user cancel).
 *
 * This module is PURE: no I/O, no Electron. All output text is sanitized
 * (control chars, backticks, role markers stripped; URLs lose query strings).
 */

export interface OriginInfo {
  origin: string;
  isFirstParty: boolean;
}

/** CDN hosts that serve theme assets and count as first-party for QA gating. */
export const THEME_ASSET_HOSTS: readonly string[] = [
  'hstatic.net',
  'shopifycdn.com',
  'cdn.shopify.com',
  'cdn.sapo.vn',
  'dktcdn.net',
  'bizweb.dktcdn.net',
];

const MAX_MESSAGE_LENGTH = 200;
const ROLE_MARKER_PATTERN = /\[?\s*(?:SYSTEM|system|assistant|user)\s*\]?\s*:/g;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/g;

function normalizeHostname(host: string): string {
  return host.trim().toLowerCase().replace(/^www\./, '');
}

function hostnameOf(value: string): string {
  try {
    return new URL(value).hostname || '';
  } catch {
    return '';
  }
}

/**
 * Classify whether a diagnostic source belongs to the storefront tab.
 * Non-parseable sources (empty, "eval at <anonymous>", blob:, javascript:,
 * data:) fall back to the tab origin and count as first-party — inline page
 * scripts are page-owned. Never throws (Red Team Finding 7).
 */
export function computeOrigin(sourceUrl: string, baseUrl: string): OriginInfo {
  const rawSource = String(sourceUrl || '').trim();
  // Electron/Chromium internal runtime URLs (e.g. `node:electron/js2c/sandbox_bundle` emitting
  // `%cElectron Security Warning`) have an empty hostname and must never be attributed to the storefront.
  if (/^(?:node|electron|devtools|chrome|chrome-extension):/i.test(rawSource)) {
    return { origin: 'antifan-runtime', isFirstParty: false };
  }

  let baseHost = '';
  try {
    baseHost = hostnameOf(baseUrl);
  } catch {
    baseHost = '';
  }

  let sourceHost = '';
  try {
    const parsed = new URL(sourceUrl || '');
    sourceHost = parsed.hostname || '';
    if (!sourceHost && parsed.protocol === 'blob:') {
      // blob:https://store.example.com/uuid -> inner URL carries the origin
      try {
        sourceHost = new URL(parsed.pathname).hostname || '';
      } catch {
        sourceHost = '';
      }
    }
  } catch {
    sourceHost = '';
  }

  if (!sourceHost) {
    // Inline / eval / blob-without-origin / data: — page-owned by default
    return { origin: baseHost, isFirstParty: true };
  }

  const src = normalizeHostname(sourceHost);
  const base = normalizeHostname(baseHost);
  if (!base) {
    // No base host to compare against: cannot prove third-party, treat as page-owned
    return { origin: src, isFirstParty: true };
  }
  const isFirstParty = src === base || src.endsWith(`.${base}`);
  return { origin: src, isFirstParty };
}

/**
 * Strip control characters, backticks, and role markers from untrusted
 * diagnostic text, then truncate (Red Team Findings 9, 10).
 */
export function sanitizeDiagnosticText(text: string, maxLength: number = MAX_MESSAGE_LENGTH): string {
  if (!text) return '';
  const cleaned = String(text)
    .replace(CONTROL_CHAR_PATTERN, '')
    .replace(/`/g, '')
    .replace(ROLE_MARKER_PATTERN, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxLength) return cleaned;
  return `${cleaned.slice(0, maxLength)}…`;
}

/**
 * Remove query string and fragment from a URL so tokens/emails in params
 * (e.g. ?apiKey=..&token=..&email=..) never reach reports or agent prompts.
 */
export function stripUrlQuery(url: string): string {
  if (!url) return '';
  try {
    const parsed = new URL(url);
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString();
  } catch {
    // Unparseable source: cut at the first query/fragment marker
    return String(url).split(/[?#]/)[0] || '';
  }
}

/** Structural views of diagnostics entries. Kept local to avoid import cycles. */
export interface ConsoleEntryLike {
  level?: number | string;
  message?: string;
  source?: string;
  origin?: string;
  isFirstParty?: boolean;
}

export interface NetworkFailureLike {
  errorCode?: number;
  errorDescription?: string;
  validatedURL?: string;
  isMainFrame?: boolean;
  status?: number;
  origin?: string;
  isFirstParty?: boolean;
}

export interface DiagnosticsInput {
  console?: ConsoleEntryLike[];
  failures?: NetworkFailureLike[];
}

export interface DiagnosticIssue {
  kind: 'console' | 'network';
  message: string;
  origin: string;
  /** Set when the entry matched a known dev-server chatter pattern and was demoted to a warning. */
  noise?: 'dev-server';
}

export interface ClassificationResult {
  criticalIssues: DiagnosticIssue[];
  warnings: DiagnosticIssue[];
}

export interface ClassifyOptions {
  themeAssetHosts?: readonly string[];
}

function isThemeAssetHost(origin: string, assetHosts: readonly string[]): boolean {
  if (!origin) return false;
  const host = normalizeHostname(origin);
  return assetHosts.some((asset) => {
    const a = normalizeHostname(asset);
    return a !== '' && (host === a || host.endsWith(`.${a}`));
  });
}

/** Hosts whose widgets a storefront embeds; a CSP block of their resources is not a theme defect. */
const THIRD_PARTY_CSP_HOSTS = ['google.com', 'gstatic.com', 'recaptcha.net', 'facebook.com', 'facebook.net', 'googletagmanager.com', 'google-analytics.com', 'doubleclick.net', 'tiktok.com'];

/**
 * Host of the resource a CSP console error says it blocked ("Refused to load the script
 * 'https://…' because it violates…"), or '' when the message names no URL (an inline script or
 * eval, which is the page's own code).
 */
export function cspBlockedHost(message: string): string {
  const match = /(?:Refused to [^']*|Framing )'([^']+)'/i.exec(message);
  return match ? normalizeHostname(hostnameOf(match[1]!)) : '';
}

function isThirdPartyCspBlock(message: string): boolean {
  if (!/Content Security Policy/i.test(message)) return false;
  const host = cspBlockedHost(message);
  return host !== '' && THIRD_PARTY_CSP_HOSTS.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

/**
 * Console chatter the local theme dev server (hot reload, account-menu lookups) emits on a
 * healthy storefront. Matched against the sanitized message and only for these observed
 * shapes, so any other first-party error (a TypeError, a missing asset) stays critical.
 */
const DEV_SERVER_NOISE: readonly RegExp[] = [
  /^\[HotReload\]/i,
  /\[shopify-account\]\s+Menu\s+.+\s+not\s+found/i,
];

/**
 * Decide critical vs warning for a diagnostics snapshot.
 * `contextUrl` is the storefront tab URL — used only when an entry lacks
 * explicit origin/isFirstParty flags (phase 1 recorders attach them).
 */
export function classifyDiagnostics(
  diagnostics: DiagnosticsInput,
  contextUrl: string,
  opts: ClassifyOptions = {}
): ClassificationResult {
  const assetHosts = opts.themeAssetHosts ?? THEME_ASSET_HOSTS;
  const criticalIssues: DiagnosticIssue[] = [];
  const warnings: DiagnosticIssue[] = [];

  for (const entry of diagnostics.console ?? []) {
    const level = typeof entry.level === 'number' ? entry.level : Number.parseInt(String(entry.level ?? ''), 10);
    if (!Number.isFinite(level) || level < 3) continue; // filter below error level

    const originInfo = entry.origin !== undefined && entry.isFirstParty !== undefined
      ? { origin: String(entry.origin), isFirstParty: Boolean(entry.isFirstParty) }
      : computeOrigin(entry.source || '', contextUrl);
    const origin = normalizeHostname(originInfo.origin);
    const message = sanitizeDiagnosticText(entry.message || '');

    // The blocked URL decides, not the policy text: a directive that allows google.com still
    // names it when it blocks the theme's own script.
    const isReportOnlyOrThirdPartyCsp = /\[Report Only\]|report-only Content Security Policy/i.test(message) || isThirdPartyCspBlock(message);
    const isThirdPartySdkNoise = /(?:^|\b)(?:Electron Security Warning|grecaptcha|recaptcha|gtag|fbq|zalo[_-]?chat|connect\.facebook\.net)(?:\b|$)/i.test(message);
    const issue: DiagnosticIssue = { kind: 'console', origin, message };
    if (DEV_SERVER_NOISE.some((pattern) => pattern.test(message))) {
      warnings.push({ ...issue, noise: 'dev-server' });
    } else if (!isReportOnlyOrThirdPartyCsp && !isThirdPartySdkNoise && (originInfo.isFirstParty || isThemeAssetHost(origin, assetHosts))) {
      criticalIssues.push(issue);
    } else {
      warnings.push(issue);
    }
  }

  for (const entry of diagnostics.failures ?? []) {
    const originInfo = entry.origin !== undefined && entry.isFirstParty !== undefined
      ? { origin: String(entry.origin), isFirstParty: Boolean(entry.isFirstParty) }
      : computeOrigin(entry.validatedURL || '', contextUrl);
    const origin = normalizeHostname(originInfo.origin);
    const message = sanitizeDiagnosticText(
      `${entry.errorDescription || 'Network failure'} — ${stripUrlQuery(entry.validatedURL || '')}`
    );

    const status = typeof entry.status === 'number' ? entry.status : typeof entry.errorCode === 'number' ? entry.errorCode : 0;
    // Chromium NetError codes are negative; ERR_ABORTED (-3) is a user/navigation
    // cancel, not a load failure (Red Team Finding 1 — errorCode >= 400 is dead
    // for did-fail-load, kept only as the HTTP-status extension path).
    const isRealFailure = (typeof entry.errorCode === 'number' && entry.errorCode < 0 && entry.errorCode !== -3) || status >= 400;
    if (!isRealFailure) continue;

    const issue: DiagnosticIssue = { kind: 'network', origin, message };
    if (entry.isMainFrame === true && entry.errorCode !== -3) {
      if (status >= 400 && status < 500) {
        // Main-frame 4xx (e.g. 401/403 password challenge on dev stores, 404) is non-fatal warning
        warnings.push(issue);
      } else {
        // Main-frame 5xx server crash or negative Chromium net error: the page itself did not load — always critical
        criticalIssues.push(issue);
      }
    } else if (originInfo.isFirstParty || isThemeAssetHost(origin, assetHosts)) {
      criticalIssues.push(issue);
    } else {
      warnings.push(issue);
    }
  }

  return { criticalIssues, warnings };
}

export interface CorrelatableFailure {
  url: string;
  status?: number;
  errorText?: string;
}

/**
 * Check if a candidate failure URL matches the main-frame document URL.
 * Compares normalized origin and pathname (ignoring query/trailing slashes).
 */
export function isSameDocumentUrl(rawUrl: string, contextUrl: string): boolean {
  if (!rawUrl || !contextUrl) return false;
  if (rawUrl === contextUrl) return true;
  try {
    const rawParsed = new URL(rawUrl);
    const ctxParsed = new URL(contextUrl);
    if (rawParsed.origin.toLowerCase() !== ctxParsed.origin.toLowerCase()) return false;
    const rawPath = rawParsed.pathname.replace(/\/+$/, '') || '/';
    const ctxPath = ctxParsed.pathname.replace(/\/+$/, '') || '/';
    return rawPath === ctxPath;
  } catch {
    const strip = (s: string) => (s.split('#')[0] ?? '').split('?')[0]?.replace(/\/+$/, '').toLowerCase() ?? '';
    return strip(rawUrl) === strip(contextUrl);
  }
}

/**
 * Extract HTTP status code for the main document URL from recorded failures.
 */
export function extractDocumentHttpStatus(
  failures: unknown[] | undefined,
  contextUrl: string
): number | undefined {
  if (!Array.isArray(failures) || failures.length === 0) return undefined;
  for (const f of failures) {
    if (!f || typeof f !== 'object') continue;
    const rec = f as Record<string, unknown>;
    const rawUrl = typeof rec.validatedURL === 'string' && rec.validatedURL ? rec.validatedURL : typeof rec.url === 'string' ? rec.url : '';
    if (rec.isMainFrame === true || isSameDocumentUrl(rawUrl, contextUrl)) {
      const status = typeof rec.status === 'number' ? rec.status : undefined;
      if (typeof status === 'number' && status > 0) return status;
    }
  }
  return undefined;
}
/**
 * Filter first-party/theme-asset network failures for BrokenAssetScanner correlation.
 * Rejects ERR_ABORTED (-3) and third-party failures.
 */
export function extractCorrelatableAssetFailures(
  failures: unknown[] | undefined,
  contextUrl: string,
  assetHosts: readonly string[] = THEME_ASSET_HOSTS
): CorrelatableFailure[] {
  if (!Array.isArray(failures) || failures.length === 0) return [];
  return failures
    .filter((f): f is Record<string, unknown> => Boolean(f && typeof f === 'object'))
    .filter((f) => {
      const status = typeof f.status === 'number' ? f.status : typeof f.errorCode === 'number' ? f.errorCode : 0;
      const isRealFailure = (typeof f.errorCode === 'number' && f.errorCode < 0 && f.errorCode !== -3) || status >= 400;
      if (!isRealFailure) return false;

      const rawUrl = typeof f.validatedURL === 'string' && f.validatedURL ? f.validatedURL : typeof f.url === 'string' ? f.url : '';
      if (!rawUrl) return false;

      // Document's own URL response (status >= 400) is the page HTTP status, not a broken subresource asset
      if (f.isMainFrame === true || isSameDocumentUrl(rawUrl, contextUrl)) {
        return false;
      }
      if (typeof f.isFirstParty === 'boolean') {
        const origin = normalizeHostname(typeof f.origin === 'string' && f.origin ? f.origin : computeOrigin(rawUrl, contextUrl).origin);
        if (f.isFirstParty) return true;
        return isThemeAssetHost(origin, assetHosts);
      }
      const originInfo = computeOrigin(rawUrl, contextUrl);
      const origin = normalizeHostname(originInfo.origin);
      return originInfo.isFirstParty || isThemeAssetHost(origin, assetHosts);
    })
    .map((f) => {
      const rawUrl = typeof f.validatedURL === 'string' && f.validatedURL ? f.validatedURL : typeof f.url === 'string' ? f.url : '';
      const status = typeof f.status === 'number' ? f.status : typeof f.errorCode === 'number' ? f.errorCode : undefined;
      const errorText = typeof f.errorDescription === 'string' ? f.errorDescription : undefined;
      return {
        url: rawUrl,
        status,
        errorText,
      };
    })
    .filter((f) => f.url.length > 0);
}

/** Explicit reason code recorded when a theme CSS/JS asset fails transiently (CDN 5xx / timeout) across all bounded retries. */
export const TRANSIENT_ASSET_5XX_CODE = 'TRANSIENT_ASSET_5XX' as const;

export interface ThemeAssetNetworkCandidate {
  url?: string;
  validatedURL?: string;
  resourceType?: string;
  status?: number;
  errorCode?: number;
  errorText?: string;
  errorDescription?: string;
  failed?: boolean;
  canceled?: boolean;
  blockedReason?: string;
  isMainFrame?: boolean;
  origin?: string;
  isFirstParty?: boolean;
}

export interface TransientThemeAssetFailure {
  url: string;
  resourceType: 'stylesheet' | 'script';
  status?: number;
  errorCode?: number;
  errorText?: string;
  kind: 'http_5xx' | 'timeout';
}

const TRANSIENT_TIMEOUT_RE = /(?:ERR_(?:CONNECTION_)?TIMED_OUT|ETIMEDOUT|\btimed?\s*out\b)/i;

/**
 * Return 'stylesheet' or 'script' when a network candidate represents a theme CSS/JS resource,
 * otherwise null.
 */
export function classifyThemeCssJsResourceType(
  rawUrl: string,
  resourceType?: string
): 'stylesheet' | 'script' | null {
  const normType = typeof resourceType === 'string' ? resourceType.trim().toLowerCase() : '';
  if (normType === 'stylesheet') return 'stylesheet';
  if (normType === 'script') return 'script';
  const cleanPath = stripUrlQuery(rawUrl).toLowerCase();
  if (cleanPath.endsWith('.css')) return 'stylesheet';
  if (cleanPath.endsWith('.js') || cleanPath.endsWith('.mjs')) return 'script';
  return null;
}

function isFirstPartyOrThemeAsset(
  candidate: Pick<ThemeAssetNetworkCandidate, 'origin' | 'isFirstParty'>,
  rawUrl: string,
  contextUrl: string,
  assetHosts: readonly string[]
): { ok: boolean; origin: string; isFirstParty: boolean } {
  if (typeof candidate.isFirstParty === 'boolean') {
    const origin = normalizeHostname(
      typeof candidate.origin === 'string' && candidate.origin
        ? candidate.origin
        : computeOrigin(rawUrl, contextUrl).origin
    );
    return {
      ok: candidate.isFirstParty || isThemeAssetHost(origin, assetHosts),
      origin,
      isFirstParty: candidate.isFirstParty,
    };
  }
  const info = computeOrigin(rawUrl, contextUrl);
  const origin = normalizeHostname(info.origin);
  return {
    ok: info.isFirstParty || isThemeAssetHost(origin, assetHosts),
    origin,
    isFirstParty: info.isFirstParty,
  };
}

/**
 * Extract transient CDN/network failures (HTTP 5xx or timeout) on first-party / theme-asset
 * CSS and JS resources. Never classifies HTTP 4xx (e.g. 404 missing files), canceled/aborted
 * requests, CSP/tracker blocks, main-frame documents, or third-party resources as transient.
 */
export function extractTransientThemeAssetFailures(
  candidates: readonly unknown[] | undefined,
  contextUrl: string,
  assetHosts: readonly string[] = THEME_ASSET_HOSTS
): TransientThemeAssetFailure[] {
  if (!Array.isArray(candidates) || candidates.length === 0) return [];
  const results: TransientThemeAssetFailure[] = [];
  const seen = new Set<string>();
  for (const raw of candidates) {
    if (!raw || typeof raw !== 'object') continue;
    const c = raw as ThemeAssetNetworkCandidate;
    if (c.canceled === true || Boolean(c.blockedReason) || c.errorCode === -3) continue;
    const rawUrl = typeof c.validatedURL === 'string' && c.validatedURL
      ? c.validatedURL
      : typeof c.url === 'string' ? c.url : '';
    if (!rawUrl) continue;
    if (c.isMainFrame === true || isSameDocumentUrl(rawUrl, contextUrl)) continue;
    const resourceType = classifyThemeCssJsResourceType(rawUrl, c.resourceType);
    if (!resourceType) continue;
    if (!isFirstPartyOrThemeAsset(c, rawUrl, contextUrl, assetHosts).ok) continue;

    const status = typeof c.status === 'number' && Number.isFinite(c.status) ? c.status : undefined;
    const errorCode = typeof c.errorCode === 'number' && Number.isFinite(c.errorCode) ? c.errorCode : undefined;
    const rawErrorText = typeof c.errorText === 'string' && c.errorText
      ? c.errorText
      : typeof c.errorDescription === 'string' && c.errorDescription ? c.errorDescription : undefined;

    // 4xx (including 404 missing asset) is a real defect, never a transient network error.
    if (status !== undefined && status >= 400 && status < 500) continue;

    let kind: 'http_5xx' | 'timeout' | null = null;
    if (status !== undefined && status >= 500 && status <= 599) {
      kind = 'http_5xx';
    } else if (
      errorCode === -7 ||
      errorCode === -118 ||
      (rawErrorText !== undefined && TRANSIENT_TIMEOUT_RE.test(rawErrorText))
    ) {
      kind = 'timeout';
    }
    if (!kind) continue;

    const sanitizedUrl = stripUrlQuery(rawUrl);
    const key = `${sanitizedUrl}|${status ?? ''}|${kind}`;
    if (seen.has(key)) continue;
    seen.add(key);
    results.push({
      url: sanitizedUrl,
      resourceType,
      ...(status !== undefined ? { status } : {}),
      ...(errorCode !== undefined ? { errorCode } : {}),
      ...(rawErrorText ? { errorText: sanitizeDiagnosticText(rawErrorText) } : {}),
      kind,
    });
  }
  return results;
}

/**
 * Convert failed CDP NetworkLog entries for first-party / theme-asset CSS and JS files
 * (HTTP >= 400 or non-canceled, non-blocked load failure) into NetworkFailureLike records
 * so subresource HTTP 5xx and 404 responses are correlated into QA diagnostics and broken assets.
 */
export function extractNetworkLogThemeAssetFailures(
  entries: readonly unknown[] | undefined,
  contextUrl: string,
  assetHosts: readonly string[] = THEME_ASSET_HOSTS
): NetworkFailureLike[] {
  if (!Array.isArray(entries) || entries.length === 0) return [];
  const results: NetworkFailureLike[] = [];
  const seen = new Set<string>();
  for (const raw of entries) {
    if (!raw || typeof raw !== 'object') continue;
    const e = raw as ThemeAssetNetworkCandidate;
    if (e.canceled === true || Boolean(e.blockedReason) || e.errorCode === -3) continue;
    const rawUrl = typeof e.url === 'string' && e.url
      ? e.url
      : typeof e.validatedURL === 'string' ? e.validatedURL : '';
    if (!rawUrl) continue;
    if (e.isMainFrame === true || isSameDocumentUrl(rawUrl, contextUrl)) continue;
    if (!classifyThemeCssJsResourceType(rawUrl, e.resourceType)) continue;
    const originCheck = isFirstPartyOrThemeAsset(e, rawUrl, contextUrl, assetHosts);
    if (!originCheck.ok) continue;

    const status = typeof e.status === 'number' && Number.isFinite(e.status) ? e.status : undefined;
    const isHttpError = status !== undefined && status >= 400;
    const isLoadError = e.failed === true;
    if (!isHttpError && !isLoadError) continue;

    const sanitizedUrl = stripUrlQuery(rawUrl);
    const key = `${sanitizedUrl}|${status ?? e.errorText ?? 'failed'}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const errorDescription = isHttpError
      ? `HTTP ${status}${e.errorText ? ` ${e.errorText}` : ''}`
      : sanitizeDiagnosticText(e.errorText || e.errorDescription || 'Network load failed');
    results.push({
      validatedURL: rawUrl,
      ...(status !== undefined ? { status } : {}),
      errorCode: status !== undefined ? status : (typeof e.errorCode === 'number' ? e.errorCode : -2),
      errorDescription,
      isMainFrame: false,
      origin: originCheck.origin,
      isFirstParty: originCheck.isFirstParty,
    });
  }
  return results;
}
/**
 * Confine a caller-supplied workspace root to the authoritative workspace
 * root. Traversal candidates ("../../.."), stray absolute paths, and empty
 * values fall back to `defaultRoot` (Red Team Finding 12).
 */
export function confineWorkspaceRoot(candidate: string | undefined, defaultRoot: string): string {
  // Không có root uy quyền (empty/whitespace) → không confine được, giữ
  // back-compat: trả nguyên candidate. resolve('') trả cwd — KHÔNG dùng cwd
  // làm root confinement (bridge-only mode truyền '').
  if (!defaultRoot || !String(defaultRoot).trim()) return candidate || '';
  if (!candidate || !String(candidate).trim()) return defaultRoot;

  const resolveNormalized = (value: string): string => {
    try {
      // Luôn resolve (kể cả absolute): path.resolve chuẩn hoá ".." nên
      // "C:\root\..\..\Windows" không thể qua được prefix check (traversal).
      const resolved = resolve(String(value));
      return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    } catch {
      return '';
    }
  };

  const root = resolveNormalized(defaultRoot);

  let resolvedCandidate = '';
  try {
    resolvedCandidate = resolve(String(candidate));
  } catch {
    return defaultRoot;
  }
  const normalizedCandidate = resolveNormalized(String(candidate));
  const sep = process.platform === 'win32' ? '\\' : '/';
  const inside = normalizedCandidate === root || normalizedCandidate.startsWith(`${root}${sep}`);
  return inside ? resolvedCandidate : defaultRoot;
}

export interface StrictWorkspaceRoot {
  /** Root to use: the confined candidate, or `defaultRoot` when the candidate was refused. */
  root: string;
  /** The caller-supplied value, '' when none was given. */
  requested: string;
  /** True only when a non-empty candidate was replaced by `defaultRoot`. */
  redirected: boolean;
}

/**
 * Same confinement as {@link confineWorkspaceRoot}, but reports whether a caller-supplied root
 * was swapped for `defaultRoot`. Callers that write evidence into the resolved root must refuse
 * a redirected run: a receipt filed under a root the caller never named misattributes the proof.
 */
export function confineWorkspaceRootStrict(candidate: string | undefined, defaultRoot: string): StrictWorkspaceRoot {
  const requested = typeof candidate === 'string' ? candidate : '';
  const root = confineWorkspaceRoot(candidate, defaultRoot);
  if (!String(defaultRoot || '').trim() || !requested.trim()) return { root, requested, redirected: false };
  const key = (value: string): string => {
    const resolved = resolve(value);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  const redirected = key(root) === key(defaultRoot) && key(requested) !== key(defaultRoot);
  return { root, requested, redirected };
}

/** Where Leader job folders live; the same default and `LEADER_JOBS_ROOT` override the Leader hook and ledger CLI use. */
const DEFAULT_LEADER_JOBS_ROOT = 'E:/Work/scratch/leader';

/**
 * Absolute directories, besides the session's workspace root, that file arguments (`expressionFile`,
 * `saveTo`, `outputPath`) may name: the Leader jobs root plus every absolute entry of the `;`-separated
 * `ANTIFAN_EXTRA_FILE_ROOTS`. Relative entries are dropped: a relative root would depend on the process
 * working directory. Read per call so an override takes effect without a restart.
 */

export function extraFileRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  const jobs = env.LEADER_JOBS_ROOT?.trim();
  const roots = [resolve(jobs && jobs.length > 0 ? jobs : DEFAULT_LEADER_JOBS_ROOT)];
  for (const entry of String(env.ANTIFAN_EXTRA_FILE_ROOTS ?? '').split(';')) {
    const trimmed = entry.trim();
    if (!trimmed || !isAbsolute(trimmed)) continue;
    const resolved = resolve(trimmed);
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (!roots.some((known) => (process.platform === 'win32' ? known.toLowerCase() : known) === key)) roots.push(resolved);
  }
  return roots;
}

/** Extensions a tool may write (or overwrite) under an extra root: evidence artifacts, never source or scripts. */
export const EXTRA_ROOT_WRITE_EXTENSIONS: readonly string[] = ['.png', '.jpg', '.jpeg', '.webp', '.html', '.htm', '.json', '.txt', '.md', '.csv'];

const EXTRA_ROOT_FORBIDDEN_SEGMENTS: readonly string[] = ['.git', '.omp', '.ssh', 'node_modules'];
const EXTRA_ROOT_FORBIDDEN_SUFFIXES: readonly string[] = ['.pem', '.key', '.pfx'];
/** File-name endings of the notes a Leader job keeps next to its ledger. */
const EXTRA_ROOT_LEDGER_SUFFIXES: readonly string[] = ['.report.md', '.prompt.md', '.followup.md'];

/** True for the file names a Leader job owns (its ledger and prompt/report/follow-up notes), whatever the folder. */
export function isLeaderLedgerFileName(name: string): boolean {
  const base = name.replace(/[. ]+$/, '').toLowerCase();
  return base === 'job.json' || EXTRA_ROOT_LEDGER_SUFFIXES.some((suffix) => base.endsWith(suffix));
}

/** Written files of these types are text a person or script keeps: an existing one is never overwritten, only an image or html artifact is. */
export const EXTRA_ROOT_NO_OVERWRITE_EXTENSIONS: readonly string[] = ['.json', '.md', '.txt', '.csv'];

/**
 * Why a path below an extra root is refused on its name alone, or null. `segments` are the path's
 * folder and file names below the root (the last one is the file). Windows drops trailing dots and
 * spaces from a name, so `.git.` is `.git`: they are stripped before comparing.
 */
export function extraRootNameRefusal(segments: readonly string[], mode: 'read' | 'write'): string | null {
  if (segments.length < 2) return 'the file must sit in a folder below the root (<root>/<folder>/...), not directly in it';
  for (const raw of segments) {
    const name = raw.replace(/[. ]+$/, '').toLowerCase();
    if (EXTRA_ROOT_FORBIDDEN_SEGMENTS.includes(name) || name.startsWith('.env')) return `'${raw}' is a protected name`;
  }
  const last = segments[segments.length - 1] ?? '';
  const base = last.replace(/[. ]+$/, '').toLowerCase();
  if (base === 'id_rsa' || EXTRA_ROOT_FORBIDDEN_SUFFIXES.some((suffix) => base.endsWith(suffix))) return `'${last}' looks like key material`;
  if (mode === 'write') {
    // A Leader job owns its ledger and prompt/report files; a tool write there would corrupt them.
    if (isLeaderLedgerFileName(last)) return `'${last}' is a Leader job file that tools never write`;
    const dot = base.lastIndexOf('.');
    const extension = dot >= 0 ? base.slice(dot) : '';
    if (!EXTRA_ROOT_WRITE_EXTENSIONS.includes(extension)) return `only ${EXTRA_ROOT_WRITE_EXTENSIONS.join(' ')} files may be written there`;
  }
  return null;
}
