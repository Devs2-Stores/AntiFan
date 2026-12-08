import { execFileSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const DEFAULT_DATA_ROOT = "E:/Work/.antifan-data";
const LEADER_DISPATCH_MIN_CHARS = 16;
const DEFAULT_STDIN_TIMEOUT_MS = 1500;
const HARD_STDIN_CAP_MS = 8000;
const DEFAULT_TRANSCRIPT_SCAN_MAX_BYTES = 4 * 1024 * 1024;

export const AGY_ACTIVITY_SCHEMA = "antifan-agy-activity/1";

const ACTIVITY_EVENTS = new Set([
  "PreInvocation",
  "PostInvocation",
  "PreToolUse",
  "PostToolUse",
  "Stop",
]);

const EVENT_TO_STATE = {
  PreInvocation: "thinking",
  PreToolUse: "tool",
  PostToolUse: "thinking",
  PostInvocation: "idle",
  Stop: "idle",
};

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

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
}

export function resolveRunsDir(env = process.env) {
  const explicit = env.LEADER_RUNS_DIR?.trim();
  if (explicit) return resolve(explicit);
  const dataRoot = resolve(env.ANTIFAN_DATA_ROOT?.trim() || DEFAULT_DATA_ROOT);
  return join(dataRoot, "runtime", "runs");
}

export function agyActivityPath(terminalId, env = process.env) {
  if (!isSafeTerminalId(terminalId)) return null;
  return join(resolveRunsDir(env), `${terminalId}.agy.json`);
}

export function leaderWaiterPath(terminalId, env = process.env) {
  const dataRoot = resolve(env.ANTIFAN_DATA_ROOT?.trim() || DEFAULT_DATA_ROOT);
  return join(dataRoot, "runtime", "leader-waiters", `${terminalId}.json`);
}

export function hasLiveLeaderWaiter(terminalId, env = process.env, checkPid = isPidAlive) {
  if (typeof terminalId !== "string" || !/^[A-Za-z0-9._-]+$/.test(terminalId)) return false;
  try {
    const data = JSON.parse(readFileSync(leaderWaiterPath(terminalId, env), "utf8"));
    return Boolean(data && typeof data === "object" && checkPid(data.pid));
  } catch {
    return false;
  }
}

const OMP_LEADER_GUARD = join(
  homedir(),
  ".omp",
  "agent",
  "hooks",
  "pre",
  "antifan-leader-guard.js",
);

const scriptDir = dirname(fileURLToPath(import.meta.url));
const stateDir = join(scriptDir, ".state", "antifan-leader-guard");

function parseEventArg(argv = process.argv) {
  for (let i = 2; i < argv.length; i += 1) {
    if (argv[i] === "--event" && typeof argv[i + 1] === "string" && argv[i + 1].trim()) {
      return argv[i + 1].trim();
    }
    if (argv[i].startsWith("--event=")) {
      const val = argv[i].slice("--event=".length).trim();
      if (val) return val;
    }
  }
  return "";
}

function resolveStdinTimeoutMs(env = process.env) {
  const parsed = Number(env.ANTIFAN_AGY_HOOK_STDIN_TIMEOUT_MS);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_STDIN_TIMEOUT_MS;
}

function parseHookPayload(raw, fallbackEvent = "") {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) {
    return fallbackEvent ? { hookEventName: fallbackEvent } : {};
  }
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch {
    // Recover hookEventName from truncated/malformed JSON so PreToolUse still fails open.
    const match = trimmed.match(/"hookEventName"\s*:\s*"([A-Za-z]+)"/);
    if (match?.[1]) {
      return { hookEventName: match[1] };
    }
  }
  return fallbackEvent ? { hookEventName: fallbackEvent } : {};
}

/** JSON with every non-ASCII character as a \uXXXX escape: any parser restores the text, whatever codepage the pipe is read in. */
export function asciiJson(payload) {
  const text = typeof payload === "string" ? payload : JSON.stringify(payload);
  return text.replace(/[\u0080-\uffff]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

function emitAndExit(payload) {
  const text = asciiJson(payload);
  const buf = Buffer.from(text, "utf8");
  let offset = 0;
  let pendingAsyncFlush = false;
  try {
    while (offset < buf.length) {
      const written = writeSync(1, buf, offset, buf.length - offset);
      if (written <= 0) break;
      offset += written;
    }
  } catch (err) {
    if ((err?.code === "EAGAIN" || err?.code === "EWOULDBLOCK") && offset < buf.length) {
      pendingAsyncFlush = true;
      const finish = () => {
        try {
          process.stdin.destroy();
        } catch {
          // ignore stdin teardown errors
        }
        process.exit(0);
      };
      const safetyTimer = setTimeout(finish, 200);
      try {
        process.stdout.write(buf.subarray(offset), () => {
          clearTimeout(safetyTimer);
          finish();
        });
      } catch {
        clearTimeout(safetyTimer);
        finish();
      }
      return;
    }
    // fail open on stdout errors (including EPIPE)
  }
  if (!pendingAsyncFlush) {
    try {
      process.stdin.destroy();
    } catch {
      // ignore stdin teardown errors
    }
    process.exit(0);
  }
}

async function readStdin(timeoutMs = resolveStdinTimeoutMs(), fallbackEvent = "") {
  try {
    if (fstatSync(0).isFile()) {
      return parseHookPayload(readFileSync(0, "utf8"), fallbackEvent);
    }
  } catch {
    // Non-file or unstatable fd 0 falls through to bounded async reader.
  }

  if (process.stdin.readableEnded || process.stdin.destroyed) {
    return parseHookPayload("", fallbackEvent);
  }

  return await new Promise((resolveInput) => {
    const chunks = [];
    let settled = false;
    let idleTimer = null;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(idleTimer);
      clearTimeout(hardTimer);
      process.stdin.off("data", onData);
      process.stdin.off("end", done);
      process.stdin.off("close", done);
      process.stdin.off("error", done);
      try {
        process.stdin.pause();
        process.stdin.destroy();
      } catch {
        // ignore stream teardown errors
      }
      const raw = Buffer.concat(chunks).toString("utf8");
      resolveInput(parseHookPayload(raw, fallbackEvent));
    };
    const armIdle = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(done, timeoutMs);
    };
    const onData = (chunk) => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
      armIdle();
    };
    const hardTimer = setTimeout(done, Math.max(timeoutMs, HARD_STDIN_CAP_MS));
    armIdle();
    process.stdin.on("data", onData);
    process.stdin.once("end", done);
    process.stdin.once("close", done);
    process.stdin.once("error", done);
    process.stdin.resume();
  });
}

function record(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function normalizeMcpToolName(serverName, toolName) {
  const raw = String(toolName || "").trim();
  if (!raw) return "";
  if (raw.includes(".")) return raw;
  const serverLower = String(serverName || "").trim().toLowerCase();
  if (/^antifan(?:[-_]?browser|[-_]?mcp)?$/.test(serverLower)) {
    // Map Agy-safe underscored AntiFan tool names back to canonical dotted names
    // that leader-guard's write boundary & dispatch matcher inspect.
    if (raw === "terminal_create") return "terminal.create";
    if (raw === "terminal_write") return "terminal.write";
    if (raw === "terminal_list") return "terminal.list";
    if (raw === "terminal_wait") return "terminal.wait";
    if (raw === "terminal_close") return "terminal.close";
    if (raw === "terminal_resize") return "terminal.resize";
    if (raw.startsWith("anti_sheet_")) return "anti.sheet." + raw.slice("anti_sheet_".length);
    if (raw.startsWith("theme_transaction_")) return "theme.transaction." + raw.slice("theme_transaction_".length);
    if (raw.startsWith("anti_browser_")) return "anti.browser." + raw.slice("anti_browser_".length);
    if (raw.startsWith("anti_inspect_")) return "anti.inspect." + raw.slice("anti_inspect_".length);
    if (raw.startsWith("anti_screenshot_")) return "anti.screenshot." + raw.slice("anti_screenshot_".length);
    if (raw.startsWith("anti_qa_")) return "anti.qa." + raw.slice("anti_qa_".length);
    if (raw.startsWith("anti_visual_")) return "anti.visual." + raw.slice("anti_visual_".length);
    if (raw.startsWith("anti_agent_")) return "anti.agent." + raw.slice("anti_agent_".length);
    if (raw.startsWith("core_")) return "core." + raw.slice("core_".length);
    if (raw.startsWith("theme_")) return "theme." + raw.slice("theme_".length);
  }
  return raw;
}

/**
 * Extract only the tool identifier from a hook toolCall payload.
 * Never reads tool argument values, prompts, file contents, or secrets.
 */
export function extractSafeToolName(toolCall) {
  if (!toolCall || typeof toolCall !== "object") return undefined;
  const rawName = typeof toolCall.name === "string" ? toolCall.name.trim() : "";
  const cleanName = rawName.replace(/[\u0000-\u001f\u007f-\u009f\s]+/g, "").slice(0, 120);
  if (!cleanName) return undefined;
  if (cleanName === "call_mcp_tool") {
    const args = record(toolCall.args);
    const server = typeof args.ServerName === "string" ? args.ServerName.trim() : "";
    const mcpTool = typeof args.ToolName === "string" ? args.ToolName.trim() : "";
    if (mcpTool && /^[A-Za-z0-9._:/-]+$/.test(mcpTool) && mcpTool.length <= 80) {
      const normalized = normalizeMcpToolName(server, mcpTool);
      if (normalized) return normalized.slice(0, 120);
    }
  }
  return cleanName;
}

function readExistingActivity(filePath) {
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && parsed.schema === AGY_ACTIVITY_SCHEMA) {
      return parsed;
    }
  } catch {
    // Missing, unreadable, or corrupt previous file is ignored (fail-open).
  }
  return null;
}

/**
 * Pure builder for `<runs>/<terminalId>.agy.json`.
 * Whitelists fields explicitly so prompt text, tool arguments, and secrets can never be written.
 */
export function buildAgyActivityRecord({ prev = null, terminalId, eventName, input = {}, now = Date.now(), pid } = {}) {
  const state = EVENT_TO_STATE[eventName];
  if (!state || !isSafeTerminalId(terminalId)) return null;

  const nowIso = typeof now === "string" ? now : new Date(now).toISOString();
  const resolvedPid =
    Number.isInteger(pid) && pid > 0
      ? pid
      : Number.isInteger(process.ppid) && process.ppid > 0
        ? process.ppid
        : process.pid;

  const incomingConv =
    typeof input?.conversationId === "string" && input.conversationId.trim()
      ? input.conversationId.trim().slice(0, 128)
      : undefined;
  const prevConv =
    typeof prev?.conversationId === "string" && prev.conversationId.trim()
      ? prev.conversationId.trim().slice(0, 128)
      : undefined;
  const sameConv = !prev || !incomingConv || !prevConv || prevConv === incomingConv;
  const conversationId = incomingConv ?? (sameConv ? prevConv : undefined);

  const prevCounts = sameConv && prev?.counts && typeof prev.counts === "object" ? prev.counts : null;
  const prevEvents = Number.isInteger(prevCounts?.events) && prevCounts.events >= 0 ? prevCounts.events : 0;
  const prevTools = Number.isInteger(prevCounts?.tools) && prevCounts.tools >= 0 ? prevCounts.tools : 0;
  const counts = {
    events: prevEvents + 1,
    tools: prevTools + (eventName === "PreToolUse" ? 1 : 0),
  };

  let invocationStartedAt;
  if (eventName === "PreInvocation") {
    invocationStartedAt = nowIso;
  } else if (sameConv && typeof prev?.invocationStartedAt === "string" && prev.invocationStartedAt) {
    invocationStartedAt = prev.invocationStartedAt;
  }

  let tool;
  let toolStartedAt;
  if (eventName === "PreToolUse") {
    tool = extractSafeToolName(input?.toolCall);
    toolStartedAt = nowIso;
  } else if (eventName === "PostToolUse") {
    tool = extractSafeToolName(input?.toolCall) ?? (sameConv && typeof prev?.tool === "string" ? prev.tool : undefined);
  }

  const stopAt = eventName === "Stop" ? nowIso : undefined;

  const out = {
    schema: AGY_ACTIVITY_SCHEMA,
    terminalId,
    pid: resolvedPid,
    ...(conversationId ? { conversationId } : {}),
    lastEvent: eventName,
    lastEventAt: nowIso,
    state,
    ...(tool ? { tool } : {}),
    ...(toolStartedAt ? { toolStartedAt } : {}),
    ...(invocationStartedAt ? { invocationStartedAt } : {}),
    ...(stopAt ? { stopAt } : {}),
    counts,
  };
  return out;
}

/**
 * Atomically write `<runs>/<terminalId>.agy.json` via tmp + rename.
 * Strictly fail-open: never throws and never writes to stdout or stderr.
 */
export function recordAgyActivity({ terminalId, eventName, input = {}, env = process.env, now = Date.now(), pid } = {}) {
  const targetPath = agyActivityPath(terminalId, env);
  if (!targetPath || !ACTIVITY_EVENTS.has(eventName)) return false;

  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  try {
    const prev = readExistingActivity(targetPath);
    const next = buildAgyActivityRecord({ prev, terminalId, eventName, input, now, pid });
    if (!next) return false;
    const body = `${JSON.stringify(next)}\n`;
    try {
      writeFileSync(tmpPath, body, "utf8");
    } catch (writeErr) {
      if (writeErr?.code !== "ENOENT") throw writeErr;
      mkdirSync(dirname(targetPath), { recursive: true });
      writeFileSync(tmpPath, body, "utf8");
    }
    renameSync(tmpPath, targetPath);
    return true;
  } catch {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // ignore cleanup failure
    }
    return false;
  }
}

/** Map Agy CLI tool calls onto the tool names & argument shapes OMP leader-guard expects. */
function mapAgyToolCall(toolCall) {
  const name = String(toolCall?.name || "").trim();
  const args = record(toolCall?.args);

  if (name === "run_command") {
    return { toolName: "bash", input: { command: args.CommandLine ?? args.command ?? "" } };
  }
  if (name === "read_file") {
    return { toolName: "read", input: { path: args.Path ?? args.path ?? "" } };
  }
  if (name === "write_file") {
    return { toolName: "write", input: { path: args.Path ?? args.path ?? "", content: args.Content ?? args.content ?? "" } };
  }
  if (name === "edit_file") {
    return { toolName: "edit", input: { path: args.Path ?? args.path ?? "" } };
  }
  if (name === "ask_question") {
    const qs = Array.isArray(args.questions)
      ? args.questions.map((q) => String(q?.question || "")).filter(Boolean).join("\n")
      : String(args.question || "");
    return { toolName: "ask", input: { question: qs, questions: args.questions } };
  }
  if (name === "search_web") {
    return { toolName: "web_search", input: { query: args.query ?? "" } };
  }
  if (name === "call_mcp_tool") {
    const toolName = normalizeMcpToolName(args.ServerName, args.ToolName);
    return {
      toolName,
      input: record(args.Arguments),
      serverName: typeof args.ServerName === "string" ? args.ServerName.trim() : "",
    };
  }
  return { toolName: name, input: args };
}

