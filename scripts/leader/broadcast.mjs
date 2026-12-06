// broadcast.mjs - multi-worker broadcast payloads, Orca CLI send, and per-job logging for leader-job.mjs.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { defaultRunOrca, extractOrcaErrorCode, parseJsonSafe, scopeProblem } from "./close-worker.mjs";
import { defaultDirs, readRegistry } from "./fleet-watch.mjs";
import { defaultSessionsDir } from "./worker-liveness.mjs";
import { status as workerStatus } from "./worker-status.mjs";

export const BROADCAST_SCHEMA = "leader-broadcast/1";
export const BROADCAST_QUEUE_SCHEMA = "leader-broadcast-queue/1";
export const LINE_MAX_CHARS = 8 * 1024;
const RENAME_RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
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

const ORCA_FROM_HANDLE_RE = /^(?:orca_session_id:|bot:|term_|dispatch:|run:|structworker_)/i;

export function isOrcaFromHandle(value) {
  return typeof value === "string" && ORCA_FROM_HANDLE_RE.test(value.trim());
}

/** Build a sender that delivers broadcast payloads via `orca` CLI (never retired MCP `terminal.write`). */
export function createOrcaBroadcastSender({
  runOrca = defaultRunOrca,
  orcaBin = process.env.ORCA_CLI_BIN || "orca",
  from = null,
  subject = "Leader broadcast",
  timeoutMs = 30_000,
  env = process.env,
} = {}) {
  const validFrom = isOrcaFromHandle(from) ? from.trim() : null;
  return async (payload, target = null) => {
    const rawId = String(payload?.sessionId ?? "").trim();
    const isDispatch = Boolean(target?.dispatchId) || /^(?:dispatch:|ctx_|run:|bot:|@)/i.test(rawId);
    const args = isDispatch
      ? (() => {
          const toTarget = target?.dispatchId
            ? `dispatch:${String(target.dispatchId).replace(/^dispatch:/i, "")}`
            : /^ctx_/i.test(rawId)
              ? `dispatch:${rawId}`
              : rawId;
          return [
            "orchestration",
            "send",
            "--to",
            toTarget,
            "--subject",
            subject,
            "--body",
            payload.message,
            ...(validFrom ? ["--from", validFrom] : []),
            "--json",
          ];
        })()
      : ["terminal", "send", "--terminal", rawId, "--text", payload.message, "--enter", "--json"];

    const res = await runOrca(args, { bin: orcaBin, timeoutMs, env });
    if (res.error?.code === "ENOENT") {
      throw Object.assign(new Error(`orca CLI not found (${orcaBin}): ${res.error.message}`), {
        code: "ORCA_UNAVAILABLE",
      });
    }
    const parsed = parseJsonSafe(res.stdout);
    const combined = `${res.stderr ?? ""}\n${res.stdout ?? ""}\n${res.error?.message ?? ""}`.trim();
    if (res.code === 0 && parsed?.ok !== false) {
      const delivery =
        typeof parsed?.result?.delivery === "string"
          ? parsed.result.delivery
          : typeof parsed?.delivery === "string"
            ? parsed.delivery
            : "orca-cli";
      return { written: true, writtenAt: Date.now(), delivery };
    }
    if (/\bTERMINAL_BUSY\b/i.test(combined) || parsed?.error?.code === "TERMINAL_BUSY" || parsed?.code === "TERMINAL_BUSY") {
      throw Object.assign(new Error((parsed?.error?.message ?? parsed?.message ?? combined).slice(0, 300)), {
        code: "TERMINAL_BUSY",
      });
    }
    const code = extractOrcaErrorCode(parsed, combined, "ORCA_SEND_FAILED");
    const msg = parsed?.error?.message ?? parsed?.message ?? (combined || `orca send exited ${res.code}`);
    throw Object.assign(new Error(String(msg).slice(0, 300)), { code });
  };
}

