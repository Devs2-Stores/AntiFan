import { buildCookieSetDetails, type CapsuleMigrationCookie, type CookieSetDetails } from './capsule-partition-migration';

export const STOREFRONT_PASSWORD_COOKIE = 'storefront_digest';

export const STOREFRONT_RESTORE_COOLDOWN_MS = 5000;
/** Slack added to the remaining cooldown so the deferred check lands after the window has closed. */
export const STOREFRONT_DEFERRED_RESTORE_BUFFER_MS = 250;
export const STOREFRONT_DEFERRED_RESTORE_MAX_RETRIES = 2;

export interface StorefrontCookieGuardTarget {
  cookies: {
    on: (event: 'changed', listener: (...args: unknown[]) => void) => unknown;
    set: (details: CookieSetDetails) => Promise<void>;
    get?: (filter: { name?: string; domain?: string }) => Promise<unknown[]>;
  };
}

export interface StorefrontCookieGuardRecord {
  partition: string;
  action: 'upgraded' | 'restored' | 'restore-skipped' | 'failed';
  domain: string;
  path: string;
  reason?: string;
}

export type StorefrontCookieGuardSink = (record: StorefrontCookieGuardRecord) => void;

export interface StorefrontCookieGuardOptions {
  cooldownMs?: number;
  now?: () => number;
  /** Extra delay added to the remaining cooldown before the deferred recovery runs. */
  deferredBufferMs?: number;
  /** Injectable for tests; defaults to `setTimeout`. The returned timer is `unref`ed when it can be. */
  setTimer?: (callback: () => void, delayMs: number) => { unref?: () => unknown } | undefined;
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

// A Secure cookie is never sent over plain http, so loopback/IP hosts (local theme-dev proxies) keep their original flag.
function canUpgradeToSecure(domain: string): boolean {
  const host = domain.replace(/^\./, '').toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost')) return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':') || host.startsWith('[')) return false;
  return true;
}

export function armStorefrontPasswordCookieGuard(
  target: StorefrontCookieGuardTarget | null | undefined,
  partition: string,
  sink: StorefrontCookieGuardSink,
  options: StorefrontCookieGuardOptions = {}
): boolean {
  if (!target || typeof target !== 'object') return false;
  const { cookies } = target;
  if (typeof cookies?.on !== 'function' || typeof cookies.set !== 'function') return false;
  if (guardArmed.has(target)) return false;
  guardArmed.add(target);

  const cooldownMs = options.cooldownMs ?? STOREFRONT_RESTORE_COOLDOWN_MS;
  const now = options.now ?? Date.now;
  const deferredBufferMs = options.deferredBufferMs ?? STOREFRONT_DEFERRED_RESTORE_BUFFER_MS;
  const setTimer = options.setTimer ?? ((callback: () => void, delayMs: number) => setTimeout(callback, delayMs));
  const lastRestoreAt = new Map<string, number>();
  // A cookie dropped inside the cooldown is not given up on: it is remembered here, once per
  // `domain|path`, and re-checked after the cooldown clears. A purge burst evicts the same
  // password cookie several times in a row, and the cooldown alone would leave the last drop dead.
  const deferred = new Map<string, { cookie: CapsuleMigrationCookie & { domain: string; path: string }; retries: number; scheduled: boolean }>();

  // Records carry domain/path only: the password digest value must never reach a log.
  const emit = (record: StorefrontCookieGuardRecord): void => {
    try {
      sink(record);
    } catch {
      // A diagnostic write must never break the cookie store listener.
    }
  };

  const write = (action: 'upgraded' | 'restored', cookie: CapsuleMigrationCookie & { domain: string; path: string }, reason?: string): void => {
    const where = { partition, domain: cookie.domain, path: cookie.path, ...(reason ? { reason } : {}) };
    let pending: Promise<void>;
    try {
      pending = cookies.set(buildCookieSetDetails(cookie));
    } catch (err) {
      emit({ ...where, action: 'failed', reason: `${action}: ${err instanceof Error ? err.message : String(err)}` });
      return;
    }
    pending.then(
      () => emit({ ...where, action }),
      (err: unknown) => emit({ ...where, action: 'failed', reason: `${action}: ${err instanceof Error ? err.message : String(err)}` })
    );
  };

  const isPresent = async (cookie: CapsuleMigrationCookie & { domain: string; path: string }): Promise<boolean> => {
    if (typeof cookies.get !== 'function') return false;
    try {
      const found = await cookies.get({ name: STOREFRONT_PASSWORD_COOKIE, domain: cookie.domain.replace(/^\./, '') });
      return found.some((raw) => {
        const live = readCookie(raw);
        return live !== null && live.path === cookie.path;
      });
    } catch {
      return false;
    }
  };

  const scheduleDeferredRestore = (key: string, at: number): void => {
    const entry = deferred.get(key);
    if (!entry || entry.scheduled) return;
    if (entry.retries >= STOREFRONT_DEFERRED_RESTORE_MAX_RETRIES) {
      // The retry budget is spent: forget it so a later drop starts a fresh, bounded recovery.
      deferred.delete(key);
      return;
    }
    entry.scheduled = true;
    const last = lastRestoreAt.get(key) ?? at;
    const delay = Math.max(0, cooldownMs - (at - last)) + deferredBufferMs;
    const timer = setTimer(() => {
      entry.scheduled = false;
      // A real restore or a page's own re-set since the drop already settled it.
      if (deferred.get(key) !== entry) return;
      entry.retries += 1;
      const checkedAt = now();
      const lastAt = lastRestoreAt.get(key);
      if (lastAt !== undefined && checkedAt - lastAt < cooldownMs) {
        // The clock has not cleared the window yet: try again within the retry budget.
        scheduleDeferredRestore(key, checkedAt);
        return;
      }
      void isPresent(entry.cookie).then((present) => {
        if (deferred.get(key) !== entry) return;
        deferred.delete(key);
        if (present) return;
        lastRestoreAt.set(key, now());
        write('restored', { ...entry.cookie, secure: entry.cookie.secure || canUpgradeToSecure(entry.cookie.domain) }, 'deferred');
      });
    }, delay);
    timer?.unref?.();
  };

  cookies.on('changed', (...args: unknown[]) => {
    const [, raw, cause, removed] = args;
    const cookie = readCookie(raw);
    if (!cookie || cookie.name !== STOREFRONT_PASSWORD_COOKIE) return;
    const pendingKey = `${cookie.domain}|${cookie.path}`;

    if (removed === false) {
      // The cookie is back (the page's own set, a restore, an upgrade): nothing is left to recover.
      deferred.delete(pendingKey);
      if (cookie.secure || !canUpgradeToSecure(cookie.domain)) return;
      write('upgraded', { ...cookie, secure: true });
      return;
    }
    if (removed !== true) return;
    if (cause === 'explicit' || cause === 'overwrite' || cause === 'expired' || cause === 'expired-overwrite') {
      // The user, the server or a newer value decided this: never undone, never retried.
      deferred.delete(pendingKey);
      return;
    }
    if (cause !== 'evicted') return;

    const where = { partition, domain: cookie.domain, path: cookie.path };
    const at = now();
    if (typeof cookie.expirationDate === 'number' && cookie.expirationDate * 1000 <= at) {
      emit({ ...where, action: 'restore-skipped', reason: 'expired' });
      return;
    }
    const key = pendingKey;
    const last = lastRestoreAt.get(key);
    if (last !== undefined && at - last < cooldownMs) {
      emit({ ...where, action: 'restore-skipped', reason: 'cooldown' });
      const existing = deferred.get(key);
      if (existing) existing.cookie = cookie;
      else deferred.set(key, { cookie, retries: 0, scheduled: false });
      scheduleDeferredRestore(key, at);
      return;
    }
    deferred.delete(key);
    lastRestoreAt.set(key, at);
    write('restored', { ...cookie, secure: cookie.secure || canUpgradeToSecure(cookie.domain) });
  });
  return true;
}
