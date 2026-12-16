// worker-nudge.mjs - one keystroke or one line of text into a worker pane that stopped.
//
// nudgeEnter: a prompt typed with a trailing "\r" can land in OMP's input box without being submitted (a paste burst
// swallows the carriage return). `leader-job.mjs wait` calls it once per round before it calls the worker undelivered,
// and once to accept an Agy workspace-trust dialog for the round's own cwd.
// nudgeText: an Agy worker that stopped on a transient API error or parked at its input box without a report gets one
// line telling it to carry on (`leader-job.mjs wait` sends at most two per round).
// Both act only from a marked Leader terminal (the MCP proxy acts as the env terminal) on a worker of that Leader, and
// never retry: a TERMINAL_BUSY / refusal answer is returned as `error` and the caller decides.
// Result: { sent: true } | { sent: false, skipped: "reason" } | { sent: false, error: "CODE: message" }.

import { McpStdio } from "./close-worker.mjs";
import { defaultDirs, readRegistry } from "./fleet-watch.mjs";

async function writeToWorker(terminal, args, env, deps) {
  const own = env.ANTIFAN_TERMINAL_SESSION_ID || null;
  const registry = (deps.readRegistry ?? readRegistry)(defaultDirs(env).configDir);
  if (!own || !registry || !Array.isArray(registry.leaders) || !registry.leaders.includes(own)) {
    return { sent: false, skipped: "not run from a marked Leader terminal" };
  }
  if (registry.workers?.[terminal]?.leaderId !== own) return { sent: false, skipped: `${terminal} is not a worker of ${own}` };
  const mcp = deps.mcp ?? new McpStdio();
  try {
    if (!deps.mcp) await mcp.start();
    await mcp.call("terminal.write", { sessionId: terminal, ...args });
    return { sent: true };
  } catch (e) {
    return { sent: false, error: `${e.code ?? "ERROR"}: ${String(e.message ?? e).slice(0, 200)}` };
  } finally {
    if (!deps.mcp) mcp.stop();
  }
}

export function nudgeEnter(terminal, env = process.env, deps = {}) {
  return writeToWorker(terminal, { key: "enter" }, env, deps);
}

export function nudgeText(terminal, text, env = process.env, deps = {}) {
  const normalized = String(text ?? "").replace(/[\r\n]+$/g, "");
  return writeToWorker(terminal, { input: `${normalized}\r` }, env, deps);
}
