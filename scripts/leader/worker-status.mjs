#!/usr/bin/env node
// Read-only: safe to run while the worker is busy.

import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { readAgyActivity } from "./agy-activity.mjs";
import { buildAgyWorkerStatus, findAgyJobForTerminal, probeAgyPane } from "./agy-liveness.mjs";
import { pendingAskOf } from "./ask-dialog.mjs";
import { headlessWorkerStatus, isHeadlessRound } from "./headless-dispatch.mjs";
import { defaultSessionsDir, effectiveRunState, findSessionFile, judgeLiveness, pidAlive, sessionActivityAt, START_GRACE_MS, UNDELIVERED_AFTER_MS, undeliveredWhy } from "./worker-liveness.mjs";
import { modelWarnings, resolveWorkerModel } from "./worker-model.mjs";
import { defaultAgyDataDir } from "./worker-resume.mjs";

const DEFAULT_RUNS_DIR = "E:/Work/.antifan-data/runtime/runs";
const DEFAULT_JOBS_ROOT = "E:/Work/scratch/leader";
const TAIL_BYTES = 1_000_000;
const TOOL_EVENT = "tool_execution_start";
// Same stale default as leader-job wait and wait-workers (--stale-min 90).
const STALE_MS = 90 * 60_000;
const SETTLED_STATES = new Set(["idle", "waiting_user", "ended"]);
/**
 * How long a worker the Manager just assigned still answers `starting` instead of NO_RUN_FILE: a new OMP
 * takes a few seconds to write its run file (7 s for a fresh terminal on 23/11), and a follow-up goes into
 * a terminal whose OMP is between turns. Past this window a missing file is the answer again.
 */
export const STARTING_WINDOW_MS = 90_000;

/** One transcript line -> its tool-call event, or null. The single parser for every transcript reader here. */
function toolEventOf(line) {
  if (!line.includes(TOOL_EVENT)) return null;
  let ev;
  try {
    ev = JSON.parse(line);
  } catch {
    return null;
  }
  if (ev.customType !== TOOL_EVENT || !ev.data) return null;
  return ev;
}

/** The newest `limit` tool calls in transcript `text`, oldest first. The first line of a tail read may be cut. */
export function recentToolCalls(text, limit) {
  const calls = [];
  for (const line of text.split("\n")) {
    const ev = toolEventOf(line);
    if (!ev) continue;
    calls.push({
      at: ev.data.startedAt ?? ev.timestamp ?? null,
      tool: ev.data.toolName ?? null,
      intent: ev.data.intent ?? ev.data.args?.intent ?? null,
    });
  }
  return calls.slice(-limit);
}

/** Tools whose call args carry a file path the worker edited (bash writes are not attributed). */
export const EDIT_TOOLS = new Set(["edit", "write", "ast_edit"]);

/**
 * The file paths this transcript shows the worker editing (edit/write/ast_edit calls with a path arg) at or after
 * `since` (epoch ms). Deduplicated, oldest first; the same single tool-event parser as recentToolCalls.
 */
export function transcriptEditPaths(text, since = 0) {
  const out = [];
  const seen = new Set();
  for (const line of text.split("\n")) {
    const ev = toolEventOf(line);
    if (!ev) continue;
    if (!EDIT_TOOLS.has(String(ev.data.toolName ?? "").toLowerCase())) continue;
    const at = Number(ev.data.startedAt ?? ev.timestamp ?? 0);
    if (!(at >= since)) continue;
    const p = ev.data.args?.path ?? ev.data.args?.file ?? null;
    if (typeof p !== "string" || !p.trim() || seen.has(p)) continue;
    seen.add(p);
    out.push(p);
  }
  return out;
}

/** The transcript text of a run's OMP session (null when it has none); shared by status and the file-overlap check. */
export function workerTranscriptText(run, sessionsDir = defaultSessionsDir(), maxBytes = TAIL_BYTES) {
  if (!run || run.unreadable) return null;
  const file = findSessionFile(sessionsDir, run);
  return file ? readTail(file, maxBytes) : null;
}

