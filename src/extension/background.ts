import { isCookieInScope } from './domain-scoper';
import { CookieDebouncer, DeltaSyncBatch, ExtensionCookie } from './cookie-debouncer';

declare const chrome: any;

export interface BridgeAuth {
  token: string;
  port: number;
  activeCapsuleId?: string;
  activePartition?: string;
}
const HOST_NAME = 'com.antifan.bridge';
let nativePort: any = null;
let bridgeAuth: BridgeAuth | null = null;
let activeOperationToken: object | null = null;
let inFlightHandshakePromise: Promise<BridgeAuth | null> | null = null;
// The Google session is single-owner, so it is not part of the unattended default: a handshake
// would hydrate it and every wake would repeat the cycle. A user who wants it opts in through the
// stored `enabledProfiles` setting.
let enabledProfiles: string[] = ['ecommerce'];
let syncActiveTabOnly = false;
let isDeltaSyncEnabled = true;
let lastBridgeError: string | null = null;

// Native handshake backoff (spawn-storm containment).
//
// MV3 wakes this service worker on every cookie change, on the 1-minute watchdog
// alarm and on any popup message — and each wake re-evaluates this module from
// scratch, so `nativePort` is null again and the bootstrap at the bottom of this
// file opens a brand new native host. Because the handshake used to fail every
// single time, that became a spawn every couple of seconds: measured 10,296 host
// spawns over 22 hours, median gap 1.2 s, with only 92 of them ever receiving a
// message. A single-flight promise alone cannot contain that, because it only
// dedupes callers inside one worker lifetime.
//
// The deadline is therefore mirrored into chrome.storage.local: module-level
// state does not survive a worker restart, which is precisely the case that has
// to be bounded.
const HANDSHAKE_BACKOFF_BASE_MS = 2000;
const HANDSHAKE_BACKOFF_MAX_MS = 60000;
const HANDSHAKE_BACKOFF_STORAGE_KEY = 'antifanBridgeHandshakeBackoffUntil';
let handshakeFailureCount = 0;
let nextHandshakeAttemptAt = 0;

function persistHandshakeBackoff(deadline: number): void {
  if (typeof chrome === 'undefined' || !chrome.storage?.local?.set) return;
  try {
    const write = chrome.storage.local.set({ [HANDSHAKE_BACKOFF_STORAGE_KEY]: deadline });
    if (write && typeof write.catch === 'function') write.catch(() => {});
  } catch {}
}

function recordHandshakeFailure(reason: string): void {
  handshakeFailureCount = Math.min(handshakeFailureCount + 1, 16);
  const delay = Math.min(
    HANDSHAKE_BACKOFF_BASE_MS * 2 ** (handshakeFailureCount - 1),
    HANDSHAKE_BACKOFF_MAX_MS
  );
  nextHandshakeAttemptAt = Date.now() + delay;
  persistHandshakeBackoff(nextHandshakeAttemptAt);
  console.warn(
    `[AntiFan Extension] Native bridge handshake failed (${reason}); next spawn deferred ${delay}ms.`
  );
}

function recordHandshakeSuccess(): void {
  handshakeFailureCount = 0;
  nextHandshakeAttemptAt = 0;
  persistHandshakeBackoff(0);
}

/**
 * A port that died before it ever produced credentials still earns the base
 * cooldown, so a worker-restart loop cannot respawn the host faster than that
 * floor. It deliberately does NOT escalate the failure counter: an ordinary
 * Desktop restart must be able to reconnect promptly once Desktop is back.
 */
function applyDisconnectCooldown(): void {
  const deadline = Date.now() + HANDSHAKE_BACKOFF_BASE_MS;
  if (deadline > nextHandshakeAttemptAt) {
    nextHandshakeAttemptAt = deadline;
    persistHandshakeBackoff(deadline);
  }
}

const debouncer = new CookieDebouncer(async (batch: DeltaSyncBatch) => {
  await dispatchDeltaSync(batch);
}, 300, 1000);

