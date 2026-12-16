#!/usr/bin/env node
// close-worker.mjs - close worker terminals of THIS Leader and prove they are gone.
//
//   node scripts/leader/close-worker.mjs <terminalId>... [--leader T] [--keep-project] [--retries 3] [--settle-sec 15]
//        [--config-dir DIR] [--runs-dir DIR] [--events-file FILE]
//
// Why it exists (04/11/2026): `terminal.close` on terminal-181 answered EXECUTION_UNCERTAIN, the Leader never read
// `terminal.list` back and told the user it was closed; the terminal stayed open (idle) for 5 more minutes.
// This program calls `terminal.close { sessionId, removeMintedProject: true }`, then reads `terminal.list` until the
// id is gone (the call's own answer is never trusted), retries up to --retries times (default 3) when the call
// failed or the terminal is still listed, and prints `closed` or `still-open` per id.
// Only workers the Manager registry names under --leader (default: env ANTIFAN_TERMINAL_SESSION_ID) are closed:
// another Leader's worker, a split nobody registered and the Leader's own terminal are `refused` and no call is made.
// It talks to AntiFan through the same stdio MCP proxy OMP uses (scripts/antifan-agent.cjs mcp), as the Leader's
// terminal, so it MUST run from the Leader's own bash tool: it exits 2 unless env ANTIFAN_TERMINAL_SESSION_ID is a
// marked Leader and equals --leader (the proxy acts as the env terminal whatever --leader says; from a worker's scope
// terminal.list is empty and would read as "closed"). "Gone" needs terminal.list, the registry AND the run file
// <runs dir>/<terminal>.json (the Manager removes it a moment after the close answers) to agree.
//
// stdout: one JSON line per id `{type:"close", terminal, result: closed|run-file-lingering|still-open|refused|already-gone,
// attempts, projectRemoval?, error?, note?}` and a final `{type:"summary", exit, closed, lingering, stillOpen, refused}`.
// `run-file-lingering`: terminal.list and the registry no longer show the terminal but its run file is still there after
// --settle-sec; `leader-job.mjs status` counts that worker as open until the Manager removes the file.
// `projectRemoval.status` is the host's own word, printed unchanged: REMOVED (the project the worker's placement minted),
// REMOVED_CAPSULE (a capsule the placement minted that no project ever claimed; the folder is untouched), NO_PROJECT,
// REFUSED (`reason` is a code; the record stays, so closing the last worker in that folder asks again), FAILED, SKIPPED.
// Exit: 0 every id closed (or already gone), 1 at least one still open or lingering, 4 at least one refused, 2 usage.

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { appendEvents, defaultDirs, incarnationOf, ledgerFileOf, readRegistry } from "./fleet-watch.mjs";
import { isHeadlessRound, stopHeadlessWorker } from "./headless-dispatch.mjs";
import { indexTerminalSessions, inspectOrphanRunState, readTerminalSessions } from "./orphan-workers.mjs";
import { checkWorkerCloseGuard } from "./worker-protocol.mjs";

const TERMINAL_ID = /^(?:dispatch:)?[A-Za-z0-9_-]+$/;
const SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const AGENT_SCRIPT = path.resolve(SCRIPTS_DIR, "..", "antifan-agent.cjs");
const CALL_TIMEOUT_MS = 90_000;

