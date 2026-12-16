// job-ready.mjs - read-only dependency inspection and wake support for Leader jobs.
// Reads job.json.deps (string[] of absolute job directories); a dep is done when its state
// is verified, user-approved, or closed. Never mutates job.json or writes files.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { depChain } from "./job-deps.mjs";

export const JOB_SCHEMA = "leader-job/1";
export const DEP_DONE_STATES = new Set(["verified", "user-approved", "closed"]);

const DEFAULT_CLI_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "leader-job.mjs");
const MAX_BOARD_LINES = 40;
const COALESCE_MS = 50;
const MAX_WATCHERS = 64;

const fwd = (p) => String(p).replace(/\\/g, "/");

function normDir(p, jobsRoot = null) {
  if (typeof p !== "string") return null;
  const t = p.trim();
  if (!t) return null;
  const resolved = path.isAbsolute(t) ? path.resolve(t) : path.resolve(jobsRoot || ".", t);
  const s = fwd(resolved);
  if (s.length > 1 && !/^[A-Za-z]:\/$/.test(s)) return s.replace(/\/+$/, "");
  return s;
}

const dirKey = (p) => (process.platform === "win32" ? fwd(p).toLowerCase() : fwd(p));

function readJsonSafe(file) {
  try {
    return { ok: true, data: JSON.parse(fs.readFileSync(file, "utf8")) };
  } catch (e) {
    return { ok: false, error: e };
  }
}

/** Read and deduplicate normalized dependency directories from `job.json.deps`. */
export function readJobDeps(job, { jobsRoot = null } = {}) {
  if (!job || !Array.isArray(job.deps)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of job.deps) {
    if (typeof raw !== "string") continue;
    const norm = normDir(raw, jobsRoot);
    if (!norm) continue;
    const key = dirKey(norm);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(norm);
  }
  return out;
}

/** Inspect a single dependency job directory and determine whether it is done. */
export function inspectDep(depDir) {
  const norm = normDir(depDir) ?? fwd(depDir);
  const fallbackName = path.basename(norm);
  const res = readJsonSafe(path.join(norm, "job.json"));
  if (!res.ok) {
    const code = res.error?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { depDir: norm, job: fallbackName, state: null, done: false, status: "missing", error: "job.json missing" };
    }
    return {
      depDir: norm,
      job: fallbackName,
      state: null,
      done: false,
      status: "unreadable",
      error: res.error?.message || "unreadable job.json",
    };
  }
  const parsed = res.data;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || parsed.schema !== JOB_SCHEMA) {
    return {
      depDir: norm,
      job: fallbackName,
      state: null,
      done: false,
      status: "unreadable",
      error: `invalid schema (${JSON.stringify(parsed?.schema ?? null)})`,
    };
  }
  const state = typeof parsed.state === "string" ? parsed.state : "open";
  const done = DEP_DONE_STATES.has(state);
  return {
    depDir: norm,
    job: typeof parsed.job === "string" && parsed.job ? parsed.job : fallbackName,
    state,
    done,
    status: done ? "done" : "pending",
  };
}

/** Evaluate all `deps` declared on `job`. */
export function evaluateJobDeps(_dir, job, { jobsRoot = null } = {}) {
  const depDirs = readJobDeps(job, { jobsRoot });
  const deps = depDirs.map((d) => inspectDep(d));
  const satisfied = deps.filter((d) => d.done);
  const pending = deps.filter((d) => !d.done);
  const hasDeps = deps.length > 0;
  const allDone = pending.length === 0;
  return {
    hasDeps,
    deps,
    satisfied,
    pending,
    allDone,
    unblocked: hasDeps && allDone,
    blockedByDeps: hasDeps && pending.length > 0,
  };
}

/**
 * What to run for an open ready job: assess, which reads the job's task, its rounds and the Gemini quota and prints the
 * dispatch command with the cli, tier, model, effort and brief that fit (the Leader picks them per job, owner Tài
 * 13/12/2026). The job's stored cwd needs no flag: dispatch reuses it.
 */
export function suggestedDispatchCommand(dir, cliScript = DEFAULT_CLI_SCRIPT) {
  return `node ${fwd(cliScript || DEFAULT_CLI_SCRIPT)} assess --job ${fwd(dir)}   (prints the dispatch command: cli, tier, model, effort and brief judged from the job's task)`;
}

