// Protects a durable jar's Google session from Chromium cookie-limit purges.
//
// Chromium keeps at most ~180 cookies per registrable domain and purges the
// least-useful ones when a write would cross it. Every `*.google.com`
// subdomain shares one budget with the account session, so a profile jar that
// browses a lot of Google surfaces (gemini, aistudio, one, workspace, mail)
// stays at the cap and every page view triggers another purge. The measured
// sequence escalates `_ga` -> `SIDCC` (observed 188 evictions in ~1 day on
// persist:profile-profile-2, main.log 2026-11-25..26); `SID` sits in the same
// purge bucket, which reads as "Gmail logs itself out".
//
// Three defences, all driven by the `cookies.on('changed')` listener:
//
// 1. Session restore: a STATIC sign-in cookie (`SID` family, `LSID`, `OSID`,
//    `__Host-GAPS`, `__Host-MAIL_SSID`, `GMAIL_AT`, `__Secure-*PSID`) removed with
//    cause `evicted` is re-set with the value the store just reported — the page
//    re-fetches it harmlessly anyway, and the eviction stops being a sign-out. An
//    eviction caused by Google itself (`overwrite`, `expired`, `explicit`) is a
//    real sign-out and is never undone.
//
//    ROTATING freshness tokens (`SIDCC`, `*PSIDCC`, `*PSIDTS`, `*PSIDRTS`) are
//    never replayed: the value the store reports is already stale, and writing it
//    back makes Google see a rotated token it did not issue. The skip is
//    journaled (`rotating-token`) so main.log still shows the jar is under pressure.
//
// 2. Analytics pruning: removed cookies are ALSO deleted proactively —
//    `_ga*`, `_gcl_*`, `_gac_*`, `__utm*` on any Google domain are deleted on
//    a debounce, keeping the domain's count away from the 180 cap so Chromium
//    stops purging at all. Only the analytics families are deleted; their
//    absence costs a GA visit distinction, never a session. `NID`, `OTZ`, `SOCS`,
//    `AEC`, `DV` and `CONSENT` are NOT analytics: they are the device/integrity
//    cookies Google ties to the session, and deleting them signs it out.
//
// 3. Jar pressure (`armCookieJarPressureGuard`): Chromium also caps a whole cookie
//    store at ~3300 and purges the least-recently-used when it is crossed, which
//    is how `storefront_digest` and Google cookies disappear in a busy profile
//    jar. Past 2000 cookies tracking/expired garbage is pruned first, then
//    non-auth storefront UI cookies; auth, Google and `storefront_digest` are
//    never candidates.
//
// A jar that does not touch Google keeps neither of the first two: both arms
// check `isGoogleDomain` before acting.

import { buildCookieSetDetails, type CapsuleMigrationCookie, type CookieSetDetails } from './capsule-partition-migration';
import { isGoogleDomain } from './google-auth-identity';
import { isGoogleFamilyHost } from '../../shared/identity-cookie-patterns';

export const GOOGLE_RESTORE_COOLDOWN_MS = 3000;
export const GOOGLE_ANALYTICS_PRUNE_DEBOUNCE_MS = 2000;
/** Re-arm the per-domain prune no sooner than this, so a busy jar does not delete on every change. */
export const GOOGLE_ANALYTICS_PRUNE_PERIOD_MS = 60_000;

export interface GoogleAuthCookieGuardTarget {
  cookies: {
    on: (event: 'changed', listener: (...args: unknown[]) => void) => unknown;
    set: (details: CookieSetDetails) => Promise<void>;
    get?: (filter: { domain?: string }) => Promise<unknown[]>;
    remove?: (url: string, name: string) => Promise<void>;
  };
}

export interface GoogleAuthCookieGuardRecord {
  partition: string;
  action:
    | 'session-restored'
    | 'session-restore-skipped'
    | 'session-restore-failed'
    | 'analytics-pruned'
    | 'analytics-prune-failed';
  domain: string;
  name?: string;
  count?: number;
  reason?: string;
}

export type GoogleAuthCookieGuardSink = (record: GoogleAuthCookieGuardRecord) => void;

