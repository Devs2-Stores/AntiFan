// job-deps.mjs - job dependency tracking, cycle detection, and readiness checks for Leader jobs.
// Pure Node ESM with no dependency on leader-job.mjs and no side effects on import.

import fs from "node:fs";
import path from "node:path";

export const JOB_SCHEMA = "leader-job/1";
export const DONE_DEP_STATES = new Set(["verified", "user-approved", "closed"]);

/** Canonical absolute directory path: forward slashes, no trailing slash except filesystem root. */
export function canonDir(dir) {
  const s = path.resolve(String(dir)).replace(/\\/g, "/");
  return /^([A-Za-z]:)?\/$/.test(s) ? s : s.replace(/\/+$/, "");
}

/** Case-folded comparison key on Windows, canonical path elsewhere. */
export function dirKey(dir) {
  const c = canonDir(dir);
  return process.platform === "win32" ? c.toLowerCase() : c;
}

/**
 * Safely read `<jobDir>/job.json`.
 * Returns `{ ok: true, job }` or `{ ok: false, state: "missing" | "unreadable" }`.
 */
export function readJobMeta(jobDir) {
  let raw;
  try {
    raw = fs.readFileSync(path.join(jobDir, "job.json"), "utf8");
  } catch (e) {
    return { ok: false, state: e?.code === "ENOENT" ? "missing" : "unreadable" };
  }
  let job;
  try {
    job = JSON.parse(raw);
  } catch {
    return { ok: false, state: "unreadable" };
  }
  if (!job || typeof job !== "object" || Array.isArray(job)) {
    return { ok: false, state: "unreadable" };
  }
  if (job.schema !== JOB_SCHEMA || typeof job.state !== "string") {
    return { ok: false, state: "unreadable" };
  }
  return { ok: true, job };
}

/**
 * Resolve a dependency directory argument (absolute, under `jobsRoot`, or relative to cwd)
 * and verify its `job.json` is readable and matches `leader-job/1`.
 */
export function resolveDepDir(raw, jobsRoot) {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) {
    return { ok: false, error: "dependency job dir cannot be empty" };
  }
  let candidate;
  if (path.isAbsolute(trimmed)) {
    candidate = canonDir(trimmed);
  } else {
    const underRoot = jobsRoot ? path.join(jobsRoot, trimmed) : null;
    if (underRoot && fs.existsSync(path.join(underRoot, "job.json"))) {
      candidate = canonDir(underRoot);
    } else {
      candidate = canonDir(path.resolve(trimmed));
    }
  }
  const meta = readJobMeta(candidate);
  if (!meta.ok) {
    return {
      ok: false,
      error:
        meta.state === "missing"
          ? `dependency job has no job.json in ${candidate}`
          : `dependency job.json is invalid or wrong schema in ${candidate}`,
    };
  }
  return { ok: true, dir: candidate, job: meta.job };
}

/** Validate and deduplicate repeatable `--after <jobDir>` flags into canonical absolute paths. */
export function resolveInitialDeps(afterFlags, jobsRoot) {
  const deps = [];
  const seen = new Set();
  for (const raw of afterFlags ?? []) {
    const res = resolveDepDir(raw, jobsRoot);
    if (!res.ok) return { ok: false, error: res.error };
    const key = dirKey(res.dir);
    if (!seen.has(key)) {
      seen.add(key);
      deps.push(res.dir);
    }
  }
  return { ok: true, deps };
}

/**
 * Shared contract for `lj-ready` and `leader-job.mjs`:
 * inspect `<jobDir>/job.json.deps` and report `{ ready: boolean, blocking: Array<{ job, state, jobDir }> }`.
 * Jobs without `deps` (or unreadable own `job.json`) return `{ ready: true, blocking: [] }`.
 */
export function depState(jobDir) {
  const selfMeta = readJobMeta(jobDir);
  if (!selfMeta.ok || !Array.isArray(selfMeta.job.deps) || selfMeta.job.deps.length === 0) {
    return { ready: true, blocking: [] };
  }
  const baseDir = path.dirname(path.resolve(String(jobDir)));
  const blocking = [];
  for (const raw of selfMeta.job.deps) {
    if (typeof raw !== "string" || !raw.trim()) {
      blocking.push({ job: String(raw ?? ""), state: "invalid", jobDir: "" });
      continue;
    }
    const depPath = path.isAbsolute(raw) ? canonDir(raw) : canonDir(path.resolve(baseDir, raw));
    const meta = readJobMeta(depPath);
    if (meta.ok) {
      if (!DONE_DEP_STATES.has(meta.job.state)) {
        blocking.push({
          job: meta.job.job || path.basename(depPath) || depPath,
          state: meta.job.state,
          jobDir: depPath,
        });
      }
    } else {
      blocking.push({
        job: path.basename(depPath) || depPath,
        state: meta.state,
        jobDir: depPath,
      });
    }
  }
  return { ready: blocking.length === 0, blocking };
}

