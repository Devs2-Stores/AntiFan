// orphan-workers.mjs - detect orphan/leaked worker panes and classify orphan run state for safe adoption.
// Read-only module: reads leader-terminals.json, terminal-sessions.json, runsDir, and jobsRoot without side effects.

import * as fs from "node:fs";
import * as path from "node:path";
import { classifyAgyActivity, readAgyActivity } from "./agy-activity.mjs";
import { readRegistry } from "./fleet-watch.mjs";
import { effectiveRunState, pidAlive } from "./worker-liveness.mjs";

const SAFE_TERMINAL_RE = /^[A-Za-z0-9._-]+$/;
const TRANSIENT_READ_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);
const ENDED_SESSION_STATES = new Set(["ended", "exited", "closed", "sleeping", "idle"]);
const BUSY_RUN_STATES = new Set(["running", "waiting_user", "working", "waiting_tool", "thinking", "tool"]);

function readJsonRetry(file) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch (e) {
      if (attempt < 2 && TRANSIENT_READ_CODES.has(e?.code)) {
        try {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
        } catch {}
        continue;
      }
      return null;
    }
  }
  return null;
}

/**
 * Read `<configDir>/terminal-sessions.json` (array of open sessions or `{ sessions: [...] }`).
 * Returns `null` when missing or unreadable (inventory unavailable).
 */
export function readTerminalSessions(configDir) {
  if (!configDir) return null;
  const parsed = readJsonRetry(path.join(configDir, "terminal-sessions.json"));
  if (!parsed) return null;
  const rows = Array.isArray(parsed) ? parsed : Array.isArray(parsed.sessions) ? parsed.sessions : null;
  if (!rows) return null;
  return rows.filter((row) => row && typeof row === "object" && typeof row.id === "string" && SAFE_TERMINAL_RE.test(row.id));
}

/** Index an array of terminal sessions by `id`. Returns `null` when `sessions` is null/undefined. */
export function indexTerminalSessions(sessions) {
  if (!Array.isArray(sessions)) return null;
  const map = new Map();
  for (const row of sessions) {
    if (row && typeof row.id === "string" && SAFE_TERMINAL_RE.test(row.id)) map.set(row.id, row);
  }
  return map;
}

/**
 * Scan `<runsDir>` for OMP `<id>.json` and Agy `<id>.agy.json` files (ignoring `.tmp-*` files).
 * Returns `Map<terminalId, { ompRun: object | null, agyRec: object | null }>`.
 */
export function scanRunFiles(runsDir, env = process.env) {
  const out = new Map();
  if (!runsDir) return out;
  let entries;
  try {
    entries = fs.readdirSync(runsDir, { withFileTypes: true });
  } catch {
    return out;
  }
  const ensure = (id) => {
    let rec = out.get(id);
    if (!rec) {
      rec = { ompRun: null, agyRec: null };
      out.set(id, rec);
    }
    return rec;
  };
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const name = entry.name;
    if (name.endsWith(".agy.json")) {
      const id = name.slice(0, -".agy.json".length);
      if (!SAFE_TERMINAL_RE.test(id)) continue;
      const agyRec = readAgyActivity(id, { runsDir, env });
      if (agyRec) ensure(id).agyRec = agyRec;
      continue;
    }
    if (name.endsWith(".json")) {
      const id = name.slice(0, -".json".length);
      if (!SAFE_TERMINAL_RE.test(id) || id.includes(".json")) continue;
      const file = path.join(runsDir, name);
      const parsed = readJsonRetry(file);
      ensure(id).ompRun = parsed ?? { unreadable: true };
    }
  }
  return out;
}