/** Send ready targets via Orca CLI (or injected sendMessage/mcp seam) without ever forcing deferred panes. */
export async function sendBroadcastTargets(
  targets,
  { leader, registry, mcp = null, sendMessage = null, runOrca = null, orcaBin = null, env = process.env },
) {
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

  let callSend;
  if (typeof sendMessage === "function") {
    callSend = sendMessage;
  } else if (mcp) {
    callSend = (payload) => mcp.call("terminal.write", payload);
  } else {
    callSend = createOrcaBroadcastSender({
      runOrca: runOrca ?? defaultRunOrca,
      orcaBin: orcaBin ?? env.ORCA_CLI_BIN ?? "orca",
      from: isOrcaFromHandle(leader) ? leader : null,
      env,
    });
  }

  for (const target of toSend) {
    try {
      const res = await callSend(target.payload, target);
      if (res && res.written === false) {
        target.status = "failed";
        target.sent = false;
        target.written = false;
        target.error = {
          code: "NOT_WRITTEN",
          message: String(res.message ?? "send returned written:false").slice(0, 300),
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

export const queueFileOf = (jobDir) => path.join(jobDir, "broadcast-queue.jsonl");

/** Read queued broadcast records from `<jobDir>/broadcast-queue.jsonl` (missing or corrupt lines skipped). */
export function readBroadcastQueue(jobDir) {
  const file = queueFileOf(jobDir);
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const items = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const rec = JSON.parse(line);
      if (rec && typeof rec === "object" && typeof rec.worker === "string" && typeof rec.text === "string") {
        items.push(rec);
      }
    } catch {
      // skip malformed line
    }
  }
  return items;
}

/** Atomically rewrite `<jobDir>/broadcast-queue.jsonl` (deletes the file when `records` is empty). */
export function writeBroadcastQueueAtomic(jobDir, records) {
  const file = queueFileOf(jobDir);
  if (!records || records.length === 0) {
    try {
      fs.rmSync(file, { force: true });
    } catch {}
    return;
  }
  fs.mkdirSync(jobDir, { recursive: true });
  const tmp = path.join(jobDir, `.broadcast-queue.jsonl.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`);
  fs.writeFileSync(tmp, `${records.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
  const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (e) {
      if (attempt >= 8 || !RENAME_RETRY_CODES.has(e.code)) {
        try {
          fs.rmSync(tmp, { force: true });
        } catch {}
        throw e;
      }
      Atomics.wait(sleepBuf, 0, 0, 25 * (attempt + 1));
    }
  }
}

/** Persist deferred targets to `<jobDir>/broadcast-queue.jsonl` so busy workers can be flushed once idle. */
export function enqueueDeferredBroadcasts(targets, meta) {
  const writtenFiles = new Set();
  for (const target of targets) {
    if (target.status !== "deferred") continue;
    const targetQueueFiles = [];
    for (const j of target.jobs) {
      const file = queueFileOf(j.jobDir);
      const record = {
        schema: BROADCAST_QUEUE_SCHEMA,
        id: meta.id,
        at: meta.at,
        leader: meta.leader,
        job: j.job,
        round: j.round,
        worker: target.terminal,
        cli: target.cli,
        text: meta.text,
        reason: target.deferredReason ?? "worker is running (not forced; wait for idle then send)",
      };
      fs.appendFileSync(file, `${JSON.stringify(record)}\n`, "utf8");
      const fwdFile = fwd(file);
      writtenFiles.add(fwdFile);
      targetQueueFiles.push(fwdFile);
    }
    target.queued = true;
    target.queueFiles = targetQueueFiles;
  }
  return [...writtenFiles];
}

/** Orchestrate validation, target selection, optional MCP send, queue persistence for busy workers, and broadcasts.jsonl logging. */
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

  let queueFiles = [];
  if (opts.send) {
    await sendBroadcastTargets(targets, {
      leader: opts.leader,
      registry,
      mcp: deps.mcp ?? null,
      sendMessage: deps.sendMessage ?? null,
      runOrca: deps.runOrca ?? null,
      orcaBin: deps.orcaBin ?? null,
      env,
    });
    queueFiles = enqueueDeferredBroadcasts(targets, {
      id,
      at: now,
      leader: opts.leader ?? null,
      text: cleanText,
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
  const queued = targets.filter((t) => t.queued === true).length;
  const failed = targets.filter((t) => t.status === "failed").length;
  const total = targets.length;
  const exitCode = failed > 0 ? 1 : 0;

  let note;
  if (total === 0) {
    note = "no matching live workers found";
  } else if (mode === "plan") {
    note =
      "plan only: pass ready payloads to terminal.write (or re-run with --send from the Leader's own terminal); deferred panes are running/waiting_user and are never forced";
  } else if (queued > 0) {
    note = `send complete: ${sent} sent, ${deferred} deferred (${queued} queued in broadcast-queue.jsonl; run broadcast --flush --send when idle), ${failed} failed`;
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
    queued,
    failed,
    targets,
    skipped,
    logFiles,
    queueFiles,
    note,
  };
}

/** Read-only view of queued broadcasts across jobs, classified by each worker's current liveness/state. */
export function runBroadcastPending(opts, deps = {}) {
  const now = opts.now ?? Date.now();
  const env = opts.env ?? process.env;
  const dirs = defaultDirs(env);
  const runsDir = opts.runsDir || dirs.runsDir;
  const sessionsDir = opts.sessionsDir || defaultSessionsDir();
  const configDir = opts.configDir || dirs.configDir;
  const configFile = opts.configFile || env.OMP_CONFIG_FILE || null;
  const registry = deps.registry !== undefined ? deps.registry : readRegistry(configDir);
  const explicitLeader = opts.explicitLeader ?? null;

  const sortedJobs = [...(Array.isArray(opts.jobs) ? opts.jobs : [])].sort((a, b) => fwd(a.dir).localeCompare(fwd(b.dir)));
  const items = [];
  const queueFiles = new Set();

  for (const { dir, job } of sortedJobs) {
    if (explicitLeader && job.leader?.terminal && job.leader.terminal !== explicitLeader) continue;
    const queued = readBroadcastQueue(dir);
    if (queued.length === 0) continue;
    const jobDir = fwd(dir);
    const qFile = fwd(queueFileOf(dir));
    queueFiles.add(qFile);
    for (const rec of queued) {
      let status;
      let workerState = null;
      let reason = rec.reason ?? null;
      if (job.state === "closed") {
        status = "dropped";
        workerState = "closed";
        reason = "job is closed";
      } else {
        const info = inspectWorkerForBroadcast(
          rec.worker,
          rec.cli === "agy" ? "agy" : "omp",
          { runsDir, sessionsDir, configDir, configFile, registry },
          now,
        );
        workerState = info.state;
        if (!info.alive) {
          status = "dropped";
          reason = info.why;
        } else if (info.bucket === "idle") {
          status = "ready";
          reason = null;
        } else {
          status = "deferred";
          reason = info.deferredReason ?? "worker is still busy";
        }
      }
      items.push({
        id: rec.id ?? null,
        at: rec.at ?? null,
        job: job.job,
        jobDir,
        round: rec.round ?? null,
        terminal: rec.worker,
        cli: rec.cli === "agy" ? "agy" : "omp",
        text: rec.text,
        workerState,
        status,
        ...(reason ? { reason } : {}),
        queueFile: qFile,
      });
    }
  }

  const ready = items.filter((i) => i.status === "ready").length;
  const deferred = items.filter((i) => i.status === "deferred").length;
  const dropped = items.filter((i) => i.status === "dropped").length;
  const total = items.length;
  const note =
    total === 0
      ? "no queued broadcasts pending"
      : `${total} queued broadcast(s): ${ready} ready to flush, ${deferred} still busy, ${dropped} dead/closed`;

  return {
    exitCode: 0,
    ok: true,
    at: now,
    leader: opts.leader ?? null,
    mode: "pending",
    total,
    ready,
    deferred,
    dropped,
    items,
    queueFiles: [...queueFiles],
    note,
  };
}

/**
 * Flush queued broadcasts from `<jobDir>/broadcast-queue.jsonl`.
 * Plan mode prints ready payloads without touching queue files; `--send` delivers at most one FIFO
 * queued message per idle terminal, removes sent/dropped entries atomically, and logs deliveries.
 */
export async function runBroadcastFlush(opts, deps = {}) {
  const now = opts.now ?? Date.now();
  const env = opts.env ?? process.env;
  const dirs = defaultDirs(env);
  const runsDir = opts.runsDir || dirs.runsDir;
  const sessionsDir = opts.sessionsDir || defaultSessionsDir();
  const configDir = opts.configDir || dirs.configDir;
  const configFile = opts.configFile || env.OMP_CONFIG_FILE || null;
  const registry = deps.registry !== undefined ? deps.registry : readRegistry(configDir);
  const explicitLeader = opts.explicitLeader ?? null;

  if (opts.send) {
    checkSendScope({ leader: opts.leader, configDir, env, registry });
  }

  const sortedJobs = [...(Array.isArray(opts.jobs) ? opts.jobs : [])].sort((a, b) => fwd(a.dir).localeCompare(fwd(b.dir)));
  const stamp = new Date(now).toISOString().replace(/\D/g, "").slice(0, 14);
  const flushId = `bc-flush-${stamp}-${crypto.randomBytes(4).toString("hex")}`;
  const mode = opts.send ? "flush-send" : "flush-plan";

  const jobQueues = [];
  for (const { dir, job } of sortedJobs) {
    if (explicitLeader && job.leader?.terminal && job.leader.terminal !== explicitLeader) continue;
    const records = readBroadcastQueue(dir);
    if (records.length === 0) continue;
    jobQueues.push({ dir, jobDir: fwd(dir), job, records });
  }

  // Group identical queued broadcast deliveries across jobs sharing a terminal (FIFO by original timestamp).
  const grouped = new Map();
  const orderedGroups = [];
  for (const jq of jobQueues) {
    for (let idx = 0; idx < jq.records.length; idx++) {
      const rec = jq.records[idx];
      const dedupKey = rec.id ? `${rec.worker}::${rec.id}` : `${rec.worker}::${jq.jobDir}::${idx}`;
      let g = grouped.get(dedupKey);
      if (!g) {
        g = {
          queuedId: rec.id ?? null,
          queuedAt: rec.at ?? 0,
          terminal: rec.worker,
          cli: rec.cli === "agy" ? "agy" : "omp",
          text: rec.text,
          entries: [],
        };
        grouped.set(dedupKey, g);
        orderedGroups.push(g);
      }
      g.entries.push({ jq, idx, rec });
    }
  }
  orderedGroups.sort((a, b) => a.queuedAt - b.queuedAt);

  const infoCache = new Map();
  const inspectCached = (terminal, cli) => {
    const key = `${cli}:${terminal}`;
    if (!infoCache.has(key)) {
      infoCache.set(
        key,
        inspectWorkerForBroadcast(terminal, cli, { runsDir, sessionsDir, configDir, configFile, registry }, now),
      );
    }
    return infoCache.get(key);
  };

  const claimedIdleTerminals = new Set();
  const targets = [];
  for (const g of orderedGroups) {
    const openEntries = g.entries.filter((e) => e.jq.job.state !== "closed");
    const jobsList = g.entries.map((e) => ({ job: e.jq.job.job, jobDir: e.jq.jobDir, round: e.rec.round ?? null }));
    if (openEntries.length === 0) {
      targets.push({
        terminal: g.terminal,
        cli: g.cli,
        queuedId: g.queuedId,
        text: g.text,
        job: jobsList[0].job,
        jobDir: jobsList[0].jobDir,
        round: jobsList[0].round,
        jobs: jobsList,
        workerState: "closed",
        deferred: false,
        status: "dropped",
        dropReason: "job is closed",
        tool: "terminal.write",
        payload: { sessionId: g.terminal, message: g.text },
        sent: false,
        _entries: g.entries,
      });
      continue;
    }
    const info = inspectCached(g.terminal, g.cli);
    if (!info.alive) {
      targets.push({
        terminal: g.terminal,
        cli: g.cli,
        queuedId: g.queuedId,
        text: g.text,
        job: jobsList[0].job,
        jobDir: jobsList[0].jobDir,
        round: jobsList[0].round,
        jobs: jobsList,
        workerState: info.state,
        deferred: false,
        status: "dropped",
        dropReason: info.why,
        tool: "terminal.write",
        payload: { sessionId: g.terminal, message: g.text },
        sent: false,
        _entries: g.entries,
      });
      continue;
    }
    if (info.bucket !== "idle") {
      targets.push({
        terminal: g.terminal,
        cli: g.cli,
        queuedId: g.queuedId,
        text: g.text,
        job: jobsList[0].job,
        jobDir: jobsList[0].jobDir,
        round: jobsList[0].round,
        jobs: jobsList,
        workerState: info.state,
        preRunSeq: info.runSeq,
        deferred: true,
        deferredReason: info.deferredReason ?? "worker is still busy",
        status: "deferred",
        tool: "terminal.write",
        payload: { sessionId: g.terminal, message: g.text },
        sent: false,
        _entries: g.entries,
      });
      continue;
    }
    if (claimedIdleTerminals.has(g.terminal)) {
      targets.push({
        terminal: g.terminal,
        cli: g.cli,
        queuedId: g.queuedId,
        text: g.text,
        job: jobsList[0].job,
        jobDir: jobsList[0].jobDir,
        round: jobsList[0].round,
        jobs: jobsList,
        workerState: info.state,
        preRunSeq: info.runSeq,
        deferred: true,
        deferredReason: "earlier queued message selected for this worker; flush again when idle",
        status: "deferred",
        tool: "terminal.write",
        payload: { sessionId: g.terminal, message: g.text },
        sent: false,
        _entries: g.entries,
      });
      continue;
    }
    claimedIdleTerminals.add(g.terminal);
    targets.push({
      terminal: g.terminal,
      cli: g.cli,
      queuedId: g.queuedId,
      text: g.text,
      job: jobsList[0].job,
      jobDir: jobsList[0].jobDir,
      round: jobsList[0].round,
      jobs: jobsList,
      workerState: info.state,
      preRunSeq: info.runSeq,
      deferred: false,
      status: "ready",
      tool: "terminal.write",
      payload: { sessionId: g.terminal, message: g.text },
      sent: false,
      _entries: g.entries,
    });
  }

  if (opts.send) {
    await sendBroadcastTargets(targets, {
      leader: opts.leader,
      registry,
      mcp: deps.mcp ?? null,
      sendMessage: deps.sendMessage ?? null,
      runOrca: deps.runOrca ?? null,
      orcaBin: deps.orcaBin ?? null,
      env,
    });
  }

  const removeSetByDir = new Map();
  const logFiles = new Set();
  if (opts.send) {
    for (const t of targets) {
      if (t.status === "sent" || t.status === "dropped") {
        for (const e of t._entries) {
          let set = removeSetByDir.get(e.jq.dir);
          if (!set) {
            set = new Set();
            removeSetByDir.set(e.jq.dir, set);
          }
          set.add(e.idx);
        }
      }
      if (t.status === "sent") {
        for (const j of t.jobs) {
          const file = path.join(j.jobDir, "broadcasts.jsonl");
          const record = {
            schema: BROADCAST_SCHEMA,
            id: flushId,
            flushedFrom: t.queuedId,
            at: now,
            leader: opts.leader ?? null,
            job: j.job,
            round: j.round,
            worker: t.terminal,
            cli: t.cli,
            filter: "flush",
            workerState: t.workerState,
            mode,
            status: t.status,
            deferred: false,
            deferredReason: null,
            text: t.text,
            tool: t.tool,
            payload: t.payload,
            sent: true,
            ...(t.preRunSeq != null ? { preRunSeq: t.preRunSeq } : {}),
            ...(t.written !== undefined ? { written: t.written } : {}),
            ...(t.writtenAt != null ? { writtenAt: t.writtenAt } : {}),
            ...(t.delivery != null ? { delivery: t.delivery } : {}),
          };
          fs.appendFileSync(file, `${JSON.stringify(record)}\n`, "utf8");
          logFiles.add(fwd(file));
        }
      }
    }
    for (const jq of jobQueues) {
      const removed = removeSetByDir.get(jq.dir);
      if (!removed || removed.size === 0) continue;
      const kept = jq.records.filter((_, i) => !removed.has(i));
      writeBroadcastQueueAtomic(jq.dir, kept);
    }
  }

  const cleanTargets = targets.map(({ _entries, ...rest }) => rest);
  const queueFiles = jobQueues.map((jq) => fwd(queueFileOf(jq.dir)));
  const ready = cleanTargets.filter((t) => t.status === "ready").length;
  const sent = cleanTargets.filter((t) => t.status === "sent").length;
  const deferred = cleanTargets.filter((t) => t.status === "deferred").length;
  const dropped = cleanTargets.filter((t) => t.status === "dropped").length;
  const failed = cleanTargets.filter((t) => t.status === "failed").length;
  const total = cleanTargets.length;
  const exitCode = failed > 0 ? 1 : 0;

  let note;
  if (total === 0) {
    note = "no queued broadcasts to flush";
  } else if (mode === "flush-plan") {
    note = `flush plan: ${ready} ready, ${deferred} still busy, ${dropped} dead/closed (re-run with --flush --send from the Leader's own terminal to deliver)`;
  } else {
    note = `flush complete: ${sent} sent, ${deferred} still queued, ${dropped} dropped, ${failed} failed`;
  }

  return {
    exitCode,
    ok: failed === 0,
    id: flushId,
    at: now,
    leader: opts.leader ?? null,
    mode,
    total,
    ready,
    sent,
    deferred,
    dropped,
    failed,
    targets: cleanTargets,
    queueFiles,
    logFiles: [...logFiles],
    note,
  };
}
