/**
 * Playwright MCP is the fallback surface, not the first one (AGENTS.md section 3.1): a call to a
 * `mcp__playwright_*` tool is refused until the same session has seen an AntiFan call fail with a code
 * that section lets an agent fall back on, or the AntiFan MCP report that it is not connected.
 *
 * The refusal names the AntiFan call for the target the call addresses: `anti.browser.navigate` with
 * the same `file:` URL for a file inside the session workspace, a folder served over
 * `http://127.0.0.1:<port>` for a file outside it, and `anti.browser.navigate` with the same URL for a
 * loopback page. The text never unlocks anything: every Playwright call stays refused until a real
 * AntiFan failure, whatever it targets.
 *
 * The session's own tool results are what the hook reads: `tool_result` carries the tool name, the
 * input and the content, so an AntiFan call is recognised whether it is a direct `mcp__antifan_*`
 * tool call, a `write xd://mcp__antifan_*`, or an `eval` cell that calls `tool.mcp__antifan_*`. The
 * record is kept per session id (a subagent has its own), so a parent's outage does not unlock a
 * subagent that has not met one.
 *
 * It applies inside an AntiFan terminal (`ANTIFAN_TERMINAL_SESSION_ID`) or when OMP configures an
 * AntiFan MCP server: a session with neither has nothing to fall back from. A hook failure never blocks a call.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { StorageLocations } from "../main/config/storage-locations";

/** Codes AGENTS.md section 3.1 names as a reason to use Playwright, plus NO_RENDER_SURFACE from the 02/11/2026 Reaudit outage. */
export const FALLBACK_CODES = [
  "MCP_BRIDGE_OFFLINE",
  "PAIRING_UNAVAILABLE",
  "BRIDGE_UNREACHABLE",
  "CAPABILITY_NOT_FOUND",
  "TERMINAL_TAB_CLOSED",
  "TARGET_STALE",
  "TARGET_REQUIRED",
  "NO_RENDER_SURFACE",
] as const;

export const PLAYWRIGHT_GATE_CODES = {
  ANTIFAN_FIRST: "REFUSED_PLAYWRIGHT_ANTIFAN_FIRST",
  ORCA_BROWSER_ANTIFAN_FIRST: "REFUSED_ORCA_BROWSER_ANTIFAN_FIRST",
} as const;

/**
 * The AntiFan MCP itself is down or does not exist for this session: no result code exists, the host
 * reports the server as not connected (strings read from real 02-03/11/2026 tool results) or the tool
 * as absent. Only an error result of an AntiFan call counts.
 */
