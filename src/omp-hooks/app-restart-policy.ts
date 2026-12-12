/**
 * App-restart / kill policy for OMP and Leader sessions.
 *
 * Prevents any agent (Leader OMP, worker OMP, or Agy session via leader-guard)
 * from quitting, killing, or hidden-launching the running AntiFan Electron app
 * or its detached terminal daemon-host without explicit owner approval in chat:
 *   1. Passing `--antifan-quit-request` or `--antifan-force-quit-request` directly.
 *   2. `Stop-Process` / `taskkill` / `kill` (and equivalents) targeting `electron.exe`,
 *      `antifan.exe`, or a live protected main / daemon-host PID from runtime state files.
 *   3. Launching the live app directly (`run-antifan.vbs`, `electron <AntiFan repo>`):
 *      an agent-launched app runs on the agent sandbox's hidden desktop.
 *
 * Controlled live restarts via `scripts/antifan-restart*.ps1` are allowed (owner
 * decision, 05/12/2026); the script itself enforces `BUILD_STALE`, `MAIN_IS_ANCESTOR`,
 * `ENGAGE_SESSION_ACTIVE`, in-flight MCP call checks, clean quit first, and CIM launch
 * onto `WinSta0\Default` without touching `daemon-host`.
 *
 * Pure decision logic over tool input + explicit `ProtectedPids`, with a fail-open,
 * spawn-free PID reader (`readProtectedAntifanPids`). Never throws.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const APP_RESTART_CODES = {
  APP_RESTART: "REFUSED_APP_RESTART",
  APPROVAL_APPLIED: "OWNER_APPROVAL_APPLIED",
} as const;

/**
 * One-shot owner approval for a single app restart/kill/launch.
 *
 * The owner writes `<dataRoot>/approvals/app-restart.json` quoting his own words; the policy consumes
 * it (marks `consumedAt`) the moment a forbidden action is matched, so it authorises exactly one tool
 * call. It is an intent record, not a signature: anyone who can write the file can mint one, so the
 * quote, the short expiry and the explicit pid/dir scope keep it honest rather than cryptographic.
 */
export const APP_RESTART_APPROVAL_KIND = "antifan-app-restart-approval";
export const APP_RESTART_APPROVAL_ACTIONS = ["kill", "restart", "quit", "launch"] as const;
export type AppRestartApprovalAction = (typeof APP_RESTART_APPROVAL_ACTIONS)[number];
const APPROVAL_MAX_TTL_MS = 60 * 60_000;
const APPROVAL_CLOCK_SKEW_MS = 5 * 60_000;
const APPROVAL_MIN_QUOTE_LEN = 8;

export interface AppRestartApproval {
  path: string;
  ownerQuote: string;
  grantedAtMs: number;
  expiresAtMs: number;
  actions: Set<AppRestartApprovalAction>;
  pids: Set<number>;
  appDir: string | null;
  raw: Record<string, unknown>;
  /** Set once the file is consumed, so the same in-memory approval cannot authorise a second call. */
  usedFor: string | null;
}

export interface AppRestartApprovalCheck {
  approval: AppRestartApproval | null;
  reason: string;
  path: string;
}

function approvalPathOf(env: Record<string, string | undefined>): string {
  const { dataRoot } = resolveDataAndConfigDirs(env);
  return path.join(dataRoot, "approvals", "app-restart.json");
}

function isoMs(value: unknown): number | null {
  if (typeof value !== "string" || value.trim().length === 0) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function pidListOf(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is number => typeof v === "number" && Number.isInteger(v) && v > 0);
}

/**
 * Reads and validates the owner approval file. Never throws; any doubt yields `approval: null` with a reason.
 */
export function resolveAppRestartApproval(
  env: Record<string, string | undefined> = process.env,
  opts: { now?: number } = {},
): AppRestartApprovalCheck {
  const filePath = approvalPathOf(env);
  const reject = (reason: string): AppRestartApprovalCheck => ({ approval: null, reason, path: filePath });
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return reject("không có file duyệt");
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return reject("file duyệt không phải object JSON");
  const rec = raw as Record<string, unknown>;
  if (rec.kind !== APP_RESTART_APPROVAL_KIND) return reject(`kind phải là ${APP_RESTART_APPROVAL_KIND}`);
  // A used file stays readable: a second gate evaluating the same tool call sees the same signature and allows it,
  // while any other command is refused because the signature no longer matches.
  const consumedAt = typeof rec.consumedAt === "string" && rec.consumedAt.trim().length > 0 ? rec.consumedAt.trim() : null;
  const usedFor = typeof rec.usedFor === "string" && rec.usedFor.trim().length > 0 ? rec.usedFor.trim() : null;
  if (consumedAt !== null && usedFor === null) return reject("file duyệt đã được dùng");
  const quote = typeof rec.ownerQuote === "string" ? rec.ownerQuote.trim() : "";
  if (quote.length < APPROVAL_MIN_QUOTE_LEN) return reject("ownerQuote quá ngắn");
  const grantedAtMs = isoMs(rec.grantedAt);
  const expiresAtMs = isoMs(rec.expiresAt);
  if (grantedAtMs === null || expiresAtMs === null) return reject("grantedAt/expiresAt phải là ISO-8601");
  const now = opts.now ?? Date.now();
  if (grantedAtMs > now + APPROVAL_CLOCK_SKEW_MS) return reject("grantedAt ở tương lai");
  if (expiresAtMs <= grantedAtMs) return reject("expiresAt phải sau grantedAt");
  if (expiresAtMs - grantedAtMs > APPROVAL_MAX_TTL_MS) return reject("hiệu lực tối đa 60 phút");
  if (expiresAtMs <= now) return reject("file duyệt đã hết hạn");
  const scope = rec.scope;
  if (!scope || typeof scope !== "object" || Array.isArray(scope)) return reject("thiếu scope");
  const scopeRec = scope as Record<string, unknown>;
  const actionsRaw = Array.isArray(scopeRec.actions) ? scopeRec.actions : [];
  const actions = new Set<AppRestartApprovalAction>();
  for (const a of actionsRaw) {
    if (typeof a === "string" && (APP_RESTART_APPROVAL_ACTIONS as readonly string[]).includes(a)) {
      actions.add(a as AppRestartApprovalAction);
    }
  }
  if (actions.size === 0) return reject("scope.actions phải có ít nhất một trong kill|restart|quit|launch");
  const pids = new Set<number>([...pidListOf(scopeRec.mainPids), ...pidListOf(scopeRec.daemonPids)]);
  if ((actions.has("kill") || actions.has("quit")) && pids.size === 0) {
    return reject("scope cấp kill/quit phải nêu mainPids/daemonPids cụ thể");
  }
  const appDir = typeof scopeRec.appDir === "string" && scopeRec.appDir.trim() ? path.resolve(scopeRec.appDir.trim()) : null;
  if (actions.has("launch") && appDir === null) return reject("scope cấp launch phải nêu appDir");
  return {
    approval: { path: filePath, ownerQuote: quote, grantedAtMs, expiresAtMs, actions, pids, appDir, raw: rec, usedFor },
    reason: "",
    path: filePath,
  };
}

const normaliseForMatch = (text: string): string => text.replace(/\\/g, "/").replace(/\/+$/g, "").toLowerCase();

/** True when the text names exactly this directory, not one that merely starts with its name (`AntiFan` vs `AntiFan-WebHub`). */
function textMentionsDir(text: string, dir: string): boolean {
  const hay = normaliseForMatch(text);
  const needle = normaliseForMatch(dir);
  if (needle.length === 0) return false;
  const boundary = (ch: string): boolean => ch === "" || !/[a-z0-9._-]/.test(ch);
  let idx = hay.indexOf(needle);
  while (idx !== -1) {
    const before = idx === 0 ? "" : (hay[idx - 1] ?? "");
    const after = hay[idx + needle.length] ?? "";
    if (boundary(before) && boundary(after)) return true;
    idx = hay.indexOf(needle, idx + 1);
  }
  return false;
}

/**
 * True when the approval covers this exact action (and, for kill, this exact pid; for launch, this dir).
 */
export function approvalPermits(
  approval: AppRestartApproval,
  action: AppRestartApprovalAction,
  detail: { pid?: number; text?: string } = {},
): boolean {
  if (!approval.actions.has(action)) return false;
  if (action === "kill" || action === "quit") {
    if (detail.pid === undefined) return action === "quit";
    return approval.pids.has(detail.pid);
  }
  if (action === "launch") {
    if (!approval.appDir || typeof detail.text !== "string") return false;
    return textMentionsDir(detail.text, approval.appDir);
  }
  return true;
}

/** Marks the approval used. Returns false (fail closed) when the file cannot be rewritten. */
export function consumeAppRestartApproval(approval: AppRestartApproval, usedFor: string): boolean {
  try {
    const next = {
      ...approval.raw,
      consumedAt: new Date().toISOString(),
      usedFor: usedFor.replace(/\s+/g, " ").trim().slice(0, 160),
    };
    fs.writeFileSync(approval.path, `${JSON.stringify(next, null, 2)}\n`, "utf8");
    approval.usedFor = usedFor;
    return true;
  } catch {
    return false;
  }
}

export interface ProtectedPids {
  mainPids: readonly number[];
  daemonPids: readonly number[];
}

export interface AppRestartPlan {
  decision: "allow" | "block";
  code: string;
  reason: string;
  matched: string;
}

