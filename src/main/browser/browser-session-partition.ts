import { session, Session } from 'electron';
import { isCookieJarPartition } from './cookie-jar';
import { setupClientHintsOverride } from './google-auth-identity';
import { armCookieDurability } from './cookie-durability';
import { armCookieEvictionLog } from './cookie-eviction-log';
import { armGoogleAuthCookieLog } from './google-auth-cookie-log';
import { armStorefrontPasswordCookieGuard } from './storefront-password-cookie-guard';
import { armGoogleAuthCookieGuard, armCookieJarPressureGuard } from './google-auth-cookie-guard';
import { recordLifecycleEvent } from '../diagnostics/main-lifecycle-log';
import { installWebPermissionPolicy } from './web-permission-policy';
import { PERSONAL_OWNER_PARTITION } from '../../shared/control-plane-contracts';
import { isPersonalOwnerPartitionName } from '../security/personal-owner-lock';
export { PERSONAL_OWNER_PARTITION };
export type BrowserSessionUserAgentMode = 'clean' | 'native';

const configuredPartitions = new Set<string>();
const userAgentModeBySession = new WeakMap<Session, BrowserSessionUserAgentMode>();

/** Read-only copy of partition names configured in this process. */
export function getConfiguredPartitionNames(): string[] {
  return Array.from(configuredPartitions);
}
/** Partition name each configured session was created from — Electron exposes no reverse lookup. */
const partitionBySession = new WeakMap<Session, string>();
const permissionPolicyArmed = new WeakSet<Session>();

/**
 * Partition name a configured session belongs to. Returns '' for sessions this
 * process never configured (a bare `session.defaultSession` or a test double),
 * so callers can distinguish "durable profile jar" from "unknown".
 */
export function getBrowserSessionPartition(sess: Session): string {
  return sess ? partitionBySession.get(sess) ?? '' : '';
}

/**
 * True when the session cannot persist to disk: its partition is an in-memory
 * `ephemeral-*` jar, or Electron reports the session itself as non-persistent.
 * Credential writes must never target these — the write "succeeds" and then
 * vanishes with the process.
 */
export function isEphemeralSession(sess: Session): boolean {
  if (!sess) return true;
  if (getBrowserSessionPartition(sess).startsWith('ephemeral-')) return true;
  return typeof sess.isPersistent === 'function' ? !sess.isPersistent() : false;
}

/**
 * True when the session's partition is a capsule (per-workspace) jar:
 * `persist:capsule-*` in either user-agent mode. Capsule jars do persist, but
 * they are workspace-scoped — the shared profile session never reads them, so a
 * credential write there survives as a cookie the next launch's profile sync
 * cannot see. Profile-level credential operations must target
 * `persist:profile-*` only.
 */
export function isCapsuleSession(sess: Session): boolean {
  const partition = getBrowserSessionPartition(sess);
  if (!partition) return false;
  return partition.replace(/^persist:/, '').startsWith('capsule-');
}

/**
 * True when the session's partition is a named cookie jar (`persist:jar-*`, see
 * `cookie-jar.ts`). A jar persists, but it belongs to one account an agent opened it
 * for: profile-level credential operations (Chrome profile sync, Session Vault,
 * extension hydration) must never read it or write into it.
 */
export function isCookieJarSession(sess: Session): boolean {
  return isCookieJarPartition(getBrowserSessionPartition(sess));
}

export function isPersonalOwnerPartition(partition: string | null | undefined): boolean {
  return isPersonalOwnerPartitionName(partition);
}

/**
 * True when the session backs "For Me" (`persist:for-me-owner`). Excluded from all cookie export,
 * eviction telemetry, Google Auth identity checks, vault capture, and Chrome profile hydration.
 */
export function isPersonalOwnerSession(sess: Session | null | undefined): boolean {
  if (!sess) return false;
  if (isPersonalOwnerPartitionName(getBrowserSessionPartition(sess))) return true;
  try {
    const rawStoragePath = typeof (sess as { getStoragePath?: () => string | null }).getStoragePath === 'function'
      ? (sess as { getStoragePath: () => string | null }).getStoragePath()
      : (sess as { storagePath?: unknown }).storagePath;
    if (typeof rawStoragePath === 'string' && /(?:^|[\\/])partitions[\\/]for-me-owner(?:-[a-z0-9_-]+)?(?:[\\/]|$)/i.test(rawStoragePath)) {
      return true;
    }
  } catch {}
  try {
    if (typeof session?.fromPartition === 'function' && session.fromPartition(PERSONAL_OWNER_PARTITION) === sess) {
      return true;
    }
  } catch {}
  return false;
}

