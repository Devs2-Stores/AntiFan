// agy-activity.mjs - shared reader & classifier for `<runs>/<terminalId>.agy.json`
// written by the AntiFan Antigravity (agy) lifecycle hook.

import * as fs from "node:fs";
import * as path from "node:path";

export const AGY_ACTIVITY_SCHEMA = "antifan-agy-activity/1";
export const DEFAULT_DATA_ROOT = "E:/Work/.antifan-data";
export const DEFAULT_RUNS_DIR = "E:/Work/.antifan-data/runtime/runs";

const VALID_STATES = new Set(["thinking", "tool", "idle", "stopped"]);
const TRANSIENT_READ_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);

function isSafeTerminalId(terminalId) {
  return (
    typeof terminalId === "string" &&
    terminalId.length > 0 &&
    terminalId.length <= 128 &&
    terminalId !== "." &&
    terminalId !== ".." &&
    /^[A-Za-z0-9._-]+$/.test(terminalId)
  );
}

/**
 * Resolve `<runs>` directory using the same precedence as `worker-status.mjs` and `leader-job.mjs`:
 * explicit `runsDir` > `LEADER_RUNS_DIR` > `<ANTIFAN_DATA_ROOT>/runtime/runs` > default data root.
 */
export function resolveRunsDir({ runsDir, env = process.env } = {}) {
  if (typeof runsDir === "string" && runsDir.trim()) return path.resolve(runsDir.trim());
  const envRuns = env.LEADER_RUNS_DIR?.trim();
  if (envRuns) return path.resolve(envRuns);
  const dataRoot = env.ANTIFAN_DATA_ROOT?.trim();
  if (dataRoot) return path.join(path.resolve(dataRoot), "runtime", "runs");
  return path.resolve(DEFAULT_RUNS_DIR);
}

export function agyActivityPath(terminalId, opts = {}) {
  if (!isSafeTerminalId(terminalId)) return null;
  return path.join(resolveRunsDir(opts), `${terminalId}.agy.json`);
}

/**
 * Read `<runs>/<terminalId>.agy.json`. Returns the parsed activity object or `null` when
 * the terminal id is invalid, the file is missing/unreadable/corrupt, or the schema does not match.
 */
export function readAgyActivity(terminalId, opts = {}) {
  const filePath = agyActivityPath(terminalId, opts);
  if (!filePath) return null;

  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (
        parsed &&
        typeof parsed === "object" &&
        !Array.isArray(parsed) &&
        parsed.schema === AGY_ACTIVITY_SCHEMA
      ) {
        return parsed;
      }
      return null;
    } catch (err) {
      if (attempt < 2 && TRANSIENT_READ_CODES.has(err?.code)) {
        try {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
        } catch {
          // ignore if Atomics.wait is unavailable
        }
        continue;
      }
      return null;
    }
  }
  return null;
}

/**
 * Classify a parsed agy activity record into one of:
 *   `working` | `waiting_tool` | `idle_prompt` | `stopped` | `unknown`
 *
 * Orca invariant: silence never proves exit. A long-running tool (`PreToolUse` with no
 * `PostToolUse`, `state === "tool"`) remains `waiting_tool` regardless of how long `now`
 * has advanced past `toolStartedAt` or `lastEventAt`.
 */
export function classifyAgyActivity(obj, now = Date.now()) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return "unknown";
  if (obj.schema !== AGY_ACTIVITY_SCHEMA) return "unknown";
  if (typeof obj.state !== "string" || !VALID_STATES.has(obj.state)) return "unknown";

  // Keep `now` validated so callers passing an explicit clock behave deterministically,
  // while never turning silence during an active thinking/tool state into `stopped`.
  const _nowMs = typeof now === "number" && Number.isFinite(now) ? now : Date.now();
  void _nowMs;

  if (obj.state === "stopped") return "stopped";
  if (obj.state === "tool") return "waiting_tool";
  if (obj.state === "thinking") return "working";

  // obj.state === "idle": Stop writes `lastEvent: "Stop"` and `stopAt`; PostInvocation is idle at prompt.
  if (obj.lastEvent === "Stop") return "stopped";
  if (typeof obj.stopAt === "string" && obj.stopAt.trim() && obj.lastEvent !== "PostInvocation") {
    return "stopped";
  }
  return "idle_prompt";
}