/** Scan valid job.json files under `jobsRoot`, optionally filtered to one `leader` terminal. */
export function scanLeaderJobs({ jobsRoot, leader = null } = {}) {
  let names = [];
  try {
    names = fs.readdirSync(jobsRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .map((entry) => entry.name).sort();
  } catch {
    return [];
  }
  const jobs = [];
  for (const name of names) {
    const dir = path.join(jobsRoot, name);
    const res = readJsonSafe(path.join(dir, "job.json"));
    if (!res.ok) continue;
    const job = res.data;
    if (!job || typeof job !== "object" || job.schema !== JOB_SCHEMA || !Array.isArray(job.rounds)) continue;
    if (leader && job.leader?.terminal !== leader) continue;
    jobs.push({ dir, job });
  }
  return jobs;
}

const byCreatedAndName = (a, b) =>
  (a.createdAt ?? 0) - (b.createdAt ?? 0) || (a.job < b.job ? -1 : a.job > b.job ? 1 : 0);

const ACTIVE_QUEUE_STATUSES = new Set(["queued", "spawning"]);

function indexActiveQueueTickets(queuedTickets, { leader = null } = {}) {
  const byDir = new Map();
  const byJob = new Map();
  if (!Array.isArray(queuedTickets)) return { byDir, byJob };
  for (const t of queuedTickets) {
    if (!t || typeof t !== "object") continue;
    const status = typeof t.status === "string" ? t.status : "queued";
    if (!ACTIVE_QUEUE_STATUSES.has(status)) continue;
    if (leader && t.leaderId !== leader) continue;
    const norm = normDir(t.jobDir);
    if (norm) {
      const key = dirKey(norm);
      if (!byDir.has(key)) byDir.set(key, t);
      continue;
    }
    const jName = typeof t.jobName === "string" && t.jobName ? t.jobName : typeof t.job === "string" && t.job ? t.job : null;
    if (jName && !byJob.has(jName)) byJob.set(jName, t);
  }
  return { byDir, byJob };
}

function matchQueuedTicket(index, dir, jobName) {
  if (!index) return null;
  const norm = normDir(dir);
  if (norm) {
    const hit = index.byDir.get(dirKey(norm));
    if (hit) return hit;
  }
  if (jobName && index.byJob.has(jobName)) return index.byJob.get(jobName);
  return null;
}

function summarizeQueuedTicket(t) {
  return {
    ticketId: typeof t.ticketId === "string" ? t.ticketId : null,
    status: typeof t.status === "string" ? t.status : "queued",
    ...(Number.isInteger(t.position) ? { position: t.position } : {}),
    ...(typeof t.source === "string" ? { source: t.source } : {}),
    ...(typeof t.kind === "string" ? { kind: t.kind } : {}),
    reasons: Array.isArray(t.reasons) ? t.reasons : [],
    ...(Number.isFinite(t.waitedSec) ? { waitedSec: t.waitedSec } : {}),
    ...(Number.isFinite(t.expiresAt) ? { expiresAt: t.expiresAt } : {}),
  };
}

function formatQueuedBlockingText(t) {
  const reasons = Array.isArray(t.reasons) && t.reasons.length ? t.reasons.join("; ") : "waiting for host CPU/RAM";
  const idPart = typeof t.ticketId === "string" && t.ticketId ? ` ${t.ticketId}` : "";
  if (t.status === "spawning") {
    return `spawning from FIFO queue (${(t.ticketId || "ticket").trim()}, starting worker): ${reasons}`;
  }
  const posPart = Number.isInteger(t.position) ? `#${t.position}` : "queued";
  return `queued for CPU/RAM (${posPart}${idPart}, not running yet): ${reasons}`;
}

/** Partition open jobs into `ready` (all deps done or no deps, not queued), `queued` (active FIFO ticket), and `blocked` (pending deps). */
export function findReadyJobs({
  jobsRoot,
  leader = null,
  cliScript = DEFAULT_CLI_SCRIPT,
  entries = scanLeaderJobs({ jobsRoot, leader }),
  queuedTickets = [],
} = {}) {
  const ready = [];
  const queued = [];
  const blocked = [];
  const qIdx = indexActiveQueueTickets(queuedTickets, { leader });
  for (const { dir, job } of entries) {
    const state = typeof job.state === "string" ? job.state : "open";
    if (state !== "open") continue;
    const ev = evaluateJobDeps(dir, job, { jobsRoot });
    const base = {
      job: job.job ?? path.basename(dir),
      jobDir: fwd(dir),
      slug: job.slug ?? null,
      state: "open",
      ...(job.subject?.kind === "adhoc"
        ? { subject: "adhoc", title: job.subject.title ?? null }
        : { issueId: job.subject?.issueId ?? null, shop: job.subject?.shop ?? null }),
      createdAt: typeof job.createdAt === "number" ? job.createdAt : null,
      deps: ev.deps,
    };
    const activeTicket = matchQueuedTicket(qIdx, dir, base.job);
    if (activeTicket) {
      queued.push({
        ...base,
        hasDeps: ev.hasDeps,
        unblocked: false,
        queueStatus: typeof activeTicket.status === "string" ? activeTicket.status : "queued",
        queuedTicket: summarizeQueuedTicket(activeTicket),
        note: formatQueuedBlockingText(activeTicket),
      });
      continue;
    }
    if (ev.allDone) {
      ready.push({
        ...base,
        hasDeps: ev.hasDeps,
        unblocked: ev.unblocked,
        dispatch: suggestedDispatchCommand(dir, cliScript),
      });
    } else {
      blocked.push({
        ...base,
        pendingDeps: ev.pending,
      });
    }
  }
  ready.sort((a, b) => Number(b.unblocked) - Number(a.unblocked) || byCreatedAndName(a, b));
  queued.sort((a, b) => (a.queuedTicket?.position ?? 999999) - (b.queuedTicket?.position ?? 999999) || byCreatedAndName(a, b));
  blocked.sort(byCreatedAndName);
  return {
    ready,
    unblocked: ready.filter((r) => r.unblocked),
    queued,
    blocked,
  };
}

function enrichedRankOf(row) {
  if (row.state === "needs_input") return 0;
  if (row.reportStatus === "NEEDS_INPUT" || row.state === "worker_dead" || row.spawnError || /FINISHED round \d+/.test(row.blocking ?? "")) return 1;
  if (row.state === "verified" || row.state === "user-approved") return 2;
  if (row.depGroup === "ready") return 3;
  if (row.depGroup !== "blocked-by-deps" && row.depGroup !== "queued" && row.stale) return 4;
  if (row.depGroup === "queued") return 5;
  if (row.depGroup !== "blocked-by-deps") return 6;
  return row.stale ? 7 : 8;
}

function formatBoardRow(r) {
  const flag = r.needsMe ? "!" : " ";
  const dead = r.deadWhy && r.state === "worker_dead" ? ` [${r.deadWhy}]` : "";
  const stale = r.stale ? " STALE" : "";
  const groupTag = r.depGroup ? ` [${r.depGroup}]` : "";
  const where = r.round !== null ? `r${r.round}/${r.kind ?? "?"}` : `r${r.rounds}`;
  const silent = r.silentMin !== null ? ` | silent ${r.silentMin}m` : "";
  const rep = r.reportStatus ? ` | STATUS: ${r.reportStatus}` : "";
  return `${flag} ${r.job} | ${r.state}${groupTag}${stale} | ${r.ageHours}h | ${where}${silent}${rep} | ${r.blocking}${dead}`.slice(0, 220);
}

/**
 * Enrich `buildBoard` output with `'ready'` (open jobs whose deps are all done), `'queued'`
 * (open jobs with an active FIFO spawn-queue ticket waiting for CPU/RAM), and `'blocked-by-deps'`
 * groups. Preserves `rows`, `needsMe`, and `text` verbatim when no job has deps or queued tickets.
 */
export function enrichNeedsMeBoard(
  board,
  {
    jobsRoot,
    leader = null,
    cliScript = DEFAULT_CLI_SCRIPT,
    entries = scanLeaderJobs({ jobsRoot, leader }),
    queuedTickets = [],
  } = {},
) {
  const byName = new Map();
  for (const { dir, job } of entries) {
    byName.set(job.job ?? path.basename(dir), { dir, job });
  }
  const qIdx = indexActiveQueueTickets(queuedTickets, { leader });

  let hasDepGroup = false;
  let hasQueuedGroup = false;
  const rows = (board?.rows ?? []).map((row) => {
    if (row.state !== "open") return { ...row };
    const hit = byName.get(row.job);
    if (!hit) return { ...row };
    const ev = evaluateJobDeps(hit.dir, hit.job, { jobsRoot });
    const activeTicket = matchQueuedTicket(qIdx, hit.dir, row.job);
    if (activeTicket) {
      hasQueuedGroup = true;
      const dc = ev.hasDeps ? depChain(hit.dir) : { chains: [] };
      const { spawnError: _staleSpawnError, ...rowWithoutSpawnError } = row;
      return {
        ...rowWithoutSpawnError,
        depGroup: "queued",
        ...(ev.hasDeps ? { deps: ev.deps } : {}),
        ...(dc.chains.length ? { depChain: dc.chains } : {}),
        queuedTicket: summarizeQueuedTicket(activeTicket),
        needsMe: Boolean(row.stale || row.pendingGates?.length),
        blocking: formatQueuedBlockingText(activeTicket),
      };
    }
    if (ev.unblocked) {
      hasDepGroup = true;
      const dc = depChain(hit.dir);
      return {
        ...row,
        depGroup: "ready",
        deps: ev.deps,
        ...(dc.chains.length ? { depChain: dc.chains } : {}),
        dispatch: suggestedDispatchCommand(hit.dir, cliScript),
        needsMe: true,
        blocking: row.spawnError
          ? `${row.blocking} | ready: all ${ev.deps.length} dep${ev.deps.length === 1 ? "" : "s"} done`
          : `ready: all ${ev.deps.length} dep${ev.deps.length === 1 ? "" : "s"} done (${ev.deps.map((d) => d.job).join(", ")}): dispatch`,
      };
    }
    if (ev.blockedByDeps) {
      hasDepGroup = true;
      const dc = depChain(hit.dir);
      const deepChains = dc.chains.filter((c) => (c.match(/ -> /g)?.length ?? 0) >= 2);
      const chainSuffix = deepChains.length ? ` | chain: ${deepChains.slice(0, 2).join("; ")}` : "";
      return {
        ...row,
        depGroup: "blocked-by-deps",
        deps: ev.deps,
        pendingDeps: ev.pending,
        ...(dc.chains.length ? { depChain: dc.chains } : {}),
        blocking: `blocked by ${ev.pending.length}/${ev.deps.length} dep${ev.deps.length === 1 ? "" : "s"}: ${ev.pending.map((d) => `${d.job} (${d.state ?? d.status})`).join(", ")}${chainSuffix}`,
      };
    }
    return { ...row };
  });

  if (!hasDepGroup && !hasQueuedGroup) {
    return {
      ...board,
      groups: { ready: [], "blocked-by-deps": [] },
    };
  }

  rows.sort((a, b) => enrichedRankOf(a) - enrichedRankOf(b) || b.ageHours - a.ageHours || (a.job < b.job ? -1 : a.job > b.job ? 1 : 0));
  const needsMe = rows.filter((r) => r.needsMe).map((r) => r.job);
  const queuedGroup = rows.filter((r) => r.depGroup === "queued").map((r) => r.job);
  const groups = {
    ready: rows.filter((r) => r.depGroup === "ready").map((r) => r.job),
    ...(queuedGroup.length ? { queued: queuedGroup } : {}),
    "blocked-by-deps": rows.filter((r) => r.depGroup === "blocked-by-deps").map((r) => r.job),
  };

  const lines = [`Leader board (${rows.length} job${rows.length === 1 ? "" : "s"}, ${needsMe.length} need you)`];
  if (!rows.length) {
    lines.push("(no open jobs)");
  } else {
    const bodyLines = [];
    let addedReadyHeader = false;
    let addedQueuedHeader = false;
    let addedBlockedHeader = false;
    for (const r of rows) {
      if (r.depGroup === "ready" && !addedReadyHeader) {
        bodyLines.push(`--- ready (${groups.ready.length}) ---`);
        addedReadyHeader = true;
      }
      if (r.depGroup === "queued" && !addedQueuedHeader) {
        bodyLines.push(`--- queued (${groups.queued.length}) ---`);
        addedQueuedHeader = true;
      }
      if (r.depGroup === "blocked-by-deps" && !addedBlockedHeader) {
        bodyLines.push(`--- blocked-by-deps (${groups["blocked-by-deps"].length}) ---`);
        addedBlockedHeader = true;
      }
      bodyLines.push(formatBoardRow(r));
    }
    const maxBody = MAX_BOARD_LINES - 1;
    if (bodyLines.length > maxBody) {
      const room = MAX_BOARD_LINES - 2;
      lines.push(...bodyLines.slice(0, room));
      lines.push(`... ${bodyLines.length - room} more not shown`);
    } else {
      lines.push(...bodyLines);
    }
  }

  return {
    ...board,
    rows,
    needsMe,
    groups,
    text: lines.join("\n"),
  };
}

/** Build the JSON payload emitted when `wait-any` detects newly unblocked job(s). */
export function buildUnblockedEvent(unblocked, { stillWatching = 0 } = {}) {
  const primary = unblocked[0];
  return {
    cmd: "wait-any",
    event: "unblocked",
    job: primary.job,
    jobDir: primary.jobDir,
    deps: primary.deps,
    dispatch: primary.dispatch,
    jobs: unblocked.map((u) => ({
      job: u.job,
      jobDir: u.jobDir,
      deps: u.deps,
      dispatch: u.dispatch,
    })),
    exit: 0,
    stillWatching,
    note: "job(s) unblocked: all deps done; dispatch or run ready, then run wait-any again",
  };
}

function collectWatchDirs(jobsRoot, blockedJobs, queueDir, inboxFile = null, extraDirs = []) {
  const dirs = [];
  const seen = new Set();
  const add = (candidate) => {
    if (dirs.length >= MAX_WATCHERS || !candidate) return;
    const norm = normDir(candidate);
    if (!norm) return;
    const key = dirKey(norm);
    if (seen.has(key)) return;
    try {
      if (!fs.statSync(norm).isDirectory()) return;
    } catch {
      return;
    }
    seen.add(key);
    dirs.push(norm);
  };
  add(jobsRoot);
  add(queueDir);
  if (typeof inboxFile === "string" && inboxFile) {
    const inboxDir = path.dirname(inboxFile);
    const prevLen = dirs.length;
    add(inboxDir);
    if (dirs.length === prevLen) add(path.dirname(inboxDir));
  }
  for (const extra of extraDirs ?? []) add(extra);
  for (const job of blockedJobs) {
    for (const dep of job.pendingDeps ?? []) {
      const prevLen = dirs.length;
      add(dep.depDir);
      if (dirs.length === prevLen) add(path.dirname(dep.depDir));
    }
    add(job.jobDir);
  }
  return dirs;
}

function waitWatchCycle(watchDirs, pollMs, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve("aborted");
      return;
    }
    const watchers = [];
    let coalesce = null;
    let tick = null;
    let settled = false;
    const finish = (reason) => {
      if (settled) return;
      settled = true;
      clearTimeout(tick);
      clearTimeout(coalesce);
      if (signal) signal.removeEventListener("abort", onAbort);
      for (const w of watchers) {
        try {
          w.close();
        } catch {}
      }
      resolve(reason);
    };
    const onAbort = () => finish("aborted");
    if (signal) signal.addEventListener("abort", onAbort, { once: true });

    const ms = Math.max(10, Number(pollMs) || 2000);
    const coalesceMs = Math.min(COALESCE_MS, ms);
    tick = setTimeout(() => finish("tick"), ms);

    const onFsEvent = () => {
      if (!coalesce) coalesce = setTimeout(() => finish("fs"), coalesceMs);
    };
    for (const d of watchDirs) {
      try {
        const w = fs.watch(d, onFsEvent);
        w.on("error", () => {});
        watchers.push(w);
      } catch {}
    }
  });
}

/** Wake the shared wait-any scan. The caller checks dispatch, dependencies, leader inbox, and queue together. */
export function waitForJobChange({ jobsRoot, blocked, queueDir, inboxFile = null, extraDirs = [], pollMs, signal }) {
  return waitWatchCycle(collectWatchDirs(jobsRoot, blocked, queueDir, inboxFile, extraDirs), pollMs, signal);
}