export interface ReadProtectedPidsOptions {
  checkAlive?: (pid: number) => boolean;
}

const ALLOW_PLAN: AppRestartPlan = { decision: "allow", code: "", reason: "", matched: "" };

/**
 * Default PID liveness check using signal 0 (`EPERM` still means the process exists).
 */
function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | undefined)?.code === "EPERM";
  }
}

function readJsonPid(filePath: string): number | null {
  try {
    const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const pid = (parsed as { pid?: unknown }).pid;
    return typeof pid === "number" && Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function resolveDataAndConfigDirs(env: Record<string, string | undefined>): { dataRoot: string; configDir: string } {
  const envData = env.ANTIFAN_DATA_ROOT?.trim();
  const envConfig = env.ANTIFAN_CONFIG_DIR?.trim();
  const dataRoot = envData
    ? path.resolve(envData)
    : envConfig
      ? path.dirname(path.resolve(envConfig))
      : process.platform === "win32"
        ? "E:\\Work\\.antifan-data"
        : path.join(os.homedir(), ".antifan-data");
  const configDir = envConfig ? path.resolve(envConfig) : path.join(dataRoot, "config");
  return { dataRoot, configDir };
}

/**
 * Reads live protected PIDs for AntiFan main (`bridge.json`, `bridge-dev.json`) and
 * terminal daemon-host (`daemon-host/daemon.json`, `daemon-host/daemon-handshake.json`).
 * Never spawns subprocesses, never reads tokens/secrets, and fails open on any I/O error.
 */
export function readProtectedAntifanPids(
  env: Record<string, string | undefined> = process.env,
  opts: ReadProtectedPidsOptions = {},
): ProtectedPids {
  try {
    const checkAlive = opts.checkAlive ?? defaultIsPidAlive;
    const { dataRoot, configDir } = resolveDataAndConfigDirs(env);
    const collect = (files: string[]): number[] => {
      const seen = new Set<number>();
      for (const file of files) {
        const pid = readJsonPid(file);
        if (pid === null || seen.has(pid)) continue;
        try {
          if (checkAlive(pid)) seen.add(pid);
        } catch {
          /* ignore checkAlive errors (fail-open per PID) */
        }
      }
      return [...seen];
    };
    return {
      mainPids: collect([path.join(configDir, "bridge.json"), path.join(configDir, "bridge-dev.json")]),
      daemonPids: collect([
        path.join(dataRoot, "daemon-host", "daemon.json"),
        path.join(dataRoot, "daemon-host", "daemon-handshake.json"),
      ]),
    };
  } catch {
    return { mainPids: [], daemonPids: [] };
  }
}

function blockPlan(snippet: string, why: string): AppRestartPlan {
  const cleanSnippet = snippet.replace(/\s+/g, " ").trim().slice(0, 160);
  return {
    decision: "block",
    code: APP_RESTART_CODES.APP_RESTART,
    matched: cleanSnippet,
    reason:
      `${APP_RESTART_CODES.APP_RESTART}: lệnh '${cleanSnippet}' bị chặn vì ${why}. ` +
      `Để restart app AntiFan an toàn khi cần, hãy dùng scripts/antifan-restart.ps1 (không tự kill/quit trực tiếp hay đụng daemon-host). ` +
      `Mọi lệnh quit/kill trực tiếp, đụng daemon-host hoặc mở raw electron/run-antifan.vbs đều phải dừng và báo STATUS: NEEDS_INPUT (Leader dùng stop: destructive) để chủ quyết định, hoặc chủ tự tạo <dataRoot>/approvals/app-restart.json (kind, ownerQuote nguyên văn, grantedAt/expiresAt ISO, scope.actions + pid/appDir); agent KHÔNG tự tạo file này.`,
  };
}

/**
 * Owner approval beats a single block reason, once: consumes the file and reports why the policy stood down.
 */
function blockOrApprove(
  approval: AppRestartApproval | null,
  action: AppRestartApprovalAction,
  detail: { pid?: number; text?: string },
  snippet: string,
  why: string,
  ownerText: string = snippet,
): AppRestartPlan {
  if (approval !== null && approvalPermits(approval, action, detail)) {
    const cleanSnippet = snippet.replace(/\s+/g, " ").trim().slice(0, 160);
    // The signature is the whole command line: a stage cannot tell a replay from a different statement in the
    // same call, and the approval must not leak to one.
    const signature = `${action}: ${ownerText.replace(/\s+/g, " ").trim().slice(0, 160)}`;
    // Already spent by a twin gate evaluating this same tool call: the signature still matches, so stand down again
    // without touching the file. Any other command no longer matches and stays refused.
    if (approval.usedFor === signature || (approval.usedFor === null && consumeAppRestartApproval(approval, signature))) {
      return {
        decision: "allow",
        code: APP_RESTART_CODES.APPROVAL_APPLIED,
        matched: cleanSnippet,
        reason:
          `${APP_RESTART_CODES.APPROVAL_APPLIED}: chủ đã duyệt "${approval.ownerQuote}" (hết hạn ${new Date(approval.expiresAtMs).toISOString()}); ` +
          `chủ đã cho phép lệnh này trong hạn duyệt (một lần ghi nhận; chạy lại y nguyên văn vẫn qua): ${why}.`,
      };
    }
  }
  return blockPlan(snippet, why);
}

/**
 * A kill approval names explicit PIDs; a name-based target (`electron.exe`) never matches because it cannot be
 * scoped to one process.
 */
function approveKillOnly(
  approval: AppRestartApproval | null,
  hit: string,
  snippet: string,
  ownerText: string = snippet,
): AppRestartPlan | null {
  if (approval === null) return null;
  const pids = (hit.match(/\d+/g) ?? []).map(Number).filter((n) => Number.isInteger(n) && n > 0);
  if (pids.length === 0) return null;
  if (!pids.every((pid) => approvalPermits(approval, "kill", { pid }))) return null;
  const cleanSnippet = snippet.replace(/\s+/g, " ").trim().slice(0, 160);
  const signature = `kill: ${ownerText.replace(/\s+/g, " ").trim().slice(0, 160)}`;
  if (approval.usedFor !== signature && !(approval.usedFor === null && consumeAppRestartApproval(approval, signature))) return null;
  return {
    decision: "allow",
    code: APP_RESTART_CODES.APPROVAL_APPLIED,
    matched: cleanSnippet,
    reason:
      `${APP_RESTART_CODES.APPROVAL_APPLIED}: chủ đã duyệt "${approval.ownerQuote}" (hết hạn ${new Date(approval.expiresAtMs).toISOString()}); ` +
      `chủ đã cho phép lệnh này trong hạn duyệt (một lần ghi nhận; chạy lại y nguyên văn vẫn qua): dừng/kill ${hit}.`,
  };
}

function protectedPidSetOf(pids: ProtectedPids): Set<number> {
  const out = new Set<number>();
  for (const pid of pids.mainPids) {
    if (Number.isInteger(pid) && pid > 0) out.add(pid);
  }
  for (const pid of pids.daemonPids) {
    if (Number.isInteger(pid) && pid > 0) out.add(pid);
  }
  return out;
}

function unquote(text: string): string {
  return text.replace(/["'`^]/g, "");
}

function stripOuterQuotes(token: string): string {
  if (token.length >= 2) {
    const first = token.charAt(0);
    const last = token.charAt(token.length - 1);
    if ((first === '"' || first === "'") && last === first) {
      return token.slice(1, -1);
    }
  }
  return token;
}

/** Masks plain `git commit -m "..."` strings (unless they contain command substitution). */
function withoutCommitMessages(text: string): string {
  if (!/\bgit\s+(?:-\S+\s+(?:\S+\s+)?)*commit\b/i.test(text)) return text;
  return text.replace(
    /(?:^|\s)(?:-m|--message)(?:\s+|=)("(?:[^"\\]|\\.)*"|'[^']*')/g,
    (whole, payload: string) => (/\$\(|`/.test(payload) ? whole : " "),
  );
}

interface ShellToken {
  raw: string;
  value: string;
  quoted: boolean;
  unclosedQuote?: boolean;
}

/**
 * Splits a shell string into sequential statements (`;`, `&&`, `||`, newline, and
 * non-call-operator `&`), preserving PowerShell `& <cmd>` and redirect `>&` / `&>`.
 */
function splitSequentialStatements(text: string, expansions: string[]): string[] {
  const statements: string[] = [];
  let current = "";
  let quote: '"' | "'" | "`" | null = null;
  let braceDepth = 0;

  const isCallOperatorAmpersand = (idx: number): boolean => {
    const prevSlice = current.trimEnd();
    if (prevSlice.length === 0) return true;
    const prevCh = prevSlice.charAt(prevSlice.length - 1);
    if (";|{(\n\r=".includes(prevCh)) return true;
    const before = idx > 0 ? text.charAt(idx - 1) : "";
    const after = text.charAt(idx + 1);
    if (before === ">" || before === "<" || after === ">") return true;
    return false;
  };

  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charAt(i);
    if (quote !== null) {
      if (ch === "\\" && quote !== "'") {
        current += ch + text.charAt(i + 1);
        i += 1;
        continue;
      }
      if (ch === "`" && quote === '"') {
        current += ch + text.charAt(i + 1);
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      current += ch;
      continue;
    }
    if (ch === "\\") {
      current += ch + text.charAt(i + 1);
      i += 1;
      continue;
    }
    // A PowerShell here-string is ONE argument. An interior quote, semicolon or pipe
    // must not end it, and its closing marker must not hide the next real statement.
    if (ch === "@" && /["']/.test(text.charAt(i + 1)) && !/(?:^|\s)#/.test(current)) {
      const here = /@(["'])[ \t]*\r?\n([\s\S]*?)^\1@/my;
      here.lastIndex = i;
      const match = here.exec(text);
      if (match) {
        const body = (match[2] ?? "").replace(/\r?\n$/, "");
        // Expandable here-strings execute $() even when written to a file. Read
        // those expressions before escaping quotes nested inside the expression.
        if (match[1] === '"') {
          for (let j = 0; j < body.length; j += 1) {
            if (body[j] === "`") j += 1;
            else if (body.startsWith("$(", j)) {
              const expression = extractBalancedCallArgs(body, j + 1);
              expansions.push(expression);
              j += expression.length + 2;
            }
          }
        }
        // Preserve the value for explicit targets and interpreter arguments, but
        // suppress shell syntax (including literal $() in a single-quoted body).
        current += `"${body.replace(/["\\`$]/g, "\\$&")}"`;
        i = here.lastIndex - 1;
        continue;
      }
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "{" || ch === "(") {
      braceDepth += 1;
      current += ch;
      continue;
    }
    if (ch === "}" || ch === ")") {
      braceDepth = Math.max(0, braceDepth - 1);
      current += ch;
      continue;
    }
    if (braceDepth === 0 && (ch === ";" || ch === "\n" || ch === "\r")) {
      if (current.trim().length > 0) statements.push(current.trim());
      current = "";
      continue;
    }
    if (braceDepth === 0 && ch === "|" && text.charAt(i + 1) === "|") {
      if (current.trim().length > 0) statements.push(current.trim());
      current = "";
      i += 1;
      continue;
    }
    if (braceDepth === 0 && ch === "&") {
      if (text.charAt(i + 1) === "&") {
        if (current.trim().length > 0) statements.push(current.trim());
        current = "";
        i += 1;
        continue;
      }
      if (!isCallOperatorAmpersand(i)) {
        if (current.trim().length > 0) statements.push(current.trim());
        current = "";
        continue;
      }
    }
    current += ch;
  }
  if (current.trim().length > 0) statements.push(current.trim());
  return statements;
}

/** Splits a sequential statement into pipeline stages on unquoted single `|`. */
function splitPipelineStages(statement: string): string[] {
  const stages: string[] = [];
  let current = "";
  let quote: '"' | "'" | "`" | null = null;
  let braceDepth = 0;

  for (let i = 0; i < statement.length; i += 1) {
    const ch = statement.charAt(i);
    if (quote !== null) {
      if ((ch === "\\" || ch === "`") && quote === '"') {
        current += ch + statement.charAt(i + 1);
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      current += ch;
      continue;
    }
    if (ch === "\\") {
      current += ch + statement.charAt(i + 1);
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "{" || ch === "(") {
      braceDepth += 1;
      current += ch;
      continue;
    }
    if (ch === "}" || ch === ")") {
      braceDepth = Math.max(0, braceDepth - 1);
      current += ch;
      continue;
    }
    if (braceDepth === 0 && ch === "|" && statement.charAt(i + 1) !== "|") {
      if (current.trim().length > 0) stages.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim().length > 0) stages.push(current.trim());
  return stages;
}

function tokenizeStage(stage: string): ShellToken[] {
  const tokens: ShellToken[] = [];
  let raw = "";
  let value = "";
  let quoted = false;
  let quote: '"' | "'" | null = null;
  let parenDepth = 0;
  let braceDepth = 0;

  const flush = (unclosedQuote = false): void => {
    if (raw.length > 0) {
      tokens.push(unclosedQuote ? { raw, value, quoted, unclosedQuote: true } : { raw, value, quoted });
      raw = "";
      value = "";
      quoted = false;
    }
  };

  for (let i = 0; i < stage.length; i += 1) {
    const ch = stage.charAt(i);
    if (quote !== null) {
      raw += ch;
      if (ch === "\\" && quote === '"') {
        const next = stage.charAt(i + 1);
        if (next === '"' || next === "\\" || next === "$" || next === "`") {
          raw += next;
          value += next;
          i += 1;
          continue;
        }
        value += ch;
        continue;
      }
      if (ch === quote) {
        quote = null;
      } else {
        value += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      quoted = true;
      raw += ch;
      continue;
    }
    if (ch === "(" || ch === "{") {
      if (ch === "(") parenDepth += 1;
      else braceDepth += 1;
      raw += ch;
      value += ch;
      continue;
    }
    if (ch === ")" || ch === "}") {
      if (ch === ")") parenDepth = Math.max(0, parenDepth - 1);
      else braceDepth = Math.max(0, braceDepth - 1);
      raw += ch;
      value += ch;
      continue;
    }
    if (parenDepth === 0 && braceDepth === 0 && /\s/.test(ch)) {
      flush();
      continue;
    }
    raw += ch;
    value += ch;
  }
  flush(quote !== null);
  return tokens;
}

/** Extracts `$(...)` and backtick command substitutions outside single quotes. */
function extractCommandSubstitutions(text: string): string[] {
  const out: string[] = [];
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < text.length && out.length < 16; i += 1) {
    const ch = text.charAt(i);
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === '"') {
      quote = quote === '"' ? null : '"';
      continue;
    }
    if (ch === "'" && quote === null) {
      quote = "'";
      continue;
    }
    if (ch === "`") {
      // Skip PowerShell escape backticks before a quote/escape char; extract bash-style `` `cmd` `` spans.
      const end = text.indexOf("`", i + 1);
      if (end > i + 1) {
        const inner = text.slice(i + 1, end);
        if (/\s/.test(inner)) out.push(inner);
        i = end;
      }
      continue;
    }
    if (ch === "$" && text.charAt(i + 1) === "(") {
      let depth = 1;
      let innerQuote: '"' | "'" | null = null;
      let j = i + 2;
      while (j < text.length && depth > 0) {
        const c = text.charAt(j);
        if (innerQuote !== null) {
          if (c === "\\" && innerQuote !== "'") j += 2;
          else {
            if (c === innerQuote) innerQuote = null;
            j += 1;
          }
          continue;
        }
        if (c === '"' || c === "'") {
          innerQuote = c;
          j += 1;
        } else if (c === "$" && text.charAt(j + 1) === "(") {
          depth += 1;
          j += 2;
        } else if (c === "(") {
          depth += 1;
          j += 1;
        } else if (c === ")") {
          depth -= 1;
          j += 1;
        } else {
          j += 1;
        }
      }
      if (depth === 0) {
        out.push(text.slice(i + 2, j - 1));
        i = j - 1;
      }
    }
  }
  return out;
}

function commandVerbOf(token: string): string {
  const clean = stripOuterQuotes(token).replace(/\\/g, "/");
  const base = clean.split("/").pop() ?? clean;
  return base.toLowerCase().replace(/\.(?:exe|cmd|bat|ps1|com)$/, "");
}

const LIGHT_WRAPPERS = new Set(["env", "time", "command", "nohup", "nice", "sudo"]);

function skipPrefixTokens(tokens: ShellToken[]): ShellToken[] {
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i];
    if (!t) break;
    if (t.value === "&") {
      i += 1;
      continue;
    }
    if (/^[A-Za-z_]\w*=/.test(t.raw)) {
      i += 1;
      continue;
    }
    if (LIGHT_WRAPPERS.has(t.value.toLowerCase())) {
      i += 1;
      continue;
    }
    break;
  }
  return tokens.slice(i);
}

const SEARCH_VERBS = new Set(["rg", "ripgrep", "grep", "egrep", "fgrep", "findstr", "select-string", "sls"]);

const READ_DATA_VERBS = new Set([
  ...SEARCH_VERBS,
  "cat",
  "type",
  "head",
  "tail",
  "more",
  "less",
  "bat",
  "wc",
  "ls",
  "dir",
  "tree",
  "stat",
  "file",
  "get-content",
  "gc",
  "get-item",
  "gi",
  "get-childitem",
  "gci",
  "test-path",
  "resolve-path",
  "sha1sum",
  "sha256sum",
  "md5sum",
  "get-filehash",
  "diff",
  "cmp",
  "echo",
  "write-output",
  "write-host",
  "printf",
  "get-process",
  "gps",
  "ps",
  "get-ciminstance",
  "gcim",
  "get-wmiobject",
  "gwmi",
  "tasklist",
  "get-nettcpconnection",
  "netstat",
  "where-object",
  "where",
  "?",
  "select-object",
  "select",
  "format-table",
  "ft",
  "format-list",
  "fl",
  "sort-object",
  "out-string",
  "measure-object",
  "convertfrom-json",
  "convertto-json",
  "out-null",
]);

const SAFE_GIT_SUBCOMMANDS = new Set([
  "status",
  "diff",
  "log",
  "show",
  "blame",
  "grep",
  "ls-files",
  "add",
  "commit",
  "rev-parse",
  "branch",
  "check-ignore",
  "ls-tree",
  "rev-list",
]);

const GIT_VALUE_OPTS = new Set(["-C", "--git-dir", "--work-tree", "--namespace", "--exec-path"]);

function isSafeGitStage(args: ShellToken[]): boolean {
  let i = 0;
  while (i < args.length) {
    const val = args[i]?.value ?? "";
    if (val === "-c" || val.startsWith("-c=")) return false;
    if (GIT_VALUE_OPTS.has(val)) {
      i += 2;
      continue;
    }
    if (val.startsWith("-")) {
      i += 1;
      continue;
    }
    return SAFE_GIT_SUBCOMMANDS.has(val.toLowerCase());
  }
  return false;
}

const KILL_METHOD_RE = /\.\s*(?:kill|terminate)\s*\(/i;

function hasKillMethod(stage: string): boolean {
  // Only the call operator has to be outside literal data. Keep quoted target
  // names for findDirectKillTarget, e.g. (Get-Process 'electron').Kill().
  if (!KILL_METHOD_RE.test(stage)) return false;
  const executable = stage.replace(/"(?:[\\`][\s\S]|[^"\\`])*"|'[^']*'/g, '""');
  return KILL_METHOD_RE.test(executable);
}

function isDataOnlyStage(stage: string, tokens: ShellToken[]): boolean {
  const effective = skipPrefixTokens(tokens);
  const head = effective[0];
  if (!head) return false;
  // A stage invoking a method like `(Get-Process electron).Kill()` executes code, never data-only.
  if (head.value.startsWith("(") || hasKillMethod(stage)) return false;
  const verb = commandVerbOf(head.value);
  const args = effective.slice(1);

  if (verb === "rg" || verb === "ripgrep") {
    return !args.some((t) => /^--(?:pre|hostname-bin)(?:=|$)/i.test(t.value));
  }
  if (READ_DATA_VERBS.has(verb)) {
    return true;
  }
  if (verb === "git") {
    return isSafeGitStage(args);
  }
  if (verb === "vitest" || verb === "jest") return true;
  if (verb === "node" || verb === "bun") {
    const hasInline = args.some((t) => t.value === "-e" || t.value === "--eval" || t.value === "-p" || t.value === "--print");
    if (hasInline) return false;
    if (stageMentionsRunElectron(stage, tokens)) return false;
    return verb === "bun"
      ? args.some((t) => t.value === "--test" || t.value === "test")
      : args.some((t) => t.value === "--test");
  }
  return false;
}

const QUIT_FLAG_RE = /(?:^|[\s"'`=,(])--antifan-(?:force-)?quit-request(?=$|[\s"'`,;)\]}&|])/i;
// Launching the live app from an agent shell puts it on that shell's sandbox desktop (an AGY
// `run_command` runs on a hidden `WinSta0\exebox-*` desktop), where the owner never sees it.
const LAUNCHER_VBS_RE = /(?:^|[\s"'`&./\\:=,(])run-antifan\.vbs(?=$|[\s"'`;|&)\]},])/i;
const ELECTRON_BIN_RE = /(?:^|[\s"'`=,(&/\\])electron(?:\.exe)?(?=$|[\s"'`,;)])/i;
const APP_ROOT_ARG_RE = /(?:^|[\s"'`=,(])(?:\.|[A-Za-z]:[\\/]+(?:[^\s"'`,;]*?[\\/]+)?apps[\\/]+AntiFan(?:-WebHub)?)[\\/]*(?=$|[\s"'`,;)}])/i;
// The tree's own electron binary IS the live app, with or without a root argument: `Start-Process -FilePath
// "...\apps\AntiFan\node_modules\electron\dist\electron.exe"` launches the owner's app from an agent desktop.
const APP_TREE_BIN_RE = /apps[\\/]+AntiFan(?:-WebHub)?[\\/](?:[^\s"'`,;]*[\\/])?electron(?:\.exe)?(?=$|[\s"'`,;)])/i;
const RUN_ELECTRON_SUBSTR_RE = /run-electron\.cjs/i;
const SHELL_META_RE = /[`$^%<>|&;*?]|\$\(|\$\{/;
const RUN_ELECTRON_TRAILING_META_RE = /[`^]|\$(?:[({A-Za-z_])/;
const SAFE_ISOLATED_SCRIPT_FILE_RE = /^(?:benchmark|bench|smoke|probe|verify|test|repro|certify|render|toolbar|visual)[a-z0-9._-]*\.(?:cjs|mjs)$/i;
const SAFE_PATH_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
const ANTIFAN_DIR_SEGMENT_RE = /^antifan(?:-webhub)?$/i;
const TEMP_DIR_SEGMENT_RE = /^(?:temp|tmp)$/i;
const RUN_ELECTRON_BOOL_FLAGS = new Set(["--allow-eval", "--no-eval", "--production", "--mcp-high-risk"]);

function stageMentionsRunElectron(stage: string, tokens: ShellToken[]): boolean {
  const views = [stage, unquote(stage), unquote(stage).replace(/\\(?=[A-Za-z0-9._-])/g, "")];
  if (views.some((v) => RUN_ELECTRON_SUBSTR_RE.test(v))) return true;
  return tokens.some((t) => RUN_ELECTRON_SUBSTR_RE.test(t.value) || RUN_ELECTRON_SUBSTR_RE.test(unquote(t.raw)));
}

function isCleanShellToken(tok: ShellToken): boolean {
  if (tok.unclosedQuote) return false;
  const raw = tok.raw;
  if (!raw) return false;
  if (raw.includes("`")) return false;
  if (!raw.includes('"') && !raw.includes("'")) return true;
  if (raw.length >= 2) {
    const first = raw.charAt(0);
    const last = raw.charAt(raw.length - 1);
    if ((first === '"' || first === "'") && last === first) {
      const inner = raw.slice(1, -1);
      return !inner.includes(first);
    }
  }
  return false;
}

function extractAntifanRelativePath(normPath: string): { isAbsolute: boolean; relSegments: string[] } | null {
  if (!normPath || normPath.includes("//") || /[\x00-\x1f]/.test(normPath)) return null;
  if (normPath.startsWith("~/") || /^[A-Za-z]:(?!\/)/.test(normPath)) return null;
  const isWinAbs = /^[A-Za-z]:\//.test(normPath);
  const isPosixAbs = normPath.startsWith("/");
  if (isWinAbs || isPosixAbs) {
    const rest = isWinAbs ? normPath.slice(3) : normPath.slice(1);
    if (!rest) return null;
    const segments = rest.split("/");
    if (segments.length === 0 || segments.some((s) => s === "" || s === "." || s === "..")) return null;
    for (let k = 0; k < segments.length; k += 1) {
      if (ANTIFAN_DIR_SEGMENT_RE.test(segments[k]!)) {
        if (segments.slice(0, k).some((s) => TEMP_DIR_SEGMENT_RE.test(s))) return null;
        return { isAbsolute: true, relSegments: segments.slice(k + 1) };
      }
    }
    return null;
  }
  const stripped = normPath.startsWith("./") ? normPath.slice(2) : normPath;
  if (!stripped) return null;
  const segments = stripped.split("/");
  if (segments.length === 0 || segments.some((s) => s === "" || s === "." || s === "..")) return null;
  return { isAbsolute: false, relSegments: segments };
}

function isSafeRunElectronLauncherToken(tok: ShellToken): boolean {
  if (!isCleanShellToken(tok)) return false;
  if (SHELL_META_RE.test(tok.raw) || SHELL_META_RE.test(tok.value)) return false;
  const extracted = extractAntifanRelativePath(tok.value.trim().replace(/\\/g, "/"));
  if (extracted === null || extracted.relSegments.length !== 2) return false;
  return extracted.relSegments[0]!.toLowerCase() === "scripts" && extracted.relSegments[1]!.toLowerCase() === "run-electron.cjs";
}

function isSafeIsolatedRunElectronEntry(tok: ShellToken): boolean {
  if (!isCleanShellToken(tok)) return false;
  if (SHELL_META_RE.test(tok.raw) || SHELL_META_RE.test(tok.value)) return false;
  const norm = tok.value.trim().replace(/\\/g, "/");
  if (!norm || norm.startsWith("-")) return false;
  const extracted = extractAntifanRelativePath(norm);
  if (extracted === null) return false;
  const rel = extracted.relSegments;
  if (rel.length < 2 || rel.some((seg) => !SAFE_PATH_SEGMENT_RE.test(seg))) return false;
  const top = rel[0]!.toLowerCase();
  const file = rel[rel.length - 1]!;
  if (top === "test") {
    return /\.(?:cjs|mjs)$/i.test(file) && file.toLowerCase() !== "run-electron.cjs";
  }
  if (rel.length === 2 && top === "scripts") {
    return SAFE_ISOLATED_SCRIPT_FILE_RE.test(rel[1]!);
  }
  return false;
}

function isDangerousTrailingArg(tok: ShellToken): boolean {
  if (tok.unclosedQuote) return true;
  if (RUN_ELECTRON_TRAILING_META_RE.test(tok.raw) || RUN_ELECTRON_TRAILING_META_RE.test(tok.value)) return true;
  if (RUN_ELECTRON_SUBSTR_RE.test(tok.raw) || RUN_ELECTRON_SUBSTR_RE.test(unquote(tok.raw))) return true;
  const norm = tok.value.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  const eqIdx = norm.indexOf("=");
  const candidates = eqIdx >= 0 ? [norm, stripOuterQuotes(norm.slice(eqIdx + 1).trim()).replace(/\/+$/, "")] : [norm];
  if (APP_ROOT_ARG_RE.test(tok.raw) || APP_ROOT_ARG_RE.test(tok.value)) return true;
  for (const cand of candidates) {
    if (cand === "." || cand === ".." || /(?:^|\/)\.\.(?:$|\/)/.test(cand)) return true;
    if (/(?:^|\/)(?:\.compiled\/src\/main|src\/main)(?:\/|$)/i.test(cand)) return true;
    if (/^[A-Za-z]:\//.test(cand) || cand.startsWith("/")) {
      const extracted = extractAntifanRelativePath(cand);
      if (extracted !== null && extracted.relSegments.length === 0) return true;
    }
  }
  return false;
}

function isSafeRunElectronInvocation(stage: string, tokens: ShellToken[]): boolean {
  if (tokens.some((t) => t.unclosedQuote) || stage.includes("`")) return false;
  const effective = skipPrefixTokens(tokens);
  const prefix = tokens.slice(0, tokens.length - effective.length);
  for (const pre of prefix) {
    if (
      RUN_ELECTRON_SUBSTR_RE.test(pre.raw) ||
      RUN_ELECTRON_SUBSTR_RE.test(pre.value) ||
      RUN_ELECTRON_SUBSTR_RE.test(unquote(pre.raw)) ||
      RUN_ELECTRON_TRAILING_META_RE.test(pre.raw) ||
      RUN_ELECTRON_TRAILING_META_RE.test(pre.value)
    ) {
      return false;
    }
  }
  const head = effective[0];
  const launcher = effective[1];
  if (!head || !launcher) return false;
  if (!isCleanShellToken(head) || SHELL_META_RE.test(head.raw) || SHELL_META_RE.test(head.value)) return false;
  if (commandVerbOf(head.value) !== "node") return false;
  if (!isSafeRunElectronLauncherToken(launcher)) return false;

  const runArgs = effective.slice(2);
  let idx = 0;
  while (idx < runArgs.length) {
    const tok = runArgs[idx]!;
    if (tok.value === "--state-record") {
      const val = runArgs[idx + 1];
      if (!val || isDangerousTrailingArg(val)) return false;
      idx += 2;
      continue;
    }
    if (tok.value.startsWith("--state-record=")) {
      if (isDangerousTrailingArg(tok)) return false;
      idx += 1;
      continue;
    }
    break;
  }

  const entry = runArgs[idx];
  if (!entry || !isSafeIsolatedRunElectronEntry(entry)) return false;

  const trailing = runArgs.slice(idx + 1);
  if (trailing.length > 0) {
    if (!trailing[0]!.value.startsWith("-")) return false;
    for (let j = 0; j < trailing.length; j += 1) {
      const tok = trailing[j]!;
      if (isDangerousTrailingArg(tok)) return false;
      if (RUN_ELECTRON_BOOL_FLAGS.has(tok.value.toLowerCase()) && j + 1 < trailing.length) {
        if (!trailing[j + 1]!.value.startsWith("-")) return false;
      }
    }
  }
  return true;
}

/** `run-antifan.vbs`, or electron from the AntiFan tree or handed the repo root, or unsafe `run-electron.cjs` target. */
function liveAppLaunchOf(view: string): string | null {
  if (LAUNCHER_VBS_RE.test(view)) return "run-antifan.vbs";
  if (APP_TREE_BIN_RE.test(view)) return "electron <repo AntiFan>";
  const bin = ELECTRON_BIN_RE.exec(view);
  if (bin !== null && APP_ROOT_ARG_RE.test(view.slice(bin.index + bin[0].length))) return "electron <repo AntiFan>";
  return null;
}

function detectLiveAppLaunch(stage: string, tokens: ShellToken[] = tokenizeStage(stage)): string | null {
  const direct = liveAppLaunchOf(stage);
  if (direct !== null) return direct;
  const unquoted = unquote(stage);
  if (unquoted !== stage) {
    const unquotedLaunch = liveAppLaunchOf(unquoted);
    if (unquotedLaunch !== null) return unquotedLaunch;
  }
  if (stageMentionsRunElectron(stage, tokens) && !isSafeRunElectronInvocation(stage, tokens)) {
    return "electron <repo AntiFan>";
  }
  return null;
}

const PIPELINE_TARGET: Record<string, "shell" | "eval" | "write"> = {
  iex: "shell", "invoke-expression": "shell", powershell: "shell", pwsh: "shell",
  bash: "shell", sh: "shell", zsh: "shell", dash: "shell", cmd: "shell",
  node: "eval", bun: "eval", python: "eval", python3: "eval", py: "eval",
  "set-content": "write", sc: "write", "out-file": "write", "add-content": "write", ac: "write",
};

const KILL_VERBS = new Set(["stop-process", "spps", "taskkill", "tskill", "pkill", "killall", "kill"]);
const LOOP_VERBS = new Set(["foreach-object", "%", "foreach"]);

/** POSIX `kill -0 <pid>` / `kill -s 0 <pid>` / `kill -SIGNULL <pid>` is a liveness probe, never a kill. */
function isPosixKillProbe(args: ShellToken[]): boolean {
  let sawSignalZero = false;
  for (let i = 0; i < args.length; i += 1) {
    const val = args[i]?.value ?? "";
    if (/^-(?:0|SIGNULL)$/i.test(val)) {
      sawSignalZero = true;
      continue;
    }
    if (/^(?:-s|--signal)$/i.test(val)) {
      const sig = args[i + 1]?.value ?? "";
      if (/^(?:0|SIGNULL)$/i.test(sig)) {
        sawSignalZero = true;
        i += 1;
        continue;
      }
      return false;
    }
    if (/^--signal=(?:0|SIGNULL)$/i.test(val)) {
      sawSignalZero = true;
      continue;
    }
    if (val.startsWith("-")) return false;
    if (!/^\d+$/.test(val)) return false;
  }
  return sawSignalZero;
}

function isKillStage(stage: string, tokens: ShellToken[]): boolean {
  if (hasKillMethod(stage)) return true;
  const effective = skipPrefixTokens(tokens);
  const head = effective[0];
  if (!head) return false;
  const verb = commandVerbOf(head.value);
  const args = effective.slice(1);
  if (verb === "kill") {
    if (isPosixKillProbe(args)) return false;
    return true;
  }
  if (KILL_VERBS.has(verb)) return true;
  if (verb === "wmic") {
    const joined = args.map((t) => t.value.toLowerCase()).join(" ");
    return /\bprocess\b/.test(joined) && /\b(?:delete|terminate)\b/.test(joined);
  }
  if (verb === "invoke-cimmethod" || verb === "icim") {
    return args.some((t) => t.value.toLowerCase() === "terminate");
  }
  if (LOOP_VERBS.has(verb)) {
    return /\b(?:stop-process|spps|taskkill|tskill|kill|pkill|killall)\b/i.test(stage);
  }
  return false;
}

const PROTECTED_PROCESS_BASES = ["electron", "electron.exe", "antifan", "antifan.exe"];

function globMatches(pattern: string, candidate: string): boolean {
  if (!/[*?]/.test(pattern)) return pattern === candidate;
  const regexBody = pattern
    .split("*")
    .map((part) => part.split("?").map((chunk) => chunk.replace(/[.+^${}()|[\]\\]/g, "\\$&")).join("."))
    .join(".*");
  return new RegExp(`^${regexBody}$`, "i").test(candidate);
}

function isProtectedProcessTarget(rawToken: string): boolean {
  const cleaned = unquote(rawToken).trim().toLowerCase();
  if (!cleaned) return false;
  const base = (cleaned.replace(/\\/g, "/").split("/").pop() ?? cleaned).replace(/,+$/, "");
  if (!base) return false;
  if (PROTECTED_PROCESS_BASES.includes(base)) return true;
  if (/[*?]/.test(base) && PROTECTED_PROCESS_BASES.some((name) => globMatches(base, name))) return true;
  return false;
}

/** Matches direct references inside a subexpression, filter, or upstream stage to AntiFan / electron / daemon-host. */
function stageReferencesProtectedTarget(stageText: string, protectedPids: Set<number>): string | null {
  const rawAndUnquoted = [stageText, unquote(stageText)];
  for (const view of rawAndUnquoted) {
    if (/\belectron(?:\.exe)?\b/i.test(view)) return "electron.exe";
    if (/\bantifan(?:\.exe)?\b/i.test(view)) return "antifan.exe";
    if (/\bdaemon-(?:entry|host)\b/i.test(view)) return "daemon-host";
    if (/\bbridge(?:-dev)?\.json\b/i.test(view)) return "bridge.json";
    if (/\bdaemon(?:-handshake)?\.json\b/i.test(view)) return "daemon.json";
    if (/(?:LocalPort\s*=?\s*20130\b|:20130\b)/i.test(view)) return "bridge port 20130";
    for (const pid of protectedPids) {
      const pidRe = new RegExp(`(?<![\\d.])${pid}(?![\\d.])`);
      if (pidRe.test(view)) return `PID ${pid}`;
    }
  }
  return null;
}

/** Extracts candidate process names and numeric PIDs from a kill stage. */
function findDirectKillTarget(stage: string, tokens: ShellToken[], protectedPids: Set<number>): string | null {
  const effective = skipPrefixTokens(tokens);
  const verb = commandVerbOf(effective[0]?.value ?? "");
  const args = effective.slice(1);

  // Check subexpressions like `Stop-Process -Id (Get-Process electron).Id` or `(Get-Process electron).Kill()`
  const subMatches = stage.match(/\([^)]*\)/g) ?? [];
  for (const sub of subMatches) {
    const hit = stageReferencesProtectedTarget(sub, protectedPids);
    if (hit !== null) return hit;
  }

  // Filter / CIM / WMIC expressions in the kill stage
  if (/IMAGENAME\s+eq\s+/i.test(stage) || /Name\s*=\s*['"]?electron/i.test(stage)) {
    const hit = stageReferencesProtectedTarget(stage, protectedPids);
    if (hit !== null) return hit;
  }

  const pidNumbers: number[] = [];
  const nameTokens: string[] = [];

  const collectPidParts = (val: string): void => {
    for (const part of val.replace(/^@\(/, "").replace(/\)$/, "").split(/[,\s]+/)) {
      const trimmed = part.trim();
      if (/^\d+$/.test(trimmed)) pidNumbers.push(Number(trimmed));
    }
  };

  if (verb === "taskkill") {
    for (let i = 0; i < args.length; i += 1) {
      const val = args[i]?.value ?? "";
      if (/^[/\-]pid$/i.test(val)) {
        collectPidParts(args[i + 1]?.value ?? "");
        i += 1;
      } else if (/^[/\-]pid[:=](.+)$/i.test(val)) {
        collectPidParts(val.replace(/^[/\-]pid[:=]/i, ""));
      } else if (/^[/\-]im$/i.test(val)) {
        nameTokens.push(args[i + 1]?.value ?? "");
        i += 1;
      } else if (/^[/\-]im[:=](.+)$/i.test(val)) {
        nameTokens.push(val.replace(/^[/\-]im[:=]/i, ""));
      } else if (/^[/\-]fi$/i.test(val)) {
        const filterText = args[i + 1]?.value ?? "";
        const pidEq = /\bPID\s+eq\s+(\d+)\b/i.exec(filterText);
        if (pidEq?.[1]) pidNumbers.push(Number(pidEq[1]));
        const imEq = /\bIMAGENAME\s+eq\s+([^\s"']+)/i.exec(filterText);
        if (imEq?.[1]) nameTokens.push(imEq[1]);
        i += 1;
      }
    }
  } else if (verb === "stop-process" || verb === "spps") {
    let expectKind: "id" | "name" | null = null;
    for (let i = 0; i < args.length; i += 1) {
      const val = args[i]?.value ?? "";
      if (expectKind === "id") {
        collectPidParts(val);
        if (!val.trim().endsWith(",")) expectKind = null;
        continue;
      }
      if (expectKind === "name") {
        nameTokens.push(val);
        if (!val.trim().endsWith(",")) expectKind = null;
        continue;
      }
      if (/^-(?:id)$/i.test(val)) {
        expectKind = "id";
        continue;
      }
      if (/^-(?:id)[:=](.+)$/i.test(val)) {
        collectPidParts(val.replace(/^-(?:id)[:=]/i, ""));
        continue;
      }
      if (/^-(?:name|processname)$/i.test(val)) {
        expectKind = "name";
        continue;
      }
      if (/^-(?:name|processname)[:=](.+)$/i.test(val)) {
        nameTokens.push(val.replace(/^-(?:name|processname)[:=]/i, ""));
        continue;
      }
      if (val.startsWith("-")) continue;
      if (/^[\d,]+$/.test(val)) collectPidParts(val);
      else nameTokens.push(val);
    }
  } else if (verb === "kill") {
    let skipNext = false;
    for (const arg of args) {
      const val = arg.value;
      if (skipNext) {
        skipNext = false;
        continue;
      }
      if (/^-(?:name|processname)$/i.test(val)) {
        skipNext = false;
        continue;
      }
      if (/^(?:-s|--signal)$/i.test(val)) {
        skipNext = true;
        continue;
      }
      if (val.startsWith("-")) continue;
      if (/^\d+$/.test(val)) pidNumbers.push(Number(val));
      else nameTokens.push(val);
    }
  } else if (verb === "pkill" || verb === "killall" || verb === "tskill") {
    let skipNext = false;
    for (const arg of args) {
      const val = arg.value;
      if (skipNext) {
        skipNext = false;
        continue;
      }
      if (/^-(?:u|U|g|G|t|P|s|--signal)$/i.test(val)) {
        skipNext = true;
        continue;
      }
      if (val.startsWith("-")) continue;
      if (/^\d+$/.test(val)) pidNumbers.push(Number(val));
      else nameTokens.push(val);
    }
  } else if (verb === "wmic" || verb === "invoke-cimmethod" || verb === "icim") {
    const pidMatch = /\bProcessId\s*=\s*(\d+)\b/i.exec(stage);
    if (pidMatch?.[1]) pidNumbers.push(Number(pidMatch[1]));
    const nameMatch = /\bName\s*=\s*['"]?([^\s'"]+)/i.exec(stage);
    if (nameMatch?.[1]) nameTokens.push(nameMatch[1]);
  }

  // Also detect `GetProcessById(15936).Kill()`
  for (const m of stage.matchAll(/GetProcessById\s*\(\s*(\d+)\s*\)/gi)) {
    if (m[1]) pidNumbers.push(Number(m[1]));
  }

  for (const name of nameTokens) {
    if (isProtectedProcessTarget(name)) return unquote(name);
  }
  for (const pid of pidNumbers) {
    if (protectedPids.has(pid)) return `PID ${pid}`;
  }
  return null;
}

function killStageUsesDynamicTarget(stage: string, tokens: ShellToken[]): boolean {
  const effective = skipPrefixTokens(tokens);
  const args = effective.slice(1).map((t) => t.raw).join(" ");
  if (/\$[A-Za-z_]\w*|%[A-Za-z_]\w*%|\$\{[^}]+\}/.test(args)) return true;
  if (LOOP_VERBS.has(commandVerbOf(effective[0]?.value ?? "")) && /\$_|\$PSItem/i.test(stage)) return true;
  return false;
}

function decodePsEncodedCommand(b64: string): string | null {
  try {
    const clean = stripOuterQuotes(b64).trim();
    if (!/^[A-Za-z0-9+/=]{8,}$/.test(clean)) return null;
    const decoded = Buffer.from(clean, "base64").toString("utf16le").replace(/\0+$/, "");
    if (!decoded || !/[\x20-\x7e]/.test(decoded)) return null;
    return decoded;
  } catch {
    return null;
  }
}

/** Extracts nested shell command text or Start-Process launch command from a stage. */
function extractNestedShellCommands(tokens: ShellToken[]): { bash: string[]; evalCode: string[]; outerRawWithoutPayload: string; consumed: boolean } {
  const bash: string[] = [];
  const evalCode: string[] = [];
  const effective = skipPrefixTokens(tokens);
  const head = effective[0];
  if (!head) return { bash, evalCode, outerRawWithoutPayload: "", consumed: false };
  const verb = commandVerbOf(head.value);
  const args = effective.slice(1);
  let consumed = false;
  let outerTokens: ShellToken[] = [];

  if (verb === "iex" || verb === "invoke-expression") {
    const payload = args.filter((arg) => !/^-command$/i.test(arg.value)).map((arg) => arg.value).join(" ");
    if (payload) {
      bash.push(payload);
      outerTokens = [head];
      consumed = true;
    }
  } else if (verb === "powershell" || verb === "pwsh") {
    for (let i = 0; i < args.length; i += 1) {
      const val = args[i]?.value.toLowerCase() ?? "";
      if (val === "-command" || val === "-c") {
        const rest = args.slice(i + 1);
        if (rest.length === 1 && rest[0]) bash.push(rest[0].value);
        else if (rest.length > 1) bash.push(rest.map((t) => t.raw).join(" "));
        outerTokens = [head, ...args.slice(0, i + 1)];
        consumed = rest.length > 0;
        break;
      }
      if (val === "-encodedcommand" || val === "-enc" || val === "-ec") {
        const next = args[i + 1]?.value;
        if (next) {
          const decoded = decodePsEncodedCommand(next);
          if (decoded) {
            bash.push(decoded);
            outerTokens = [head, ...args.slice(0, i + 1)];
            consumed = true;
          }
        }
        break;
      }
    }
  } else if (verb === "bash" || verb === "sh" || verb === "zsh" || verb === "dash") {
    for (let i = 0; i < args.length; i += 1) {
      const val = args[i]?.value ?? "";
      if (/^-[a-z]*c$/i.test(val)) {
        const payload = args[i + 1]?.value;
        if (payload) {
          bash.push(payload);
          outerTokens = [head, ...args.slice(0, i + 1), ...args.slice(i + 2)];
          consumed = true;
        }
        break;
      }
    }
  } else if (verb === "cmd") {
    for (let i = 0; i < args.length; i += 1) {
      const val = args[i]?.value.toLowerCase() ?? "";
      if (val === "/c" || val === "/k") {
        const rest = args.slice(i + 1);
        if (rest.length === 1 && rest[0]) bash.push(rest[0].value);
        else if (rest.length > 1) bash.push(rest.map((t) => t.raw).join(" "));
        outerTokens = [head, ...args.slice(0, i + 1)];
        consumed = rest.length > 0;
        break;
      }
    }
  } else if (verb === "start-process" || verb === "saps" || verb === "start") {
    let filePath = "";
    let argList = "";
    for (let i = 0; i < args.length; i += 1) {
      const val = args[i]?.value.toLowerCase() ?? "";
      if (val === "-filepath" && args[i + 1]) {
        // Raw token: the tokenizer eats backslashes inside double quotes, so `-FilePath "E:\...\electron.exe"`
        // arrived as `E:WorkappsAntiFan...` and the in-tree launch check never matched it.
        filePath = stripOuterQuotes(args[i + 1]!.raw);
        i += 1;
      } else if ((val === "-argumentlist" || val === "-args") && args[i + 1]) {
        const rawList = args[i + 1]!.raw;
        // Flatten PowerShell `@('.', '--antifan-quit-request')` or `"-File scripts/antifan-restart.ps1"`
        const stripped = rawList.replace(/^@\(/, "").replace(/\)$/, "");
        argList = stripped
          .split(",")
          .map((part) => stripOuterQuotes(part.trim()))
          .filter(Boolean)
          .join(" ");
        i += 1;
      } else if (!val.startsWith("-")) {
        // `Start-Process "<exe>" "<app dir>"`: the second positional argument names the tree, so dropping it made
        // the positional form a launch the policy never inspected. Raw tokens keep the backslashes.
        const part = stripOuterQuotes(args[i]!.raw);
        if (!filePath) filePath = part;
        else argList = [argList, part].filter(Boolean).join(" ");
      }
    }
    if (filePath || argList) {
      // Re-quote each part: the tokenizer eats backslashes inside double quotes, so a raw Windows path pushed
      // unquoted came out as `E:WorkappsAntiFan...` and the launch check below never matched it.
      const quotePart = (part: string): string => (/[\s]/.test(part) && !/^["']/.test(part) ? `"${part}"` : part);
      bash.push([quotePart(filePath), argList].filter(Boolean).join(" "));
      outerTokens = [head];
      consumed = true;
    }
  } else if (verb === "node" || verb === "bun") {
    const isTestRunner = args.some((t) => t.value === "--test");
    if (!isTestRunner) {
      for (let i = 0; i < args.length; i += 1) {
        const val = args[i]?.value ?? "";
        if (val === "-e" || val === "--eval" || val === "-p" || val === "--print") {
          const code = args[i + 1]?.value;
          if (code) {
            evalCode.push(code);
            outerTokens = [head, ...args.slice(0, i + 1), ...args.slice(i + 2)];
            consumed = true;
          }
          break;
        }
      }
    }
  } else if (verb === "python" || verb === "python3" || verb === "py") {
    for (let i = 0; i < args.length; i += 1) {
      const val = args[i]?.value ?? "";
      if (val === "-c") {
        const code = args[i + 1]?.value;
        if (code) {
          evalCode.push(code);
          outerTokens = [head, ...args.slice(0, i + 1), ...args.slice(i + 2)];
          consumed = true;
        }
        break;
      }
    }
  }
  return {
    bash,
    evalCode,
    outerRawWithoutPayload: outerTokens.map((t) => t.raw).join(" "),
    consumed,
  };
}

/**
 * Evaluates a shell command line (`bash` / PowerShell) against the AntiFan app restart/kill policy.
 */
export function planAppRestartBash(
  command: string,
  protectedPids: ProtectedPids = { mainPids: [], daemonPids: [] },
  depth = 0,
  approval: AppRestartApproval | null = null,
): AppRestartPlan {
  if (typeof command !== "string" || command.trim().length === 0) return ALLOW_PLAN;
  const pidSet = protectedPidSetOf(protectedPids);
  const masked = withoutCommitMessages(command);
  const expansions: string[] = [];
  const statements = splitSequentialStatements(masked, expansions);
  for (const expression of expansions) {
    const plan = planAppRestartBash(expression, protectedPids, depth + 1, approval);
    if (plan.decision !== "allow" || plan.code) return plan;
  }
  // Track literal values only within this command. Do not execute or read files
  // to decide whether a string is data or an interpreter's source code.
  let literals: Map<string, string> | undefined;
  let scripts: Map<string, string> | undefined;

  const priorStatementRefs: Array<string | null> = [];

  for (let sIdx = 0; sIdx < statements.length; sIdx += 1) {
    const stmt = statements[sIdx] ?? "";
    const stages = splitPipelineStages(stmt);
    let pipedText: string | undefined;

    for (let k = 0; k < stages.length; k += 1) {
      const stage = stages[k] ?? "";
      const tokens = tokenizeStage(stage);
      if (literals) {
        for (const token of tokens) {
          if (!token.raw.startsWith("$")) continue;
          const value = literals.get(token.raw.toLowerCase());
          if (value !== undefined) {
            token.value = value;
            token.quoted = true;
          }
        }
      }
      const assignment = /^(\$\w+)\s*=\s*([\s\S]+)$/.exec(stage);
      if (assignment?.[1] && assignment[2]) {
        const key = assignment[1].toLowerCase();
        const rhs = tokenizeStage(assignment[2]);
        if (rhs.length === 1 && rhs[0]?.quoted && !rhs[0].unclosedQuote) {
          (literals ??= new Map<string, string>()).set(key, rhs[0].value);
        } else {
          literals?.delete(key);
        }
      }
      const effective = skipPrefixTokens(tokens);
      const verb = commandVerbOf(effective[0]?.value ?? "");
      const dataOnly = isDataOnlyStage(stage, tokens);

      // 1. Check command substitutions inside non-search stages (`echo "$(./scripts/antifan-restart.ps1)"`).
      if (depth < 2 && !SEARCH_VERBS.has(verb) && verb !== "git") {
        for (const sub of extractCommandSubstitutions(stage)) {
          const subPlan = planAppRestartBash(sub, protectedPids, depth + 1, approval);
          if (subPlan.decision !== "allow" || subPlan.code) return subPlan;
        }
      }

      // 2. Literal data can become code at a downstream interpreter, including
      // `@'...'@ | node -`, `$code | iex` and writing then running a script.
      if (depth < 2) {
        const target = PIPELINE_TARGET[verb];
        let source = pipedText;
        let directScript = false;
        if (scripts && (target === "shell" || target === "eval" || effective[0]?.value.match(/\.(?:ps1|sh|cmd|bat)$/i))) {
          for (const token of effective) {
            const saved = scripts.get(path.win32.normalize(token.value).toLowerCase());
            if (saved !== undefined) {
              source = saved;
              directScript = token === effective[0];
              break;
            }
          }
        }
        if (source && (target === "shell" || target === "eval" || directScript)) {
          const plan = target === "eval"
            ? planAppRestartEval(source, protectedPids, depth + 1, approval)
            : planAppRestartBash(source, protectedPids, depth + 1, approval);
          if (plan.decision !== "allow" || plan.code) return plan;
        }
        if (target === "write") {
          const file = effective.find((token) => /\.(?:[cm]?js|py|ps1|sh|cmd|bat)$/i.test(token.value));
          const body = pipedText ?? effective.find((token) => token.quoted && token !== file)?.value;
          if (file && body) {
            const key = path.win32.normalize(file.value).toLowerCase();
            (scripts ??= new Map<string, string>()).set(key, body);
          }
        }
        if (k + 1 < stages.length) {
          if (effective.length === 1 && effective[0]?.quoted) {
            pipedText = effective[0].value;
          } else if (dataOnly && (verb === "echo" || verb === "write-output" || verb === "printf")) {
            pipedText = effective.slice(1).map((t) => t.value).join(" ");
          }
        }
      }

      // 3. Unwrap nested shells (`powershell -Command`, `bash -c`, `cmd /c`, `Start-Process`, `node -e`, `python -c`).
      if (depth < 2 && !dataOnly) {
        const nested = extractNestedShellCommands(tokens);
        for (const subBash of nested.bash) {
          const subPlan = planAppRestartBash(subBash, protectedPids, depth + 1, approval);
          if (subPlan.decision !== "allow" || subPlan.code) return subPlan;
        }
        for (const subEval of nested.evalCode) {
          const evalPlan = planAppRestartEval(subEval, protectedPids, depth + 1, approval);
          if (evalPlan.decision !== "allow" || evalPlan.code) return evalPlan;
        }
        if (nested.consumed) {
          const outerText = nested.outerRawWithoutPayload;
          if ([outerText, unquote(outerText)].some((view) => QUIT_FLAG_RE.test(view))) {
            return blockOrApprove(approval, "quit", {}, stage, "gửi cờ quit app AntiFan (--antifan-quit-request / --antifan-force-quit-request)", command);
          }
          continue;
        }
      }

      if (dataOnly) continue;

      // 4. Group B: `--antifan-quit-request` / `--antifan-force-quit-request` (always blocked, even with -DryRun).
      const quitCandidate = [stage, unquote(stage)].find((view) => QUIT_FLAG_RE.test(view));
      if (quitCandidate !== undefined) {
        return blockOrApprove(approval, "quit", {}, stage, "gửi cờ quit app AntiFan (--antifan-quit-request / --antifan-force-quit-request)", command);
      }

      // 5. Controlled restarts via `scripts/antifan-restart*.ps1` are allowed (script enforces safe quit + WinSta0 launch).
      // 6. Group D: launching the live app; from an agent shell it would run on a hidden desktop.
      const launch = detectLiveAppLaunch(stage, tokens);
      if (launch !== undefined && launch !== null) {
        return blockOrApprove(
          approval,
          "launch",
          { text: stage },
          stage,
          `mở app AntiFan (${launch}) từ phiên agent: app sẽ chạy trên desktop ẩn của sandbox, chủ không thấy`,
          command,
        );
      }

      // 7. Group C: kill/stop commands targeting electron.exe, antifan.exe, or live main/daemon PIDs.
      if (isKillStage(stage, tokens)) {
        const direct = findDirectKillTarget(stage, tokens, pidSet);
        if (direct !== null) {
          return approveKillOnly(approval, direct, stage, command) ?? blockPlan(stage, `dừng/kill tiến trình được bảo vệ (${direct})`);
        }
        if (k > 0) {
          for (let prevStage = 0; prevStage < k; prevStage += 1) {
            const upstreamHit = stageReferencesProtectedTarget(stages[prevStage] ?? "", pidSet);
            if (upstreamHit !== null) {
              return blockPlan(stmt, `pipeline kill nhắm tới ${upstreamHit}`);
            }
          }
        }
        if (killStageUsesDynamicTarget(stage, tokens)) {
          for (const prevRef of priorStatementRefs) {
            if (prevRef !== null) {
              return blockPlan(stmt, `lệnh kill dùng biến liên quan tới ${prevRef}`);
            }
          }
        }
      }
    }

    priorStatementRefs.push(stageReferencesProtectedTarget(stmt, pidSet));
  }

  return ALLOW_PLAN;
}

const EVAL_SUBPROCESS_RE =
  /subprocess|os\.(?:system|popen|exec|spawn)|child_process|Bun\.(?:\$|spawn)|Deno\.(?:run|Command)|shelljs|\$`|\bspawn\w*\s*\(|(?<![.\w$])exec\w*\s*\(|\.exec(?:Sync|File|FileSync|a)\s*\(|(?<![\w.$])sh\s*(?:\(|`)|\.bash\s*\(|\[\s*["']bash["']\s*\]\s*\(|(?:^|\n)\s*[!%]/;

function extractBalancedCallArgs(code: string, openParenIdx: number): string {
  let depth = 1;
  let quote: '"' | "'" | "`" | null = null;
  let i = openParenIdx + 1;
  while (i < code.length && depth > 0) {
    const ch = code.charAt(i);
    if (quote !== null) {
      if (ch === "\\" && quote !== "'") {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      i += 1;
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") depth -= 1;
    i += 1;
  }
  return depth === 0 ? code.slice(openParenIdx + 1, i - 1) : code.slice(openParenIdx + 1);
}

function collectStringLiterals(snippet: string): string[] {
  const literals: string[] = [];
  const re = /"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|`((?:[^`\\]|\\.)*)`/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(snippet)) !== null) {
    const val = match[1] ?? match[2] ?? match[3] ?? "";
    if (val.length > 0) literals.push(val);
  }
  return literals;
}

function extractBalancedBrackets(text: string): string {
  let depth = 0;
  let quote: '"' | "'" | "`" | null = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charAt(i);
    if (quote !== null) {
      if (ch === "\\" && quote !== "'") {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "[") depth += 1;
    else if (ch === "]") {
      depth -= 1;
      if (depth === 0) return text.slice(0, i + 1);
    }
  }
  return text;
}

function formatEvalSinkCommand(argsText: string, strVars: Map<string, string>): string | null {
  const trimmed = argsText.trim();
  if (/^[A-Za-z_]\w*$/.test(trimmed)) {
    return strVars.get(trimmed) ?? null;
  }
  const quoteArg = (lit: string): string =>
    /[\s"'`;|&$(){}]/.test(lit) ? `"${lit.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"` : lit;

  const cmdProp = /(?:^|[,{\s])["']?command["']?\s*[:=]\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|`((?:[^`\\]|\\.)*)`)/i.exec(trimmed);
  if (cmdProp) {
    return cmdProp[1] ?? cmdProp[2] ?? cmdProp[3] ?? null;
  }
  if (trimmed.startsWith("[")) {
    const argvLiterals = collectStringLiterals(extractBalancedBrackets(trimmed));
    return argvLiterals.length > 0 ? argvLiterals.map(quoteArg).join(" ") : null;
  }
  const bracketAt = trimmed.indexOf("[");
  if (bracketAt > 0) {
    const headLiterals = collectStringLiterals(trimmed.slice(0, bracketAt));
    const argvLiterals = collectStringLiterals(extractBalancedBrackets(trimmed.slice(bracketAt)));
    const all = [...headLiterals, ...argvLiterals];
    if (all.length > 0) return all.map(quoteArg).join(" ");
  }
  const literals = collectStringLiterals(argsText);
  if (literals.length === 0) return null;
  return literals[0] ?? null;
}

/**
 * Evaluates an `eval` cell (`js` or `python`) or inline script (`node -e` / `python -c`).
 */
export function planAppRestartEval(
  code: string,
  protectedPids: ProtectedPids = { mainPids: [], daemonPids: [] },
  depth = 0,
  approval: AppRestartApproval | null = null,
): AppRestartPlan {
  if (typeof code !== "string" || code.trim().length === 0) return ALLOW_PLAN;
  const pidSet = protectedPidSetOf(protectedPids);

  // Track simple integer assignments (`const pid = 15936`, `pid = 14644`) and string vars (`cmd = "..."`)
  const numVars = new Map<string, number>();
  const strVars = new Map<string, string>();
  for (const m of code.matchAll(/(?:^|[;\n])\s*(?:(?:const|let|var)\s+)?([A-Za-z_]\w*)\s*=\s*(\d+)\b/g)) {
    if (m[1] && m[2]) numVars.set(m[1], Number(m[2]));
  }
  for (const m of code.matchAll(/(?:^|[;\n])\s*(?:(?:const|let|var)\s+)?([A-Za-z_]\w*)\s*=\s*(?:"([^"\n]*)"|'([^'\n]*)')/g)) {
    const val = m[2] ?? m[3];
    if (m[1] && val) strVars.set(m[1], val);
  }

  // 1. Direct `process.kill(pid[, sig])` or `os.kill(pid, sig)`
  for (const m of code.matchAll(/\b(?:process|os)\s*\.\s*kill\s*\(/g)) {
    const openIdx = (m.index ?? 0) + m[0].length - 1;
    const rawArgs = extractBalancedCallArgs(code, openIdx);
    const parts = rawArgs.split(",").map((s) => s.trim()).filter(Boolean);
    const pidArg = parts[0] ?? "";
    const sigArg = parts[1];
    // Signal 0 is a liveness probe, never a kill.
    if (sigArg === "0") continue;
    let resolvedPid: number | null = null;
    if (/^\d+$/.test(pidArg)) resolvedPid = Number(pidArg);
    else if (numVars.has(pidArg)) resolvedPid = numVars.get(pidArg) ?? null;

    if (resolvedPid !== null && pidSet.has(resolvedPid)) {
      return blockPlan(m[0] + rawArgs + ")", `kill trực tiếp PID được bảo vệ (${resolvedPid})`);
    }
    if (resolvedPid === null && stageReferencesProtectedTarget(code, pidSet) !== null) {
      return blockPlan(m[0] + rawArgs + ")", "kill động khi code tham chiếu tới AntiFan / daemon-host");
    }
  }

  if (!EVAL_SUBPROCESS_RE.test(code)) return ALLOW_PLAN;

  const candidates: string[] = [];

  // IPython bang/magic lines (`!taskkill ...`)
  for (const m of code.matchAll(/(?:^|\n)\s*[!%]([^\n]+)/g)) {
    if (m[1]) candidates.push(m[1].trim());
  }
  // Tagged template literals (`Bun.$`...``, `sh`...``)
  for (const m of code.matchAll(/(?:Bun\s*\.\s*\$|(?<![\w.$])sh)\s*`([^`]+)`/g)) {
    if (m[1]) candidates.push(m[1]);
  }
  // Process-spawning function calls
  const callSinkRe =
    /\b(?:os\s*\.\s*(?:system|popen|exec\w*|spawn\w*)|subprocess\s*\.\s*(?:run|call|check_call|check_output|Popen|getoutput|getstatusoutput)|Bun\s*\.\s*spawn(?:Sync)?|Deno\s*\.\s*(?:run|Command)|execFileSync|execFile|execSync|exec|spawnSync|spawn|sh|tool\s*\.\s*bash)\s*\(/g;
  for (const m of code.matchAll(callSinkRe)) {
    const openIdx = (m.index ?? 0) + m[0].length - 1;
    const argsText = extractBalancedCallArgs(code, openIdx);
    const cmd = formatEvalSinkCommand(argsText, strVars);
    if (cmd !== null) candidates.push(cmd);
  }

  for (const cmd of candidates) {
    const plan = planAppRestartBash(cmd, protectedPids, depth + 1, approval);
    if (plan.decision !== "allow" || plan.code) return plan;
  }

  return ALLOW_PLAN;
}

/**
 * Top-level policy entrypoint for OMP `tool_call` hooks (`bash` and `eval`).
 */
export function planAppRestartToolCall(
  tool: unknown,
  input: Record<string, unknown> | undefined,
  protectedPids: ProtectedPids = { mainPids: [], daemonPids: [] },
  approval: AppRestartApproval | null = null,
): AppRestartPlan {
  try {
    const name = typeof tool === "string" ? tool.trim().toLowerCase() : "";
    if (name === "bash") {
      const cmd = typeof input?.command === "string" ? input.command : "";
      return planAppRestartBash(cmd, protectedPids, 0, approval);
    }
    if (name === "eval") {
      const code = typeof input?.code === "string" ? input.code : "";
      return planAppRestartEval(code, protectedPids, 0, approval);
    }
    return ALLOW_PLAN;
  } catch {
    return ALLOW_PLAN;
  }
}
