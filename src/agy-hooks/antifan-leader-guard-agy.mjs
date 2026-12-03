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
  if (String(serverName || "").toLowerCase() === "antifan") {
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
    return { toolName, input: record(args.Arguments) };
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

const WORKER_DISPATCH_TOOLS = new Set(["terminal.create", "terminal.write"]);

async function main() {
  const fallbackEvent = parseEventArg();
  if (fallbackEvent) globalThis.__ev = fallbackEvent;
  const input = await readStdin(resolveStdinTimeoutMs(), fallbackEvent);
  const eventName = String(input.hookEventName || fallbackEvent || "");
  globalThis.__ev = eventName;

  if (!ACTIVITY_EVENTS.has(eventName)) {
    emitAndExit("{}");
    return;
  }

  const terminalId = process.env.ANTIFAN_TERMINAL_SESSION_ID?.trim();
  if (!terminalId) {
    const denial = eventName === "PreToolUse" ? await appRestartDenial(mapAgyToolCall(input.toolCall)) : null;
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
      emitAndExit("{\"decision\":\"allow\"}");
      return;
    }
    const denial = await appRestartDenial(preMapped);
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
    emitAndExit(eventName === "PreToolUse" ? "{\"decision\":\"allow\"}" : "{}");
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
    emitAndExit(eventName === "PreToolUse" ? "{\"decision\":\"allow\"}" : "{}");
    return;
  }

  const guard = await import(pathToFileURL(OMP_LEADER_GUARD).href);
  if (leaderStatus !== "leader" && !(await guard.isLeaderTerminal())) {
    emitAndExit(eventName === "PreToolUse" ? "{\"decision\":\"allow\"}" : "{}");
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