/**
 * Where the newest turn in transcript `text` stands, read back from its last message entry: the last assistant message
 * gives `{ turnEnded, stopReason }` (turnEnded false for "toolUse": a tool call or the next model call is under way;
 * true for "stop" or any other end: the OMP is idle, or parked on a background job), a newer user message gives
 * `{ turnEnded: false, stopReason: null }` (input arrived, no reply yet). Tool results and custom entries do not
 * decide. Null when the text shows no message, or its last assistant message carries no stopReason.
 */
export function lastTurnState(text) {
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"type":"message"')) continue;
    let ev;
    try {
      ev = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    const role = ev.type === "message" ? ev.message?.role : null;
    if (role === "user") return { turnEnded: false, stopReason: null };
    if (role !== "assistant") continue;
    const stopReason = ev.message.stopReason;
    return typeof stopReason === "string" ? { turnEnded: stopReason !== "toolUse", stopReason } : null;
  }
  return null;
}

/**
 * lastTurnState of a run's OMP session transcript tail. Null when the transcript cannot be found, read (it may be rotated
 * away between lookup and read) or shows no message: the turn fields are an extra and never fail the caller.
 */
export function workerTurnState(run, sessionsDir = defaultSessionsDir(), maxBytes = TAIL_BYTES) {
  try {
    const text = workerTranscriptText(run, sessionsDir, maxBytes);
    return text === null ? null : lastTurnState(text);
  } catch {
    return null;
  }
}

function readTail(file, bytes) {
  const size = fs.statSync(file).size;
  const start = Math.max(0, size - bytes);
  const buf = Buffer.alloc(size - start);
  const fd = fs.openSync(file, "r");
  try {
    fs.readSync(fd, buf, 0, buf.length, start);
  } finally {
    fs.closeSync(fd);
  }
  return buf.toString("utf8");
}

