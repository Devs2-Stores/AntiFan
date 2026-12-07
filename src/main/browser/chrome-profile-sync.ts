/**
 * AntiFan Browser Desktop — Chrome Profile & Bookmark Sync
 * Provides Chrome profile & bookmark integration (read-only, local-first).
 * Cookie hydration is handled securely via LocalSessionVault / CDP.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as http from 'http';
import { spawn, execFile, type ChildProcess } from 'child_process';
import { promisify } from 'util';
const execFileAsync = promisify(execFile);
import { LocalSessionVault } from './local-session-vault';
import { settleWithinBound } from './target-operation-chain';
export interface ChromeProfileInfo {
  id: string; // 'Default', 'Profile 1', etc.
  name: string; // 'Personal', 'Work', etc.
  avatar?: string;
  path: string;
  active?: boolean;
}

/**
 * Builds the cookies.set() payload for one decrypted Chrome cookie.
 *
 * Chrome's SQLite host_key distinguishes host-only cookies (bare host, no
 * leading dot) from domain cookies (leading dot). A host-only cookie — and
 * every `__Host-` prefixed cookie per RFC 6265bis — must be set without a
 * Domain attribute, or Chromium rejects the set call and the cookie silently
 * never imports. sameSite is mapped from SQLite's numeric flags; level 0 is
 * only treated as no_restriction when the cookie is secure, matching Chrome's
 * own session-restore behavior.
 */
export function cookieImportSetDetails(
  name: string,
  host: string,
  value: string,
  path: string,
  secure: boolean,
  httpOnly: boolean,
  samesite: number,
  expires?: number,
  options?: { persistSessionCookies?: boolean; sessionTtlSeconds?: number }
): Electron.CookiesSetDetails | null {
  const scheme = secure ? 'https://' : 'http://';
  const domain = host.startsWith('.') ? host.substring(1) : host;
  const cookieUrl = `${scheme}${domain}${path || '/'}`;

  let sameSite: 'unspecified' | 'no_restriction' | 'lax' | 'strict' = 'unspecified';
  if (samesite === 1) sameSite = 'lax';
  else if (samesite === 2) sameSite = 'strict';
  else if (samesite === 0 && secure) sameSite = 'no_restriction';

  const details: Electron.CookiesSetDetails = {
    url: cookieUrl,
    name,
    value,
    path: path || '/',
    secure,
    httpOnly,
    sameSite,
  };
  // Host-only cookies (bare host_key, and `__Host-` prefix by RFC 6265bis)
  // must not carry a Domain attribute or Chromium rejects the set call.
  if (host.startsWith('.') && !name.startsWith('__Host-')) {
    details.domain = host;
  }

  // Chromium SQLite stores expires_utc in microseconds since Jan 1, 1601 (Windows epoch)
  if (typeof expires === 'number' && expires > 0) {
    if (expires > 11644473600000000) {
      const unixSeconds = Math.floor((expires - 11644473600000000) / 1000000);
      if (unixSeconds <= Math.floor(Date.now() / 1000)) {
        // Expired persistent cookie: return null so caller skips it rather than reviving it as a session cookie
        return null;
      }
      details.expirationDate = unixSeconds;
    }
  } else if (options?.persistSessionCookies) {
    const ttl = options.sessionTtlSeconds ?? 30 * 24 * 60 * 60;
    details.expirationDate = Math.floor(Date.now() / 1000) + ttl;
  }

  return details;
}

export interface ExtensionCookieInput {
  name: string;
  value: string;
  domain?: string;
  host?: string;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  sameSite?: 'unspecified' | 'no_restriction' | 'lax' | 'strict' | string;
  expirationDate?: number;
  persistSession?: boolean;
}

export const DEFAULT_PERSISTENT_SESSION_COOKIE_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days

/**
 * CDP reachability probe budgets. `CDP_PROBE_REQUEST_TIMEOUT_MS` is the socket-idle timeout that
 * covers a socket that stays open and silent; `CDP_PROBE_ATTEMPT_BOUND_MS` is the backstop above
 * it, because there is a third case that answers NOTHING at all: a response torn down mid-body
 * emits no `end` on the response, no `error` on the request, and the socket is destroyed rather
 * than idle, so no timeout fires either. Both stay far below the 6s caller budget.
 */
const CDP_PROBE_REQUEST_TIMEOUT_MS = 600;
const CDP_PROBE_ATTEMPT_BOUND_MS = 900;

