/**
 * Async Git Worktree Manager (non-blocking, 5s timeout, dirty guard, Windows junction safe).
 *
 * Performance & Resource Guarantees (16 GB Windows host):
 * - ZERO background timers, ZERO `setInterval`, ZERO idle polling -> 0 MB idle RAM.
 * - All subprocesses run asynchronously via `execFile` (`windowsHide: true`) with short timeouts.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFile } from 'node:child_process';
import { canonicalFolderKey } from './workspace-capsule';

export const GIT_WORKTREE_TIMEOUT_MS = 5_000;

export interface CommandRunResult {
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  error?: string;
}

export type CommandRunner = (
  command: string,
  args: readonly string[],
  options: { cwd?: string; timeoutMs: number },
) => Promise<CommandRunResult>;

export function defaultCommandRunner(
  command: string,
  args: readonly string[],
  options: { cwd?: string; timeoutMs: number },
): Promise<CommandRunResult> {
  return new Promise((resolve) => {
    execFile(
      command,
      [...args],
      {
        cwd: options.cwd,
        timeout: options.timeoutMs,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
        encoding: 'utf8',
      },
      (err, stdout, stderr) => {
        const out = typeof stdout === 'string' ? stdout : String(stdout ?? '');
        const errOut = typeof stderr === 'string' ? stderr : String(stderr ?? '');
        if (!err) {
          resolve({ ok: true, exitCode: 0, stdout: out, stderr: errOut, timedOut: false });
          return;
        }
        const execErr = err as NodeJS.ErrnoException & { killed?: boolean; code?: string | number };
        const timedOut = Boolean(execErr.killed) || execErr.code === 'ETIMEDOUT';
        const exitCode = typeof execErr.code === 'number' ? execErr.code : null;
        resolve({
          ok: false,
          exitCode,
          stdout: out,
          stderr: errOut,
          timedOut,
          error: execErr.message || String(err),
        });
      },
    );
  });
}

export interface GitWorktreePorcelainEntry {
  path: string;
  branch: string | null;
  head: string;
  isBare: boolean;
  isDetached: boolean;
  isMain: boolean;
  isLocked: boolean;
  isPrunable: boolean;
}

export interface GitWorktreeInfo extends GitWorktreePorcelainEntry {
  realPath: string;
  isDirty: boolean;
}

export interface ListGitWorktreesOptions {
  /** Check dirty status via `git status --porcelain` for each non-bare worktree (default: true). */
  includeDirty?: boolean;
  timeoutMs?: number;
  exec?: CommandRunner;
}

export interface CreateGitWorktreeOptions {
  /** Optional base ref (branch/commit) when creating a new branch. */
  baseRef?: string;
  /** Force creating a new branch (`-b`) even without checking existing refs. */
  createBranch?: boolean;
  timeoutMs?: number;
  exec?: CommandRunner;
}

export interface CreateGitWorktreeResult {
  ok: boolean;
  worktreePath?: string;
  branch?: string;
  createdBranch?: boolean;
  code?: 'INVALID_ARGUMENT' | 'GIT_FAILED' | 'TIMEOUT';
  error?: string;
}

export interface RemoveGitWorktreeOptions {
  /** Must be `true` to remove a worktree with uncommitted changes. Default: `false`. */
  force?: boolean;
  timeoutMs?: number;
  exec?: CommandRunner;
}

export interface RemoveGitWorktreeResult {
  ok: boolean;
  removedPath?: string;
  isDirty?: boolean;
  code?: 'INVALID_ARGUMENT' | 'NOT_FOUND' | 'CANNOT_REMOVE_MAIN' | 'DIRTY_WORKTREE' | 'GIT_FAILED' | 'TIMEOUT';
  error?: string;
}

function safeRealPath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

/**
 * Pure parser for `git worktree list --porcelain` output.
 * Handles Windows forward/backward slashes, bare repos, detached HEAD, locked/prunable states.
 */
