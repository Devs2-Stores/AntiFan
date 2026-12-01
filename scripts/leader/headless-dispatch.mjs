// headless-dispatch.mjs - headless ACP worker dispatch, status, liveness and stop control for Leader.
// Shared contract with acp-worker.mjs:
//   node scripts/leader/acp-worker.mjs --cli omp|agy --cwd DIR --prompt-file FILE --run-dir DIR [--model M] [--effort E] [--env K=V]...
//   <run-dir>/acp-worker.json: { pid, agentPid, cli, state, startedAt, updatedAt, endedAt?, stopReason?, sessionId?, error? }
//   <run-dir>/transcript.jsonl: one { at, update } line per ACP session/update
//   <run-dir>/stop: stop signal file written by Leader close/stop

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { FALLBACK_TICK_MS } from "./event-wait.mjs";
import { reportHeadOf } from "./report-head.mjs";
import { pidAlive, START_GRACE_MS } from "./worker-liveness.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TAIL_BYTES = 1_000_000;
const STALE_MS = 90 * 60_000;
const READ_RETRY_DELAY_MS = 40;
const WATCH_COALESCE_MS = 100;

export const ACP_WORKER_FILE = "acp-worker.json";
export const ACP_TRANSCRIPT_FILE = "transcript.jsonl";
export const ACP_STOP_FILE = "stop";
export const ACP_ACTIVE_STATES = new Set(["starting", "running"]);
export const ACP_TERMINAL_STATES = new Set(["done", "failed", "stopped"]);

export const fwd = (p) => String(p).replace(/\\/g, "/");

/** Never launch omp.exe as Node when this script is invoked inside OMP's own binary. */
export function nodeBinary(execPath = process.execPath) {
  return /^node(\.exe)?$/i.test(path.basename(execPath)) ? execPath : "node";
}

export function acpWorkerScript(env = process.env) {
  return env.LEADER_ACP_WORKER_SCRIPT?.trim() || path.join(HERE, "acp-worker.mjs");
}

export function roundRunDir(jobDir, roundNum) {
  return fwd(path.join(jobDir, `r${roundNum}`));
}

export function isHeadlessRound(round) {
  return Boolean(round && typeof round === "object" && round.headless && typeof round.headless.runDir === "string" && round.headless.runDir.length > 0);
}

export function toEpochMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function pauseSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Read `<run-dir>/acp-worker.json` with short retries for transient Windows atomic-rename locks.
 * Returns null on ENOENT, `{ unreadable: true, error }` on parse/read errors, else the parsed object.
 */
export function readAcpState(runDir) {
  if (typeof runDir !== "string" || !runDir) return null;
  const file = path.join(runDir, ACP_WORKER_FILE);
  for (let attempt = 0; ; attempt++) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { unreadable: true, error: `${ACP_WORKER_FILE} is not a JSON object` };
      }
      return parsed;
    } catch (e) {
      if (e?.code === "ENOENT") return null;
      if (attempt < 3 && ["EBUSY", "EPERM", "EACCES"].includes(e?.code)) {
        pauseSync(READ_RETRY_DELAY_MS);
        continue;
      }
      return { unreadable: true, error: e?.message ?? String(e) };
    }
  }
}

export function inspectHeadlessReport(reportPath, dispatchedAt = 0) {
  if (typeof reportPath !== "string" || !reportPath) {
    return { required: false, exists: false, fresh: false, mtimeMs: null, size: 0 };
  }
  try {
    const st = fs.statSync(reportPath);
    const exists = st.isFile() && st.size > 0;
    const fresh = exists && (!(typeof dispatchedAt === "number" && dispatchedAt > 0) || st.mtimeMs >= dispatchedAt);
    return { required: true, exists, fresh, mtimeMs: st.mtimeMs, size: st.size };
  } catch {
    return { required: true, exists: false, fresh: false, mtimeMs: null, size: 0 };
  }
}

