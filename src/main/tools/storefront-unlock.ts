/**
 * Storefront `/password` unlock for the bound tab (`theme.unlock_storefront`).
 *
 * A password-protected Haravan or Shopify storefront answers every route with `/password`. This
 * module clears that wall with ONE form submission and proves the result by what the tab loads
 * afterwards. It never touches a CAPTCHA or Turnstile widget: when the wall page carries one, the
 * run is refused as ANTI_BOT_CHALLENGE and a person has to clear it.
 *
 * Safety properties (each pinned by test/main/storefront-unlock.test.ts):
 *  - One attempt per storefront host at a time. A second caller for the same host waits for the
 *    in-flight attempt instead of firing a duplicate `POST /password` (Shopify answers repeated
 *    posts with HTTP 429).
 *  - A host whose attempt just failed (wrong password, HTTP 429/403) refuses new attempts for a
 *    cooldown window instead of being hammered.
 *  - The workspace default password (`haravan`) is tried at most once per host and only on Haravan.
 *    Shopify never auto-guesses: an explicit password is required.
 *  - Success is read from the document the tab ends up on (path is not `/password`, no storefront
 *    password form left). The `storefront_digest` cookie is HttpOnly, so `document.cookie` can
 *    never prove it, and a `fetch` that follows the redirect manually reports `opaqueredirect`
 *    with status 0, which is not a failure.
 *  - The password never appears in a result, error, detail or log line. The only place it exists
 *    outside this process's memory is the page-side submit script handed to the tab.
 */
import { BrowserTarget, CapabilityError } from '../../shared/control-plane-contracts';
import { antiBotChallengeError, classifyAntiBotUrl } from './anti-bot-challenge';
import { AUTH_ROUTE_RE } from '../qa/theme-qa-workflow';

export type StorefrontPlatform = 'haravan' | 'shopify';

/** Workspace default storefront password on Haravan stores. Tried at most once per host. */
const HARAVAN_DEFAULT_PASSWORD = 'haravan';