export function parseGitWorktreePorcelain(stdout: string): GitWorktreePorcelainEntry[] {
  const results: GitWorktreePorcelainEntry[] = [];
  const normalized = stdout.replace(/\r\n/g, '\n');
  const blocks = normalized.split(/\n{2,}/);

  for (const rawBlock of blocks) {
    const lines = rawBlock
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    if (lines.length === 0) continue;

    let wtPath = '';
    let head = '';
    let branch: string | null = null;
    let isBare = false;
    let isDetached = false;
    let isLocked = false;
    let isPrunable = false;

    for (const line of lines) {
      if (line.startsWith('worktree ')) {
        wtPath = line.slice('worktree '.length).trim();
      } else if (line.startsWith('HEAD ')) {
        head = line.slice('HEAD '.length).trim();
      } else if (line.startsWith('branch ')) {
        const ref = line.slice('branch '.length).trim();
        branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
      } else if (line === 'bare') {
        isBare = true;
      } else if (line === 'detached') {
        isDetached = true;
      } else if (line === 'locked' || line.startsWith('locked ')) {
        isLocked = true;
      } else if (line === 'prunable' || line.startsWith('prunable ')) {
        isPrunable = true;
      }
    }

    if (!wtPath) continue;
    results.push({
      path: path.resolve(wtPath),
      branch,
      head,
      isBare,
      isDetached,
      isMain: results.length === 0,
      isLocked,
      isPrunable,
    });
  }

  return results;
}

async function checkWorktreeDirty(
  worktreePath: string,
  timeoutMs: number,
  exec: CommandRunner,
): Promise<boolean> {
  if (!fs.existsSync(worktreePath)) return false;
  const res = await exec('git', ['-C', worktreePath, 'status', '--porcelain', '--untracked-files=normal'], {
    timeoutMs,
  });
  if (!res.ok) return false;
  return res.stdout.trim().length > 0;
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let cursor = 0;
  const workerCount = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < items.length) {
        const idx = cursor++;
        out[idx] = await fn(items[idx]!, idx);
      }
    }),
  );
  return out;
}

export async function listGitWorktrees(
  repoPath: string,
  options: ListGitWorktreesOptions = {},
): Promise<GitWorktreeInfo[]> {
  if (typeof repoPath !== 'string' || !repoPath.trim()) {
    throw new Error('repoPath is required');
  }
  const resolvedRepo = safeRealPath(repoPath.trim());
  const timeoutMs = options.timeoutMs ?? GIT_WORKTREE_TIMEOUT_MS;
  const exec = options.exec ?? defaultCommandRunner;
  const includeDirty = options.includeDirty !== false;

  const listed = await exec('git', ['-C', resolvedRepo, 'worktree', 'list', '--porcelain'], {
    timeoutMs,
  });
  if (!listed.ok) {
    throw new Error(listed.stderr.trim() || listed.error || 'Failed to list git worktrees');
  }

  const parsed = parseGitWorktreePorcelain(listed.stdout);
  if (parsed.length === 0) return [];

  return mapWithConcurrency(parsed, 4, async (entry) => {
    const realPath = safeRealPath(entry.path);
    const isDirty = includeDirty && !entry.isBare && !entry.isPrunable
      ? await checkWorktreeDirty(realPath, timeoutMs, exec)
      : false;
    return {
      ...entry,
      realPath,
      isDirty,
    };
  });
}

