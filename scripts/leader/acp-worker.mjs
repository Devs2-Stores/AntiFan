#!/usr/bin/env node
// acp-worker.mjs - headless ACP (Agent Client Protocol) worker client over stdio NDJSON.
//
// Contract:
//   node scripts/leader/acp-worker.mjs --cli omp|agy --cwd DIR --prompt-file FILE --run-dir DIR
//        [--model M] [--effort E] [--env K=V]... [--stop [PATH]] [--stop-file PATH]
//   node scripts/leader/acp-worker.mjs --stop [PATH] --run-dir DIR [--wait-ms N]
//
// Protocol lifecycle:
//   spawn agent -> initialize -> session/new { cwd, mcpServers: [] } -> optional model/effort ->
//   session/prompt -> stream session/update to <run-dir>/transcript.jsonl ->
//   auto-reply session/request_permission with an allow option -> end_turn -> close agent.
// Stop lifecycle:
//   SIGTERM / SIGINT / <run-dir>/stop -> session/cancel -> kill process tree -> state "stopped".

import { execFile, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

export const ACP_PROTOCOL_VERSION = 1;
export const DEFAULT_UPDATE_THROTTLE_MS = 5_000;
export const DEFAULT_STOP_POLL_MS = 250;
export const DEFAULT_INIT_TIMEOUT_MS = 60_000;
export const DEFAULT_SESSION_NEW_TIMEOUT_MS = 180_000;
export const DEFAULT_CONFIG_TIMEOUT_MS = 30_000;
export const DEFAULT_CANCEL_GRACE_MS = 1_500;
export const DEFAULT_EXIT_GRACE_MS = 1_500;
export const DEFAULT_STOP_WAIT_MS = 10_000;
export const STDERR_TAIL_LIMIT = 4_096;

const VALID_CLIS = new Set(["omp", "agy"]);
const TERMINAL_STATES = new Set(["done", "failed", "stopped"]);
const RETRYABLE_RENAME_ERRORS = new Set(["EPERM", "EBUSY", "EACCES"]);

let atomicWriteSeq = 0;

export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = "UsageError";
  }
}

export function usageText() {
  return [
    "Usage:",
    "  node scripts/leader/acp-worker.mjs --cli omp|agy --cwd DIR --prompt-file FILE --run-dir DIR [--model M] [--effort E] [--env K=V]... [--stop-file PATH]",
    "  node scripts/leader/acp-worker.mjs --stop [PATH] [--run-dir DIR] [--wait-ms N]",
  ].join("\n");
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function waitWithTimeout(promise, ms) {
  if (!(ms > 0)) return promise;
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export function writeJsonAtomic(file, obj) {
  const tmp = `${file}.tmp-${process.pid}-${++atomicWriteSeq}`;
  fs.writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, "utf8");
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (err) {
      if (attempt >= 8 || !RETRYABLE_RENAME_ERRORS.has(err?.code)) {
        try {
          fs.rmSync(tmp, { force: true });
        } catch {}
        throw err;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (attempt + 1));
    }
  }
}