/** After a rejected password the host is left alone for this long. */
export const UNLOCK_WRONG_PASSWORD_COOLDOWN_MS = 60_000;
/** After HTTP 429 / 403 the host is left alone for this long. */
export const UNLOCK_RATE_LIMIT_COOLDOWN_MS = 5 * 60_000;
const MAX_PASSWORD_LENGTH = 512;
const NAVIGATE_TIMEOUT_MS = 25_000;
/** The one auth route this tool opens (a subset of AUTH_ROUTE_RE). */
const PASSWORD_PATH_RE = /^\/password(?:[/?#]|$)/i;

/** Narrow slice of BrowserControlPort this module drives (kept structural so tests can fake it). */
export interface StorefrontUnlockBrowser {
  eval(target: BrowserTarget, expression: string, explicitTabId?: string): Promise<unknown>;
  navigate(
    target: BrowserTarget,
    url: string,
    explicitTabId?: string,
    options?: { timeoutMs?: number; softTimeout?: boolean }
  ): Promise<{ committedUrl?: string } | unknown>;
}

export interface StorefrontUnlockParams {
  tabId?: string;
  password?: string;
  platform?: StorefrontPlatform;
}

export interface StorefrontUnlockResult {
  unlocked: true;
  /** True when this call submitted nothing: the storefront was already open, or another caller's attempt opened it. */
  alreadyUnlocked: boolean;
  platform: StorefrontPlatform | 'unknown';
  host: string;
  /** Origin and path of the document the tab settled on; query and fragment are dropped. */
  finalUrl: string;
  /** Present only when this call submitted the form. */
  usedDefaultPassword?: boolean;
  /** True when this call waited for another caller's attempt on the same host. */
  joinedInFlight?: boolean;
}

interface PageState {
  href: string;
  origin: string;
  host: string;
  protocol: string;
  pathname: string;
  wallForm: boolean;
  captcha: boolean;
  shopifyFormType: boolean;
  shopifyGlobal: boolean;
  haravanGlobal: boolean;
  haravanAsset: boolean;
}

interface Cooldown {
  until: number;
  reason: 'wrong-password' | 'rate-limited';
}

/** Per-host bookkeeping; one instance per process is the point (workers share one host). */
export class StorefrontUnlockState {
  readonly inFlight = new Map<string, Promise<boolean>>();
  readonly cooldowns = new Map<string, Cooldown>();
  readonly defaultTried = new Set<string>();
  constructor(readonly now: () => number = Date.now) {}
  reset(): void {
    this.inFlight.clear();
    this.cooldowns.clear();
    this.defaultTried.clear();
  }
}

const defaultState = new StorefrontUnlockState();

/** Test seam: forget every per-host lock, cooldown and default-password record. */
export function resetStorefrontUnlockStateForTests(): void {
  defaultState.reset();
}

const WALL_FORM_PREDICATE = `(f) => {
    let p = '';
    try { p = new URL(f.getAttribute('action') || loc.href, loc.href).pathname; } catch (e) {}
    const stf = f.querySelector('input[name="form_type"][value="storefront_password"]');
    const pw = f.querySelector('input[type="password"], input[name="password"]');
    return Boolean(stf) || (Boolean(pw) && /\\/password\\/?$/i.test(p));
  }`;

/** Reads where the tab is and whether it shows the storefront password wall. No cookies, no mutation. */
export const STOREFRONT_UNLOCK_INSPECT_SCRIPT = `/*antifan:storefront-unlock:inspect*/ (() => {
  const loc = window.location;
  const has = (sel) => { try { return document.querySelector(sel) !== null; } catch (e) { return false; } };
  const isWall = ${WALL_FORM_PREDICATE};
  const wall = Array.from(document.querySelectorAll('form')).some(isWall);
  return {
    href: loc.href,
    origin: loc.origin,
    host: loc.host,
    protocol: loc.protocol,
    pathname: loc.pathname,
    wallForm: wall,
    captcha: has('.cf-turnstile, [data-sitekey], iframe[src*="challenges.cloudflare.com"], iframe[src*="hcaptcha"], .g-recaptcha, iframe[src*="recaptcha"]'),
    shopifyFormType: has('input[name="form_type"][value="storefront_password"]'),
    shopifyGlobal: typeof window.Shopify !== 'undefined',
    haravanGlobal: typeof window.Haravan !== 'undefined',
    haravanAsset: has('script[src*="hstatic.net"], link[href*="hstatic.net"]')
  };
})()`;

/**
 * Builds the page-side submit expression. The password is a trailing JSON literal so it sits far
 * past the 80-character expression preview the eval path echoes into timeout messages.
 */
function buildSubmitScript(password: string): string {
  return `/*antifan:storefront-unlock:submit*/ (async (pw) => {
  const loc = window.location;
  const isWall = ${WALL_FORM_PREDICATE};
  const form = Array.from(document.querySelectorAll('form')).find(isWall) || null;
  const body = new URLSearchParams();
  let action = '/password';
  let fieldName = 'password';
  if (form) {
    action = form.getAttribute('action') || '/password';
    for (const entry of new FormData(form).entries()) { if (typeof entry[1] === 'string') body.append(entry[0], entry[1]); }
    const field = form.querySelector('input[type="password"], input[name="password"]');
    if (field && field.getAttribute('name')) fieldName = field.getAttribute('name');
  } else {
    body.set('form_type', 'storefront_password');
    body.set('utf8', '\\u2713');
  }
  body.set(fieldName, pw);
  let url;
  try { url = new URL(action, loc.href); } catch (e) { return { error: 'bad-action' }; }
  if (url.origin !== loc.origin) return { error: 'cross-origin-action' };
  const res = await fetch(url.href, {
    method: 'POST',
    body: body.toString(),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    credentials: 'same-origin',
    redirect: 'manual'
  });
  return { status: res.status, type: res.type };
})(${JSON.stringify(password)})`;
}

function invalid(message: string, details?: Record<string, unknown>): CapabilityError {
  return new CapabilityError('INVALID_ARGUMENT', `theme.unlock_storefront: ${message}`, details);
}

function parseParams(raw: unknown): StorefrontUnlockParams {
  const params = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const out: StorefrontUnlockParams = {};
  if (params.tabId !== undefined) {
    if (typeof params.tabId !== 'string' || !params.tabId.trim()) throw invalid('tabId must be a non-empty string');
    out.tabId = params.tabId.trim();
  }
  if (params.platform !== undefined) {
    if (params.platform !== 'haravan' && params.platform !== 'shopify') throw invalid("platform must be 'haravan' or 'shopify'");
    out.platform = params.platform;
  }
  if (params.password !== undefined) {
    if (typeof params.password !== 'string' || params.password.length === 0) throw invalid('password must be a non-empty string when supplied');
    if (params.password.length > MAX_PASSWORD_LENGTH) throw invalid(`password is longer than ${MAX_PASSWORD_LENGTH} characters`);
    out.password = params.password;
  }
  return out;
}

function asPageState(value: unknown): PageState {
  const v = value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
  if (!v || typeof v.href !== 'string' || typeof v.host !== 'string' || typeof v.pathname !== 'string') {
    throw new CapabilityError('EXECUTION_ERROR', 'theme.unlock_storefront: the tab did not report its location', { cause: 'inspect-failed' });
  }
  return {
    href: v.href,
    origin: typeof v.origin === 'string' ? v.origin : '',
    host: v.host.toLowerCase(),
    protocol: typeof v.protocol === 'string' ? v.protocol : '',
    pathname: v.pathname,
    wallForm: v.wallForm === true,
    captcha: v.captcha === true,
    shopifyFormType: v.shopifyFormType === true,
    shopifyGlobal: v.shopifyGlobal === true,
    haravanGlobal: v.haravanGlobal === true,
    haravanAsset: v.haravanAsset === true,
  };
}

/** Haravan, Shopify, or unknown when neither the host nor the page says. Never guessed from the password. */
export function detectStorefrontPlatform(
  page: Pick<PageState, 'host' | 'shopifyFormType' | 'shopifyGlobal' | 'haravanGlobal' | 'haravanAsset'>,
  explicit?: StorefrontPlatform
): StorefrontPlatform | 'unknown' {
  if (explicit) return explicit;
  const host = page.host.toLowerCase();
  if (host.endsWith('.myharavan.com')) return 'haravan';
  if (host.endsWith('.myshopify.com')) return 'shopify';
  if (page.haravanGlobal && !page.shopifyFormType) return 'haravan';
  if (page.shopifyFormType || (page.shopifyGlobal && !page.haravanGlobal)) return 'shopify';
  if (page.haravanAsset) return 'haravan';
  return 'unknown';
}

const onWall = (page: PageState): boolean => PASSWORD_PATH_RE.test(page.pathname) || page.wallForm;

const originOf = (page: PageState): string => page.origin || `${page.protocol}//${page.host}`;

function finalUrlOf(page: PageState): string {
  return `${originOf(page)}${page.pathname}`;
}

function resultFor(page: PageState, platform: StorefrontPlatform | 'unknown', extra: Partial<StorefrontUnlockResult>): StorefrontUnlockResult {
  return { unlocked: true, alreadyUnlocked: true, platform, host: page.host, finalUrl: finalUrlOf(page), ...extra };
}

/** Scrubs `secret` from an error that came back through the eval path; the code survives, details do not. */
function scrubbedError(error: unknown, secret: string): CapabilityError {
  const message = error instanceof Error ? error.message : String(error);
  const clean = message.split(secret).join('[redacted]');
  const code = error instanceof CapabilityError ? error.code : 'EXECUTION_ERROR';
  const cause = error instanceof CapabilityError && typeof error.details?.cause === 'string' ? { cause: error.details.cause } : undefined;
  return new CapabilityError(code, clean, cause);
}

/**
 * Opens the storefront password wall on `target`'s tab, or proves it is not closed.
 *
 * @param state per-host lock and cooldown record; defaults to the process-wide one.
 */
export async function unlockStorefront(
  browser: StorefrontUnlockBrowser,
  target: BrowserTarget,
  rawParams: unknown,
  state: StorefrontUnlockState = defaultState
): Promise<StorefrontUnlockResult> {
  const params = parseParams(rawParams);
  const inspect = async (): Promise<PageState> =>
    asPageState(await browser.eval(target, STOREFRONT_UNLOCK_INSPECT_SCRIPT, params.tabId));

  let page = await inspect();
  if (page.protocol !== 'http:' && page.protocol !== 'https:') {
    throw invalid('the tab is not on an http(s) storefront', { cause: 'not-http', recovery: 'navigate the tab to the storefront URL first' });
  }
  const platform = detectStorefrontPlatform(page, params.platform);
  const host = page.host;

  if (!onWall(page)) {
    if (!AUTH_ROUTE_RE.test(page.pathname)) return resultFor(page, platform, {});
    // Another auth page (/account/login, /challenge): the wall may still sit behind `/`.
    await browser.navigate(target, `${originOf(page)}/`, params.tabId, { timeoutMs: NAVIGATE_TIMEOUT_MS, softTimeout: true });
    page = await inspect();
    if (!onWall(page)) return resultFor(page, platform, {});
  }

  if (page.captcha) {
    throw antiBotChallengeError(
      { host, path: PASSWORD_PATH_RE.test(page.pathname) ? '/password' : page.pathname, marker: 'verify-captcha' },
      { recovery: 'The storefront password page carries a CAPTCHA widget. Ask the user to clear it by hand in the AntiFan window; this tool never touches it.' }
    );
  }

  // Joining an attempt another caller already has in flight beats a second POST.
  let joined = false;
  for (let waiting = state.inFlight.get(host); waiting; waiting = state.inFlight.get(host)) {
    joined = true;
    const ok = await waiting.catch(() => false);
    if (ok) {
      await browser.navigate(target, `${originOf(page)}/`, params.tabId, { timeoutMs: NAVIGATE_TIMEOUT_MS, softTimeout: true });
      const after = await inspect();
      if (!onWall(after)) return resultFor(after, platform, { joinedInFlight: true });
      page = after;
    }
  }

  const cooldown = state.cooldowns.get(host);
  if (cooldown && cooldown.until > state.now()) {
    const retryAfterMs = cooldown.until - state.now();
    throw new CapabilityError(
      'POLICY_DENIED',
      `theme.unlock_storefront: ${host} refused the last attempt (${cooldown.reason}); not retrying for ${Math.ceil(retryAfterMs / 1000)}s so the store does not lock this browser out`,
      {
        cause: cooldown.reason === 'rate-limited' ? 'unlock-rate-limited' : 'unlock-cooldown',
        host,
        retryAfterMs,
        retryable: false,
        ...(joined ? { joinedInFlight: true } : {}),
        recovery: 'Wait for the cooldown, then call again with the explicit storefront password from the store owner. Do not loop.',
      }
    );
  }

  // Password policy runs before any network traffic.
  let password = params.password;
  let usedDefaultPassword = false;
  if (password === undefined) {
    if (platform === 'haravan') {
      if (state.defaultTried.has(host)) {
        throw invalid(`the default Haravan storefront password was already tried once on ${host}; pass the explicit password`, {
          cause: 'default-password-exhausted',
          host,
          recovery: 'Ask the store owner for the storefront password and call again with password.',
        });
      }
      password = HARAVAN_DEFAULT_PASSWORD;
      usedDefaultPassword = true;
    } else if (platform === 'shopify') {
      throw invalid('a Shopify storefront needs an explicit password (it is never guessed)', {
        cause: 'password-required',
        platform,
        host,
        recovery: 'Pass password with the storefront password the store owner supplied.',
      });
    } else {
      throw invalid('the platform could not be detected from the tab; pass platform and, for Shopify, password', {
        cause: 'platform-unknown',
        host,
        recovery: "Pass platform: 'haravan' to try the workspace default once, or password for any store.",
      });
    }
  }
  const secret = password;

  const attempt = (async (): Promise<boolean> => {
    if (usedDefaultPassword) state.defaultTried.add(host);
    let submitted: unknown;
    try {
      submitted = await browser.eval(target, buildSubmitScript(secret), params.tabId);
    } catch (error) {
      throw scrubbedError(error, secret);
    }
    const reply = submitted && typeof submitted === 'object' ? (submitted as Record<string, unknown>) : {};
    if (typeof reply.error === 'string') {
      throw new CapabilityError('EXECUTION_ERROR', `theme.unlock_storefront: the password form could not be submitted (${reply.error})`, { cause: reply.error, host });
    }
    const status = typeof reply.status === 'number' ? reply.status : 0;
    // 429 and 403 are the store telling this browser to stop; opaqueredirect (status 0) is the normal success shape.
    if (status === 429 || status === 403) {
      state.cooldowns.set(host, { until: state.now() + UNLOCK_RATE_LIMIT_COOLDOWN_MS, reason: 'rate-limited' });
      throw new CapabilityError(
        'POLICY_DENIED',
        `theme.unlock_storefront: ${host} answered HTTP ${status} to the password form; not retrying for ${UNLOCK_RATE_LIMIT_COOLDOWN_MS / 1000}s`,
        { cause: 'unlock-rate-limited', host, status, retryable: false, recovery: 'Stop. Wait several minutes and ask the user before another attempt.' }
      );
    }
    await browser.navigate(target, `${originOf(page)}/`, params.tabId, { timeoutMs: NAVIGATE_TIMEOUT_MS, softTimeout: true });
    const after = await inspect();
    const challenge = classifyAntiBotUrl(after.href);
    if (challenge) throw antiBotChallengeError(challenge);
    if (onWall(after)) {
      state.cooldowns.set(host, { until: state.now() + UNLOCK_WRONG_PASSWORD_COOLDOWN_MS, reason: 'wrong-password' });
      page = after;
      return false;
    }
    state.cooldowns.delete(host);
    state.defaultTried.delete(host);
    page = after;
    return true;
  })();
  state.inFlight.set(host, attempt);
  let accepted: boolean;
  try {
    accepted = await attempt;
  } finally {
    if (state.inFlight.get(host) === attempt) state.inFlight.delete(host);
  }

  if (!accepted) {
    throw new CapabilityError(
      'AUTHENTICATION_DENIED',
      `UNLOCK_FAILED: theme.unlock_storefront: ${host} did not accept the storefront password${usedDefaultPassword ? ' (the workspace default, tried once)' : ''}`,
      {
        cause: 'UNLOCK_FAILED',
        host,
        platform,
        ...(usedDefaultPassword ? { defaultPasswordTried: true } : {}),
        retryable: false,
        cooldownMs: UNLOCK_WRONG_PASSWORD_COOLDOWN_MS,
        recovery: 'Ask the store owner for the storefront password and call again with password after the cooldown. Do not loop.',
      }
    );
  }
  return resultFor(page, platform, { alreadyUnlocked: false, usedDefaultPassword, ...(joined ? { joinedInFlight: true } : {}) });
}