function sanitizeBranchDirSuffix(branchName: string): string {
  return branchName
    .trim()
    .replace(/[\\/:*?"<>|\s]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '') || 'worktree';
}

function isSafeGitRefName(refName: string): boolean {
  const trimmed = refName.trim();
  if (!trimmed || trimmed.startsWith('-') || trimmed.includes('..') || trimmed.includes('@{')) {
    return false;
  }
  return !/[\x00-\x1f\x7f\s~^:?*[\]\\]/.test(trimmed);
}

export async function createGitWorktree(
  repoPath: string,
  branchName: string,
  targetDir?: string,
  options: CreateGitWorktreeOptions = {},
): Promise<CreateGitWorktreeResult> {
  if (typeof repoPath !== 'string' || !repoPath.trim()) {
    return { ok: false, code: 'INVALID_ARGUMENT', error: 'repoPath is required' };
  }
  if (typeof branchName !== 'string' || !isSafeGitRefName(branchName)) {
    return { ok: false, code: 'INVALID_ARGUMENT', error: 'Valid branchName is required' };
  }
  if (options.baseRef !== undefined && !isSafeGitRefName(options.baseRef)) {
    return { ok: false, code: 'INVALID_ARGUMENT', error: 'Invalid baseRef' };
  }

  const resolvedRepo = safeRealPath(repoPath.trim());
  const cleanBranch = branchName.trim();
  const resolvedTarget = targetDir && targetDir.trim()
    ? path.resolve(targetDir.trim())
    : path.join(path.dirname(resolvedRepo), `${path.basename(resolvedRepo)}-${sanitizeBranchDirSuffix(cleanBranch)}`);

  const timeoutMs = options.timeoutMs ?? GIT_WORKTREE_TIMEOUT_MS;
  const exec = options.exec ?? defaultCommandRunner;

  let branchExists = false;
  if (options.createBranch !== true) {
    const checkRef = await exec('git', ['-C', resolvedRepo, 'show-ref', '--verify', '--quiet', `refs/heads/${cleanBranch}`], {
      timeoutMs,
    });
    branchExists = checkRef.ok;
  }

  const args: string[] = ['-C', resolvedRepo, 'worktree', 'add'];
  let createdBranch = false;
  if (branchExists) {
    args.push(resolvedTarget, cleanBranch);
  } else {
    args.push('-b', cleanBranch, resolvedTarget);
    if (options.baseRef) args.push(options.baseRef.trim());
    createdBranch = true;
  }

  const res = await exec('git', args, { timeoutMs });
  if (!res.ok) {
    return {
      ok: false,
      code: res.timedOut ? 'TIMEOUT' : 'GIT_FAILED',
      error: res.stderr.trim() || res.error || 'Failed to create git worktree',
    };
  }

  return {
    ok: true,
    worktreePath: safeRealPath(resolvedTarget),
    branch: cleanBranch,
    createdBranch,
  };
}

export async function removeGitWorktree(
  repoPath: string,
  worktreePath: string,
  options: RemoveGitWorktreeOptions = {},
): Promise<RemoveGitWorktreeResult> {
  if (typeof repoPath !== 'string' || !repoPath.trim() || typeof worktreePath !== 'string' || !worktreePath.trim()) {
    return { ok: false, code: 'INVALID_ARGUMENT', error: 'repoPath and worktreePath are required' };
  }

  const resolvedRepo = safeRealPath(repoPath.trim());
  const targetKey = canonicalFolderKey(worktreePath.trim());
  const timeoutMs = options.timeoutMs ?? GIT_WORKTREE_TIMEOUT_MS;
  const exec = options.exec ?? defaultCommandRunner;
  const force = options.force === true;

  let worktrees: GitWorktreeInfo[];
  try {
    worktrees = await listGitWorktrees(resolvedRepo, { includeDirty: false, timeoutMs, exec });
  } catch (err) {
    return {
      ok: false,
      code: 'GIT_FAILED',
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const matched = worktrees.find(
    (wt) => canonicalFolderKey(wt.path) === targetKey || canonicalFolderKey(wt.realPath) === targetKey,
  );
  if (!matched) {
    return {
      ok: false,
      code: 'NOT_FOUND',
      error: `Worktree not found for repository: ${worktreePath}`,
    };
  }
  if (matched.isMain) {
    return {
      ok: false,
      code: 'CANNOT_REMOVE_MAIN',
      error: 'Cannot remove the main git worktree',
    };
  }

  if (!force && !matched.isPrunable) {
    const dirty = await checkWorktreeDirty(matched.realPath, timeoutMs, exec);
    if (dirty) {
      return {
        ok: false,
        code: 'DIRTY_WORKTREE',
        isDirty: true,
        error: 'Worktree has uncommitted changes. Commit/stash them or pass force: true to remove.',
      };
    }
  }

  const args = ['-C', resolvedRepo, 'worktree', 'remove'];
  if (force) args.push('--force');
  args.push(matched.path);

  const res = await exec('git', args, { timeoutMs });
  if (!res.ok) {
    return {
      ok: false,
      code: res.timedOut ? 'TIMEOUT' : 'GIT_FAILED',
      error: res.stderr.trim() || res.error || 'Failed to remove git worktree',
    };
  }

  return {
    ok: true,
    removedPath: matched.path,
  };
}
