/**
 * AntiFan Browser Desktop — Storage & Location Resolver
 * Centralized, authoritative directory path resolution.
 * Prioritizes Drive E (E:\Work\.antifan-data) to maintain a zero-byte footprint on Drive C.
 */
import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';

import { PERSONAL_OWNER_DIR_ENV } from '../../shared/control-plane-contracts';

export type DirectoryAclHardener = (dataRoot: string) => void | Promise<void>;

/**
 * The Chromium default-session cache budgets the main process launches with
 * (`--disk-cache-size` / `--media-cache-size` in src/main/index.ts). Exported so
 * the constrained-disk contract is assertable in tests instead of being a
 * path-string formatting detail.
 */
export const DISK_CACHE_BYTES = 134_217_728; // 128 MB
export const MEDIA_CACHE_BYTES = 67_108_864; // 64 MB

/**
 * Maximum renderer processes Chromium is allowed to spawn. The 4-cap was written for
 * low-spec hardware in Aug 2026, but on the real dev fleet (8+ cores, 16 GB) it collapsed
 * every same-site tab (Facebook groups, Haravan storefronts) into one of four renderers:
 * one hot page monopolized a core, starved its siblings, and backed up the shared GPU
 * process — visible as whole-app input lag under load. The cap now scales with the host:
 * low-spec boxes keep the memory-protective 4, wider machines let sites spread out.
 */
export function rendererProcessLimit(): number {
  const cores = Math.max(1, os.cpus().length);
  if (cores >= 8) return Math.min(cores, 16);
  return 4;
}
export function validateDataRootPath(inputPath: string): string {
  const trimmed = (inputPath || '').trim();
  if (!trimmed) {
    throw new Error('Data root path cannot be empty');
  }
  const segments = trimmed.split(/[\\\\/]/).filter(Boolean);
  const reservedPattern = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\\..*)?$/i;
  for (const seg of segments) {
    if (/^[a-zA-Z]:$/.test(seg)) continue;
    if (reservedPattern.test(seg)) {
      throw new Error(`Invalid data root path: segment '${seg}' is a reserved Windows device name`);
    }
  }
  return path.resolve(trimmed);
}

export class StorageLocations {
  private static cachedDefaultDataRoot: string | null = null;
  private static directoryAclHardener: DirectoryAclHardener | null = null;

  public static setDirectoryAclHardener(hardener: DirectoryAclHardener | null): void {
    this.directoryAclHardener = hardener;
  }

  /**
   * Resolves the canonical live default data root without consulting
   * environment variable overrides (ANTIFAN_DATA_ROOT). Reusable by
   * session isolation and test guards to detect when an inherited
   * ANTIFAN_DATA_ROOT matches the live installation default.
   */
  public static resolveDefaultDataRoot(): string {
    if (this.cachedDefaultDataRoot) {
      return this.cachedDefaultDataRoot;
    }

    // Check candidate root directories on Drive E: and other drives
    const candidateRoots = [
      path.join('E:', 'Work', '.antifan-data'),
      path.join('E:\\', 'Work', '.antifan-data'),
      path.join('E:', '.antifan-data'),
      path.join('D:', 'Work', '.antifan-data'),
    ];

    for (const candidate of candidateRoots) {
      const parentDir = path.dirname(candidate);
      if (fs.existsSync(parentDir)) {
        try {
          fs.mkdirSync(candidate, { recursive: true });
          const testFile = path.join(candidate, `.probe-${process.pid}-${Date.now()}`);
          fs.writeFileSync(testFile, 'ok', 'utf8');
          fs.unlinkSync(testFile);
          this.cachedDefaultDataRoot = path.resolve(candidate);
          return this.cachedDefaultDataRoot;
        } catch {
          // Candidate not writable, proceed to next
        }
      }
    }

    // Fallback to user home / appdata
    const appData = process.env.APPDATA || (process.platform === 'win32' ? path.join(os.homedir(), 'AppData', 'Roaming') : os.homedir());
    const antiFanData = path.join(appData, 'AntiFan', 'data');
    const legacyData = path.join(appData, 'antifan-browser-desktop', 'data');
    const fallback = fs.existsSync(legacyData) && !fs.existsSync(antiFanData) ? legacyData : antiFanData;
    this.cachedDefaultDataRoot = path.resolve(fallback);
    return this.cachedDefaultDataRoot;
  }

