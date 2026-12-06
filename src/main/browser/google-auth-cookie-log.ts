// Records Google session cookie names, domains, causes and timings only: cookie values (session
// secrets) must never reach the journal.
//
// Purpose: tell apart the two ways a profile ends up signed out of Google. A local loss shows as
// the session cookies missing from the `present` record written when the jar is armed at boot, or
// as an `explicit`/`evicted` removal. A sign-out decided by Google shows as the cookies still
// present at boot, followed by Google rewriting or expiring them (`overwrite`, `expired-overwrite`).

import { isGoogleDomain } from './google-auth-identity';
import { isGoogleRotatingTokenName } from './google-auth-cookie-guard';

export interface GoogleAuthCookieTarget {
  cookies: {
    on: (event: 'changed', listener: (...args: unknown[]) => void) => unknown;
    get: (filter: { domain?: string }) => Promise<Array<{ name?: unknown; domain?: unknown }>>;
  };
}

export interface GoogleAuthCookieChange {
  domain: string;
  name: string;
  cause: string;
  removed: boolean;
}

export type GoogleAuthCookieRecord =
  | { kind: 'present'; partition: string; cookies: string[] }
  | { kind: 'changed'; partition: string; changes: GoogleAuthCookieChange[]; suppressedRotations?: number };

export type GoogleAuthCookieSink = (record: GoogleAuthCookieRecord) => void;

/** The account session (`SID` family), rotated freshness tokens (`__Secure-*PSIDTS`) and the DBS/xsrf satellites (`*SIDCC`, `SIDTS`, `LSID`, `__Host-*`) that share its purge bucket. */
export const GOOGLE_SESSION_COOKIE_NAMES: Readonly<Record<string, true>> = {
  SID: true,
  HSID: true,
  SSID: true,
  APISID: true,
  SAPISID: true,
  LSID: true,
  SIDCC: true,
  SIDTS: true,
  LOGIN_INFO: true,
  ACCOUNT_CHOOSER: true,
  OSID: true,
  GMAIL_AT: true,
  COMPASS: true,
  '__Secure-OSID': true,
  '__Secure-1PSID': true,
  '__Secure-3PSID': true,
  '__Secure-1PAPISID': true,
  '__Secure-3PAPISID': true,
  '__Secure-1PSIDTS': true,
  '__Secure-3PSIDTS': true,
  '__Secure-1PSIDRTS': true,
  '__Secure-3PSIDRTS': true,
  '__Secure-1PSIDCC': true,
  '__Secure-3PSIDCC': true,
  '__Host-GAPS': true,
  '__Host-1PLSID': true,
  '__Host-3PLSID': true,
  '__Host-MAIL_SSID': true,
  '__Host-OSID': true,
};

export const GOOGLE_AUTH_COOKIE_BATCH_MS = 250;
/** Throttle routine `overwrite`/`inserted` freshness-token rotations to at most one log line per window. */
export const GOOGLE_AUTH_ROTATION_LOG_WINDOW_MS = 10 * 60_000;

export interface GoogleAuthCookieLogOptions {
  rotationWindowMs?: number;
  now?: () => number;
}

/** Domains queried for the boot snapshot. The first two cover their subdomains; the others pin the hosts Gmail and sign-in write to. */
const GOOGLE_AUTH_BOOT_DOMAINS: readonly string[] = ['google.com', 'youtube.com', 'mail.google.com', 'accounts.google.com'];

const googleAuthLogArmed = new WeakSet<object>();

function sessionCookie(cookie: unknown): { domain: string; name: string } | null {
  if (!cookie || typeof cookie !== 'object') return null;
  const { domain, name } = cookie as { domain?: unknown; name?: unknown };
  if (typeof name !== 'string' || typeof domain !== 'string') return null;
  if (!Object.hasOwn(GOOGLE_SESSION_COOKIE_NAMES, name) || !isGoogleDomain(domain)) return null;
  return { domain, name };
}

function emit(sink: GoogleAuthCookieSink, record: GoogleAuthCookieRecord): void {
  try {
    sink(record);
  } catch {
    // A diagnostic write must never break the cookie store listener.
  }
}

export function armGoogleAuthCookieLog(
  target: GoogleAuthCookieTarget | null | undefined,
  partition: string,
  sink: GoogleAuthCookieSink,
  batchMs: number = GOOGLE_AUTH_COOKIE_BATCH_MS,
  options: GoogleAuthCookieLogOptions = {}
): boolean {
  if (!target || typeof target !== 'object') return false;
  const { cookies } = target;
  if (typeof cookies?.on !== 'function' || typeof cookies.get !== 'function') return false;
  if (googleAuthLogArmed.has(target)) return false;
  googleAuthLogArmed.add(target);

  const rotationWindowMs = options.rotationWindowMs ?? GOOGLE_AUTH_ROTATION_LOG_WINDOW_MS;
  const now = options.now ?? Date.now;
  let lastRotationEmitAt = Number.NEGATIVE_INFINITY;
  let suppressedRotations = 0;

  let pending: GoogleAuthCookieChange[] | null = null;
  cookies.on('changed', (...args: unknown[]) => {
    const [, cookie, cause, removed] = args;
    const match = sessionCookie(cookie);
    if (!match) return;
    if (!pending) {
      pending = [];
      const timer = setTimeout(() => {
        const changes = pending ?? [];
        pending = null;
        if (changes.length === 0) return;
        const routineOnly = changes.every(
          (c) => isGoogleRotatingTokenName(c.name) && (c.cause === 'overwrite' || c.cause === 'inserted')
        );
        const at = now();
        if (
          routineOnly &&
          lastRotationEmitAt !== Number.NEGATIVE_INFINITY &&
          at - lastRotationEmitAt < rotationWindowMs
        ) {
          suppressedRotations += changes.length;
          return;
        }
        const suppressed = suppressedRotations;
        suppressedRotations = 0;
        if (routineOnly) lastRotationEmitAt = at;
        emit(
          sink,
          suppressed > 0
            ? { kind: 'changed', partition, changes, suppressedRotations: suppressed }
            : { kind: 'changed', partition, changes }
        );
      }, batchMs);
      timer.unref?.();
    }
    pending.push({ ...match, cause: typeof cause === 'string' ? cause : '(unknown)', removed: removed === true });
  });

  // What the jar loaded from disk, before any page of this run has touched it. Gmail keeps its
  // own session cookies on mail.google.com and the sign-in satellites on accounts.google.com, so
  // each is asked for by name: a missing one is the local loss this record exists to expose.
  Promise.all(GOOGLE_AUTH_BOOT_DOMAINS.map((domain) => cookies.get({ domain }).catch(() => [])))
    .then((lists) => {
      const found = new Set<string>();
      for (const cookie of lists.flat()) {
        const match = sessionCookie(cookie);
        if (match) found.add(`${match.domain} ${match.name}`);
      }
      emit(sink, { kind: 'present', partition, cookies: [...found].sort() });
    })
    .catch(() => {});
  return true;
}