const MCP_NOT_CONNECTED_RE =
  /MCP server not connected|MCP failure server: antifan|MCP subprocess closed stdout|server ["']?antifan[\w-]*["']? (?:is )?not (?:connected|running|available)|(?:unknown|no such) tool|tool [^\n]{0,80} not found/i;
const PLAYWRIGHT_RE = /mcp__playwright_/i;
const ANTIFAN_RE = /mcp__antifan(?:[-_]|$)/i;
const ANTIFAN_SERVER_NAME_RE = /^antifan(?:[-_]?browser|[-_]?mcp)?$/i;
const ANTIFAN_MCP_SCRIPT_RE = /(?:^|[\\/])antifan-(?:omp-mcp|agent|mcp)(?:\.[cm]?js)?$/i;
const MCP_CONFIG_CACHE_LIMIT = 64;
const mcpConfiguredCache = new Map<string, boolean>();

/** The AntiFan tool that does what a Playwright tool does, named in the refusal. */
const ANTIFAN_EQUIVALENT: Array<[RegExp, string]> = [
  [/navigate_back|navigate/, "anti.browser.navigate"],
  [/snapshot|find/, "anti.inspect.snapshot / anti.inspect.dom"],
  [/take_screenshot/, "anti.screenshot.viewport / anti.screenshot.full_page"],
  [/click/, "anti.agent.cursor.click"],
  [/type|fill_form|press_key/, "anti.agent.cursor.type / anti.agent.sequence"],
  [/hover/, "anti.agent.cursor.hover"],
  [/select_option/, "anti.agent.set_control / anti.agent.cursor.click"],
  [/file_upload/, "anti.agent.file_upload"],
  [/drag|drop/, "anti.agent.drag / anti.agent.drop"],
  [/resize|emulate_media/, "anti.browser.set_viewport / browser.set_device_preset"],
  [/console_messages/, "anti.inspect.console"],
  [/network_request/, "anti.inspect.network"],
  [/wait_for/, "anti.browser.wait"],
  [/tabs|close/, "anti.browser.tabs.*"],
  [/handle_dialog/, "anti.browser.dialog"],
  [/evaluate|run_code/, "anti.browser.evaluate"],
];

interface HookEvent {
  toolName?: unknown;
  name?: unknown;
  input?: unknown;
  args?: unknown;
  details?: unknown;
  content?: unknown;
  isError?: unknown;
}

interface GatePi {
  on(event: "tool_call", handler: (event: HookEvent, ctx: unknown) => { block: true; reason: string } | undefined): void;
  on(event: "tool_result", handler: (event: HookEvent, ctx: unknown) => undefined): void;
  on(event: "session_shutdown", handler: (event: unknown, ctx: unknown) => undefined): void;
}

function recordOf(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function sessionIdOf(ctx: unknown): string {
  try {
    const manager = recordOf(ctx).sessionManager as { getSessionId?: () => unknown } | undefined;
    const raw = manager?.getSessionId?.();
    return typeof raw === "string" ? raw.trim() : "";
  } catch {
    return "";
  }
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => (typeof part === "string" ? part : String(recordOf(part).text ?? ""))).join("\n");
}

/** Status events recorded by OMP's `eval` tool (`details.statusEvents` and `details.cells[].statusEvents`). */
function evalStatusEvents(details: Record<string, unknown>): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  if (Array.isArray(details.statusEvents)) {
    for (const se of details.statusEvents) out.push(recordOf(se));
  }
  if (Array.isArray(details.cells)) {
    for (const cell of details.cells) {
      const cellRec = recordOf(cell);
      if (Array.isArray(cellRec.statusEvents)) {
        for (const se of cellRec.statusEvents) out.push(recordOf(se));
      }
    }
  }
  return out;
}

/** What a tool call addresses, as one string: the tool name, a `write` target path/xdev tool, or an `eval` cell/statusEvent. */
function callSurface(event: HookEvent): string {
  const tool = String(event.toolName ?? event.name ?? "").trim().toLowerCase();
  const input = recordOf(event.input ?? event.args);
  const details = recordOf(event.details);
  if (tool === "write") {
    const xdevTool = String(recordOf(details.xdev).tool ?? "");
    return xdevTool ? `${String(input.path ?? "")}\n${xdevTool}` : String(input.path ?? "");
  }
  if (tool === "eval") {
    const parts = [String(input.code ?? "")];
    if (Array.isArray(details.cells)) {
      for (const cell of details.cells) parts.push(String(recordOf(cell).code ?? ""));
    }
    for (const se of evalStatusEvents(details)) {
      parts.push(String(se.op ?? ""));
    }
    return parts.join("\n");
  }
  return tool;
}

function matchCodeInText(text: string, isError: boolean): string | null {
  if (text.length === 0) return null;
  for (const code of FALLBACK_CODES) {
    if (!text.includes(code)) continue;
    // A code only counts as a failure of the call: flagged as an error (or statusEvents.hasError), or carried as the error's own `code`.
    if (isError || new RegExp(String.raw`["']?code["']?\s*[:=]\s*["']?${code}\b`).test(text)) {
      return code;
    }
  }
  return isError && MCP_NOT_CONNECTED_RE.test(text) ? "MCP_NOT_CONNECTED" : null;
}

/** The first fallback code a failed AntiFan call reports, `MCP_NOT_CONNECTED` for a down server, else null. */
function fallbackEvidence(event: HookEvent): string | null {
  if (!ANTIFAN_RE.test(callSurface(event))) return null;
  const fromContent = matchCodeInText(textOf(event.content), event.isError === true);
  if (fromContent !== null) return fromContent;
  for (const se of evalStatusEvents(recordOf(event.details))) {
    if (!ANTIFAN_RE.test(String(se.op ?? ""))) continue;
    const fromEvent = matchCodeInText(String(se.error ?? ""), se.hasError === true);
    if (fromEvent !== null) return fromEvent;
  }
  return null;
}

