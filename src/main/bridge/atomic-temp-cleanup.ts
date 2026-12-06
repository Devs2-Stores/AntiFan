import * as fs from 'node:fs';
import * as path from 'node:path';

export const ATOMIC_TEMP_STALE_MAX_AGE_MS = 5 * 60_000;

export interface CleanupStaleAtomicTempOptions {
  maxAgeMs?: number;
  nowMs?: number;
}

/**
 * Best-effort cleanup of orphaned `.${basename}.tmp.*` sibling files left behind
 * when an atomic bridge publish was interrupted (e.g. force-kill during PowerShell
 * DACL lock). Files newer than `maxAgeMs` stay untouched so concurrent publishes
 * from another process are never disrupted.
 */
export function cleanupStaleAtomicTempFiles(
  targetPath: string,
  options: CleanupStaleAtomicTempOptions = {},
): number {
  const maxAgeMs = Math.max(0, options.maxAgeMs ?? ATOMIC_TEMP_STALE_MAX_AGE_MS);
  const nowMs = options.nowMs ?? Date.now();
  const dir = path.dirname(targetPath);
  const prefix = `.${path.basename(targetPath)}.tmp.`;

  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return 0;
  }

  let removed = 0;
  for (const entry of entries) {
    if (!entry.startsWith(prefix)) continue;
    const candidate = path.join(dir, entry);
    try {
      const stat = fs.lstatSync(candidate);
      if (!stat.isFile()) continue;
      if (nowMs - stat.mtimeMs < maxAgeMs) continue;
      fs.unlinkSync(candidate);
      removed += 1;
    } catch {
      // File may already be unlinked or locked by another writer; never block publish.
    }
  }
  return removed;
}