interface ExtensionCookieImportOptions {
  /**
   * When true, session cookies without an explicit expiration date are assigned
   * a durable expirationDate (default: 30 days) so Electron commits them to disk SQLite
   * instead of dropping them from volatile RAM upon browser exit or restart.
   */
  persistSessionCookies?: boolean;
  /** Custom TTL in seconds for persisted session cookies (defaults to 30 days) */
  sessionTtlSeconds?: number;
}

/**
 * Builds the cookies.set() payload for a cookie exported from a Chrome Extension (chrome.cookies API).
 * Handles Unix epoch seconds for expirationDate, RFC 6265bis __Host- constraints, and sameSite mappings.
 */
export function extensionCookieImportSetDetails(
  cookie: ExtensionCookieInput,
  options?: ExtensionCookieImportOptions
): Electron.CookiesSetDetails | null {
  if (!cookie || !cookie.name || cookie.value === undefined || cookie.value === null) {
    return null;
  }

  const host = cookie.domain || cookie.host || '';
  if (!host) return null;

  const secure = Boolean(cookie.secure);
  const scheme = secure ? 'https://' : 'http://';
  const domain = host.startsWith('.') ? host.substring(1) : host;
  const cookiePath = cookie.path || '/';
  const cookieUrl = `${scheme}${domain}${cookiePath}`;

  let sameSite: 'unspecified' | 'no_restriction' | 'lax' | 'strict' = 'unspecified';
  if (cookie.sameSite === 'lax') sameSite = 'lax';
  else if (cookie.sameSite === 'strict') sameSite = 'strict';
  else if (cookie.sameSite === 'no_restriction') sameSite = 'no_restriction';
  else sameSite = 'unspecified';

  const details: Electron.CookiesSetDetails = {
    url: cookieUrl,
    name: cookie.name,
    value: cookie.value,
    path: cookiePath,
    secure,
    httpOnly: Boolean(cookie.httpOnly),
    sameSite,
  };

  if (host.startsWith('.') && !cookie.name.startsWith('__Host-')) {
    details.domain = host;
  }

  // Chrome Extension expirationDate is in Unix epoch seconds (float or integer)
  const nowSeconds = Math.floor(Date.now() / 1000);
  if (typeof cookie.expirationDate === 'number' && cookie.expirationDate > 0) {
    const unixSeconds = Math.floor(cookie.expirationDate);
    if (unixSeconds <= nowSeconds) {
      // Expired cookie: skip it
      return null;
    }
    details.expirationDate = unixSeconds;
  } else if (options?.persistSessionCookies || cookie.persistSession) {
    // Elevate volatile in-memory session cookie to persistent cookie so login survives restart
    const ttl = options?.sessionTtlSeconds ?? DEFAULT_PERSISTENT_SESSION_COOKIE_TTL_SECONDS;
    details.expirationDate = nowSeconds + ttl;
  }

  return details;
}

/** Outcome of handing one URL to the user's installed Google Chrome. */
export type ChromeOpenResult =
  | { ok: true }
  | { ok: false; reason: 'INVALID_URL' | 'CHROME_NOT_FOUND' | 'LAUNCH_FAILED'; message: string };

export class ChromeProfileSyncManager {
  private static instance: ChromeProfileSyncManager;
  private chromeUserDataPath: string;
  public activeProfileId: string = 'Default';
  private cachedProfiles: ChromeProfileInfo[] | null = null;
  private cacheTimestamp: number = 0;
  private cachedLocalStateMtimeMs: number | null = null;
  private cacheEpoch = 0;
  private inFlightProfileRefresh: Promise<ChromeProfileInfo[]> | null = null;
  private readonly CACHE_TTL_MS = 30000;
  private chromeRunningCache: { value: boolean; timestamp: number } | null = null;
  private readonly CHROME_RUNNING_CACHE_TTL_MS = 3000;
  private inFlightChromeCheck: Promise<boolean> | null = null;

  private constructor() {
    this.chromeUserDataPath = path.join(
      process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
      'Google',
      'Chrome',
      'User Data'
    );
  }

  public static getInstance(): ChromeProfileSyncManager {
    if (!ChromeProfileSyncManager.instance) {
      ChromeProfileSyncManager.instance = new ChromeProfileSyncManager();
    }
    return ChromeProfileSyncManager.instance;
  }