export function parseArgs(argv) {
  const out = {
    terminal: null,
    runDir: null,
    report: null,
    job: null,
    round: null,
    pid: null,
    dispatchedAt: 0,
    cli: null,
    tools: 5,
    runsDir: process.env.LEADER_RUNS_DIR || DEFAULT_RUNS_DIR,
    sessionsDir: defaultSessionsDir(),
    configDir: null,
    jobsRoot: process.env.LEADER_JOBS_ROOT || null,
    agyDataDir: process.env.AGY_DATA_DIR || null,
    jobMatch: null,
    since: null,
    minRunSeq: null,
    undeliveredMs: UNDELIVERED_AFTER_MS,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const nextVal = () => {
      if (i + 1 >= argv.length) throw new Error(`${a} needs a value`);
      return argv[++i];
    };
    if (a === "--terminal") out.terminal = nextVal();
    else if (a === "--run-dir") out.runDir = nextVal();
    else if (a === "--report") out.report = nextVal();
    else if (a === "--job") out.job = nextVal();
    else if (a === "--round") out.round = Number(nextVal());
    else if (a === "--tools") out.tools = Number(nextVal());
    else if (a === "--runs-dir") out.runsDir = nextVal();
    else if (a === "--sessions-dir") out.sessionsDir = nextVal();
    else if (a === "--config-dir") out.configDir = nextVal();
    else if (a === "--jobs-root") out.jobsRoot = nextVal();
    else if (a === "--agy-data-dir") out.agyDataDir = nextVal();
    else if (a === "--since") out.since = Number(nextVal());
    else if (a === "--min-run-seq") out.minRunSeq = Number(nextVal());
    else if (a === "--undelivered-sec") out.undeliveredMs = Number(nextVal()) * 1000;
    else throw new Error(`unknown argument: ${a}`);
  }
  if (out.round !== null && (!Number.isInteger(out.round) || out.round < 1)) throw new Error("--round must be an integer >= 1");
  if (out.job) {
    const jobsRoot = out.jobsRoot || DEFAULT_JOBS_ROOT;
    const jobDir = path.isAbsolute(out.job) ? out.job : path.join(jobsRoot, out.job);
    const job = JSON.parse(fs.readFileSync(path.join(jobDir, "job.json"), "utf8"));
    const rounds = Array.isArray(job?.rounds) ? job.rounds : [];
    const round = out.round !== null ? rounds.find((r) => r.n === out.round) : rounds.at(-1);
    if (!round) throw new Error(`round ${out.round ?? "latest"} not found in ${jobDir}`);
    if (isHeadlessRound(round)) {
      if (!out.runDir) out.runDir = round.headless.runDir;
      out.pid = round.headless.pid ?? null;
      if (!out.report) out.report = round.reportPath ?? null;
      out.dispatchedAt = typeof round.dispatchedAt === "number" ? round.dispatchedAt : 0;
      out.cli = round.worker?.cli ?? "omp";
      if (!out.terminal) out.terminal = round.worker?.terminal || path.basename(round.headless.runDir);
    } else {
      if (!out.terminal) out.terminal = round.worker?.terminal ?? null;
      if (!out.cli && round.worker?.cli) out.cli = round.worker.cli;
      out.jobMatch = { dir: jobDir.replace(/\\/g, "/"), job, round };
    }
  }
  // The run directory sits at <dataRoot>/runtime/runs and the Leader registry at <dataRoot>/config.
  if (!out.configDir) out.configDir = process.env.ANTIFAN_CONFIG_DIR || path.join(path.dirname(path.dirname(path.resolve(out.runsDir))), "config");
  if (out.runDir) {
    if (!out.terminal) out.terminal = path.basename(path.resolve(out.runDir));
  } else if (!out.terminal || !/^[A-Za-z0-9_-]+$/.test(out.terminal)) {
    throw new Error("--terminal <id> or --run-dir <dir> is required");
  }
  if (!Number.isInteger(out.tools) || out.tools < 1) throw new Error("--tools must be an integer >= 1");
  if ((out.since === null) !== (out.minRunSeq === null)) throw new Error("--since <writtenAtMs> and --min-run-seq <N> go together");
  if (out.since !== null && !(Number.isFinite(out.since) && out.since > 0)) throw new Error("--since must be the writtenAt epoch ms of the terminal.write");
  if (out.minRunSeq !== null && !(Number.isInteger(out.minRunSeq) && out.minRunSeq >= 1)) throw new Error("--min-run-seq must be an integer >= 1 (pre-write runSeq + 1)");
  if (!(out.undeliveredMs > 0)) throw new Error("--undelivered-sec must be > 0");
  return out;
}

/**
 * Is the OMP in this run alive, and is a run that has not settled still moving? `effective` is the run state
 * the Manager shows (`ended` once the OMP pid is gone or an idle run stopped heartbeating). A crashed or frozen
 * OMP is dead whatever its file still says; one that shut down cleanly (`ended` in the file) is not alive but
 * not dead either. A run that is not settled is also dead after STALE_MS of silence with no transcript write.
 * No hand-over time applies here, so `since` is 0.
 */
export function liveness(run, effective, sessionsDir, now, staleMs = STALE_MS) {
  if (effective.ompAlive === false) return { dead: run.state !== "ended", why: effective.why };
  if (SETTLED_STATES.has(run.state)) return { dead: false, why: null };
  return judgeLiveness(run, 0, {
    now,
    staleMs,
    graceMs: START_GRACE_MS,
    pidAlive: true,
    activityAt: () => sessionActivityAt(sessionsDir, run),
  });
}

/**
 * Did the input typed at `since` start a run? Only the run counter says so (lastEventAt also moves when the previous
 * turn closes). A run that started stays `started` even if the OMP died later: `dead` / `why` report the crash.
 */
