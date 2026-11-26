// worker-nudge.mjs - press Enter once in a worker pane whose input never started a run.
//
// A prompt typed with a trailing "\r" can land in OMP's input box without being submitted (a paste burst swallows the
// carriage return). `leader-job.mjs wait` calls nudgeEnter once per round before it calls the worker undelivered.
// It only acts from a marked Leader terminal (the MCP proxy acts as the env terminal) on a worker of that Leader, and
// never retries: a TERMINAL_BUSY / refusal answer is returned as `error` and the caller goes on to the undelivered verdict.
// Result: { sent: true } | { sent: false, skipped: "reason" } | { sent: false, error: "CODE: message" }.

import { McpStdio } from "./close-worker.mjs";
import { defaultDirs, readRegistry } from "./fleet-watch.mjs";

export async function nudgeEnter(terminal, env = process.env, deps = {}) {
  const own = env.ANTIFAN_TERMINAL_SESSION_ID || null;
  const registry = (deps.readRegistry ?? readRegistry)(defaultDirs(env).configDir);
  if (!own || !registry || !Array.isArray(registry.leaders) || !registry.leaders.includes(own)) {
    return { sent: false, skipped: "not run from a marked Leader terminal" };
  }
  if (registry.workers?.[terminal]?.leaderId !== own) return { sent: false, skipped: `${terminal} is not a worker of ${own}` };
  const mcp = deps.mcp ?? new McpStdio();
  try {
    if (!deps.mcp) await mcp.start();
    await mcp.call("terminal.write", { sessionId: terminal, key: "enter" });
    return { sent: true };
  } catch (e) {
    return { sent: false, error: `${e.code ?? "ERROR"}: ${String(e.message ?? e).slice(0, 200)}` };
  } finally {
    if (!deps.mcp) mcp.stop();
  }
}
