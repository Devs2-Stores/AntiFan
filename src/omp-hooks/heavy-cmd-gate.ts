/**
 * Heavy command concurrency gate (`<= 2` concurrent heavy `tsc` / test runs).
 *
 * Pure ESM (zero CJS/native imports) so `scripts/install-omp-hooks.mjs` bundles it
 * alongside `spawn-ram-gate.ts`. Uses atomic `O_CREAT|O_EXCL` (`wx`) slot files in
 * `<dataRoot>/runtime/heavy-cmd-gate/` (separate from `runtime/tsc-gate/` to avoid
 * nested AB-BA deadlock when a gated `npm run compile` invokes `scripts/tsc-gate.mjs`).
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const HEAVY_CMD_GATE_CODES = {
  CONCURRENCY_LIMIT: "REFUSED_HEAVY_CMD_CONCURRENCY",
} as const;

export const DEFAULT_HEAVY_CMD_SLOTS = 2;
export const MAX_HEAVY_CMD_SLOTS = 16;
export const DEFAULT_HEAVY_CMD_TTL_MS = 30 * 60_000;
export const PARTIAL_WRITE_GRACE_MS = 5_000;
export const DEFAULT_HEAVY_CMD_POLL_MS = 500;
export const MAX_HEAVY_CMD_WAIT_MS = 25_000;

export const ENV_HEAVY_CMD_SLOTS = "ANTIFAN_HEAVY_CMD_SLOTS";
export const ENV_HEAVY_CMD_WAIT_MS = "ANTIFAN_HEAVY_CMD_WAIT_MS";
export const ENV_HEAVY_CMD_POLL_MS = "ANTIFAN_HEAVY_CMD_POLL_MS";
export const ENV_HEAVY_CMD_TTL_MS = "ANTIFAN_HEAVY_CMD_TTL_MS";
export const ENV_HEAVY_CMD_DIR = "ANTIFAN_HEAVY_CMD_DIR";
export const ENV_HEAVY_CMD_GATE = "ANTIFAN_HEAVY_CMD_GATE";

export const HEAVY_CMD_TOOLS: ReadonlySet<string> = new Set(["bash", "run_command", "eval"]);

export type HeavyCommandKind = "tsc" | "test";

export interface HeavyCommandMatch {
  kind: HeavyCommandKind;
  label: string;
  stage: string;
}

export interface HeavySlotRecord {
  pid: number;
  startedAt: string;
  startedAtMs: number;
  cmd: string;
  cwd: string;
  kind: HeavyCommandKind;
  token: string;
}

export interface HeavySlotLease {
  slotIndex: number;
  file: string;
  token: string;
  record: HeavySlotRecord;
}

export interface HeavySlotHolder {
  slotIndex: number;
  file: string;
  pid: number | null;
  kind: string;
  cmd: string;
  startedAt: string;
  alive: boolean;
  stale: boolean;
}

export interface HeavySlotOptions {
  env?: NodeJS.ProcessEnv;
  slotDir?: string;
  maxSlots?: number;
  staleTtlMs?: number;
  waitMs?: number;
  pollMs?: number;
  pid?: number;
  cwd?: string;
  cmd?: string;
  kind?: HeavyCommandKind;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  isPidAlive?: (pid: number) => boolean;
}

export interface HeavyCommandGateEvent {
  toolName?: unknown;
  name?: unknown;
  toolCallId?: unknown;
  input?: unknown;
  args?: unknown;
}

export interface HeavyCommandGateDecision {
  block: true;
  reason: string;
}

export interface EvaluateHeavyCommandGateOptions extends HeavySlotOptions {
  ctx?: unknown;
  registry?: HeavySlotRegistry;
}

interface ShellToken {
  raw: string;
  value: string;
  quoted: boolean;
}

const LIGHT_WRAPPER_VERBS = new Set(["env", "time", "command", "nohup", "nice", "sudo"]);

const READ_DATA_VERBS = new Set([
  "rg",
  "ripgrep",
  "grep",
  "egrep",
  "fgrep",
  "findstr",
  "select-string",
  "sls",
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
  "which",
  "get-command",
  "gcm",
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
  "set-location",
  "cd",
  "push-location",
  "pushd",
  "pop-location",
  "popd",
  "pwd",
  "export",
  "set-item",
  "true",
  "false",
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

const LIGHT_INFO_FLAGS = new Set([
  "-v",
  "--version",
  "-h",
  "--help",
  "-?",
  "/?",
  "--showconfig",
  "--init",
  "--listfilesonly",
]);

const HEAVY_NPM_TSC_SCRIPTS = new Set(["compile", "rebuild", "build:site-clone"]);
const HEAVY_NPM_SCRIPT_RE =
  /^(?:compile|rebuild|typecheck(?::.+)?|build:site-clone|verify(?::.+)?|test(?::.+)?|smoke(?::.+)?|benchmark(?::.+)?|certify(?::.+)?|soak(?::.+)?|package)$/i;

const PKG_LEADING_VALUE_FLAGS = new Set([
  "--prefix",
  "--cwd",
  "--dir",
  "--filter",
  "--workspace",
  "--userconfig",
  "--cache",
  "--registry",
  "--loglevel",
  "--config",
  "-C",
  "-F",
]);

const STANDALONE_TEST_RUNNERS = new Set(["vitest", "jest", "mocha", "ava", "pytest"]);

const NODE_VALUE_FLAGS = new Set([
  "-r",
  "--require",
  "--import",
  "--loader",
  "--experimental-loader",
  "-C",
  "--conditions",
  "--env-file",
  "--input-type",
  "--title",
  "--diagnostic-dir",
  "--heapsnapshot-signal",
  "--inspect",
  "--inspect-brk",
]);

const EVAL_SUBPROCESS_RE =
  /\b(?:os\s*\.\s*(?:system|popen|exec\w*|spawn\w*)|subprocess\s*\.\s*(?:run|call|check_call|check_output|Popen|getoutput|getstatusoutput)|Bun\s*\.\s*(?:spawn(?:Sync)?|\$)|Deno\s*\.\s*(?:run|Command)|execFileSync|execFile|execSync|exec|spawnSync|spawn|fork)\b/;

function resolveDataRoot(env: NodeJS.ProcessEnv): string {
  const fromEnv = typeof env.ANTIFAN_DATA_ROOT === "string" ? env.ANTIFAN_DATA_ROOT.trim() : "";
  if (fromEnv) return path.resolve(fromEnv);
  if (process.platform === "win32") return "E:\\Work\\.antifan-data";
  return path.join(os.homedir(), ".antifan-data");
}

export function resolveHeavySlotDir(env: NodeJS.ProcessEnv = process.env, explicitDir?: string): string {
  if (typeof explicitDir === "string" && explicitDir.trim()) return path.resolve(explicitDir.trim());
  const fromEnv = typeof env[ENV_HEAVY_CMD_DIR] === "string" ? env[ENV_HEAVY_CMD_DIR].trim() : "";
  if (fromEnv) return path.resolve(fromEnv);
  return path.join(resolveDataRoot(env), "runtime", "heavy-cmd-gate");
}

export function resolveMaxHeavySlots(env: NodeJS.ProcessEnv = process.env, explicitSlots?: number): number {
  if (typeof explicitSlots === "number" && Number.isInteger(explicitSlots) && explicitSlots >= 1) {
    return Math.min(MAX_HEAVY_CMD_SLOTS, explicitSlots);
  }
  const raw = env[ENV_HEAVY_CMD_SLOTS];
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Number.parseInt(raw.trim(), 10);
    if (Number.isInteger(parsed) && parsed >= 1) {
      return Math.min(MAX_HEAVY_CMD_SLOTS, parsed);
    }
  }
  return DEFAULT_HEAVY_CMD_SLOTS;
}

function resolveStaleTtlMs(env: NodeJS.ProcessEnv, explicitTtlMs?: number): number {
  if (typeof explicitTtlMs === "number" && Number.isFinite(explicitTtlMs) && explicitTtlMs >= 50) {
    return Math.floor(explicitTtlMs);
  }
  const raw = env[ENV_HEAVY_CMD_TTL_MS];
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Number(raw.trim());
    if (Number.isFinite(parsed) && parsed >= 50) return Math.floor(parsed);
  }
  return DEFAULT_HEAVY_CMD_TTL_MS;
}

function resolveHeavyWaitMs(env: NodeJS.ProcessEnv, explicitWaitMs?: number): number {
  if (typeof explicitWaitMs === "number" && Number.isFinite(explicitWaitMs)) {
    return Math.max(0, Math.min(MAX_HEAVY_CMD_WAIT_MS, Math.floor(explicitWaitMs)));
  }
  const raw = env[ENV_HEAVY_CMD_WAIT_MS];
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Number(raw.trim());
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.min(MAX_HEAVY_CMD_WAIT_MS, Math.floor(parsed));
    }
  }
  return 0;
}

function resolveHeavyPollMs(env: NodeJS.ProcessEnv, explicitPollMs?: number): number {
  if (typeof explicitPollMs === "number" && Number.isFinite(explicitPollMs) && explicitPollMs >= 10) {
    return Math.floor(explicitPollMs);
  }
  const raw = env[ENV_HEAVY_CMD_POLL_MS];
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Number(raw.trim());
    if (Number.isFinite(parsed) && parsed >= 10) return Math.floor(parsed);
  }
  return DEFAULT_HEAVY_CMD_POLL_MS;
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

function withoutCommitMessages(text: string): string {
  if (!/\bgit\s+(?:-\S+\s+(?:\S+\s+)?)*commit\b/i.test(text)) return text;
  return text.replace(
    /(?:^|\s)(?:-m|--message)(?:\s+|=)("(?:[^"\\]|\\.)*"|'[^']*')/g,
    (whole, payload: string) => (/\$\(|`/.test(payload) ? whole : " "),
  );
}

function isWindowsTrailingPathQuote(text: string, quoteStartIdx: number, slashIdx: number): boolean {
  if (text.charAt(slashIdx + 1) !== '"') return false;
  const afterQuote = text.charAt(slashIdx + 2);
  if (afterQuote !== "" && !/[\s;&|)]/.test(afterQuote)) return false;
  const quoteContent = text.slice(quoteStartIdx + 1, slashIdx);
  return (
    /(?:^[A-Za-z]:\\|^\\\\|^\.{1,2}\\)/.test(quoteContent) ||
    (/^[A-Za-z0-9_.:-]+\\/.test(quoteContent) && !/\s/.test(quoteContent))
  );
}

function isWindowsUnquotedPathTrailingSlash(current: string, nextCh: string): boolean {
  if (nextCh !== ";" && nextCh !== "&" && nextCh !== "|" && nextCh !== "\n" && nextCh !== "\r") {
    return false;
  }
  const lastWord = current.slice(Math.max(current.lastIndexOf(" "), current.lastIndexOf("\t")) + 1);
  if (lastWord.length === 0) return false;
  return /(?:^[A-Za-z]:\\|^\\\\|^\.{1,2}\\)/.test(lastWord) || lastWord.includes("\\");
}

function splitSequentialStatements(text: string): string[] {
  const statements: string[] = [];
  let current = "";
  let quote: '"' | "'" | "`" | null = null;
  let quoteStart = -1;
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
        if (quote === '"' && isWindowsTrailingPathQuote(text, quoteStart, i)) {
          current += ch;
          continue;
        }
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
      if (isWindowsUnquotedPathTrailingSlash(current, text.charAt(i + 1))) {
        current += ch;
        continue;
      }
      current += ch + text.charAt(i + 1);
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      quoteStart = i;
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

function splitPipelineStages(statement: string): string[] {
  const stages: string[] = [];
  let current = "";
  let quote: '"' | "'" | "`" | null = null;
  let quoteStart = -1;
  let braceDepth = 0;

  for (let i = 0; i < statement.length; i += 1) {
    const ch = statement.charAt(i);
    if (quote !== null) {
      if ((ch === "\\" || ch === "`") && quote === '"') {
        if (ch === "\\" && isWindowsTrailingPathQuote(statement, quoteStart, i)) {
          current += ch;
          continue;
        }
        current += ch + statement.charAt(i + 1);
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      current += ch;
      continue;
    }
    if (ch === "\\") {
      if (isWindowsUnquotedPathTrailingSlash(current, statement.charAt(i + 1))) {
        current += ch;
        continue;
      }
      current += ch + statement.charAt(i + 1);
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      quoteStart = i;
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
  let quote: '"' | "'" | "`" | null = null;
  let quoteStart = -1;
  let parenDepth = 0;
  let braceDepth = 0;

  const flush = (): void => {
    if (raw.length > 0) {
      tokens.push({ raw, value, quoted });
      raw = "";
      value = "";
      quoted = false;
    }
  };

  for (let i = 0; i < stage.length; i += 1) {
    const ch = stage.charAt(i);
    if (quote !== null) {
      raw += ch;
      if ((ch === "\\" && quote !== "'") || (ch === "`" && quote === '"')) {
        if (ch === "\\" && quote === '"' && isWindowsTrailingPathQuote(stage, quoteStart, i)) {
          value += ch;
          continue;
        }
        const next = stage.charAt(i + 1);
        if (next.length > 0) {
          raw += next;
          value += next;
          i += 1;
        }
        continue;
      }
      if (ch === quote) {
        quote = null;
      } else {
        value += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      quoteStart = i;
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
  flush();
  return tokens;
}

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

function skipPrefixTokens(tokens: ShellToken[]): ShellToken[] {
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i];
    if (!t) break;
    if (t.value === "&" || t.value === "call" || t.value === "exec") {
      i += 1;
      continue;
    }
    if (/^[A-Za-z_]\w*=/.test(t.raw)) {
      i += 1;
      continue;
    }
    if (LIGHT_WRAPPER_VERBS.has(t.value.toLowerCase())) {
      i += 1;
      continue;
    }
    break;
  }
  return tokens.slice(i);
}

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

function hasLightInfoFlag(args: ShellToken[], includeAll = false): boolean {
  for (const tok of args) {
    const lower = tok.value.toLowerCase();
    if (lower === "--") break;
    if (LIGHT_INFO_FLAGS.has(lower)) return true;
    if (includeAll && lower === "--all") return true;
  }
  return false;
}

function collectEvalCommands(code: string): string[] {
  const out: string[] = [];
  const strVars = new Map<string, string>();
  for (const m of code.matchAll(/(?:^|[;\n])\s*(?:(?:const|let|var)\s+)?([A-Za-z_]\w*)\s*=\s*(?:"([^"\n]*)"|'([^'\n]*)')/g)) {
    const k = m[1];
    const v = m[2] ?? m[3];
    if (k && v) strVars.set(k, v);
  }
  for (const m of code.matchAll(/(?:^|\n)\s*[!%]([^\n]+)/g)) {
    if (m[1]) out.push(m[1].trim());
  }
  for (const m of code.matchAll(/(?:Bun\s*\.\s*\$|(?<![\w.$])sh)\s*`([^`]+)`/g)) {
    if (m[1]) out.push(m[1]);
  }
  const sinkRe =
    /\b(?:os\s*\.\s*(?:system|popen|exec\w*|spawn\w*)|subprocess\s*\.\s*(?:run|call|check_call|check_output|Popen|getoutput|getstatusoutput)|Bun\s*\.\s*spawn(?:Sync)?|Deno\s*\.\s*(?:run|Command)|execFileSync|execFile|execSync|exec|spawnSync|spawn|fork)\s*\(/g;
  for (const m of code.matchAll(sinkRe)) {
    const start = (m.index ?? 0) + m[0].length;
    let depth = 1;
    let quote: '"' | "'" | "`" | null = null;
    let i = start;
    while (i < code.length && depth > 0) {
      const ch = code.charAt(i);
      if (quote !== null) {
        if (ch === "\\" && quote !== "'") i += 2;
        else {
          if (ch === quote) quote = null;
          i += 1;
        }
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        quote = ch;
        i += 1;
      } else if (ch === "(") {
        depth += 1;
        i += 1;
      } else if (ch === ")") {
        depth -= 1;
        i += 1;
      } else {
        i += 1;
      }
    }
    const argsText = code.slice(start, Math.max(start, i - 1)).trim();
    if (/^[A-Za-z_]\w*$/.test(argsText)) {
      const val = strVars.get(argsText);
      if (val) out.push(val);
      continue;
    }
    const literals: string[] = [];
    for (const sm of argsText.matchAll(/"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|`((?:[^`\\]|\\.)*)`/g)) {
      const lit = sm[1] ?? sm[2] ?? sm[3] ?? "";
      if (lit) literals.push(lit);
    }
    if (literals.length > 0) {
      out.push(literals.join(" "));
    }
  }
  return out;
}

export function classifyHeavyEval(language: unknown, code: unknown, depth = 0): HeavyCommandMatch | null {
  if (depth > 3 || typeof code !== "string" || !code.trim()) return null;
  void language;
  if (!EVAL_SUBPROCESS_RE.test(code)) return null;
  for (const cmd of collectEvalCommands(code)) {
    const hit = classifyHeavyCommand(cmd, depth + 1);
    if (hit) return hit;
  }
  return null;
}

function isPkgLeadingValueFlag(verb: string, flag: string): boolean {
  if (flag.includes("=")) return false;
  if (PKG_LEADING_VALUE_FLAGS.has(flag)) return true;
  if (verb === "npm" && flag === "-w") return true;
  if (verb === "bun" && flag === "-c") return true;
  return false;
}

function classifyPackageRunner(verb: string, args: ShellToken[], stage: string): HeavyCommandMatch | null {
  const pkgExec = verb === "npx" || verb === "pnpx" || verb === "bunx";
  let i = 0;

  if (!pkgExec) {
    while (i < args.length) {
      const val = args[i]?.value ?? "";
      const lower = val.toLowerCase();
      if (val === "--") break;
      if (LIGHT_INFO_FLAGS.has(lower)) return null;
      if (val.startsWith("-")) {
        i += isPkgLeadingValueFlag(verb, val) ? 2 : 1;
        continue;
      }
      break;
    }
    if (i >= args.length) return null;
    const first = args[i]?.value.toLowerCase() ?? "";
    if (first === "exec") {
      i += 1;
    } else if (first === "t" || first === "test") {
      const rest = args.slice(i + 1);
      if (hasLightInfoFlag(rest)) return null;
      return { kind: "test", label: `${verb} test`, stage };
    } else if (first === "run" || first === "run-script") {
      let j = i + 1;
      while (j < args.length) {
        const val = args[j]?.value ?? "";
        const lower = val.toLowerCase();
        if (val === "--") {
          j += 1;
          break;
        }
        if (LIGHT_INFO_FLAGS.has(lower)) return null;
        if (val.startsWith("-")) {
          j += isPkgLeadingValueFlag(verb, val) ? 2 : 1;
          continue;
        }
        break;
      }
      const scriptTok = args[j];
      if (!scriptTok) return null;
      const scriptName = scriptTok.value.trim();
      const rest = args.slice(j + 1);
      if (hasLightInfoFlag(rest) || !HEAVY_NPM_SCRIPT_RE.test(scriptName)) return null;
      const lower = scriptName.toLowerCase();
      const kind: HeavyCommandKind =
        HEAVY_NPM_TSC_SCRIPTS.has(lower) || lower.startsWith("typecheck") ? "tsc" : "test";
      return { kind, label: `${verb} run ${scriptName}`, stage };
    } else if ((verb === "yarn" || verb === "pnpm") && HEAVY_NPM_SCRIPT_RE.test(first)) {
      const rest = args.slice(i + 1);
      if (hasLightInfoFlag(rest)) return null;
      const kind: HeavyCommandKind =
        HEAVY_NPM_TSC_SCRIPTS.has(first) || first.startsWith("typecheck") ? "tsc" : "test";
      return { kind, label: `${verb} ${first}`, stage };
    } else {
      return null;
    }
  }

  while (i < args.length) {
    const val = args[i]?.value ?? "";
    if (val === "--") {
      i += 1;
      break;
    }
    if (val === "-p" || val === "--package" || val === "-c" || val === "--call") {
      i += 2;
      continue;
    }
    if (val.startsWith("-")) {
      i += 1;
      continue;
    }
    break;
  }

  const targetTok = args[i];
  if (!targetTok) return null;
  const target = commandVerbOf(targetTok.value);
  const rest = args.slice(i + 1);
  if (target === "tsc" || target === "tsgo") {
    if (hasLightInfoFlag(rest, true)) return null;
    return { kind: "tsc", label: `${verb} ${target}`, stage };
  }
  if (STANDALONE_TEST_RUNNERS.has(target)) {
    if (hasLightInfoFlag(rest)) return null;
    return { kind: "test", label: `${verb} ${target}`, stage };
  }
  if (target === "playwright") {
    const sub = rest.find((t) => !t.value.startsWith("-"))?.value.toLowerCase();
    if ((sub === "test" || sub === "ct") && !hasLightInfoFlag(rest)) {
      return { kind: "test", label: `${verb} playwright ${sub}`, stage };
    }
  }
  if (target === "cypress") {
    const sub = rest.find((t) => !t.value.startsWith("-"))?.value.toLowerCase();
    if (sub === "run" && !hasLightInfoFlag(rest)) {
      return { kind: "test", label: `${verb} cypress run`, stage };
    }
  }
  return null;
}

function classifyNodeStage(verb: string, args: ShellToken[], stage: string, depth: number): HeavyCommandMatch | null {
  let i = 0;
  let hasTestFlag = false;
  let inlineCode: string | null = null;
  let scriptTok: ShellToken | null = null;

  while (i < args.length) {
    const tok = args[i];
    if (!tok) break;
    const val = tok.value;
    const lower = val.toLowerCase();
    if (lower === "--test") {
      hasTestFlag = true;
      i += 1;
      continue;
    }
    if (lower === "-e" || lower === "--eval" || lower === "-p" || lower === "--print") {
      inlineCode = args[i + 1]?.value ?? "";
      i += 2;
      continue;
    }
    if (NODE_VALUE_FLAGS.has(val) || NODE_VALUE_FLAGS.has(lower)) {
      i += 2;
      continue;
    }
    if (val.startsWith("-")) {
      i += 1;
      continue;
    }
    scriptTok = tok;
    break;
  }

  if (inlineCode !== null) {
    return classifyHeavyEval("js", inlineCode, depth);
  }

  if (hasTestFlag) {
    if (hasLightInfoFlag(args)) return null;
    return { kind: "test", label: `${verb} --test`, stage };
  }

  if (!scriptTok) return null;
  const normScript = scriptTok.value.replace(/\\/g, "/");
  const scriptArgs = args.slice(i + 1);

  if (/(?:^|\/)(?:typescript[\\/](?:bin|lib)[\\/]tsc(?:\.js)?|tsc-gate\.mjs)$/i.test(normScript)) {
    if (hasLightInfoFlag(scriptArgs, true)) return null;
    return { kind: "tsc", label: path.basename(normScript), stage };
  }
  if (/(?:^|\/)tsc-slot\.mjs$/i.test(normScript)) {
    const sepIdx = scriptArgs.findIndex((t) => t.value === "--");
    const preArgs = sepIdx === -1 ? scriptArgs : scriptArgs.slice(0, sepIdx);
    if (preArgs.some((t) => t.value === "--status" || LIGHT_INFO_FLAGS.has(t.value.toLowerCase()))) {
      return null;
    }
    if (sepIdx !== -1 && sepIdx + 1 < scriptArgs.length) {
      return { kind: "tsc", label: "tsc-slot.mjs", stage };
    }
    return null;
  }
  if (/(?:^|\/)run-test-pipeline\.mjs$/i.test(normScript)) {
    if (hasLightInfoFlag(scriptArgs)) return null;
    return { kind: "test", label: "run-test-pipeline.mjs", stage };
  }
  if (/(?:^|\/)verify-changed\.mjs$/i.test(normScript)) {
    if (hasLightInfoFlag(scriptArgs) || scriptArgs.some((t) => t.value === "--plan")) return null;
    return { kind: "test", label: "verify-changed.mjs", stage };
  }
  return null;
}

function classifyShellStage(stage: string, depth: number): HeavyCommandMatch | null {
  if (depth > 3) return null;
  const rawTokens = tokenizeStage(stage);
  const tokens = skipPrefixTokens(rawTokens);
  if (tokens.length === 0) return null;

  const head = tokens[0];
  if (!head) return null;
  const verb = commandVerbOf(head.value);
  const args = tokens.slice(1);

  if (READ_DATA_VERBS.has(verb)) return null;
  if (verb === "git" && isSafeGitStage(args)) return null;

  if (head.value.replace(/\\/g, "/").toLowerCase().endsWith("verify-in-worktree.ps1")) {
    if (args.some((t) => t.value.toLowerCase() === "-cleanup")) return null;
    return { kind: "test", label: "verify-in-worktree.ps1", stage };
  }

  if (verb === "cmd") {
    const idx = args.findIndex((t) => {
      const l = t.value.toLowerCase();
      return l === "/c" || l === "/k";
    });
    if (idx !== -1 && idx + 1 < args.length) {
      const inner = args.slice(idx + 1).map((t) => t.value).join(" ");
      return classifyHeavyCommand(inner, depth + 1);
    }
    return null;
  }

  if (verb === "powershell" || verb === "pwsh") {
    const fileIdx = args.findIndex((t) => t.value.toLowerCase() === "-file");
    if (fileIdx !== -1) {
      const target = args[fileIdx + 1]?.value ?? "";
      if (target.replace(/\\/g, "/").toLowerCase().endsWith("verify-in-worktree.ps1")) {
        const rest = args.slice(fileIdx + 2);
        if (!rest.some((t) => t.value.toLowerCase() === "-cleanup")) {
          return { kind: "test", label: "verify-in-worktree.ps1", stage };
        }
      }
      return null;
    }
    const cmdIdx = args.findIndex((t) => {
      const l = t.value.toLowerCase();
      return l === "-command" || l === "-c";
    });
    if (cmdIdx !== -1 && cmdIdx + 1 < args.length) {
      const inner = args.slice(cmdIdx + 1).map((t) => t.value).join(" ");
      return classifyHeavyCommand(inner, depth + 1);
    }
    return null;
  }

  if (verb === "bash" || verb === "sh" || verb === "zsh") {
    const idx = args.findIndex((t) => /^-[a-z]*c$/i.test(t.value));
    if (idx !== -1 && idx + 1 < args.length) {
      const inner = args[idx + 1]?.value ?? "";
      return classifyHeavyCommand(inner, depth + 1);
    }
    return null;
  }

  if (verb === "tsc" || verb === "tsgo") {
    if (hasLightInfoFlag(args, true)) return null;
    return { kind: "tsc", label: verb, stage };
  }

  if (verb === "npx" || verb === "pnpx" || verb === "bunx" || verb === "npm" || verb === "pnpm" || verb === "yarn" || verb === "bun") {
    if (verb === "bun" && args[0]?.value === "--test") {
      return classifyNodeStage(verb, args, stage, depth);
    }
    const pkgMatch = classifyPackageRunner(verb, args, stage);
    if (pkgMatch) return pkgMatch;
    if (verb === "bun") {
      return classifyNodeStage(verb, args, stage, depth);
    }
    return null;
  }

  if (verb === "node") {
    return classifyNodeStage(verb, args, stage, depth);
  }

  if (verb === "python" || verb === "python3" || verb === "py") {
    const cIdx = args.findIndex((t) => t.value === "-c");
    if (cIdx !== -1 && cIdx + 1 < args.length) {
      return classifyHeavyEval("python", args[cIdx + 1]?.value ?? "", depth);
    }
    const mIdx = args.findIndex((t) => t.value === "-m");
    if (mIdx !== -1 && args[mIdx + 1]?.value.toLowerCase() === "pytest") {
      const rest = args.slice(mIdx + 2);
      if (!hasLightInfoFlag(rest)) return { kind: "test", label: "python -m pytest", stage };
    }
    return null;
  }

  if (STANDALONE_TEST_RUNNERS.has(verb)) {
    if (hasLightInfoFlag(args)) return null;
    return { kind: "test", label: verb, stage };
  }

  if (verb === "playwright") {
    const sub = args.find((t) => !t.value.startsWith("-"))?.value.toLowerCase();
    if ((sub === "test" || sub === "ct") && !hasLightInfoFlag(args)) {
      return { kind: "test", label: `playwright ${sub}`, stage };
    }
    return null;
  }

  if (verb === "cypress") {
    const sub = args.find((t) => !t.value.startsWith("-"))?.value.toLowerCase();
    if (sub === "run" && !hasLightInfoFlag(args)) {
      return { kind: "test", label: "cypress run", stage };
    }
    return null;
  }

  if (verb === "cargo" || verb === "go" || verb === "dotnet") {
    const sub = args.find((t) => !t.value.startsWith("-"))?.value.toLowerCase();
    if (sub === "test" && !hasLightInfoFlag(args)) {
      return { kind: "test", label: `${verb} test`, stage };
    }
    return null;
  }

  return null;
}

export function classifyHeavyCommand(command: string, depth = 0): HeavyCommandMatch | null {
  if (depth > 3 || typeof command !== "string" || !command.trim()) return null;
  const cleaned = withoutCommitMessages(command);
  const subs = extractCommandSubstitutions(cleaned);
  for (const sub of subs) {
    const hit = classifyHeavyCommand(sub, depth + 1);
    if (hit) return hit;
  }
  for (const stmt of splitSequentialStatements(cleaned)) {
    for (const stage of splitPipelineStages(stmt)) {
      const hit = classifyShellStage(stage, depth);
      if (hit) return hit;
    }
  }
  return null;
}

export function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | undefined)?.code === "EPERM";
  }
}

function readSlotRecordSafe(filePath: string): HeavySlotRecord | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as Partial<HeavySlotRecord>;
    if (!parsed || typeof parsed !== "object") return null;
    if (typeof parsed.pid !== "number") return null;
    return {
      pid: parsed.pid,
      startedAt: typeof parsed.startedAt === "string" ? parsed.startedAt : "",
      startedAtMs: typeof parsed.startedAtMs === "number" ? parsed.startedAtMs : 0,
      cmd: typeof parsed.cmd === "string" ? parsed.cmd : "",
      cwd: typeof parsed.cwd === "string" ? parsed.cwd : "",
      kind: parsed.kind === "tsc" ? "tsc" : "test",
      token: typeof parsed.token === "string" ? parsed.token : "",
    };
  } catch {
    return null;
  }
}

export function isSlotStale(
  filePath: string,
  options: { now?: () => number; staleTtlMs?: number; isPidAlive?: (pid: number) => boolean } = {},
): boolean {
  const nowFn = options.now ?? Date.now;
  const staleTtlMs = options.staleTtlMs ?? DEFAULT_HEAVY_CMD_TTL_MS;
  const pidAliveFn = options.isPidAlive ?? defaultIsPidAlive;
  try {
    const st = fs.statSync(filePath);
    const now = nowFn();
    if (now - st.mtimeMs > staleTtlMs) return true;
    const rec = readSlotRecordSafe(filePath);
    if (!rec) {
      return now - st.mtimeMs > PARTIAL_WRITE_GRACE_MS;
    }
    if (rec.startedAtMs > 0 && now - rec.startedAtMs > staleTtlMs) return true;
    return !pidAliveFn(rec.pid);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return false;
    try {
      const st = fs.statSync(filePath);
      return nowFn() - st.mtimeMs > PARTIAL_WRITE_GRACE_MS;
    } catch {
      return false;
    }
  }
}

function reclaimIfStale(
  filePath: string,
  options: { now?: () => number; staleTtlMs?: number; isPidAlive?: (pid: number) => boolean; pid: number },
): boolean {
  if (!isSlotStale(filePath, options)) return false;
  // Rename before unlinking so two waiters racing to reclaim cannot unlink a live slot newly created at `filePath`.
  const grave = `${filePath}.stale-${options.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  try {
    fs.renameSync(filePath, grave);
  } catch {
    return false;
  }
  if (isSlotStale(grave, options)) {
    try {
      fs.unlinkSync(grave);
    } catch {
      // ignore
    }
    return true;
  }
  try {
    fs.linkSync(grave, filePath);
  } catch {
    try {
      if (!fs.existsSync(filePath)) fs.renameSync(grave, filePath);
    } catch {
      // slot path was re-acquired meanwhile
    }
  }
  try {
    fs.unlinkSync(grave);
  } catch {
    // ignore
  }
  return false;
}

export function tryAcquireHeavySlot(options: HeavySlotOptions = {}): HeavySlotLease | null {
  const env = options.env ?? process.env;
  const slotDir = resolveHeavySlotDir(env, options.slotDir);
  const maxSlots = resolveMaxHeavySlots(env, options.maxSlots);
  const staleTtlMs = resolveStaleTtlMs(env, options.staleTtlMs);
  const nowFn = options.now ?? Date.now;
  const pidAliveFn = options.isPidAlive ?? defaultIsPidAlive;
  const pid = typeof options.pid === "number" && Number.isInteger(options.pid) && options.pid > 0 ? options.pid : process.pid;

  fs.mkdirSync(slotDir, { recursive: true });

  const startedAtMs = nowFn();
  const record: HeavySlotRecord = {
    pid,
    startedAt: new Date(startedAtMs).toISOString(),
    startedAtMs,
    cmd: String(options.cmd ?? "").replace(/\s+/g, " ").trim().slice(0, 200),
    cwd: String(options.cwd ?? process.cwd()).slice(0, 200),
    kind: options.kind === "tsc" ? "tsc" : "test",
    token: crypto.randomUUID(),
  };
  const payload = JSON.stringify(record);

  const attemptSlot = (slotIndex: number): HeavySlotLease | null => {
    const file = path.join(slotDir, `slot-${slotIndex}.lock`);
    try {
      const fd = fs.openSync(file, "wx");
      try {
        fs.writeSync(fd, payload);
      } finally {
        fs.closeSync(fd);
      }
      return { slotIndex, file, token: record.token, record };
    } catch (err) {
      if ((err as NodeJS.ErrnoException | undefined)?.code !== "EEXIST") throw err;
      return null;
    }
  };

  for (let slotIndex = 0; slotIndex < maxSlots; slotIndex += 1) {
    const acquired = attemptSlot(slotIndex);
    if (acquired) return acquired;
  }

  for (let slotIndex = 0; slotIndex < maxSlots; slotIndex += 1) {
    const file = path.join(slotDir, `slot-${slotIndex}.lock`);
    if (reclaimIfStale(file, { now: nowFn, staleTtlMs, isPidAlive: pidAliveFn, pid })) {
      const acquired = attemptSlot(slotIndex);
      if (acquired) return acquired;
    }
  }

  return null;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

export async function acquireHeavySlot(options: HeavySlotOptions = {}): Promise<HeavySlotLease | null> {
  const env = options.env ?? process.env;
  const nowFn = options.now ?? Date.now;
  const sleepFn = options.sleep ?? defaultSleep;
  const waitMs = resolveHeavyWaitMs(env, options.waitMs);
  const pollMs = resolveHeavyPollMs(env, options.pollMs);
  const deadline = nowFn() + waitMs;

  for (;;) {
    const lease = tryAcquireHeavySlot(options);
    if (lease) return lease;
    const remaining = deadline - nowFn();
    if (remaining <= 0) return null;
    await sleepFn(Math.min(pollMs, remaining));
  }
}

export function releaseHeavySlot(lease: HeavySlotLease | null | undefined): boolean {
  if (!lease || !lease.file) return false;
  try {
    const current = readSlotRecordSafe(lease.file);
    // Only unlink when this lease's token still owns the lock, so a late release cannot drop another process's slot (including a 0-byte mid-write lock).
    if (lease.token) {
      if (!current || current.token !== lease.token) {
        return false;
      }
    }
    fs.unlinkSync(lease.file);
    return true;
  } catch {
    return false;
  }
}

export function listHeavySlots(options: HeavySlotOptions = {}): HeavySlotHolder[] {
  const env = options.env ?? process.env;
  const slotDir = resolveHeavySlotDir(env, options.slotDir);
  const maxSlots = resolveMaxHeavySlots(env, options.maxSlots);
  const staleTtlMs = resolveStaleTtlMs(env, options.staleTtlMs);
  const nowFn = options.now ?? Date.now;
  const pidAliveFn = options.isPidAlive ?? defaultIsPidAlive;
  const holders: HeavySlotHolder[] = [];

  for (let slotIndex = 0; slotIndex < maxSlots; slotIndex += 1) {
    const file = path.join(slotDir, `slot-${slotIndex}.lock`);
    if (!fs.existsSync(file)) continue;
    const rec = readSlotRecordSafe(file);
    const stale = isSlotStale(file, { now: nowFn, staleTtlMs, isPidAlive: pidAliveFn });
    const pid = rec ? rec.pid : null;
    const alive = pid !== null ? pidAliveFn(pid) : false;
    holders.push({
      slotIndex,
      file,
      pid,
      kind: rec?.kind ?? "unknown",
      cmd: rec?.cmd ?? "",
      startedAt: rec?.startedAt ?? "",
      alive,
      stale,
    });
  }
  return holders;
}

export interface HeavySlotRegistry {
  acquireKey(key: string, sessionId: string, lease: HeavySlotLease): void;
  releaseKey(key: string): boolean;
  releaseSession(sessionId: string): number;
  releaseAll(): number;
  size(): number;
}

export function createHeavySlotRegistry(): HeavySlotRegistry {
  const byKey = new Map<string, { sessionId: string; lease: HeavySlotLease }>();
  let exitHookInstalled = false;

  const ensureExitHook = (): void => {
    if (exitHookInstalled) return;
    exitHookInstalled = true;
    process.once("exit", () => {
      for (const entry of byKey.values()) {
        releaseHeavySlot(entry.lease);
      }
      byKey.clear();
    });
  };

  return {
    acquireKey(key: string, sessionId: string, lease: HeavySlotLease): void {
      ensureExitHook();
      const prev = byKey.get(key);
      if (prev) releaseHeavySlot(prev.lease);
      byKey.set(key, { sessionId, lease });
    },
    releaseKey(key: string): boolean {
      const entry = byKey.get(key);
      if (!entry) return false;
      byKey.delete(key);
      return releaseHeavySlot(entry.lease);
    },
    releaseSession(sessionId: string): number {
      let count = 0;
      for (const [k, entry] of byKey.entries()) {
        if (entry.sessionId === sessionId) {
          byKey.delete(k);
          if (releaseHeavySlot(entry.lease)) count += 1;
        }
      }
      return count;
    },
    releaseAll(): number {
      let count = 0;
      for (const [k, entry] of byKey.entries()) {
        byKey.delete(k);
        if (releaseHeavySlot(entry.lease)) count += 1;
      }
      return count;
    },
    size(): number {
      return byKey.size;
    },
  };
}

function recordOf(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function canonicalToolName(event: HeavyCommandGateEvent): string {
  return String(event?.toolName ?? event?.name ?? "")
    .trim()
    .toLowerCase();
}

function sessionIdOf(ctx: unknown): string {
  try {
    const manager = recordOf(ctx).sessionManager as { getSessionId?: () => unknown } | undefined;
    const raw = manager?.getSessionId?.();
    if (typeof raw === "string" && raw.trim()) return raw.trim();
  } catch {
    // ignore
  }
  return `pid-${process.pid}`;
}

function callKeyOf(event: HeavyCommandGateEvent, ctx: unknown): string {
  const sid = sessionIdOf(ctx);
  const callId = typeof event.toolCallId === "string" ? event.toolCallId.trim() : "";
  if (callId) return `${sid}::${callId}`;
  return `${sid}::latest`;
}

function matchHeavyEvent(event: HeavyCommandGateEvent): { match: HeavyCommandMatch; cmdText: string; cwd: string } | null {
  const tool = canonicalToolName(event);
  if (!HEAVY_CMD_TOOLS.has(tool)) return null;
  const input = recordOf(event.input ?? event.args);
  const cwd = typeof input.cwd === "string" && input.cwd.trim() ? input.cwd.trim() : process.cwd();

  if (tool === "eval") {
    const code = typeof input.code === "string" ? input.code : "";
    const match = classifyHeavyEval(input.language, code);
    return match ? { match, cmdText: match.label, cwd } : null;
  }

  const command =
    typeof input.command === "string"
      ? input.command
      : typeof input.CommandLine === "string"
        ? input.CommandLine
        : "";
  const match = classifyHeavyCommand(command);
  return match ? { match, cmdText: command, cwd } : null;
}

function formatHeavyBlockReason(
  match: HeavyCommandMatch,
  maxSlots: number,
  slotDir: string,
  holders: HeavySlotHolder[],
  waitedMs: number,
): string {
  const waitedNote = waitedMs > 0 ? ` (waited ${Math.round(waitedMs)}ms)` : "";
  const holderSummary = holders.length
    ? holders.map((h) => `slot-${h.slotIndex}:pid=${h.pid ?? "?"}(${h.kind})`).join(", ")
    : "slots full";
  return (
    `${HEAVY_CMD_GATE_CODES.CONCURRENCY_LIMIT}: blocked heavy ${match.kind} command "${match.label}"${waitedNote} — ` +
    `at most ${maxSlots} concurrent heavy tsc/test commands are allowed (${holderSummary}; lockDir=${slotDir}). ` +
    `Wait for an active tsc/test run to finish or set ${ENV_HEAVY_CMD_WAIT_MS}=15000 before retrying.`
  );
}

export async function evaluateHeavyCommandGate(
  event: HeavyCommandGateEvent,
  options: EvaluateHeavyCommandGateOptions = {},
): Promise<HeavyCommandGateDecision | undefined> {
  const env = options.env ?? process.env;
  if (env[ENV_HEAVY_CMD_GATE] === "off") return undefined;

  const detected = matchHeavyEvent(event);
  if (!detected) return undefined;

  const nowFn = options.now ?? Date.now;
  const startedAt = nowFn();
  const maxSlots = resolveMaxHeavySlots(env, options.maxSlots);
  const slotDir = resolveHeavySlotDir(env, options.slotDir);

  const lease = await acquireHeavySlot({
    ...options,
    env,
    slotDir,
    maxSlots,
    cmd: detected.cmdText,
    cwd: detected.cwd,
    kind: detected.match.kind,
  });

  if (lease) {
    if (options.registry) {
      options.registry.acquireKey(callKeyOf(event, options.ctx), sessionIdOf(options.ctx), lease);
    }
    return undefined;
  }

  const holders = listHeavySlots({ env, slotDir, maxSlots, now: nowFn, isPidAlive: options.isPidAlive });
  const waitedMs = Math.max(0, nowFn() - startedAt);
  return {
    block: true,
    reason: formatHeavyBlockReason(detected.match, maxSlots, slotDir, holders, waitedMs),
  };
}

export function releaseHeavyCommandForEvent(
  event: HeavyCommandGateEvent,
  ctx: unknown,
  registry: HeavySlotRegistry | undefined,
): boolean {
  if (!registry) return false;
  const tool = canonicalToolName(event);
  if (!HEAVY_CMD_TOOLS.has(tool)) return false;
  return registry.releaseKey(callKeyOf(event, ctx));
}

export function releaseHeavyCommandsForSession(
  ctx: unknown,
  registry: HeavySlotRegistry | undefined,
): number {
  if (!registry) return 0;
  return registry.releaseSession(sessionIdOf(ctx));
}
