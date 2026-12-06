#!/usr/bin/env node
// close-worker.mjs - close worker terminals of THIS Leader and prove they are gone.
//
//   node scripts/leader/close-worker.mjs <terminalId>... [--leader T] [--keep-project] [--retries 3] [--settle-sec 15]
//        [--config-dir DIR] [--runs-dir DIR] [--events-file FILE]
//
// Why it exists (04/11/2026): `terminal.close` on terminal-181 answered EXECUTION_UNCERTAIN, the Leader never read
// `terminal.list` back and told the user it was closed; the terminal stayed open (idle) for 5 more minutes.
// After terminal tools were retired from AntiFan MCP (CAPABILITY_RETIRED), this program closes workers via the Orca
// CLI (`orca terminal close --terminal <id> --json` or `orca orchestration worker-stop --dispatch <id> --json`), then
// polls `orca terminal list --json` until the id is gone (the close call's own answer is never trusted), retries up to
// --retries times (default 3) on retryable failures, and prints `closed` or `still-open` per id.
// Only workers the Manager registry names under --leader (default: env ANTIFAN_TERMINAL_SESSION_ID) are closed:
// another Leader's worker, a split nobody registered and the Leader's own terminal are `refused` and no call is made.
// "Gone" needs `orca terminal list`, the registry AND the run file <runs dir>/<terminal>.json to agree.
//
// stdout: one JSON line per id `{type:"close", terminal, result: closed|run-file-lingering|still-open|refused|already-gone,
// attempts, projectRemoval?, error?, note?}` and a final `{type:"summary", exit, closed, lingering, stillOpen, refused}`.
// `run-file-lingering`: `orca terminal list` and the registry no longer show the terminal but its run file is still there
// after --settle-sec; `leader-job.mjs status` counts that worker as open until the Manager removes the file.
// Exit: 0 every id closed (or already gone), 1 at least one still open or lingering, 4 at least one refused, 2 usage.

import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { appendEvents, defaultDirs, incarnationOf, ledgerFileOf, readRegistry } from "./fleet-watch.mjs";
import { isHeadlessRound, stopHeadlessWorker } from "./headless-dispatch.mjs";
import { checkWorkerCloseGuard } from "./worker-protocol.mjs";

const TERMINAL_ID = /^(?:dispatch:)?[A-Za-z0-9_-]+$/;
const SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const AGENT_SCRIPT = path.resolve(SCRIPTS_DIR, "..", "antifan-agent.cjs");
const CALL_TIMEOUT_MS = 90_000;
const ORCA_TIMEOUT_MS = 30_000;

const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** `node`, even when this module runs inside OMP's own runtime, whose execPath is omp(.exe) and would start a full OMP. */
export function nodeBinary(execPath = process.execPath) {
  return /^node(\.exe)?$/i.test(path.basename(execPath)) ? execPath : "node";
}
/** Codes of a refusal a retry cannot change (a retry is for EXECUTION_UNCERTAIN, timeouts and a terminal that stays listed). */
export const NON_RETRYABLE = /^(TERMINAL_FORBIDDEN|INVALID_ARGUMENT|POLICY_DENIED|CAPABILITY_RETIRED|REFUSED_\w+)$/;

export function parseJsonSafe(text) {
  const raw = String(text ?? "").trim();
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    for (const line of raw.split(/\r?\n/).reverse()) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) continue;
      try {
        return JSON.parse(trimmed);
      } catch {
        // continue searching
      }
    }
    return null;
  }
}

export function extractOrcaErrorCode(parsed, combinedText, fallbackCode) {
  const explicit = parsed?.error?.code ?? parsed?.code;
  if (explicit) return String(explicit);
  if (/\bCAPABILITY_RETIRED\b/.test(combinedText)) return "CAPABILITY_RETIRED";
  const match = /\b[A-Z][A-Z0-9_]{5,}\b/.exec(combinedText);
  return match ? match[0] : fallbackCode;
}

