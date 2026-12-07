/**
 * Google Connector first policy — "nhắc rồi cho qua" for Google actions via AntiFan.
 *
 * Pure Node built-ins only (no workspace dependencies) so both the bundled OMP hook
 * (`src/omp-hooks/google-connector-gate.ts`) and a self-contained twin in the AGY hook
 * (`src/agy-hooks/antifan-leader-guard-agy.mjs`) enforce the exact same rules:
 *
 * 1. Scope: ONLY Google operations through AntiFan (`anti.sheet.*`, or AntiFan navigation/tab-create/
 *    sequence targeting `docs.google.com/spreadsheets|document|presentation` or `drive.google.com`).
 *    Never blocks or nudges `feedback.f1genz.dev`, Trello, YouTube Studio, GTM, Google Forms,
 *    Haravan/Sapo Admin, non-Google URLs, or `orca sheets|docs|drive` itself.
 * 2. Allow conditions (per session):
 *    - `connector_failed`: session already recorded a failed `orca sheets|docs|drive` call;
 *    - `explicit_reason`: prompt, tool input/context, or recent conversation states a valid fallback
 *      reason in text (in-cell image, cell formatting/color/dropdown/row-col edits, Slides/Forms,
 *      large file >570KB / >2.9MB, private/unshared file, or explicit fallback reason marker);
 *    - `post_nudge`: session already received the nudge at least once (never permanently locks).
 * 3. First call without an allow condition returns a clear Vietnamese reminder naming
 *    `orca sheets read`, `orca sheets write`, `orca docs read`, `orca drive read` and the bypass rules.
 * 4. Every bypass writes one redacted JSONL line to `<dataRoot>/runtime/google-connector-fallback.jsonl`.
 * 5. Fail-open: corrupt state/logs or I/O errors never throw and never trap a session.
 */

import * as fs from "node:fs";
import * as path from "node:path";

export const GOOGLE_CONNECTOR_CODE = "GOOGLE_CONNECTOR_FIRST";
export const GOOGLE_CONNECTOR_STATE_SCHEMA = "antifan-google-connector-state/1";

const DEFAULT_DATA_ROOT = "E:/Work/.antifan-data";
const LOG_FILE_NAME = "google-connector-fallback.jsonl";
const LOG_ROTATE_BYTES = 5 * 1024 * 1024;
const STATE_DIR_NAME = "google-connector-state";
const STATE_TTL_MS = 24 * 60 * 60 * 1000;
const DEVICE_PATH_RE = /^(?:xd|mcp):\/\//i;
const PLAYWRIGHT_RAW_RE = /^(?:(?:xd|mcp):\/\/)?(?:mcp__)?playwright/i;
const ANTIFAN_SERVER_RE = /^antifan(?:[-_]?browser|[-_]?mcp)?$/i;

export type Env = Record<string, string | undefined>;
export type GoogleConnectorRuntime = "omp" | "agy";
export type GoogleConnectorAllowKind = "connector_failed" | "explicit_reason" | "post_nudge";
export type GoogleConnectorService = "sheets" | "docs" | "slides" | "drive";

export interface GoogleConnectorTarget {
  kind: "sheet" | "url";
  tool: string;
  service: GoogleConnectorService;
  url: string | null;
}

export interface GoogleConnectorSessionState {
  schema: string;
  nudgedCount: number;
  connectorFailed: boolean;
  connectorFailureReason: string | null;
  explicitReason: string | null;
  updatedAt: number;
}

export interface GoogleConnectorLogEntry {
  timestamp: string;
  sessionId: string;
  runtime: GoogleConnectorRuntime;
  tool: string;
  url: string | null;
  allowKind: GoogleConnectorAllowKind;
  reason: string;
}

export type GoogleConnectorDecision =
  | { decision: "skip" }
  | { decision: "nudge"; reason: string; target: GoogleConnectorTarget; state: GoogleConnectorSessionState }
  | {
      decision: "allow";
      allowKind: GoogleConnectorAllowKind;
      reason: string;
      target: GoogleConnectorTarget;
      state: GoogleConnectorSessionState;
      logEntry: GoogleConnectorLogEntry;
    };

const SHEET_TOOL_MAP: Record<string, string> = {
  anti_sheet_write_cell: "anti.sheet.write_cell",
  antifan_sheet_write_cell: "anti.sheet.write_cell",
  anti_sheet_write_range: "anti.sheet.write_range",
  anti_sheet_find_rows: "anti.sheet.find_rows",
  anti_sheet_extract: "anti.sheet.extract",
  antifan_sheet_extract: "anti.sheet.extract",
  sheet_extract: "anti.sheet.extract",
};

