/**
 * AntiFan Browser Desktop — Storage & Location Resolver
 * Centralized, authoritative directory path resolution.
 * Prioritizes Drive E (E:\Work\.antifan-data) to maintain a zero-byte footprint on Drive C.
 */
import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';


export type DirectoryAclHardener = (dataRoot: string) => void | Promise<void>;

/**
 * The Chromium default-session cache budgets the main process launches with
 * (`--disk-cache-size` / `--media-cache-size` in src/main/index.ts). Exported so
 * the constrained-disk contract is assertable in tests instead of being a
 * path-string formatting detail.
 */
export const DISK_CACHE_BYTES = 134_217_728; // 128 MB
export const MEDIA_CACHE_BYTES = 67_108_864; // 64 MB

const GIB = 1024 ** 3;

/**
 * Maximum renderer processes Chromium is allowed to spawn. Scales with both CPU cores and
 * physical RAM so 16 GB machines running multiple background terminals/agents do not exhaust
 * Windows commit with 16 Chromium renderer processes, while wider 32 GB+ boxes can still spread
 * same-site tabs across more renderers. Floor stays 4 on low-spec hardware.
 */
export function rendererProcessLimit(
  totalMemBytes: number = os.totalmem(),
  cores: number = os.cpus().length,
): number {
  const safeCores = Math.max(1, Number.isFinite(cores) ? Math.floor(cores) : 1);
  const safeMem = Number.isFinite(totalMemBytes) && totalMemBytes > 0 ? totalMemBytes : os.totalmem();
  const ramCap =
    safeMem <= 8.5 * GIB ? 4
    : safeMem <= 16.5 * GIB ? 6
    : safeMem <= 32.5 * GIB ? 10
    : 16;
  return Math.max(4, Math.min(safeCores, ramCap));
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