export function defaultRunOrca(args, { bin = process.env.ORCA_CLI_BIN || "orca", timeoutMs = ORCA_TIMEOUT_MS, env = process.env } = {}) {
  const isCmdBatch = process.platform === "win32" && /\.(cmd|bat)$/i.test(bin);
  const cmd = isCmdBatch ? (env.ComSpec || "cmd.exe") : bin;
  const cmdArgs = isCmdBatch ? ["/d", "/c", bin, ...args] : args;
  const res = spawnSync(cmd, cmdArgs, {
    encoding: "utf8",
    timeout: timeoutMs,
    windowsHide: true,
    env,
  });
  return {
    code: res.status ?? (res.error ? 1 : 0),
    stdout: String(res.stdout ?? ""),
    stderr: String(res.stderr ?? ""),
    error: res.error ?? null,
  };
}

const DISPATCH_ID_RE = /^(?:dispatch:|ctx_)/i;
const CLOSED_LIVENESS_RE = /^(?:exited|dead|stopped|ended|closed|gone|released)$/i;
const CLOSED_TERMINAL_STATE_RE = /^(?:released|closed|exited|stopped|ended|gone)$/i;
const CLOSED_STATE_RE = /^(?:stopped|exited|ended|closed|cancelled|canceled|abandoned)$/i;
const DISPATCH_NOT_FOUND_RE = /(?:dispatch_not_found|NOT_FOUND|was not found|no such|does not exist)/i;

export function isDispatchId(id) {
  return DISPATCH_ID_RE.test(String(id ?? "").trim());
}

export function cleanDispatchId(id) {
  return String(id ?? "").trim().replace(/^dispatch:/i, "");
}

/**
 * Parse `orca orchestration worker-show --dispatch <id> --json` output into liveness boolean (true = still open).
 * Fail-closed: returns true unless Orca explicitly confirms exited/released/stopped/ended/closed with no live signal.
 */
export function parseOrcaDispatchOpen(parsed) {
  const rec =
    parsed && typeof parsed === "object" && parsed.result && typeof parsed.result === "object"
      ? parsed.result
      : parsed;
  if (!rec || typeof rec !== "object") return true;
  const liveness = typeof rec.liveness === "string" ? rec.liveness.trim().toLowerCase() : "";
  const terminalState = typeof rec.terminalState === "string" ? rec.terminalState.trim().toLowerCase() : "";
  const state = typeof rec.state === "string" ? rec.state.trim().toLowerCase() : "";
  if (liveness === "live") return true;
  if (terminalState && !CLOSED_TERMINAL_STATE_RE.test(terminalState)) return true;
  if (liveness && !CLOSED_LIVENESS_RE.test(liveness)) return true;
  if (
    (liveness && CLOSED_LIVENESS_RE.test(liveness)) ||
    (terminalState && CLOSED_TERMINAL_STATE_RE.test(terminalState)) ||
    (state && CLOSED_STATE_RE.test(state))
  ) {
    return false;
  }
  return true;
}

export function parseOrcaTerminalIds(parsed) {
  const rows = Array.isArray(parsed?.result?.terminals)
    ? parsed.result.terminals
    : Array.isArray(parsed?.terminals)
      ? parsed.terminals
      : Array.isArray(parsed)
        ? parsed
        : [];
  const ids = new Set();
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const id = row.terminal ?? row.handle ?? row.id ?? row.terminalId;
    if (typeof id === "string" && id.trim()) ids.add(id.trim());
  }
  return ids;
}

