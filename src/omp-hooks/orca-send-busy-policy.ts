/**
 * Busy-target guard policy for `orca orchestration send`.
 *
 * Pure Node built-ins only so both the bundled OMP pre-hook
 * (`src/omp-hooks/orca-send-busy-gate.ts`) and the self-contained AGY twin
 * (`src/agy-hooks/antifan-leader-guard-agy.mjs`) enforce identical rules:
 *
 * 1. Scope: ONLY actual shell invocations of `orca orchestration send`
 *    targeting `--to dispatch:<id>` or `--to bot:<name|uuid>` (excluding
 *    `--chat new`, `--help`, and non-send commands or prose mentions).
 * 2. Dispatch target: inspects `orca orchestration worker-show --dispatch <id> --json`;
 *    blocks when the worker is live and actively working, allows when stopped/idle/finished/dead.
 * 3. Bot target: inspects `orca bot chats --bot <name|uuid> --json` (with UUID fallback via
 *    `orca bot list --json`); blocks when the target chat (explicit `--chat <id>` or default
 *    Home Chat `home: true`) had activity within the busy window (default 10 minutes).
 * 4. Emergency override: `ORCA_SEND_FORCE=1` requires a non-empty `ORCA_SEND_FORCE_REASON`
 *    (from process env or inline shell assignment). Missing reason stays blocked.
 * 5. Audit JSONL: appends one redacted line per `blocked` or `forced` decision to
 *    `<dataRoot>/runtime/orca-send-busy-gate.jsonl` (overridable via `ANTIFAN_SEND_BUSY_LOG_PATH`).
 * 6. Fail-open: CLI errors, timeouts, or corrupt JSON never crash or hang the hook.
 */

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

export const ORCA_SEND_BUSY_CODE = "REFUSED_SEND_BUSY";
export const DEFAULT_BUSY_WINDOW_MS = 10 * 60 * 1000;
export const DEFAULT_INSPECT_TIMEOUT_MS = 5_000;

const DEFAULT_DATA_ROOT = "E:/Work/.antifan-data";
const LOG_FILE_NAME = "orca-send-busy-gate.jsonl";
const LOG_ROTATE_BYTES = 5 * 1024 * 1024;
const MAX_NESTED_SHELL_DEPTH = 3;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHELL_SKIP_WORDS = new Set(["call", "command", "exec", "nohup", "time", "env", "sudo", "&"]);
const NESTED_SHELL_WORDS = new Set(["bash", "sh", "zsh", "dash", "ksh", "cmd", "powershell", "pwsh"]);
const NESTED_SHELL_FLAG_RE = /^(?:-[a-z]*c|\/[ck]|-command)$/i;
const REDIRECT_TOKEN_RE = /^(?:\d*|&)(?:>>?|<)(.*)$/;
const POSIX_ASSIGN_RE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/;
const PS_ASSIGN_INLINE_RE = /^\$env:([A-Za-z_][A-Za-z0-9_]*)=(.*)$/i;
const PS_ENV_VAR_RE = /^\$env:([A-Za-z_][A-Za-z0-9_]*)$/i;
const SECRET_REDACT_RE =
  /(?:Bearer\s+[A-Za-z0-9._~+/=-]+|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*|(?:token|cookie|password|secret|api[_-]?key|authorization)\s*[:=]\s*[^\s,;]+)/gi;

const ORCA_SEND_BOOL_FLAGS = new Set(["--help", "-h", "--json", "--full", "--interrupt"]);
const ORCA_GLOBAL_VALUE_FLAGS = new Set(["--pairing-code", "--environment"]);
const ORCA_GLOBAL_BOOL_FLAGS = new Set(["--help", "-h", "--json"]);

const STOPPED_WORKER_STATES = new Set([
  "finished",
  "completed",
  "done",
  "idle",
  "exited",
  "stopped",
  "closed",
  "failed",
  "dead",
  "lost",
  "abandoned",
  "cancelled",
  "canceled",
  "settled",
  "succeeded",
  "terminated",
  "waiting_for_input",
]);

const DEAD_LIVENESS_VALUES = new Set([
  "dead",
  "exited",
  "stopped",
  "closed",
  "lost",
  "offline",
  "gone",
  "terminated",
  "exited_cleanly",
]);

const STOPPED_TERMINAL_STATES = new Set([
  "exited",
  "closed",
  "stopped",
  "dead",
  "released",
  "gone",
]);

const ACTIVE_WORKER_ACTIVITIES = new Set([
  "working",
  "running",
  "busy",
  "active",
  "thinking",
  "in_progress",
  "starting",
  "streaming",
]);

const ACTIVE_FALLBACK_STATES = new Set([
  "running",
  "working",
  "busy",
  "active",
  "in_progress",
  "dispatched",
  "ready",
  "starting",
]);

export type Env = Record<string, string | undefined>;
export type GateRuntime = "omp" | "agy";
export type TargetKind = "dispatch" | "bot";

