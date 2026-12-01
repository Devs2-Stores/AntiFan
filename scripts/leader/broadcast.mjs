// broadcast.mjs - multi-worker broadcast payloads, safe MCP send, and per-job logging for leader-job.mjs.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { McpStdio, scopeProblem } from "./close-worker.mjs";
import { defaultDirs, readRegistry } from "./fleet-watch.mjs";
import { defaultSessionsDir } from "./worker-liveness.mjs";
import { status as workerStatus } from "./worker-status.mjs";

export const BROADCAST_SCHEMA = "leader-broadcast/1";
export const LINE_MAX_CHARS = 8 * 1024;
// Keep in sync with src/main/tools/worker-terminal-input-gate.ts so --text never fails terminal.write message validation.
export const MESSAGE_CONTROL_CHARS = /[\x00-\x1f\x7f-\x9f\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/;
export const MESSAGE_PASSTHROUGH_SIGIL = /^\s*[!$&>/]/;

const TERMINAL_ID_RE = /^[A-Za-z0-9._-]+$/;
const fwd = (p) => String(p).replace(/\\/g, "/");

export class BroadcastError extends Error {
  constructor(code, message, extra) {
    super(message);
    this.code = code;
    this.extra = extra;
  }
}

/** Validate broadcast message text against terminal.write { message } rules. */
export function validateBroadcastText(rawText) {
  if (typeof rawText !== "string" || rawText.trim().length === 0) {
    throw new BroadcastError(2, 'broadcast needs --text "<one line>"');
  }
  if (rawText.length > LINE_MAX_CHARS || MESSAGE_CONTROL_CHARS.test(rawText)) {
    throw new BroadcastError(
      2,
      "broadcast --text must be one non-empty line of plain text of at most 8192 characters, with no line breaks, tabs or other control characters (put multi-line instructions in a file and reference its path)",
    );
  }
  if (MESSAGE_PASSTHROUGH_SIGIL.test(rawText)) {
    throw new BroadcastError(
      2,
      "broadcast --text cannot start with !, $, &, > or / (terminal.write message refuses shell/code/slash passthrough sigils)",
    );
  }
  return rawText.trim();
}

/** Resolve mutually exclusive filter flags (--all | --idle | --busy). Defaults to "all". */
export function resolveFilter({ all = false, idle = false, busy = false } = {}) {
  const count = [all, idle, busy].filter(Boolean).length;
  if (count > 1) {
    throw new BroadcastError(2, "pass at most one of --all, --idle, --busy");
  }
  return idle ? "idle" : busy ? "busy" : "all";
}

/**
 * Return the active worker(s) for a job: open rounds first, otherwise the latest round.
 * Replaced workers from earlier closed rounds are never returned.
 */
export function activeWorkersOfJob(job) {
  if (!Array.isArray(job?.rounds) || job.rounds.length === 0) return [];
  const validRounds = job.rounds.filter(
    (r) => typeof r?.worker?.terminal === "string" && TERMINAL_ID_RE.test(r.worker.terminal),
  );
  if (validRounds.length === 0) return [];
  const openRounds = validRounds.filter((r) => !r.settledAt && !r.deadAt);
  const candidates = openRounds.length > 0 ? openRounds : [validRounds.at(-1)];
  const byTerminal = new Map();
  for (const r of candidates) {
    const terminal = r.worker.terminal;
    const prev = byTerminal.get(terminal);
    if (!prev || r.n > prev.round) {
      byTerminal.set(terminal, {
        terminal,
        round: r.n,
        cli: r.worker?.cli === "agy" ? "agy" : "omp",
      });
    }
  }
  return [...byTerminal.values()];
}

/** Classify a worker terminal using existing worker-status/liveness data. */
export function inspectWorkerForBroadcast(terminal, cli, opts = {}, now = Date.now()) {
  if (cli === "agy") {
    const registry = opts.registry;
    const hasWorkers = Boolean(registry?.workers && typeof registry.workers === "object");
    const hasTerminals = Array.isArray(registry?.terminals);
    if (hasWorkers || hasTerminals) {
      const inWorkers = hasWorkers && Object.hasOwn(registry.workers, terminal);
      const inTerminals = hasTerminals && registry.terminals.includes(terminal);
      if (!inWorkers && !inTerminals) {
        return { alive: false, bucket: "dead", state: "ended", runSeq: null, why: "agy terminal is closed" };
      }
    }
    return {
      alive: true,
      bucket: "busy",
      state: "agy",
      runSeq: null,
      deferredReason: "agy worker has no OMP run file; cannot prove idle for terminal.write message",
    };
  }

  const res = workerStatus(
    {
      terminal,
      tools: 1,
      runsDir: opts.runsDir,
      sessionsDir: opts.sessionsDir,
      configDir: opts.configDir,
      ...(opts.configFile ? { configFile: opts.configFile } : {}),
    },
    now,
  );
  if (res.code !== 0) {
    return { alive: false, bucket: "dead", state: null, runSeq: null, why: res.out?.reason || "NO_RUN_FILE" };
  }
  const out = res.out;
  if (out.state === "starting") {
    return {
      alive: true,
      bucket: "busy",
      state: "starting",
      runSeq: null,
      deferredReason: "worker is still starting (no run file yet; wait for idle)",
    };
  }
  // Check !== false rather than === true because a run file without a pid but with fresh heartbeat reports ompAlive: null.
  if (out.state === "ended" || out.ompAlive === false || out.dead === true) {
    return {
      alive: false,
      bucket: "dead",
      state: out.state ?? "ended",
      runSeq: out.runSeq ?? null,
      why: out.why || "OMP is not alive",
    };
  }
  if (out.state === "idle") {
    return { alive: true, bucket: "idle", state: "idle", runSeq: out.runSeq ?? null };
  }
  if (out.state === "waiting_user") {
    return {
      alive: true,
      bucket: "busy",
      state: "waiting_user",
      runSeq: out.runSeq ?? null,
      deferredReason: "worker is waiting_user on an ask dialog (answer dialog first, do not force)",
    };
  }
  return {
    alive: true,
    bucket: "busy",
    state: out.state ?? "running",
    runSeq: out.runSeq ?? null,
    deferredReason: "worker is running (not forced; wait for idle then send)",
  };
}

/** Select live workers across open jobs and build ready/deferred terminal.write payloads. */
export function selectBroadcastTargets({
  jobs,
  explicitLeader = null,
  filter = "all",
  text,
  runsDir,
  sessionsDir,
  configDir,
  configFile = null,
  registry = null,
  now = Date.now(),
}) {
  const targetsByTerminal = new Map();
  const skipped = [];
  const sortedJobs = [...(Array.isArray(jobs) ? jobs : [])].sort((a, b) => fwd(a.dir).localeCompare(fwd(b.dir)));

  for (const { dir, job } of sortedJobs) {
    const jobDir = fwd(dir);
    if (job.state === "closed") {
      skipped.push({ job: job.job, jobDir, reason: "job is closed" });
      continue;
    }
    if (explicitLeader && job.leader?.terminal && job.leader.terminal !== explicitLeader) {
      skipped.push({
        job: job.job,
        jobDir,
        reason: `belongs to leader ${job.leader.terminal}, not ${explicitLeader}`,
      });
      continue;
    }
    const workers = activeWorkersOfJob(job);
    if (workers.length === 0) {
      skipped.push({ job: job.job, jobDir, reason: "no worker dispatched yet" });
      continue;
    }

    for (const { terminal, round, cli } of workers) {
      const info = inspectWorkerForBroadcast(
        terminal,
        cli,
        { runsDir, sessionsDir, configDir, configFile, registry },
        now,
      );
      if (!info.alive) {
        skipped.push({ job: job.job, jobDir, round, terminal, state: info.state, reason: info.why });
        continue;
      }
      if ((filter === "idle" && info.bucket !== "idle") || (filter === "busy" && info.bucket !== "busy")) {
        skipped.push({
          job: job.job,
          jobDir,
          round,
          terminal,
          state: info.state,
          reason: `filtered out by --${filter} (state ${info.state})`,
        });
        continue;
      }

      const existing = targetsByTerminal.get(terminal);
      if (existing) {
        if (!existing.jobs.some((j) => j.jobDir === jobDir && j.round === round)) {
          existing.jobs.push({ job: job.job, jobDir, round });
        }
        continue;
      }

      targetsByTerminal.set(terminal, {
        terminal,
        cli,
        job: job.job,
        jobDir,
        round,
        jobs: [{ job: job.job, jobDir, round }],
        workerState: info.state,
        preRunSeq: info.runSeq,
        deferred: info.bucket !== "idle",
        ...(info.deferredReason ? { deferredReason: info.deferredReason } : {}),
        status: info.bucket === "idle" ? "ready" : "deferred",
        tool: "terminal.write",
        payload: { sessionId: terminal, message: text },
        sent: false,
      });
    }
  }

  return { targets: [...targetsByTerminal.values()], skipped };
}

/** Verify --send is invoked from the matching marked Leader terminal. */
export function checkSendScope({ leader, configDir, env = process.env, registry = readRegistry(configDir) }) {
  if (!leader) {
    throw new BroadcastError(
      2,
      "--send requires a Leader terminal (set ANTIFAN_TERMINAL_SESSION_ID or pass --leader matching it)",
    );
  }
  const problem = scopeProblem({ leader }, env, registry);
  if (problem) {
    throw new BroadcastError(4, problem, {
      next: "Run broadcast --send from the Leader's own terminal without overriding --leader, or omit --send to print terminal.write payloads only.",
    });
  }
  return registry;
}

/** Send ready targets over McpStdio (or test sendMessage) without ever forcing deferred panes. */
export async function sendBroadcastTargets(targets, { leader, registry, mcp = null, sendMessage = null }) {
  const leaders = Array.isArray(registry?.leaders) ? registry.leaders : [];
  for (const target of targets) {
    if (target.status !== "ready") continue;
    const isLeader = target.terminal === leader || leaders.includes(target.terminal);
    const owner = registry?.workers?.[target.terminal]?.leaderId;
    if (isLeader || owner !== leader) {
      target.status = "failed";
      target.sent = false;
      target.error = {
        code: "NOT_YOUR_WORKER",
        message: `${target.terminal} is not registered as a worker of ${leader}`,
      };
    }
  }

  const toSend = targets.filter((t) => t.status === "ready");
  if (toSend.length === 0) return targets;

  let client = mcp;
  let ownClient = false;
  let callSend;
  if (typeof sendMessage === "function") {
    callSend = sendMessage;
  } else {
    if (!client) {
      client = new McpStdio();
      ownClient = true;
      try {
        await client.start();
      } catch (e) {
        client.stop();
        throw new BroadcastError(2, `cannot start the AntiFan MCP proxy: ${e.message}`, {
          next: "Run broadcast without --send to print terminal.write payloads, or ensure AntiFan Desktop is running.",
        });
      }
    }
    callSend = (payload) => client.call("terminal.write", payload);
  }

  try {
    for (const target of toSend) {
      try {
        const res = await callSend(target.payload, target);
        if (res && res.written === false) {
          target.status = "failed";
          target.sent = false;
          target.written = false;
          target.error = {
            code: "NOT_WRITTEN",
            message: String(res.message ?? "terminal.write returned written:false").slice(0, 300),
          };
        } else {
          target.status = "sent";
          target.sent = true;
          target.written = true;
          target.writtenAt = typeof res?.writtenAt === "number" ? res.writtenAt : null;
          target.delivery = typeof res?.delivery === "string" ? res.delivery : null;
        }
      } catch (e) {
        if (e?.code === "TERMINAL_BUSY") {
          target.status = "deferred";
          target.deferred = true;
          target.deferredReason = `TERMINAL_BUSY: ${String(e.message ?? e).slice(0, 200)}`;
          target.sent = false;
        } else {
          target.status = "failed";
          target.sent = false;
          target.error = {
            code: String(e?.code ?? "ERROR"),
            message: String(e?.message ?? e).slice(0, 300),
          };
        }
      }
    }
  } finally {
    if (ownClient) client.stop();
  }

  return targets;
}

/** Append one JSONL record per matched job to <jobDir>/broadcasts.jsonl. */
export function appendBroadcastLogs(targets, meta) {
  const writtenFiles = new Set();
  for (const target of targets) {
    const targetLogs = [];
    for (const j of target.jobs) {
      const file = path.join(j.jobDir, "broadcasts.jsonl");
      const record = {
        schema: BROADCAST_SCHEMA,
        id: meta.id,
        at: meta.at,
        leader: meta.leader,
        job: j.job,
        round: j.round,
        worker: target.terminal,
        cli: target.cli,
        filter: meta.filter,
        workerState: target.workerState,
        mode: meta.mode,
        status: target.status,
        deferred: target.deferred,
        deferredReason: target.deferredReason ?? null,
        text: meta.text,
        tool: target.tool,
        payload: target.payload,
        sent: target.sent,
        ...(target.preRunSeq != null ? { preRunSeq: target.preRunSeq } : {}),
        ...(target.written !== undefined ? { written: target.written } : {}),
        ...(target.writtenAt != null ? { writtenAt: target.writtenAt } : {}),
        ...(target.delivery != null ? { delivery: target.delivery } : {}),
        ...(target.error ? { error: target.error } : {}),
      };
      fs.appendFileSync(file, `${JSON.stringify(record)}\n`, "utf8");
      const fwdFile = fwd(file);
      writtenFiles.add(fwdFile);
      targetLogs.push(fwdFile);
    }
    target.logFiles = targetLogs;
  }
  return [...writtenFiles];
}

/** Orchestrate validation, target selection, optional MCP send, and broadcasts.jsonl logging. */
export async function runBroadcast(opts, deps = {}) {
  const cleanText = validateBroadcastText(opts.text);
  const filter = resolveFilter({ all: opts.all, idle: opts.idle, busy: opts.busy });
  const now = opts.now ?? Date.now();
  const env = opts.env ?? process.env;
  const dirs = defaultDirs(env);
  const runsDir = opts.runsDir || dirs.runsDir;
  const sessionsDir = opts.sessionsDir || defaultSessionsDir();
  const configDir = opts.configDir || dirs.configDir;
  const configFile = opts.configFile || env.OMP_CONFIG_FILE || null;
  const registry = deps.registry !== undefined ? deps.registry : readRegistry(configDir);

  if (opts.send) {
    checkSendScope({ leader: opts.leader, configDir, env, registry });
  }

  const { targets, skipped } = selectBroadcastTargets({
    jobs: opts.jobs,
    explicitLeader: opts.explicitLeader ?? null,
    filter,
    text: cleanText,
    runsDir,
    sessionsDir,
    configDir,
    configFile,
    registry,
    now,
  });

  const stamp = new Date(now).toISOString().replace(/\D/g, "").slice(0, 14);
  const id = `bc-${stamp}-${crypto.randomBytes(4).toString("hex")}`;
  const mode = opts.send ? "send" : "plan";

  if (opts.send) {
    await sendBroadcastTargets(targets, {
      leader: opts.leader,
      registry,
      mcp: deps.mcp ?? null,
      sendMessage: deps.sendMessage ?? null,
    });
  }

  const logFiles = appendBroadcastLogs(targets, {
    id,
    at: now,
    leader: opts.leader ?? null,
    filter,
    mode,
    text: cleanText,
  });

  const ready = targets.filter((t) => t.status === "ready").length;
  const sent = targets.filter((t) => t.status === "sent").length;
  const deferred = targets.filter((t) => t.status === "deferred").length;
  const failed = targets.filter((t) => t.status === "failed").length;
  const total = targets.length;
  const exitCode = failed > 0 ? 1 : 0;

  let note;
  if (total === 0) {
    note = "no matching live workers found";
  } else if (mode === "plan") {
    note =
      "plan only: pass ready payloads to terminal.write (or re-run with --send from the Leader's own terminal); deferred panes are running/waiting_user and are never forced";
  } else {
    note = `send complete: ${sent} sent, ${deferred} deferred, ${failed} failed`;
  }

  return {
    exitCode,
    ok: failed === 0,
    id,
    at: now,
    leader: opts.leader ?? null,
    filter,
    mode,
    text: cleanText,
    total,
    ready,
    sent,
    deferred,
    failed,
    targets,
    skipped,
    logFiles,
    note,
  };
}