export function createOrcaCloseTransport({
  runOrca = defaultRunOrca,
  orcaBin = process.env.ORCA_CLI_BIN || "orca",
  timeoutMs = ORCA_TIMEOUT_MS,
  env = process.env,
} = {}) {
  const exec = (args) => runOrca(args, { bin: orcaBin, timeoutMs, env });
  return {
    async closeCall(id) {
      const dispatch = isDispatchId(id);
      const args = dispatch
        ? ["orchestration", "worker-stop", "--dispatch", cleanDispatchId(id), "--json"]
        : ["terminal", "close", "--terminal", id, "--json"];
      const res = await exec(args);
      const parsed = parseJsonSafe(res.stdout);
      const combined = `${res.stderr ?? ""}\n${res.stdout ?? ""}\n${res.error?.message ?? ""}`.trim();
      if (res.error?.code === "ENOENT") {
        throw Object.assign(new Error(`orca CLI not found (${orcaBin}): ${res.error.message}`), {
          code: "REFUSED_ORCA_UNAVAILABLE",
        });
      }
      if (res.code === 0 && parsed?.ok !== false) {
        return { closed: true, via: "orca", raw: parsed };
      }
      if (/dispatch_not_found|NOT_FOUND|no such|does not exist|already closed|already stopped/i.test(combined)) {
        return { closed: true, alreadyGone: true, via: "orca" };
      }
      const code = extractOrcaErrorCode(parsed, combined, "ORCA_CLOSE_FAILED");
      const msg = parsed?.error?.message ?? parsed?.message ?? (combined || `orca close exited ${res.code}`);
      throw Object.assign(new Error(String(msg).slice(0, 300)), { code });
    },
    async isDispatchOpen(id) {
      const cleanId = cleanDispatchId(id);
      const res = await exec(["orchestration", "worker-show", "--dispatch", cleanId, "--json"]);
      if (res.error?.code === "ENOENT") {
        return true;
      }
      const parsed = parseJsonSafe(res.stdout);
      const combined = `${res.stderr ?? ""}\n${res.stdout ?? ""}\n${res.error?.message ?? ""}`.trim();
      if (res.code !== 0 || parsed?.ok === false) {
        const errCode = String(parsed?.error?.code ?? parsed?.code ?? "");
        if (DISPATCH_NOT_FOUND_RE.test(errCode) || DISPATCH_NOT_FOUND_RE.test(combined)) {
          return false;
        }
        return true;
      }
      return parseOrcaDispatchOpen(parsed);
    },
    async listOpenIds() {
      const res = await exec(["terminal", "list", "--json"]);
      const parsed = parseJsonSafe(res.stdout);
      const combined = `${res.stderr ?? ""}\n${res.stdout ?? ""}\n${res.error?.message ?? ""}`.trim();
      if (res.error?.code === "ENOENT") {
        throw Object.assign(new Error(`orca CLI not found (${orcaBin}): ${res.error.message}`), {
          code: "REFUSED_ORCA_UNAVAILABLE",
        });
      }
      if (res.code !== 0 || parsed?.ok === false) {
        const code = extractOrcaErrorCode(parsed, combined, "ORCA_LIST_FAILED");
        const msg = parsed?.error?.message ?? parsed?.message ?? (combined || `orca terminal list exited ${res.code}`);
        throw Object.assign(new Error(String(msg).slice(0, 300)), { code });
      }
      return parseOrcaTerminalIds(parsed);
    },
    async isOpen(id) {
      if (isDispatchId(id)) {
        return this.isDispatchOpen(id);
      }
      const openIds = await this.listOpenIds();
      return openIds.has(id);
    },
  };
}

/**
 * Close `ids`. deps: { registry() -> object|null, closeCall(id, { removeMintedProject }) -> Promise<result>,
 * isOpen(id) -> Promise<boolean> (true = still listed), runFileExists?(id) -> boolean (the run file is still there; omitted =
 * not checked), recordGone(id, incarnation), sleep(ms), now() }.
 * opts: { leader, retries = 3, settleMs = 15000, pollMs = 500, removeMintedProject = true }.
 * Returns { results: [...], code }.
 */