const MAX_CHAIN_DEPTH = 16;
const MAX_CHAINS = 32;

/**
 * Inspect direct dependencies AND transitive dependency chains for `<jobDir>`.
 * Pure read-only, cycle-safe. Used by `status` and `needs-me` to surface the full chain.
 */
export function depChain(jobDir) {
  const rootDir = canonDir(jobDir);
  const selfMeta = readJobMeta(rootDir);
  if (!selfMeta.ok || !Array.isArray(selfMeta.job.deps) || selfMeta.job.deps.length === 0) {
    return { hasDeps: false, ready: true, deps: [], blocking: [], chains: [] };
  }
  const rootName = selfMeta.job.job || path.basename(rootDir) || rootDir;
  const baseDir = path.dirname(path.resolve(rootDir));
  const deps = [];
  const blocking = [];
  for (const raw of selfMeta.job.deps) {
    if (typeof raw !== "string" || !raw.trim()) {
      const entry = { job: String(raw ?? ""), state: "invalid", jobDir: "", done: false };
      deps.push(entry);
      blocking.push({ job: entry.job, state: entry.state, jobDir: entry.jobDir });
      continue;
    }
    const depPath = path.isAbsolute(raw) ? canonDir(raw) : canonDir(path.resolve(baseDir, raw));
    const meta = readJobMeta(depPath);
    if (meta.ok) {
      const done = DONE_DEP_STATES.has(meta.job.state);
      const entry = {
        job: meta.job.job || path.basename(depPath) || depPath,
        state: meta.job.state,
        jobDir: depPath,
        done,
      };
      deps.push(entry);
      if (!done) blocking.push({ job: entry.job, state: entry.state, jobDir: entry.jobDir });
    } else {
      const entry = {
        job: path.basename(depPath) || depPath,
        state: meta.state,
        jobDir: depPath,
        done: false,
      };
      deps.push(entry);
      blocking.push({ job: entry.job, state: entry.state, jobDir: entry.jobDir });
    }
  }

  const chains = [];
  function walk(curDir, segments, visited, depth) {
    if (chains.length >= MAX_CHAINS) return;
    const meta = readJobMeta(curDir);
    const rawDeps = meta.ok && Array.isArray(meta.job.deps) ? meta.job.deps.filter((d) => typeof d === "string" && d.trim()) : [];
    if (rawDeps.length === 0 || depth >= MAX_CHAIN_DEPTH) {
      chains.push(segments.join(" -> "));
      return;
    }
    const curBase = path.dirname(path.resolve(curDir));
    for (const raw of rawDeps) {
      if (chains.length >= MAX_CHAINS) return;
      const nextDir = path.isAbsolute(raw) ? canonDir(raw) : canonDir(path.resolve(curBase, raw));
      const nextKey = dirKey(nextDir);
      const nextMeta = readJobMeta(nextDir);
      const nextName = nextMeta.ok ? nextMeta.job.job || path.basename(nextDir) || nextDir : path.basename(nextDir) || nextDir;
      const nextState = nextMeta.ok ? nextMeta.job.state : nextMeta.state;
      if (visited.has(nextKey)) {
        chains.push([...segments, `${nextName} (cycle)`].join(" -> "));
        continue;
      }
      const nextVisited = new Set(visited);
      nextVisited.add(nextKey);
      walk(nextDir, [...segments, `${nextName} (${nextState})`], nextVisited, depth + 1);
    }
  }
  walk(rootDir, [rootName], new Set([dirKey(rootDir)]), 0);

  return { hasDeps: true, ready: blocking.length === 0, deps, blocking, chains };
}

/**
 * Detect whether adding edge `jobDir -> candidateDepDir` creates a dependency cycle.
 * Returns the cycle path array `[jobDir, ..., jobDir]` if a cycle would form, or `null`.
 */