export interface GoogleAuthCookieGuardOptions {
  cooldownMs?: number;
  pruneDebounceMs?: number;
  prunePeriodMs?: number;
  now?: () => number;
  /** Injectable for tests; defaults to a live `cookies.get`+`cookies.remove` sweep. */
  pruneAnalytics?: () => Promise<number>;
}

/** Sign-in family: session cookies + the DBS/xsrf satellites that share their purge bucket. */
export function isGoogleSessionCookieName(name: string): boolean {
  if (/^(SID|HSID|SSID|APISID|SAPISID|LSID|SIDCC|SIDTS|SIDRTS|OSID|LOGIN_INFO|ACCOUNT_CHOOSER|GMAIL_AT|COMPASS)$/.test(name)) return true;
  if (/^__Secure-[13]P(SID|APISID|SIDTS|SIDRTS|SIDCC)$/.test(name)) return true;
  if (name === '__Secure-OSID') return true;
  if (/^__Host-(GAPS|[13]PLSID|MAIL_SSID|OSID)$/.test(name)) return true;
  return false;
}

/**
 * Freshness tokens Google rotates on its own schedule. Their evicted value is stale by the time
 * the store reports it, so it must never be written back.
 */
export function isGoogleRotatingTokenName(name: string): boolean {
  return /^(SIDCC|SIDTS|SIDRTS)$/.test(name) || /^__Secure-[13]P(SIDCC|SIDTS|SIDRTS)$/.test(name);
}

/** Analytics/ads families safe to drop on Google domains: visit identity only, never auth. */
export function isGoogleAnalyticsCookieName(name: string): boolean {
  return /^(_ga|_gac_|_gcl_|_gat_|_gid$|__utm|AMP_TOKEN)/.test(name)
    ? !isGoogleSessionCookieName(name)
    : false;
}

const SAME_SITE: Record<string, true> = { unspecified: true, no_restriction: true, lax: true, strict: true };

const guardArmed = new WeakSet<object>();

function readCookie(raw: unknown): (CapsuleMigrationCookie & { domain: string; path: string }) | null {
  if (!raw || typeof raw !== 'object') return null;
  const c = raw as Record<string, unknown>;
  if (typeof c.name !== 'string' || typeof c.value !== 'string' || typeof c.domain !== 'string' || !c.domain) return null;
  const sameSite = typeof c.sameSite === 'string' && SAME_SITE[c.sameSite]
    ? (c.sameSite as CapsuleMigrationCookie['sameSite'])
    : undefined;
  return {
    name: c.name,
    value: c.value,
    domain: c.domain,
    path: typeof c.path === 'string' && c.path ? c.path : '/',
    secure: c.secure === true,
    httpOnly: c.httpOnly === true,
    ...(typeof c.expirationDate === 'number' ? { expirationDate: c.expirationDate } : {}),
    ...(sameSite ? { sameSite } : {}),
  };
}