  public static getDataRoot(customRoot?: string): string {
    if (customRoot) {
      return validateDataRootPath(customRoot);
    }
    if (process.env.ANTIFAN_DATA_ROOT) {
      return validateDataRootPath(process.env.ANTIFAN_DATA_ROOT);
    }
    return this.resolveDefaultDataRoot();
  }

  public static resetCache(): void {
    this.cachedDefaultDataRoot = null;
  }

  public static getProfileDir(customRoot?: string): string {
    return path.join(this.getDataRoot(customRoot), 'Profile');
  }

  public static getCacheDir(customRoot?: string): string {
    return path.join(this.getDataRoot(customRoot), 'Profile-cache');
  }

  public static getNetworkCacheDir(customRoot?: string): string {
    return path.join(this.getCacheDir(customRoot), 'network');
  }

  public static getGpuCacheDir(customRoot?: string): string {
    return path.join(this.getCacheDir(customRoot), 'gpu');
  }

  public static getConfigDir(customRoot?: string): string {
    return path.join(this.getDataRoot(customRoot), 'config');
  }

  public static getSessionsDir(customRoot?: string): string {
    return path.join(this.getDataRoot(customRoot), 'sessions');
  }

  public static getControlPlaneDir(customRoot?: string): string {
    return path.join(this.getDataRoot(customRoot), 'control-plane-v2');
  }

  public static getArtifactsDir(customRoot?: string): string {
    return path.join(this.getControlPlaneDir(customRoot), 'artifacts');
  }

  public static getRuntimeDir(customRoot?: string): string {
    return path.join(this.getDataRoot(customRoot), 'runtime');
  }

  /**
   * Default folder for the owner-only personal project ("For Me"): outside E:\Work,
   * never initialized as a git repo, and overridable via ANTIFAN_FOR_ME_DIR for isolated tests.
   */
  public static getPersonalOwnerWorkspaceDir(env: NodeJS.ProcessEnv = process.env): string {
    const override = typeof env[PERSONAL_OWNER_DIR_ENV] === 'string' ? env[PERSONAL_OWNER_DIR_ENV].trim() : '';
    if (override) {
      return validateDataRootPath(override);
    }
    if (process.platform === 'win32') {
      const appData = (typeof env.APPDATA === 'string' && env.APPDATA.trim())
        ? env.APPDATA.trim()
        : path.join(os.homedir(), 'AppData', 'Roaming');
      return path.resolve(path.join(appData, 'AntiFan', 'for-me'));
    }
    const configHome = (typeof env.XDG_CONFIG_HOME === 'string' && env.XDG_CONFIG_HOME.trim())
      ? env.XDG_CONFIG_HOME.trim()
      : path.join(os.homedir(), '.config');
    return path.resolve(path.join(configHome, 'AntiFan', 'for-me'));
  }

  /** Creates the "For Me" folder if absent without running git init or creating .git metadata. */
  public static ensurePersonalOwnerWorkspaceDir(env: NodeJS.ProcessEnv = process.env): string {
    const dir = this.getPersonalOwnerWorkspaceDir(env);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  /**
   * Initializes all required storage directories and invokes any registered
   * directory ACL hardener asynchronously so directory setup never stalls.
   */
  public static ensureDirectories(customRoot?: string, options?: { hardenDir?: DirectoryAclHardener }): void {
    const dirs = [
      this.getDataRoot(customRoot),
      this.getProfileDir(customRoot),
      this.getCacheDir(customRoot),
      this.getNetworkCacheDir(customRoot),
      this.getGpuCacheDir(customRoot),
      this.getConfigDir(customRoot),
      this.getSessionsDir(customRoot),
      this.getControlPlaneDir(customRoot),
      this.getArtifactsDir(customRoot),
      this.getRuntimeDir(customRoot),
    ];

    for (const dir of dirs) {
      try {
        fs.mkdirSync(dir, { recursive: true });
      } catch (err) {
        console.warn(`[storage-locations] Failed to create directory ${dir}:`, err);
      }
    }

    const hardener = options?.hardenDir ?? this.directoryAclHardener;
    if (hardener) {
      void Promise.resolve(hardener(this.getDataRoot(customRoot))).catch(() => {
        // Fallback for non-elevated or mocked test environments
      });
    }
  }
}