export function parseArgs(argv) {
  let cli = null;
  let cwd = null;
  let promptFile = null;
  let runDir = null;
  let model = null;
  let effort = null;
  let stopFlag = false;
  let stopPathArg = null;
  let stopFileExplicit = null;
  let waitMs = DEFAULT_STOP_WAIT_MS;
  let help = false;
  const envEntries = [];

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--help" || token === "-h") {
      help = true;
      continue;
    }
    if (!token.startsWith("--")) {
      throw new UsageError(`Unexpected argument: ${token}`);
    }

    const eqIdx = token.indexOf("=");
    const flag = eqIdx === -1 ? token : token.slice(0, eqIdx);
    const hasInlineValue = eqIdx !== -1;
    const inlineValue = hasInlineValue ? token.slice(eqIdx + 1) : null;

    const takeValue = () => {
      if (hasInlineValue) {
        if (!inlineValue) throw new UsageError(`Flag ${flag} requires a value`);
        return inlineValue;
      }
      if (i + 1 >= argv.length || argv[i + 1].startsWith("-")) {
        throw new UsageError(`Flag ${flag} requires a value`);
      }
      return argv[++i];
    };

    switch (flag) {
      case "--cli":
        cli = takeValue();
        break;
      case "--cwd":
        cwd = takeValue();
        break;
      case "--prompt-file":
        promptFile = takeValue();
        break;
      case "--run-dir":
        runDir = takeValue();
        break;
      case "--model":
        model = takeValue();
        break;
      case "--effort":
        effort = takeValue();
        break;
      case "--env": {
        const raw = takeValue();
        const sep = raw.indexOf("=");
        if (sep <= 0) {
          throw new UsageError(`Invalid --env value ${JSON.stringify(raw)}: expected K=V`);
        }
        envEntries.push([raw.slice(0, sep), raw.slice(sep + 1)]);
        break;
      }
      case "--stop":
        stopFlag = true;
        if (hasInlineValue) {
          if (!inlineValue) throw new UsageError("Flag --stop= requires a non-empty path");
          stopPathArg = inlineValue;
        } else if (i + 1 < argv.length && !argv[i + 1].startsWith("-")) {
          stopPathArg = argv[++i];
        }
        break;
      case "--stop-file":
        stopFileExplicit = takeValue();
        break;
      case "--wait-ms": {
        const raw = takeValue();
        const parsed = Number(raw);
        if (!Number.isFinite(parsed) || parsed < 0) {
          throw new UsageError(`Invalid --wait-ms value: ${raw}`);
        }
        waitMs = parsed;
        break;
      }
      default:
        throw new UsageError(`Unknown flag: ${flag}`);
    }
  }

  if (help) return { mode: "help" };

  if (stopFlag && !cli) {
    const resolvedStopFile = stopFileExplicit
      ? path.resolve(stopFileExplicit)
      : stopPathArg
        ? path.resolve(stopPathArg)
        : runDir
          ? path.join(path.resolve(runDir), "stop")
          : null;
    if (!resolvedStopFile) {
      throw new UsageError("--stop requires --run-dir DIR or a stop file path");
    }
    const resolvedRunDir = runDir ? path.resolve(runDir) : path.dirname(resolvedStopFile);
    return {
      mode: "stop",
      runDir: resolvedRunDir,
      stopFile: resolvedStopFile,
      waitMs,
    };
  }

  if (!cli) throw new UsageError("Missing required --cli omp|agy");
  if (!VALID_CLIS.has(cli)) throw new UsageError(`Unsupported --cli ${JSON.stringify(cli)}: expected omp or agy`);
  if (!cwd) throw new UsageError("Missing required --cwd DIR");
  if (!promptFile) throw new UsageError("Missing required --prompt-file FILE");
  if (!runDir) throw new UsageError("Missing required --run-dir DIR");

  const resolvedRunDir = path.resolve(runDir);
  const resolvedStopFile = stopFileExplicit
    ? path.resolve(stopFileExplicit)
    : stopPathArg
      ? path.resolve(stopPathArg)
      : path.join(resolvedRunDir, "stop");

  return {
    mode: "run",
    cli,
    cwd: path.resolve(cwd),
    promptFile: path.resolve(promptFile),
    runDir: resolvedRunDir,
    model: model || null,
    effort: effort || null,
    envEntries,
    stopFile: resolvedStopFile,
  };
}

