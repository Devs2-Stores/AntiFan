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
import {
  assertPartitionNotLegacyPrivate,
  isLegacyPrivatePartitionName,
} from '../security/legacy-private-partition-guard';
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
const persistentGuardsArmed = new WeakSet<Session>();
const UA_ELECTRON_RE = /\s*Electron\/[^\s]+/g;
const UA_ANTIFAN_RE = /\s*AntiFan[^\s]*/g;
const UA_ANTIFAN_BROWSER_RE = /\s*antifan-browser[^\s]*/g;
const UA_MULTI_SPACE_RE = /\s{2,}/g;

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

export function isLegacyPrivatePartition(partition: string | null | undefined): boolean {
  return isLegacyPrivatePartitionName(partition);
}

/**
 * True when a session resolves to a legacy private partition (`persist:for-me-owner*`).
 * Excluded from cookie export/import, profile sync, eviction telemetry, and cache trimming.
 */
export function isLegacyPrivateSession(sess: Session | null | undefined): boolean {
  if (!sess) return false;
  if (isLegacyPrivatePartitionName(getBrowserSessionPartition(sess))) return true;
  try {
    const rawStoragePath = typeof (sess as { getStoragePath?: () => string | null }).getStoragePath === 'function'
      ? (sess as { getStoragePath: () => string | null }).getStoragePath()
      : (sess as { storagePath?: unknown }).storagePath;
    if (typeof rawStoragePath === 'string' && /(?:^|[\\/])partitions[\\/]for-me-owner(?:-[a-z0-9_-]+)?(?:[\\/]|$)/i.test(rawStoragePath)) {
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
  assertPartitionNotLegacyPrivate(capsuleId);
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
  if (
    userAgent.indexOf('Electron/') === -1 &&
    userAgent.indexOf('AntiFan') === -1 &&
    userAgent.indexOf('antifan-browser') === -1 &&
    userAgent.indexOf('  ') === -1
  ) {
    return userAgent.trim();
  }
  return userAgent
    .replace(UA_ELECTRON_RE, '')
    .replace(UA_ANTIFAN_RE, '')
    .replace(UA_ANTIFAN_BROWSER_RE, '')
    .replace(UA_MULTI_SPACE_RE, ' ')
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
    recordLifecycleEvent('permission.denied', { ...record });
  });
}

export function configureBrowserSessionPartition(
  partition: string,
  mode: BrowserSessionUserAgentMode = 'clean'
): Session {
  if (partition) {
    assertPartitionNotLegacyPrivate(partition);
  }
  const sess = partition ? session.fromPartition(partition) : session.defaultSession;
  setBrowserSessionUserAgentMode(sess, mode);
  armWebPermissionPolicy(sess, partition);
  if (partition) {
    partitionBySession.set(sess, partition);
    // Durable profile jars get durable cookie commits; in-memory jars are
    // disposable by definition and the default session is Electron-managed.
    // Guard each Session instance at most once so repeated tab creations in the
    // same partition avoid re-registering listeners and allocating closures.
    // Never instrument or record legacy private partitions (`persist:for-me-owner*`).
    if (partition.startsWith('persist:') && !isLegacyPrivatePartitionName(partition) && !persistentGuardsArmed.has(sess)) {
      persistentGuardsArmed.add(sess);
      armCookieDurability(sess);
      armCookieEvictionLog(sess, partition, (batch) => recordLifecycleEvent('cookies.evicted', { ...batch }));
      armGoogleAuthCookieLog(sess, partition, (record) => recordLifecycleEvent('cookies.googleAuth', { ...record }));
      armStorefrontPasswordCookieGuard(sess, partition, (record) => recordLifecycleEvent('cookies.storefrontGuard', { ...record }));
      armGoogleAuthCookieGuard(sess, partition, (record) => recordLifecycleEvent('cookies.googleAuthGuard', { ...record }));
      if (!isCookieJarPartition(partition)) {
        armCookieJarPressureGuard(sess, partition, (record) => recordLifecycleEvent('cookie-jar.pressure', { ...record }));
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
export const DEFAULT_HTTP_CACHE_TRIM_CONCURRENCY = 4;

let inFlightDefaultCacheTrim: Promise<{ scannedPartitions: number; trimmedPartitions: number }> | null = null;

/**
 * Clears ONLY the Chromium HTTP disk/media cache (`clearCache()`) for configured partitions
 * whose cache grew past `maxCacheBytesPerPartition`. Never calls `clearStorageData`, keeping
 * cookies, localStorage, IndexedDB, and auth intact.
 *
 * Scans with bounded concurrency (default 4) so multi-partition machines finish 3-4x faster
 * without spiking disk I/O, and coalesces overlapping default periodic passes.
 */
export async function trimOversizedHttpCaches(options?: {
  partitions?: readonly string[];
  maxCacheBytesPerPartition?: number;
  concurrency?: number;
  resolveSession?: (partition: string) => Session | null | undefined;
}): Promise<{ scannedPartitions: number; trimmedPartitions: number }> {
  const isDefaultCall = !options || (options.partitions === undefined && options.resolveSession === undefined);
  if (isDefaultCall && inFlightDefaultCacheTrim) {
    return inFlightDefaultCacheTrim;
  }

  const run = async (): Promise<{ scannedPartitions: number; trimmedPartitions: number }> => {
    const threshold = Math.max(0, options?.maxCacheBytesPerPartition ?? DEFAULT_HTTP_CACHE_TRIM_THRESHOLD_BYTES);
    const concurrency = Math.max(
      1,
      Math.floor(
        typeof options?.concurrency === 'number' && Number.isFinite(options.concurrency)
          ? options.concurrency
          : DEFAULT_HTTP_CACHE_TRIM_CONCURRENCY,
      ),
    );
    const resolveSession = options?.resolveSession ?? ((partition: string): Session | null | undefined => {
      try {
        return partition ? session.fromPartition(partition) : session.defaultSession;
      } catch {
        return null;
      }
    });
    const targets = Array.from(new Set(options?.partitions ?? getConfiguredPartitionNames()));
    if (targets.length === 0) {
      return { scannedPartitions: 0, trimmedPartitions: 0 };
    }

    let scannedPartitions = 0;
    let trimmedPartitions = 0;
    let nextIndex = 0;
    const workerCount = Math.min(concurrency, targets.length);

    const worker = async (): Promise<void> => {
      while (nextIndex < targets.length) {
        const idx = nextIndex++;
        const partition = targets[idx];
        if (partition === undefined) break;
        if (isLegacyPrivatePartitionName(partition)) continue;
        const sess = resolveSession(partition);
        if (!sess || isLegacyPrivateSession(sess)) continue;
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
    };

    if (workerCount === 1) {
      await worker();
    } else {
      await Promise.all(Array.from({ length: workerCount }, () => worker()));
    }
    return { scannedPartitions, trimmedPartitions };
  };

  if (!isDefaultCall) {
    return run();
  }

  const promise = run();
  inFlightDefaultCacheTrim = promise;
  try {
    return await promise;
  } finally {
    if (inFlightDefaultCacheTrim === promise) {
      inFlightDefaultCacheTrim = null;
    }
  }
}