export async function loadSettings(): Promise<void> {
  if (typeof chrome === 'undefined' || !chrome.storage?.local) return;
  const stored = await chrome.storage.local.get([
    'enabledProfiles',
    'syncActiveTabOnly',
    'isDeltaSyncEnabled',
    HANDSHAKE_BACKOFF_STORAGE_KEY,
  ]);
  if (stored.enabledProfiles) enabledProfiles = stored.enabledProfiles;
  if (typeof stored.syncActiveTabOnly === 'boolean') syncActiveTabOnly = stored.syncActiveTabOnly;
  if (typeof stored.isDeltaSyncEnabled === 'boolean') isDeltaSyncEnabled = stored.isDeltaSyncEnabled;
  // Restore a persisted cooldown: this runs on every worker wake and before the
  // bootstrap handshake, so the floor survives a service-worker restart.
  const storedBackoff = stored[HANDSHAKE_BACKOFF_STORAGE_KEY];
  if (typeof storedBackoff === 'number' && Number.isFinite(storedBackoff) && storedBackoff > Date.now()) {
    nextHandshakeAttemptAt = storedBackoff;
  }
}
export async function validateBridgeAuth(auth: BridgeAuth | null): Promise<boolean> {
  if (!auth?.token || !auth?.port) return false;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 1000);
  try {
    const res = await (typeof fetch !== 'undefined' ? fetch : globalThis.fetch)(
      `http://127.0.0.1:${auth.port}/status`,
      {
        signal: controller.signal,
        headers: { 'x-antifan-attachment-secret': auth.token },
      }
    );
    if (res.ok) {
      lastBridgeError = null;
      return true;
    }
  } catch {} finally {
    clearTimeout(timeoutId);
  }
  return false;
}

/**
 * Open one native messaging port and dispatch a single HANDSHAKE.
 *
 * Returns true only when a port was actually opened and the handshake frame was
 * queued; false means no host process could be reached, and the caller must back
 * off rather than reconnect immediately.
 */
export function connectNativeMessaging(): boolean {
  if (typeof chrome === 'undefined' || !chrome.runtime?.connectNative) return false;
  try {
    if (nativePort) {
      const oldPort = nativePort;
      nativePort = null;
      try { oldPort.disconnect(); } catch {}
    }

    const port = chrome.runtime.connectNative(HOST_NAME);

    // Chrome reports a failed launch through runtime.lastError instead of
    // throwing. Reading it is mandatory here: it clears Chrome's
    // unchecked-runtime.lastError warning and tells us the port is already dead,
    // so posting into it (and hot-looping a reconnect) would be pointless.
    const launchError = chrome.runtime?.lastError?.message;
    if (typeof launchError === 'string' && launchError.length > 0) {
      lastBridgeError = launchError;
      try { port.disconnect(); } catch {}
      recordHandshakeFailure('launch-failed');
      return false;
    }

    nativePort = port;

    port.onMessage.addListener(async (msg: any) => {
      if (nativePort !== port) return;
      if (msg.status === 'SUCCESS' && msg.token) {
        lastBridgeError = null;
        bridgeAuth = {
          token: msg.token,
          port: msg.port,
          activeCapsuleId: msg.activeCapsuleId,
          activePartition: msg.activePartition,
        };
        recordHandshakeSuccess();
        triggerAutoHydration().catch(() => {});
      } else if (msg.status === 'ERROR') {
        lastBridgeError = msg.message || msg.error || 'NATIVE_IPC_ERROR';
        bridgeAuth = null;
        // Desktop answered but refused the handshake (bad nonce, IPC down, ...).
        // Escalate the cooldown so the answer cannot be retried in a tight loop.
        recordHandshakeFailure(msg.error || 'desktop-error');
        if (nativePort === port) {
          try { nativePort.disconnect(); } catch {}
          nativePort = null;
        }
      }
    });
    port.onDisconnect.addListener(() => {
      if (nativePort === port) {
        // Must be read inside the listener, otherwise Chrome logs an unchecked
        // runtime.lastError on every host teardown.
        const disconnectMsg = chrome.runtime.lastError?.message;
        if (typeof disconnectMsg === 'string' && disconnectMsg.length > 0) {
          lastBridgeError = disconnectMsg;
        }
        const wasAuthenticated = Boolean(bridgeAuth?.token);
        nativePort = null;
        bridgeAuth = null;
        // Only a port that never produced credentials earns a cooldown. A clean
        // teardown of an authenticated session (worker suspension) must be free to
        // re-handshake immediately on the next wake, or cookie sync would stall.
        if (!wasAuthenticated) applyDisconnectCooldown();
      }
    });

    try {
      port.postMessage({ action: 'HANDSHAKE' });
    } catch (postErr: any) {
      // Disconnected port object: fail this attempt instead of reconnecting now.
      lastBridgeError = postErr?.message || 'NATIVE_PORT_DISCONNECTED';
      if (nativePort === port) {
        try { nativePort.disconnect(); } catch {}
        nativePort = null;
      }
      recordHandshakeFailure('port-disconnected');
      return false;
    }
    return true;
  } catch (err: any) {
    lastBridgeError = err?.message || 'NATIVE_CONNECT_FAILED';
    recordHandshakeFailure('connect-threw');
    console.error('[AntiFan Extension] Failed to connect native messaging:', err);
    return false;
  }
}