  public getActiveProfile(): ChromeProfileInfo | undefined {
    const profiles = this.getAvailableProfiles();
    return profiles.find((p) => p.id === this.activeProfileId) || profiles[0];
  }

  public getProfileById(profileId?: string): ChromeProfileInfo | undefined {
    const targetId = typeof profileId === 'string' ? profileId.trim() : '';
    const profiles = this.getAvailableProfiles();
    if (!targetId) return this.getActiveProfile();
    const matched = profiles.find((p) => p.id === targetId);
    if (matched) {
      return { ...matched, active: true };
    }
    return this.getActiveProfile();
  }

  private withActiveFlag(profiles: ChromeProfileInfo[]): ChromeProfileInfo[] {
    return profiles.map((p) => ({
      ...p,
      active: p.id === this.activeProfileId || (this.activeProfileId === 'Default' && profiles.length === 1 && p.id === 'Default' && p.active),
    }));
  }

  private parseLocalStateProfiles(raw: string, hasDefaultDir: boolean): ChromeProfileInfo[] {
    const localState = JSON.parse(raw);
    const infoCache = localState.profile?.info_cache || {};
    const profiles: ChromeProfileInfo[] = [];

    for (const [id, info] of Object.entries(infoCache)) {
      const pInfo = info as any;
      profiles.push({
        id,
        name: pInfo.name || id,
        avatar: pInfo.avatar_icon,
        path: path.join(this.chromeUserDataPath, id),
        active: id === this.activeProfileId,
      });
    }

    if (profiles.length === 0 && hasDefaultDir) {
      profiles.push({
        id: 'Default',
        name: 'Default Profile',
        path: path.join(this.chromeUserDataPath, 'Default'),
        active: true,
      });
    }
    return profiles;
  }

  private refreshProfilesAsync(): Promise<ChromeProfileInfo[]> {
    if (this.inFlightProfileRefresh) return this.inFlightProfileRefresh;
    const localStatePath = path.join(this.chromeUserDataPath, 'Local State');
    const epoch = this.cacheEpoch;
    this.inFlightProfileRefresh = (async () => {
      try {
        const st = await fs.promises.stat(localStatePath).catch(() => null);
        if (epoch !== this.cacheEpoch) {
          return this.withActiveFlag(this.cachedProfiles || []);
        }
        if (!st) {
          this.cachedProfiles = [];
          this.cachedLocalStateMtimeMs = null;
          this.cacheTimestamp = Date.now();
          return [];
        }
        if (this.cachedLocalStateMtimeMs !== null && st.mtimeMs === this.cachedLocalStateMtimeMs && this.cachedProfiles !== null) {
          this.cacheTimestamp = Date.now();
          return this.withActiveFlag(this.cachedProfiles);
        }
        const raw = await fs.promises.readFile(localStatePath, 'utf8');
        const hasDefaultDir = await fs.promises.access(path.join(this.chromeUserDataPath, 'Default')).then(() => true, () => false);
        if (epoch !== this.cacheEpoch) {
          return this.withActiveFlag(this.cachedProfiles || []);
        }
        const profiles = this.parseLocalStateProfiles(raw, hasDefaultDir);
        this.cachedProfiles = profiles;
        this.cachedLocalStateMtimeMs = st.mtimeMs;
        this.cacheTimestamp = Date.now();
        return this.withActiveFlag(profiles);
      } catch (err) {
        console.error('[ChromeProfileSync] Failed to refresh Chrome profiles asynchronously:', err);
        return this.withActiveFlag(this.cachedProfiles || []);
      } finally {
        this.inFlightProfileRefresh = null;
      }
    })();
    return this.inFlightProfileRefresh;
  }

  public prewarmProfilesAsync(): Promise<ChromeProfileInfo[]> {
    return this.refreshProfilesAsync();
  }