function deliveryOf(run, effective, opts, now) {
  if (opts.since == null) return null;
  if (typeof run.runSeq === "number" && run.runSeq >= opts.minRunSeq) return { delivery: "started", deliveryWhy: null };
  if (effective.ompAlive === false) return { delivery: "not_running", deliveryWhy: effective.why };
  const why = undeliveredWhy(effective.state, false, opts.since, now, opts.undeliveredMs);
  return why ? { delivery: "not_started", deliveryWhy: why } : { delivery: "pending", deliveryWhy: null };
}

/**
 * When the Manager assigned this terminal to a Leader: `workers[<id>].assignedAt` in the Leader registry
 * (`<config>/leader-terminals.json`, the file fleet-watch reads). A worker that is not in the registry, or
 * whose record carries no usable stamp, has no such sign. Null when the registry cannot be read; the read
 * is retried because the Manager rewrites the file and Windows can refuse it for a moment.
 */
function readRegistrySafe(configDir) {
  if (!configDir) return null;
  const file = path.join(configDir, "leader-terminals.json");
  for (let attempt = 0; ; attempt++) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch (e) {
      if (attempt < 2 && ["EBUSY", "EPERM", "EACCES"].includes(e?.code)) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
        continue;
      }
      return null;
    }
  }
}

const sec = (ms, now) => (typeof ms === "number" ? Math.max(0, Math.round((now - ms) / 1000)) : null);

/**
 * Where each verdict comes from, one row per source actually read. A state without a row here was not observed:
 * `unknown`/`unverifiable` never become `running` by silence alone (Orca worker-show observation.agentWait, AK
 * observation.md), so the caller can see the difference between "quiet" and "nothing was read".
 */
export function ompEvidence(runsDir, terminal, run, { file, effective, live } = {}, now = Date.now()) {
  const rows = [
    { source: "run-file", value: run?.state ?? "unknown", detail: runsDir ? `${runsDir}/${terminal}.json` : null },
    { source: "process", value: run?.pid ? (pidAlive(run.pid) ? "alive" : "gone") : "unknown" },
    { source: "heartbeat", value: sec(run?.lastEventAt, now), unit: "secAgo" },
    { source: "transcript", value: file ? "found" : "missing" },
  ];
  if (effective?.state) rows.push({ source: "effective-state", value: effective.state });
  if (live?.dead) rows.push({ source: "stale", value: live.why ?? "silent past the stale threshold" });
  return rows;
}

/** The same table for an Agy worker, whose sources are registry, pane buffer, job round, hook and worktree mtime. */
export function agyEvidence({ registryState, assignedAt, jobMatch, hookActivity, paneInfo } = {}, out = {}, now = Date.now()) {
  const rows = [{ source: "registry", value: registryState ?? "unknown" }];
  if (typeof assignedAt === "number") rows.push({ source: "assignedAt", value: sec(assignedAt, now), unit: "secAgo" });
  rows.push({
    source: "pane",
    value: paneInfo ? (paneInfo.available === false ? `unavailable: ${paneInfo.reason ?? "no-bridge"}` : "read") : "unreadable",
    ...(typeof paneInfo?.bytes === "number" ? { detail: `${paneInfo.bytes} bytes` } : {}),
  });
  if (jobMatch) rows.push({ source: "job", value: `${jobMatch.job?.job ?? "job"} round ${jobMatch.round?.n ?? "?"}` });
  if (hookActivity) rows.push({ source: "hook", value: hookActivity.lastEvent ?? "activity" });
  if (typeof out.lastActivityAt === "number") rows.push({ source: out.source ?? "activity", value: sec(out.lastActivityAt, now), unit: "secAgo" });
  return rows;
}

export function assignedAtOf(configDir, terminal) {
  if (!configDir || !terminal) return null;
  const registry = readRegistrySafe(configDir);
  const record = registry && typeof registry === "object" && registry.workers ? registry.workers[terminal] : null;
  return record && typeof record.assignedAt === "number" && record.assignedAt > 0 ? record.assignedAt : null;
}