export function armGoogleAuthCookieGuard(
  target: GoogleAuthCookieGuardTarget | null | undefined,
  partition: string,
  sink: GoogleAuthCookieGuardSink,
  options: GoogleAuthCookieGuardOptions = {}
): boolean {
  if (!target || typeof target !== 'object') return false;
  const { cookies } = target;
  if (typeof cookies?.on !== 'function' || typeof cookies.set !== 'function') return false;
  if (guardArmed.has(target)) return false;
  guardArmed.add(target);

  const cooldownMs = options.cooldownMs ?? GOOGLE_RESTORE_COOLDOWN_MS;
  const pruneDebounceMs = options.pruneDebounceMs ?? GOOGLE_ANALYTICS_PRUNE_DEBOUNCE_MS;
  const prunePeriodMs = options.prunePeriodMs ?? GOOGLE_ANALYTICS_PRUNE_PERIOD_MS;
  const now = options.now ?? Date.now;
  const lastRestoreAt = new Map<string, number>();

  const emit = (record: GoogleAuthCookieGuardRecord): void => {
    try {
      sink(record);
    } catch {
      // A diagnostic write must never break the cookie store listener.
    }
  };

  // Records carry domain+name only: session secret values must never reach a log.
  const restore = (cookie: CapsuleMigrationCookie & { domain: string; path: string }): void => {
    let pending: Promise<void>;
    try {
      pending = cookies.set(buildCookieSetDetails(cookie));
    } catch (err) {
      emit({ partition, action: 'session-restore-failed', domain: cookie.domain, name: cookie.name, reason: err instanceof Error ? err.message : String(err) });
      return;
    }
    pending.then(
      () => emit({ partition, action: 'session-restored', domain: cookie.domain, name: cookie.name }),
      (err: unknown) => emit({ partition, action: 'session-restore-failed', domain: cookie.domain, name: cookie.name, reason: err instanceof Error ? err.message : String(err) })
    );
  };

  const defaultPrune = async (): Promise<number> => {
    if (typeof cookies.get !== 'function' || typeof cookies.remove !== 'function') return 0;
    let removed = 0;
    const domains = ['google.com', 'youtube.com'];
    for (const domain of domains) {
      let list: unknown[];
      try {
        list = await cookies.get({ domain });
      } catch {
        continue;
      }
      for (const raw of list) {
        const cookie = readCookie(raw);
        if (!cookie || !isGoogleAnalyticsCookieName(cookie.name)) continue;
        const host = cookie.domain.replace(/^\./, '');
        const url = `${cookie.secure ? 'https' : 'http'}://${host}${cookie.path || '/'}`;
        try {
          await cookies.remove(url, cookie.name);
          removed += 1;
        } catch {
          // One failed delete must not stop the sweep.
        }
      }
    }
    return removed;
  };

  let pruneTimer: NodeJS.Timeout | undefined;
  let lastPruneAt = 0;
  const schedulePrune = (): void => {
    if (pruneTimer) return;
    if (now() - lastPruneAt < prunePeriodMs) return;
    pruneTimer = setTimeout(() => {
      pruneTimer = undefined;
      const run = options.pruneAnalytics ?? defaultPrune;
      lastPruneAt = now();
      Promise.resolve()
        .then(run)
        .then((count) => {
          if (count > 0) emit({ partition, action: 'analytics-pruned', domain: 'google.com', count });
        })
        .catch((err: unknown) => emit({ partition, action: 'analytics-prune-failed', domain: 'google.com', reason: err instanceof Error ? err.message : String(err) }));
    }, pruneDebounceMs);
    pruneTimer.unref?.();
  };

  cookies.on('changed', (...args: unknown[]) => {
    const [, raw, cause, removed] = args;
    const cookie = readCookie(raw);
    if (!cookie || !isGoogleDomain(cookie.domain)) return;

    // Any Google-domain write is a chance to drop analytics before the next purge.
    if (removed === false && isGoogleAnalyticsCookieName(cookie.name)) schedulePrune();

    if (removed !== true || cause !== 'evicted' || !isGoogleSessionCookieName(cookie.name)) return;
    const at = now();
    if (typeof cookie.expirationDate === 'number' && cookie.expirationDate * 1000 <= at) {
      emit({ partition, action: 'session-restore-skipped', domain: cookie.domain, name: cookie.name, reason: 'expired' });
      return;
    }
    if (isGoogleRotatingTokenName(cookie.name)) {
      // Never replay a rotated token: the reported value is already stale. The record keeps
      // the pressure visible in main.log without touching the jar.
      emit({ partition, action: 'session-restore-skipped', domain: cookie.domain, name: cookie.name, reason: 'rotating-token' });
      schedulePrune();
      return;
    }
    const key = `${cookie.domain}|${cookie.path}|${cookie.name}`;
    const last = lastRestoreAt.get(key);
    if (last !== undefined && at - last < cooldownMs) {
      emit({ partition, action: 'session-restore-skipped', domain: cookie.domain, name: cookie.name, reason: 'cooldown' });
      return;
    }
    lastRestoreAt.set(key, at);
    restore(cookie);
    schedulePrune();
  });
  return true;
}

// ---------------------------------------------------------------------------
// Jar pressure
// ---------------------------------------------------------------------------