export async function ensureBridgeAuth(forceRefresh = false): Promise<BridgeAuth | null> {
  if (forceRefresh) {
    bridgeAuth = null;
    activeOperationToken = null;
    inFlightHandshakePromise = null;
    if (nativePort) {
      try { nativePort.disconnect(); } catch {}
      nativePort = null;
    }
  } else if (inFlightHandshakePromise) {
    return inFlightHandshakePromise;
  } else if (Date.now() < nextHandshakeAttemptAt) {
    // Inside the backoff window. Fail closed and cheap: no host spawn, no
    // loopback HTTP probe, no cookie bytes leaving the browser. Callers simply
    // see "not connected" and report NOT_CONNECTED_TO_ANTIFAN.
    return null;
  }

  const token = {};
  activeOperationToken = token;

  const operation = (async () => {
    await Promise.resolve();
    try {
      bridgeAuth = null;
      lastBridgeError = null;

      let attemptedHandshake = false;
      if (!nativePort) {
        attemptedHandshake = connectNativeMessaging();
      } else {
        try {
          nativePort.postMessage({ action: 'HANDSHAKE' });
          attemptedHandshake = true;
        } catch {
          try { nativePort.disconnect(); } catch {}
          nativePort = null;
          attemptedHandshake = connectNativeMessaging();
        }
      }

      const start = Date.now();
      while (Date.now() - start < 1500) {
        // If superseded by a newer operation, abort this one cleanly
        if (activeOperationToken !== token) {
          return null;
        }
        const currentAuth = bridgeAuth as unknown as BridgeAuth | null;
        if (currentAuth && typeof currentAuth.token === 'string' && typeof currentAuth.port === 'number') {
          return currentAuth;
        }
        if (lastBridgeError) {
          // connectNativeMessaging()/onMessage already recorded the failure and
          // its cooldown; nothing to add here.
          return null;
        }
        await new Promise((r) => setTimeout(r, 40));
      }

      // The 1500 ms window closed with no credentials. A cold Electron-as-node
      // host needs 1.1-2.4 s to boot, so this is the common cold-start outcome;
      // defer the next spawn instead of letting the next cookie change create a
      // second host while this one's reply is still in flight.
      if (attemptedHandshake) recordHandshakeFailure('timeout');

      return null;
    } finally {
      if (activeOperationToken === token) {
        activeOperationToken = null;
        inFlightHandshakePromise = null;
      }
    }
  })();

  inFlightHandshakePromise = operation;
  return operation;
}

export function __resetExtensionStateForTesting(): void {
  if (nativePort) {
    try { nativePort.disconnect(); } catch {}
    nativePort = null;
  }
  bridgeAuth = null;
  activeOperationToken = null;
  inFlightHandshakePromise = null;
  lastBridgeError = null;
  handshakeFailureCount = 0;
  nextHandshakeAttemptAt = 0;
  isHydrating = false;
}