function canonicalGuardTool(name) {
  return String(name ?? "")
    .trim()
    .toLowerCase()
    .replace(/^(?:xd|mcp):\/\//, "")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .replace(/^mcp_antifan_browser_/, "")
    .replace(/^mcp_/, "");
}

/** Cheap pre-check: a command without any of these words cannot quit, restart, kill, or launch the app. */
const APP_RESTART_HINT_RE = /antifan-restart|quit-request|kill|spps|stop-process|terminate|delete|run-antifan|electron/;

/**
 * App-restart gate for every Agy session, leader or not: the same policy the OMP edit-guard applies
 * to all OMP sessions (no quitting, restarting, or killing AntiFan / daemon-host without owner approval).
 * Returns the refusal reason, or null. Fails open when the installed OMP bundle is absent or throws.
 */
export async function appRestartDenial(mapped, { guardPath = OMP_LEADER_GUARD, env = process.env } = {}) {
  const tool = canonicalGuardTool(mapped?.toolName);
  const text = tool === "bash" ? mapped.input?.command : tool === "eval" ? mapped.input?.code : null;
  if (typeof text !== "string" || !APP_RESTART_HINT_RE.test(text.toLowerCase().replace(/["'`^]/g, ""))) return null;
  if (!existsSync(guardPath)) return null;
  try {
    const guard = await import(pathToFileURL(guardPath).href);
    if (typeof guard.planAppRestartToolCall !== "function") return null;
    const plan = guard.planAppRestartToolCall(tool, mapped.input, guard.readProtectedAntifanPids(env));
    return plan?.decision === "block" ? plan.reason : null;
  } catch {
    return null;
  }
}

/*
 * Solo Dev Local + 3 live-data safety belts for every Agy session (owner policy 2026-12-05).
 *
 * A self-contained twin of `planSoloDevThemeLine` in src/omp-hooks/theme-push-policy.ts: this file is
 * copied and run alone, so it carries no import from the OMP sources. It runs in memory (no spawn, no
 * registry, no network) and only refuses what crosses a belt:
 *   1. `hrv|haravan theme push` without `--nodelete`            -> REFUSED_THEME_PUSH_NODELETE
 *   2. a push that would send config/settings_data.json unnamed -> REFUSED_THEME_PUSH_SETTINGS_DATA
 *   3. `theme delete|rm`, `--force`, `--prune`, `hrv|sapo logout`, the otp-inbox key / ANTIFAN_SECRET_*
 *      / a whole-environment dump, and a raw kill of AntiFan / Orca / daemon-host -> REFUSED_THEME_DESTRUCTIVE,
 *      REFUSED_SECRET_EXPOSURE, REFUSED_APP_RESTART
 * Everything else - `hrv login --no-open`, `whoiam`, `select`, `theme fetch|pull|info|list|push --only ...`,
 * `cd <dir>; hrv ...`, `orca ... | jq`, `echo "hrv theme push"` - is allowed. Only a real command segment is
 * read: a CLI name inside the arguments of another command is text.
 */
const SETTINGS_DATA_KEY = "config/settings_data.json";
const SOLO_SKIP_WORDS = new Set(["call", "command", "exec", "nohup", "time", "env", "sudo", "npx", "bunx"]);
const SOLO_CD_WORDS = new Set(["cd", "chdir", "set-location", "sl", "push-location", "pushd"]);
const SOLO_SHELL_WORDS = new Set(["bash", "sh", "zsh", "dash", "ksh", "cmd", "powershell", "pwsh"]);
const SOLO_SHELL_COMMAND_FLAG_RE = /^(?:-[a-z]*c|\/[ck]|-command)$/i;
const SOLO_REDIRECT_RE = /^(?:\d*|&)(?:>>?|<)(.*)$/;
const SOLO_DELETE_ACTIONS = new Set(["delete", "rm", "remove"]);
const SOLO_FORCE_SHORT_ACTIONS = new Set(["push", "delete", "rm", "remove", "publish"]);
const SOLO_MAX_DEPTH = 3;
const SOLO_CLI_BASES = { hrv: "hrv", haravan: "hrv", "haravan-cli": "hrv", shopify: "shopify", sapo: "sapo" };

const SOLO_CODES = {
  PUSH_NODELETE: "REFUSED_THEME_PUSH_NODELETE",
  PUSH_SETTINGS_DATA: "REFUSED_THEME_PUSH_SETTINGS_DATA",
  DESTRUCTIVE: "REFUSED_THEME_DESTRUCTIVE",
  SECRET_EXPOSURE: "REFUSED_SECRET_EXPOSURE",
  APP_RESTART: "REFUSED_APP_RESTART",
};

function soloHeredocFree(text) {
  return text
    .replace(/<<-?[ \t]*(["']?)([A-Za-z_][\w.-]*)\1([^\n]*)\n[\s\S]*?\n[ \t]*\2(?=\r?\n|$)/g, (_all, _q, _tag, tail) => `${tail}\n`)
    .replace(/@(["'])[ \t]*\r?\n[\s\S]*?\r?\n\1@/g, '""');
}

/** Shell words of `text` grouped by command: split on `;`, `&&`, `||`, `|`, `&` and line breaks outside quotes; quotes removed. */
function soloSegments(text) {
  const segments = [];
  let words = [];
  let word = "";
  let hasWord = false;
  let quote = null;
  const endWord = () => {
    if (hasWord) words.push(word);
    word = "";
    hasWord = false;
  };
  const endSegment = () => {
    endWord();
    if (words.length > 0) segments.push(words);
    words = [];
  };
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charAt(i);
    if (quote !== null) {
      if (ch === quote) quote = null;
      else if (ch === "\\" && quote === '"' && text.charAt(i + 1) === '"') {
        word += '"';
        i += 1;
      } else word += ch;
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
      } else endSegment();
    } else {
      word += ch;
      hasWord = true;
    }
  }
  endSegment();
  return segments;
}

function soloWithoutRedirects(words) {
  const out = [];
  for (let i = 0; i < words.length; i += 1) {
    const match = SOLO_REDIRECT_RE.exec(words[i]);
    if (match === null) {
      out.push(words[i]);
      continue;
    }
    if (match[1] === "") i += 1;
  }
  return out;
}

function soloCdTarget(words, cwd) {
  let i = 1;
  let target;
  while (i < words.length) {
    const word = words[i];
    const lower = word.toLowerCase();
    if (lower === "/d" || lower === "-l" || lower === "-p") i += 1;
    else if (lower === "-path" || lower === "-literalpath") {
      target = words[i + 1];
      break;
    } else if (word.startsWith("-") && word.length > 1) i += 1;
    else {
      target = word;
      break;
    }
  }
  if (target === undefined || target.length === 0 || /[$%~`]/.test(target) || target === "-") return null;
  if (/^(?:[A-Za-z]:[\\/]|[\\/])/.test(target)) return resolve(target);
  return cwd === null ? null : resolve(cwd, target);
}

function soloBaseName(token) {
  return String(token).split(/[\\/]/).pop().toLowerCase().replace(/\.(?:cmd|exe|ps1|bat|js|mjs|cjs)$/, "");
}

/** The CLI word of a command position: the bare word or a path to its binary, never a folder named after it (`E:/x/Shopify`). */
function soloCliOf(token) {
  const cli = SOLO_CLI_BASES[soloBaseName(token)];
  if (cli === undefined) return null;
  if (!/[\\/]/.test(token)) return cli;
  const file = String(token).split(/[\\/]/).pop();
  // A capitalised path word without an executable extension is a folder named after the CLI (`.../Haravan`), not the CLI.
  return /^[A-Z]/.test(file) && !/^hrv$/i.test(file) && !/\.(?:cmd|exe|ps1|bat|js|mjs|cjs)$/i.test(file) ? null : cli;
}

function soloTrim(word) {
  return word.replace(/[)}]+$/, "");
}

function soloGlobMatch(pattern, key) {
  if (/[{}[\]!()]/.test(pattern)) return null;
  const body = pattern
    .split("**")
    .map((part) =>
      part
        .split("*")
        .map((piece) => piece.replace(/[.+^$|\\]/g, "\\$&").replace(/\?/g, "[^/]"))
        .join("[^/]*"),
    )
    .join(".*");
  return new RegExp(`^${body}$`).test(key);
}

/** `--only` / `--ignore` (and `-o` / `-x`, Sapo `-i`) file selections of one push or fetch. */
function soloSelection(rest, actionWord, cli) {
  const named = [];
  const ignore = [];
  const clean = (value) => value.replace(/^["']+|["']+$/g, "").replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
  let into = null;
  for (const token of rest) {
    if (!token.startsWith("-") || token === "-") {
      if (into !== null) into.push(clean(token));
      else if (actionWord === "push" && cli === "hrv") {
        for (const file of token.split(",")) if (file.length > 0 && !/^\d+$/.test(file)) named.push(clean(file));
      }
      continue;
    }
    into = null;
    const long = /^--(only|ignore)(?:=(.*))?$/i.exec(token);
    if (long !== null) {
      const target = long[1].toLowerCase() === "only" ? named : ignore;
      if (long[2] !== undefined) {
        if (long[2].length > 0) target.push(clean(long[2]));
      } else into = target;
      continue;
    }
    if (token.startsWith("--")) continue;
    for (let i = 1; i < token.length; i += 1) {
      const letter = token[i].toLowerCase();
      if (letter !== "o" && letter !== "x" && !(cli === "sapo" && letter === "i")) continue;
      const target = letter === "o" ? named : ignore;
      const tail = token.slice(i + 1).replace(/^=/, "");
      if (tail.length > 0) target.push(clean(tail));
      else into = target;
      break;
    }
  }
  return { named, ignore };
}

function soloCommandFrom(cli, head, args) {
  const flags = args.filter((word) => word.length > 1 && word.startsWith("-")).map((word) => soloTrim(word).toLowerCase());
  const positional = (word) => !word.startsWith("-");
  let top = "";
  let action = "";
  let actionIndex = -1;
  let isTheme = false;
  let themeAt = -1;
  for (let i = 0; i < args.length; i += 1) {
    const word = args[i];
    if (word.toLowerCase() === "theme") {
      themeAt = i;
      break;
    }
    if (positional(word) && !/^\d+$/.test(word) && !(i > 0 && args[i - 1].startsWith("-"))) break;
  }
  if (themeAt >= 0) {
    top = "theme";
    isTheme = true;
    for (let i = themeAt + 1; i < args.length; i += 1) {
      if (positional(args[i])) {
        action = soloTrim(args[i]).toLowerCase();
        actionIndex = i;
        break;
      }
    }
  } else {
    const at = args.findIndex(positional);
    if (at >= 0) {
      top = soloTrim(args[at]).toLowerCase();
      actionIndex = at;
      if (cli === "sapo") {
        action = top === "pull" ? "fetch" : top;
        isTheme = top === "push" || top === "fetch" || top === "pull" || top === "dev";
      }
    }
  }
  return {
    cli,
    isTheme,
    top,
    action,
    flags,
    rest: actionIndex >= 0 ? args.slice(actionIndex + 1) : [],
    help: flags.some((flag) => flag === "--help" || flag === "-h"),
    text: [head, ...args].join(" ").slice(0, 300),
  };
}

function soloCollect(source, cwd, depth, found) {
  let here = cwd;
  for (const raw of soloSegments(soloHeredocFree(source))) {
    const words = soloWithoutRedirects(raw);
    let i = 0;
    for (; i < words.length; i += 1) {
      const word = words[i].replace(/^[({]+/, "");
      if (word.length === 0 || /^[A-Za-z_]\w*=/.test(word) || /^\$env:\w+=/i.test(word) || SOLO_SKIP_WORDS.has(word.toLowerCase())) continue;
      break;
    }
    const head = (words[i] ?? "").replace(/^[({]+/, "");
    if (head.length === 0) continue;
    const base = soloBaseName(head).replace(/\.(?:js|mjs|cjs)$/, "");
    if (SOLO_CD_WORDS.has(base)) {
      here = soloCdTarget(words.slice(i), here);
      continue;
    }
    const cli = soloCliOf(head);
    if (cli !== null) {
      found.push(soloCommandFrom(cli, head, words.slice(i + 1)));
      continue;
    }
    if (SOLO_SHELL_WORDS.has(base) && depth < SOLO_MAX_DEPTH) {
      const rest = words.slice(i + 1);
      const at = rest.findIndex((word) => SOLO_SHELL_COMMAND_FLAG_RE.test(word));
      if (at >= 0) soloCollect(rest.slice(at + 1).join(" "), here, depth + 1, found);
    }
  }
}

function soloSettingsKeys(cli) {
  return cli === "sapo" ? [SETTINGS_DATA_KEY, "configs/settings_data.json"] : [SETTINGS_DATA_KEY];
}

function soloIgnores(ignore, key) {
  return ignore.some((pattern) => pattern === key || soloGlobMatch(pattern, key) === true);
}

/** Whether an `--only` pattern may reach `key`. A bare `*` is read as "everything": the CLIs differ on whether it crosses `/`. */
function soloReaches(pattern, key) {
  return pattern === "*" || soloGlobMatch(pattern, key) !== false;
}

/** A push that would send the settings file without naming it: no `--only`, or an `--only` glob that reaches it, and no `--ignore` of it. */
function soloPushSendsSettingsUnnamed(cmd) {
  if (cmd.action !== "push") return false;
  const { named, ignore } = soloSelection(cmd.rest, "push", cmd.cli);
  return soloSettingsKeys(cmd.cli).some(
    (key) => !soloIgnores(ignore, key) && (named.length === 0 || named.some((pattern) => pattern !== key && soloReaches(pattern, key))),
  );
}

function soloHasNodelete(flags) {
  return flags.some((flag) => {
    if (flag === "--nodelete") return true;
    if (flag.startsWith("--") || !flag.startsWith("-")) return false;
    for (const letter of flag.slice(1)) {
      if (letter === "n") return true;
      if (letter !== "j" && letter !== "b") return false;
    }
    return false;
  });
}

/** The belt one theme-CLI command crosses, as `CODE: reason`, or null. `--help` crosses none. */
function soloCommandRefusal(cmd) {
  if (cmd.help) return null;
  const refuse = (code, why) => `${code}: '${cmd.text}' ${why}`;
  if (cmd.top === "logout" && (cmd.cli === "hrv" || cmd.cli === "sapo")) {
    return refuse(SOLO_CODES.DESTRUCTIVE, `signs the shared ${cmd.cli === "hrv" ? "Haravan" : "Sapo"} login out for every project on this machine. Do not run logout; ask the owner if it is really needed.`);
  }
  if (cmd.isTheme && SOLO_DELETE_ACTIONS.has(cmd.action)) {
    return refuse(SOLO_CODES.DESTRUCTIVE, `deletes a theme on the shop. Do not run theme ${cmd.action}; the owner deletes themes in the admin.`);
  }
  if (cmd.cli !== "shopify" || cmd.isTheme) {
    const long = cmd.flags.find((flag) => flag === "--force" || flag.startsWith("--force=") || flag === "--prune" || flag.startsWith("--prune="));
    const short =
      long === undefined && (SOLO_FORCE_SHORT_ACTIONS.has(cmd.action) || cmd.top === "refresh-all")
        ? cmd.flags.find((flag) => /^-[a-z]+$/.test(flag) && flag.includes("f"))
        : undefined;
    const used = long ?? short;
    if (used !== undefined) {
      return refuse(
        SOLO_CODES.DESTRUCTIVE,
        `uses ${used.startsWith("--prune") ? "--prune, which deletes local files missing on the shop" : "--force, which overwrites changes made on the shop"}. Remove the flag and run it again.`,
      );
    }
  }
  if (cmd.cli === "hrv" && cmd.isTheme && cmd.action === "push" && !soloHasNodelete(cmd.flags)) {
    return refuse(SOLO_CODES.PUSH_NODELETE, "has no --nodelete, so hrv would delete every shop file this folder does not hold (apps' snippets and assets included). Add --nodelete.");
  }
  if (cmd.isTheme && cmd.action === "push" && soloPushSendsSettingsUnnamed(cmd)) {
    return refuse(
      SOLO_CODES.PUSH_SETTINGS_DATA,
      `would also push ${SETTINGS_DATA_KEY}, which the shop admin rewrites whenever the merchant saves. Add --ignore ${SETTINGS_DATA_KEY} (or -x), name the files with --only, or fetch it first (hrv theme fetch <themeId> --only ${SETTINGS_DATA_KEY}) and push --only ${SETTINGS_DATA_KEY} --nodelete.`,
    );
  }
  return null;
}

/** The otp-inbox read-key file, or anything under a `.antifan/otp-inbox` folder. */
const SOLO_OTP_ENV_FILE_RE = /otp-inbox[\w.-]*\.env\b|[\\/]\.antifan[\\/]+otp-inbox/i;
const SOLO_HOME_ANTIFAN_DIR_RE =
  /(?:~|%(?:USERPROFILE|HOME)%|\$\{?(?:HOME|USERPROFILE)\}?|\$env:(?:USERPROFILE|HOME)|(?:Users|home)[\\/]+[^\\/\r\n"'|;&<>]+)[\\/]+\.antifan(?![\w-])/i;
const SOLO_FILE_CONTENT_VERB_RE =
  /(?<![\w.-])(?:cat|type|more|less|head|tail|gc|Get-Content|rg|grep|egrep|fgrep|findstr|Select-String|sls|awk|sed|cp|copy|Copy-Item|xxd|od|strings|jq)(?![\w-])/i;
const SOLO_SECRET_VAR_READ_RE =
  /(?:\$\{?|%|\benv:|process\s*\.\s*env\s*(?:\.|\[\s*["'`])|os\s*\.\s*environ\s*(?:\.get)?\s*[[(]\s*["']|os\s*\.\s*getenv\s*\(\s*["']|\bprintenv\s+(?:-\S+\s+)*|GetEnvironmentVariable\s*\(\s*["'])ANTIFAN_SECRET_/i;
const SOLO_ENV_DRIVE_LISTING_RE =
  /(?<![\w-])(?:(?:Get-ChildItem|gci|dir|ls)\s+(?:-\w+\s+)*(?:-Path\s+)?["']?env:(?:\w*\*|(?!\w))|(?:Get-Item|gi)\s+(?:-\w+\s+)*(?:-Path\s+)?["']?env:\w*\*)/i;
const SOLO_ENV_DUMP_SEGMENT_RE = /^(?:env(?:\s+-[0a-z]+)*|printenv|export\s+-p|declare\s+-[px]+|typeset\s+-x|cmd(?:\.exe)?\s+\/c\s+set)\s*(?:\d?>>?\s*\S+)?\s*$/i;
const SOLO_SET_DUMP_RE = /^set\s*(?:\d?>>?\s*\S+)?\s*$/i;
const SOLO_SECRET_REASON = `${SOLO_CODES.SECRET_EXPOSURE}: the otp-inbox read key lives in %USERPROFILE%/.antifan/otp-inbox*.env and in the ANTIFAN_SECRET_* variables, and every tool result is copied verbatim into the session log. Never print, read, copy or list that file, the content of the %USERPROFILE%/.antifan folder, those variables or the whole environment; naming one variable (printenv PATH) is fine.`;

function soloSecretExposure(tool, input) {
  const target = tool === "read" || tool === "write" || tool === "edit" ? input?.path : null;
  if (typeof target === "string" && (SOLO_OTP_ENV_FILE_RE.test(target) || SOLO_HOME_ANTIFAN_DIR_RE.test(target))) return true;
  if (tool !== "bash") return false;
  const raw = input?.command;
  if (typeof raw !== "string" || raw.length === 0) return false;
  // A git commit message may name the key file without printing it.
  const text = /\bgit\s+(?:-C\s+\S+\s+)?commit\b/i.test(raw)
    ? raw.replace(/(?:^|\s)(?:-m|--message)(?:\s+|=)("(?:[^"\\]|\\.)*"|'[^']*')/g, (whole, payload) => (/\$\(|`/.test(payload) ? whole : " "))
    : raw;
  if (SOLO_OTP_ENV_FILE_RE.test(text) || SOLO_SECRET_VAR_READ_RE.test(text) || SOLO_ENV_DRIVE_LISTING_RE.test(text)) return true;
  if (SOLO_HOME_ANTIFAN_DIR_RE.test(text) && SOLO_FILE_CONTENT_VERB_RE.test(text)) return true;
  const segments = text.split(/[;&|\r\n]+/).map((segment) => segment.trim());
  if (segments.some((segment) => SOLO_ENV_DUMP_SEGMENT_RE.test(segment))) return true;
  return !/[\r\n]/.test(text.trim()) && segments.some((segment) => SOLO_SET_DUMP_RE.test(segment));
}

const SOLO_KILL_HEADS = new Set(["taskkill", "stop-process", "spps", "kill", "pkill", "killall", "wmic"]);
const SOLO_PROTECTED_NAME_RE = /(?:^|[\s/\\="'])(?:electron|antifan|orca|daemon-host)(?:\.exe)?(?![\w-])/i;

/** A raw kill command that names AntiFan, Orca, electron or daemon-host as its target (the PID form stays with the OMP bundle). */
function soloRawKill(text) {
  for (const raw of soloSegments(soloHeredocFree(text))) {
    const words = soloWithoutRedirects(raw);
    const head = soloBaseName(words[0] ?? "").replace(/\.(?:js|mjs|cjs)$/, "");
    if (!SOLO_KILL_HEADS.has(head)) continue;
    if (words.slice(1).some((word) => SOLO_PROTECTED_NAME_RE.test(` ${word}`))) return true;
  }
  return false;
}

/**
 * The refusal reason a Solo Dev safety belt gives an Agy tool call, or null to allow. Fast (no spawn, no
 * file read), and fail-open: a malformed call, or anything that throws, is allowed.
 */
export function soloDevCliSafetyDenial(mapped, cwd = null) {
  try {
    if (mapped === null || typeof mapped !== "object") return null;
    const tool = canonicalGuardTool(mapped.toolName);
    const input = record(mapped.input);
    if (soloSecretExposure(tool, input)) return SOLO_SECRET_REASON;
    if (tool !== "bash") return null;
    const text = input.command;
    if (typeof text !== "string" || text.length === 0) return null;
    if (soloRawKill(text)) {
      return `${SOLO_CODES.APP_RESTART}: a raw kill of AntiFan, Orca, electron or daemon-host is refused; use scripts/antifan-restart.ps1 and have the owner approve a restart.`;
    }
    if (!/hrv|haravan|shopify|sapo/i.test(text)) return null;
    const found = [];
    soloCollect(text, typeof cwd === "string" ? cwd : null, 0, found);
    for (const cmd of found) {
      const refusal = soloCommandRefusal(cmd);
      if (refusal !== null) return refusal;
    }
    return null;
  } catch {
    return null;
  }
}

const GUARDED_PRE_TOOLS = new Set([
  // FILE_WRITERS
  "write",
  "edit",
  "multi_edit",
  "patch",
  "ast_edit",
  "create_file",
  "delete_file",
  "append",
  "file_write",
  // SHEET_WRITERS
  "anti_sheet_write_cell",
  "anti_sheet_write_range",
  // THEME_WRITERS
  "theme_transaction_write_cas",
  // SHELL / EVAL
  "bash",
  "eval",
  // ASK
  "ask",
  "ask_user",
  "askuser",
  "ask_user_question",
  "confirm",
  "input",
  "elicit",
  "elicitation",
  // INVESTIGATE
  "web_search",
  "read",
  "grep",
  "glob",
  "lsp",
]);

function isGuardedPreTool(mapped, env = process.env) {
  const tool = canonicalGuardTool(mapped.toolName);
  if (!tool) return false;
  if (GUARDED_PRE_TOOLS.has(tool)) return true;
  const extraAsk = env.ANTIFAN_RUN_ASK_TOOLS;
  if (typeof extraAsk === "string" && extraAsk.trim().length > 0) {
    const rawLower = String(mapped.toolName).trim().toLowerCase();
    for (const part of extraAsk.split(",")) {
      const p = part.trim().toLowerCase();
      if (p && (p === rawLower || p === tool)) return true;
    }
  }
  return false;
}

function budgetPath(conversationId) {
  const safeId = String(conversationId || "default").replace(/[^A-Za-z0-9._-]/g, "_");
  return join(stateDir, `${safeId}.json`);
}

function loadBudget(conversationId) {
  try {
    const data = JSON.parse(readFileSync(budgetPath(conversationId), "utf8"));
    return {
      used: Number.isFinite(data?.used) ? data.used : 0,
      exactUsed: Number.isFinite(data?.exactUsed) ? data.exactUsed : 0,
    };
  } catch {
    return { used: 0, exactUsed: 0 };
  }
}

function saveBudget(conversationId, state) {
  try {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(budgetPath(conversationId), `${JSON.stringify(state)}\n`, "utf8");
  } catch {
    // fail open
  }
}

function visibleText(value) {
  return typeof value === "string"
    ? value.replace(/\s+/g, " ").replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim()
    : "";
}

function isSubmittedWorkerDispatch(mapped, minChars) {
  if (mapped.toolName === "terminal.create") return true;
  if (mapped.toolName !== "terminal.write") return false;
  const args = mapped.input;
  const submitted = [args.input, args.text].filter(
    (part) => typeof part === "string" && /[\r\n]$/.test(part),
  );
  const text = [...submitted, args.message]
    .map(visibleText)
    .filter((part) => part.length > 0)
    .join(" ");
  return Array.from(text).length >= minChars;
}

/**
 * Visit the lines of a JSONL file from the last one backwards, reading 256 KB chunks from the end,
 * so a multi-MB transcript is not read whole when the wanted line is near the end. Stops when
 * visit returns true. Same lines, same order as `readFileSync(...).trimEnd().split(/\r?\n/)` reversed.
 */
export function visitLinesFromEnd(file, visit, chunkSize = 256 * 1024, maxBytes = Infinity) {
  const fd = openSync(file, "r");
  try {
    let end = fstatSync(fd).size;
    let carry = Buffer.alloc(0);
    let bytesRead = 0;
    while (end > 0 && bytesRead < maxBytes) {
      const remaining = Number.isFinite(maxBytes) ? Math.max(0, maxBytes - bytesRead) : chunkSize;
      const toRead = Math.min(chunkSize, remaining);
      if (toRead <= 0) break;
      const start = Math.max(0, end - toRead);
      const chunk = Buffer.alloc(end - start);
      const n = readSync(fd, chunk, 0, chunk.length, start);
      if (n <= 0) break;
      const slice = n < chunk.length ? chunk.subarray(0, n) : chunk;
      bytesRead += n;
      const data = carry.length > 0 ? Buffer.concat([slice, carry]) : slice;
      let stop = data.length;
      for (let i = data.length - 1; i >= 0; i -= 1) {
        if (data[i] !== 0x0a) continue;
        if (visit(data.toString("utf8", i + 1, stop).replace(/\r$/, ""))) return true;
        stop = i;
      }
      carry = data.subarray(0, stop);
      end = start;
    }
    return end === 0 && carry.length > 0 ? Boolean(visit(carry.toString("utf8").replace(/\r$/, ""))) : false;
  } finally {
    closeSync(fd);
  }
}

function lastAssistantMessageFromTranscript(transcriptPath) {
  if (!transcriptPath || !existsSync(transcriptPath)) return "";
  let found = "";
  try {
    visitLinesFromEnd(
      transcriptPath,
      (line) => {
        try {
          const entry = JSON.parse(line);
          const text =
            entry?.planner_response?.response ||
            entry?.assistant_message ||
            entry?.response ||
            "";
          if (typeof text === "string" && text.trim().length > 0) {
            found = text.trim();
            return true;
          }
        } catch {
          // skip malformed line
        }
        return false;
      },
      256 * 1024,
      DEFAULT_TRANSCRIPT_SCAN_MAX_BYTES,
    );
  } catch {
    // fail open
  }
  return found;
}

/**
 * Cheap pre-check of the leader registry, read the same way guard.isLeaderTerminal reads it.
 * Returns "not-leader" | "leader" | "unknown".
 */
function checkLeaderRegistry(terminalId, env = process.env) {
  const dataRoot = env.ANTIFAN_DATA_ROOT?.trim();
  const configDir = env.ANTIFAN_CONFIG_DIR?.trim() || (dataRoot ? join(dataRoot, "config") : "");
  if (!configDir) return "not-leader";
  try {
    const leaders = JSON.parse(readFileSync(join(configDir, "leader-terminals.json"), "utf8"))?.leaders;
    if (!Array.isArray(leaders)) return "unknown";
    return leaders.includes(terminalId) ? "leader" : "not-leader";
  } catch (err) {
    return err?.code === "ENOENT" ? "not-leader" : "unknown";
  }
}

/**
 * Cheap pre-check of the leader registry, read the same way guard.isLeaderTerminal reads it.
 * false = definitely not a leader (no config dir, or a readable registry without this id): the
 * 138 KB OMP guard module need not be loaded. null = leader or unsure: take the full guard path.
 */
export function registryRulesOutLeader(terminalId, env = process.env) {
  return checkLeaderRegistry(terminalId, env) === "not-leader" ? false : null;
}

/*
 * Google Connector first gate — "nhắc rồi cho qua" for Google actions via AntiFan (AGY twin).
 *
 * Mirrors src/omp-hooks/google-connector-policy.ts (kept self-contained because this script is
 * installed standalone into ~/.gemini/config/hooks/). Fail-open on all I/O or malformed inputs.
 */
export const GOOGLE_CONNECTOR_CODE = "GOOGLE_CONNECTOR_FIRST";
const GOOGLE_CONNECTOR_STATE_SCHEMA = "antifan-google-connector-state/1";
const GOOGLE_CONNECTOR_LOG_FILE = "google-connector-fallback.jsonl";
const GOOGLE_CONNECTOR_LOG_ROTATE_BYTES = 5 * 1024 * 1024;
const GOOGLE_CONNECTOR_STATE_DIR_NAME = "google-connector-state";
const GOOGLE_CONNECTOR_STATE_TTL_MS = 24 * 60 * 60 * 1000;
const GC_DEVICE_PATH_RE = /^(?:xd|mcp):\/\//i;
const GC_PLAYWRIGHT_RAW_RE = /^(?:(?:xd|mcp):\/\/)?(?:mcp__)?playwright/i;
const GC_ANTIFAN_SERVER_RE = /^antifan(?:[-_]?browser|[-_]?mcp)?$/i;

const GC_SHEET_TOOL_MAP = {
  anti_sheet_write_cell: "anti.sheet.write_cell",
  antifan_sheet_write_cell: "anti.sheet.write_cell",
  anti_sheet_write_range: "anti.sheet.write_range",
  anti_sheet_find_rows: "anti.sheet.find_rows",
  anti_sheet_extract: "anti.sheet.extract",
  antifan_sheet_extract: "anti.sheet.extract",
  sheet_extract: "anti.sheet.extract",
};

const GC_NAV_TOOL_MAP = {
  anti_browser_navigate: "anti.browser.navigate",
  antifan_navigate: "anti.browser.navigate",
  browser_navigate: "anti.browser.navigate",
  anti_browser_tabs_create: "anti.browser.tabs.create",
  anti_browser_open_tab: "anti.browser.tabs.create",
  antifan_open_tab: "anti.browser.tabs.create",
  browser_open_tab: "anti.browser.tabs.create",
};

const GC_SEQUENCE_TOOLS = new Set(["anti_agent_sequence", "antifan_agent_sequence"]);

const GC_SHEET_TOOL_TEXT_RE =
  /(?<![a-z0-9_])(?:mcp__antifan(?:_browser)?_)?(?:anti[._]sheet[._](?:write_cell|write_range|find_rows|extract)|antifan_sheet_(?:write_cell|extract))(?![a-z0-9_])/i;
const GC_NAV_TOOL_TEXT_RE =
  /(?<![a-z0-9_])(?:mcp__antifan(?:_browser)?_)?(?:anti[._]browser[._](?:navigate|tabs[._]create|open_tab)|antifan_(?:navigate|open_tab)|anti[._]agent[._]sequence)(?![a-z0-9_])/i;
const GC_ANTIFAN_BASH_MARKER_RE =
  /(?<![a-z0-9_-])(?:antifan(?:-agent|-mcp|-omp-mcp)?(?:\.(?:cjs|mjs|js|cmd|exe))?|mcp__antifan(?:_browser)?_)(?![a-z0-9_-])/i;
const GC_URL_LITERAL_RE = /https?:\/\/[^\s"'`<>|)\\]+/gi;

const GC_NON_ACTION_SHELL_HEADS = new Set([
  "rg",
  "grep",
  "egrep",
  "fgrep",
  "findstr",
  "sls",
  "select-string",
  "git",
  "echo",
  "printf",
  "write-output",
  "write-host",
  "cat",
  "type",
  "head",
  "tail",
  "more",
  "less",
  "get-content",
  "gc",
  "orca",
]);

function gcEmptyState(now = Date.now()) {
  return {
    schema: GOOGLE_CONNECTOR_STATE_SCHEMA,
    nudgedCount: 0,
    connectorFailed: false,
    connectorFailureReason: null,
    explicitReason: null,
    updatedAt: now,
  };
}

export function canonicalGoogleTool(name) {
  return String(name ?? "")
    .trim()
    .toLowerCase()
    .replace(/^(?:xd|mcp):\/\//, "")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .replace(/^mcp_antifan_browser_/, "")
    .replace(/^mcp_antifan_/, "")
    .replace(/^mcp_/, "");
}

export function sanitizeGoogleUrlForLog(rawUrl) {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    const host = parsed.hostname.toLowerCase();
    if (!host) return null;
    const gidMatch = /(?:^|#|&)gid=([0-9]+)/.exec(parsed.hash);
    const gidSuffix = gidMatch?.[1] ? `#gid=${gidMatch[1]}` : "";
    const clean = `${parsed.protocol}//${host}${parsed.pathname}${gidSuffix}`.replace(/[\x00-\x1f\x7f]/g, "");
    return clean.length > 240 ? clean.slice(0, 240) : clean;
  } catch {
    return null;
  }
}

export function sanitizeTextForLog(raw, maxLen = 160) {
  if (typeof raw !== "string") return "";
  let clean = raw
    .replace(/\u001b\[[0-9;]*[A-Za-z]/g, " ")
    .replace(/\u001b\][^\u0007]*\u0007/g, " ")
    .replace(/[\x00-\x1f\x7f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return "";

  clean = clean
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [REDACTED]")
    .replace(
      /\b(set-cookie|cookie)(["']?)\s*([:=])\s*(?:"[^"]*"|'[^']*'|[^\s,;}\]]+(?:\s*;\s*[^\s,;}\]]+)*)/gi,
      "$1$2$3[REDACTED]",
    )
    .replace(
      /\b(access_token|refresh_token|id_token|session[_-]?id|token|secret|api[_-]?key|password|passwd|authorization|x-api-key)(["']?)\s*([:=])\s*(?:"[^"]*"|'[^']*'|[^\s,;}\]]+)/gi,
      "$1$2$3[REDACTED]",
    )
    .replace(/\bANTIFAN_SECRET_[A-Z0-9_]*(?:\s*[:=]\s*\S+)?/g, "[REDACTED_SECRET]")
    .replace(
      /\b(?:ya29\.[A-Za-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{20,}|gh[pousr]_[A-Za-z0-9]{16,}|sk-[A-Za-z0-9]{16,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]{4,})?)\b/g,
      "[REDACTED_TOKEN]",
    )
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[REDACTED_EMAIL]")
    .replace(/(?<!\d)(?:\+?84|0)(?:3|5|7|8|9)\d(?:[\s.-]?\d){7}(?!\d)/g, "[REDACTED_PHONE]");

  if (maxLen > 3 && clean.length > maxLen) {
    return `${clean.slice(0, maxLen - 3).trimEnd()}...`;
  }
  return clean.slice(0, maxLen);
}

export function matchGoogleConnectorUrl(rawUrl) {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    const host = parsed.hostname.toLowerCase();
    const sanitizedUrl = sanitizeGoogleUrlForLog(trimmed);
    if (!sanitizedUrl) return null;

    if (host === "docs.google.com") {
      const m = /^\/(?:u\/\d+\/)?(spreadsheets|document|presentation)(?:\/|$)/i.exec(parsed.pathname);
      if (!m || !m[1]) return null;
      const kind = m[1].toLowerCase();
      const service = kind === "spreadsheets" ? "sheets" : kind === "document" ? "docs" : "slides";
      return { service, sanitizedUrl };
    }
    if (host === "drive.google.com") {
      return { service: "drive", sanitizedUrl };
    }
    return null;
  } catch {
    return null;
  }
}

function gcUnwrapCall(toolName, input) {
  const raw = String(toolName ?? "").trim();
  const tool = canonicalGoogleTool(raw);
  if (tool === "write") {
    const target = typeof input.path === "string" ? input.path.trim() : "";
    if (GC_DEVICE_PATH_RE.test(target)) {
      const body = typeof input.content === "string" ? input.content : "";
      let parsed = {};
      try {
        parsed = record(JSON.parse(body));
      } catch {
        // non-JSON content carries no arguments
      }
      return { rawTool: target, tool: canonicalGoogleTool(target), input: parsed };
    }
  }
  return { rawTool: raw, tool, input };
}

function gcFindUrlInSequence(input) {
  for (const key of ["actions", "steps"]) {
    const steps = input[key];
    if (!Array.isArray(steps)) continue;
    for (const step of steps) {
      const rec = record(step);
      const kind = String(rec.type ?? rec.action ?? "").trim().toLowerCase();
      if (kind !== "navigate") continue;
      if (typeof rec.url !== "string") continue;
      const matched = matchGoogleConnectorUrl(rec.url);
      if (matched) return matched;
    }
  }
  return null;
}

function gcFindUrlInText(text) {
  const matches = text.match(GC_URL_LITERAL_RE);
  if (!matches) return null;
  for (const candidate of matches) {
    const matched = matchGoogleConnectorUrl(candidate);
    if (matched) return matched;
  }
  return null;
}

function gcDetectTargetInText(text, via) {
  const sheetMatch = GC_SHEET_TOOL_TEXT_RE.exec(text);
  if (sheetMatch?.[0]) {
    const canonical = canonicalGoogleTool(sheetMatch[0]);
    const mapped = GC_SHEET_TOOL_MAP[canonical] ?? "anti.sheet.extract";
    return { kind: "sheet", tool: mapped, service: "sheets", url: null };
  }
  if (GC_NAV_TOOL_TEXT_RE.test(text)) {
    const urlMatch = gcFindUrlInText(text);
    if (urlMatch) {
      return {
        kind: "url",
        tool: via === "eval" ? "eval(anti.browser.navigate)" : "bash(antifan)",
        service: urlMatch.service,
        url: urlMatch.sanitizedUrl,
      };
    }
  }
  return null;
}

function gcLeadingWords(words) {
  let i = 0;
  while (i < words.length) {
    const w = (words[i] ?? "").replace(/^[({&]+/, "");
    if (
      w.length === 0 ||
      /^[A-Za-z_]\w*=/.test(w) ||
      /^\$env:\w+=/i.test(w) ||
      SOLO_SKIP_WORDS.has(w.toLowerCase())
    ) {
      i += 1;
      continue;
    }
    break;
  }
  return words.slice(i);
}

function gcBashTouchesAntiFanGoogle(command) {
  if (!GC_ANTIFAN_BASH_MARKER_RE.test(command)) return null;
  for (const seg of soloSegments(command)) {
    const words = gcLeadingWords(seg);
    if (words.length === 0) continue;
    const head = soloBaseName((words[0] ?? "").replace(/^[({&]+/, ""));
    if (GC_NON_ACTION_SHELL_HEADS.has(head)) continue;
    if (head === "node" && words.slice(1, 4).some((w) => w === "--test")) continue;
    const segText = words.join(" ");
    if (!GC_ANTIFAN_BASH_MARKER_RE.test(segText)) continue;
    const hit = gcDetectTargetInText(segText, "bash");
    if (hit) return hit;
  }
  return null;
}

export function detectGoogleConnectorTarget({ toolName, input, serverName } = {}) {
  if (typeof serverName === "string" && serverName.trim().length > 0) {
    if (!GC_ANTIFAN_SERVER_RE.test(serverName.trim())) return null;
  }

  const rawInput = record(input);
  const { rawTool, tool, input: unwrappedInput } = gcUnwrapCall(toolName, rawInput);
  if (!tool || GC_PLAYWRIGHT_RAW_RE.test(rawTool) || GC_PLAYWRIGHT_RAW_RE.test(String(toolName ?? ""))) {
    return null;
  }

  const sheetDisplay = GC_SHEET_TOOL_MAP[tool];
  if (sheetDisplay) {
    return { kind: "sheet", tool: sheetDisplay, service: "sheets", url: null };
  }

  const navDisplay = GC_NAV_TOOL_MAP[tool];
  if (navDisplay) {
    const url = typeof unwrappedInput.url === "string" ? unwrappedInput.url : "";
    const matched = matchGoogleConnectorUrl(url);
    if (!matched) return null;
    return { kind: "url", tool: navDisplay, service: matched.service, url: matched.sanitizedUrl };
  }

  if (GC_SEQUENCE_TOOLS.has(tool)) {
    const matched = gcFindUrlInSequence(unwrappedInput);
    if (!matched) return null;
    return { kind: "url", tool: "anti.agent.sequence", service: matched.service, url: matched.sanitizedUrl };
  }

  if (tool === "eval") {
    const code = typeof unwrappedInput.code === "string" ? unwrappedInput.code : "";
    if (!code) return null;
    return gcDetectTargetInText(code, "eval");
  }

  if (tool === "bash") {
    const command = typeof unwrappedInput.command === "string" ? unwrappedInput.command : "";
    if (!command) return null;
    return gcBashTouchesAntiFanGoogle(command);
  }

  return null;
}

const GC_ORCA_SUBCOMMANDS = new Set(["sheets", "docs", "drive"]);

function gcExtractOrcaRecursive(command, depth) {
  for (const seg of soloSegments(command)) {
    const words = gcLeadingWords(seg);
    if (words.length === 0) continue;
    const headRaw = (words[0] ?? "").replace(/^[({&]+/, "");
    const head = soloBaseName(headRaw);
    if (SOLO_CD_WORDS.has(head)) continue;

    if (head === "orca") {
      const rest = words.slice(1);
      const positionals = rest.filter((w) => !w.startsWith("-"));
      const sub = (positionals[0] ?? "").toLowerCase();
      if (GC_ORCA_SUBCOMMANDS.has(sub)) {
        const hasHelpOnly = positionals.length <= 1 && rest.some((w) => w === "--help" || w === "-h");
        if (hasHelpOnly) continue;
        const action = (positionals[1] ?? "").toLowerCase();
        if (action === "help" || (rest.includes("--help") && !action)) continue;
        const summary = action ? `orca ${sub} ${action}` : `orca ${sub}`;
        return { service: sub, summary };
      }
      continue;
    }

    if (SOLO_SHELL_WORDS.has(head) && depth < 2) {
      const rest = words.slice(1);
      const flagIdx = rest.findIndex((w) => SOLO_SHELL_COMMAND_FLAG_RE.test(w));
      if (flagIdx >= 0 && flagIdx + 1 < rest.length) {
        const inner = rest.slice(flagIdx + 1).join(" ");
        const found = gcExtractOrcaRecursive(inner, depth + 1);
        if (found) return found;
      }
    }
  }
  return null;
}

export function extractOrcaGoogleConnectorCommand(command) {
  if (typeof command !== "string" || !/\borca\b/i.test(command)) return null;
  return gcExtractOrcaRecursive(command, 0);
}

const GC_STRUCTURED_CLI_ERROR_PATTERNS = [
  /command exited with code\s+[1-9]\d*/i,
  /\bexit(?:ed)?\s*(?:with\s+)?code\s*[:=]?\s*[1-9]\d*\b/i,
  /No\s+(?:spreadsheet|document|file|folder|presentation)\b[^\n]{0,140}\bcan see\b/i,
  /"(?:ok|success)"\s*:\s*false\b/i,
  /"error"\s*:\s*"[^"]+"/i,
  /^(?:error|err|fatal|orca(?:\s+(?:sheets|docs|drive))?)\s*(?:\[\w+\]|\(?\d{3}\)?)?\s*:\s*[^\n]*(?:permission|forbidden|unauthorized|not found|access denied|quota|rate limit|too large|exceeds|cannot see|unavailable|not connected|failed|unable to|does not exist|no such file|\b40[134]\b)/im,
  /^(?:error|http|status)\s*[:=]?\s*40[134]\b[^\n]*/im,
  /^google\s+connector\b[^\n]{0,80}\b(?:unavailable|not connected|error|failed|not configured)\b/im,
];

const GC_UNBOUNDED_EXIT_CONNECTOR_ERROR_PATTERNS = [
  /\b(?:http|status|error|code)\s*[:=]?\s*40[134]\b/i,
  /\b(?:permission\s*(?:denied|error|required)|does not have permission|insufficient permissions?|access\s+denied)\b/i,
  /\b(?:unable to|failed to|cannot|can't|couldn't)\s+(?:find|open|read|write|access|fetch|download|upload)\b/i,
  /\b(?:quota exceeded|rate limit|file too large|exceeds\s+(?:size|limit|max)|too large for connector)\b/i,
  /google\s+connector[^\n]{0,60}\b(?:unavailable|not connected|error|failed)\b/i,
  /^(?:error|err|fatal|forbidden|unauthorized)\s*[:\-]/im,
  /\b(?:(?:spreadsheet|sheet|document|doc|file|folder|drive|resource)\s+not\s+found|does not exist|no such file)\b/i,
];

export function detectOrcaConnectorFailure({ command, isError, exitCode, error, outputText, stderrText } = {}) {
  const cmd = extractOrcaGoogleConnectorCommand(command);
  if (!cmd) return null;

  const output = typeof outputText === "string" ? outputText : "";
  const stderrRaw = typeof stderrText === "string" ? stderrText : "";
  const errStr =
    typeof error === "string"
      ? error
      : error && typeof error === "object" && "message" in error
        ? String(error.message ?? "")
        : "";

  const cleanOutput = output.replace(/\u001b\[[0-9;]*m/g, "");
  const cleanStderr = stderrRaw.replace(/\u001b\[[0-9;]*m/g, "");
  const numericExit = typeof exitCode === "number" && Number.isFinite(exitCode) ? exitCode : undefined;

  if (isError === true || error === true || errStr.trim().length > 0) {
    const detail = sanitizeTextForLog(errStr || cleanStderr || cleanOutput || "command failed", 110);
    return sanitizeTextForLog(`${cmd.summary}: ${detail}`, 150);
  }
  if (numericExit !== undefined && numericExit !== 0) {
    const detail = sanitizeTextForLog(cleanStderr || cleanOutput || `exit code ${numericExit}`, 110);
    return sanitizeTextForLog(`${cmd.summary} (exit ${numericExit}): ${detail}`, 150);
  }

  for (const text of [cleanStderr, cleanOutput]) {
    if (!text) continue;
    for (const pattern of GC_STRUCTURED_CLI_ERROR_PATTERNS) {
      const matched = pattern.exec(text);
      if (matched?.[0]) {
        const snippet = sanitizeTextForLog(matched[0], 110);
        return sanitizeTextForLog(`${cmd.summary}: ${snippet}`, 150);
      }
    }
  }

  if (cleanStderr.trim().length > 0) {
    for (const pattern of GC_UNBOUNDED_EXIT_CONNECTOR_ERROR_PATTERNS) {
      const matched = pattern.exec(cleanStderr);
      if (matched?.[0]) {
        const snippet = sanitizeTextForLog(matched[0], 110);
        return sanitizeTextForLog(`${cmd.summary}: ${snippet}`, 150);
      }
    }
  }

  if (numericExit === undefined) {
    for (const pattern of GC_UNBOUNDED_EXIT_CONNECTOR_ERROR_PATTERNS) {
      const matched = pattern.exec(cleanOutput);
      if (matched?.[0]) {
        const snippet = sanitizeTextForLog(matched[0], 110);
        return sanitizeTextForLog(`${cmd.summary}: ${snippet}`, 150);
      }
    }
  }

  return null;
}

const GC_SHEET_CONTEXT_RE =
  /(?:(?<![\p{L}\d_])(?:google\s*sheets?|spreadsheets?|sheets?|cells?|data\s*validation|conditional\s+format(?:ting)?|connector|fallback|antifan|orca\s+sheets|b[aả]ng\s*t[ií]nh|(?:trong|tr[eê]n|cho|c[uủ]a|m[aà]u|g[oộ]p|[dđ][iị]nh\s*d[aạ]ng)\s+[oô]|[oô]\s+[A-Za-z]{1,3}\d+)(?![\p{L}\d_]))/iu;

const GC_FALLBACK_REASON_PATTERNS = [
  {
    label: "explicit",
    re: /(?:l[yý]\s*do\s*fallback|fallback\s*(?:reason|qua\s*antifan|antifan)|d[uù]ng\s*antifan\s*v[iì]|use\s+antifan\s+because)\s*[:\-–]?\s*([^\r\n]{4,160})/i,
  },
  {
    label: "connector_gap",
    re: /(?:google\s*connector|orca\s+(?:sheets|docs|drive)|connector)\s+(?:kh[oô]ng|ch[uư]a|l[oỗ]i|th[aấ]t\s*b[aạ]i|fail(?:ed)?|thi[eế]u\s*quy[eề]n|kh[oô]ng\s*h[oỗ]\s*tr[oợ]|kh[oô]ng\s*th[aấ]y|cannot\s+see|no\s+access|unsupported)/i,
  },
  {
    label: "private_unshared",
    re: /(?:(?:sheet|google\s*sheet|file|t[aà]i\s*li[eệ]u|drive|doc|b[aả]ng\s*t[ií]nh)\s+(?:ri[eê]ng\s*t[uư]|private|ch[uư]a\s*(?:chia\s*s[eẻ]|share|c[aấ]p\s*quy[eề]n)|kh[oô]ng\s*(?:chia\s*s[eẻ]|share))|(?:ch[uư]a\s*(?:chia\s*s[eẻ]|share)|thi[eế]u\s*quy[eề]n)\s+(?:cho\s+)?(?:t[aà]i\s*kho[aả]n\s+)?(?:google\s+)?connector)/i,
  },
  {
    label: "in_cell_image",
    re: /(?:(?:[aả]nh|h[iì]nh(?:\s*[aả]nh)?|image)\s+(?:trong\s+[oô]|in[-\s]*cell|embedded\s+in\s+cell)|in[-\s]*cell\s+image)/i,
  },
  {
    label: "sheet_formatting_strict",
    re: /(?:[dđ][iị]nh\s*d[aạ]ng\s+(?:[oô]|cell|b[aả]ng\s*t[ií]nh|sheet)(?![\p{L}\d_])|\bcell\s*(?:color|format(?:ting)?|background|merge)\b|\bconditional\s+format(?:ting)?\b|\bdata\s*validation\b|(?<![\p{L}\d_])g[oộ]p\s*[oô](?![\p{L}\d_])|\bmerge\s*cells?\b)/iu,
  },
  {
    label: "sheet_formatting_contextual",
    requireSheetContext: true,
    re: /(?:t[oô]\s*m[aà]u|m[aà]u\s*n[eề]n|background\s*color|\bdropdown\b|x[aá]c\s*th[uự]c\s*d[uữ]\s*li[eệ]u|[dđ][iị]nh\s*d[aạ]ng\s+(?:m[aà]u|b[aả]ng|ui)|(?:ch[eè]n|xo[aá]|x[oó]a|th[eê]m|insert|delete)\s+(?:d[oò]ng|h[aà]ng|c[oộ]t|rows?|columns?))/iu,
  },
  {
    label: "slides_or_forms",
    re: /(?:\bgoogle\s+(?:slides?|forms?|presentations?)\b|\b(?:slides?|forms?)\b[^\r\n]{0,50}\b(?:google\s*connector|connector|fallback|antifan|presentations?)\b|\b(?:google\s*connector|connector|fallback|antifan|presentations?)\b[^\r\n]{0,50}\b(?:slides?|forms?)\b)/i,
  },
  {
    label: "large_file",
    re: /(?:(?:file|t[eệ]p|upload|download)\s+(?:l[oớ]n|n[aặ]ng|v[uư][oợ]t|qu[aá]|>|>=)\s*(?:570\s*kb|2[.,]9\s*mb|\d+\s*mb)|(?:>|>=|qu[aá]|v[uư][oợ]t)\s*(?:570\s*kb|2[.,]9\s*mb))/i,
  },
];

function gcStripNudgeEchoLines(text) {
  if (!text.includes(GOOGLE_CONNECTOR_CODE)) return text;
  return text
    .split(/\r?\n/)
    .filter((line) => !line.includes(GOOGLE_CONNECTOR_CODE))
    .join("\n");
}

export function detectExplicitFallbackReason(text) {
  if (typeof text !== "string" || text.trim().length === 0) return null;
  const cleaned = gcStripNudgeEchoLines(text);
  if (!cleaned.trim()) return null;

  let hasSheetContext = null;
  for (const { label, re, requireSheetContext } of GC_FALLBACK_REASON_PATTERNS) {
    if (requireSheetContext) {
      hasSheetContext ??= GC_SHEET_CONTEXT_RE.test(cleaned);
      if (!hasSheetContext) continue;
    }
    const m = re.exec(cleaned);
    if (!m) continue;
    const rawSnippet = label === "explicit" && m[1] ? m[1] : m[0];
    const sanitized = sanitizeTextForLog(rawSnippet, 120);
    if (sanitized.length >= 4) return sanitized;
  }
  return null;
}

const GC_EXPLICIT_REASON_KEYS = [
  "fallbackReason",
  "googleFallbackReason",
  "reason",
  "note",
  "context",
  "why",
  "justification",
];

function gcIsCommentBoundary(prev) {
  return prev === "" || prev === "\n" || prev === "\r" || prev === " " || prev === "\t";
}

function gcCommentLinesOnly(text, mode) {
  const comments = [];
  let quote = null;
  const len = text.length;

  for (let i = 0; i < len; i += 1) {
    const ch = text.charAt(i);
    if (quote !== null) {
      if (ch === "\\" && quote !== "'") {
        i += 1;
        continue;
      }
      if (mode === "bash" && quote === '"' && ch === "`") {
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
      } else if ((ch === "\n" || ch === "\r") && quote !== "`") {
        quote = null;
      }
      continue;
    }

    if (mode === "bash" && ch === "\\") {
      i += 1;
      continue;
    }

    if (ch === '"' || ch === "'" || (mode === "eval" && ch === "`")) {
      quote = ch;
      continue;
    }

    const prev = i > 0 ? text.charAt(i - 1) : "";
    if (mode === "eval") {
      if (ch === "/" && text.charAt(i + 1) === "/") {
        if (prev !== ":" && gcIsCommentBoundary(prev)) {
          let end = i + 2;
          while (end < len && text.charAt(end) !== "\n" && text.charAt(end) !== "\r") end += 1;
          comments.push(text.slice(i, end).trim());
          i = end - 1;
          continue;
        }
        i += 1;
        continue;
      }
      if (ch === "/" && text.charAt(i + 1) === "*") {
        const closeAt = text.indexOf("*/", i + 2);
        const end = closeAt >= 0 ? closeAt + 2 : len;
        comments.push(text.slice(i, end).trim());
        i = end - 1;
        continue;
      }
    } else if (ch === "#" && gcIsCommentBoundary(prev)) {
      let end = i + 1;
      while (end < len && text.charAt(end) !== "\n" && text.charAt(end) !== "\r") end += 1;
      comments.push(text.slice(i, end).trim());
      i = end - 1;
    }
  }

  return comments.join("\n");
}

function gcExtractExplicitReasonFromCall({ input, eventContext, toolName } = {}) {
  const rec = record(input);
  for (const dedicated of ["fallbackReason", "googleFallbackReason"]) {
    const val = rec[dedicated];
    if (typeof val === "string") {
      const clean = sanitizeTextForLog(val, 120);
      if (clean.length >= 4) return clean;
    }
  }
  for (const key of GC_EXPLICIT_REASON_KEYS) {
    const val = rec[key];
    if (typeof val === "string") {
      const hit = detectExplicitFallbackReason(val);
      if (hit) return hit;
    }
  }
  if (typeof eventContext === "string" && eventContext.trim().length > 0) {
    const hit = detectExplicitFallbackReason(eventContext);
    if (hit) return hit;
  }
  const tool = canonicalGoogleTool(toolName ?? "");
  if (tool === "eval" && typeof rec.code === "string") {
    const hit = detectExplicitFallbackReason(gcCommentLinesOnly(rec.code, "eval"));
    if (hit) return hit;
  }
  if (tool === "bash" && typeof rec.command === "string") {
    const hit = detectExplicitFallbackReason(gcCommentLinesOnly(rec.command, "bash"));
    if (hit) return hit;
  }
  return null;
}

function gcBuildNudgeMessage(target) {
  const targetLabel = target.url ? `${target.tool} -> ${target.url}` : target.tool;
  return (
    `${GOOGLE_CONNECTOR_CODE}: Ưu tiên dùng Google Connector trước khi thao tác Google qua AntiFan (${targetLabel}). ` +
    `Lệnh thay thế: \`orca sheets read\` / \`orca sheets write\` (Google Sheets), \`orca docs read\` (Google Docs), \`orca drive read\` (Google Drive). ` +
    `Điều kiện cho qua (không khoá cứng session): ` +
    `(1) thử chạy \`orca sheets|docs|drive\` trước — nếu Connector lỗi/thiếu quyền/không thấy file, lần gọi AntiFan tiếp theo tự động qua; ` +
    `(2) hoặc nêu rõ lý do fallback bằng chữ (vd: ảnh trong ô, định dạng ô/màu/dropdown/chèn-xoá dòng, Slides/Forms, file lớn >570KB/>2.9MB, chưa chia sẻ cho Connector); ` +
    `(3) nếu vẫn cần dùng AntiFan sau khi đã cân nhắc, gọi lại sẽ được cho qua và ghi log đo tỉ lệ fallback.`
  );
}

function gcResolveDataRoot(env = process.env) {
  const dataRoot = env.ANTIFAN_DATA_ROOT?.trim();
  if (dataRoot) return resolve(dataRoot);
  const configDir = env.ANTIFAN_CONFIG_DIR?.trim();
  if (configDir) return dirname(resolve(configDir));
  return resolve(DEFAULT_DATA_ROOT);
}

export function resolveGoogleConnectorLogPath(env = process.env) {
  const override = env.ANTIFAN_GOOGLE_CONNECTOR_LOG_PATH?.trim();
  if (override) return resolve(override);
  return join(gcResolveDataRoot(env), "runtime", GOOGLE_CONNECTOR_LOG_FILE);
}

export function resolveGoogleConnectorStateDir(env = process.env) {
  const override = env.ANTIFAN_GOOGLE_CONNECTOR_STATE_DIR?.trim();
  if (override) return resolve(override);
  return join(gcResolveDataRoot(env), "runtime", GOOGLE_CONNECTOR_STATE_DIR_NAME);
}

function gcSafeSessionId(sessionId) {
  const clean = String(sessionId || "default")
    .trim()
    .replace(/[^A-Za-z0-9._-]/g, "_")
    .slice(0, 96);
  return clean && clean !== "." && clean !== ".." ? clean : "default";
}

function gcLoadState(sessionId, env = process.env, now = Date.now()) {
  const filePath = join(resolveGoogleConnectorStateDir(env), `${gcSafeSessionId(sessionId)}.json`);
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return gcEmptyState(now);
    if (parsed.schema !== GOOGLE_CONNECTOR_STATE_SCHEMA) return gcEmptyState(now);
    const updatedAt = typeof parsed.updatedAt === "number" && Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : 0;
    if (updatedAt <= 0 || now - updatedAt > GOOGLE_CONNECTOR_STATE_TTL_MS) return gcEmptyState(now);
    return {
      schema: GOOGLE_CONNECTOR_STATE_SCHEMA,
      nudgedCount:
        typeof parsed.nudgedCount === "number" && Number.isFinite(parsed.nudgedCount) && parsed.nudgedCount >= 0
          ? Math.floor(parsed.nudgedCount)
          : 0,
      connectorFailed: parsed.connectorFailed === true,
      connectorFailureReason:
        typeof parsed.connectorFailureReason === "string" && parsed.connectorFailureReason.trim()
          ? sanitizeTextForLog(parsed.connectorFailureReason, 150)
          : null,
      explicitReason:
        typeof parsed.explicitReason === "string" && parsed.explicitReason.trim()
          ? sanitizeTextForLog(parsed.explicitReason, 120)
          : null,
      updatedAt,
    };
  } catch {
    return gcEmptyState(now);
  }
}

function gcSaveState(sessionId, state, env = process.env, now = Date.now()) {
  const dir = resolveGoogleConnectorStateDir(env);
  const filePath = join(dir, `${gcSafeSessionId(sessionId)}.json`);
  const tmpPath = `${filePath}.tmp-${process.pid}-${now}-${Math.random().toString(36).slice(2, 6)}`;
  const sanitizedState = {
    schema: GOOGLE_CONNECTOR_STATE_SCHEMA,
    nudgedCount: Math.max(0, Math.floor(state.nudgedCount)),
    connectorFailed: state.connectorFailed === true,
    connectorFailureReason: state.connectorFailureReason ? sanitizeTextForLog(state.connectorFailureReason, 150) : null,
    explicitReason: state.explicitReason ? sanitizeTextForLog(state.explicitReason, 120) : null,
    updatedAt: now,
  };
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(tmpPath, `${JSON.stringify(sanitizedState)}\n`, "utf8");
    renameSync(tmpPath, filePath);
    return true;
  } catch {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // ignore cleanup error
    }
    return false;
  }
}

function gcAppendLog(entry, env = process.env) {
  try {
    const logPath = resolveGoogleConnectorLogPath(env);
    mkdirSync(dirname(logPath), { recursive: true });
    try {
      const fd = openSync(logPath, "r");
      try {
        if (fstatSync(fd).size > GOOGLE_CONNECTOR_LOG_ROTATE_BYTES) {
          closeSync(fd);
          const rotatedPath = /\.jsonl$/i.test(logPath)
            ? logPath.replace(/\.jsonl$/i, ".1.jsonl")
            : `${logPath}.1`;
          renameSync(logPath, rotatedPath);
        } else {
          closeSync(fd);
        }
      } catch {
        try {
          closeSync(fd);
        } catch {}
      }
    } catch {
      // file does not exist yet
    }
    const sanitizedEntry = {
      timestamp: entry.timestamp,
      sessionId: gcSafeSessionId(entry.sessionId),
      runtime: entry.runtime,
      tool: sanitizeTextForLog(entry.tool, 80),
      url: entry.url ? sanitizeGoogleUrlForLog(entry.url) : null,
      allowKind: entry.allowKind,
      reason: sanitizeTextForLog(entry.reason, 160),
    };
    writeFileSync(logPath, `${JSON.stringify(sanitizedEntry)}\n`, { encoding: "utf8", flag: "a" });
    return true;
  } catch {
    return false;
  }
}

function gcReasonFromTranscript(transcriptPath) {
  if (!transcriptPath || !existsSync(transcriptPath)) return null;
  let found = null;
  let linesChecked = 0;
  try {
    visitLinesFromEnd(
      transcriptPath,
      (line) => {
        if (linesChecked >= 20) return true;
        linesChecked += 1;
        try {
          const entry = JSON.parse(line);
          if (!entry || typeof entry !== "object") return false;
          const typeLower = String(entry.type ?? entry.role ?? "").toLowerCase();
          if (typeLower === "tool_result" || typeLower === "toolresult" || typeLower === "tool") return false;
          if (entry.toolCallId || entry.toolResult) return false;
          const userTexts = [];
          const assistantTexts = [];
          if (typeof entry.user_message === "string") userTexts.push(entry.user_message);
          if (typeof entry.prompt === "string") userTexts.push(entry.prompt);
          if (typeof entry.planner_response?.response === "string") {
            assistantTexts.push(entry.planner_response.response);
          }
          if (typeof entry.assistant_message === "string") assistantTexts.push(entry.assistant_message);
          if (typeof entry.response === "string") assistantTexts.push(entry.response);
          const msgRole = String(entry.message?.role ?? "").toLowerCase();
          if (typeof entry.message?.content === "string") {
            if (msgRole === "user") userTexts.push(entry.message.content);
            else if (msgRole === "assistant") assistantTexts.push(entry.message.content);
          }
          for (const text of assistantTexts) {
            if (!text.trim()) continue;
            const hit = detectExplicitFallbackReason(text);
            if (hit) {
              found = hit;
              return true;
            }
          }
          for (const text of userTexts) {
            if (!text.trim()) continue;
            const hit = detectExplicitFallbackReason(text);
            if (hit) {
              found = hit;
            }
            return true;
          }
        } catch {
          // ignore malformed line
        }
        return false;
      },
      32 * 1024,
      32 * 1024,
    );
  } catch {
    return null;
  }
  return found;
}

function gcExtractOutputText(hookInput) {
  const candidates = [
    hookInput?.output,
    hookInput?.result,
    hookInput?.toolOutput,
    hookInput?.response,
    hookInput?.stdout,
    hookInput?.stderr,
    hookInput?.content,
  ];
  const parts = [];
  for (const cand of candidates) {
    if (typeof cand === "string" && cand.length > 0) parts.push(cand);
    else if (Array.isArray(cand)) {
      for (const item of cand) {
        if (typeof item === "string") parts.push(item);
        else if (item && typeof item === "object" && typeof item.text === "string") parts.push(item.text);
      }
    } else if (cand && typeof cand === "object") {
      if (typeof cand.stdout === "string") parts.push(cand.stdout);
      if (typeof cand.stderr === "string") parts.push(cand.stderr);
      if (typeof cand.text === "string") parts.push(cand.text);
      if (typeof cand.message === "string") parts.push(cand.message);
    }
  }
  return parts.join("\n");
}

function gcExtractPromptText(hookInput) {
  if (typeof hookInput?.prompt === "string") return hookInput.prompt;
  if (typeof hookInput?.user_prompt === "string") return hookInput.user_prompt;
  if (typeof hookInput?.userPrompt === "string") return hookInput.userPrompt;
  if (typeof hookInput?.message === "string") return hookInput.message;
  return "";
}

function gcExtractStderrText(hookInput) {
  const parts = [];
  if (typeof hookInput?.stderr === "string" && hookInput.stderr.length > 0) parts.push(hookInput.stderr);
  if (typeof hookInput?.output?.stderr === "string" && hookInput.output.stderr.length > 0) {
    parts.push(hookInput.output.stderr);
  }
  if (typeof hookInput?.result?.stderr === "string" && hookInput.result.stderr.length > 0) {
    parts.push(hookInput.result.stderr);
  }
  return parts.join("\n");
}

function gcRecordPromptReasonAgy(sessionId, hookInput, env = process.env) {
  try {
    const prompt = gcExtractPromptText(hookInput);
    if (!prompt.trim()) return;
    const reason = detectExplicitFallbackReason(prompt);
    const state = gcLoadState(sessionId, env);
    if (reason) {
      state.explicitReason = reason;
      gcSaveState(sessionId, state, env);
    } else if (state.explicitReason !== null) {
      state.explicitReason = null;
      gcSaveState(sessionId, state, env);
    }
  } catch {
    // fail open
  }
}

function gcRecordPostToolOutcomeAgy(sessionId, hookInput, env = process.env) {
  try {
    const mapped = mapAgyToolCall(hookInput?.toolCall);
    const tool = canonicalGoogleTool(mapped.toolName);
    if (tool !== "bash" && tool !== "eval") return;
    const command = tool === "bash" ? mapped.input?.command : mapped.input?.code;
    if (typeof command !== "string" || !command) return;

    const failure = detectOrcaConnectorFailure({
      command,
      isError: hookInput?.isError === true,
      exitCode: hookInput?.exitCode ?? hookInput?.code ?? hookInput?.status,
      error: hookInput?.error,
      outputText: gcExtractOutputText(hookInput),
      stderrText: gcExtractStderrText(hookInput),
    });
    if (!failure) return;

    const state = gcLoadState(sessionId, env);
    state.connectorFailed = true;
    state.connectorFailureReason = failure;
    gcSaveState(sessionId, state, env);
  } catch {
    // fail open
  }
}

export function evaluateGoogleConnectorGateAgy({
  mapped,
  hookInput = {},
  sessionId = "default",
  env = process.env,
  now = Date.now(),
} = {}) {
  try {
    const target = detectGoogleConnectorTarget({
      toolName: mapped?.toolName,
      input: mapped?.input,
      serverName: mapped?.serverName,
    });
    if (!target) return null;

    const state = gcLoadState(sessionId, env, now);
    const eventContext = [
      typeof hookInput?.fallbackReason === "string" ? hookInput.fallbackReason : "",
      typeof hookInput?.reason === "string" ? hookInput.reason : "",
      typeof hookInput?.context === "string" ? hookInput.context : "",
      typeof hookInput?.prompt === "string" ? hookInput.prompt : "",
    ]
      .filter(Boolean)
      .join("\n");

    let callExplicitReason = gcExtractExplicitReasonFromCall({
      input: mapped?.input,
      eventContext,
      toolName: mapped?.toolName,
    });
    if (!callExplicitReason && !state.explicitReason && !state.connectorFailed) {
      callExplicitReason = gcReasonFromTranscript(hookInput?.transcriptPath);
    }

    const allow = (allowKind, reason) => {
      const cleanReason = sanitizeTextForLog(reason, 160);
      const nextState = {
        ...state,
        ...(allowKind === "explicit_reason" ? { explicitReason: sanitizeTextForLog(cleanReason, 120) } : {}),
        updatedAt: now,
      };
      gcSaveState(sessionId, nextState, env, now);
      gcAppendLog(
        {
          timestamp: new Date(now).toISOString(),
          sessionId,
          runtime: "agy",
          tool: target.tool,
          url: target.url,
          allowKind,
          reason: cleanReason,
        },
        env,
      );
      return null;
    };

    if (state.connectorFailed) {
      return allow("connector_failed", state.connectorFailureReason || "orca google connector failed in session");
    }

    const explicit = callExplicitReason ?? state.explicitReason;
    if (explicit) {
      return allow("explicit_reason", explicit);
    }

    if (state.nudgedCount >= 1) {
      return allow("post_nudge", "retried after GOOGLE_CONNECTOR_FIRST nudge");
    }

    const saved = gcSaveState(
      sessionId,
      {
        ...state,
        nudgedCount: state.nudgedCount + 1,
        updatedAt: now,
      },
      env,
      now,
    );
    // Fail-open when state storage cannot be persisted so we never trap the session in a repeat nudge loop.
    if (!saved) return null;

    return gcBuildNudgeMessage(target);
  } catch {
    return null;
  }
}

/*
 * Busy-target guard for `orca orchestration send` (AGY self-contained twin).
 *
 * Mirrors src/omp-hooks/orca-send-busy-policy.ts so OMP and AGY apply identical rules
 * without cross-runtime imports. Strictly fail-open on CLI errors, timeouts, or corrupt JSON.
 */
export const ORCA_SEND_BUSY_CODE = "REFUSED_SEND_BUSY";
const OSB_DEFAULT_WINDOW_MS = 10 * 60 * 1000;
const OSB_DEFAULT_TIMEOUT_MS = 5_000;
const OSB_LOG_FILE = "orca-send-busy-gate.jsonl";
const OSB_LOG_ROTATE_BYTES = 5 * 1024 * 1024;
const OSB_MAX_NESTED_DEPTH = 3;
const OSB_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OSB_SKIP_WORDS = new Set(["call", "command", "exec", "nohup", "time", "env", "sudo", "&"]);
const OSB_SHELL_WORDS = new Set(["bash", "sh", "zsh", "dash", "ksh", "cmd", "powershell", "pwsh"]);
const OSB_SHELL_FLAG_RE = /^(?:-[a-z]*c|\/[ck]|-command)$/i;
const OSB_REDIRECT_RE = /^(?:\d*|&)(?:>>?|<)(.*)$/;
const OSB_POSIX_ASSIGN_RE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/;
const OSB_PS_ASSIGN_INLINE_RE = /^\$env:([A-Za-z_][A-Za-z0-9_]*)=(.*)$/i;
const OSB_PS_ENV_VAR_RE = /^\$env:([A-Za-z_][A-Za-z0-9_]*)$/i;
const OSB_SECRET_REDACT_RE =
  /(?:Bearer\s+[A-Za-z0-9._~+/=-]+|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*|(?:token|cookie|password|secret|api[_-]?key|authorization)\s*[:=]\s*[^\s,;]+)/gi;
const OSB_SEND_BOOL_FLAGS = new Set(["--help", "-h", "--json", "--full", "--interrupt"]);
const OSB_GLOBAL_VALUE_FLAGS = new Set(["--pairing-code", "--environment"]);
const OSB_GLOBAL_BOOL_FLAGS = new Set(["--help", "-h", "--json"]);
const OSB_STOPPED_STATES = new Set([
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
const OSB_DEAD_LIVENESS = new Set([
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
const OSB_STOPPED_TERMINAL = new Set(["exited", "closed", "stopped", "dead", "released", "gone"]);
const OSB_ACTIVE_ACTIVITIES = new Set([
  "working",
  "running",
  "busy",
  "active",
  "thinking",
  "in_progress",
  "starting",
  "streaming",
]);
const OSB_ACTIVE_FALLBACK_STATES = new Set([
  "running",
  "working",
  "busy",
  "active",
  "in_progress",
  "dispatched",
  "ready",
  "starting",
]);

function osbStripHeredocs(text) {
  return text
    .replace(/<<-?[ \t]*(["']?)([A-Za-z_][\w.-]*)\1([^\n]*)\n[\s\S]*?\n[ \t]*\2(?=\r?\n|$)/g, (_all, _q, _tag, tail) => `${tail}\n`)
    .replace(/@(["'])[ \t]*\r?\n[\s\S]*?\r?\n\1@/g, '""');
}

function osbSplitSegments(text) {
  const segments = [];
  let words = [];
  let word = "";
  let hasWord = false;
  let quote = null;
  const endWord = () => {
    if (hasWord) words.push(word);
    word = "";
    hasWord = false;
  };
  const endSegment = () => {
    endWord();
    if (words.length > 0) segments.push(words);
    words = [];
  };
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charAt(i);
    if (quote !== null) {
      if (ch === quote) quote = null;
      else if (ch === "\\" && quote === '"' && (text.charAt(i + 1) === '"' || text.charAt(i + 1) === "\\")) {
        word += text.charAt(i + 1);
        i += 1;
      } else word += ch;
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

function osbStripRedirects(words) {
  const out = [];
  for (let i = 0; i < words.length; i += 1) {
    const m = OSB_REDIRECT_RE.exec(words[i]);
    if (m === null) {
      out.push(words[i]);
      continue;
    }
    if (m[1] === "") i += 1;
  }
  return out;
}

function osbBaseName(token) {
  const clean = String(token || "").replace(/^[({]+|[)}]+$/g, "");
  const parts = clean.split(/[\\/]/);
  return (parts[parts.length - 1] || "").toLowerCase().replace(/\.(?:cmd|exe|ps1|bat)$/, "");
}

function osbIsOrcaBinary(token) {
  const clean = String(token || "").replace(/^[({]+|[)}]+$/g, "");
  if (!clean) return false;
  const parts = clean.split(/[\\/]/);
  return /^orca(?:\.(?:exe|cmd|bat|ps1))?$/i.test(parts[parts.length - 1] || "");
}

function osbParseStandaloneAssignment(words) {
  if (words.length === 0) return null;
  if (words.length === 3 && words[1] === "=") {
    const m = OSB_PS_ENV_VAR_RE.exec(words[0]);
    if (m?.[1]) return { [m[1]]: words[2] };
  }
  if (words.length === 1) {
    const ps = OSB_PS_ASSIGN_INLINE_RE.exec(words[0]);
    if (ps?.[1]) return { [ps[1]]: ps[2] };
  }
  const start = words[0].toLowerCase() === "export" ? 1 : 0;
  if (start >= words.length) return null;
  const parsed = {};
  for (let i = start; i < words.length; i += 1) {
    const m = OSB_POSIX_ASSIGN_RE.exec(words[i]);
    if (!m?.[1]) return null;
    parsed[m[1]] = m[2];
  }
  return Object.keys(parsed).length > 0 ? parsed : null;
}

function osbParseSendArgs(args, inlineEnv) {
  let idx = 0;
  let isRemote = false;
  while (idx < args.length) {
    const token = args[idx] || "";
    const lower = token.toLowerCase();
    if (OSB_GLOBAL_BOOL_FLAGS.has(lower)) {
      if (lower === "--help" || lower === "-h") return null;
      idx += 1;
      continue;
    }
    const eq = lower.indexOf("=");
    const flagName = eq >= 0 ? lower.slice(0, eq) : lower;
    if (OSB_GLOBAL_VALUE_FLAGS.has(flagName)) {
      const val = eq >= 0 ? token.slice(eq + 1) : (args[idx + 1] || "");
      if (flagName === "--pairing-code" || (flagName === "--environment" && val.trim().toLowerCase() !== "local")) {
        isRemote = true;
      }
      idx += eq >= 0 ? 1 : 2;
      continue;
    }
    break;
  }

  if ((args[idx] || "").toLowerCase() !== "orchestration" || (args[idx + 1] || "").toLowerCase() !== "send") {
    return null;
  }

  const rest = args.slice(idx + 2);
  let rawTo = null;
  let chat = null;
  let type = null;
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i] || "";
    const lower = token.toLowerCase();
    if (lower === "--help" || lower === "-h") return null;
    if (!token.startsWith("-") || token === "-") continue;
    if (OSB_SEND_BOOL_FLAGS.has(lower)) continue;
    const eq = token.indexOf("=");
    const flag = (eq >= 0 ? token.slice(0, eq) : token).toLowerCase();
    let value;
    if (eq >= 0) {
      value = token.slice(eq + 1);
    } else {
      if (i + 1 >= rest.length) break;
      value = rest[i + 1] || "";
      i += 1;
    }
    if (flag === "--to") rawTo = value.trim();
    else if (flag === "--chat") chat = value.trim();
    else if (flag === "--type") type = value.trim().toLowerCase();
    else if (flag === "--on" || flag === "--on-client" || flag === "--pairing-code") isRemote = true;
    else if (flag === "--environment" && value.trim().toLowerCase() !== "local") isRemote = true;
  }

  if (!rawTo) return null;
  if (chat !== null && chat.toLowerCase() === "new") return null;

  const dispatchMatch = /^dispatch:(.+)$/i.exec(rawTo);
  if (dispatchMatch?.[1]?.trim()) {
    return { targetKind: "dispatch", targetId: dispatchMatch[1].trim(), rawTo, chat, type, isRemote, inlineEnv };
  }
  const botMatch = /^bot:(.+)$/i.exec(rawTo);
  if (botMatch?.[1]?.trim()) {
    return { targetKind: "bot", targetId: botMatch[1].trim(), rawTo, chat, type, isRemote, inlineEnv };
  }
  return null;
}

function osbCollect(source, inheritedEnv, depth, out) {
  const lineEnv = { ...inheritedEnv };
  for (const raw of osbSplitSegments(osbStripHeredocs(source))) {
    const words = osbStripRedirects(raw);
    if (words.length === 0) continue;
    const standalone = osbParseStandaloneAssignment(words);
    if (standalone !== null) {
      Object.assign(lineEnv, standalone);
      continue;
    }
    const segEnv = { ...lineEnv };
    let i = 0;
    while (i < words.length) {
      const token = (words[i] || "").replace(/^[({]+/, "");
      if (!token) {
        i += 1;
        continue;
      }
      const posix = OSB_POSIX_ASSIGN_RE.exec(token);
      if (posix?.[1]) {
        segEnv[posix[1]] = posix[2];
        i += 1;
        continue;
      }
      const psInline = OSB_PS_ASSIGN_INLINE_RE.exec(token);
      if (psInline?.[1]) {
        segEnv[psInline[1]] = psInline[2];
        i += 1;
        continue;
      }
      const lower = token.toLowerCase();
      if (OSB_SKIP_WORDS.has(lower)) {
        i += 1;
        if (lower === "env") {
          while (i < words.length && (words[i] || "").startsWith("-")) i += 1;
        }
        continue;
      }
      break;
    }
    const head = (words[i] || "").replace(/^[({]+/, "");
    if (!head) continue;
    if (osbIsOrcaBinary(head)) {
      const parsed = osbParseSendArgs(words.slice(i + 1), segEnv);
      if (parsed !== null) out.push(parsed);
      continue;
    }
    const base = osbBaseName(head);
    if (OSB_SHELL_WORDS.has(base) && depth < OSB_MAX_NESTED_DEPTH) {
      const rest = words.slice(i + 1);
      const flagIdx = rest.findIndex((word) => OSB_SHELL_FLAG_RE.test(word));
      if (flagIdx >= 0) {
        const nested = rest.slice(flagIdx + 1).join(" ");
        if (nested.trim().length > 0) osbCollect(nested, segEnv, depth + 1, out);
      }
    }
  }
}

export function extractOrcaSendCommandsAgy(command) {
  if (typeof command !== "string" || !/orca/i.test(command) || !/orchestration/i.test(command) || !/send/i.test(command)) {
    return [];
  }
  const out = [];
  osbCollect(command, {}, 0, out);
  return out;
}

export function resolveOrcaSendBusyLogPathAgy(env = process.env) {
  const override = env.ANTIFAN_SEND_BUSY_LOG_PATH?.trim();
  if (override) return resolve(override);
  return join(gcResolveDataRoot(env), "runtime", OSB_LOG_FILE);
}

function osbResolveWindowMs(env, explicitMs) {
  if (typeof explicitMs === "number" && Number.isFinite(explicitMs) && explicitMs > 0) return explicitMs;
  const raw = env.ANTIFAN_SEND_BUSY_WINDOW_MS?.trim();
  if (raw) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return OSB_DEFAULT_WINDOW_MS;
}

function osbResolveTimeoutMs(env, explicitMs) {
  if (typeof explicitMs === "number" && Number.isFinite(explicitMs) && explicitMs > 0) {
    return Math.min(15_000, Math.max(500, Math.floor(explicitMs)));
  }
  const raw = env.ANTIFAN_SEND_BUSY_TIMEOUT_MS?.trim();
  if (raw) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) return Math.min(15_000, Math.max(500, Math.floor(parsed)));
  }
  return OSB_DEFAULT_TIMEOUT_MS;
}

function osbResolveOrcaBin(env) {
  const override = env.ANTIFAN_ORCA_BIN?.trim();
  if (override) return override;
  if (process.platform === "win32") {
    const localAppData = env.LOCALAPPDATA?.trim();
    if (localAppData) {
      const candidate = join(localAppData, "Programs", "orca", "resources", "bin", "orca.exe");
      if (existsSync(candidate)) return candidate;
    }
    return "orca.exe";
  }
  return "orca";
}

function osbDefaultRunOrca(args, { timeoutMs, env }) {
  const bin = osbResolveOrcaBin(env);
  const isNodeScript = /\.(?:mjs|cjs|js)$/i.test(bin);
  const execPath = isNodeScript ? process.execPath : bin;
  const execArgs = isNodeScript ? [bin, ...args] : args;
  try {
    const stdout = execFileSync(execPath, execArgs, {
      encoding: "utf8",
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { ok: true, stdout: typeof stdout === "string" ? stdout : "", stderr: "", exitCode: 0 };
  } catch (err) {
    const stdout = typeof err?.stdout === "string" ? err.stdout : Buffer.isBuffer(err?.stdout) ? err.stdout.toString("utf8") : "";
    const stderr = typeof err?.stderr === "string" ? err.stderr : Buffer.isBuffer(err?.stderr) ? err.stderr.toString("utf8") : "";
    return {
      ok: false,
      stdout,
      stderr,
      exitCode: typeof err?.status === "number" ? err.status : null,
      error: err?.code || err?.message || "orca CLI failed",
    };
  }
}

function osbSanitize(raw, maxLen = 200) {
  const collapsed = String(raw ?? "")
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
    .replace(OSB_SECRET_REDACT_RE, "[REDACTED]")
    .replace(/\s+/g, " ")
    .trim();
  return collapsed.length > maxLen ? `${collapsed.slice(0, maxLen - 1)}…` : collapsed;
}

function osbAppendLog(entry, env = process.env) {
  try {
    const logPath = resolveOrcaSendBusyLogPathAgy(env);
    mkdirSync(dirname(logPath), { recursive: true });
    try {
      const fd = openSync(logPath, "r");
      try {
        if (fstatSync(fd).size > OSB_LOG_ROTATE_BYTES) {
          closeSync(fd);
          const rotated = /\.jsonl$/i.test(logPath) ? logPath.replace(/\.jsonl$/i, ".1.jsonl") : `${logPath}.1`;
          renameSync(logPath, rotated);
        } else {
          closeSync(fd);
        }
      } catch {
        try {
          closeSync(fd);
        } catch {}
      }
    } catch {
      // file does not exist yet
    }
    const cleanEntry = {
      ts: entry.ts,
      runtime: entry.runtime,
      action: entry.action,
      target: osbSanitize(entry.target, 160),
      targetKind: entry.targetKind,
      chatId: entry.chatId ? osbSanitize(entry.chatId, 96) : null,
      lastActivityMinutes:
        typeof entry.lastActivityMinutes === "number" && Number.isFinite(entry.lastActivityMinutes) && entry.lastActivityMinutes >= 0
          ? Math.floor(entry.lastActivityMinutes)
          : null,
      workerState: entry.workerState ? osbSanitize(entry.workerState, 64) : null,
      reason: osbSanitize(entry.reason, 80),
      forceReason: entry.forceReason ? osbSanitize(entry.forceReason, 200) : null,
    };
    writeFileSync(logPath, `${JSON.stringify(cleanEntry)}\n`, { encoding: "utf8", flag: "a" });
    return true;
  } catch {
    return false;
  }
}

function osbParseJson(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return null;
  try {
    const direct = JSON.parse(trimmed);
    if (direct && typeof direct === "object" && !Array.isArray(direct)) return direct;
  } catch {}
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const sliced = JSON.parse(trimmed.slice(start, end + 1));
    if (sliced && typeof sliced === "object" && !Array.isArray(sliced)) return sliced;
  } catch {}
  return null;
}

function osbParseTsMs(value) {
  if (typeof value === "number") return Number.isFinite(value) && value > 0 ? value : null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      return Number.isFinite(n) && n > 0 ? n : null;
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function osbParseRelMinutes(value) {
  if (typeof value !== "string") return null;
  const text = value.trim().toLowerCase();
  if (!text) return null;
  if (text === "just now" || text === "now" || text === "<1m ago" || text === "< 1m ago") return 0;
  if (/^\d+\s*(?:s|sec|secs|second|seconds)\b/.test(text)) return 0;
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

function osbStrLower(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function osbInterpretWorkerShow(payload, now) {
  if (!payload || payload.ok === false) return null;
  const result = record(payload.result ?? payload);
  if (Object.keys(result).length === 0) return null;
  const dispatchObj = record(result.dispatch);
  const workerObj = record(result.worker);
  const projectionObj = record(result.projection);
  const stageObj = record(projectionObj.stage);
  const livenessObj = record(projectionObj.liveness);
  const evidenceObj = record(projectionObj.evidence);
  const resourceObj = record(projectionObj.resource);
  const observationObj = record(result.observation);

  const completedAt = result.completedAt ?? dispatchObj.completedAt;
  const activity = osbStrLower(result.activity ?? stageObj.activity);
  const state = osbStrLower(result.state ?? workerObj.state ?? stageObj.worker);
  const dispatchStatus = osbStrLower(dispatchObj.status ?? stageObj.dispatch);
  const outcome = osbStrLower(result.outcome ?? projectionObj.outcome);
  const liveness = osbStrLower(
    typeof result.liveness === "string"
      ? result.liveness
      : (record(result.liveness).verdict ?? livenessObj.verdict ?? observationObj.status),
  );
  const terminalState = osbStrLower(result.terminalState ?? resourceObj.terminalState);

  const labelParts = [liveness, activity || state || dispatchStatus].filter(Boolean);
  const workerState = labelParts.length > 0 ? labelParts.join("/") : null;

  let lastActivityMinutes = null;
  for (const cand of [
    result.lastActivityAt,
    evidenceObj.lastObservedAt,
    livenessObj.observedAt,
    workerObj.updatedAt,
    result.updatedAt,
    dispatchObj.lastHeartbeatAt,
    dispatchObj.dispatchedAt,
  ]) {
    const ts = osbParseTsMs(cand);
    if (ts !== null) {
      const ageMs = Math.max(0, now - ts);
      if (Number.isFinite(ageMs)) {
        lastActivityMinutes = Math.floor(ageMs / 60_000);
        break;
      }
    }
  }
  if (lastActivityMinutes === null) {
    lastActivityMinutes = osbParseRelMinutes(result.lastActivity);
  }

  if (completedAt !== null && completedAt !== undefined && String(completedAt).trim() !== "") {
    return { busy: false, workerState: workerState ?? "completed", lastActivityMinutes };
  }
  if (
    (activity && OSB_STOPPED_STATES.has(activity)) ||
    (state && OSB_STOPPED_STATES.has(state)) ||
    (dispatchStatus && OSB_STOPPED_STATES.has(dispatchStatus)) ||
    (outcome && OSB_STOPPED_STATES.has(outcome))
  ) {
    return { busy: false, workerState, lastActivityMinutes };
  }
  if (liveness && OSB_DEAD_LIVENESS.has(liveness)) {
    return { busy: false, workerState, lastActivityMinutes };
  }
  if (terminalState && OSB_STOPPED_TERMINAL.has(terminalState)) {
    return { busy: false, workerState, lastActivityMinutes };
  }

  const busy =
    (activity !== "" && OSB_ACTIVE_ACTIVITIES.has(activity)) ||
    (activity === "" && liveness === "live" && (state === "" || OSB_ACTIVE_FALLBACK_STATES.has(state)));
  return { busy, workerState, lastActivityMinutes };
}

function osbInterpretBotChats(payload, requestedBot, requestedChatId, now, windowMs) {
  if (!payload || payload.ok === false) return null;
  const result = record(payload.result ?? payload);
  if (!Array.isArray(result.chats)) return null;
  const botName = typeof result.bot === "string" && result.bot.trim().length > 0 ? result.bot.trim() : requestedBot;
  const chats = result.chats.map((item) => record(item));

  let targetChat;
  if (requestedChatId) {
    targetChat = chats.find((c) => typeof c.id === "string" && c.id.trim() === requestedChatId);
  } else {
    targetChat =
      chats.find((c) => c.home === true && c.closed !== true) ??
      chats.find((c) => c.home === true);
  }
  if (!targetChat) return { busy: false, botName, chatId: requestedChatId, lastActivityMinutes: null };

  const chatId = typeof targetChat.id === "string" && targetChat.id.trim() ? targetChat.id.trim() : requestedChatId;
  if (targetChat.closed === true) return { busy: false, botName, chatId, lastActivityMinutes: null };

  const lastActivityMs = osbParseTsMs(targetChat.lastActivityAt);
  if (lastActivityMs === null) return { busy: false, botName, chatId, lastActivityMinutes: null };
  const ageMs = now - lastActivityMs;
  if (!Number.isFinite(ageMs)) return { busy: false, botName, chatId, lastActivityMinutes: null };
  const clampedAgeMs = Math.max(0, ageMs);
  const lastActivityMinutes = Math.floor(clampedAgeMs / 60_000);
  if (!Number.isFinite(lastActivityMinutes)) return { busy: false, botName, chatId, lastActivityMinutes: null };

  return { busy: clampedAgeMs < windowMs, botName, chatId, lastActivityMinutes };
}

function osbQuoteShellArg(value) {
  return /\s/.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value;
}

function osbBuildRefusal(targetLabel, minutes, inspectCommand, missingForceReason) {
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

function osbResolveBotNameFromList(botId, runOrca, timeoutMs, env) {
  const listRes = runOrca(["bot", "list", "--json"], { timeoutMs, env });
  if (!listRes.ok) return null;
  const parsed = osbParseJson(listRes.stdout);
  if (!parsed || parsed.ok === false) return null;
  const result = record(parsed.result ?? parsed);
  if (!Array.isArray(result.bots)) return null;
  const lower = botId.toLowerCase();
  for (const item of result.bots) {
    const bot = record(item);
    const id = typeof bot.id === "string" ? bot.id.trim().toLowerCase() : "";
    const name = typeof bot.name === "string" ? bot.name.trim() : "";
    if (id === lower && name) return name;
  }
  return null;
}

function osbWarn(onWarn, message) {
  try {
    if (typeof onWarn === "function") onWarn(message);
    else process.stderr.write(`[orca-send-busy-gate] warn: ${osbSanitize(message, 200)}\n`);
  } catch {}
}

export function evaluateOrcaSendBusyGateAgy(
  mapped,
  { env = process.env, now = Date.now(), windowMs, timeoutMs, runOrca = osbDefaultRunOrca, writeLog = true, onWarn } = {},
) {
  try {
    if (!mapped || typeof mapped !== "object") return null;
    const tool = canonicalGuardTool(mapped.toolName);
    if (tool !== "bash") return null;
    const command = record(mapped.input).command;
    if (typeof command !== "string" || command.length === 0) return null;

    const commands = extractOrcaSendCommandsAgy(command);
    if (commands.length === 0) return null;

    const effectiveNow = typeof now === "number" && Number.isFinite(now) ? now : Date.now();
    const effectiveWindow = osbResolveWindowMs(env, windowMs);
    const effectiveTimeout = osbResolveTimeoutMs(env, timeoutMs);

    for (const cmd of commands) {
      if (cmd.isRemote) continue;
      const forceEnabled = (cmd.inlineEnv.ORCA_SEND_FORCE ?? env.ORCA_SEND_FORCE ?? "").trim() === "1";
      const forceReason = (cmd.inlineEnv.ORCA_SEND_FORCE_REASON ?? env.ORCA_SEND_FORCE_REASON ?? "").trim();

      if (cmd.targetKind === "dispatch") {
        const targetLabel = `dispatch:${cmd.targetId}`;
        const inspectCmd = `orca orchestration worker-show --dispatch ${osbQuoteShellArg(cmd.targetId)}`;
        const res = runOrca(["orchestration", "worker-show", "--dispatch", cmd.targetId, "--json"], {
          timeoutMs: effectiveTimeout,
          env,
        });
        if (!res.ok) {
          if (forceEnabled && forceReason.length > 0) {
            if (writeLog) {
              osbAppendLog(
                {
                  ts: new Date(effectiveNow).toISOString(),
                  runtime: "agy",
                  action: "forced",
                  target: targetLabel,
                  targetKind: "dispatch",
                  chatId: null,
                  lastActivityMinutes: null,
                  workerState: null,
                  reason: "forced_inspect_unavailable",
                  forceReason,
                },
                env,
              );
            }
          } else {
            osbWarn(onWarn, `worker-show failed for ${targetLabel}: ${res.error ?? res.stderr ?? "unknown error"}`);
          }
          continue;
        }
        const parsed = osbParseJson(res.stdout);
        const inspected = parsed ? osbInterpretWorkerShow(parsed, effectiveNow) : null;
        if (!inspected) {
          osbWarn(onWarn, `worker-show returned unparsable JSON for ${targetLabel}`);
          continue;
        }
        if (!inspected.busy) continue;

        if (forceEnabled && forceReason.length > 0) {
          if (writeLog) {
            osbAppendLog(
              {
                ts: new Date(effectiveNow).toISOString(),
                runtime: "agy",
                action: "forced",
                target: targetLabel,
                targetKind: "dispatch",
                chatId: null,
                lastActivityMinutes: inspected.lastActivityMinutes,
                workerState: inspected.workerState,
                reason: "forced_by_env",
                forceReason,
              },
              env,
            );
          }
          continue;
        }

        if (writeLog) {
          osbAppendLog(
            {
              ts: new Date(effectiveNow).toISOString(),
              runtime: "agy",
              action: "blocked",
              target: targetLabel,
              targetKind: "dispatch",
              chatId: null,
              lastActivityMinutes: inspected.lastActivityMinutes,
              workerState: inspected.workerState,
              reason: forceEnabled ? "force_missing_reason" : "dispatch_working",
              forceReason: null,
            },
            env,
          );
        }
        return osbBuildRefusal(targetLabel, inspected.lastActivityMinutes, inspectCmd, forceEnabled);
      }

      // Bot target
      let botQuery = cmd.targetId;
      let chatsRes = runOrca(["bot", "chats", "--bot", botQuery, "--json"], {
        timeoutMs: effectiveTimeout,
        env,
      });
      if (!chatsRes.ok && OSB_UUID_RE.test(botQuery)) {
        const resolvedName = osbResolveBotNameFromList(botQuery, runOrca, effectiveTimeout, env);
        if (resolvedName) {
          botQuery = resolvedName;
          chatsRes = runOrca(["bot", "chats", "--bot", botQuery, "--json"], {
            timeoutMs: effectiveTimeout,
            env,
          });
        }
      }
      if (!chatsRes.ok) {
        if (forceEnabled && forceReason.length > 0) {
          if (writeLog) {
            osbAppendLog(
              {
                ts: new Date(effectiveNow).toISOString(),
                runtime: "agy",
                action: "forced",
                target: cmd.chat ? `bot:${botQuery} (chat ${cmd.chat})` : `bot:${botQuery}`,
                targetKind: "bot",
                chatId: cmd.chat,
                lastActivityMinutes: null,
                workerState: null,
                reason: "forced_inspect_unavailable",
                forceReason,
              },
              env,
            );
          }
        } else {
          osbWarn(onWarn, `bot chats failed for bot:${botQuery}: ${chatsRes.error ?? chatsRes.stderr ?? "unknown error"}`);
        }
        continue;
      }

      const parsed = osbParseJson(chatsRes.stdout);
      const inspected = parsed
        ? osbInterpretBotChats(parsed, botQuery, cmd.chat, effectiveNow, effectiveWindow)
        : null;
      if (!inspected) {
        osbWarn(onWarn, `bot chats returned unparsable JSON for bot:${botQuery}`);
        continue;
      }
      if (!inspected.busy) continue;

      const targetLabel = inspected.chatId ? `bot:${inspected.botName} (chat ${inspected.chatId})` : `bot:${inspected.botName}`;
      const inspectCmd = `orca bot chats --bot ${osbQuoteShellArg(inspected.botName)} --json`;

      if (forceEnabled && forceReason.length > 0) {
        if (writeLog) {
          osbAppendLog(
            {
              ts: new Date(effectiveNow).toISOString(),
              runtime: "agy",
              action: "forced",
              target: targetLabel,
              targetKind: "bot",
              chatId: inspected.chatId,
              lastActivityMinutes: inspected.lastActivityMinutes,
              workerState: null,
              reason: "forced_by_env",
              forceReason,
            },
            env,
          );
        }
        continue;
      }

      if (writeLog) {
        osbAppendLog(
          {
            ts: new Date(effectiveNow).toISOString(),
            runtime: "agy",
            action: "blocked",
            target: targetLabel,
            targetKind: "bot",
            chatId: inspected.chatId,
            lastActivityMinutes: inspected.lastActivityMinutes,
            workerState: null,
            reason: forceEnabled ? "force_missing_reason" : "bot_chat_recent_activity",
            forceReason: null,
          },
          env,
        );
      }
      return osbBuildRefusal(targetLabel, inspected.lastActivityMinutes, inspectCmd, forceEnabled);
    }

    return null;
  } catch {
    return null;
  }
}

const WORKER_DISPATCH_TOOLS = new Set(["terminal.create", "terminal.write"]);

async function main() {
  const fallbackEvent = parseEventArg();
  if (fallbackEvent) globalThis.__ev = fallbackEvent;
  const input = await readStdin(resolveStdinTimeoutMs(), fallbackEvent);
  const eventName = String(input.hookEventName || fallbackEvent || "");
  globalThis.__ev = eventName;

  const terminalId = process.env.ANTIFAN_TERMINAL_SESSION_ID?.trim();
  const googleSessionId =
    typeof input.conversationId === "string" && input.conversationId.trim()
      ? input.conversationId.trim()
      : terminalId || "default";

  if (eventName === "UserPromptSubmit") {
    gcRecordPromptReasonAgy(googleSessionId, input);
    emitAndExit("{}");
    return;
  }

  if (!ACTIVITY_EVENTS.has(eventName)) {
    emitAndExit("{}");
    return;
  }

  if (eventName === "PreInvocation") {
    gcRecordPromptReasonAgy(googleSessionId, input);
  } else if (eventName === "PostToolUse") {
    gcRecordPostToolOutcomeAgy(googleSessionId, input);
  }

  if (!terminalId) {
    let denial = null;
    if (eventName === "PreToolUse") {
      const mapped = mapAgyToolCall(input.toolCall);
      denial =
        soloDevCliSafetyDenial(mapped, input.cwd) ??
        (await appRestartDenial(mapped)) ??
        evaluateOrcaSendBusyGateAgy(mapped) ??
        evaluateGoogleConnectorGateAgy({ mapped, hookInput: input, sessionId: googleSessionId });
    }
    if (denial) emitAndExit(JSON.stringify({ decision: "deny", reason: denial }));
    else emitAndExit(eventName === "PreToolUse" ? "{\"decision\":\"allow\"}" : "{}");
    return;
  }

  // Record lifecycle activity for every agy terminal before any guard fast-path.
  // Fail-open: write errors never affect allow/deny decisions or stdout output.
  recordAgyActivity({ terminalId, eventName, input });

  if (eventName === "PreInvocation" || eventName === "PostInvocation") {
    emitAndExit("{}");
    return;
  }

  let preMapped = null;
  if (eventName === "PreToolUse") {
    preMapped = mapAgyToolCall(input.toolCall);
    if (!isGuardedPreTool(preMapped)) {
      const googleDenial = evaluateGoogleConnectorGateAgy({
        mapped: preMapped,
        hookInput: input,
        sessionId: googleSessionId,
      });
      if (googleDenial) emitAndExit(JSON.stringify({ decision: "deny", reason: googleDenial }));
      else emitAndExit("{\"decision\":\"allow\"}");
      return;
    }
    const denial =
      soloDevCliSafetyDenial(preMapped, input.cwd) ??
      (await appRestartDenial(preMapped)) ??
      evaluateOrcaSendBusyGateAgy(preMapped);
    if (denial) {
      emitAndExit(JSON.stringify({ decision: "deny", reason: denial }));
      return;
    }
  } else if (eventName === "PostToolUse") {
    if (input.error) {
      emitAndExit("{}");
      return;
    }
    preMapped = mapAgyToolCall(input.toolCall);
    if (!WORKER_DISPATCH_TOOLS.has(preMapped.toolName)) {
      emitAndExit("{}");
      return;
    }
  }

  const leaderStatus = checkLeaderRegistry(terminalId);
  if (leaderStatus === "not-leader") {
    if (eventName === "PreToolUse") {
      const mapped = preMapped ?? mapAgyToolCall(input.toolCall);
      const googleDenial = evaluateGoogleConnectorGateAgy({
        mapped,
        hookInput: input,
        sessionId: googleSessionId,
      });
      if (googleDenial) emitAndExit(JSON.stringify({ decision: "deny", reason: googleDenial }));
      else emitAndExit("{\"decision\":\"allow\"}");
      return;
    }
    emitAndExit("{}");
    return;
  }

  if (eventName === "PostToolUse" && leaderStatus === "leader") {
    if (isSubmittedWorkerDispatch(preMapped, LEADER_DISPATCH_MIN_CHARS)) {
      saveBudget(input.conversationId, { used: 0, exactUsed: 0 });
    }
    emitAndExit("{}");
    return;
  }

  if (!existsSync(OMP_LEADER_GUARD)) {
    if (eventName === "PreToolUse") {
      const mapped = preMapped ?? mapAgyToolCall(input.toolCall);
      const googleDenial = evaluateGoogleConnectorGateAgy({
        mapped,
        hookInput: input,
        sessionId: googleSessionId,
      });
      if (googleDenial) emitAndExit(JSON.stringify({ decision: "deny", reason: googleDenial }));
      else emitAndExit("{\"decision\":\"allow\"}");
      return;
    }
    emitAndExit("{}");
    return;
  }

  const guard = await import(pathToFileURL(OMP_LEADER_GUARD).href);
  if (leaderStatus !== "leader" && !(await guard.isLeaderTerminal())) {
    if (eventName === "PreToolUse") {
      const mapped = preMapped ?? mapAgyToolCall(input.toolCall);
      const googleDenial = evaluateGoogleConnectorGateAgy({
        mapped,
        hookInput: input,
        sessionId: googleSessionId,
      });
      if (googleDenial) emitAndExit(JSON.stringify({ decision: "deny", reason: googleDenial }));
      else emitAndExit("{\"decision\":\"allow\"}");
      return;
    }
    emitAndExit("{}");
    return;
  }

  const cwd = typeof input.cwd === "string" && input.cwd.trim() ? input.cwd.trim() : process.cwd();

  if (eventName === "PreToolUse") {
    const mapped = preMapped ?? mapAgyToolCall(input.toolCall);
    if (!mapped.toolName) {
      emitAndExit("{\"decision\":\"allow\"}");
      return;
    }
    const params = { toolName: mapped.toolName, input: mapped.input, cwd };
    let refusal = guard.planLeaderToolCall(params) ?? guard.planLeaderAsk(params);

    if (!refusal) {
      const label = guard.investigationLabel(params);
      if (label !== null && !guard.isHandedOverRead(params)) {
        const state = loadBudget(input.conversationId);
        const exactFree = guard.isExactFileRead(params);
        if (exactFree && state.exactUsed < guard.LEADER_EXACT_READ_LIMIT) {
          state.exactUsed += 1;
          saveBudget(input.conversationId, state);
        } else if (state.used >= guard.LEADER_INVESTIGATE_LIMIT) {
          refusal = {
            code: guard.LEADER_GUARD_CODES.INVESTIGATE,
            reason: `${guard.LEADER_GUARD_CODES.INVESTIGATE}: Leader đã dùng hết ${guard.LEADER_INVESTIGATE_LIMIT} lượt điều tra kể từ lần giao việc gần nhất. Giao việc cho worker (terminal.create / terminal.write) thay vì tự đọc/dò code (lệnh bị chặn: ${label}).`,
          };
        } else {
          state.used += 1;
          saveBudget(input.conversationId, state);
        }
      }
    }

    if (refusal) {
      emitAndExit(JSON.stringify({ decision: "deny", reason: refusal.reason }));
      return;
    }
    const googleDenial = evaluateGoogleConnectorGateAgy({
      mapped,
      hookInput: input,
      sessionId: googleSessionId,
    });
    if (googleDenial) {
      emitAndExit(JSON.stringify({ decision: "deny", reason: googleDenial }));
      return;
    }
    emitAndExit("{\"decision\":\"allow\"}");
    return;
  }

  if (eventName === "PostToolUse") {
    if (!input.error) {
      const mapped = preMapped ?? mapAgyToolCall(input.toolCall);
      if (isSubmittedWorkerDispatch(mapped, guard.LEADER_DISPATCH_MIN_CHARS)) {
        saveBudget(input.conversationId, { used: 0, exactUsed: 0 });
      }
    }
    emitAndExit("{}");
    return;
  }

  if (eventName === "Stop") {
    const lastText = lastAssistantMessageFromTranscript(input.transcriptPath);
    const question = guard.planLeaderStopQuestion({
      stop_hook_active: Boolean(input.continuationActive),
      last_assistant_message: lastText ? { role: "assistant", content: lastText } : undefined,
    });
    const open = guard.findOpenJobs(terminalId);
    const leaked = guard.findLeakedWorkers(terminalId);
    const waitingDispatchedOnly =
      question === null &&
      leaked.length === 0 &&
      open.length > 0 &&
      open.every((j) => j.state === "dispatched") &&
      hasLiveLeaderWaiter(terminalId);
    if ((question === null && open.length === 0 && leaked.length === 0) || waitingDispatchedOnly) {
      emitAndExit("{}");
      return;
    }
    const reason = [
      question?.reason ?? "",
      open.length > 0 ? guard.buildStopReason(open) : "",
      leaked.length > 0 ? guard.buildLeakReason(leaked) : "",
    ]
      .filter((part) => part.length > 0)
      .join("\n\n");
    emitAndExit(JSON.stringify({ decision: "continue", reason }));
    return;
  }

  emitAndExit("{}");
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.stdout.on("error", (err) => {
    if (err?.code === "EPIPE") process.exit(0);
  });
  main().catch(() => {
    // fail open: never trap the session
    emitAndExit(globalThis.__ev === "PreToolUse" ? "{\"decision\":\"allow\"}" : "{}");
  });
}