export async function closeWorkers(ids, deps, opts) {
  const retries = opts.retries ?? 3;
  const settleMs = opts.settleMs ?? 15_000;
  const pollMs = opts.pollMs ?? 500;
  const sleep = deps.sleep ?? sleepMs;
  const results = [];
  const registry = deps.registry();
  for (const id of ids) {
    const cleanId = isDispatchId(id) ? cleanDispatchId(id) : id;
    const record =
      registry?.workers?.[id] ??
      (isDispatchId(id) ? (registry?.workers?.[cleanId] ?? registry?.workers?.[`dispatch:${cleanId}`]) : undefined);
    if (!registry) {
      results.push({ type: "close", terminal: id, result: "refused", attempts: 0, note: "cannot read the Leader registry (leader-terminals.json): cannot confirm this is your worker" });
      continue;
    }
    if (id === opts.leader || (Array.isArray(registry.leaders) && registry.leaders.includes(id))) {
      results.push({ type: "close", terminal: id, result: "refused", attempts: 0, note: "a Leader terminal is never closed by close-worker" });
      continue;
    }
    if (!record) {
      // Not registered: already closed (the Manager forgets a closed terminal) or never a worker of anybody.
      const open = await deps.isOpen(id);
      results.push(
        open
          ? { type: "close", terminal: id, result: "refused", attempts: 0, note: "the terminal is open but the registry names no worker of that id: not provably yours, nothing called" }
          : { type: "close", terminal: id, result: "already-gone", attempts: 0 },
      );
      continue;
    }
    if (record.leaderId !== opts.leader) {
      results.push({ type: "close", terminal: id, result: "refused", attempts: 0, note: `registered under ${record.leaderId}, not under ${opts.leader}` });
      continue;
    }
    const guard = deps.checkGuard ? await deps.checkGuard(id) : { blocked: false };
    let forcedMeta = null;
    if (guard?.blocked) {
      const reason = typeof opts.reason === "string" ? opts.reason.trim() : "";
      if (!opts.force || !reason) {
        results.push({
          type: "close",
          terminal: id,
          result: "refused",
          code: guard.code ?? "WORKER_ACTIVE",
          liveness: guard.liveness ?? "live",
          state: guard.state ?? "working",
          ...(guard.worktreeRecent ? { worktreeRecent: guard.worktreeRecent } : {}),
          attempts: 0,
          note: `${guard.reason}; wait for it to finish or pass --force --reason "<why>" to override`,
        });
        continue;
      }
      forcedMeta = { forced: true, reason, blockedBy: guard.reason };
    }
    const incarnation = incarnationOf({ terminal: id, assignedAt: typeof record.assignedAt === "number" ? record.assignedAt : 0 });
    let attempts = 0;
    let lastError = null;
    let projectRemoval = null;
    let gone = false;
    let lingering = false;
    let nonRetryable = false;
    while (attempts < retries && !gone) {
      attempts++;
      try {
        const res = await deps.closeCall(id, { removeMintedProject: opts.removeMintedProject !== false });
        lastError = null;
        if (res && res.projectRemoval) projectRemoval = res.projectRemoval;
      } catch (e) {
        lastError = { code: e.code ?? "ERROR", message: String(e.message ?? e).slice(0, 300) };
        if (NON_RETRYABLE.test(lastError.code)) nonRetryable = true;
      }
      // The call's answer (also EXECUTION_UNCERTAIN) proves nothing: read the terminal list until the id is gone and
      // its run file with it. A terminal that is no longer listed but whose run file stays after the window is not
      // closed again (another call cannot remove the file): it is reported as lingering. The Manager said no for a
      // reason a retry cannot change (nonRetryable): look once while the terminal is listed, do not spend the retries.
      const deadline = deps.now() + settleMs;
      let listed = true;
      for (;;) {
        listed = await deps.isOpen(id);
        const runFile = !listed && deps.runFileExists ? deps.runFileExists(id) : false;
        if (!listed && !runFile) {
          gone = true;
          break;
        }
        if (deps.now() >= deadline || (nonRetryable && listed)) break;
        await sleep(pollMs);
      }
      if (!gone && !listed) {
        lingering = true;
        break;
      }
      if (nonRetryable) break;
    }
    if (gone || lingering) deps.recordGone?.(id, incarnation, forcedMeta);
    if (lingering) {
      results.push({ type: "close", terminal: id, result: "run-file-lingering", attempts, ...(forcedMeta ? { forced: true, reason: forcedMeta.reason } : {}), ...(projectRemoval ? { projectRemoval } : {}), note: `terminal.list and the registry no longer show it but its run file is still there after ${Math.round(settleMs / 1000)} s: the Manager has not removed it yet (leader-job status counts the worker as open until then); read status again in a few seconds` });
    } else if (gone) {
      results.push({ type: "close", terminal: id, result: "closed", attempts, ...(forcedMeta ? { forced: true, reason: forcedMeta.reason } : {}), ...(projectRemoval ? { projectRemoval } : {}), ...(lastError ? { lastError } : {}) });
    } else {
      results.push({ type: "close", terminal: id, result: "still-open", attempts, ...(forcedMeta ? { forced: true, reason: forcedMeta.reason } : {}), ...(lastError ? { error: lastError } : {}), note: "terminal.list still shows it after every attempt: close it again or report it" });
    }
  }
  const refused = results.filter((r) => r.result === "refused").length;
  const stillOpen = results.filter((r) => r.result === "still-open" || r.result === "run-file-lingering").length;
  return { results, code: refused ? 4 : stillOpen ? 1 : 0 };
}