export function acpLastActivityAt(runDir, state, fallbackMs = 0) {
  let latest = typeof fallbackMs === "number" && Number.isFinite(fallbackMs) ? fallbackMs : 0;
  for (const field of [state?.startedAt, state?.updatedAt, state?.endedAt]) {
    const ms = toEpochMs(field);
    if (ms !== null && ms > latest) latest = ms;
  }
  if (typeof runDir === "string" && runDir) {
    try {
      const st = fs.statSync(path.join(runDir, ACP_TRANSCRIPT_FILE));
      if (st.isFile() && st.mtimeMs > latest) latest = st.mtimeMs;
    } catch {
      // transcript may not exist yet
    }
  }
  return latest;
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

export function acpRecentTools(runDir, limit = 5, maxBytes = TAIL_BYTES) {
  if (typeof runDir !== "string" || !runDir || limit < 1) return [];
  const file = path.join(runDir, ACP_TRANSCRIPT_FILE);
  let text;
  try {
    text = readTail(file, maxBytes);
  } catch {
    return [];
  }
  const calls = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let ev;
    try {
      ev = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const update = ev?.update;
    if (!update || typeof update !== "object") continue;
    const isToolCall = update.sessionUpdate === "tool_call" || update.type === "tool_call" || update.kind === "tool_call";
    if (!isToolCall) continue;
    calls.push({
      at: toEpochMs(ev.at),
      tool: update.title ?? update.toolName ?? update.name ?? null,
      intent: update.status ?? update.intent ?? null,
    });
  }
  return calls.slice(-limit);
}

export function buildAcpArgs({ cli, cwd, promptFile, runDir, model, effort, envPairs = [] }) {
  const args = [
    "--cli",
    String(cli),
    "--cwd",
    path.resolve(cwd),
    "--prompt-file",
    path.resolve(promptFile),
    "--run-dir",
    path.resolve(runDir),
  ];
  if (model) args.push("--model", String(model));
  if (effort) args.push("--effort", String(effort));
  for (const pair of envPairs) {
    if (typeof pair === "string" && pair.includes("=")) args.push("--env", pair);
  }
  return args;
}

/**
 * Spawn `acp-worker.mjs` detached in the background.
 * Strips ANTIFAN_TERMINAL_SESSION_ID so an ACP child never writes the Leader's own run file or triggers leader-guard.
 */
export function spawnHeadlessWorker({
  cli,
  cwd,
  promptFile,
  runDir,
  model = null,
  effort = null,
  worker = null,
  jobName = null,
  roundNum = null,
  envPairs = [],
  env = process.env,
  spawnImpl = spawn,
  scriptPath,
}) {
  const script = path.resolve(scriptPath || acpWorkerScript(env));
  if (!fs.existsSync(script)) {
    throw new Error(`headless worker runner missing: ${fwd(script)} (set LEADER_ACP_WORKER_SCRIPT or implement scripts/leader/acp-worker.mjs)`);
  }
  const resolvedRunDir = path.resolve(runDir);
  const resolvedCwd = path.resolve(cwd);
  fs.mkdirSync(resolvedRunDir, { recursive: true });

  const pairs = [];
  if (worker) pairs.push(`ANTIFAN_HEADLESS_WORKER=${worker}`);
  if (jobName) pairs.push(`ANTIFAN_HEADLESS_JOB=${jobName}`);
  if (roundNum != null) pairs.push(`ANTIFAN_HEADLESS_ROUND=${roundNum}`);
  if (cli === "agy") pairs.push("AGY_CLI_DISABLE_AUTO_UPDATE=true");
  for (const pair of envPairs) pairs.push(pair);

  const args = buildAcpArgs({ cli, cwd: resolvedCwd, promptFile, runDir: resolvedRunDir, model, effort, envPairs: pairs });
  const childEnv = { ...env };
  delete childEnv.ANTIFAN_TERMINAL_SESSION_ID;
  delete childEnv.ANTIFAN_TERMINAL_AFFINITY_SESSION_ID;

  const stderrLog = path.join(resolvedRunDir, "acp-worker.stderr.log");
  const stderrFd = fs.openSync(stderrLog, "a");
  let child;
  try {
    child = spawnImpl(nodeBinary(), [script, ...args], {
      cwd: resolvedCwd,
      env: childEnv,
      detached: true,
      windowsHide: true,
      stdio: ["ignore", "ignore", stderrFd],
    });
  } finally {
    try {
      fs.closeSync(stderrFd);
    } catch {
      // best-effort fd close
    }
  }
  if (!child || !Number.isInteger(child.pid) || child.pid <= 0) {
    throw new Error(`failed to spawn detached headless worker (${fwd(script)})`);
  }
  if (typeof child.on === "function") child.on("error", () => {});
  if (typeof child.unref === "function") child.unref();

  return {
    runDir: fwd(resolvedRunDir),
    pid: child.pid,
    script: fwd(script),
    args,
  };
}

export function judgeHeadlessWorker(state, opts = {}) {
  const {
    runDir = null,
    reportPath = null,
    dispatchedAt = 0,
    pid = null,
    cli = null,
    now = Date.now(),
    staleMs = STALE_MS,
    graceMs = START_GRACE_MS,
    pidAliveFn = pidAlive,
  } = opts;

  const report = inspectHeadlessReport(reportPath, dispatchedAt);
  const base = {
    cli: (state && !state.unreadable && state.cli) || cli || null,
    pid: (state && !state.unreadable && state.pid) || pid || null,
    agentPid: state && !state.unreadable ? (state.agentPid ?? null) : null,
    stopReason: state && !state.unreadable ? (state.stopReason ?? null) : null,
    sessionId: state && !state.unreadable ? (state.sessionId ?? null) : null,
    error: state && !state.unreadable ? (state.error ?? null) : null,
    reportExists: report.exists,
    reportFresh: report.fresh,
  };

  if (state === null) {
    let alive = base.pid ? pidAliveFn(base.pid) : null;
    if (alive === false && runDir) {
      const retry = readAcpState(runDir);
      if (retry !== null) return judgeHeadlessWorker(retry, opts);
      return {
        ...base,
        kind: "dead",
        status: "worker_dead",
        state: null,
        rawState: null,
        alive: false,
        dead: true,
        why: `headless worker pid ${base.pid} exited before writing ${ACP_WORKER_FILE}`,
        lastEventAt: dispatchedAt || 0,
      };
    }
    if (dispatchedAt > 0 && now - dispatchedAt < graceMs) {
      return {
        ...base,
        kind: "pending",
        status: "working",
        state: "starting",
        rawState: null,
        alive: alive !== false,
        dead: false,
        why: `${ACP_WORKER_FILE} not written yet`,
        lastEventAt: dispatchedAt,
      };
    }
    return {
      ...base,
      kind: "dead",
      status: "worker_dead",
      state: null,
      rawState: null,
      alive: false,
      dead: true,
      why: `${ACP_WORKER_FILE} missing`,
      lastEventAt: dispatchedAt || 0,
    };
  }

  if (state.unreadable) {
    return {
      ...base,
      kind: "pending",
      status: "working",
      state: "unreadable",
      rawState: null,
      alive: true,
      dead: false,
      why: `${ACP_WORKER_FILE} unreadable`,
      lastEventAt: acpLastActivityAt(runDir, null, dispatchedAt),
    };
  }

  const raw = typeof state.state === "string" ? state.state : null;
  const lastEventAt = acpLastActivityAt(runDir, state, dispatchedAt);

  if (raw === "done") {
    if (!report.required || report.fresh) {
      return {
        ...base,
        kind: "settled",
        status: "settled",
        state: "done",
        rawState: raw,
        alive: false,
        dead: false,
        why: null,
        lastEventAt,
      };
    }
    return {
      ...base,
      kind: "dead",
      status: "worker_dead",
      state: "done",
      rawState: raw,
      alive: false,
      dead: true,
      why: `headless worker finished (state done) without writing report ${fwd(reportPath)}`,
      lastEventAt,
    };
  }

  if (raw === "failed") {
    const why = state.error
      ? `headless worker failed: ${state.error}`
      : `headless worker failed (stopReason: ${state.stopReason ?? "unknown"})`;
    return {
      ...base,
      kind: "dead",
      status: "worker_dead",
      state: "failed",
      rawState: raw,
      alive: false,
      dead: true,
      why,
      lastEventAt,
    };
  }

  if (raw === "stopped") {
    return {
      ...base,
      kind: "dead",
      status: "stopped",
      state: "stopped",
      rawState: raw,
      alive: false,
      dead: true,
      why: "headless worker stopped",
      lastEventAt,
    };
  }

  const alive = base.pid ? pidAliveFn(base.pid) : null;
  if (raw === "starting" || raw === "running") {
    if (alive === false) {
      // Re-read once to avoid racing against a worker writing its final state right before process exit.
      if (runDir) {
        const retry = readAcpState(runDir);
        if (retry && !retry.unreadable && retry.state !== raw) {
          return judgeHeadlessWorker(retry, opts);
        }
      }
      return {
        ...base,
        kind: "dead",
        status: "worker_dead",
        state: "failed",
        rawState: raw,
        alive: false,
        dead: true,
        why: `headless worker pid ${base.pid} no longer exists (state was ${raw})`,
        lastEventAt,
      };
    }
    if (staleMs > 0 && lastEventAt > 0 && now - lastEventAt > staleMs) {
      return {
        ...base,
        kind: "dead",
        status: "worker_dead",
        state: raw,
        rawState: raw,
        alive: alive !== false,
        dead: true,
        why: `headless worker silent for ${Math.round((now - lastEventAt) / 60_000)} min (no ${ACP_WORKER_FILE} or transcript update)`,
        lastEventAt,
      };
    }
    return {
      ...base,
      kind: "pending",
      status: "working",
      state: raw,
      rawState: raw,
      alive: true,
      dead: false,
      why: null,
      lastEventAt,
    };
  }

  if (alive === false) {
    return {
      ...base,
      kind: "dead",
      status: "worker_dead",
      state: raw,
      rawState: raw,
      alive: false,
      dead: true,
      why: `headless worker pid ${base.pid} exited in unknown state ${JSON.stringify(raw)}`,
      lastEventAt,
    };
  }

  return {
    ...base,
    kind: "pending",
    status: "working",
    state: raw,
    rawState: raw,
    alive: alive !== false,
    dead: false,
    why: `unknown acp-worker state: ${JSON.stringify(raw)}`,
    lastEventAt,
  };
}

export function judgeHeadlessRound(round, opts = {}) {
  const runDir = round.headless.runDir;
  const state = readAcpState(runDir);
  return judgeHeadlessWorker(state, {
    runDir,
    reportPath: round.reportPath ?? null,
    dispatchedAt: round.dispatchedAt ?? 0,
    pid: round.headless.pid ?? null,
    cli: round.worker?.cli ?? "omp",
    ...opts,
  });
}

export function headlessLiveInfo(round, { isCurrent = false, pidAliveFn = pidAlive } = {}) {
  if (!isHeadlessRound(round)) return null;
  const runDir = round.headless.runDir;
  const state = readAcpState(runDir);
  const pid = (state && !state.unreadable && state.pid) || round.headless.pid || null;
  const alive = pid ? pidAliveFn(pid) : null;
  const isActive =
    (state === null && alive === true) ||
    (state?.unreadable === true && alive === true) ||
    (state && !state.unreadable && ACP_ACTIVE_STATES.has(state.state) && alive !== false);
  if (!isActive) return null;
  return {
    terminal: round.worker?.terminal ?? `headless-r${round.n}`,
    rounds: [round.n],
    runState: state?.unreadable ? "unreadable" : (state?.state ?? "starting"),
    headless: true,
    runDir: fwd(runDir),
    pid,
    current: isCurrent,
  };
}

export function liveHeadlessRounds(job, pidAliveFn = pidAlive) {
  const rounds = Array.isArray(job?.rounds) ? job.rounds : [];
  const lastN = rounds.at(-1)?.n ?? null;
  const out = [];
  for (const r of rounds) {
    const info = headlessLiveInfo(r, { isCurrent: r.n === lastN, pidAliveFn });
    if (info) out.push({ round: r, info });
  }
  return out;
}

export function headlessJobProgress(job, last, now = Date.now()) {
  const rounds = Array.isArray(job?.rounds) ? job.rounds : [];
  const runDir = last.headless.runDir;
  const state = readAcpState(runDir);
  const verdict = judgeHeadlessRound(last, { now });
  const tools = acpRecentTools(runDir, 1);
  const lastTool = tools.at(-1)?.tool ?? null;
  const lastAt = verdict.lastEventAt;
  return {
    round: typeof last?.n === "number" ? last.n : null,
    kind: typeof last?.kind === "string" ? last.kind : null,
    roundsUsed: rounds.filter((r) => (r?.kind === "work" || r?.kind === "followup") && !r.deadAt).length,
    worker: typeof last?.worker?.terminal === "string" ? last.worker.terminal : `headless-r${last?.n ?? "?"}`,
    headless: true,
    runDir: fwd(runDir),
    pid: verdict.pid,
    cli: verdict.cli ?? last?.worker?.cli ?? null,
    runState: state?.unreadable ? "unreadable" : (verdict.state ?? null),
    silentMin: Number.isFinite(lastAt) && lastAt > 0 ? Math.max(0, Math.floor((now - lastAt) / 60_000)) : null,
    lastTool,
    workerAlive: verdict.alive,
    reportStatus: last ? (reportHeadOf(last)?.status ?? null) : null,
  };
}

export function headlessWorkerStatus(opts, now = Date.now()) {
  const runDir = fwd(path.resolve(opts.runDir));
  const terminal = opts.terminal || path.basename(runDir);
  const state = readAcpState(runDir);
  if (state === null && !opts.pid) {
    return {
      code: 4,
      out: { ok: false, headless: true, reason: "NO_ACP_WORKER_FILE", runDir, terminal },
    };
  }
  const tools = acpRecentTools(runDir, opts.tools ?? 5);
  if (state?.unreadable) {
    const alive = opts.pid ? pidAlive(opts.pid) !== false : true;
    return {
      code: 0,
      out: {
        headless: true,
        terminal,
        runDir,
        state: "unreadable",
        rawState: null,
        alive,
        ompAlive: alive,
        dead: false,
        why: state.error ?? `${ACP_WORKER_FILE} unreadable`,
        pid: opts.pid ?? null,
        agentPid: null,
        cli: opts.cli ?? null,
        toolCalls: tools,
      },
    };
  }
  const verdict = judgeHeadlessWorker(state, {
    runDir,
    reportPath: opts.report ?? null,
    dispatchedAt: opts.dispatchedAt ?? 0,
    pid: opts.pid ?? null,
    cli: opts.cli ?? null,
    now,
  });
  const updatedMs = toEpochMs(state?.updatedAt);
  const lastAt = verdict.lastEventAt || null;
  const isStopped = state?.state === "stopped";
  return {
    code: 0,
    out: {
      headless: true,
      terminal,
      runDir,
      cli: verdict.cli,
      state: isStopped ? "stopped" : verdict.state,
      ...(isStopped ? { status: "stopped", stopped: true } : { status: verdict.status }),
      rawState: verdict.rawState,
      alive: isStopped ? false : verdict.alive,
      ompAlive: isStopped ? false : verdict.alive,
      dead: isStopped ? false : verdict.dead,
      why: isStopped ? "stopped" : verdict.why,
      pid: verdict.pid,
      agentPid: verdict.agentPid,
      sessionId: verdict.sessionId,
      stopReason: verdict.stopReason,
      error: verdict.error,
      lastEventAt: lastAt,
      idleSec: typeof lastAt === "number" && lastAt > 0 ? Math.max(0, Math.round((now - lastAt) / 1000)) : null,
      heartbeatAgeSec: typeof updatedMs === "number" ? Math.max(0, Math.round((now - updatedMs) / 1000)) : null,
      lastTool: tools.at(-1)?.tool ?? null,
      reportExists: verdict.reportExists,
      reportFresh: verdict.reportFresh,
      toolCalls: tools,
    },
  };
}

export function unsettledHeadlessError(round, dir) {
  const state = readAcpState(round.headless.runDir);
  const label = state?.unreadable ? "unreadable" : (state?.state ?? "starting");
  return `round ${round.n} is not settled yet (headless worker is ${label}); run: node scripts/leader/leader-job.mjs wait --job ${fwd(dir)}`;
}

/**
 * Signal a headless ACP worker to stop by writing `<run-dir>/stop` and waiting for `acp-worker.json` state `stopped`
 * (or process exit). We never send SIGTERM first on Windows because TerminateProcess kills Node before it can run
 * ACP `session/cancel` and kill the agent tree cleanly.
 */
export async function stopHeadlessWorker(
  runDir,
  { pid = null, settleMs = 15_000, pollMs = 200, requestedBy = "leader", now = Date.now, sleep = sleepMs, pidAliveFn = pidAlive } = {},
) {
  const resolved = path.resolve(runDir);
  const fwdDir = fwd(resolved);
  const initial = readAcpState(resolved);
  if (initial && !initial.unreadable) {
    const wPid = initial.pid ?? pid ?? null;
    if (initial.state === "stopped") {
      return { ok: true, result: "already-stopped", state: "stopped", runDir: fwdDir, pid: wPid, endedAt: toEpochMs(initial.endedAt) };
    }
    if ((initial.state === "done" || initial.state === "failed") && pidAliveFn(wPid) !== true) {
      return { ok: true, result: "already-gone", state: initial.state, runDir: fwdDir, pid: wPid, endedAt: toEpochMs(initial.endedAt) };
    }
  }
  if (initial === null && (!pid || pidAliveFn(pid) === false)) {
    return { ok: true, result: "already-gone", state: null, runDir: fwdDir, pid: pid ?? null };
  }

  fs.mkdirSync(resolved, { recursive: true });
  fs.writeFileSync(path.join(resolved, ACP_STOP_FILE), `${JSON.stringify({ requestedAt: now(), by: requestedBy })}\n`);

  const deadline = now() + settleMs;
  let cur = initial;
  for (;;) {
    cur = readAcpState(resolved);
    if (cur && !cur.unreadable) {
      const wPid = cur.pid ?? pid ?? null;
      if (cur.state === "stopped") {
        return { ok: true, result: "stopped", state: "stopped", runDir: fwdDir, pid: wPid, endedAt: toEpochMs(cur.endedAt) };
      }
      if ((cur.state === "done" || cur.state === "failed") && pidAliveFn(wPid) !== true) {
        return { ok: true, result: "closed", state: cur.state, runDir: fwdDir, pid: wPid, endedAt: toEpochMs(cur.endedAt) };
      }
    }
    const checkPid = (cur && !cur.unreadable && cur.pid) || pid || null;
    if (checkPid && pidAliveFn(checkPid) === false) {
      const retry = readAcpState(resolved);
      if (retry && !retry.unreadable) {
        if (retry.state === "stopped") {
          return { ok: true, result: "stopped", state: "stopped", runDir: fwdDir, pid: retry.pid ?? checkPid, endedAt: toEpochMs(retry.endedAt) };
        }
        if (retry.state === "done" || retry.state === "failed") {
          return { ok: true, result: "closed", state: retry.state, runDir: fwdDir, pid: retry.pid ?? checkPid, endedAt: toEpochMs(retry.endedAt) };
        }
      }
      return {
        ok: true,
        result: "process-exited",
        state: retry && !retry.unreadable ? (retry.state ?? null) : null,
        runDir: fwdDir,
        pid: checkPid,
        note: "headless worker exited without writing state stopped",
      };
    }
    if (now() >= deadline) break;
    await sleep(pollMs);
  }

  return {
    ok: false,
    result: "still-running",
    state: cur && !cur.unreadable ? (cur.state ?? null) : null,
    runDir: fwdDir,
    pid: (cur && !cur.unreadable && cur.pid) || pid || null,
    note: `headless worker did not reach state stopped within ${Math.round(settleMs / 1000)} s after writing stop file`,
  };
}

export function waitPathsChange(dirs, fallbackMs = FALLBACK_TICK_MS) {
  const unique = [];
  const seen = new Set();
  for (const d of dirs) {
    if (typeof d !== "string" || !d) continue;
    const resolved = path.resolve(d);
    const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(resolved);
    }
  }
  return new Promise((resolve) => {
    const watchers = [];
    let coalesce = null;
    let tick = null;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(tick);
      clearTimeout(coalesce);
      for (const w of watchers) {
        try {
          w.close();
        } catch {
          // ignore close error
        }
      }
      resolve();
    };
    tick = setTimeout(finish, fallbackMs);
    for (const dir of unique) {
      try {
        const w = fs.watch(dir, () => {
          clearTimeout(coalesce);
          coalesce = setTimeout(finish, WATCH_COALESCE_MS);
        });
        w.on("error", finish);
        watchers.push(w);
      } catch {
        // missing dir falls back to timer tick
      }
    }
  });
}

export function parseHeadlessSpec(text) {
  const parts = String(text).split(",");
  if (!parts[0] || !parts[0].trim()) throw new Error(`--headless needs <runDir>[,<writtenAtMs>[,<reportPath>]]: ${text}`);
  const runDir = fwd(path.resolve(parts[0].trim()));
  let writtenAt = 0;
  if (parts.length >= 2 && parts[1] !== "") {
    writtenAt = Number(parts[1]);
    if (!Number.isFinite(writtenAt) || writtenAt < 0) throw new Error(`bad writtenAt in --headless spec: ${parts[1]}`);
  }
  const report = parts.length >= 3 && parts.slice(2).join(",").trim() ? fwd(path.resolve(parts.slice(2).join(",").trim())) : null;
  return { runDir, writtenAt, report };
}