const NAV_TOOL_MAP: Record<string, string> = {
  anti_browser_navigate: "anti.browser.navigate",
  antifan_navigate: "anti.browser.navigate",
  browser_navigate: "anti.browser.navigate",
  anti_browser_tabs_create: "anti.browser.tabs.create",
  anti_browser_open_tab: "anti.browser.tabs.create",
  antifan_open_tab: "anti.browser.tabs.create",
  browser_open_tab: "anti.browser.tabs.create",
};

const SEQUENCE_TOOLS = new Set<string>(["anti_agent_sequence", "antifan_agent_sequence"]);

const SHEET_TOOL_TEXT_RE =
  /(?<![a-z0-9_])(?:mcp__antifan(?:_browser)?_)?(?:anti[._]sheet[._](?:write_cell|write_range|find_rows|extract)|antifan_sheet_(?:write_cell|extract))(?![a-z0-9_])/i;
const NAV_TOOL_TEXT_RE =
  /(?<![a-z0-9_])(?:mcp__antifan(?:_browser)?_)?(?:anti[._]browser[._](?:navigate|tabs[._]create|open_tab)|antifan_(?:navigate|open_tab)|anti[._]agent[._]sequence)(?![a-z0-9_])/i;
const ANTIFAN_BASH_MARKER_RE =
  /(?<![a-z0-9_-])(?:antifan(?:-agent|-mcp|-omp-mcp)?(?:\.(?:cjs|mjs|js|cmd|exe))?|mcp__antifan(?:_browser)?_)(?![a-z0-9_-])/i;
