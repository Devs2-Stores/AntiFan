import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * Identity of the build the main process is running, so the header can say which code a restart actually loaded.
 * The stamp is written by `scripts/write-build-info.mjs` during `npm run compile`; a tree that never compiled falls
 * back to the package version with no stamp rather than inventing one.
 */
export interface AppBuildInfo {
  version: string;
  /** ISO timestamp of the compile that produced `.compiled`, or null when the stamp is missing/unreadable. */
  builtAt: string | null;
  /** Short git HEAD at compile time, or null when git was unavailable. */
  commit: string | null;
}

const EMPTY: AppBuildInfo = { version: '0.0.0', builtAt: null, commit: null };

/** Reads the stamp next to the compiled main entry (`.compiled/build-info.json`). Never throws. */
export function readAppBuildInfo(versionFallback = EMPTY.version): AppBuildInfo {
  try {
    const stampPath = path.join(__dirname, '..', '..', 'build-info.json');
    const raw = JSON.parse(fs.readFileSync(stampPath, 'utf8').replace(/^\uFEFF/, '')) as Record<string, unknown>;
    const version = typeof raw.version === 'string' && raw.version.trim() ? raw.version.trim() : versionFallback;
    const builtAt = typeof raw.builtAt === 'string' && raw.builtAt.trim() ? raw.builtAt.trim() : null;
    const commit = typeof raw.commit === 'string' && raw.commit.trim() ? raw.commit.trim() : null;
    return { version, builtAt, commit };
  } catch {
    return { version: versionFallback, builtAt: null, commit: null };
  }
}
