// file-overlap.mjs - when two open jobs of one Leader touch the same files (leader-job.mjs dispatch/overlap/wait/status).
//
// Two sources of truth (owner, 29/11/2026: "nếu có 2 Worker sửa cùng lúc một file thì bạn có nhận ra được không? ... dễ lỗi lắm"):
// the declared `dispatch --files` list, compared before the round exists, and the transcript fact: the edit/write/ast_edit
// tool calls each worker's OMP actually made since its round was dispatched (bash calls are not counted). Files are
// absolute paths; two different repos therefore have different paths and never collide. `gitToplevel` only scopes the
// declared check to jobs that share a repo.

import * as fs from "node:fs";
import * as path from "node:path";

import { transcriptEditPaths } from "./worker-status.mjs";

const fwd = (p) => String(p).replace(/\\/g, "/");

/** Job states with no live work left: their rounds are not contenders any more. */
export const DONE_STATES = new Set(["verified", "closed", "user-approved"]);

/** Comparable form of a path: absolute, forward slashes, case-folded (Windows is the host). */
export function normFile(p, base = undefined) {
  const s = fwd(base ? path.resolve(base, String(p)) : path.resolve(String(p)));
  return s.toLowerCase();
}

export function isGlob(p) {
  return /[*?[\]]/.test(String(p));
}

/** Glob -> regex: `**` crosses separators, `*` and `?` stay inside one segment, `[...]` is a class. */
export function globToRegExp(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        const next = glob[i + 2];
        i += next === "/" ? 2 : 1;
        re += next === "/" ? "(?:.*/)?" : ".*";
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else if (c === "[") {
      let j = glob.indexOf("]", i + 1);
      if (j < 0) { re += "\\["; continue; }
      re += glob.slice(i, j + 1).replace(/\[/, "[");
      i = j;
    } else re += c.replace(/[.+^${}()|\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

/** Does one side's entry match the other's (exact paths need equality, a glob may cover a literal)? */
export function entriesMatch(a, b) {
  if (a === b) return true;
  if (isGlob(a) && !isGlob(b)) return globToRegExp(a).test(b);
  if (!isGlob(a) && isGlob(b)) return globToRegExp(b).test(a);
  return false;
}

/** Shared pairs of two file-entry lists: [{a, b, same}] (same = both sides name the identical path/glob). */
export function intersectEntries(as, bs) {
  const out = [];
  for (const a of as) for (const b of bs) if (entriesMatch(a, b)) out.push({ a, b, same: a === b });
  return out;
}

/** Nearest ancestor holding `.git` (dir or file, so worktrees count); null outside any repo. */
export function gitToplevel(dir) {
  if (!dir) return null;
  let cur;
  try {
    cur = path.resolve(String(dir));
  } catch {
    return null;
  }
  for (;;) {
    try {
      if (fs.existsSync(path.join(cur, ".git"))) return normFile(cur);
    } catch {}
    const up = path.dirname(cur);
    if (up === cur) return null;
    cur = up;
  }
}

/** The comparable base dir of a round: its recorded cwd, else the job's, else the caller's fallback. */
export function roundBase(round, job, fallback = null) {
  const dir = round?.cwd || job?.cwd || fallback;
  return dir ? fwd(path.resolve(String(dir))) : null;
}

/**
 * Normalize a `--files` value: comma-separated, relative entries resolved against `base` (absolute kept).
 * Returns { abs: [case-kept absolute strings], norm: [lowercase comparable strings] }.
 */
export function parseFileList(value, base) {
  const abs = [];
  for (const raw of String(value ?? "").split(",")) {
    const t = raw.trim();
    if (!t) continue;
    abs.push(fwd(base ? path.resolve(base, t) : path.resolve(t)));
  }
  return { abs, norm: abs.map(normFile) };
}

/**
 * Overlap groups for a Leader's jobs: entries = [{job, round, worker, norm: [...normFile], root|null}] for rounds
 * that have files; a group is one shared entry pair across DIFFERENT jobs whose roots are both null or equal.
 * Returns [{file, jobs:[...], workers:[...], via}] with via=declared|transcript per side kept coarse ("declared"
 * when an entry was declared with --files, "transcript" when only the transcript proves it).
 */
export function groupOverlaps(entries) {
  const groups = new Map();
  for (let i = 0; i < entries.length; i++) {
    for (let j = i + 1; j < entries.length; j++) {
      const a = entries[i];
      const b = entries[j];
      if (a.job === b.job) continue;
      if (a.root && b.root && a.root !== b.root) continue;
      for (const hit of intersectEntries(a.norm, b.norm)) {
        const label = hit.same ? hit.a : `${hit.a} ~ ${hit.b}`;
        const g = groups.get(label) ?? { file: label, jobs: [], workers: [], by: {}, sides: {} };
        for (const e of [a, b]) {
          if (!g.jobs.includes(e.job)) g.jobs.push(e.job);
          if (e.worker && !g.workers.includes(e.worker)) g.workers.push(e.worker);
          g.by[e.job] = e.via ?? "transcript";
          g.sides[e.job] = { round: e.round ?? null, worker: e.worker ?? null, via: e.via ?? "transcript" };
        }
        groups.set(label, g);
      }
    }
  }
  return [...groups.values()].map((g) => ({ file: g.file, jobs: g.jobs, workers: g.workers, via: g.by, sides: g.sides }));
}

/**
 * Build the entries of a Leader's OPEN jobs: files = declared round.files + transcript edits since dispatchedAt.
 * jobs: [{ job }] of this Leader (any state; done ones are skipped). readRunFile(terminal) -> run|undefined;
 * transcriptFor(run) -> text|null. Transcript text is read once per terminal.
 */
export function collectOverlaps({ jobs, readRunFile, transcriptFor, extraFiles = null, now = Date.now() }) {
  const entries = [];
  const texts = new Map();
  const open = (jobs ?? []).filter(({ job }) => job && !DONE_STATES.has(job.state) && Array.isArray(job.rounds));
  if (open.length < 2) return [];
  for (const { job } of open) {
    for (const r of job.rounds) {
      const declared = (r.files ?? []).map((f) => normFile(f));
      const extra = extraFiles?.[`${job.job}#${r.n}`]?.map(normFile) ?? [];
      let edited = [];
      if (typeof r.dispatchedAt === "number") {
        const t = r.worker?.terminal;
        if (t) {
          if (!texts.has(t)) {
            let text = null;
            try {
              const run = readRunFile(t);
              text = run && !run.unreadable ? transcriptFor(run) : null;
            } catch {}
            texts.set(t, text);
          }
          const text = texts.get(t);
          if (text) edited = transcriptEditPaths(text, r.dispatchedAt).map((p) => normFile(p));
        }
      }
      const all = [...new Set([...declared, ...edited, ...extra])];
      if (!all.length) continue;
      const kinds = [declared.length && "declared", edited.length && "transcript", extra.length && "report"].filter(Boolean);
      entries.push({ job: job.job, round: r.n, worker: r.worker?.terminal ?? null, norm: all, root: gitToplevel(roundBase(r, job)), via: kinds.join("+") });
    }
  }
  return groupOverlaps(entries);
}