export interface ParsedOrcaSendCommand {
  targetKind: TargetKind;
  targetId: string;
  rawTo: string;
  chat: string | null;
  type: string | null;
  isRemote: boolean;
  inlineEnv: Record<string, string>;
}

export interface OrcaCliResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  error?: string;
}

export type OrcaCliRunner = (args: string[], options: { timeoutMs: number; env: Env }) => OrcaCliResult;

export interface OrcaSendBusyLogEntry {
  ts: string;
  runtime: GateRuntime;
  action: "blocked" | "forced";
  target: string;
  targetKind: TargetKind;
  chatId: string | null;
  lastActivityMinutes: number | null;
  workerState: string | null;
  reason: string;
  forceReason: string | null;
}

export type OrcaSendBusyDecision =
  | { decision: "allow"; logEntry?: OrcaSendBusyLogEntry }
  | { decision: "block"; code: string; reason: string; logEntry: OrcaSendBusyLogEntry };

export interface EvaluateOrcaSendBusyOptions {
  command: string;
  runtime: GateRuntime;
  env?: Env;
  now?: number;
  windowMs?: number;
  timeoutMs?: number;
  runOrca?: OrcaCliRunner;
  writeLog?: boolean;
  onWarn?: (message: string) => void;
}

function recordOf(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function stripHeredocs(text: string): string {
  return text
    .replace(/<<-?[ \t]*(["']?)([A-Za-z_][\w.-]*)\1([^\n]*)\n[\s\S]*?\n[ \t]*\2(?=\r?\n|$)/g, (_all, _q, _tag, tail: string) => `${tail}\n`)
    .replace(/@(["'])[ \t]*\r?\n[\s\S]*?\r?\n\1@/g, '""');
}

function splitShellSegments(text: string): string[][] {
  const segments: string[][] = [];
  let words: string[] = [];
  let word = "";
  let hasWord = false;
  let quote: string | null = null;

  const endWord = (): void => {
    if (hasWord) words.push(word);
    word = "";
    hasWord = false;
  };
  const endSegment = (): void => {
    endWord();
    if (words.length > 0) segments.push(words);
    words = [];
  };

  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charAt(i);
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      } else if (ch === "\\" && quote === '"' && (text.charAt(i + 1) === '"' || text.charAt(i + 1) === "\\")) {
        word += text.charAt(i + 1);
        i += 1;
      } else {
        word += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasWord = true;
    } else if (/\s/.test(ch) && ch !== "\n" && ch !== "\r") {
      endWord();
    } else if (ch === ";" || ch === "\n" || ch === "\r" || ch === "|") {
      endSegment();
    } else if (ch === "&") {
      if (text.charAt(i - 1) === ">" || text.charAt(i + 1) === ">") {
        word += ch;
        hasWord = true;
      } else if (
        !hasWord &&
        words.length === 0 &&
        text.charAt(i - 1) !== "&" &&
        text.charAt(i + 1) !== "&" &&
        /\s/.test(text.charAt(i + 1) || " ")
      ) {
        // PowerShell call operator at segment start: `& "C:\...\orca.exe" ...`
        words.push("&");
      } else {
        endSegment();
      }
    } else {
      word += ch;
      hasWord = true;
    }
  }
  endSegment();
  return segments;
}

function stripRedirects(words: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i] ?? "";
    const match = REDIRECT_TOKEN_RE.exec(word);
    if (match === null) {
      out.push(word);
      continue;
    }
    if ((match[1] ?? "") === "") i += 1;
  }
  return out;
}

function baseCommandName(token: string): string {
  const clean = token.replace(/^[({]+|[)}]+$/g, "");
  const parts = clean.split(/[\\/]/);
  const last = parts[parts.length - 1] ?? "";
  return last.toLowerCase().replace(/\.(?:cmd|exe|ps1|bat)$/, "");
}

function isOrcaBinaryToken(token: string): boolean {
  const clean = token.replace(/^[({]+|[)}]+$/g, "");
  if (!clean) return false;
  const parts = clean.split(/[\\/]/);
  const file = parts[parts.length - 1] ?? "";
  return /^orca(?:\.(?:exe|cmd|bat|ps1))?$/i.test(file);
}

function parseStandaloneAssignment(words: string[]): Record<string, string> | null {
  if (words.length === 0) return null;
  // PowerShell: `$env:KEY = VALUE` (split across 3 tokens)
  if (words.length === 3 && words[1] === "=") {
    const m = PS_ENV_VAR_RE.exec(words[0] ?? "");
    if (m?.[1]) return { [m[1]]: words[2] ?? "" };
  }
  // PowerShell: `$env:KEY=VALUE` (1 token)
  if (words.length === 1) {
    const ps = PS_ASSIGN_INLINE_RE.exec(words[0] ?? "");
    if (ps?.[1]) return { [ps[1]]: ps[2] ?? "" };
  }
  // POSIX: `[export] KEY=VALUE [KEY2=VALUE2 ...]`
  const start = (words[0] ?? "").toLowerCase() === "export" ? 1 : 0;
  if (start >= words.length) return null;
  const parsed: Record<string, string> = {};
  for (let i = start; i < words.length; i += 1) {
    const m = POSIX_ASSIGN_RE.exec(words[i] ?? "");
    if (!m?.[1]) return null;
    parsed[m[1]] = m[2] ?? "";
  }
  return Object.keys(parsed).length > 0 ? parsed : null;
}

function parseOrcaSendArgs(args: string[], inlineEnv: Record<string, string>): ParsedOrcaSendCommand | null {
  let idx = 0;
  let isRemote = false;

  while (idx < args.length) {
    const token = args[idx] ?? "";
    const lower = token.toLowerCase();
    if (ORCA_GLOBAL_BOOL_FLAGS.has(lower)) {
      if (lower === "--help" || lower === "-h") return null;
      idx += 1;
      continue;
    }
    const eq = lower.indexOf("=");
    const flagName = eq >= 0 ? lower.slice(0, eq) : lower;
    if (ORCA_GLOBAL_VALUE_FLAGS.has(flagName)) {
      const val = eq >= 0 ? token.slice(eq + 1) : (args[idx + 1] ?? "");
      if (flagName === "--pairing-code" || (flagName === "--environment" && val.trim().toLowerCase() !== "local")) {
        isRemote = true;
      }
      idx += eq >= 0 ? 1 : 2;
      continue;
    }
    break;
  }

  const sub0 = (args[idx] ?? "").toLowerCase();
  const sub1 = (args[idx + 1] ?? "").toLowerCase();
  if (sub0 !== "orchestration" || sub1 !== "send") return null;

  const rest = args.slice(idx + 2);
  let rawTo: string | null = null;
  let chat: string | null = null;
  let type: string | null = null;

  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i] ?? "";
    const lower = token.toLowerCase();
    if (lower === "--help" || lower === "-h") return null;
    if (!token.startsWith("-") || token === "-") continue;
    if (ORCA_SEND_BOOL_FLAGS.has(lower)) continue;

    const eq = token.indexOf("=");
    const flag = (eq >= 0 ? token.slice(0, eq) : token).toLowerCase();
    let value: string;
    if (eq >= 0) {
      value = token.slice(eq + 1);
    } else {
      if (i + 1 >= rest.length) break;
      value = rest[i + 1] ?? "";
      i += 1;
    }

    if (flag === "--to") {
      rawTo = value.trim();
    } else if (flag === "--chat") {
      chat = value.trim();
    } else if (flag === "--type") {
      type = value.trim().toLowerCase();
    } else if (flag === "--on" || flag === "--on-client" || flag === "--pairing-code") {
      isRemote = true;
    } else if (flag === "--environment" && value.trim().toLowerCase() !== "local") {
      isRemote = true;
    }
  }

  if (!rawTo) return null;
  if (chat !== null && chat.toLowerCase() === "new") return null;

  const dispatchMatch = /^dispatch:(.+)$/i.exec(rawTo);
  if (dispatchMatch?.[1]?.trim()) {
    return {
      targetKind: "dispatch",
      targetId: dispatchMatch[1].trim(),
      rawTo,
      chat,
      type,
      isRemote,
      inlineEnv,
    };
  }

  const botMatch = /^bot:(.+)$/i.exec(rawTo);
  if (botMatch?.[1]?.trim()) {
    return {
      targetKind: "bot",
      targetId: botMatch[1].trim(),
      rawTo,
      chat,
      type,
      isRemote,
      inlineEnv,
    };
  }

  return null;
}

function collectOrcaSendCommands(
  source: string,
  inheritedEnv: Record<string, string>,
  depth: number,
  out: ParsedOrcaSendCommand[],
): void {
  const lineEnv: Record<string, string> = { ...inheritedEnv };
  for (const raw of splitShellSegments(stripHeredocs(source))) {
    const words = stripRedirects(raw);
    if (words.length === 0) continue;

    const standalone = parseStandaloneAssignment(words);
    if (standalone !== null) {
      Object.assign(lineEnv, standalone);
      continue;
    }

    const segEnv: Record<string, string> = { ...lineEnv };
    let i = 0;
    while (i < words.length) {
      const token = (words[i] ?? "").replace(/^[({]+/, "");
      if (!token) {
        i += 1;
        continue;
      }
      const posix = POSIX_ASSIGN_RE.exec(token);
      if (posix?.[1]) {
        segEnv[posix[1]] = posix[2] ?? "";
        i += 1;
        continue;
      }
      const psInline = PS_ASSIGN_INLINE_RE.exec(token);
      if (psInline?.[1]) {
        segEnv[psInline[1]] = psInline[2] ?? "";
        i += 1;
        continue;
      }
      const lower = token.toLowerCase();
      if (SHELL_SKIP_WORDS.has(lower)) {
        i += 1;
        if (lower === "env") {
          while (i < words.length && (words[i] ?? "").startsWith("-")) i += 1;
        }
        continue;
      }
      break;
    }

    const head = (words[i] ?? "").replace(/^[({]+/, "");
    if (!head) continue;

    if (isOrcaBinaryToken(head)) {
      const parsed = parseOrcaSendArgs(words.slice(i + 1), segEnv);
      if (parsed !== null) out.push(parsed);
      continue;
    }

    const base = baseCommandName(head);
    if (NESTED_SHELL_WORDS.has(base) && depth < MAX_NESTED_SHELL_DEPTH) {
      const rest = words.slice(i + 1);
      const flagIdx = rest.findIndex((word) => NESTED_SHELL_FLAG_RE.test(word));
      if (flagIdx >= 0) {
        const nestedPayload = rest.slice(flagIdx + 1).join(" ");
        if (nestedPayload.trim().length > 0) {
          collectOrcaSendCommands(nestedPayload, segEnv, depth + 1, out);
        }
      }
    }
  }
}

/** Extract every actionable `orca orchestration send --to dispatch:*|bot:*` command from shell text. */
export function extractOrcaSendCommands(command: string): ParsedOrcaSendCommand[] {
  if (typeof command !== "string" || !/orca/i.test(command) || !/orchestration/i.test(command) || !/send/i.test(command)) {
    return [];
  }
  const out: ParsedOrcaSendCommand[] = [];
  collectOrcaSendCommands(command, {}, 0, out);
  return out;
}

export function resolveDataRoot(env: Env = process.env): string {
  const dataRoot = env.ANTIFAN_DATA_ROOT?.trim();
  if (dataRoot) return path.resolve(dataRoot);
  const configDir = env.ANTIFAN_CONFIG_DIR?.trim();
  if (configDir) return path.dirname(path.resolve(configDir));
  return path.resolve(DEFAULT_DATA_ROOT);
}

export function resolveOrcaSendBusyLogPath(env: Env = process.env): string {
  const override = env.ANTIFAN_SEND_BUSY_LOG_PATH?.trim();
  if (override) return path.resolve(override);
  return path.join(resolveDataRoot(env), "runtime", LOG_FILE_NAME);
}

export function resolveBusyWindowMs(env: Env = process.env, explicitMs?: number): number {
  if (typeof explicitMs === "number" && Number.isFinite(explicitMs) && explicitMs > 0) {
    return explicitMs;
  }
  const raw = env.ANTIFAN_SEND_BUSY_WINDOW_MS?.trim();
  if (raw) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return DEFAULT_BUSY_WINDOW_MS;
}

export function resolveInspectTimeoutMs(env: Env = process.env, explicitMs?: number): number {
  if (typeof explicitMs === "number" && Number.isFinite(explicitMs) && explicitMs > 0) {
    return Math.min(15_000, Math.max(500, Math.floor(explicitMs)));
  }
  const raw = env.ANTIFAN_SEND_BUSY_TIMEOUT_MS?.trim();
  if (raw) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) return Math.min(15_000, Math.max(500, Math.floor(parsed)));
  }
  return DEFAULT_INSPECT_TIMEOUT_MS;
}

export function resolveOrcaBin(env: Env = process.env): string {
  const override = env.ANTIFAN_ORCA_BIN?.trim();
  if (override) return override;
  if (process.platform === "win32") {
    const localAppData = env.LOCALAPPDATA?.trim();
    if (localAppData) {
      const candidate = path.join(localAppData, "Programs", "orca", "resources", "bin", "orca.exe");
      if (fs.existsSync(candidate)) return candidate;
    }
    return "orca.exe";
  }
  return "orca";
}

export function defaultRunOrca(args: string[], options: { timeoutMs: number; env: Env }): OrcaCliResult {
  const bin = resolveOrcaBin(options.env);
  const isNodeScript = /\.(?:mjs|cjs|js)$/i.test(bin);
  const execPath = isNodeScript ? process.execPath : bin;
  const execArgs = isNodeScript ? [bin, ...args] : args;
  try {
    const stdout = execFileSync(execPath, execArgs, {
      encoding: "utf8",
      timeout: options.timeoutMs,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { ok: true, stdout: typeof stdout === "string" ? stdout : "", stderr: "", exitCode: 0 };
  } catch (err) {
    const e = err as {
      stdout?: string | Buffer;
      stderr?: string | Buffer;
      status?: number | null;
      code?: string;
      message?: string;
    };
    const stdout = typeof e.stdout === "string" ? e.stdout : Buffer.isBuffer(e.stdout) ? e.stdout.toString("utf8") : "";
    const stderr = typeof e.stderr === "string" ? e.stderr : Buffer.isBuffer(e.stderr) ? e.stderr.toString("utf8") : "";
    return {
      ok: false,
      stdout,
      stderr,
      exitCode: typeof e.status === "number" ? e.status : null,
      error: e.code || e.message || "orca CLI failed",
    };
  }
}

export function sanitizeTextForLog(raw: string, maxLen = 200): string {
  const collapsed = String(raw ?? "")
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
    .replace(SECRET_REDACT_RE, "[REDACTED]")
    .replace(/\s+/g, " ")
    .trim();
  return collapsed.length > maxLen ? `${collapsed.slice(0, maxLen - 1)}…` : collapsed;
}

export function appendOrcaSendBusyLog(entry: OrcaSendBusyLogEntry, env: Env = process.env): boolean {
  try {
    const logPath = resolveOrcaSendBusyLogPath(env);
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    try {
      const stat = fs.statSync(logPath);
      if (stat.size > LOG_ROTATE_BYTES) {
        const rotated = /\.jsonl$/i.test(logPath) ? logPath.replace(/\.jsonl$/i, ".1.jsonl") : `${logPath}.1`;
        fs.renameSync(logPath, rotated);
      }
    } catch {
      // file does not exist yet or cannot be rotated
    }
    const cleanEntry: OrcaSendBusyLogEntry = {
      ts: entry.ts,
      runtime: entry.runtime,
      action: entry.action,
      target: sanitizeTextForLog(entry.target, 160),
      targetKind: entry.targetKind,
      chatId: entry.chatId ? sanitizeTextForLog(entry.chatId, 96) : null,
      lastActivityMinutes:
        typeof entry.lastActivityMinutes === "number" && Number.isFinite(entry.lastActivityMinutes) && entry.lastActivityMinutes >= 0
          ? Math.floor(entry.lastActivityMinutes)
          : null,
      workerState: entry.workerState ? sanitizeTextForLog(entry.workerState, 64) : null,
      reason: sanitizeTextForLog(entry.reason, 80),
      forceReason: entry.forceReason ? sanitizeTextForLog(entry.forceReason, 200) : null,
    };
    fs.writeFileSync(logPath, `${JSON.stringify(cleanEntry)}\n`, { encoding: "utf8", flag: "a" });
    return true;
  } catch {
    return false;
  }
}

function parseJsonFromOutput(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const direct = JSON.parse(trimmed);
    if (direct && typeof direct === "object" && !Array.isArray(direct)) {
      return direct as Record<string, unknown>;
    }
  } catch {
    // fallback: locate outer JSON object when CLI emits trailing error line
  }
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const sliced = JSON.parse(trimmed.slice(start, end + 1));
    if (sliced && typeof sliced === "object" && !Array.isArray(sliced)) {
      return sliced as Record<string, unknown>;
    }
  } catch {
    return null;
  }
  return null;
}

export function parseTimestampMs(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) && value > 0 ? value : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d+$/.test(trimmed)) {
      const num = Number(trimmed);
      return Number.isFinite(num) && num > 0 ? num : null;
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

export function parseRelativeActivityMinutes(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const text = value.trim().toLowerCase();
  if (!text) return null;
  if (text === "just now" || text === "now" || text === "<1m ago" || text === "< 1m ago") return 0;
  const sec = /^(\d+)\s*(?:s|sec|secs|second|seconds)\b/.exec(text);
  if (sec?.[1]) return 0;
  const min = /^(\d+)\s*(?:m|min|mins|minute|minutes)\b/.exec(text);
  if (min?.[1]) {
    const n = Number(min[1]);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
  }
  const hr = /^(\d+)\s*(?:h|hr|hrs|hour|hours)\b/.exec(text);
  if (hr?.[1]) {
    const n = Number(hr[1]);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) * 60 : null;
  }
  const day = /^(\d+)\s*(?:d|day|days)\b/.exec(text);
  if (day?.[1]) {
    const n = Number(day[1]);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) * 1440 : null;
  }
  return null;
}

function strLower(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

export interface DispatchInspection {
  busy: boolean;
  workerState: string | null;
  lastActivityMinutes: number | null;
}

export function interpretWorkerShowPayload(payload: Record<string, unknown>, now: number): DispatchInspection | null {
  if (payload.ok === false) return null;
  const result = recordOf(payload.result ?? payload);
  if (Object.keys(result).length === 0) return null;

  const dispatchObj = recordOf(result.dispatch);
  const workerObj = recordOf(result.worker);
  const projectionObj = recordOf(result.projection);
  const stageObj = recordOf(projectionObj.stage);
  const livenessObj = recordOf(projectionObj.liveness);
  const evidenceObj = recordOf(projectionObj.evidence);
  const resourceObj = recordOf(projectionObj.resource);
  const observationObj = recordOf(result.observation);

  const completedAt = result.completedAt ?? dispatchObj.completedAt;
  const activity = strLower(result.activity ?? stageObj.activity);
  const state = strLower(result.state ?? workerObj.state ?? stageObj.worker);
  const dispatchStatus = strLower(dispatchObj.status ?? stageObj.dispatch);
  const outcome = strLower(result.outcome ?? projectionObj.outcome);
  const liveness = strLower(
    typeof result.liveness === "string"
      ? result.liveness
      : (recordOf(result.liveness).verdict ?? livenessObj.verdict ?? observationObj.status),
  );
  const terminalState = strLower(result.terminalState ?? resourceObj.terminalState);

  const labelParts = [liveness, activity || state || dispatchStatus].filter(Boolean);
  const workerState = labelParts.length > 0 ? labelParts.join("/") : null;

  let lastActivityMinutes: number | null = null;
  const tsCandidates = [
    result.lastActivityAt,
    evidenceObj.lastObservedAt,
    livenessObj.observedAt,
    workerObj.updatedAt,
    result.updatedAt,
    dispatchObj.lastHeartbeatAt,
    dispatchObj.dispatchedAt,
  ];
  for (const cand of tsCandidates) {
    const ts = parseTimestampMs(cand);
    if (ts !== null) {
      const ageMs = Math.max(0, now - ts);
      if (Number.isFinite(ageMs)) {
        lastActivityMinutes = Math.floor(ageMs / 60_000);
        break;
      }
    }
  }
  if (lastActivityMinutes === null) {
    lastActivityMinutes = parseRelativeActivityMinutes(result.lastActivity);
  }

  if (completedAt !== null && completedAt !== undefined && String(completedAt).trim() !== "") {
    return { busy: false, workerState: workerState ?? "completed", lastActivityMinutes };
  }
  if (
    (activity && STOPPED_WORKER_STATES.has(activity)) ||
    (state && STOPPED_WORKER_STATES.has(state)) ||
    (dispatchStatus && STOPPED_WORKER_STATES.has(dispatchStatus)) ||
    (outcome && STOPPED_WORKER_STATES.has(outcome))
  ) {
    return { busy: false, workerState, lastActivityMinutes };
  }
  if (liveness && DEAD_LIVENESS_VALUES.has(liveness)) {
    return { busy: false, workerState, lastActivityMinutes };
  }
  if (terminalState && STOPPED_TERMINAL_STATES.has(terminalState)) {
    return { busy: false, workerState, lastActivityMinutes };
  }

  const busy =
    (activity !== "" && ACTIVE_WORKER_ACTIVITIES.has(activity)) ||
    (activity === "" && liveness === "live" && (state === "" || ACTIVE_FALLBACK_STATES.has(state)));

  return { busy, workerState, lastActivityMinutes };
}

export interface BotChatInspection {
  busy: boolean;
  botName: string;
  chatId: string | null;
  lastActivityMinutes: number | null;
}

export function interpretBotChatsPayload(
  payload: Record<string, unknown>,
  requestedBot: string,
  requestedChatId: string | null,
  now: number,
  windowMs: number,
): BotChatInspection | null {
  if (payload.ok === false) return null;
  const result = recordOf(payload.result ?? payload);
  const chatsRaw = result.chats;
  if (!Array.isArray(chatsRaw)) return null;

  const botName = typeof result.bot === "string" && result.bot.trim().length > 0 ? result.bot.trim() : requestedBot;
  const chats = chatsRaw.map((item) => recordOf(item));

  let targetChat: Record<string, unknown> | undefined;
  if (requestedChatId) {
    targetChat = chats.find((c) => typeof c.id === "string" && c.id.trim() === requestedChatId);
  } else {
    targetChat =
      chats.find((c) => c.home === true && c.closed !== true) ??
      chats.find((c) => c.home === true);
  }

  if (!targetChat) {
    return { busy: false, botName, chatId: requestedChatId, lastActivityMinutes: null };
  }

  const chatId = typeof targetChat.id === "string" && targetChat.id.trim() ? targetChat.id.trim() : requestedChatId;
  if (targetChat.closed === true) {
    return { busy: false, botName, chatId, lastActivityMinutes: null };
  }

  const lastActivityMs = parseTimestampMs(targetChat.lastActivityAt);
  if (lastActivityMs === null) {
    return { busy: false, botName, chatId, lastActivityMinutes: null };
  }

  const ageMs = now - lastActivityMs;
  if (!Number.isFinite(ageMs)) {
    return { busy: false, botName, chatId, lastActivityMinutes: null };
  }
  const clampedAgeMs = Math.max(0, ageMs);
  const lastActivityMinutes = Math.floor(clampedAgeMs / 60_000);
  if (!Number.isFinite(lastActivityMinutes)) {
    return { busy: false, botName, chatId, lastActivityMinutes: null };
  }

  return {
    busy: clampedAgeMs < windowMs,
    botName,
    chatId,
    lastActivityMinutes,
  };
}

function quoteShellArg(value: string): string {
  return /\s/.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value;
}

function buildRefusalMessage(
  targetLabel: string,
  minutes: number | null,
  inspectCommand: string,
  missingForceReason: boolean,
): string {
  const safeMinutes = typeof minutes === "number" && Number.isFinite(minutes) && minutes >= 0 ? Math.floor(minutes) : 0;
  if (missingForceReason) {
    return (
      `${ORCA_SEND_BUSY_CODE}: ${targetLabel} đang chạy (hoạt động ${safeMinutes} phút trước), ` +
      `và ORCA_SEND_FORCE=1 thiếu lý do. Bắt buộc truyền kèm ORCA_SEND_FORCE_REASON='<lý do cụ thể>'; ` +
      `đọc trạng thái bằng ${inspectCommand}; chỉ gửi khi đã dừng hoặc chết.`
    );
  }
  return (
    `${ORCA_SEND_BUSY_CODE}: ${targetLabel} đang chạy (hoạt động ${safeMinutes} phút trước). ` +
    `Đọc trạng thái bằng ${inspectCommand}; chỉ gửi khi đã dừng hoặc chết; khẩn thì ORCA_SEND_FORCE=1 kèm lý do.`
  );
}

function resolveBotNameFromList(botId: string, runOrca: OrcaCliRunner, timeoutMs: number, env: Env): string | null {
  const listRes = runOrca(["bot", "list", "--json"], { timeoutMs, env });
  if (!listRes.ok) return null;
  const parsed = parseJsonFromOutput(listRes.stdout);
  if (!parsed || parsed.ok === false) return null;
  const result = recordOf(parsed.result ?? parsed);
  if (!Array.isArray(result.bots)) return null;
  const lower = botId.toLowerCase();
  for (const item of result.bots) {
    const bot = recordOf(item);
    const id = typeof bot.id === "string" ? bot.id.trim().toLowerCase() : "";
    const name = typeof bot.name === "string" ? bot.name.trim() : "";
    if (id === lower && name) return name;
  }
  return null;
}

function resolveForceConfig(inlineEnv: Record<string, string>, processEnv: Env): { enabled: boolean; reason: string } {
  const forceVal = (inlineEnv.ORCA_SEND_FORCE ?? processEnv.ORCA_SEND_FORCE ?? "").trim();
  const reasonVal = (inlineEnv.ORCA_SEND_FORCE_REASON ?? processEnv.ORCA_SEND_FORCE_REASON ?? "").trim();
  return {
    enabled: forceVal === "1",
    reason: reasonVal,
  };
}

function warnSafely(onWarn: ((message: string) => void) | undefined, message: string): void {
  try {
    if (typeof onWarn === "function") {
      onWarn(message);
    } else {
      process.stderr.write(`[orca-send-busy-gate] warn: ${sanitizeTextForLog(message, 200)}\n`);
    }
  } catch {
    // warning output must never break fail-open behavior
  }
}

export function evaluateOrcaSendBusyGate(options: EvaluateOrcaSendBusyOptions): OrcaSendBusyDecision {
  const env = options.env ?? process.env;
  const now = typeof options.now === "number" && Number.isFinite(options.now) ? options.now : Date.now();
  const windowMs = resolveBusyWindowMs(env, options.windowMs);
  const timeoutMs = resolveInspectTimeoutMs(env, options.timeoutMs);
  const runOrca = options.runOrca ?? defaultRunOrca;
  const writeLog = options.writeLog !== false;

  const commands = extractOrcaSendCommands(options.command);
  if (commands.length === 0) return { decision: "allow" };

  let forcedLogEntry: OrcaSendBusyLogEntry | undefined;

  for (const cmd of commands) {
    if (cmd.isRemote) continue;
    const force = resolveForceConfig(cmd.inlineEnv, env);

    if (cmd.targetKind === "dispatch") {
      const inspectCmd = `orca orchestration worker-show --dispatch ${quoteShellArg(cmd.targetId)}`;
      const targetLabel = `dispatch:${cmd.targetId}`;
      const res = runOrca(["orchestration", "worker-show", "--dispatch", cmd.targetId, "--json"], { timeoutMs, env });
      if (!res.ok) {
        if (force.enabled && force.reason.length > 0) {
          forcedLogEntry = {
            ts: new Date(now).toISOString(),
            runtime: options.runtime,
            action: "forced",
            target: targetLabel,
            targetKind: "dispatch",
            chatId: null,
            lastActivityMinutes: null,
            workerState: null,
            reason: "forced_inspect_unavailable",
            forceReason: force.reason,
          };
          if (writeLog) appendOrcaSendBusyLog(forcedLogEntry, env);
        } else {
          warnSafely(options.onWarn, `worker-show failed for ${targetLabel}: ${res.error ?? res.stderr ?? "unknown error"}`);
        }
        continue;
      }

      const parsed = parseJsonFromOutput(res.stdout);
      const inspected = parsed ? interpretWorkerShowPayload(parsed, now) : null;
      if (!inspected) {
        warnSafely(options.onWarn, `worker-show returned unparsable JSON for ${targetLabel}`);
        continue;
      }
      if (!inspected.busy) continue;

      if (force.enabled && force.reason.length > 0) {
        forcedLogEntry = {
          ts: new Date(now).toISOString(),
          runtime: options.runtime,
          action: "forced",
          target: targetLabel,
          targetKind: "dispatch",
          chatId: null,
          lastActivityMinutes: inspected.lastActivityMinutes,
          workerState: inspected.workerState,
          reason: "forced_by_env",
          forceReason: force.reason,
        };
        if (writeLog) appendOrcaSendBusyLog(forcedLogEntry, env);
        continue;
      }

      const logEntry: OrcaSendBusyLogEntry = {
        ts: new Date(now).toISOString(),
        runtime: options.runtime,
        action: "blocked",
        target: targetLabel,
        targetKind: "dispatch",
        chatId: null,
        lastActivityMinutes: inspected.lastActivityMinutes,
        workerState: inspected.workerState,
        reason: force.enabled ? "force_missing_reason" : "dispatch_working",
        forceReason: null,
      };
      if (writeLog) appendOrcaSendBusyLog(logEntry, env);
      return {
        decision: "block",
        code: ORCA_SEND_BUSY_CODE,
        reason: buildRefusalMessage(targetLabel, inspected.lastActivityMinutes, inspectCmd, force.enabled),
        logEntry,
      };
    }

    // Bot target
    let botQuery = cmd.targetId;
    let chatsRes = runOrca(["bot", "chats", "--bot", botQuery, "--json"], { timeoutMs, env });
    if (!chatsRes.ok && UUID_RE.test(botQuery)) {
      const resolvedName = resolveBotNameFromList(botQuery, runOrca, timeoutMs, env);
      if (resolvedName) {
        botQuery = resolvedName;
        chatsRes = runOrca(["bot", "chats", "--bot", botQuery, "--json"], { timeoutMs, env });
      }
    }

    if (!chatsRes.ok) {
      if (force.enabled && force.reason.length > 0) {
        forcedLogEntry = {
          ts: new Date(now).toISOString(),
          runtime: options.runtime,
          action: "forced",
          target: cmd.chat ? `bot:${botQuery} (chat ${cmd.chat})` : `bot:${botQuery}`,
          targetKind: "bot",
          chatId: cmd.chat,
          lastActivityMinutes: null,
          workerState: null,
          reason: "forced_inspect_unavailable",
          forceReason: force.reason,
        };
        if (writeLog) appendOrcaSendBusyLog(forcedLogEntry, env);
      } else {
        warnSafely(options.onWarn, `bot chats failed for bot:${botQuery}: ${chatsRes.error ?? chatsRes.stderr ?? "unknown error"}`);
      }
      continue;
    }

    const parsed = parseJsonFromOutput(chatsRes.stdout);
    const inspected = parsed ? interpretBotChatsPayload(parsed, botQuery, cmd.chat, now, windowMs) : null;
    if (!inspected) {
      warnSafely(options.onWarn, `bot chats returned unparsable JSON for bot:${botQuery}`);
      continue;
    }
    if (!inspected.busy) continue;

    const targetLabel = inspected.chatId ? `bot:${inspected.botName} (chat ${inspected.chatId})` : `bot:${inspected.botName}`;
    const inspectCmd = `orca bot chats --bot ${quoteShellArg(inspected.botName)} --json`;

    if (force.enabled && force.reason.length > 0) {
      forcedLogEntry = {
        ts: new Date(now).toISOString(),
        runtime: options.runtime,
        action: "forced",
        target: targetLabel,
        targetKind: "bot",
        chatId: inspected.chatId,
        lastActivityMinutes: inspected.lastActivityMinutes,
        workerState: null,
        reason: "forced_by_env",
        forceReason: force.reason,
      };
      if (writeLog) appendOrcaSendBusyLog(forcedLogEntry, env);
      continue;
    }

    const logEntry: OrcaSendBusyLogEntry = {
      ts: new Date(now).toISOString(),
      runtime: options.runtime,
      action: "blocked",
      target: targetLabel,
      targetKind: "bot",
      chatId: inspected.chatId,
      lastActivityMinutes: inspected.lastActivityMinutes,
      workerState: null,
      reason: force.enabled ? "force_missing_reason" : "bot_chat_recent_activity",
      forceReason: null,
    };
    if (writeLog) appendOrcaSendBusyLog(logEntry, env);
    return {
      decision: "block",
      code: ORCA_SEND_BUSY_CODE,
      reason: buildRefusalMessage(targetLabel, inspected.lastActivityMinutes, inspectCmd, force.enabled),
      logEntry,
    };
  }

  return forcedLogEntry ? { decision: "allow", logEntry: forcedLogEntry } : { decision: "allow" };
}