const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** `node`, even when this module runs inside OMP's own runtime, whose execPath is omp(.exe) and would start a full OMP. */
export function nodeBinary(execPath = process.execPath) {
  return /^node(\.exe)?$/i.test(path.basename(execPath)) ? execPath : "node";
}
/** Codes of a refusal a retry cannot change (a retry is for EXECUTION_UNCERTAIN, timeouts and a terminal that stays listed). */
export const NON_RETRYABLE = /^(TERMINAL_FORBIDDEN|INVALID_ARGUMENT|POLICY_DENIED|CAPABILITY_RETIRED|REFUSED_\w+)$/;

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
    const record = registry?.workers?.[id];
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
      if (open) {
        results.push({ type: "close", terminal: id, result: "refused", attempts: 0, note: "the terminal is open but the registry names no worker of that id: not provably yours, nothing called" });
        continue;
      }
      // The Manager debounces terminal-sessions.json (~5 s); wait briefly so an immediate `leader-job close` sees it gone.
      let sessionFileLingering = false;
      if (typeof deps.sessionPersisted === "function" && deps.sessionPersisted(id)) {
        const waitLimit = Math.min(settleMs, 6_000);
        const deadline = deps.now() + waitLimit;
        while (deps.sessionPersisted(id) && deps.now() < deadline) {
          await sleep(pollMs);
        }
        sessionFileLingering = Boolean(deps.sessionPersisted(id));
      }
      results.push({ type: "close", terminal: id, result: "already-gone", attempts: 0, ...(sessionFileLingering ? { sessionFileLingering: true } : {}) });
      continue;
    }
    let adoptedFrom = null;
    if (record.leaderId !== opts.leader) {
      const callerIsLeader = Array.isArray(registry.leaders) && registry.leaders.includes(opts.leader);
      let ownerAlive = true;
      if (callerIsLeader) {
        if (typeof deps.isLeaderAlive === "function") {
          ownerAlive = Boolean(await deps.isLeaderAlive(record.leaderId, registry));
        } else {
          const inLeaders = Array.isArray(registry.leaders) && registry.leaders.includes(record.leaderId);
          if (!inLeaders) {
            ownerAlive = false;
          } else if (typeof deps.listOpenIds === "function") {
            const openIds = await deps.listOpenIds();
            ownerAlive = openIds instanceof Set ? openIds.has(record.leaderId) : true;
          }
        }
      }
      if (!callerIsLeader || ownerAlive) {
        results.push({ type: "close", terminal: id, result: "refused", attempts: 0, note: `registered under ${record.leaderId}, not under ${opts.leader}` });
        continue;
      }
      const orphanState = typeof deps.orphanRunState === "function" ? await deps.orphanRunState(id, record) : null;
      if (!orphanState?.safe) {
        results.push({
          type: "close",
          terminal: id,
          result: "refused",
          ...(orphanState?.code ? { code: orphanState.code } : {}),
          ...(orphanState?.state ? { state: orphanState.state } : {}),
          attempts: 0,
          note: orphanState?.reason
            ? `registered under dead leader ${record.leaderId}: ${orphanState.reason}`
            : `registered under ${record.leaderId}, not under ${opts.leader} (cannot prove orphan worker is ended or idle)`,
        });
        continue;
      }
      adoptedFrom = record.leaderId;
    }
    const guard = deps.checkGuard ? await deps.checkGuard(id) : { blocked: false };
    let forcedMeta = null;
    if (guard?.blocked) {
      const reason = typeof opts.reason === "string" ? opts.reason.trim() : "";
      if (adoptedFrom || !opts.force || !reason) {
        results.push({
          type: "close",
          terminal: id,
          result: "refused",
          code: guard.code ?? "WORKER_ACTIVE",
          liveness: guard.liveness ?? "live",
          state: guard.state ?? "working",
          ...(guard.worktreeRecent ? { worktreeRecent: guard.worktreeRecent } : {}),
          ...(adoptedFrom ? { adoptedFrom } : {}),
          attempts: 0,
          note: adoptedFrom
            ? `orphan worker of dead leader ${adoptedFrom} is still active (${guard.reason}): only ended/idle orphan panes may be closed`
            : `${guard.reason}; wait for it to finish or pass --force --reason "<why>" to override`,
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
    let sessionFileLingering = false;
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
      // The call's answer (also EXECUTION_UNCERTAIN) proves nothing: read the terminal list until the id is gone,
      // its run file and registry worker record are removed, and debounced terminal-sessions.json has flushed.
      // A terminal that is no longer listed but whose run file stays after the window is not closed again
      // (another call cannot remove the file): it is reported as lingering. The Manager said no for a reason a
      // retry cannot change (nonRetryable): look once while the terminal is listed, do not spend the retries.
      const deadline = deps.now() + settleMs;
      let listed = true;
      let runFile = false;
      let inRegistry = false;
      let inSessionFile = false;
      for (;;) {
        listed = await deps.isOpen(id);
        runFile = !listed && deps.runFileExists ? Boolean(deps.runFileExists(id)) : false;
        inRegistry = !listed && typeof deps.registryHasWorker === "function" ? Boolean(deps.registryHasWorker(id)) : false;
        inSessionFile = !listed && typeof deps.sessionPersisted === "function" ? Boolean(deps.sessionPersisted(id)) : false;
        if (!listed && !runFile && !inRegistry && !inSessionFile) {
          gone = true;
          break;
        }
        if (deps.now() >= deadline || (nonRetryable && listed)) break;
        await sleep(pollMs);
      }
      if (!gone && !listed && runFile) {
        lingering = true;
        break;
      }
      if (!gone && !listed && !runFile && !inRegistry && inSessionFile) {
        gone = true;
        sessionFileLingering = true;
        break;
      }
      if (nonRetryable) break;
    }
    const goneMeta = forcedMeta || adoptedFrom ? { ...(forcedMeta ?? {}), ...(adoptedFrom ? { adoptedFrom } : {}) } : null;
    if (gone || lingering) deps.recordGone?.(id, incarnation, goneMeta);
    if (lingering) {
      results.push({ type: "close", terminal: id, result: "run-file-lingering", attempts, ...(adoptedFrom ? { adoptedFrom } : {}), ...(forcedMeta ? { forced: true, reason: forcedMeta.reason } : {}), ...(projectRemoval ? { projectRemoval } : {}), note: `terminal.list and the registry no longer show it but its run file is still there after ${Math.round(settleMs / 1000)} s: the Manager has not removed it yet (leader-job status counts the worker as open until then); read status again in a few seconds` });
    } else if (gone) {
      results.push({ type: "close", terminal: id, result: "closed", attempts, ...(adoptedFrom ? { adoptedFrom } : {}), ...(forcedMeta ? { forced: true, reason: forcedMeta.reason } : {}), ...(projectRemoval ? { projectRemoval } : {}), ...(sessionFileLingering ? { sessionFileLingering: true } : {}), ...(lastError ? { lastError } : {}) });
    } else {
      results.push({ type: "close", terminal: id, result: "still-open", attempts, ...(adoptedFrom ? { adoptedFrom } : {}), ...(forcedMeta ? { forced: true, reason: forcedMeta.reason } : {}), ...(lastError ? { error: lastError } : {}), note: "terminal.list still shows it after every attempt: close it again or report it" });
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
      throw Object.assign(new Error(text.slice(0, 300)), { code: String(code), ...(typeof parsed === "object" && parsed ? { parsed } : {}) });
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

export async function main(argv, env = process.env) {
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
    const problem = scopeProblem(opts, env, readRegistry(opts.configDir));
    if (problem) {
      process.stderr.write(`${problem}\n`);
      return 2;
    }
    const mcp = new McpStdio();
    try {
      await mcp.start();
    } catch (e) {
      mcp.stop();
      process.stderr.write(`cannot start the AntiFan MCP proxy: ${e.message}\n`);
      return 2;
    }
    const registry = () => readRegistry(opts.configDir);
    let cachedSessions = undefined;
    const listSessionsSnapshot = async () => {
      if (cachedSessions !== undefined) return cachedSessions;
      try {
        const answer = await mcp.call("terminal.list", { includeBuffer: false });
        cachedSessions = Array.isArray(answer?.sessions) ? answer.sessions : null;
      } catch {
        cachedSessions = null;
      }
      return cachedSessions;
    };
    const deps = {
      registry,
      now: Date.now,
      sleep: sleepMs,
      closeCall: (id, extra) => mcp.call("terminal.close", { sessionId: id, ...extra }),
      // Two witnesses, both must say gone: terminal.list (an empty or out-of-scope list proves nothing) and the registry
      // (the Manager forgets a closed terminal's worker record as soon as it is closed).
      isOpen: async (id) => {
        try {
          const answer = await mcp.call("terminal.list", { includeBuffer: false });
          return Array.isArray(answer?.sessions) && answer.sessions.some((r) => r && r.id === id);
        } catch {
          return Boolean(registry()?.workers?.[id]);
        }
      },
      listOpenIds: async () => {
        const sessions = await listSessionsSnapshot();
        return Array.isArray(sessions) ? new Set(sessions.filter((r) => r && typeof r.id === "string").map((r) => r.id)) : null;
      },
      orphanRunState: async (id, record) => {
        const sessions = await listSessionsSnapshot();
        const session = Array.isArray(sessions) ? sessions.find((r) => r && r.id === id) ?? null : null;
        return inspectOrphanRunState({
          terminal: id,
          record,
          runsDir: opts.runsDir,
          jobsRoot: opts.jobsRoot,
          session,
          env,
        });
      },
      runFileExists: (id) => fs.existsSync(path.join(opts.runsDir, `${id}.json`)),
      registryHasWorker: (id) => Boolean(registry()?.workers?.[id]),
      sessionPersisted: (id) => Boolean(indexTerminalSessions(readTerminalSessions(opts.configDir))?.has(id)),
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
                ...(meta?.adoptedFrom ? { adoptedFrom: meta.adoptedFrom } : {}),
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
    try {
      terminalOutcome = await closeWorkers(opts.ids, deps, opts);
    } finally {
      mcp.stop();
    }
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