export async function executeAuthenticatedCookieImport(
  payload: any,
  authSupplier: () => Promise<BridgeAuth | null>,
  reauthSupplier: () => Promise<BridgeAuth | null>,
  fetchFn: typeof fetch = fetch
): Promise<{ success: boolean; count: number; error?: string }> {
  let auth = await authSupplier();
  if (!auth?.token || !auth?.port) {
    return { success: false, count: 0, error: 'NOT_CONNECTED_TO_ANTIFAN' };
  }

  const postImport = async (currentAuth: BridgeAuth) => {
    return await fetchFn(`http://127.0.0.1:${currentAuth.port}/api/cookies/import`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${currentAuth.token}`,
        'x-antifan-attachment-secret': currentAuth.token,
      },
      body: JSON.stringify({
        ...payload,
        partition: currentAuth.activePartition || payload.partition || undefined,
      }),
    });
  };

  try {
    let resp = await postImport(auth);

    // If token rotated or stale, re-handshake and retry once!
    if (resp.status === 401) {
      console.warn('[AntiFan Extension] Received 401 Unauthorized, refreshing authentication with Desktop Bridge...');
      auth = await reauthSupplier();
      if (!auth?.token || !auth?.port) {
        return { success: false, count: 0, error: 'REAUTH_FAILED_AFTER_401' };
      }
      resp = await postImport(auth);
    }

    if (resp.ok) {
      const resData = await resp.json().catch(() => ({}));
      const importedCount = typeof resData.importedCount === 'number'
        ? resData.importedCount
        : (Array.isArray(payload.cookies) ? payload.cookies.length : 0);
      return { success: true, count: importedCount };
    }

    const errText = await resp.text().catch(() => '');
    return { success: false, count: 0, error: `HTTP_${resp.status}: ${errText}` };
  } catch (err: any) {
    return { success: false, count: 0, error: err.message || 'NETWORK_ERROR' };
  }
}

export async function dispatchFullSync(allCookies: ExtensionCookie[]): Promise<{ success: boolean; count: number; error?: string }> {
  if (!allCookies || allCookies.length === 0) {
    return { success: false, count: 0, error: 'NO_COOKIES_FOUND' };
  }

  const payload = {
    profileName: 'Chrome Live (Zero-Touch Native)',
    source: 'chrome-extension-hydrate',
    timestamp: Date.now(),
    cookies: allCookies.map((c: any) => ({
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path,
      secure: c.secure,
      httpOnly: c.httpOnly,
      sameSite: c.sameSite,
      expirationDate: c.expirationDate,
    })),
  };

  return await executeAuthenticatedCookieImport(
    payload,
    () => ensureBridgeAuth(false),
    () => ensureBridgeAuth(true)
  );
}

export async function dispatchDeltaSync(
  batch: DeltaSyncBatch,
  options: { googleAuthOptIn?: boolean } = {}
): Promise<{ success: boolean; count: number; error?: string }> {
  // One-way additive: do not attempt to propagate deletions; no-op if no upserts
  if (!batch.upserted || batch.upserted.length === 0) {
    return { success: true, count: 0 };
  }

  // Strictly strip removals before HTTP to respect server's one-way additive contract.
  // An explicit manual opt-in is declared as such: the bridge refuses the Google session
  // for every payload that does not carry it, and treats a manual import as set-if-absent.
  const payload = options.googleAuthOptIn
    ? {
        cookies: batch.upserted,
        source: 'chrome-extension-manual',
        allowGoogleAuth: true,
        timestamp: Date.now(),
      }
    : {
        cookies: batch.upserted,
        source: 'chrome-extension-delta',
        timestamp: Date.now(),
      };

  return await executeAuthenticatedCookieImport(
    payload,
    () => ensureBridgeAuth(false),
    () => ensureBridgeAuth(true)
  );
}

let isHydrating = false;

// Hydrate dedupe.
//
// Every successful handshake starts a hydrate, and MV3 re-handshakes on every
// worker wake, so without memory the same unchanged jar is re-posted over and
// over. Like the handshake backoff, the record lives in chrome.storage.local:
// module state does not survive a worker restart, which is the case that has to
// be bounded. The receiver stays the authority (it never overwrites a live
// cookie from a hydrate); this only avoids the repeat traffic.
//
// The digest is keyed by the target partition, not by the grant token: the token
// is a fresh UUID per handshake, so including it would make every wake look new.
const HYDRATE_DIGEST_STORAGE_KEY = 'antifanHydrateDigest';
const HYDRATE_MIN_INTERVAL_MS = 30 * 60 * 1000;

interface HydrateRecord {
  digest: string;
  at: number;
}

// Rows hash name|domain|path only. A rolling expiry (Google and storefront cookies re-issue the
// same cookie with a later `expirationDate` on every visit) must not make an unchanged jar look new.
async function computeHydrateDigest(cookies: ExtensionCookie[], target: string): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return '';
  const rows = cookies
    .map((c) => `${c.name}|${c.domain}|${c.path}`)
    .sort();
  const bytes = new TextEncoder().encode(`${target}\n${rows.join('\n')}`);
  const hash = new Uint8Array(await subtle.digest('SHA-256', bytes));
  return Array.from(hash, (b) => b.toString(16).padStart(2, '0')).join('');
}

async function readHydrateRecord(): Promise<HydrateRecord | null> {
  if (typeof chrome === 'undefined' || !chrome.storage?.local?.get) return null;
  try {
    const stored = await chrome.storage.local.get([HYDRATE_DIGEST_STORAGE_KEY]);
    const record = stored?.[HYDRATE_DIGEST_STORAGE_KEY];
    if (record && typeof record.digest === 'string' && typeof record.at === 'number') return record;
  } catch {}
  return null;
}

async function persistHydrateRecord(record: HydrateRecord): Promise<void> {
  if (typeof chrome === 'undefined' || !chrome.storage?.local?.set) return;
  try {
    await chrome.storage.local.set({ [HYDRATE_DIGEST_STORAGE_KEY]: record });
  } catch {}
}

export async function triggerAutoHydration(): Promise<{ success: boolean; count: number; error?: string }> {
  if (isHydrating) {
    return { success: true, count: 0 };
  }
  if (typeof chrome === 'undefined' || !chrome.cookies?.getAll) {
    return { success: false, count: 0, error: 'CHROME_COOKIES_UNAVAILABLE' };
  }
  isHydrating = true;
  try {
    const allCookies = await chrome.cookies.getAll({});
    const scopedCookies = allCookies.filter((c: ExtensionCookie) =>
      isCookieInScope(c, enabledProfiles)
    );
    if (scopedCookies.length === 0) {
      return { success: true, count: 0 };
    }
    const target = `${bridgeAuth?.activePartition ?? ''}|${bridgeAuth?.activeCapsuleId ?? ''}`;
    const digest = await computeHydrateDigest(scopedCookies, target);
    if (digest) {
      const previous = await readHydrateRecord();
      if (previous && previous.digest === digest && Date.now() - previous.at < HYDRATE_MIN_INTERVAL_MS) {
        return { success: true, count: 0 };
      }
    }
    const result = await dispatchFullSync(scopedCookies);
    console.log(`[AntiFan Extension] Auto-hydrated ${result.count} cookies into AntiFan Desktop.`);
    if (result.success && digest) {
      await persistHydrateRecord({ digest, at: Date.now() });
    }
    return result;
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn('[AntiFan Extension] Auto-hydration notice:', message);
    return { success: false, count: 0, error: message || 'AUTO_HYDRATION_FAILED' };
  } finally {
    isHydrating = false;
  }
}

async function getActiveTabHostname(): Promise<string | null> {
  if (typeof chrome === 'undefined' || !chrome.tabs?.query) return null;
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tabs.length > 0 && tabs[0].url) {
      const url = new URL(tabs[0].url);
      return url.hostname;
    }
  } catch {}
  return null;
}

// Listen to cookie changes
if (typeof chrome !== 'undefined' && chrome.cookies?.onChanged) {
  chrome.cookies.onChanged.addListener(async (changeInfo: any) => {
    if (!isDeltaSyncEnabled) return;

    const activeTabHost = syncActiveTabOnly ? await getActiveTabHostname() : null;
    const inScope = isCookieInScope(
      changeInfo.cookie,
      enabledProfiles,
      activeTabHost
    );

    if (inScope) {
      debouncer.addChange(changeInfo);
    }
  });
}

// Runtime messages from popup
if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage) {
  chrome.runtime.onMessage.addListener((request: any, sender: any, sendResponse: (res: any) => void) => {

    if (request.action === 'SYNC_ACTIVE_TAB') {
      (async () => {
        try {
          const activeHost = await getActiveTabHostname();
          if (!activeHost) {
            sendResponse({ success: false, error: 'NO_ACTIVE_TAB' });
            return;
          }

          // `allowGoogleAuth` marks a deliberate manual sync, but it only admits the Google
          // session together with an explicit opt-in from the caller (`googleAuthOptIn`).
          const googleAuthOptIn = request.googleAuthOptIn === true;
          const allCookies = await chrome.cookies.getAll({});
          const targetCookies = allCookies.filter((c: ExtensionCookie) =>
            isCookieInScope(c, enabledProfiles, activeHost, [], { allowGoogleAuth: true, googleAuthOptIn })
          );

          // Report what the bridge actually accepted, never what we attempted:
          // the receiver drops out-of-scope domains and reports them as
          // `filteredCount`, so echoing `targetCookies.length` here announced a
          // successful sync for batches that landed nothing at all.
          const dispatched = await dispatchDeltaSync({ upserted: targetCookies, removed: [] }, { googleAuthOptIn });
          sendResponse({
            success: dispatched.success,
            count: dispatched.count,
            attempted: targetCookies.length,
            error: dispatched.error,
          });
        } catch (err: any) {
          sendResponse({ success: false, error: err.message });
        }
      })();
      return true;
    }

    if (request.action === 'GET_STATUS') {
      (async () => {
        const auth = await ensureBridgeAuth(false);
        sendResponse({
          connected: Boolean(auth?.token && auth?.port),
          auth,
          lastError: auth?.token ? null : lastBridgeError,
          enabledProfiles,
          syncActiveTabOnly,
          isDeltaSyncEnabled,
        });
      })();
      return true;
    }
    if (request.action === 'RECONNECT') {
      (async () => {
        const auth = await ensureBridgeAuth(true);
        sendResponse({ status: 'RECONNECTED', connected: Boolean(auth?.token), auth });
      })();
      return true;
    }

    return false;
  });
}

// Start up

// Watchdog for MV3 Service Worker suspension recovery
if (typeof chrome !== 'undefined' && chrome.alarms) {
  try {
    chrome.alarms.create('antifan-bridge-watchdog', { periodInMinutes: 1 });
    chrome.alarms.onAlarm.addListener((alarm: { name?: string }) => {
      if (alarm && alarm.name === 'antifan-bridge-watchdog') {
        if (!bridgeAuth?.token) {
          ensureBridgeAuth().catch(() => {});
        }
      }
    });
  } catch {}
}

if (typeof chrome !== 'undefined' && chrome.runtime?.onSuspend) {
  try {
    chrome.runtime.onSuspend.addListener(() => {
      // Flush is suppressed on shutdown/suspension to avoid sending exit cleanup removals
      debouncer.clear();
    });
  } catch {}
}
if (typeof chrome !== 'undefined' && chrome.runtime?.onStartup) {
  chrome.runtime.onStartup.addListener(() => {
    loadSettings().then(async () => {
      await ensureBridgeAuth();
    });
  });
}
loadSettings().then(async () => {
  await ensureBridgeAuth();
});