function antifanEquivalent(surface: string): string {
  const name = surface.toLowerCase();
  for (const [pattern, tool] of ANTIFAN_EQUIVALENT) {
    if (pattern.test(name)) return tool;
  }
  return "the matching anti.* tool";
}

/** The same order `control-plane-runtime.ts` reads for a session's workspace folder. */
const WORKSPACE_ROOT_ENVS = ["THEME_WORKSPACE_ROOT", "ANTIFAN_WORKSPACE_ROOT", "WORKSPACE_ROOT"] as const;
const TARGET_URL_RE = /\b(?:file|https?):\/\/[^\s"'`<>|)\\]+/gi;
const LOOPBACK_HOST_RE = /^(?:127(?:\.\d{1,3}){3}|localhost|\[::1\])(?::\d{1,5})?$/i;

/** The workspace folder of this session, normalised for comparison; null when none is set. */
function workspaceRoot(): string | null {
  for (const name of WORKSPACE_ROOT_ENVS) {
    const value = (process.env[name] ?? "").trim();
    if (value.length > 0) return path.resolve(value).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  }
  return null;
}

function insideRoot(root: string, target: string): boolean {
  const normal = path.resolve(target).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  return normal === root || normal.startsWith(`${root}/`);
}

/**
 * The URL a refused Playwright call addresses, as one sentence naming the AntiFan call that opens it:
 * `anti.browser.navigate` with the same `file:` URL when the file is in the session workspace, a
 * `http://127.0.0.1:<port>` folder served by the caller when it is outside, and `anti.browser.navigate`
 * with the same URL for a loopback page. Empty when the call names no such target (a screenshot, a
 * resize, a plain evaluate), so those refusals keep their text.
 */
function targetClause(event: HookEvent): string {
  let text = callSurface(event);
  try {
    text = `${JSON.stringify(recordOf(event.input ?? event.args))}\n${text}`;
  } catch {
    /* an input that will not serialise is still read through the surface text */
  }
  const targets = [...new Set(text.slice(0, 8000).match(TARGET_URL_RE) ?? [])];
  let loopback: { url: string } | null = null;
  for (const target of targets) {
    let parsed: URL;
    try {
      parsed = new URL(target);
    } catch {
      continue;
    }
    if (parsed.protocol !== "file:") {
      if (loopback === null && LOOPBACK_HOST_RE.test(parsed.host)) loopback = { url: target };
      continue;
    }
    let local: string;
    try {
      local = fileURLToPath(parsed);
    } catch {
      continue;
    }
    const root = workspaceRoot();
    if (root !== null && insideRoot(root, local)) {
      return `The target ${target} is a local file inside the session workspace, so anti.browser.navigate {url: "${target}"} opens it in AntiFan's own Chromium.`;
    }
    const folder = path.dirname(local).replace(/\\/g, "/");
    const name = path.basename(local);
    const where = root === null ? "no workspace root is set for this session" : `${root} is the session workspace`;
    return `The target ${target} is a local file outside the session workspace (${where}), which anti.browser.navigate will not open: serve ${folder} over http://127.0.0.1:<port> (for example python -m http.server 8765 run there) and open http://127.0.0.1:<port>/${name} with anti.browser.navigate.`;
  }
  return loopback === null
    ? ""
    : `The target ${loopback.url} is a loopback address, so anti.browser.navigate {url: "${loopback.url}"} opens the same page in AntiFan's own Chromium.`;
}

function playwrightRefusal(surface: string, clause: string): string {
  const name = /mcp__playwright_\w+/i.exec(surface)?.[0] ?? "mcp__playwright_*";
  return (
    `${PLAYWRIGHT_GATE_CODES.ANTIFAN_FIRST}: ${name} is the fallback surface (AGENTS.md section 3.1) and this session has not seen AntiFan fail. ` +
    `Use ${antifanEquivalent(name)} through the antifan-browser MCP first.` +
    (clause.length > 0 ? ` ${clause}` : "") +
    ` Playwright is allowed once an AntiFan call fails with ${FALLBACK_CODES.join(", ")}, or the AntiFan MCP reports it is not connected; ` +
    `then record the reason with anti.telemetry.record_fallback.`
  );
}

function hasTerminalSession(): boolean {
  const terminal = process.env.ANTIFAN_TERMINAL_SESSION_ID;
  return typeof terminal === "string" && terminal.trim().length > 0;
}

function ompAgentDir(): string {
  const raw = process.env.PI_CODING_AGENT_DIR;
  if (typeof raw === "string" && raw.trim().length > 0) return path.resolve(raw.trim());
  return path.join(os.homedir(), ".omp", "agent");
}

function cwdOf(ctx: unknown): string {
  const raw = recordOf(ctx).cwd;
  if (typeof raw === "string" && raw.trim().length > 0) return path.resolve(raw.trim());
  return process.cwd();
}

function readJsonObject(filePath: string): Record<string, unknown> | null {
  try {
    const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function stringSet(value: unknown): Set<string> {
  const out = new Set<string>();
  if (!Array.isArray(value)) return out;
  for (const item of value) {
    if (typeof item === "string" && item.length > 0) out.add(item);
  }
  return out;
}

function entryDisabled(entry: Record<string, unknown>): boolean {
  if (entry.enabled === false || entry.disabled === true) return true;
  if (typeof entry.enabled === "string") {
    const lowered = entry.enabled.trim().toLowerCase();
    if (lowered === "false" || lowered === "0") return true;
  }
  return false;
}

function entryTargetsAntifanMcp(entry: Record<string, unknown>): boolean {
  if (typeof entry.command === "string" && ANTIFAN_MCP_SCRIPT_RE.test(entry.command.trim())) {
    return true;
  }
  if (Array.isArray(entry.args)) {
    for (const arg of entry.args) {
      if (typeof arg === "string" && ANTIFAN_MCP_SCRIPT_RE.test(arg.trim())) return true;
    }
  }
  return false;
}

function isAntifanMcpServer(name: string, entry: Record<string, unknown>): boolean {
  if (ANTIFAN_SERVER_NAME_RE.test(name)) return true;
  return /^antifan(?:[-_]|$)/i.test(name) && entryTargetsAntifanMcp(entry);
}

function pathKey(filePath: string): string {
  const resolved = path.resolve(filePath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function detectAntifanMcpConfigured(agentDir: string, cwd: string): boolean {
  const userMcpPath = path.join(agentDir, "mcp.json");
  const userMcp = readJsonObject(userMcpPath);
  const disabledServers = stringSet(userMcp?.disabledServers);
  const enabledServers = stringSet(userMcp?.enabledServers);

  const candidates = [
    path.join(cwd, ".omp", "mcp.json"),
    path.join(cwd, ".omp", ".mcp.json"),
    path.join(cwd, ".claude", "mcp.json"),
    path.join(cwd, ".claude", ".mcp.json"),
    path.join(cwd, "mcp.json"),
    path.join(cwd, ".mcp.json"),
    userMcpPath,
    path.join(agentDir, ".mcp.json"),
  ];

  const seenPaths = new Set<string>();
  const servers = new Map<string, Record<string, unknown>>();
  const userMcpKey = pathKey(userMcpPath);

  for (const candidate of candidates) {
    const resolved = path.resolve(candidate);
    const key = pathKey(resolved);
    if (seenPaths.has(key)) continue;
    seenPaths.add(key);

    const doc = key === userMcpKey ? userMcp : readJsonObject(resolved);
    if (!doc) continue;

    const rawServers = doc.mcpServers;
    if (!rawServers || typeof rawServers !== "object" || Array.isArray(rawServers)) continue;
    const localDisabled = stringSet(doc.disabledServers);

    for (const [name, value] of Object.entries(rawServers as Record<string, unknown>)) {
      if (servers.has(name)) continue;
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      const entry = value as Record<string, unknown>;
      servers.set(name, localDisabled.has(name) ? { ...entry, enabled: false } : entry);
    }
  }

  for (const [name, entry] of servers) {
    if (!isAntifanMcpServer(name, entry)) continue;
    if (!disabledServers.has(name) && (!entryDisabled(entry) || enabledServers.has(name))) {
      return true;
    }
  }
  return false;
}

function hasAntifanMcpConfigured(ctx: unknown): boolean {
  try {
    const agentDir = ompAgentDir();
    const cwd = cwdOf(ctx);
    const cacheKey = `${pathKey(agentDir)}\0${pathKey(cwd)}`;
    const cached = mcpConfiguredCache.get(cacheKey);
    if (cached !== undefined) return cached;
    const configured = detectAntifanMcpConfigured(agentDir, cwd);
    if (mcpConfiguredCache.size >= MCP_CONFIG_CACHE_LIMIT) mcpConfiguredCache.clear();
    mcpConfiguredCache.set(cacheKey, configured);
    return configured;
  } catch {
    return false;
  }
}

function isGateActive(ctx: unknown): boolean {
  return hasTerminalSession() || hasAntifanMcpConfigured(ctx);
}

const ORCA_BROWSER_DIRECT_SUBCOMMANDS = new Set([
  "goto",
  "back",
  "reload",
  "snapshot",
  "screenshot",
  "full-screenshot",
  "pdf",
  "click",
  "fill",
  "type",
  "select",
  "check",
  "scroll",
  "hover",
  "focus",
  "keypress",
  "upload",
  "wait",
  "eval",
  "exec",
  "dialog",
  "viewport",
  "cookie",
  "capture",
  "console",
  "network",
  "inserttext",
  "mouse",
]);

const ORCA_BROWSER_PAIR_SUBCOMMANDS: Record<string, ReadonlySet<string>> = {
  set: new Set(["device"]),
  tab: new Set(["create", "switch", "close", "current", "list", "show", "profile"]),
};

const ORCA_GLOBAL_VALUE_FLAGS = new Set([
  "--environment",
  "--pairing-code",
  "--worktree",
  "--profile",
  "--page",
  "--ref",
  "--account",
  "--index",
]);

const ORCA_CLI_WRAPPER_WORDS = new Set([
  "if",
  "then",
  "elif",
  "else",
  "do",
  "time",
  "!",
  "nohup",
  "command",
  "exec",
  "builtin",
]);

const ENV_ASSIGNMENT_RE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/;
const PS_ALLOW_ASSIGN_RE = /^\$env:ANTIFAN_ALLOW_ORCA_BROWSER=(.*)$/i;
const ENV_VALUE_FLAGS = new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string"]);

function isPidAlive(pid: number): boolean {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    const code = err && typeof err === "object" && "code" in err ? (err as NodeJS.ErrnoException).code : undefined;
    return code === "EPERM";
  }
}

function resolveBridgeConfigDir(): string | null {
  const envConfigDir = process.env.ANTIFAN_CONFIG_DIR?.trim();
  if (envConfigDir) return envConfigDir;
  const envDataRoot = process.env.ANTIFAN_DATA_ROOT?.trim();
  if (envDataRoot) return path.join(envDataRoot, "config");
  try {
    return path.join(StorageLocations.resolveDefaultDataRoot(), "config");
  } catch {
    return null;
  }
}

function isAntifanBridgeAlive(): boolean {
  try {
    const configDir = resolveBridgeConfigDir();
    if (!configDir) return false;
    for (const fileName of ["bridge-dev.json", "bridge.json"]) {
      const record = readJsonObject(path.join(configDir, fileName));
      if (!record) continue;
      if (record.health === "down") continue;
      const port = record.port;
      const pid = record.pid;
      if (typeof port === "number" && Number.isFinite(port) && port > 0 && typeof pid === "number" && isPidAlive(pid)) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

/** Quote-aware shell splitter that keeps Windows backslashes inside paths intact. */
function splitShellSegments(command: string): string[][] {
  const segments: string[][] = [];
  let tokens: string[] = [];
  let current = "";
  let hasToken = false;
  let inSingle = false;
  let inDouble = false;

  const pushToken = (): void => {
    if (!hasToken) return;
    tokens.push(current);
    current = "";
    hasToken = false;
  };

  const pushSegment = (): void => {
    pushToken();
    if (tokens.length > 0) {
      segments.push(tokens);
      tokens = [];
    }
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i] ?? "";
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      } else {
        current += ch;
        hasToken = true;
      }
      continue;
    }
    if (inDouble) {
      if (ch === '"') {
        inDouble = false;
      } else if (ch === "\\") {
        const next = command[i + 1];
        if (next === '"' || next === "\\") {
          current += next;
          i += 1;
        } else if (next === "\n") {
          i += 1;
        } else if (next === "\r" && command[i + 2] === "\n") {
          i += 2;
        } else {
          current += ch;
        }
        hasToken = true;
      } else {
        current += ch;
        hasToken = true;
      }
      continue;
    }

    if (ch === "'") {
      inSingle = true;
      hasToken = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      hasToken = true;
      continue;
    }
    if (ch === "\\") {
      const next = command[i + 1];
      if (next === "\n") {
        i += 1;
        continue;
      }
      if (next === "\r" && command[i + 2] === "\n") {
        i += 2;
        continue;
      }
      if (next === " " || next === "\t" || next === '"' || next === "'") {
        current += next;
        hasToken = true;
        i += 1;
        continue;
      }
      current += ch;
      hasToken = true;
      continue;
    }
    if (ch === "#" && !hasToken) {
      pushSegment();
      while (i < command.length && command[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "\r" || ch === "\n" || ch === ";") {
      pushSegment();
      continue;
    }
    if (ch === "|") {
      if (command[i + 1] === "|") i += 1;
      pushSegment();
      continue;
    }
    if (ch === "&") {
      if (command[i + 1] === "&") {
        i += 1;
        pushSegment();
        continue;
      }
      const prev = i > 0 ? command[i - 1] : "";
      if (prev !== ">" && prev !== "<") {
        pushSegment();
        continue;
      }
      current += ch;
      hasToken = true;
      continue;
    }
    if (ch === " " || ch === "\t") {
      pushToken();
      continue;
    }
    current += ch;
    hasToken = true;
  }

  pushSegment();
  return segments;
}

function isOrcaExecutable(token: string): boolean {
  const clean = token.trim().replace(/^\(+|\)+$/g, "");
  if (!clean) return false;
  if (/^\$(?:\{?ORCA_CLI_COMMAND\}?|env:ORCA_CLI_COMMAND)$/i.test(clean) || /^%ORCA_CLI_COMMAND%$/i.test(clean)) {
    return true;
  }
  const base = path.win32.basename(path.posix.basename(clean)).toLowerCase().replace(/\.(?:exe|cmd|bat)$/i, "");
  return base === "orca";
}

function parseAllowEnvSegment(tokens: string[]): boolean | undefined {
  const first = tokens[0];
  if (!first) return undefined;
  const lowerFirst = first.toLowerCase();
  if (lowerFirst === "$env:antifan_allow_orca_browser" && tokens[1] === "=" && tokens[2] !== undefined) {
    return tokens[2] === "1";
  }
  const psInline = PS_ALLOW_ASSIGN_RE.exec(first);
  if (psInline) {
    return psInline[1] === "1";
  }
  if (lowerFirst === "export" || lowerFirst === "set") {
    const rest = tokens[1];
    if (rest) {
      const m = ENV_ASSIGNMENT_RE.exec(rest);
      if (m && m[1]?.toUpperCase() === "ANTIFAN_ALLOW_ORCA_BROWSER") {
        return m[2] === "1";
      }
    }
  }
  if (tokens.length === 1) {
    const m = ENV_ASSIGNMENT_RE.exec(first);
    if (m && m[1] === "ANTIFAN_ALLOW_ORCA_BROWSER") {
      return m[2] === "1";
    }
  }
  return undefined;
}

function extractOrcaBrowserSubcommand(rest: string[]): string | null {
  const positionals: string[] = [];
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i] ?? "";
    if (token === "--") break;
    if (token === "--help" || token === "-h") return null;
    if (token.startsWith("-")) {
      if (!token.includes("=") && ORCA_GLOBAL_VALUE_FLAGS.has(token.toLowerCase())) {
        i += 1;
      }
      continue;
    }
    if (positionals.length < 2) {
      positionals.push(token.replace(/\)+$/g, "").toLowerCase());
    }
  }
  const first = positionals[0];
  if (!first || first === "help") return null;
  if (ORCA_BROWSER_DIRECT_SUBCOMMANDS.has(first)) return first;
  const second = positionals[1];
  if (second && ORCA_BROWSER_PAIR_SUBCOMMANDS[first]?.has(second)) {
    return `${first} ${second}`;
  }
  return null;
}

function detectOrcaBrowserCommand(command: string): string | null {
  if (!command || !/orca/i.test(command)) return null;
  const segments = splitShellSegments(command);
  let inlineAllowed = false;

  for (const tokens of segments) {
    const envUpdate = parseAllowEnvSegment(tokens);
    if (envUpdate !== undefined) {
      inlineAllowed = envUpdate;
      continue;
    }

    let idx = 0;
    let segmentAllowed: boolean | undefined;
    while (idx < tokens.length) {
      const token = tokens[idx] ?? "";
      const envAssign = ENV_ASSIGNMENT_RE.exec(token);
      if (envAssign) {
        if (envAssign[1] === "ANTIFAN_ALLOW_ORCA_BROWSER") {
          segmentAllowed = envAssign[2] === "1";
        }
        idx += 1;
        continue;
      }
      const lower = token.toLowerCase();
      if (lower === "env") {
        idx += 1;
        while (idx < tokens.length) {
          const envTok = tokens[idx] ?? "";
          if (envTok === "--") {
            idx += 1;
            break;
          }
          if (ENV_VALUE_FLAGS.has(envTok)) {
            idx += 2;
            continue;
          }
          if (envTok.startsWith("-")) {
            idx += 1;
            continue;
          }
          const innerAssign = ENV_ASSIGNMENT_RE.exec(envTok);
          if (innerAssign) {
            if (innerAssign[1] === "ANTIFAN_ALLOW_ORCA_BROWSER") {
              segmentAllowed = innerAssign[2] === "1";
            }
            idx += 1;
            continue;
          }
          break;
        }
        continue;
      }
      if (ORCA_CLI_WRAPPER_WORDS.has(lower)) {
        idx += 1;
        continue;
      }
      break;
    }

    const head = tokens[idx];
    if (!head || !isOrcaExecutable(head)) continue;
    if ((segmentAllowed ?? inlineAllowed) === true) continue;

    const detected = extractOrcaBrowserSubcommand(tokens.slice(idx + 1));
    if (detected !== null) return detected;
  }

  return null;
}

function orcaBrowserRefusal(subcommand: string): string {
  return (
    `${PLAYWRIGHT_GATE_CODES.ORCA_BROWSER_ANTIFAN_FIRST}: Orca built-in browser (\`orca ${subcommand}\`) is blocked while AntiFan Web Hub bridge is alive, ` +
    `because AntiFan Web Hub is the default browser for OMP agents in Orca. ` +
    `Use AntiFan MCP tools instead (anti_browser_navigate, anti_inspect_snapshot, anti_screenshot_viewport, anti_agent_cursor_click, or theme_qa_validate). ` +
    `It unlocks automatically in this session after an AntiFan MCP call fails with ${FALLBACK_CODES.join(", ")} or MCP_NOT_CONNECTED, ` +
    `or pass ANTIFAN_ALLOW_ORCA_BROWSER=1 when you genuinely need Orca built-in browser.`
  );
}

export default function playwrightGate(pi: GatePi): void {
  /** Session id -> the code of the first AntiFan failure that unlocked Playwright for it. */
  const unlocked = new Map<string, string>();

  pi.on("tool_result", (event, ctx) => {
    try {
      const code = fallbackEvidence(event);
      const id = sessionIdOf(ctx);
      if (code !== null && !unlocked.has(id)) unlocked.set(id, code);
    } catch {
      /* never throw from a hook */
    }
    return undefined;
  });

  pi.on("tool_call", (event, ctx) => {
    try {
      const tool = String(event.toolName ?? event.name ?? "").trim().toLowerCase();
      if (tool === "bash") {
        if (unlocked.has(sessionIdOf(ctx))) return undefined;
        if (process.env.ANTIFAN_ALLOW_ORCA_BROWSER === "1") return undefined;
        if (!isGateActive(ctx)) return undefined;
        const input = recordOf(event.input ?? event.args);
        const command = typeof input.command === "string" ? input.command : "";
        const detected = detectOrcaBrowserCommand(command);
        if (detected === null) return undefined;
        if (!isAntifanBridgeAlive()) return undefined;
        return { block: true, reason: orcaBrowserRefusal(detected) };
      }

      const surface = callSurface(event);
      if (!PLAYWRIGHT_RE.test(surface) || unlocked.has(sessionIdOf(ctx))) return undefined;
      if (!isGateActive(ctx)) return undefined;
      return { block: true, reason: playwrightRefusal(surface, targetClause(event)) };
    } catch {
      return undefined;
    }
  });

  pi.on("session_shutdown", (_event, ctx) => {
    try {
      unlocked.delete(sessionIdOf(ctx));
    } catch {
      /* never throw from a hook */
    }
    return undefined;
  });
}