const URL_LITERAL_RE = /https?:\/\/[^\s"'`<>|)\\]+/gi;

const NON_ACTION_SHELL_HEADS = new Set([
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

function recordOf(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export function createEmptyGoogleConnectorState(now: number = Date.now()): GoogleConnectorSessionState {
  return {
    schema: GOOGLE_CONNECTOR_STATE_SCHEMA,
    nudgedCount: 0,
    connectorFailed: false,
    connectorFailureReason: null,
    explicitReason: null,
    updatedAt: now,
  };
}

/**
 * Normalize raw/MCP/xd:// tool names to canonical underscore identifiers:
 * e.g. `mcp__antifan_browser_anti_sheet_write_cell` -> `anti_sheet_write_cell`.
 */
export function canonicalGoogleTool(name: string): string {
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

/** Strip query parameters and sensitive fragments from URLs before logging/state persistence. */
export function sanitizeGoogleUrlForLog(rawUrl: string): string | null {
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

/** Redact tokens, secrets, cookies, emails, and VN phone numbers and bound text length. */
export function sanitizeTextForLog(raw: string, maxLen = 160): string {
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

/**
 * Match ONLY Google Sheets, Docs, Slides, and Drive URLs.
 * Excludes Google Forms, GTM, feedback.f1genz.dev, Trello, YouTube Studio, Haravan/Sapo Admin,
 * and non-Google URLs that only mention docs.google.com in query parameters.
 */
export function matchGoogleConnectorUrl(
  rawUrl: string,
): { service: GoogleConnectorService; sanitizedUrl: string } | null {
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
      const service: GoogleConnectorService =
        kind === "spreadsheets" ? "sheets" : kind === "document" ? "docs" : "slides";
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

function unwrapGoogleCall(
  toolName: string,
  input: Record<string, unknown>,
): { rawTool: string; tool: string; input: Record<string, unknown> } {
  const raw = String(toolName ?? "").trim();
  const tool = canonicalGoogleTool(raw);
  if (tool === "write") {
    const target = typeof input.path === "string" ? input.path.trim() : "";
    if (DEVICE_PATH_RE.test(target)) {
      const body = typeof input.content === "string" ? input.content : "";
      let parsed: Record<string, unknown> = {};
      try {
        parsed = recordOf(JSON.parse(body));
      } catch {
        // non-JSON content carries no arguments
      }
      return { rawTool: target, tool: canonicalGoogleTool(target), input: parsed };
    }
  }
  return { rawTool: raw, tool, input };
}

function findGoogleUrlInSequence(input: Record<string, unknown>): {
  service: GoogleConnectorService;
  sanitizedUrl: string;
} | null {
  for (const key of ["actions", "steps"] as const) {
    const steps = input[key];
    if (!Array.isArray(steps)) continue;
    for (const step of steps) {
      const rec = recordOf(step);
      const kind = String(rec.type ?? rec.action ?? "").trim().toLowerCase();
      if (kind !== "navigate") continue;
      if (typeof rec.url !== "string") continue;
      const matched = matchGoogleConnectorUrl(rec.url);
      if (matched) return matched;
    }
  }
  return null;
}

function findGoogleUrlInText(text: string): {
  service: GoogleConnectorService;
  sanitizedUrl: string;
} | null {
  const matches = text.match(URL_LITERAL_RE);
  if (!matches) return null;
  for (const candidate of matches) {
    const matched = matchGoogleConnectorUrl(candidate);
    if (matched) return matched;
  }
  return null;
}

function detectTargetInText(text: string, via: "eval" | "bash"): GoogleConnectorTarget | null {
  const sheetMatch = SHEET_TOOL_TEXT_RE.exec(text);
  if (sheetMatch?.[0]) {
    const canonical = canonicalGoogleTool(sheetMatch[0]);
    const mapped = SHEET_TOOL_MAP[canonical] ?? "anti.sheet.extract";
    return { kind: "sheet", tool: mapped, service: "sheets", url: null };
  }
  if (NAV_TOOL_TEXT_RE.test(text)) {
    const urlMatch = findGoogleUrlInText(text);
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

/**
 * Split a shell command into segments outside quotes (handles `;`, `&&`, `||`, `|`, `&`, newline).
 * Mirrors `soloSegments` in `antifan-leader-guard-agy.mjs` so quoted prose stays inert.
 */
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
      if (ch === quote) quote = null;
      else if (ch === "\\" && quote === '"' && text.charAt(i + 1) === '"') {
        word += '"';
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

const SHELL_WRAPPERS = new Set(["call", "command", "exec", "nohup", "time", "env", "sudo", "npx", "bunx"]);
const SHELL_CD_VERBS = new Set(["cd", "chdir", "set-location", "sl", "push-location", "pushd"]);
const NESTED_SHELL_VERBS = new Set(["bash", "sh", "zsh", "dash", "ksh", "cmd", "powershell", "pwsh"]);
const NESTED_SHELL_FLAG_RE = /^(?:-[a-z]*c|\/[ck]|-command)$/i;

function commandBaseName(token: string): string {
  return (String(token).split(/[\\/]/).pop() ?? "")
    .toLowerCase()
    .replace(/\.(?:cmd|exe|ps1|bat|js|mjs|cjs)$/, "");
}

function leadingWords(words: string[]): string[] {
  let i = 0;
  while (i < words.length) {
    const raw = words[i] ?? "";
    const w = raw.replace(/^[({&]+/, "");
    if (
      w.length === 0 ||
      /^[A-Za-z_]\w*=/.test(w) ||
      /^\$env:\w+=/i.test(w) ||
      SHELL_WRAPPERS.has(w.toLowerCase())
    ) {
      i += 1;
      continue;
    }
    break;
  }
  return words.slice(i);
}

function bashTouchesAntiFanGoogle(command: string): GoogleConnectorTarget | null {
  if (!ANTIFAN_BASH_MARKER_RE.test(command)) return null;
  for (const seg of splitShellSegments(command)) {
    const words = leadingWords(seg);
    if (words.length === 0) continue;
    const head = commandBaseName((words[0] ?? "").replace(/^[({&]+/, ""));
    if (NON_ACTION_SHELL_HEADS.has(head)) continue;
    if (head === "node" && words.slice(1, 4).some((w) => w === "--test")) continue;
    const segText = words.join(" ");
    if (!ANTIFAN_BASH_MARKER_RE.test(segText)) continue;
    const hit = detectTargetInText(segText, "bash");
    if (hit) return hit;
  }
  return null;
}

const LEADER_REGISTRY_FILE = "leader-terminals.json";
const LEADER_SHEET_WRITER_TEXT_RE =
  /(?<![a-z0-9])(?:anti[._]sheet[._]write[._]cell|anti[._]sheet[._]write[._]range)(?![a-z0-9])/i;

/**
 * Synchronous check against `<configDir>/leader-terminals.json` matching `leader-guard.ts`.
 * Fails open (`false`) when terminal id, config dir, or registry is absent/unreadable.
 */
export function isLeaderTerminalSync(env: Env = process.env): boolean {
  const terminalId = env.ANTIFAN_TERMINAL_SESSION_ID?.trim();
  if (!terminalId) return false;
  const dataRoot = env.ANTIFAN_DATA_ROOT?.trim();
  const configDir = env.ANTIFAN_CONFIG_DIR?.trim() || (dataRoot ? path.join(dataRoot, "config") : "");
  if (!configDir) return false;
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(configDir, LEADER_REGISTRY_FILE), "utf8")) as {
      leaders?: unknown;
    } | null;
    return Array.isArray(parsed?.leaders) && parsed.leaders.includes(terminalId);
  } catch {
    return false;
  }
}

/**
 * True when a detected Google target is a sheet write (`write_cell` / `write_range`)
 * so `leader-guard` keeps precedence with `REFUSED_LEADER_SHEET_WRITE`.
 */
export function isLeaderSheetWriteCall(
  target: GoogleConnectorTarget,
  toolName: string,
  input?: Record<string, unknown>,
): boolean {
  if (target.tool === "anti.sheet.write_cell" || target.tool === "anti.sheet.write_range") {
    return true;
  }
  const canonical = canonicalGoogleTool(toolName);
  if (canonical === "eval") {
    const code = typeof input?.code === "string" ? input.code : "";
    return LEADER_SHEET_WRITER_TEXT_RE.test(code);
  }
  if (canonical === "bash") {
    const command = typeof input?.command === "string" ? input.command : "";
    return LEADER_SHEET_WRITER_TEXT_RE.test(command);
  }
  return false;
}

/**
 * Determine whether a tool call operates on Google via AntiFan.
 * Returns null for all non-Google targets (Feedback, Trello, YouTube Studio, GTM, Haravan/Sapo, etc.).
 */
export function detectGoogleConnectorTarget(params: {
  toolName: string;
  input?: Record<string, unknown>;
  serverName?: string;
}): GoogleConnectorTarget | null {
  if (typeof params.serverName === "string" && params.serverName.trim().length > 0) {
    if (!ANTIFAN_SERVER_RE.test(params.serverName.trim())) return null;
  }

  const rawInput = recordOf(params.input);
  const { rawTool, tool, input } = unwrapGoogleCall(params.toolName, rawInput);
  if (!tool || PLAYWRIGHT_RAW_RE.test(rawTool) || PLAYWRIGHT_RAW_RE.test(params.toolName)) {
    return null;
  }

  const sheetDisplay = SHEET_TOOL_MAP[tool];
  if (sheetDisplay) {
    return { kind: "sheet", tool: sheetDisplay, service: "sheets", url: null };
  }

  const navDisplay = NAV_TOOL_MAP[tool];
  if (navDisplay) {
    const url = typeof input.url === "string" ? input.url : "";
    const matched = matchGoogleConnectorUrl(url);
    if (!matched) return null;
    return { kind: "url", tool: navDisplay, service: matched.service, url: matched.sanitizedUrl };
  }

  if (SEQUENCE_TOOLS.has(tool)) {
    const matched = findGoogleUrlInSequence(input);
    if (!matched) return null;
    return { kind: "url", tool: "anti.agent.sequence", service: matched.service, url: matched.sanitizedUrl };
  }

  if (tool === "eval") {
    const code = typeof input.code === "string" ? input.code : "";
    if (!code) return null;
    return detectTargetInText(code, "eval");
  }

  if (tool === "bash") {
    const command = typeof input.command === "string" ? input.command : "";
    if (!command) return null;
    return bashTouchesAntiFanGoogle(command);
  }

  return null;
}

const ORCA_GOOGLE_SUBCOMMANDS = new Set(["sheets", "docs", "drive"]);

function extractOrcaCommandRecursive(
  command: string,
  depth: number,
): { service: "sheets" | "docs" | "drive"; summary: string } | null {
  for (const seg of splitShellSegments(command)) {
    const words = leadingWords(seg);
    if (words.length === 0) continue;
    const headRaw = (words[0] ?? "").replace(/^[({&]+/, "");
    const head = commandBaseName(headRaw);
    if (SHELL_CD_VERBS.has(head)) continue;

    if (head === "orca") {
      const rest = words.slice(1);
      const positionals = rest.filter((w) => !w.startsWith("-"));
      const sub = (positionals[0] ?? "").toLowerCase();
      if (ORCA_GOOGLE_SUBCOMMANDS.has(sub)) {
        const hasHelpOnly =
          positionals.length <= 1 && rest.some((w) => w === "--help" || w === "-h");
        if (hasHelpOnly) continue;
        const action = (positionals[1] ?? "").toLowerCase();
        if (action === "help" || (rest.includes("--help") && !action)) continue;
        const service = sub as "sheets" | "docs" | "drive";
        const summary = action ? `orca ${service} ${action}` : `orca ${service}`;
        return { service, summary };
      }
      continue;
    }

    if (NESTED_SHELL_VERBS.has(head) && depth < 2) {
      const rest = words.slice(1);
      const flagIdx = rest.findIndex((w) => NESTED_SHELL_FLAG_RE.test(w));
      if (flagIdx >= 0 && flagIdx + 1 < rest.length) {
        const inner = rest.slice(flagIdx + 1).join(" ");
        const found = extractOrcaCommandRecursive(inner, depth + 1);
        if (found) return found;
      }
    }
  }
  return null;
}

/** Recognize an `orca sheets|docs|drive ...` command (ignoring help-only invocations). */
export function extractOrcaGoogleConnectorCommand(
  command: string,
): { service: "sheets" | "docs" | "drive"; summary: string } | null {
  if (typeof command !== "string" || !/\borca\b/i.test(command)) return null;
  return extractOrcaCommandRecursive(command, 0);
}

const STRUCTURED_CLI_ERROR_PATTERNS: readonly RegExp[] = [
  /command exited with code\s+[1-9]\d*/i,
  /\bexit(?:ed)?\s*(?:with\s+)?code\s*[:=]?\s*[1-9]\d*\b/i,
  /No\s+(?:spreadsheet|document|file|folder|presentation)\b[^\n]{0,140}\bcan see\b/i,
  /"(?:ok|success)"\s*:\s*false\b/i,
  /"error"\s*:\s*"[^"]+"/i,
  /^(?:error|err|fatal|orca(?:\s+(?:sheets|docs|drive))?)\s*(?:\[\w+\]|\(?\d{3}\)?)?\s*:\s*[^\n]*(?:permission|forbidden|unauthorized|not found|access denied|quota|rate limit|too large|exceeds|cannot see|unavailable|not connected|failed|unable to|does not exist|no such file|\b40[134]\b)/im,
  /^(?:error|http|status)\s*[:=]?\s*40[134]\b[^\n]*/im,
  /^google\s+connector\b[^\n]{0,80}\b(?:unavailable|not connected|error|failed|not configured)\b/im,
];

const UNBOUNDED_EXIT_CONNECTOR_ERROR_PATTERNS: readonly RegExp[] = [
  /\b(?:http|status|error|code)\s*[:=]?\s*40[134]\b/i,
  /\b(?:permission\s*(?:denied|error|required)|does not have permission|insufficient permissions?|access\s+denied)\b/i,
  /\b(?:unable to|failed to|cannot|can't|couldn't)\s+(?:find|open|read|write|access|fetch|download|upload)\b/i,
  /\b(?:quota exceeded|rate limit|file too large|exceeds\s+(?:size|limit|max)|too large for connector)\b/i,
  /google\s+connector[^\n]{0,60}\b(?:unavailable|not connected|error|failed)\b/i,
  /^(?:error|err|fatal|forbidden|unauthorized)\s*[:\-]/im,
  /\b(?:(?:spreadsheet|sheet|document|doc|file|folder|drive|resource)\s+not\s+found|does not exist|no such file)\b/i,
];

/**
 * Return a redacted failure reason string when an `orca sheets|docs|drive` tool result failed,
 * or null when the command succeeded (exit 0 with normal output) or was not an `orca` Google call.
 */
export function detectOrcaConnectorFailure(params: {
  command: string;
  isError?: boolean;
  exitCode?: unknown;
  error?: unknown;
  outputText?: string;
  stderrText?: string;
}): string | null {
  const cmd = extractOrcaGoogleConnectorCommand(params.command);
  if (!cmd) return null;

  const output = typeof params.outputText === "string" ? params.outputText : "";
  const stderrRaw = typeof params.stderrText === "string" ? params.stderrText : "";
  const errStr =
    typeof params.error === "string"
      ? params.error
      : params.error && typeof params.error === "object" && "message" in params.error
        ? String((params.error as { message?: unknown }).message ?? "")
        : "";

  const cleanOutput = output.replace(/\u001b\[[0-9;]*m/g, "");
  const cleanStderr = stderrRaw.replace(/\u001b\[[0-9;]*m/g, "");
  const numericExit =
    typeof params.exitCode === "number" && Number.isFinite(params.exitCode)
      ? params.exitCode
      : undefined;

  if (params.isError === true || params.error === true || errStr.trim().length > 0) {
    const detail = sanitizeTextForLog(errStr || cleanStderr || cleanOutput || "command failed", 110);
    return sanitizeTextForLog(`${cmd.summary}: ${detail}`, 150);
  }
  if (numericExit !== undefined && numericExit !== 0) {
    const detail = sanitizeTextForLog(cleanStderr || cleanOutput || `exit code ${numericExit}`, 110);
    return sanitizeTextForLog(`${cmd.summary} (exit ${numericExit}): ${detail}`, 150);
  }

  for (const text of [cleanStderr, cleanOutput]) {
    if (!text) continue;
    for (const pattern of STRUCTURED_CLI_ERROR_PATTERNS) {
      const matched = pattern.exec(text);
      if (matched?.[0]) {
        const snippet = sanitizeTextForLog(matched[0], 110);
        return sanitizeTextForLog(`${cmd.summary}: ${snippet}`, 150);
      }
    }
  }

  if (cleanStderr.trim().length > 0) {
    for (const pattern of UNBOUNDED_EXIT_CONNECTOR_ERROR_PATTERNS) {
      const matched = pattern.exec(cleanStderr);
      if (matched?.[0]) {
        const snippet = sanitizeTextForLog(matched[0], 110);
        return sanitizeTextForLog(`${cmd.summary}: ${snippet}`, 150);
      }
    }
  }

  if (numericExit === undefined) {
    for (const pattern of UNBOUNDED_EXIT_CONNECTOR_ERROR_PATTERNS) {
      const matched = pattern.exec(cleanOutput);
      if (matched?.[0]) {
        const snippet = sanitizeTextForLog(matched[0], 110);
        return sanitizeTextForLog(`${cmd.summary}: ${snippet}`, 150);
      }
    }
  }

  return null;
}

const SHEET_CONTEXT_RE =
  /(?:(?<![\p{L}\d_])(?:google\s*sheets?|spreadsheets?|sheets?|cells?|data\s*validation|conditional\s+format(?:ting)?|connector|fallback|antifan|orca\s+sheets|b[aả]ng\s*t[ií]nh|(?:trong|tr[eê]n|cho|c[uủ]a|m[aà]u|g[oộ]p|[dđ][iị]nh\s*d[aạ]ng)\s+[oô]|[oô]\s+[A-Za-z]{1,3}\d+)(?![\p{L}\d_]))/iu;

const FALLBACK_REASON_PATTERNS: ReadonlyArray<{
  label: string;
  re: RegExp;
  requireSheetContext?: boolean;
}> = [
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

function stripNudgeEchoLines(text: string): string {
  if (!text.includes(GOOGLE_CONNECTOR_CODE)) return text;
  return text
    .split(/\r?\n/)
    .filter((line) => !line.includes(GOOGLE_CONNECTOR_CODE))
    .join("\n");
}

/**
 * Detect whether text states a valid fallback reason for bypassing Google Connector first.
 * Filters out lines echoing `GOOGLE_CONNECTOR_FIRST` so the hook's own reminder never self-unlocks.
 */
export function detectExplicitFallbackReason(text: string): string | null {
  if (typeof text !== "string" || text.trim().length === 0) return null;
  const cleaned = stripNudgeEchoLines(text);
  if (!cleaned.trim()) return null;

  let hasSheetContext: boolean | null = null;
  for (const { label, re, requireSheetContext } of FALLBACK_REASON_PATTERNS) {
    if (requireSheetContext) {
      hasSheetContext ??= SHEET_CONTEXT_RE.test(cleaned);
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

const EXPLICIT_REASON_KEYS = [
  "fallbackReason",
  "googleFallbackReason",
  "reason",
  "note",
  "context",
  "why",
  "justification",
] as const;

function isCommentBoundary(prev: string): boolean {
  return prev === "" || prev === "\n" || prev === "\r" || prev === " " || prev === "\t";
}

function commentLinesOnly(text: string, mode: "eval" | "bash"): string {
  const comments: string[] = [];
  let quote: '"' | "'" | "`" | null = null;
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
      quote = ch as '"' | "'" | "`";
      continue;
    }

    const prev = i > 0 ? text.charAt(i - 1) : "";
    if (mode === "eval") {
      if (ch === "/" && text.charAt(i + 1) === "/") {
        if (prev !== ":" && isCommentBoundary(prev)) {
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
    } else if (ch === "#" && isCommentBoundary(prev)) {
      let end = i + 1;
      while (end < len && text.charAt(end) !== "\n" && text.charAt(end) !== "\r") end += 1;
      comments.push(text.slice(i, end).trim());
      i = end - 1;
    }
  }

  return comments.join("\n");
}

/**
 * Extract an explicit fallback reason from explicit input/context fields or eval/bash comments.
 * Intentionally avoids scanning `input.url` or `input.value` to prevent false positives from URL paths or cell contents.
 */
export function extractExplicitReasonFromCall(params: {
  input?: Record<string, unknown>;
  eventContext?: string;
  toolName?: string;
}): string | null {
  const input = recordOf(params.input);

  for (const dedicated of ["fallbackReason", "googleFallbackReason"] as const) {
    const val = input[dedicated];
    if (typeof val === "string") {
      const clean = sanitizeTextForLog(val, 120);
      if (clean.length >= 4) return clean;
    }
  }

  for (const key of EXPLICIT_REASON_KEYS) {
    const val = input[key];
    if (typeof val === "string") {
      const hit = detectExplicitFallbackReason(val);
      if (hit) return hit;
    }
  }

  if (typeof params.eventContext === "string" && params.eventContext.trim().length > 0) {
    const hit = detectExplicitFallbackReason(params.eventContext);
    if (hit) return hit;
  }

  const tool = canonicalGoogleTool(params.toolName ?? "");
  if (tool === "eval" && typeof input.code === "string") {
    const hit = detectExplicitFallbackReason(commentLinesOnly(input.code, "eval"));
    if (hit) return hit;
  }
  if (tool === "bash" && typeof input.command === "string") {
    const hit = detectExplicitFallbackReason(commentLinesOnly(input.command, "bash"));
    if (hit) return hit;
  }

  return null;
}

export function buildGoogleConnectorNudgeMessage(target: GoogleConnectorTarget): string {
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

export function resolveGoogleConnectorDataRoot(env: Env = process.env): string {
  const dataRoot = env.ANTIFAN_DATA_ROOT?.trim();
  if (dataRoot) return path.resolve(dataRoot);
  const configDir = env.ANTIFAN_CONFIG_DIR?.trim();
  if (configDir) return path.dirname(path.resolve(configDir));
  return path.resolve(DEFAULT_DATA_ROOT);
}

export function resolveGoogleConnectorLogPath(env: Env = process.env): string {
  const override = env.ANTIFAN_GOOGLE_CONNECTOR_LOG_PATH?.trim();
  if (override) return path.resolve(override);
  return path.join(resolveGoogleConnectorDataRoot(env), "runtime", LOG_FILE_NAME);
}

export function resolveGoogleConnectorStateDir(env: Env = process.env): string {
  const override = env.ANTIFAN_GOOGLE_CONNECTOR_STATE_DIR?.trim();
  if (override) return path.resolve(override);
  return path.join(resolveGoogleConnectorDataRoot(env), "runtime", STATE_DIR_NAME);
}

function safeStateFileId(sessionId: string): string {
  const clean = String(sessionId || "default")
    .trim()
    .replace(/[^A-Za-z0-9._-]/g, "_")
    .slice(0, 96);
  return clean && clean !== "." && clean !== ".." ? clean : "default";
}

export function loadGoogleConnectorState(
  sessionId: string,
  env: Env = process.env,
  now: number = Date.now(),
): GoogleConnectorSessionState {
  const filePath = path.join(resolveGoogleConnectorStateDir(env), `${safeStateFileId(sessionId)}.json`);
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return createEmptyGoogleConnectorState(now);
    }
    if (parsed.schema !== GOOGLE_CONNECTOR_STATE_SCHEMA) {
      return createEmptyGoogleConnectorState(now);
    }
    const updatedAt = typeof parsed.updatedAt === "number" && Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : 0;
    if (updatedAt <= 0 || now - updatedAt > STATE_TTL_MS) {
      return createEmptyGoogleConnectorState(now);
    }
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
    return createEmptyGoogleConnectorState(now);
  }
}

export function saveGoogleConnectorState(
  sessionId: string,
  state: GoogleConnectorSessionState,
  env: Env = process.env,
  now: number = Date.now(),
): boolean {
  const dir = resolveGoogleConnectorStateDir(env);
  const filePath = path.join(dir, `${safeStateFileId(sessionId)}.json`);
  const tmpPath = `${filePath}.tmp-${process.pid}-${now}-${Math.random().toString(36).slice(2, 6)}`;
  const sanitizedState: GoogleConnectorSessionState = {
    schema: GOOGLE_CONNECTOR_STATE_SCHEMA,
    nudgedCount: Math.max(0, Math.floor(state.nudgedCount)),
    connectorFailed: state.connectorFailed === true,
    connectorFailureReason: state.connectorFailureReason ? sanitizeTextForLog(state.connectorFailureReason, 150) : null,
    explicitReason: state.explicitReason ? sanitizeTextForLog(state.explicitReason, 120) : null,
    updatedAt: now,
  };
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tmpPath, `${JSON.stringify(sanitizedState)}\n`, "utf8");
    fs.renameSync(tmpPath, filePath);
    return true;
  } catch {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore cleanup error
    }
    return false;
  }
}

export function appendGoogleConnectorLog(
  entry: GoogleConnectorLogEntry,
  env: Env = process.env,
): boolean {
  try {
    const logPath = resolveGoogleConnectorLogPath(env);
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    try {
      const st = fs.statSync(logPath);
      if (st.size > LOG_ROTATE_BYTES) {
        const rotatedPath = /\.jsonl$/i.test(logPath)
          ? logPath.replace(/\.jsonl$/i, ".1.jsonl")
          : `${logPath}.1`;
        fs.renameSync(logPath, rotatedPath);
      }
    } catch {
      // file does not exist or cannot rotate: keep appending
    }
    const sanitizedEntry: GoogleConnectorLogEntry = {
      timestamp: entry.timestamp,
      sessionId: safeStateFileId(entry.sessionId),
      runtime: entry.runtime,
      tool: sanitizeTextForLog(entry.tool, 80),
      url: entry.url ? sanitizeGoogleUrlForLog(entry.url) : null,
      allowKind: entry.allowKind,
      reason: sanitizeTextForLog(entry.reason, 160),
    };
    fs.appendFileSync(logPath, `${JSON.stringify(sanitizedEntry)}\n`, "utf8");
    return true;
  } catch {
    return false;
  }
}

export function evaluateGoogleConnectorPolicy(params: {
  sessionId: string;
  runtime: GoogleConnectorRuntime;
  target: GoogleConnectorTarget;
  state: GoogleConnectorSessionState;
  callExplicitReason: string | null;
  now?: number;
}): GoogleConnectorDecision {
  const now = params.now ?? Date.now();
  const timestamp = new Date(now).toISOString();
  const state = params.state;

  const allow = (allowKind: GoogleConnectorAllowKind, reason: string): GoogleConnectorDecision => {
    const cleanReason = sanitizeTextForLog(reason, 160);
    const nextState: GoogleConnectorSessionState = {
      ...state,
      ...(allowKind === "explicit_reason" ? { explicitReason: sanitizeTextForLog(cleanReason, 120) } : {}),
      updatedAt: now,
    };
    return {
      decision: "allow",
      allowKind,
      reason: cleanReason,
      target: params.target,
      state: nextState,
      logEntry: {
        timestamp,
        sessionId: params.sessionId,
        runtime: params.runtime,
        tool: params.target.tool,
        url: params.target.url,
        allowKind,
        reason: cleanReason,
      },
    };
  };

  if (state.connectorFailed) {
    return allow("connector_failed", state.connectorFailureReason || "orca google connector failed in session");
  }

  const explicit = params.callExplicitReason ?? state.explicitReason;
  if (explicit) {
    return allow("explicit_reason", explicit);
  }

  if (state.nudgedCount >= 1) {
    return allow("post_nudge", "retried after GOOGLE_CONNECTOR_FIRST nudge");
  }

  const nextState: GoogleConnectorSessionState = {
    ...state,
    nudgedCount: state.nudgedCount + 1,
    updatedAt: now,
  };
  return {
    decision: "nudge",
    reason: buildGoogleConnectorNudgeMessage(params.target),
    target: params.target,
    state: nextState,
  };
}