/** Read every `<jobsRoot>/<job>/job.json` across all Leaders (read-only, skips unreadable entries). */
export function scanAllJobs(jobsRoot) {
  const out = [];
  if (!jobsRoot) return out;
  let dirs;
  try {
    dirs = fs.readdirSync(jobsRoot, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const dir = path.join(jobsRoot, d.name);
    const job = readJsonRetry(path.join(dir, "job.json"));
    if (job && Array.isArray(job.rounds)) out.push({ dir, job });
  }
  return out;
}

/**
 * True when `leaderId` is still an active Leader: listed in `registry.leaders`, AND (when a live
 * `terminal-sessions.json` inventory is present) still present in `sessionsById`.
 */
export function isLeaderTerminalAlive(leaderId, registry, sessionsById = null) {
  if (!leaderId || typeof leaderId !== "string") return false;
  const leaders = Array.isArray(registry?.leaders) ? registry.leaders : [];
  if (!leaders.includes(leaderId)) return false;
  if (sessionsById instanceof Map) return sessionsById.has(leaderId);
  return true;
}

function jobsReferencingTerminal(allJobs, terminal) {
  const list = [];
  for (const entry of allJobs) {
    const job = entry?.job ?? entry;
    if (!job || !Array.isArray(job.rounds)) continue;
    if (job.rounds.some((r) => r?.worker?.terminal === terminal)) list.push(job);
  }
  return list;
}

function classifyRunState({ ompRun, agyRec, session, now, pidAliveImpl }) {
  if (ompRun) {
    if (ompRun.unreadable) return { state: "unreadable", source: "omp-run" };
    const alive = typeof ompRun.pid === "number" ? pidAliveImpl(ompRun.pid) : undefined;
    const eff = effectiveRunState(ompRun, { now, pidAlive: alive });
    if (eff.ompAlive === false) return { state: "ended", source: "omp-run" };
    return { state: eff.state ?? ompRun.state ?? "unknown", source: "omp-run" };
  }
  if (agyRec) {
    const agyState = classifyAgyActivity(agyRec, now);
    if (agyState !== "unknown") return { state: agyState, source: "agy-activity" };
  }
  if (typeof session?.run?.state === "string" && session.run.state) {
    return { state: session.run.state, source: "session-run" };
  }
  if (typeof session?.state === "string" && session.state) {
    return { state: session.state, source: "session" };
  }
  return { state: null, source: null };
}

/**
 * Prove whether an orphan worker pane (registered under a dead Leader) is no longer running
 * (`ended` / `idle` / `stopped` / `idle_prompt`, never busy) before `close-worker.mjs` adopts and closes it.
 * Fail-closed: returns `{ safe: false, code, state, reason }` when active OR unverifiable.
 */
export function inspectOrphanRunState({
  terminal,
  record = null,
  runsDir = null,
  jobsRoot = null,
  session = null,
  allJobs = null,
  env = process.env,
  now = Date.now(),
  pidAliveImpl = pidAlive,
} = {}) {
  if (!terminal || !SAFE_TERMINAL_RE.test(terminal)) {
    return { safe: false, code: "ORPHAN_STATE_UNKNOWN", state: "unknown", reason: "invalid terminal id" };
  }

  // 1. Check Agy activity hook file first.
  const agyRec = runsDir ? readAgyActivity(terminal, { runsDir, env }) : null;
  if (agyRec) {
    const agyState = classifyAgyActivity(agyRec, now);
    if (agyState === "working" || agyState === "waiting_tool") {
      return {
        safe: false,
        code: "WORKER_ACTIVE",
        state: agyState,
        reason: `orphan agy worker ${terminal} is still ${agyState}`,
      };
    }
    if (agyState === "stopped" || agyState === "idle_prompt") {
      return { safe: true, state: agyState };
    }
  }

  // 2. Check OMP run file (<runsDir>/<terminal>.json).
  if (runsDir) {
    const runPath = path.join(runsDir, `${terminal}.json`);
    if (fs.existsSync(runPath)) {
      const ompRun = readJsonRetry(runPath);
      if (!ompRun) {
        return {
          safe: false,
          code: "RUN_UNREADABLE",
          state: "unreadable",
          reason: `orphan worker ${terminal} run file is unreadable`,
        };
      }
      const alive = typeof ompRun.pid === "number" ? pidAliveImpl(ompRun.pid) : undefined;
      const eff = effectiveRunState(ompRun, { now, pidAlive: alive });
      if (eff.ompAlive === false || eff.state === "ended") {
        return { safe: true, state: "ended" };
      }
      if (eff.state === "idle") {
        return { safe: true, state: "idle" };
      }
      if (BUSY_RUN_STATES.has(eff.state)) {
        return {
          safe: false,
          code: "WORKER_ACTIVE",
          state: eff.state,
          reason: `orphan OMP worker ${terminal} is still ${eff.state}`,
        };
      }
    }
  }

  // 3. Check live terminal.list session payload if provided.
  if (session && typeof session === "object") {
    const sessionRunState = typeof session.run?.state === "string" ? session.run.state : null;
    if (sessionRunState) {
      if (BUSY_RUN_STATES.has(sessionRunState)) {
        return {
          safe: false,
          code: "WORKER_ACTIVE",
          state: sessionRunState,
          reason: `orphan worker ${terminal} session run is ${sessionRunState}`,
        };
      }
      if (ENDED_SESSION_STATES.has(sessionRunState)) {
        return { safe: true, state: sessionRunState };
      }
    }
    const sessionState = typeof session.state === "string" ? session.state : null;
    if (sessionState && ENDED_SESSION_STATES.has(sessionState)) {
      return { safe: true, state: sessionState };
    }
  }

  // 4. Job ledger check: an orphan pane whose jobs are all closed (and no unsettled round remains) is ended.
  const jobs = Array.isArray(allJobs) ? allJobs : jobsRoot ? scanAllJobs(jobsRoot) : [];
  const matching = jobsReferencingTerminal(jobs, terminal);
  if (matching.length > 0) {
    const activeJob = matching.find(
      (j) =>
        j.state !== "closed" &&
        j.rounds.some((r) => r?.worker?.terminal === terminal && !r.settledAt && !r.deadAt),
    );
    if (activeJob) {
      return {
        safe: false,
        code: "WORKER_ACTIVE",
        state: "dispatched",
        reason: `orphan worker ${terminal} still has an unfinished round in open job ${activeJob.job}`,
      };
    }
    if (matching.every((j) => j.state === "closed")) {
      return { safe: true, state: "ended" };
    }
  }

  return {
    safe: false,
    code: "ORPHAN_STATE_UNKNOWN",
    state: "unknown",
    reason: `cannot prove orphan worker ${terminal}${record?.leaderId ? ` (dead leader ${record.leaderId})` : ""} is ended or idle`,
  };
}

/**
 * Find open orphan / leaked worker panes visible on this machine:
 *   1. `dead-leader`: open worker pane (registered in leader-terminals.json, role=agent, or workerOf)
 *      whose owner Leader is no longer alive (absent from `leaders` or absent from `terminal-sessions.json`).
 *   2. `orphan-agent-pane`: open pane with `role === "agent"` or `workerOf` that has no live-Leader worker record
 *      and no active job of a live Leader.
 *   3. `closed-job-pane`: open worker pane belonging only to `closed` job(s) (not marked `workersKept`)
 *      — either owned by `leader` (when `includeOwnClosedJobs` is true) or with run state `ended`/`stopped`.
 *
 * Returns sorted array of `{ terminal, reason, ownerLeader, runState, cli?, title?, cwd?, closedJobs? }`.
 */
export function findOrphanWorkerPanes({
  configDir = null,
  runsDir = null,
  jobsRoot = null,
  leader = null,
  registry = undefined,
  sessions = undefined,
  allJobs = undefined,
  env = process.env,
  now = Date.now(),
  pidAliveImpl = pidAlive,
  includeOwnClosedJobs = false,
} = {}) {
  const reg = registry !== undefined ? registry : configDir ? readRegistry(configDir) : null;
  const sessList = sessions !== undefined ? sessions : configDir ? readTerminalSessions(configDir) : null;
  const sessionsById = indexTerminalSessions(sessList);
  const runFiles = scanRunFiles(runsDir, env);
  const jobs = Array.isArray(allJobs) ? allJobs : jobsRoot ? scanAllJobs(jobsRoot) : [];

  const regWorkers = reg?.workers && typeof reg.workers === "object" ? reg.workers : {};
  const candidates = new Set();
  if (sessionsById) {
    for (const id of sessionsById.keys()) candidates.add(id);
    for (const id of runFiles.keys()) candidates.add(id);
  } else {
    for (const id of runFiles.keys()) candidates.add(id);
    for (const id of Object.keys(regWorkers)) {
      if (SAFE_TERMINAL_RE.test(id)) candidates.add(id);
    }
  }

  const orphans = [];
  for (const id of [...candidates].sort()) {
    // Never flag the calling Leader or any live Leader terminal.
    if (id === leader || isLeaderTerminalAlive(id, reg, sessionsById)) continue;

    const session = sessionsById?.get(id) ?? null;
    const regRec = Object.hasOwn(regWorkers, id) ? regWorkers[id] : null;
    const runInfo = runFiles.get(id) ?? { ompRun: null, agyRec: null };
    const termJobs = jobsReferencingTerminal(jobs, id);
    const openJobs = termJobs.filter((j) => j.state !== "closed");
    const closedJobs = termJobs.filter((j) => j.state === "closed");

    const isWorkerPane =
      Boolean(regRec) ||
      session?.role === "agent" ||
      Boolean(session?.workerOf) ||
      termJobs.length > 0 ||
      Boolean(runInfo.agyRec);
    if (!isWorkerPane) continue;

    // If a live Leader still has an open job using this terminal, it is actively in use, not an orphan.
    const activeLiveLeaderJob = openJobs.find((j) => {
      const jl = j.leader?.terminal;
      return jl && (jl === leader || isLeaderTerminalAlive(jl, reg, sessionsById));
    });
    if (activeLiveLeaderJob) continue;

    const ownerLeader =
      (typeof regRec?.leaderId === "string" && regRec.leaderId) ||
      (typeof session?.workerOf === "string" && session.workerOf) ||
      (termJobs.length ? termJobs.at(-1)?.leader?.terminal ?? null : null);

    const { state: runState } = classifyRunState({
      ompRun: runInfo.ompRun,
      agyRec: runInfo.agyRec,
      session,
      now,
      pidAliveImpl,
    });

    const ownerAlive = ownerLeader ? ownerLeader === leader || isLeaderTerminalAlive(ownerLeader, reg, sessionsById) : false;
    const closedJobNames = closedJobs.map((j) => j.job).filter(Boolean);
    const keptOnPurpose = closedJobs.length > 0 && closedJobs.every((j) => j.workersKept === true);

    let reason = null;
    if (ownerLeader && !ownerAlive) {
      reason = "dead-leader";
    } else if (!ownerLeader && (session?.role === "agent" || Boolean(session?.workerOf))) {
      reason = "orphan-agent-pane";
    } else if (closedJobs.length > 0 && openJobs.length === 0 && !keptOnPurpose) {
      const ownJob = Boolean(leader) && (ownerLeader === leader || closedJobs.some((j) => j.leader?.terminal === leader));
      if (includeOwnClosedJobs && ownJob) {
        reason = "closed-job-pane";
      } else if (runState === "ended" || runState === "stopped") {
        reason = "closed-job-ended";
      }
    }

    if (!reason) continue;

    const cli =
      regRec?.cli ||
      (runInfo.agyRec ? "agy" : null) ||
      termJobs
        .flatMap((j) => j.rounds)
        .filter((r) => r?.worker?.terminal === id && r?.worker?.cli)
        .at(-1)?.worker?.cli ||
      null;

    orphans.push({
      terminal: id,
      reason,
      ownerLeader: ownerLeader ?? null,
      runState: runState ?? null,
      ...(cli ? { cli } : {}),
      ...(typeof regRec?.title === "string" && regRec.title ? { title: regRec.title } : {}),
      ...(typeof session?.cwd === "string" && session.cwd ? { cwd: session.cwd } : {}),
      ...(closedJobNames.length ? { closedJobs: closedJobNames } : {}),
    });
  }

  return orphans;
}

/** Format orphan/leaked worker panes as a single high-signal warning line for `needs-me --text`. */
export function formatOrphanWorkerLines(orphans, { closeScript = "E:/Work/apps/AntiFan/scripts/leader/close-worker.mjs" } = {}) {
  if (!Array.isArray(orphans) || orphans.length === 0) return [];
  const items = orphans.slice(0, 8).map((o) => {
    const why =
      o.reason === "dead-leader"
        ? `dead-leader ${o.ownerLeader ?? "?"}`
        : o.reason === "closed-job-pane" || o.reason === "closed-job-ended"
          ? `closed-job ${o.closedJobs?.[0] ?? "?"}`
          : o.reason;
    const state = o.runState ? `, ${o.runState}` : "";
    return `${o.terminal} (${why}${state})`;
  });
  const more = orphans.length > 8 ? ` +${orphans.length - 8} more` : "";
  const ids = orphans.map((o) => o.terminal).join(" ");
  return [`! Orphan/leaked worker panes (${orphans.length}): ${items.join(", ")}${more} -> node ${closeScript} ${ids}`];
}