// -------------------------------------------------------------------------------------- stdio MCP client

/** Minimal newline-delimited JSON-RPC client over `antifan-agent.cjs mcp` (the proxy OMP itself uses). */
export class McpStdio {
  constructor(spawnImpl = spawn) {
    this.spawnImpl = spawnImpl;
    this.child = null;
    this.buf = "";
    this.pending = new Map();
    this.nextId = 0;
  }

  async start() {
    this.child = this.spawnImpl(nodeBinary(), [AGENT_SCRIPT, "mcp"], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    this.child.stdout.on("data", (d) => {
      this.buf += d;
      let i;
      while ((i = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, i).trim();
        this.buf = this.buf.slice(i + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        const waiter = msg.id != null ? this.pending.get(msg.id) : null;
        if (waiter) {
          this.pending.delete(msg.id);
          waiter(msg);
        }
      }
    });
    // A proxy that died (or is dying) makes the next stdin write fail with EPIPE; that must reject the waiting call, never crash the process.
    this.child.stdin?.on?.("error", (e) => this.failPending(e));
    this.child.on("error", (e) => this.failPending(e));
    this.child.on("exit", () => this.failPending(new Error("MCP proxy exited")));
    await this.rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "close-worker", version: "1" } }, 60_000);
    this.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  }

  /** Resolve every waiting call with an error answer (the proxy is gone). */
  failPending(e) {
    for (const waiter of this.pending.values()) waiter({ error: { message: e?.message ?? "MCP proxy exited", code: e?.code ?? "PROXY_GONE" } });
    this.pending.clear();
  }

  /** Write one JSON-RPC frame; a write to a dead proxy is reported through `failPending`, not thrown. */
  send(frame) {
    const stdin = this.child?.stdin;
    if (!stdin || stdin.destroyed || stdin.writableEnded) {
      this.failPending(new Error("MCP proxy exited"));
      return;
    }
    try {
      stdin.write(`${JSON.stringify(frame)}\n`, (err) => {
        if (err) this.failPending(err);
      });
    } catch (e) {
      this.failPending(e);
    }
  }

  rpc(method, params, timeoutMs = CALL_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(Object.assign(new Error(`${method} timed out after ${timeoutMs} ms`), { code: "EXECUTION_UNCERTAIN" }));
      }, timeoutMs);
      this.pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  /** Call one tool; returns its parsed JSON text (or the raw text), throws with `.code` when the tool reports an error. */
  async call(name, args) {
    const msg = await this.rpc("tools/call", { name, arguments: args });
    if (msg.error) throw Object.assign(new Error(msg.error.message ?? "MCP error"), { code: msg.error.code ? String(msg.error.code) : "ERROR" });
    const text = (msg.result?.content ?? []).map((c) => c.text ?? "").join("\n");
    let parsed = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      // plain text
    }
    if (msg.result?.isError) {
      const code = (typeof parsed === "object" && parsed && (parsed.code || parsed.error?.code)) || /\b[A-Z][A-Z_]{5,}\b/.exec(text)?.[0] || "ERROR";
      throw Object.assign(new Error(text.slice(0, 300)), { code: String(code) });
    }
    return parsed;
  }

  stop() {
    try {
      this.child?.kill();
    } catch {
      // already gone
    }
  }
}

// ---------------------------------------------------------------------------------------------- CLI