  /**
   * Get all detected Google Chrome Profiles on the user's computer
   */
  public getAvailableProfiles(forceRefresh = false): ChromeProfileInfo[] {
    const now = Date.now();
    if (!forceRefresh && this.cachedProfiles !== null) {
      if (now - this.cacheTimestamp >= this.CACHE_TTL_MS) {
        void this.refreshProfilesAsync();
      }
      return this.withActiveFlag(this.cachedProfiles);
    }

    const localStatePath = path.join(this.chromeUserDataPath, 'Local State');
    if (!fs.existsSync(localStatePath)) {
      this.cachedProfiles = [];
      this.cachedLocalStateMtimeMs = null;
      this.cacheTimestamp = now;
      return [];
    }

    try {
      const stat = fs.statSync(localStatePath);
      const raw = fs.readFileSync(localStatePath, 'utf8');
      const hasDefaultDir = fs.existsSync(path.join(this.chromeUserDataPath, 'Default'));
      const profiles = this.parseLocalStateProfiles(raw, hasDefaultDir);

      this.cachedProfiles = profiles;
      this.cachedLocalStateMtimeMs = stat.mtimeMs;
      this.cacheTimestamp = now;
      this.cacheEpoch += 1;
      return this.withActiveFlag(profiles);
    } catch (err) {
      console.error('[ChromeProfileSync] Failed to read Chrome profiles:', err);
      return this.withActiveFlag(this.cachedProfiles || []);
    }
  }

  public invalidateCache(): void {
    this.cacheEpoch += 1;
    this.cachedProfiles = null;
    this.cacheTimestamp = 0;
    this.cachedLocalStateMtimeMs = null;
  }

  /** True when the named profile directory exists on disk (fail-closed partition routing). */
  public hasProfile(profileId: string): boolean {
    return fs.existsSync(path.join(this.chromeUserDataPath, profileId));
  }