/** Resolve Agy worker context (registry record + matching job round) when no OMP run file exists. */
function resolveAgyContext(opts) {
  const env = opts.env ?? process.env;
  const registry = readRegistrySafe(opts.configDir);
  const hasWorkers = Boolean(registry && typeof registry.workers === "object" && registry.workers);
  const hasTerminals = Boolean(registry && Array.isArray(registry.terminals));
  const record = hasWorkers ? registry.workers[opts.terminal] ?? null : null;
  const inRegistry = Boolean(record) || (hasTerminals && registry.terminals.includes(opts.terminal));
  const registryState = !hasWorkers && !hasTerminals ? "unknown" : inRegistry ? "alive" : "gone";
  const assignedAt = record && typeof record.assignedAt === "number" && record.assignedAt > 0 ? record.assignedAt : null;

  const jobsRoot = opts.jobsRoot ?? env.LEADER_JOBS_ROOT ?? (opts.configDir === null ? null : DEFAULT_JOBS_ROOT);
  const jobMatch = opts.jobMatch ?? (jobsRoot ? findAgyJobForTerminal(opts.terminal, jobsRoot, env) : null);
  const hookActivity = readAgyActivity(opts.terminal, { runsDir: opts.runsDir, env });
  const isAgy = opts.cli === "agy" || record?.cli === "agy" || Boolean(jobMatch) || Boolean(hookActivity);
  if (!isAgy) return null;
  return { registryState, assignedAt, jobMatch, hookActivity };
}

/**
 * The answer for a terminal whose run file does not exist (yet): `starting` while the Manager's assignment
 * of that terminal is younger than STARTING_WINDOW_MS, null once the window passed or when no assignment
 * names the terminal, so a wrong terminal id still reads NO_RUN_FILE.
 */
export function startingOf(opts, now = Date.now()) {
  const assignedAt = assignedAtOf(opts.configDir, opts.terminal);
  if (assignedAt === null) return null;
  const age = now - assignedAt;
  if (age < 0 || age > STARTING_WINDOW_MS) return null;
  return {
    ok: true,
    terminal: opts.terminal,
    liveness: "live",
    state: "starting",
    next: "wait a few seconds for the agent to write its activity/run file",
    assignedAt,
    ageSec: Math.round(age / 1000),
    note: "assigned seconds ago and its OMP has not written a run file yet: it is starting, not gone",
  };
}