export function parseArgs(argv, env = process.env) {
  const dirs = defaultDirs(env);
  const opts = { ids: [], headless: [], job: null, round: null, leader: env.ANTIFAN_TERMINAL_SESSION_ID || null, removeMintedProject: true, retries: 3, settleMs: 15_000, configDir: dirs.configDir, runsDir: dirs.runsDir, jobsRoot: env.LEADER_JOBS_ROOT || "E:/Work/scratch/leader", eventsFile: null, force: false, reason: "" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      if (i + 1 >= argv.length) throw new Error(`${a} needs a value`);
      return argv[++i];
    };
    if (a === "--leader") opts.leader = value();
    else if (a === "--headless") opts.headless.push({ runDir: value(), pid: null, terminal: null });
    else if (a === "--job") opts.job = value();
    else if (a === "--round") opts.round = Number(value());
    else if (a === "--keep-project") opts.removeMintedProject = false;
    else if (a === "--force") opts.force = true;
    else if (a === "--reason") opts.reason = value();
    else if (a === "--retries") opts.retries = Number(value());
    else if (a === "--settle-sec") opts.settleMs = Number(value()) * 1000;
    else if (a === "--config-dir") opts.configDir = value();
    else if (a === "--runs-dir") opts.runsDir = value();
    else if (a === "--jobs-root") opts.jobsRoot = value();
    else if (a === "--events-file") opts.eventsFile = value();
    else if (a.startsWith("--")) throw new Error(`unknown argument: ${a}`);
    else if (TERMINAL_ID.test(a)) opts.ids.push(a);
    else throw new Error(`bad terminal id: ${a}`);
  }
  opts.reason = String(opts.reason ?? "").replace(/\s+/g, " ").trim();
  if (opts.force && !opts.reason) throw new Error('--force requires --reason "<why closing an active worker is justified>"');
  if (opts.round !== null && (!Number.isInteger(opts.round) || opts.round < 1)) throw new Error("--round must be an integer >= 1");
  if (opts.job) {
    const jobsRoot = env.LEADER_JOBS_ROOT || "E:/Work/scratch/leader";
    const jobDir = path.isAbsolute(opts.job) ? opts.job : path.join(jobsRoot, opts.job);
    const job = JSON.parse(fs.readFileSync(path.join(jobDir, "job.json"), "utf8"));
    const rounds = Array.isArray(job?.rounds) ? job.rounds : [];
    const targets = opts.round !== null ? rounds.filter((r) => r.n === opts.round) : rounds.filter(isHeadlessRound);
    if (opts.round !== null && (!targets.length || !isHeadlessRound(targets[0]))) {
      throw new Error(`round ${opts.round} in ${jobDir} is missing or not a headless round`);
    }
    for (const r of targets) {
      opts.headless.push({ runDir: r.headless.runDir, pid: r.headless.pid ?? null, terminal: r.worker?.terminal ?? `headless-r${r.n}` });
    }
  }
  if (!opts.ids.length && !opts.headless.length && !opts.job) throw new Error("pass at least one terminal id, --headless <runDir>, or --job <dir>");
  if (opts.ids.length && (!opts.leader || !TERMINAL_ID.test(opts.leader))) throw new Error("--leader <terminalId> is required (env ANTIFAN_TERMINAL_SESSION_ID is not set)");
  if (!Number.isInteger(opts.retries) || opts.retries < 1) throw new Error("--retries must be an integer >= 1");
  if (!(opts.settleMs > 0)) throw new Error("--settle-sec must be > 0");
  if (!opts.eventsFile && opts.leader) opts.eventsFile = ledgerFileOf(dirs, opts.leader);
  return opts;
}

/**
 * The MCP proxy this script spawns acts as the terminal named in env ANTIFAN_TERMINAL_SESSION_ID, whatever --leader
 * says. Only a Leader's own terminal may close other terminals, so anything else would run `terminal.close` and
 * `terminal.list` in a worker's scope (refusals, or an empty list that reads as "closed"). Returns the reason, or null.
 */
export function scopeProblem(opts, env, registry) {
  const own = env.ANTIFAN_TERMINAL_SESSION_ID || null;
  if (own !== opts.leader) {
    return `--leader ${opts.leader} differs from this terminal (${own ?? "ANTIFAN_TERMINAL_SESSION_ID unset"}): the close would run in the wrong scope. Run it from the Leader's own bash tool and drop --leader`;
  }
  if (!registry) return "cannot read the Leader registry (leader-terminals.json): cannot confirm this terminal is a Leader";
  if (!Array.isArray(registry.leaders) || !registry.leaders.includes(own)) {
    return `${own} is not a marked Leader terminal: its terminal.close/terminal.list would run with a worker's rights`;
  }
  return null;
}