export function findCycle(jobDir, candidateDepDir) {
  const rootDir = canonDir(jobDir);
  const targetKey = dirKey(rootDir);
  const startDir = canonDir(candidateDepDir);
  const startKey = dirKey(startDir);
  if (startKey === targetKey) {
    return [rootDir, startDir];
  }
  const visited = new Set([startKey]);

  function dfs(curDir, chain) {
    const meta = readJobMeta(curDir);
    if (!meta.ok || !Array.isArray(meta.job.deps)) return null;
    const curBase = path.dirname(path.resolve(curDir));
    for (const raw of meta.job.deps) {
      if (typeof raw !== "string" || !raw.trim()) continue;
      const nextDir = path.isAbsolute(raw) ? canonDir(raw) : canonDir(path.resolve(curBase, raw));
      const nextKey = dirKey(nextDir);
      if (nextKey === targetKey) {
        return [rootDir, ...chain, rootDir];
      }
      if (visited.has(nextKey)) continue;
      visited.add(nextKey);
      const hit = dfs(nextDir, [...chain, nextDir]);
      if (hit) return hit;
    }
    return null;
  }

  return dfs(startDir, [startDir]);
}

/**
 * Compute updated `deps` list from `--remove` and `--add` inputs without mutating disk.
 * `--remove` matches stored paths even if the dependency folder no longer exists on disk.
 * `--add` validates each target and rejects cycles.
 */
export function applyDepsUpdate({ jobDir, currentDeps, add = [], remove = [], jobsRoot }) {
  for (const raw of remove) {
    if (typeof raw !== "string" || !raw.trim()) {
      return { ok: false, code: "USAGE", error: "--remove dependency job dir cannot be empty" };
    }
  }
  for (const raw of add) {
    if (typeof raw !== "string" || !raw.trim()) {
      return { ok: false, code: "USAGE", error: "--add dependency job dir cannot be empty" };
    }
  }

  let next = Array.isArray(currentDeps) ? [...currentDeps] : [];
  const removed = [];
  const added = [];
  const jobParent = path.dirname(path.resolve(String(jobDir)));

  for (const raw of remove) {
    const trimmed = raw.trim();
    const matchKeys = new Set([dirKey(trimmed)]);
    if (!path.isAbsolute(trimmed)) {
      if (jobsRoot) matchKeys.add(dirKey(path.join(jobsRoot, trimmed)));
      matchKeys.add(dirKey(path.resolve(jobParent, trimmed)));
    }
    const kept = [];
    for (const item of next) {
      if (typeof item === "string" && item.trim() && matchKeys.has(dirKey(item))) {
        removed.push(item);
      } else {
        kept.push(item);
      }
    }
    next = kept;
  }

  for (const raw of add) {
    const res = resolveDepDir(raw, jobsRoot);
    if (!res.ok) return { ok: false, code: "USAGE", error: res.error };
    const cycle = findCycle(jobDir, res.dir);
    if (cycle) {
      return {
        ok: false,
        code: "USAGE",
        error: `dependency cycle detected: ${cycle.join(" -> ")}`,
        extra: { cycle },
      };
    }
    const key = dirKey(res.dir);
    if (!next.some((item) => typeof item === "string" && item.trim() && dirKey(item) === key)) {
      next.push(res.dir);
      added.push(res.dir);
    }
  }

  return { ok: true, deps: next, added, removed };
}

/** Human-readable summary of blocking dependencies, e.g. `job-a (open), job-b (dispatched)`. */
export function blockingSummary(blocking) {
  return blocking.map((b) => `${b.job} (${b.state})`).join(", ");
}

/** `next:` hint string for dispatch refusals caused by unfinished dependencies. */
export function formatDepsNextHint(blocking, jobDir, cliPrefix) {
  const D = canonDir(jobDir);
  const lines = blocking.map((b) =>
    b.state === "missing" || b.state === "unreadable"
      ? `${cliPrefix} deps --job ${D} --remove ${b.jobDir || b.job}   # blocking dep ${b.job} is ${b.state}`
      : `${cliPrefix} next --job ${b.jobDir}   # blocking dep ${b.job} (${b.state})`,
  );
  lines.push(`${cliPrefix} dispatch --job ${D} --worker <TERMINAL> --ignore-deps --reason "<why>"   # only if bypassing blocking deps`);
  return lines.join(" ; ");
}