export function status(opts, now = Date.now()) {
  if (opts.runDir) return headlessWorkerStatus(opts, now);
  let run;
  try {
    run = JSON.parse(fs.readFileSync(path.join(opts.runsDir, `${opts.terminal}.json`), "utf8"));
  } catch (e) {
    if (e?.code === "ENOENT") {
      const agy = resolveAgyContext(opts);
      if (agy) {
        const env = opts.env ?? process.env;
        const out = buildAgyWorkerStatus({
          terminal: opts.terminal,
          registryState: agy.registryState,
          assignedAt: agy.assignedAt,
          jobMatch: agy.jobMatch,
          paneInfo: opts.paneInfo ?? null,
          agyDataDir: opts.agyDataDir || defaultAgyDataDir(env),
          runsDir: opts.runsDir,
          hookActivity: agy.hookActivity,
          now,
          idleThresholdMs: opts.idleThresholdMs,
          worktreeOpts: opts.worktreeOpts ?? {},
          env,
        });
        out.evidence = agyEvidence({ registryState: agy.registryState, assignedAt: agy.assignedAt, jobMatch: agy.jobMatch, hookActivity: agy.hookActivity, paneInfo: opts.paneInfo ?? null }, out, now);
        return { code: 0, out };
      }
      // Only an absent file can be "starting": a file that exists but cannot be read is a different fault.
      const starting = startingOf(opts, now);
      if (starting) return { code: 0, out: starting };
    }
    return { code: 4, out: { ok: false, reason: "NO_RUN_FILE", terminal: opts.terminal } };
  }
  const file = findSessionFile(opts.sessionsDir, run);
  const tail = file ? readTail(file, TAIL_BYTES) : null;
  const resolved = resolveWorkerModel({ run, sessionsDir: opts.sessionsDir, configFile: opts.configFile });
  const model = resolved.model;
  const warnings = modelWarnings(model);
  const effective = effectiveRunState(run, { now, pidAlive: pidAlive(run.pid) });
  const live = liveness(run, effective, opts.sessionsDir, now);
  const ompLiveness =
    effective.ompAlive === false || effective.state === "ended"
      ? "exited"
      : live.dead
        ? "unverifiable"
        : effective.ompAlive === true
          ? "live"
          : "unverifiable";
  const ompNext =
    ompLiveness === "exited"
      ? "worker exited: inspect report or recycle pane"
      : effective.state === "waiting_user"
        ? "answer the open ask dialog with terminal.write keys"
        : effective.state === "running"
          ? live.dead
            ? "worker silent past stale threshold: inspect output before closing"
            : "wait: worker is running"
          : "inspect report or send follow-up/close";
  return {
    code: 0,
    out: {
      terminal: opts.terminal,
      liveness: ompLiveness,
      state: effective.state ?? null,
      next: ompNext,
      rawState: run.state ?? null,
      ompAlive: effective.ompAlive,
      dead: live.dead,
      why: live.why,
      runSeq: run.runSeq ?? null,
      lastEventAt: run.lastEventAt ?? null,
      idleSec: typeof run.lastEventAt === "number" ? Math.max(0, Math.round((now - run.lastEventAt) / 1000)) : null,
      heartbeatAgeSec: typeof run.updatedAt === "number" ? Math.max(0, Math.round((now - run.updatedAt) / 1000)) : null,
      lastTool: run.lastTool ?? null,
      promptHead: run.promptHead ?? null,
      transcript: file ? path.basename(file) : null,
      evidence: ompEvidence(opts.runsDir, opts.terminal, run, { file, effective, live }, now),
      ...(model ? { model, modelSource: resolved.source } : {}),
      ...(warnings.length ? { warnings } : {}),
      ...(deliveryOf(run, effective, opts, now) ?? {}),
      ...(effective.state === "waiting_user" ? { ask: pendingAskOf(opts.sessionsDir, run) } : {}),
      toolCalls: tail === null ? [] : recentToolCalls(tail, opts.tools),
    },
  };
}

/** Async variant used by the CLI entrypoint so Agy workers can also probe live pane buffer via terminal.list. */
export async function statusAsync(opts, now = Date.now()) {
  if (opts.runDir) return headlessWorkerStatus(opts, now);
  const runFile = path.join(opts.runsDir, `${opts.terminal}.json`);
  if (!fs.existsSync(runFile)) {
    const agy = resolveAgyContext(opts);
    if (agy) {
      const env = opts.env ?? process.env;
      const paneInfo = opts.paneInfo ?? (await probeAgyPane(opts.terminal, { env, readPane: opts.readPane, timeoutMs: opts.paneTimeoutMs }));
      return status({ ...opts, paneInfo }, now);
    }
  }
  return status(opts, now);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  let opts = null;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (e) {
    process.stdout.write(`${JSON.stringify({ ok: false, reason: "USAGE", message: e.message })}\n`);
    process.exitCode = 2;
  }
  if (opts) {
    statusAsync(opts).then(
      ({ code, out }) => {
        process.stdout.write(`${JSON.stringify(out)}\n`);
        process.exitCode = code;
      },
      (e) => {
        process.stdout.write(`${JSON.stringify({ ok: false, reason: "ERROR", message: e?.message ?? String(e) })}\n`);
        process.exitCode = 1;
      },
    );
  }
}