export async function main(argv, env = process.env, runtimeDeps = {}) {
  let opts;
  try {
    opts = parseArgs(argv, env);
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    return 2;
  }
  const headlessResults = [];
  for (const target of opts.headless) {
    const res = await stopHeadlessWorker(target.runDir, { pid: target.pid ?? null, settleMs: opts.settleMs, requestedBy: "close-worker" });
    headlessResults.push({
      type: "close",
      headless: true,
      terminal: target.terminal ?? path.basename(path.resolve(target.runDir)),
      runDir: res.runDir,
      pid: res.pid ?? null,
      state: res.state ?? null,
      result: res.ok ? res.result : "still-open",
      attempts: 1,
      ...(res.note ? { note: res.note } : {}),
    });
  }
  let terminalOutcome = { results: [], code: 0 };
  if (opts.ids.length) {
    const registry = runtimeDeps.registry ?? (() => readRegistry(opts.configDir));
    const problem = scopeProblem(opts, env, registry());
    if (problem) {
      process.stderr.write(`${problem}\n`);
      return 2;
    }
    const orca = createOrcaCloseTransport({
      runOrca: runtimeDeps.runOrca ?? defaultRunOrca,
      orcaBin: runtimeDeps.orcaBin ?? env.ORCA_CLI_BIN ?? "orca",
      timeoutMs: runtimeDeps.timeoutMs ?? ORCA_TIMEOUT_MS,
      env,
    });
    const deps = {
      registry,
      now: runtimeDeps.now ?? Date.now,
      sleep: runtimeDeps.sleep ?? sleepMs,
      closeCall: (id, extra) => orca.closeCall(id, extra),
      // Orca CLI does not delete entries from leader-terminals.json: check dispatches via `orca orchestration worker-show`
      // and terminal handles via `orca terminal list`, falling back to the registry only if `terminal list` fails.
      isOpen: async (id) => {
        if (isDispatchId(id)) {
          return orca.isDispatchOpen(id);
        }
        try {
          const openIds = await orca.listOpenIds();
          return openIds.has(id);
        } catch {
          return Boolean(registry()?.workers?.[id]);
        }
      },
      runFileExists: (id) => fs.existsSync(path.join(opts.runsDir, `${cleanDispatchId(id)}.json`)),
      checkGuard: (id) => checkWorkerCloseGuard({ terminal: id, runsDir: opts.runsDir, jobsRoot: opts.jobsRoot, env }),
      recordGone: (id, incarnation, meta = null) => {
        try {
          appendEvents(
            opts.eventsFile,
            [
              {
                key: `gone:${incarnation}`,
                kind: "worker-gone",
                terminal: id,
                incarnation,
                by: "close-worker",
                ...(meta?.forced ? { forced: true, reason: meta.reason, blockedBy: meta.blockedBy } : {}),
              },
            ],
            Date.now(),
          );
        } catch {
          // the ledger is a convenience; the close already happened
        }
      },
    };
    terminalOutcome = await closeWorkers(opts.ids, deps, opts);
  }
  const allResults = [...headlessResults, ...terminalOutcome.results];
  const closedResults = new Set(["closed", "already-gone", "stopped", "already-stopped", "process-exited"]);
  const lingering = allResults.filter((r) => r.result === "run-file-lingering").map((r) => r.terminal);
  const stillOpen = allResults.filter((r) => r.result === "still-open").map((r) => r.terminal);
  const refused = allResults.filter((r) => r.result === "refused").map((r) => r.terminal);
  const code = refused.length ? 4 : stillOpen.length || lingering.length ? 1 : 0;
  const lines = allResults.map((r) => JSON.stringify(r));
  lines.push(
    JSON.stringify({
      type: "summary",
      exit: code,
      closed: allResults.filter((r) => closedResults.has(r.result)).length,
      lingering,
      stillOpen,
      refused,
    }),
  );
  process.stdout.write(`${lines.join("\n")}\n`);
  return code;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      process.stderr.write(`${e.stack || e.message}\n`);
      process.exit(2);
    },
  );
}