  /**
   * Reads Bookmarks from selected Chrome profile
   */
  public getChromeBookmarks(profileId = 'Default'): Array<{ title: string; url: string }> {
    const bookmarksPath = path.join(this.chromeUserDataPath, profileId, 'Bookmarks');
    if (!fs.existsSync(bookmarksPath)) return [];

    try {
      const data = JSON.parse(fs.readFileSync(bookmarksPath, 'utf8'));
      const result: Array<{ title: string; url: string }> = [];

      const traverse = (node: any) => {
        if (!node) return;
        if (node.type === 'url' && node.url && node.name) {
          result.push({ title: node.name, url: node.url });
        }
        if (node.children && Array.isArray(node.children)) {
          node.children.forEach(traverse);
        }
      };

      if (data.roots) {
        traverse(data.roots.bookmark_bar);
        traverse(data.roots.other);
        traverse(data.roots.synced);
      }

      return result;
    } catch (err) {
      console.error('[ChromeProfileSync] Failed to read Chrome bookmarks:', err);
      return [];
    }
  }
  /**
   * Discovers the Google Chrome executable path on the host system
   */
  public getChromeExecutablePath(): string | null {
    const candidates = [
      path.join(process.env.PROGRAMFILES || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Google', 'Chrome', 'Application', 'chrome.exe'),
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
    return null;
  }

  /**
   * Open one http(s) URL in the user's real, installed Google Chrome (its own profile and
   * session, not AntiFan's). Chrome is spawned detached with the URL as its only argument, so a
   * running Chrome takes it as a new tab and an idle machine starts Chrome normally.
   */
  public openUrlInChrome(url: string): Promise<ChromeOpenResult> {
    let href = '';
    try {
      const parsed = new URL(url);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') href = parsed.href;
    } catch {}
    if (!href) {
      return Promise.resolve({ ok: false, reason: 'INVALID_URL', message: 'Chỉ mở được liên kết http/https bằng Chrome' });
    }
    const chromeExe = this.getChromeExecutablePath();
    if (!chromeExe) {
      return Promise.resolve({ ok: false, reason: 'CHROME_NOT_FOUND', message: 'Không tìm thấy Google Chrome trên máy tính.' });
    }
    const { promise, resolve } = Promise.withResolvers<ChromeOpenResult>();
    const child = spawn(chromeExe, [href], { detached: true, stdio: 'ignore' });
    child.once('error', (err) => {
      resolve({ ok: false, reason: 'LAUNCH_FAILED', message: `Không mở được Chrome: ${err.message}` });
    });
    child.once('spawn', () => {
      child.unref();
      resolve({ ok: true });
    });
    return promise;
  }

  /**
   * Fast synchronous check using last cached result (zero main-thread blocking).
   */
  public isChromeRunningSync(): boolean {
    return this.chromeRunningCache?.value ?? false;
  }

  /**
   * Checks if Chrome is actively running on the machine asynchronously without blocking the main event loop.
   * Caches result for 3 seconds to avoid process spawn storms.
   */
  public async isChromeRunning(): Promise<boolean> {
    const now = Date.now();
    if (this.chromeRunningCache && now - this.chromeRunningCache.timestamp < this.CHROME_RUNNING_CACHE_TTL_MS) {
      return this.chromeRunningCache.value;
    }
    if (this.inFlightChromeCheck) {
      return this.inFlightChromeCheck;
    }
    this.inFlightChromeCheck = (async () => {
      if (process.platform === 'win32') {
        try {
          const { stdout } = await execFileAsync('tasklist', ['/FI', 'IMAGENAME eq chrome.exe', '/NH'], {
            windowsHide: true,
            timeout: 2000,
          });
          const isRunning = stdout.toLowerCase().includes('chrome.exe');
          this.chromeRunningCache = { value: isRunning, timestamp: Date.now() };
          return isRunning;
        } catch {
          this.chromeRunningCache = { value: false, timestamp: Date.now() };
          return false;
        }
      }
      return false;
    })().finally(() => {
      this.inFlightChromeCheck = null;
    });
    return this.inFlightChromeCheck;
  }

  /**
   * Copies just enough of a Chrome profile for a one-shot cookie pull into an
   * owned temp user-data-dir: the profile's Network cookie store (LevelDB) and
   * the user-data-dir's Local State (where App-Bound Encryption keys live).
   * The real profile is never opened for writing, so a running Chrome cannot
   * race us — but we still refuse to run while Chrome is open (see caller).
   * NOTE: cookie rows only exist on disk if Chrome was shut down normally;
   * a hard-killed Chrome never gets to flush its cookie store.
   */
  private cloneMinimalProfile(profileId: string, profilePath: string, tempDir: string): void {
    const localStateSrc = path.join(this.chromeUserDataPath, 'Local State');
    if (fs.existsSync(localStateSrc)) {
      fs.copyFileSync(localStateSrc, path.join(tempDir, 'Local State'));
    }
    const networkSrc = path.join(profilePath, 'Network');
    if (fs.existsSync(networkSrc)) {
      fs.cpSync(networkSrc, path.join(tempDir, profileId, 'Network'), { recursive: true });
    }
  }
  /**
   * Waits for Chrome (launched with --remote-debugging-port=0) to write its
   * DevToolsActivePort file in the owned user-data-dir. Returns the OS-assigned
   * ephemeral port, or null on timeout. NOTE: callers must remove any stale
   * DevToolsActivePort BEFORE spawning — an old file from a previous launch
   * would be read before the new Chrome overwrites it.
   */
  private async waitForDevToolsPort(tempDir: string, timeoutMs: number): Promise<number | null> {
    const devtoolsFile = path.join(tempDir, 'DevToolsActivePort');
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const raw = fs.readFileSync(devtoolsFile, 'utf8');
        const port = Number.parseInt((raw.split(/\r?\n/)[0] || '').trim(), 10);
        if (Number.isInteger(port) && port > 0) return port;
      } catch {}
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    return null;
  }

  /**
   * Confirms the DevTools HTTP endpoint actually answers before the CDP WS
   * import (DevToolsActivePort is written at bind time; this guards against
   * races and stale-file reads). Bounded retries, then false.
   *
   * Each attempt is bounded on its own, because a reply can fail to arrive as NOTHING at all:
   * measured on this platform, a response torn down mid-body (RST after the headers) emits no
   * `end` on the response and no `error` on the request, and the socket is destroyed rather than
   * idle so its timeout never fires either. An attempt that waited on those events alone would
   * stay pending forever, and because the retry deadline is only consulted between attempts, the
   * whole probe would never return — neither success nor failure.
   */
  private async probeCdpReachable(port: number, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const attemptBoundMs = Math.min(CDP_PROBE_ATTEMPT_BOUND_MS, Math.max(1, deadline - Date.now()));
      // `reached` is only ever set from a completed response: an abort, an error, a timeout or a
      // bound expiry all mean "this attempt did not reach the endpoint", never a healthy default.
      let reached = false;
      const attempt = new Promise<void>((resolve) => {
        const req = http.get(
          {
            host: '127.0.0.1',
            port,
            path: '/json/version',
            timeout: Math.min(CDP_PROBE_REQUEST_TIMEOUT_MS, attemptBoundMs),
          },
          (res) => {
            res.resume();
            res.on('end', () => {
              reached = res.complete;
              resolve();
            });
            res.on('aborted', () => resolve());
            res.on('error', () => resolve());
          }
        );
        req.on('error', () => resolve());
        req.on('timeout', () => {
          req.destroy();
          resolve();
        });
      });
      await settleWithinBound(attempt, attemptBoundMs);
      if (reached) return true;
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    return false;
  }
  /**
   * Terminates the owned Chrome process tree. Only ever called on processes
   * this class spawned — never on the user's running Chrome.
   */
  private async killOwnedChrome(child: ChildProcess | null): Promise<void> {
    if (!child || child.pid === undefined || child.pid <= 0) return;
    if (process.platform === 'win32') {
      await execFileAsync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        timeout: 5000,
      }).catch(() => {});
    } else {
      try {
        child.kill('SIGTERM');
      } catch {}
    }
  }
  /**
   * One-shot cookie hydration with an app-owned headless Chrome:
   *  1. refuse while the user's Chrome is running (never touch a live profile),
   *  2. clone the minimal profile into a temp user-data-dir,
   *  3. launch `--headless=new --remote-debugging-port=0` (OS-assigned port),
   *  4. pull cookies once via CDP, kill Chrome, remove the temp dir.
   * Fully local & independent: no extension, no fixed port, no leftover process.
   */
  private async hydrateCookiesViaOwnedChrome(
    profileId: string,
    profilePath: string,
    targetSession: Electron.Session,
    options?: { allowPersonalOwnerTarget?: boolean },
  ): Promise<{ count: number; message: string }> {
    if (await this.isChromeRunning()) {
      return { count: 0, message: 'Chrome đang chạy — app không đụng profile đang mở. Hãy đóng hẳn Chrome rồi đồng bộ lại.' };
    }
    const chromeExe = this.getChromeExecutablePath();
    if (!chromeExe) {
      return { count: 0, message: 'Không tìm thấy Google Chrome trên máy tính.' };
    }
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-cdp-'));
    let child: ChildProcess | null = null;
    try {
      this.cloneMinimalProfile(profileId, profilePath, tempDir);
      // Remove any stale DevToolsActivePort BEFORE spawn: a leftover file from
      // a previous launch would be read before the new Chrome overwrites it.
      try {
        fs.rmSync(path.join(tempDir, 'DevToolsActivePort'), { force: true });
      } catch {}
      child = spawn(
        chromeExe,
        [
          '--headless=new',
          `--user-data-dir=${tempDir}`,
          '--remote-debugging-port=0',
          '--remote-debugging-address=127.0.0.1',
          `--profile-directory=${profileId}`,
          '--no-first-run',
          '--no-default-browser-check',
          '--disable-background-networking',
          '--disable-component-update',
          '--disable-sync',
          '--mute-audio',
          'about:blank',
        ],
        { stdio: 'ignore', windowsHide: true }
      );
      if (child.exitCode !== null) {
        return { count: 0, message: 'Chrome headless thoát sớm trước khi mở cổng CDP.' };
      }
      const port = await this.waitForDevToolsPort(tempDir, 15000);
      if (port === null) {
        return { count: 0, message: 'Chrome headless không mở được cổng CDP (hết thời gian chờ).' };
      }
      // DevToolsActivePort can predate the HTTP bind — confirm real readiness.
      const reachable = await this.probeCdpReachable(port, 6000);
      if (!reachable) {
        return { count: 0, message: 'Chrome headless CDP không phản hồi (hết thời gian chờ).' };
      }
      const res = await LocalSessionVault.getInstance().importFromLiveChromeCDP(targetSession, port, tempDir, {
        allowPersonalOwnerTarget: options?.allowPersonalOwnerTarget,
      });
      if (!res.success) {
        // A zero-cookie answer is the signature of a profile that cannot be read
        // from outside the browser, not of a failed transfer: a real Chrome
        // profile encrypts cookies with App-Bound Encryption v20, whose key does
        // not follow a profile clone, and Chrome 136+ refuses to enable
        // `--remote-debugging-port` against a standard user-data-dir outright.
        // A profile with no signed-in session, or one under an enterprise policy
        // that blocks remote debugging, answers with the same zero.
        const hint = res.message.includes('EMPTY_IMPORT_REJECTED')
          ? ' Chrome trả 0 cookies — hai nguyên nhân thường gặp nhất: App-Bound Encryption v20 (key mã hoá không theo bản clone) và Chrome 136+ chặn remote-debugging trên user-data-dir mặc định. Cũng có thể profile chưa đăng nhập gì, hoặc Chrome bị policy chặn remote debugging. Đường chắc chắn: 🧩 Tiện ích AntiFan Companion trên Chrome (mở tab đã đăng nhập → bấm "Đồng bộ ngay sang AntiFan"), hoặc 💾 Sao lưu / 📥 Khôi phục Session Vault.'
          : '';
        return { count: 0, message: `${res.message}${hint}` };
      }
      return { count: res.count, message: '' };
    } catch (err: unknown) {
      return { count: 0, message: `Lỗi hút cookies qua CDP: ${err instanceof Error ? err.message : String(err)}` };
    } finally {
      // Deterministic teardown — no untracked timers: kill the process tree,
      // wait for the child to actually exit, then retry-remove the temp dir.
      await this.killOwnedChrome(child);
      if (child && child.exitCode === null) {
        try {
          await new Promise<void>((resolve) => {
            const guard = setTimeout(resolve, 2000);
            child!.once('exit', () => {
              clearTimeout(guard);
              resolve();
            });
          });
        } catch {}
      }
      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          fs.rmSync(tempDir, { recursive: true, force: true });
          break;
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
      }
    }
  }

  /**
   * Synchronizes a Chrome profile: imports bookmarks (read-only) and hydrates
   * cookies once via an app-owned headless Chrome clone — fully extension-free,
   * local-first & independent of any Chrome the user keeps open.
   */
  public async syncProfile(
    profileId = 'Default',
    targetSession?: Electron.Session,
    options?: { allowPersonalOwnerTarget?: boolean; preserveGlobalActiveProfile?: boolean },
  ): Promise<{
    success: boolean;
    cookiesCount: number;
    bookmarksCount: number;
    hasLiveCookies: boolean;
    message: string;
  }> {
    const profilePath = path.join(this.chromeUserDataPath, profileId);

    // Fail fast BEFORE any CDP work and BEFORE mutating the active profile:
    // a missing profile must never change activeProfileId or create a partition.
    if (!this.hasProfile(profileId)) {
      return { success: false, cookiesCount: 0, bookmarksCount: 0, hasLiveCookies: false, message: `Profile '${profileId}' not found.` };
    }

    // 1. Bookmarks — read-only import from Chrome's Bookmarks JSON
    const bookmarks = this.getChromeBookmarks(profileId);

    // 2. Enforce personal-owner partition guard BEFORE mutating global activeProfileId
    if (targetSession && targetSession.cookies) {
      const { isPersonalOwnerSession } = require('./browser-session-partition') as typeof import('./browser-session-partition');
      if (isPersonalOwnerSession(targetSession) && options?.allowPersonalOwnerTarget !== true) {
        return {
          success: false,
          cookiesCount: 0,
          bookmarksCount: bookmarks.length,
          hasLiveCookies: false,
          message: 'FOR_ME_LOCKED: Chrome profile sync cannot write into owner personal partition persist:for-me-owner.',
        };
      }
    }

    if (options?.preserveGlobalActiveProfile !== true) {
      this.activeProfileId = profileId;
    }

    // 3. One-shot cookie hydration via owned headless Chrome (profile-bound)
    let cookiesCount = 0;
    let cdpNote = '';
    if (targetSession && targetSession.cookies) {
      try {
        const cdp = await this.hydrateCookiesViaOwnedChrome(profileId, profilePath, targetSession, {
          allowPersonalOwnerTarget: options?.allowPersonalOwnerTarget,
        });
        if (cdp.count > 0) {
          try {
            const liveCookies = await targetSession.cookies.get({});
            cookiesCount = liveCookies.length;
          } catch {
            cookiesCount = cdp.count;
          }
        }
        if (cdp.message) {
          cdpNote = ` ${cdp.message}`;
        }
      } catch (err: unknown) {
        cdpNote = ` Lỗi hút cookies qua CDP: ${err instanceof Error ? err.message : String(err)}`;
      }
    }

    return {
      success: true,
      cookiesCount,
      bookmarksCount: bookmarks.length,
      hasLiveCookies: cookiesCount > 0,
      message: `Đã nạp ${bookmarks.length} dấu trang từ Chrome Profile '${profileId}'.${cdpNote}`,
    };
  }
}