export function buildAgentCommand({ cli, model, effort }, env = process.env) {
  const overrideCmd = typeof env?.ACP_WORKER_AGENT_CMD === "string" ? env.ACP_WORKER_AGENT_CMD.trim() : "";
  if (overrideCmd) {
    let args = [];
    if (typeof env.ACP_WORKER_AGENT_ARGS === "string" && env.ACP_WORKER_AGENT_ARGS.trim()) {
      const parsed = JSON.parse(env.ACP_WORKER_AGENT_ARGS);
      if (!Array.isArray(parsed)) {
        throw new Error("ACP_WORKER_AGENT_ARGS must be a JSON array");
      }
      args = parsed.map(String);
    }
    return { command: overrideCmd, args };
  }

  if (cli === "omp") {
    // omp v19.4.0 parses top-level flags only before the `acp` subcommand; flags after `acp` hang.
    const args = ["--auto-approve"];
    if (model) args.push("--model", model);
    if (effort) args.push("--thinking", effort);
    args.push("acp");
    return { command: "omp", args };
  }

  if (cli === "agy") {
    return { command: "agy", args: ["acp", "--dangerously-skip-permissions"] };
  }

  throw new UsageError(`Unsupported --cli ${JSON.stringify(cli)}`);
}

export function pickAllowOption(options) {
  if (!Array.isArray(options)) return null;
  const valid = options.filter((opt) => opt && typeof opt === "object" && typeof opt.optionId === "string" && opt.optionId.length > 0);
  if (valid.length === 0) return null;

  const byKindOnce = valid.find((opt) => opt.kind === "allow_once");
  if (byKindOnce) return byKindOnce;

  const byKindAlways = valid.find((opt) => opt.kind === "allow_always");
  if (byKindAlways) return byKindAlways;

  const byKindPrefix = valid.find((opt) => typeof opt.kind === "string" && /^allow/i.test(opt.kind));
  if (byKindPrefix) return byKindPrefix;

  const rejectPattern = /\b(reject|deny|cancel|refuse)\b/i;
  const allowPattern = /\b(allow|approve|yes)\b/i;
  return (
    valid.find((opt) => {
      if (typeof opt.kind === "string" && /^(reject|deny|cancel|refuse)/i.test(opt.kind)) return false;
      const text = `${opt.optionId} ${typeof opt.name === "string" ? opt.name : ""}`;
      return allowPattern.test(text) && !rejectPattern.test(text);
    }) ?? null
  );
}

export async function killProcessTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return;

  if (process.platform === "win32") {
    await new Promise((resolve) => {
      execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 10_000 }, (err) => {
        if (err) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {}
        }
        resolve();
      });
    });
    return;
  }

  let signaled = false;
  try {
    process.kill(-pid, "SIGTERM");
    signaled = true;
  } catch {
    try {
      process.kill(pid, "SIGTERM");
      signaled = true;
    } catch {}
  }

  if (!signaled) return;

  const deadline = Date.now() + 300;
  while (Date.now() < deadline && pidAlive(pid)) {
    await delay(30);
  }
  if (pidAlive(pid)) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
  }
}

function makeRpcError(method, rpcErr) {
  const details = typeof rpcErr?.data?.details === "string" ? rpcErr.data.details : null;
  const message = details || rpcErr?.message || `JSON-RPC error on ${method}`;
  const err = new Error(`${method}: ${message}`);
  err.code = rpcErr?.code;
  err.data = rpcErr?.data;
  return err;
}