/** Chromium purges the least-recently-used cookies of a store once it crosses ~3300. */
export const COOKIE_JAR_PRUNE_THRESHOLD = 2000;
export const COOKIE_JAR_PRESSURE_THRESHOLD = 2400;
export const COOKIE_JAR_CRITICAL_THRESHOLD = 3000;
export const COOKIE_JAR_PRESSURE_DEBOUNCE_MS = 5000;
/** A full `cookies.get({})` of a crowded jar is not free: never more often than this. */
export const COOKIE_JAR_PRESSURE_PERIOD_MS = 60_000;
export const COOKIE_JAR_PRESSURE_MAX_PERIOD_MS = 30 * 60_000;
/** Throttle steady-state pressure/small-prune log emission to one summary per 10 minutes unless a delta/burst triggers early. */
export const COOKIE_JAR_PRESSURE_LOG_WINDOW_MS = 10 * 60_000;
export const COOKIE_JAR_STEADY_LOG_MULTIPLIER = 6;
export const COOKIE_JAR_PRESSURE_SIGNIFICANT_DELTA = 100;
export const COOKIE_JAR_PRUNE_BURST_THRESHOLD = 25;
export const COOKIE_JAR_PRESSURE_HYSTERESIS = 100;
export const COOKIE_JAR_PRESSURE_LOW_YIELD_THRESHOLD = 10;
const COOKIE_JAR_TOP_DOMAINS = 10;

export interface CookieJarPressureTarget {
  cookies: {
    on: (event: 'changed', listener: (...args: unknown[]) => void) => unknown;
    get: (filter: { domain?: string }) => Promise<unknown[]>;
    remove: (url: string, name: string) => Promise<void>;
  };
}

/** Domain + count only: a cookie value or name must never reach the journal. */
export interface CookieJarPressureRecord {
  partition: string;
  action: 'pressure' | 'garbage-pruned' | 'storefront-ui-pruned' | 'prune-failed';
  totalCookies: number;
  topDomains?: { domain: string; count: number }[];
  count?: number;
  reason?: string;
  suppressedEvents?: number;
  suppressedCount?: number;
}

export type CookieJarPressureSink = (record: CookieJarPressureRecord) => void;

export interface CookieJarPressureOptions {
  debounceMs?: number;
  periodMs?: number;
  maxPeriodMs?: number;
  pruneThreshold?: number;
  pressureThreshold?: number;
  hysteresis?: number;
  logWindowMs?: number;
  now?: () => number;
}

/** Tracking and attribution cookies: losing one costs a visit distinction, never a session. */
const TRACKING_COOKIE_PATTERN = /^(_ga|_gid$|_gat|_gcl_|_gac_|_fbp$|_fbc$|_tt_|_uetsid$|_uetvid$|_pin_unauth$|ajs_anonymous_id$|ajs_user_id$|ttclid$|fbclid$|hubspotutk$|__hs(?:sc|rc|tc)$|_ym_(?:uid|d|isad)$|_vwo_uuid|mp_[a-z0-9]+_mixpanel|_hj|_clck$|_clsk$|utm_|_shopify_s$|_shopify_y$|_orig_referrer$|_landing_page$|_s$|_y$)/i;

/** Storefront interface state: preferences and banners the page recreates on the next visit. */
const STOREFRONT_UI_COOKIE_PATTERN = /^(cart_currency|cart_ts|localization|_shopify_evids|_shopify_sa_[pt]|_cmp_a|_pandectes.*|wishlist.*|recently[_-]?viewed.*|popup.*|announcement.*|banner.*|newsletter.*|age[_-]?verified|cookie[_-]?(consent|notice|banner).*)$/i;

const STOREFRONT_DOMAIN_PATTERN = /(^|\.)(haravan\.com|myharavan\.com|myshopify\.com|shopifycloud\.com|sapo\.vn|mysapo\.net|bizweb\.vn)$/i;

/** Sign-in and session state of any platform: never a pruning candidate. */
const AUTH_COOKIE_PATTERNS: readonly RegExp[] = [
  /^(ids(v|rv)?|\.?aspnet|_secure_admin|sapo_|sid)/i,
  /^__RequestVerificationToken$/i,
  /^(c_user|xs|datr|sb|fr|presence|csm)$/i,
  /^(__cf_bm|cf_clearance|__cflb|__cfruid|cf_use_ob)$/i,
  /^(sessionid|sessionid_ss|sid_tt|uid_tt|sid_guard|passport_csrf_token|ttwid|msToken|odin_tt)$/i,
  /^(master_access_token|oauth2_global_js_token|user_uid|console_user|csrf|xsrf|logged_in|remember_user_token|passport)/i,
  /^(_shopify_essential|secure_customer_sig|customer_sig|cart_sig|_secure_session_id|hrv_session|_haravan_session)$/i,
  /session|token|auth/i,
];

