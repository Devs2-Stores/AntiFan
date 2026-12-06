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

export const PID_TEMP_STALE_MAX_AGE_MS = 5 * 60_000;

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return code === 'EPERM' || code === 'EACCES';
  }
}

export interface CleanupStalePidTempOptions {
  maxAgeMs?: number;
  nowMs?: number;
  isPidAlive?: (pid: number) => boolean;
  currentPid?: number;
}

/**
 * Cleans orphaned `${basename}.tmp-<pid>` (or `.tmp-<pid>-...`) sibling files whose
 * owning process is dead or whose age exceeds `maxAgeMs`. Symlinks are ignored.
 */
export function cleanupStalePidTempFiles(
  targetPaths: readonly string[],
  options: CleanupStalePidTempOptions = {},
): { scanned: number; removed: number; freedBytes: number } {
  const maxAgeMs = Math.max(0, options.maxAgeMs ?? PID_TEMP_STALE_MAX_AGE_MS);
  const nowMs = options.nowMs ?? Date.now();
  const checkAlive = options.isPidAlive ?? isPidAlive;
  const currentPid = options.currentPid ?? process.pid;

  const byDir = new Map<string, string[]>();
  for (const targetPath of targetPaths) {
    if (!targetPath) continue;
    const dir = path.dirname(targetPath);
    const base = path.basename(targetPath);
    const list = byDir.get(dir);
    if (list) list.push(base);
    else byDir.set(dir, [base]);
  }

  let scanned = 0;
  let removed = 0;
  let freedBytes = 0;

  for (const [dir, bases] of byDir.entries()) {
    let entries: string[];
    try {
      entries = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      let pid: number | null = null;
      for (const base of bases) {
        const prefix = `${base}.tmp-`;
        if (!entry.startsWith(prefix)) continue;
        const m = /^(\d+)(?:-.*)?$/.exec(entry.slice(prefix.length));
        if (m?.[1]) {
          pid = Number(m[1]);
          break;
        }
      }
      if (pid === null) continue;
      const fullPath = path.join(dir, entry);
      try {
        const stat = fs.lstatSync(fullPath);
        if (stat.isSymbolicLink() || !stat.isFile()) continue;
        scanned += 1;
        if (pid === currentPid) continue;
        const staleByPid = !checkAlive(pid);
        const staleByAge = nowMs - stat.mtimeMs >= maxAgeMs;
        if (!staleByPid && !staleByAge) continue;
        fs.unlinkSync(fullPath);
        removed += 1;
        freedBytes += stat.size;
      } catch {}
    }
  }
  return { scanned, removed, freedBytes };
}

export interface WriteFileAtomicBestEffortOptions {
  pid?: number;
  retryDelaysMs?: readonly number[];
  writeFileFn?: (file: string, data: string, encoding: BufferEncoding) => Promise<unknown>;
  renameFn?: (oldPath: string, newPath: string) => Promise<unknown>;
  unlinkFn?: (file: string) => Promise<unknown>;
}

const RETRYABLE_WIN32_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

/**
 * Writes `content` to `${targetPath}.tmp-${pid}` and renames it atomically with bounded
 * Windows EPERM/EBUSY retries. Unlinks the temp file on failure so `.tmp-<pid>` never leaks.
 */
export async function writeFileAtomicBestEffort(
  targetPath: string,
  content: string,
  options: WriteFileAtomicBestEffortOptions = {},
): Promise<boolean> {
  const pid = options.pid ?? process.pid;
  const retryDelaysMs = options.retryDelaysMs ?? [25, 75];
  const writeFileFn = options.writeFileFn ?? ((f, c, enc) => fs.promises.writeFile(f, c, enc));
  const renameFn = options.renameFn ?? ((a, b) => fs.promises.rename(a, b));
  const unlinkFn = options.unlinkFn ?? ((f) => fs.promises.unlink(f));
  const tmp = `${targetPath}.tmp-${pid}`;

  const unlinkWithRetry = async (): Promise<void> => {
    for (let attempt = 0; attempt <= retryDelaysMs.length; attempt += 1) {
      try {
        await unlinkFn(tmp);
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (code === 'ENOENT') return;
        if (!code || !RETRYABLE_WIN32_CODES.has(code) || attempt >= retryDelaysMs.length) return;
        await new Promise((resolve) => setTimeout(resolve, retryDelaysMs[attempt]!));
      }
    }
  };

  try {
    await writeFileFn(tmp, content, 'utf8');
    for (let attempt = 0; attempt <= retryDelaysMs.length; attempt += 1) {
      try {
        await renameFn(tmp, targetPath);
        return true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (!code || !RETRYABLE_WIN32_CODES.has(code) || attempt >= retryDelaysMs.length) {
          throw err;
        }
        await new Promise((resolve) => setTimeout(resolve, retryDelaysMs[attempt]!));
      }
    }
    return true;
  } catch {
    await unlinkWithRetry();
    return false;
  }
}