export function createAcpConnection(child, { onNotification, onRequest, onStderr } = {}) {
  let nextId = 1;
  let closed = false;
  let stdoutBuffer = "";
  const pending = new Map();

  const sendRaw = (payload) => {
    if (closed || !child.stdin || child.stdin.destroyed || !child.stdin.writable) {
      return false;
    }
    child.stdin.write(`${JSON.stringify(payload)}\n`);
    return true;
  };

  const respond = (id, result) => sendRaw({ jsonrpc: "2.0", id, result });
  const respondError = (id, code, message, data) =>
    sendRaw({
      jsonrpc: "2.0",
      id,
      error: data === undefined ? { code, message } : { code, message, data },
    });

  const handleMessage = (msg) => {
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) return;
    const hasId = Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== null && msg.id !== undefined;

    if (hasId && typeof msg.method !== "string") {
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      if (entry.timer) clearTimeout(entry.timer);
      if (msg.error != null) {
        entry.reject(makeRpcError(entry.method, msg.error));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    if (typeof msg.method === "string" && hasId) {
      Promise.resolve()
        .then(() => {
          if (typeof onRequest !== "function") {
            const err = new Error(`Method not found: ${msg.method}`);
            err.rpcCode = -32601;
            throw err;
          }
          return onRequest(msg.method, msg.params, msg.id);
        })
        .then(
          (result) => {
            respond(msg.id, result ?? null);
          },
          (err) => {
            const code = typeof err?.rpcCode === "number" ? err.rpcCode : -32603;
            respondError(msg.id, code, err?.message || "Internal error");
          },
        );
      return;
    }

    if (typeof msg.method === "string") {
      try {
        onNotification?.(msg.method, msg.params);
      } catch {}
    }
  };

  child.stdin?.on("error", () => {});

  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk) => {
    stdoutBuffer += chunk;
    let newlineIdx;
    while ((newlineIdx = stdoutBuffer.indexOf("\n")) !== -1) {
      const line = stdoutBuffer.slice(0, newlineIdx).replace(/\r$/, "").trim();
      stdoutBuffer = stdoutBuffer.slice(newlineIdx + 1);
      if (!line) continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      handleMessage(parsed);
    }
  });

  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk) => {
    onStderr?.(chunk);
  });

  const failPending = (err) => {
    closed = true;
    for (const entry of pending.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(err);
    }
    pending.clear();
  };

  const request = (method, params, timeoutMs = 0) => {
    if (closed || !child.stdin || child.stdin.destroyed || !child.stdin.writable) {
      return Promise.reject(new Error(`Cannot send ${method}: agent stdio is closed`));
    }
    const id = nextId++;
    return new Promise((resolve, reject) => {
      let timer = null;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          if (!pending.has(id)) return;
          pending.delete(id);
          reject(new Error(`ACP request "${method}" timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }
      pending.set(id, { resolve, reject, timer, method });
      try {
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      } catch (err) {
        pending.delete(id);
        if (timer) clearTimeout(timer);
        reject(err);
      }
    });
  };

  const notify = (method, params) => sendRaw({ jsonrpc: "2.0", method, params });

  return { request, notify, respond, respondError, failPending };
}

function extractOptionValues(cfg) {
  if (!cfg || !Array.isArray(cfg.options)) return [];
  const values = [];
  for (const item of cfg.options) {
    if (typeof item === "string") {
      values.push(item);
    } else if (item && typeof item === "object") {
      if (typeof item.value === "string") values.push(item.value);
      if (Array.isArray(item.options)) {
        for (const sub of item.options) {
          if (sub && typeof sub === "object" && typeof sub.value === "string") {
            values.push(sub.value);
          }
        }
      }
    }
  }
  return values;
}

export async function applySessionOptions(conn, sessionId, sessionResult, { cli, model, effort, configTimeoutMs = DEFAULT_CONFIG_TIMEOUT_MS }) {
  if (!model && !effort) return;
  const configOptions = Array.isArray(sessionResult?.configOptions) ? sessionResult.configOptions : [];
  const modelCfg = configOptions.find((c) => c && (c.category === "model" || c.id === "model")) ?? null;
  const effortCfg = configOptions.find((c) => c && (c.category === "thought_level" || c.id === "thought_level" || c.id === "thinking")) ?? null;

  // Apply model before effort because `session/set_model` on agy can reset thought_level from a model suffix.
  if (model) {
    const modelCfgValues = extractOptionValues(modelCfg);
    if (cli === "omp") {
      // omp rejects `session/set_model`; CLI `--model` handles fuzzy names, so only sync configOptions on exact match.
      if (modelCfg && modelCfg.currentValue !== model && modelCfgValues.includes(model)) {
        await conn.request("session/set_config_option", { sessionId, configId: modelCfg.id, value: model }, configTimeoutMs);
      }
    } else {
      const availModels = Array.isArray(sessionResult?.models?.availableModels) ? sessionResult.models.availableModels : null;
      const alreadySet = sessionResult?.models?.currentModelId === model || modelCfg?.currentValue === model;
      if (!alreadySet) {
        const hasAvailModel = Boolean(availModels?.some((m) => m && m.modelId === model));
        if (hasAvailModel || (sessionResult?.models && !modelCfgValues.includes(model))) {
          try {
            await conn.request("session/set_model", { sessionId, modelId: model }, configTimeoutMs);
          } catch (err) {
            if (modelCfg) {
              await conn.request("session/set_config_option", { sessionId, configId: modelCfg.id, value: model }, configTimeoutMs);
            } else {
              throw err;
            }
          }
        } else if (modelCfg) {
          await conn.request("session/set_config_option", { sessionId, configId: modelCfg.id, value: model }, configTimeoutMs);
        } else {
          await conn.request("session/set_model", { sessionId, modelId: model }, configTimeoutMs);
        }
      }
    }
  }

  if (effort && effortCfg && effortCfg.currentValue !== effort) {
    const effortValues = extractOptionValues(effortCfg);
    if (!(cli === "omp" && effortValues.length > 0 && !effortValues.includes(effort))) {
      await conn.request("session/set_config_option", { sessionId, configId: effortCfg.id, value: effort }, configTimeoutMs);
    }
  }
}

function formatWorkerError(err, stderrTail) {
  const base = err instanceof Error ? err.message : String(err);
  const trimmedStderr = stderrTail.trim();
  if (!trimmedStderr || base.includes(trimmedStderr)) return base;
  return `${base}\nstderr: ${trimmedStderr.slice(-1_000)}`;
}

function readJsonSafe(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

export async function requestStop({ runDir, stopFile, waitMs = DEFAULT_STOP_WAIT_MS }) {
  const resolvedRunDir = path.resolve(runDir);
  const resolvedStopFile = path.resolve(stopFile || path.join(resolvedRunDir, "stop"));
  const statePath = path.join(resolvedRunDir, "acp-worker.json");

  fs.mkdirSync(resolvedRunDir, { recursive: true });
  fs.writeFileSync(resolvedStopFile, `${Date.now()}\n`, "utf8");

  const deadline = Date.now() + waitMs;
  let last = readJsonSafe(statePath);
  while (last && !TERMINAL_STATES.has(last.state) && pidAlive(last.pid) && Date.now() < deadline) {
    await delay(100);
    last = readJsonSafe(statePath);
  }

  const settled = !last || TERMINAL_STATES.has(last.state) || !pidAlive(last.pid);
  return {
    ok: true,
    exitCode: 0,
    runDir: resolvedRunDir,
    stopFile: resolvedStopFile,
    state: last?.state ?? null,
    settled,
  };
}

export async function runAcpWorker(options) {
  const {
    cli,
    cwd,
    promptFile,
    runDir,
    model = null,
    effort = null,
    envEntries = [],
    stopFile: stopFileOpt = null,
    updateThrottleMs = DEFAULT_UPDATE_THROTTLE_MS,
    stopPollMs = DEFAULT_STOP_POLL_MS,
    initTimeoutMs = DEFAULT_INIT_TIMEOUT_MS,
    sessionNewTimeoutMs = DEFAULT_SESSION_NEW_TIMEOUT_MS,
    configTimeoutMs = DEFAULT_CONFIG_TIMEOUT_MS,
    cancelGraceMs = DEFAULT_CANCEL_GRACE_MS,
    exitGraceMs = DEFAULT_EXIT_GRACE_MS,
    agentCommand = null,
    baseEnv = process.env,
    now = () => Date.now(),
    onStateWrite = null,
  } = options;

  const resolvedCwd = path.resolve(cwd);
  const resolvedPromptFile = path.resolve(promptFile);
  const resolvedRunDir = path.resolve(runDir);
  const statePath = path.join(resolvedRunDir, "acp-worker.json");
  const transcriptPath = path.join(resolvedRunDir, "transcript.jsonl");
  const stopFile = path.resolve(stopFileOpt || path.join(resolvedRunDir, "stop"));
  const stopBasename = path.basename(stopFile);

  fs.mkdirSync(resolvedRunDir, { recursive: true });

  const stateObj = {
    pid: process.pid,
    agentPid: null,
    cli,
    state: "starting",
    startedAt: now(),
    updatedAt: now(),
  };

  let lastStateWriteAt = 0;
  let pendingUpdateFlush = false;
  let throttleTimer = null;
  let terminalReached = false;
  let stopping = false;
  let stopPromise = null;
  let child = null;
  let conn = null;
  let childExited = false;
  let childExitInfo = null;
  let promptInFlight = false;
  let promptCompleted = false;
  let promptSettledPromise = null;
  let stderrTail = "";
  let stopWatcher = null;
  let stopPollTimer = null;
  let onSignal = null;

  const buildSnapshot = () => {
    const snap = {
      pid: stateObj.pid,
      agentPid: stateObj.agentPid,
      cli: stateObj.cli,
      state: stateObj.state,
      startedAt: stateObj.startedAt,
      updatedAt: stateObj.updatedAt,
    };
    if (stateObj.endedAt !== undefined) snap.endedAt = stateObj.endedAt;
    if (stateObj.stopReason !== undefined) snap.stopReason = stateObj.stopReason;
    if (stateObj.sessionId !== undefined) snap.sessionId = stateObj.sessionId;
    if (stateObj.error !== undefined) snap.error = stateObj.error;
    return snap;
  };

  const writeStateNow = () => {
    if (throttleTimer) {
      clearTimeout(throttleTimer);
      throttleTimer = null;
    }
    pendingUpdateFlush = false;
    stateObj.updatedAt = now();
    const snap = buildSnapshot();
    writeJsonAtomic(statePath, snap);
    lastStateWriteAt = snap.updatedAt;
    onStateWrite?.(snap);
    return snap;
  };

  const flushState = (force = false) => {
    if (force) {
      return writeStateNow();
    }
    if (terminalReached) return null;
    pendingUpdateFlush = true;
    const elapsed = now() - lastStateWriteAt;
    if (elapsed >= updateThrottleMs) {
      return writeStateNow();
    }
    if (!throttleTimer) {
      throttleTimer = setTimeout(() => {
        throttleTimer = null;
        if (!terminalReached && pendingUpdateFlush) {
          writeStateNow();
        }
      }, Math.max(1, updateThrottleMs - elapsed));
    }
    return null;
  };

  const commitTerminal = (nextState, extra = {}) => {
    if (terminalReached) return buildSnapshot();
    terminalReached = true;
    stateObj.state = nextState;
    stateObj.endedAt = now();
    if (extra.stopReason !== undefined) stateObj.stopReason = extra.stopReason;
    if (extra.error !== undefined) stateObj.error = extra.error;
    return flushState(true);
  };

  flushState(true);

  let resolveChildExit;
  const childExitPromise = new Promise((resolve) => {
    resolveChildExit = resolve;
  });

  const cleanupWatchers = () => {
    if (throttleTimer) {
      clearTimeout(throttleTimer);
      throttleTimer = null;
    }
    if (stopPollTimer) {
      clearInterval(stopPollTimer);
      stopPollTimer = null;
    }
    if (stopWatcher) {
      try {
        stopWatcher.close();
      } catch {}
      stopWatcher = null;
    }
    if (onSignal) {
      process.off("SIGTERM", onSignal);
      process.off("SIGINT", onSignal);
      onSignal = null;
    }
  };

  const initiateStop = () => {
    if (stopPromise) return stopPromise;
    if (terminalReached) {
      return Promise.resolve({
        state: stateObj.state,
        exitCode: stateObj.state === "failed" ? 1 : 0,
        statePath,
        transcriptPath,
        snapshot: buildSnapshot(),
      });
    }
    stopping = true;

    stopPromise = (async () => {
      if (conn && stateObj.sessionId) {
        conn.notify("session/cancel", { sessionId: stateObj.sessionId });
        if (promptInFlight && promptSettledPromise && !childExited) {
          await waitWithTimeout(Promise.race([promptSettledPromise, childExitPromise]), cancelGraceMs);
        }
      }
      try {
        child?.stdin?.end();
      } catch {}
      if (child?.pid) {
        await killProcessTree(child.pid);
        if (!childExited) {
          await waitWithTimeout(childExitPromise, 3_000);
        }
      }
      conn?.failPending(new Error("ACP worker stopped"));
      const snap = commitTerminal("stopped", { stopReason: "cancelled" });
      return {
        state: "stopped",
        exitCode: 0,
        statePath,
        transcriptPath,
        snapshot: snap,
      };
    })();

    return stopPromise;
  };

  try {
    let promptText;
    try {
      promptText = fs.readFileSync(resolvedPromptFile, "utf8").replace(/^\uFEFF/, "");
    } catch (err) {
      const snap = commitTerminal("failed", { error: `Failed to read prompt file ${resolvedPromptFile}: ${err.message}` });
      return { state: "failed", exitCode: 1, statePath, transcriptPath, snapshot: snap };
    }

    if (fs.existsSync(stopFile)) {
      const snap = commitTerminal("stopped", { stopReason: "cancelled" });
      return { state: "stopped", exitCode: 0, statePath, transcriptPath, snapshot: snap };
    }

    onSignal = () => {
      void initiateStop();
    };
    process.on("SIGTERM", onSignal);
    process.on("SIGINT", onSignal);

    const checkStopFile = () => {
      if (!stopping && !terminalReached && fs.existsSync(stopFile)) {
        void initiateStop();
      }
    };

    try {
      stopWatcher = fs.watch(path.dirname(stopFile), (_event, filename) => {
        if (!filename || filename === stopBasename) {
          checkStopFile();
        }
      });
      stopWatcher.on("error", () => {});
    } catch {}
    stopPollTimer = setInterval(checkStopFile, stopPollMs);
    stopPollTimer.unref?.();

    const childEnv = { ...baseEnv };
    if (cli === "agy" && childEnv.AGY_CLI_DISABLE_AUTO_UPDATE === undefined) {
      childEnv.AGY_CLI_DISABLE_AUTO_UPDATE = "true";
    }
    for (const [key, value] of envEntries) {
      childEnv[key] = value;
    }

    const cmd = agentCommand ?? buildAgentCommand({ cli, model, effort }, childEnv);
    child = spawn(cmd.command, cmd.args, {
      cwd: resolvedCwd,
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32",
    });

    if (typeof child.pid === "number") {
      stateObj.agentPid = child.pid;
      flushState(true);
    }

    let exitSettled = false;
    const notifyAbnormalExit = (info) => {
      if (exitSettled) return;
      exitSettled = true;
      childExited = true;
      childExitInfo = info;
      resolveChildExit(info);
      if (!promptCompleted) {
        const desc = stopping
          ? "ACP worker stopped"
          : info.error
            ? `Agent process error: ${info.error.message}`
            : `Agent process exited unexpectedly (${info.signal ? `signal ${info.signal}` : `code ${info.code}`})`;
        conn?.failPending(new Error(desc));
      }
    };

    child.once("error", (err) => {
      notifyAbnormalExit({ code: null, signal: null, error: err });
    });

    child.once("close", (code, signal) => {
      notifyAbnormalExit({ code, signal, error: null });
    });

    child.once("exit", (code, signal) => {
      childExited = true;
      childExitInfo = { code, signal, error: null };
      // Allow buffered stdout/stderr chunks to flush before failing in-flight requests if close stalls.
      setTimeout(() => {
        notifyAbnormalExit(childExitInfo);
      }, 50).unref?.();
    });

    conn = createAcpConnection(child, {
      onStderr(chunk) {
        stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL_LIMIT);
      },
      onNotification(method, params) {
        if (method !== "session/update" || terminalReached) return;
        const update = params && typeof params === "object" && "update" in params ? params.update : params;
        fs.appendFileSync(transcriptPath, `${JSON.stringify({ at: now(), update })}\n`, "utf8");
        flushState(false);
      },
      onRequest(method, params) {
        if (method !== "session/request_permission") {
          const err = new Error(`Unsupported ACP client method: ${method}`);
          err.rpcCode = -32601;
          throw err;
        }
        if (stopping) {
          return { outcome: { outcome: "cancelled" } };
        }
        const chosen = pickAllowOption(params?.options);
        if (!chosen) {
          return { outcome: { outcome: "cancelled" } };
        }
        return { outcome: { outcome: "selected", optionId: chosen.optionId } };
      },
    });

    await conn.request(
      "initialize",
      {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientCapabilities: {},
        clientInfo: { name: "antifan-acp-worker", version: "1.0.0" },
      },
      initTimeoutMs,
    );
    if (stopping) return await initiateStop();

    const newSessionRes = await conn.request("session/new", { cwd: resolvedCwd, mcpServers: [] }, sessionNewTimeoutMs);
    if (stopping) return await initiateStop();

    const sessionId = typeof newSessionRes?.sessionId === "string" && newSessionRes.sessionId ? newSessionRes.sessionId : null;
    if (!sessionId) {
      throw new Error("ACP session/new returned no sessionId");
    }
    stateObj.sessionId = sessionId;

    await applySessionOptions(conn, sessionId, newSessionRes, { cli, model, effort, configTimeoutMs });
    if (stopping) return await initiateStop();

    stateObj.state = "running";
    flushState(true);

    promptInFlight = true;
    const promptPromise = conn.request(
      "session/prompt",
      {
        sessionId,
        prompt: [{ type: "text", text: promptText }],
      },
      0,
    );
    promptSettledPromise = promptPromise.then(
      () => {},
      () => {},
    );

    const promptRes = await promptPromise;
    promptInFlight = false;
    if (stopping) return await initiateStop();

    promptCompleted = true;
    try {
      child.stdin?.end();
    } catch {}
    if (!childExited) {
      await waitWithTimeout(childExitPromise, exitGraceMs);
    }
    if (!childExited && child.pid) {
      await killProcessTree(child.pid);
      await waitWithTimeout(childExitPromise, 2_000);
    }

    const stopReason = typeof promptRes?.stopReason === "string" && promptRes.stopReason ? promptRes.stopReason : "end_turn";
    const snap = commitTerminal("done", { stopReason });
    return {
      state: "done",
      exitCode: 0,
      statePath,
      transcriptPath,
      snapshot: snap,
    };
  } catch (err) {
    promptInFlight = false;
    if (stopping) {
      return await initiateStop();
    }
    if (child?.pid && !childExited) {
      await killProcessTree(child.pid);
      await waitWithTimeout(childExitPromise, 2_000);
    }
    const snap = commitTerminal("failed", { error: formatWorkerError(err, stderrTail) });
    return {
      state: "failed",
      exitCode: 1,
      statePath,
      transcriptPath,
      snapshot: snap,
    };
  } finally {
    cleanupWatchers();
  }
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err.message}\n${usageText()}\n`);
    process.exitCode = 2;
    return;
  }

  if (parsed.mode === "help") {
    process.stdout.write(`${usageText()}\n`);
    process.exitCode = 0;
    return;
  }

  if (parsed.mode === "stop") {
    const res = await requestStop(parsed);
    process.stdout.write(`${JSON.stringify(res)}\n`);
    process.exitCode = res.exitCode;
    return;
  }

  const res = await runAcpWorker(parsed);
  process.exitCode = res.exitCode;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main().catch((err) => {
    process.stderr.write(`${err?.stack || err}\n`);
    process.exitCode = 1;
  });
}