/** Pure third-party SSP/DSP/cookie-sync domains that hold zero user sessions. */
const ADTECH_TRACKER_DOMAIN_PATTERN = /(^|\.)(pubmatic\.com|rubiconproject\.com|adnxs\.com|criteo\.com|casalemedia\.com|openx\.net|adsrvr\.org|bidswitch\.net|demdex\.net|rlcdn\.com|taboola\.com|outbrain\.com|sharethrough\.com|33across\.com|smartadserver\.com|id5-sync\.com|tapad\.com|bluekai\.com|quantserve\.com|scorecardresearch\.com|mathtag\.com|teads\.tv|triplelift\.com|gumgum\.com|contextweb\.com|adform\.net|eyeota\.net|yieldmo\.com|lijit\.com|indexww\.com|mgid\.com)$/i;

function isProtectedGoogleHost(domain: string): boolean {
  const host = domain.toLowerCase().replace(/^\./, '');
  return isGoogleFamilyHost(host) || host === 'gmail.com' || host.endsWith('.gmail.com');
}

/** True for a cookie the pressure pass may never delete, whatever else says it is garbage. */
export function isCookieJarProtected(cookie: { name: string; domain: string }): boolean {
  if (cookie.name === 'storefront_digest') return true;
  if (isProtectedGoogleHost(cookie.domain)) return true;
  return AUTH_COOKIE_PATTERNS.some((pattern) => pattern.test(cookie.name));
}

export function isCookieJarTrackingCookie(name: string): boolean {
  return TRACKING_COOKIE_PATTERN.test(name);
}

export function isCookieJarStorefrontUiCookie(cookie: { name: string; domain: string }): boolean {
  return STOREFRONT_DOMAIN_PATTERN.test(cookie.domain.replace(/^\./, '')) && STOREFRONT_UI_COOKIE_PATTERN.test(cookie.name);
}

export function isCookieJarAdTechDomain(domain: string): boolean {
  return ADTECH_TRACKER_DOMAIN_PATTERN.test(domain.toLowerCase().replace(/^\./, ''));
}

type JarCookie = CapsuleMigrationCookie & { domain: string; path: string };

const cookieJarPressureArmed = new WeakSet<object>();