/**
 * Deterministically derives an isolated Electron session partition name
 * from a validated capsuleId and userAgentMode.
 * Native mode partitions are suffixed with `-native` to ensure they never share
 * session cookies, state, or UA configurations with clean/standard storefront partitions.
 */
export function deriveCapsulePartition(
  capsuleId?: string,
  mode: BrowserSessionUserAgentMode = 'clean',
  ephemeral = false
): string {
  if (ephemeral) {
    const effectiveId = capsuleId && typeof capsuleId === 'string' && capsuleId.trim()
      ? capsuleId.trim()
      : 'default';
    const nonce = Math.random().toString(36).slice(2, 10);
    return mode === 'native'
      ? `ephemeral-${effectiveId}-${nonce}-native`
      : `ephemeral-${effectiveId}-${nonce}`;
  }
  const effectiveId = capsuleId && typeof capsuleId === 'string' && capsuleId.trim()
    ? capsuleId.trim()
    : 'default';
  return mode === 'native'
    ? `persist:capsule-${effectiveId}-native`
    : `persist:capsule-${effectiveId}`;
}

/**
 * Strips Electron and app branding tokens from a default user agent string,
 * leaving pure desktop Chromium tokens for Cloudflare Turnstile and storefront compatibility.
 */
export function cleanElectronUserAgent(userAgent: string): string {
  if (!userAgent || typeof userAgent !== 'string') return '';
  return userAgent
    .replace(/\s*Electron\/[^\s]+/g, '')
    .replace(/\s*AntiFan[^\s]*/g, '')
    .replace(/\s*antifan-browser[^\s]*/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/**
 * Stores the userAgentMode for a specific Electron Session instance.
 */
export function setBrowserSessionUserAgentMode(
  sess: Session,
  mode: BrowserSessionUserAgentMode
): void {
  if (!sess) return;
  userAgentModeBySession.set(sess, mode);
}

/**
 * Retrieves the configured userAgentMode for a session instance, defaulting to 'clean'.
 */
export function getBrowserSessionUserAgentMode(
  sess: Session
): BrowserSessionUserAgentMode {
  if (!sess) return 'clean';
  return userAgentModeBySession.get(sess) ?? 'clean';
}

/**
 * Configures an Electron session partition with deterministic policies before view construction.
 * In 'native' mode, authentic Chromium UA & Client Hints are preserved with zero header tampering.
 * In 'clean' mode, cleanElectronUserAgent is applied for Cloudflare / merchant storefront compatibility.
 */
export function unconfigureBrowserSessionPartition(partition?: string): void {
  if (partition && partition.startsWith('ephemeral-')) {
    configuredPartitions.delete(partition);
  }
}

function armWebPermissionPolicy(sess: Session, partition: string): void {
  if (permissionPolicyArmed.has(sess)) return;
  if (typeof sess.setPermissionRequestHandler !== 'function' || typeof sess.setPermissionCheckHandler !== 'function') return;
  permissionPolicyArmed.add(sess);
  installWebPermissionPolicy(sess, partition, (record) => {
    if (isPersonalOwnerPartition(partition) || isPersonalOwnerSession(sess)) {
      recordLifecycleEvent('permission.denied', {
        handler: record.handler,
        permission: record.permission,
        personalOwner: true,
      });
      return;
    }
    recordLifecycleEvent('permission.denied', { ...record });
  });
}

export function configureBrowserSessionPartition(
  partition: string,
  mode: BrowserSessionUserAgentMode = 'clean'
): Session {
  const sess = partition ? session.fromPartition(partition) : session.defaultSession;
  setBrowserSessionUserAgentMode(sess, mode);
  armWebPermissionPolicy(sess, partition);
  if (partition) {
    partitionBySession.set(sess, partition);
    // Durable profile jars get durable cookie commits; in-memory jars are
    // disposable by definition and the default session is Electron-managed.
    if (partition.startsWith('persist:')) {
      armCookieDurability(sess);
      // Owner personal partition ("For Me") keeps crash-durable cookies AND quiet Google/pressure
      // eviction protection (no-op sinks so zero private domain/cookie telemetry reaches main.log).
      if (!isPersonalOwnerPartition(partition)) {
        armCookieEvictionLog(sess, partition, (batch) => recordLifecycleEvent('cookies.evicted', { ...batch }));
        armGoogleAuthCookieLog(sess, partition, (record) => recordLifecycleEvent('cookies.googleAuth', { ...record }));
        armStorefrontPasswordCookieGuard(sess, partition, (record) => recordLifecycleEvent('cookies.storefrontGuard', { ...record }));
        armGoogleAuthCookieGuard(sess, partition, (record) => recordLifecycleEvent('cookies.googleAuthGuard', { ...record }));
        if (!isCookieJarPartition(partition)) {
          armCookieJarPressureGuard(sess, partition, (record) => recordLifecycleEvent('cookie-jar.pressure', { ...record }));
        }
      } else {
        const silentSink = (): void => {};
        armGoogleAuthCookieGuard(sess, partition, silentSink);
        armCookieJarPressureGuard(sess, partition, silentSink);
      }
    }
  }

  if (partition && configuredPartitions.has(partition)) {
    return sess;
  }
  if (partition) {
    configuredPartitions.add(partition);
  }
  if (mode === 'native') {
    // In native mode, preserve 100% authentic Chromium runtime headers and UA.
    // Zero onBeforeSendHeaders interceptors are installed.
    return sess;
  }

  // In clean mode, strip Electron/App tokens and setup Chrome Client Hints + Google Auth override
  try {
    if (typeof sess.getUserAgent === 'function' && typeof sess.setUserAgent === 'function') {
      const currentUa = sess.getUserAgent();
      const cleaned = cleanElectronUserAgent(currentUa);
      if (cleaned && cleaned !== currentUa) {
        sess.setUserAgent(cleaned);
      }
      setupClientHintsOverride(sess, cleaned || currentUa);
    }
  } catch (err) {
    console.warn(`[browser-session-partition] Failed to configure UA & hints for partition ${partition}:`, err);
  }

  return sess;
}

/**
 * Resets tracked partition policies (useful for unit tests and partition deletion).
 */
export function clearBrowserSessionPartitionPolicies(partition?: string): void {
  if (partition) {
    configuredPartitions.delete(partition);
  } else {
    configuredPartitions.clear();
  }
}

export const DEFAULT_HTTP_CACHE_TRIM_THRESHOLD_BYTES = 128 * 1024 * 1024;

/**
 * Clears ONLY the Chromium HTTP disk/media cache (`clearCache()`) for non-personal partitions
 * whose cache grew past `maxCacheBytesPerPartition`. Never calls `clearStorageData` or touches
 * `persist:for-me-owner*` sessions, keeping cookies, localStorage, IndexedDB, and auth intact.
 */
export async function trimOversizedNonPersonalHttpCaches(options?: {
  partitions?: readonly string[];
  maxCacheBytesPerPartition?: number;
  resolveSession?: (partition: string) => Session | null | undefined;
}): Promise<{ scannedPartitions: number; trimmedPartitions: number; skippedPersonalPartitions: number }> {
  const threshold = Math.max(0, options?.maxCacheBytesPerPartition ?? DEFAULT_HTTP_CACHE_TRIM_THRESHOLD_BYTES);
  const resolveSession = options?.resolveSession ?? ((partition: string): Session | null | undefined => {
    try {
      return partition ? session.fromPartition(partition) : session.defaultSession;
    } catch {
      return null;
    }
  });
  const targets = Array.from(new Set(options?.partitions ?? getConfiguredPartitionNames()));
  let scannedPartitions = 0;
  let trimmedPartitions = 0;
  let skippedPersonalPartitions = 0;
  for (const partition of targets) {
    if (isPersonalOwnerPartition(partition)) {
      skippedPersonalPartitions++;
      continue;
    }
    const sess = resolveSession(partition);
    if (!sess) continue;
    if (isPersonalOwnerSession(sess)) {
      skippedPersonalPartitions++;
      continue;
    }
    scannedPartitions++;
    try {
      if (typeof sess.getCacheSize !== 'function' || typeof sess.clearCache !== 'function') continue;
      const cacheBytes = await sess.getCacheSize();
      if (typeof cacheBytes === 'number' && Number.isFinite(cacheBytes) && cacheBytes > threshold) {
        await sess.clearCache();
        trimmedPartitions++;
      }
    } catch {}
  }
  return { scannedPartitions, trimmedPartitions, skippedPersonalPartitions };
}
