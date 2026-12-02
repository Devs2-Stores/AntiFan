// job-worktree.mjs - a git worktree owned by one Leader job (dispatch --worktree auto).
//
// The worker's cwd is E:/Work/scratch/wt/<slug> on a fresh branch cut from a base (default origin/main). job.json keeps
// {path, branch, base, repo, createdAt}, so `close` can refuse while the worktree holds uncommitted work and
// `worktree-clean` can remove it once the job is closed.
//
// Safety rule from a real loss (02/12/2026): `git worktree remove --force` followed a node_modules junction and deleted
// ~156 shared packages. So dispatch never links node_modules, and removal first unlinks every symlink/junction inside the
// worktree WITHOUT following it, then runs `git worktree remove` WITHOUT --force (it refuses a dirty tree itself).

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

export const DEFAULT_WORKTREE_ROOT = "E:/Work/scratch/wt";
export const DEFAULT_WORKTREE_BASE = "origin/main";

export class WorktreeError extends Error {
  constructor(message, extra = {}) {
    super(message);
    this.extra = extra;
  }
}

const fwd = (p) => String(p).replace(/\\/g, "/");

function git(cwd, args, spawn = spawnSync) {
  const res = spawn("git", ["-C", cwd, ...args], { encoding: "utf8", windowsHide: true });
  return { ok: res.status === 0, out: String(res.stdout ?? "").trim(), err: String(res.stderr ?? "").trim() };
}

/** Directory a worktree for `slug` lives in: <root>/<slug>. */
export function worktreePathFor(slug, root = DEFAULT_WORKTREE_ROOT) {
  return fwd(path.join(root, slug));
}

/**
 * Create the worktree (or reuse the one the job already has). `repoDir` is any folder inside the source repository.
 * Never touches node_modules.
 */
export function createJobWorktree({ repoDir, slug, base = DEFAULT_WORKTREE_BASE, branch = null, root = DEFAULT_WORKTREE_ROOT, spawn = spawnSync, now = Date.now }) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(slug)) throw new WorktreeError(`job slug ${JSON.stringify(slug)} cannot name a worktree folder`);
  const top = git(repoDir, ["rev-parse", "--show-toplevel"], spawn);
  if (!top.ok || !top.out) throw new WorktreeError(`${fwd(repoDir)} is not inside a git repository: --worktree auto only works for repo jobs (use --cwd for theme folders)`);
  const repo = fwd(top.out);
  const target = worktreePathFor(slug, root);
  if (fs.existsSync(target)) throw new WorktreeError(`worktree folder ${target} already exists: pick another job slug or remove it with worktree-clean`);
  const br = branch || `leader/${slug}`;
  const exists = git(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${br}`], spawn);
  if (exists.ok) throw new WorktreeError(`branch ${br} already exists: pass --worktree-branch with a new name`);
  const baseOk = git(repo, ["rev-parse", "--verify", "--quiet", `${base}^{commit}`], spawn);
  if (!baseOk.ok) throw new WorktreeError(`base ${base} does not resolve in ${repo} (git fetch origin, or pass --worktree-base REF)`);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const add = git(repo, ["worktree", "add", target, "-b", br, base], spawn);
  if (!add.ok) throw new WorktreeError(`git worktree add failed: ${add.err.slice(0, 300)}`);
  return { path: target, branch: br, base, baseSha: baseOk.out, repo, createdAt: now() };
}

/** Uncommitted entries (`git status --porcelain`) of the worktree; null when the folder is gone or not a repo. */
export function worktreeDirtyEntries(wtPath, spawn = spawnSync) {
  if (!wtPath || !fs.existsSync(wtPath)) return null;
  const st = git(wtPath, ["status", "--porcelain=v1", "--untracked-files=all"], spawn);
  if (!st.ok) return null;
  return st.out.split(/\r?\n/).filter(Boolean);
}

/**
 * Unlink every symlink and Windows junction below `root` without following it (the link target is never touched).
 * Returns the links removed. `.git` is skipped (the worktree's .git is a file, and a repo's own internals hold none).
 */
export function unlinkLinks(root) {
  const removed = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      let isLink = e.isSymbolicLink();
      if (!isLink && e.isDirectory()) {
        try {
          isLink = fs.lstatSync(p).isSymbolicLink();
        } catch {}
      }
      if (isLink) {
        try {
          fs.unlinkSync(p);
        } catch {
          // a directory junction refuses unlink on Windows: rmdir removes the link itself, never its target
          fs.rmdirSync(p);
        }
        removed.push(fwd(p));
      } else if (e.isDirectory() && e.name !== ".git") {
        walk(p);
      }
    }
  };
  walk(root);
  return removed;
}

/**
 * Remove a clean worktree. Dirty tree: refused (nothing unlinked). Links are unlinked first, then `git worktree remove`
 * runs without --force. The branch is kept (its commits are the job's work) and reported with its unmerged commit count.
 */
export function removeJobWorktree(wt, { spawn = spawnSync } = {}) {
  if (!wt?.path) throw new WorktreeError("job has no worktree");
  if (!fs.existsSync(wt.path)) return { removed: false, note: "worktree folder is already gone", unlinked: [], branch: wt.branch };
  const dirty = worktreeDirtyEntries(wt.path, spawn);
  if (dirty === null) throw new WorktreeError(`cannot read git status of ${wt.path}`);
  if (dirty.length) throw new WorktreeError(`worktree ${wt.path} has ${dirty.length} uncommitted change(s): commit or discard them first`, { dirty: dirty.slice(0, 20) });
  const unlinked = unlinkLinks(wt.path);
  const repo = wt.repo || wt.path;
  const rm = git(repo, ["worktree", "remove", wt.path], spawn);
  if (!rm.ok) throw new WorktreeError(`git worktree remove failed: ${rm.err.slice(0, 300)}`, { unlinked });
  let ahead = null;
  if (wt.branch && wt.base) {
    const c = git(repo, ["rev-list", "--count", `${wt.base}..${wt.branch}`], spawn);
    if (c.ok) ahead = Number(c.out);
  }
  return { removed: true, unlinked, branch: wt.branch, branchKept: true, commitsAheadOfBase: ahead };
}