export function armCookieJarPressureGuard(
  target: CookieJarPressureTarget | null | undefined,
  partition: string,
  sink: CookieJarPressureSink,
  options: CookieJarPressureOptions = {}
): boolean {
  if (!target || typeof target !== 'object') return false;
  const { cookies } = target;
  if (typeof cookies?.on !== 'function' || typeof cookies.get !== 'function' || typeof cookies.remove !== 'function') return false;
  if (cookieJarPressureArmed.has(target)) return false;
  cookieJarPressureArmed.add(target);

  const debounceMs = options.debounceMs ?? COOKIE_JAR_PRESSURE_DEBOUNCE_MS;
  const periodMs = options.periodMs ?? COOKIE_JAR_PRESSURE_PERIOD_MS;
  const maxPeriodMs = Math.max(periodMs, options.maxPeriodMs ?? COOKIE_JAR_PRESSURE_MAX_PERIOD_MS);
  const pruneThreshold = options.pruneThreshold ?? COOKIE_JAR_PRUNE_THRESHOLD;
  const pressureThreshold = options.pressureThreshold ?? COOKIE_JAR_PRESSURE_THRESHOLD;
  const hysteresis = Math.max(0, options.hysteresis ?? COOKIE_JAR_PRESSURE_HYSTERESIS);
  const deactivateThreshold = Math.max(0, pressureThreshold - hysteresis);
  const logWindowMs = options.logWindowMs ?? COOKIE_JAR_PRESSURE_LOG_WINDOW_MS;
  const now = options.now ?? Date.now;

  let pressureActive = false;
  let lastPressureLogAt = Number.NEGATIVE_INFINITY;
  let lastPressureTotal = 0;
  let suppressedPressureEvents = 0;
  let effectivePeriodMs = periodMs;
  let steadyLowYieldSweeps = 0;
  let lastSweepTotal = 0;
  const pruneLogState: Record<'garbage-pruned' | 'storefront-ui-pruned', { lastAt: number; suppressedEvents: number; suppressedCount: number }> = {
    'garbage-pruned': { lastAt: Number.NEGATIVE_INFINITY, suppressedEvents: 0, suppressedCount: 0 },
    'storefront-ui-pruned': { lastAt: Number.NEGATIVE_INFINITY, suppressedEvents: 0, suppressedCount: 0 },
  };

  const emitPruneLog = (
    action: 'garbage-pruned' | 'storefront-ui-pruned',
    totalCookies: number,
    count: number,
    atNow: number,
    effectiveLogWindowMs: number = logWindowMs
  ): void => {
    if (count <= 0) return;
    const state = pruneLogState[action];
    const cumulativeCount = state.suppressedCount + count;
    const shouldEmit =
      state.lastAt === Number.NEGATIVE_INFINITY ||
      atNow - state.lastAt >= effectiveLogWindowMs ||
      count >= COOKIE_JAR_PRUNE_BURST_THRESHOLD ||
      cumulativeCount >= COOKIE_JAR_PRUNE_BURST_THRESHOLD;
    if (!shouldEmit) {
      state.suppressedEvents += 1;
      state.suppressedCount += count;
      return;
    }
    const suppressedEvents = state.suppressedEvents;
    const suppressedCount = state.suppressedCount;
    state.suppressedEvents = 0;
    state.suppressedCount = 0;
    state.lastAt = atNow;
    emit({
      partition,
      action,
      totalCookies,
      count,
      ...(suppressedEvents > 0 ? { suppressedEvents } : {}),
      ...(suppressedCount > 0 ? { suppressedCount } : {}),
    });
  };

  const emit = (record: CookieJarPressureRecord): void => {
    try {
      sink(record);
    } catch {
      // A diagnostic write must never break the cookie store listener.
    }
  };

  const removeAll = async (list: JarCookie[]): Promise<number> => {
    let removed = 0;
    for (const cookie of list) {
      const host = (cookie.domain ?? '').replace(/^\./, '');
      const url = `${cookie.secure ? 'https' : 'http'}://${host}${cookie.path || '/'}`;
      try {
        await cookies.remove(url, cookie.name);
        removed += 1;
      } catch {
        // One failed delete must not stop the sweep.
      }
    }
    return removed;
  };

  const sweep = async (): Promise<void> => {
    const all: JarCookie[] = [];
    for (const raw of await cookies.get({})) {
      const cookie = readCookie(raw);
      if (cookie) all.push(cookie);
    }
    const total = all.length;
    const at = now();
    const effectiveLogWindowMs =
      steadyLowYieldSweeps >= 3 && total < COOKIE_JAR_CRITICAL_THRESHOLD
        ? logWindowMs * COOKIE_JAR_STEADY_LOG_MULTIPLIER
        : logWindowMs;
    if (total > pressureThreshold) {
      const shouldLogPressure =
        !pressureActive ||
        lastPressureLogAt === Number.NEGATIVE_INFINITY ||
        at - lastPressureLogAt >= effectiveLogWindowMs ||
        Math.abs(total - lastPressureTotal) >= COOKIE_JAR_PRESSURE_SIGNIFICANT_DELTA;
      pressureActive = true;
      if (shouldLogPressure) {
        const byDomain = new Map<string, number>();
        for (const cookie of all) {
          const domain = cookie.domain.replace(/^\./, '').toLowerCase();
          byDomain.set(domain, (byDomain.get(domain) ?? 0) + 1);
        }
        const topDomains = [...byDomain.entries()]
          .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
          .slice(0, COOKIE_JAR_TOP_DOMAINS)
          .map(([domain, count]) => ({ domain, count }));
        const suppressed = suppressedPressureEvents;
        suppressedPressureEvents = 0;
        lastPressureLogAt = at;
        lastPressureTotal = total;
        emit({
          partition,
          action: 'pressure',
          totalCookies: total,
          topDomains,
          ...(suppressed > 0 ? { suppressedEvents: suppressed } : {}),
        });
      } else {
        suppressedPressureEvents += 1;
      }
    } else if (total <= deactivateThreshold) {
      pressureActive = false;
    }
    if (total <= pruneThreshold) {
      steadyLowYieldSweeps = 0;
      effectivePeriodMs = periodMs;
      lastSweepTotal = total;
      return;
    }

    // 1. Tracking garbage, expired cookies, and pure ad-tech SSP/DSP cookies, never touching protected auth/sessions.
    const garbage = all.filter((cookie) => {
      if (isCookieJarProtected(cookie)) return false;
      const expired = typeof cookie.expirationDate === 'number' && cookie.expirationDate * 1000 <= at;
      return expired || isCookieJarTrackingCookie(cookie.name) || isCookieJarAdTechDomain(cookie.domain);
    });
    const garbageRemoved = await removeAll(garbage);
    if (garbageRemoved > 0) emitPruneLog('garbage-pruned', total, garbageRemoved, at, effectiveLogWindowMs);

    // 2. Still crowded: storefront interface cookies, the ones expiring soonest first.
    let uiRemoved = 0;
    const remaining = total - garbageRemoved;
    if (remaining > pruneThreshold) {
      const removedKeys = new Set(garbage.map((cookie) => `${cookie.domain}|${cookie.path}|${cookie.name}`));
      const ui = all
        .filter((cookie) => !removedKeys.has(`${cookie.domain}|${cookie.path}|${cookie.name}`))
        .filter((cookie) => !isCookieJarProtected(cookie) && isCookieJarStorefrontUiCookie(cookie))
        .sort((a, b) => (a.expirationDate ?? Number.MAX_SAFE_INTEGER) - (b.expirationDate ?? Number.MAX_SAFE_INTEGER))
        .slice(0, remaining - pruneThreshold);
      uiRemoved = await removeAll(ui);
      if (uiRemoved > 0) emitPruneLog('storefront-ui-pruned', remaining, uiRemoved, at, effectiveLogWindowMs);
    }

    const totalRemoved = garbageRemoved + uiRemoved;
    const remainingAfter = total - totalRemoved;
    const deltaChanged = lastSweepTotal > 0 && Math.abs(total - lastSweepTotal) >= COOKIE_JAR_PRESSURE_SIGNIFICANT_DELTA;
    if (
      remainingAfter <= pruneThreshold ||
      totalRemoved >= COOKIE_JAR_PRESSURE_LOW_YIELD_THRESHOLD ||
      deltaChanged ||
      remainingAfter >= COOKIE_JAR_CRITICAL_THRESHOLD
    ) {
      steadyLowYieldSweeps = 0;
      effectivePeriodMs = periodMs;
    } else {
      steadyLowYieldSweeps += 1;
      if (steadyLowYieldSweeps >= 3) {
        const multiplier = Math.pow(2, Math.min(5, steadyLowYieldSweeps - 2));
        effectivePeriodMs = Math.min(maxPeriodMs, periodMs * multiplier);
      }
    }
    lastSweepTotal = total;
  };

  let timer: NodeJS.Timeout | undefined;
  let lastSweepAt = Number.NEGATIVE_INFINITY;
  let running = false;
  const schedule = (urgent = false): void => {
    if (timer || running) return;
    const minIntervalMs = urgent ? periodMs : effectivePeriodMs;
    if (now() - lastSweepAt < minIntervalMs) return;
    timer = setTimeout(() => {
      timer = undefined;
      running = true;
      lastSweepAt = now();
      sweep()
        .catch((err: unknown) => emit({ partition, action: 'prune-failed', totalCookies: 0, reason: err instanceof Error ? err.message : String(err) }))
        .finally(() => {
          running = false;
        });
    }, debounceMs);
    timer.unref?.();
  };

  // Writes and evictions are the only moments the count can rise. Evictions exit slow backoff immediately.
  cookies.on('changed', (...args: unknown[]) => {
    const [, , cause, removed] = args;
    if (cause === 'evicted') {
      steadyLowYieldSweeps = 0;
      effectivePeriodMs = periodMs;
      schedule(true);
    } else if (removed === false) {
      schedule(false);
    }
  });
  return true;
}