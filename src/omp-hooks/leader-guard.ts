/**
 * Leader-guard hook - keeps a Leader terminal a coordinator.
 *
 * A Leader (a terminal marked in the Manager's `leader-terminals.json`) hands work to worker
 * OMP sessions and then monitors and independently verifies it. It never edits a theme,
 * pushes one, writes the customer's sheet, comments on the dashboard or sets a Stage, and it does
 * not look into the work itself (it reads the LIST of work items, a worker reads their content);
 * only a worker does that. Four guards enforce the rule, and all apply to a Leader terminal only:
 *
 * - `session_stop`: blocks the Leader from ending its turn while a job it dispatched is still
 *   open (`state` dispatched | settled | reported in `<jobs root>/<job>/job.json`, written by
 *   `scripts/leader/leader-job.mjs`). The block is a continuation with the exact next command.
 *   It also blocks while a worker terminal of one of its jobs is still open though nobody needs it
 *   (every worker of a closed job, a worker a later round replaced); a run file present means open.
 *   It fails OPEN: an unreadable job file, a missing root or any error allows the stop, and
 *   OMP's own cap on session_stop continuations is a second fuse. Nothing here can trap a session.
 * - `tool_call`, write boundary: refuses (`REFUSED_LEADER_*`) the calls that would do worker work:
 *   theme-file writes (edit/write/ast_edit, `theme.transaction.write_cas` and best-effort shell writes
 *   into a theme workspace), write-class theme CLI commands and the sheet writers. Operating a page
 *   (click, type, upload, an in-page script that writes) is NOT refused: the user (03/11/2026) wants a
 *   Leader to be able to do that when it is needed. The three ways to reach an MCP tool are covered: the
 *   native tool name, `write xd://<tool>`, and an `eval` / `bash` text that names the tool.
 * - `tool_call`, investigation budget: counts the calls that dig into the work - read/grep/glob/lsp/
 *   ast_edit on a path outside `LEADER_READ_ALLOW_ROOTS` (internal URIs are free), a shell or eval
 *   line that runs git (inspection subcommands), rg, grep, cat, ls, find and the like on such a path,
 *   eval that calls `archive.*` or reads `~/.omp/agent/sessions`, and web_search - and refuses the
 *   call after the `LEADER_INVESTIGATE_LIMIT`th with `REFUSED_LEADER_INVESTIGATE`. The count starts
 *   again at the Leader's next real dispatch, read from `tool_result` (an unreadable result resets
 *   nothing): a `terminal.create` that opened a fresh pane (not `reused`), or a `terminal.write` the host
 *   confirmed (`written:true`) whose `input` / `text` / `message` holds at least `LEADER_DISPATCH_MIN_CHARS`
 *   visible characters, submitted (`input` / `text` end with a line break; `message` always is), and whose
 *   target runs an agent (the result's pre-write `run` is not `ended` or stale) or which is a submitted
 *   `omp ... @<prompt file>` start. Keys alone, an empty, token-sized or unsubmitted text, or text
 *   typed into a bare shell is not an instruction and resets nothing. A native `read` of
 *   one existing regular file of at most `LEADER_EXACT_READ_MAX_BYTES`, named by a literal local path
 *   (selectors allowed; never past OMP sessions, judged by name and by resolved real path, profiles
 *   included), is free up to `LEADER_EXACT_READ_LIMIT` per
 *   dispatch window; past that it counts. What a Leader does for a
 *   living never counts: `terminal.*`, `core.*`, todo, task, wait, ask, `leader-job.mjs`,
 *   `wait-workers.mjs`, read-only evaluate, anything in its job folder, merging a worker's branch.
 *   The Leader is the QA of a worker's report (user, 23/11/2026): its read-only AntiFan checks of the storefront
 *   and dashboard (`anti.browser.evaluate|navigate|tabs.*|wait|set_viewport`, `anti.inspect.*`, `anti.screenshot.*`,
 *   `anti.qa.*`, `anti.visual.compare`) are never counted, whatever the job state, and neither is reading a
 *   screenshot image: only the tools that read local files and shell/eval file reads are budgeted, so reading
 *   theme or app source stays blocked exactly as before. One exception follows from the same model: when an open
 *   job of this Leader carries `leaderQa` and its newest report lists the files the worker changed (`files[]`,
 *   `handover.backup`, the paths inside `handover.checks`), a `read`/`grep` of exactly those existing files is
 *   free - that report is what the Leader was told to review. A directory, a glob, a URL, an unlisted path, an
 *   unreadable or unparsable report, or a job without `leaderQa` counts as before. The refusal also points at
 *   `E:/Work/scratch/leader/`, where the Leader's own scratch files are free to read.
 *   Only a session with a UI is budgeted: a subagent the Leader spawns (no UI, same env) is not,
 *   though the write boundary above still applies to it.
 * - decide, don't ask (owner Tài, 29/11/2026; the stop conditions of the ak-atoz skill, gate 3): a call of a
 *   tool that asks the user (`isAskTool` of `./run-state`) is refused with `REFUSED_LEADER_ASK_REVERSIBLE`
 *   unless its text carries a line `stop: <class>` naming one of `LEADER_STOP_CLASSES`, and `session_stop`
 *   blocks a turn whose last assistant text ends with a question and names no such class. A turn a stop hook
 *   already continued (`stop_hook_active`) is let through, so a forced continuation is never refused twice.
 *
 * This is a guardrail for a cooperative Leader, not a sandbox. Known limits: shell writes into a
 * theme folder are recognised by verb/redirect and path only, so a script that writes the files
 * (`node x.js`, `python -c`) is not seen, nor is a theme change made through a page. The budget
 * judges a shell or eval line by its verbs and path literals, so a script that reads files
 * (`node x.js`, `python -c`), a dispatch made from inside an eval, a path held in a variable and a
 * `task` subagent that does the looking-into are not seen; the count lives in the memory of the OMP
 * session that loaded the hook, so a restart starts again at zero. There is no override switch. A
 * guard failure never blocks a call (the gate fails open), because a stuck Leader is an outage and
 * the guard is advisory.
 *
 * Nothing in here throws: every handler catches.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { DEVICE_PATH_RE, WRITE_TOOLS, extractTargetPaths } from "./edit-guard-policy";
import { planAppRestartBash, planAppRestartEval, readProtectedAntifanPids, resolveAppRestartApproval } from "./app-restart-policy";
import { isAskTool } from "./run-state";
import { isInside, resolveWorkspaceShape } from "./theme-paths";
import { SUBPROCESS_RE, THEME_PUSH_CODES, classifyThemeLine, maskHeredocBodies, mentionsThemeCli, planEvalThemeCode, planThemeCommand, sapoIsReadOnly } from "./theme-push-policy";

// The Agy hook loads this bundle and applies the app-restart gate to every Agy session, leader or not.
export { planAppRestartToolCall, readProtectedAntifanPids, resolveAppRestartApproval } from "./app-restart-policy";

export const LEADER_GUARD_CODES = {
  THEME_EDIT: "REFUSED_LEADER_THEME_EDIT",
  THEME_CLI: "REFUSED_LEADER_THEME_CLI",
  SHEET_WRITE: "REFUSED_LEADER_SHEET_WRITE",
  INVESTIGATE: "REFUSED_LEADER_INVESTIGATE",
  ASK_REVERSIBLE: "REFUSED_LEADER_ASK_REVERSIBLE",
} as const;

/** The Manager's Leader registry under the config dir (`src/main/leader/leader-registry.ts`). */
const LEADER_REGISTRY_FILE = "leader-terminals.json";
const DEFAULT_JOBS_ROOT = "E:/Work/scratch/leader";
const JOB_FILE = "job.json";
const DEFAULT_DATA_ROOT = "E:/Work/.antifan-data";
const TERMINAL_ID_RE = /^[A-Za-z0-9._-]+$/;
/** Job states in which the Leader still owes work: it must not end its turn. */
const OPEN_JOB_STATES: Record<string, true> = { dispatched: true, settled: true, reported: true, worker_dead: true };
const SHELL_TOKEN_LIMIT = 60;

const TRANSIENT_READ_CODES: Record<string, true> = { EBUSY: true, EPERM: true, EACCES: true, EMFILE: true };
const REGISTRY_READ_RETRIES = 2;
const REGISTRY_RETRY_DELAY_MS = 50;

type Env = Record<string, string | undefined>;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function cwdOf(ctx: unknown): string {
  const cwd = record(ctx).cwd;
  return typeof cwd === "string" && cwd.trim().length > 0 ? cwd.trim() : process.cwd();
}

/** The directory the job ledgers live in; `LEADER_JOBS_ROOT` is the test seam. */
export function leaderJobsRoot(env: Env = process.env): string {
  const override = env.LEADER_JOBS_ROOT?.trim();
  return path.resolve(override && override.length > 0 ? override : DEFAULT_JOBS_ROOT);
}

/** Younger than this, a registry file is always re-read: a rewrite inside one timestamp tick cannot be told apart by (mtime, size). */
const REGISTRY_RACY_WINDOW_MS = 2000;
let leadersCache: { path: string; mtimeMs: number; size: number; leaders: unknown } | null = null;

/**
 * The registry's `leaders` value. Parsed once per (path, mtime, size) while the file is older than the
 * racy window; a younger file is read every call, so a rewrite is always seen. A stat or read error
 * throws exactly as `readFileSync` did, so the retry loop below is unchanged.
 */
function readLeaders(registryPath: string): unknown {
  const stat = fs.statSync(registryPath);
  const cached = leadersCache;
  if (cached && cached.path === registryPath && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.leaders;
  const leaders = (JSON.parse(fs.readFileSync(registryPath, "utf8")) as { leaders?: unknown } | null)?.leaders;
  leadersCache =
    Date.now() - stat.mtimeMs > REGISTRY_RACY_WINDOW_MS ? { path: registryPath, mtimeMs: stat.mtimeMs, size: stat.size, leaders } : null;
  return leaders;
}

/**
 * True when the terminal this OMP runs in is a Leader: its id is under `leaders` in the Manager's
 * registry. Checked against the file per call (the user can mark or unmark a Leader at any time; see `readLeaders`). The Manager
 * replaces the file atomically, and on Windows a reader can hit a lock error during that swap; those
 * are retried, and a registry still unreadable then counts as "not a Leader": wrongly treating the
 * user's own terminal as a Leader would refuse real work, while wrongly treating a Leader as ordinary
 * only drops a guardrail. No terminal id, no config dir, a missing or unparsable file: not a Leader.
 */
export async function isLeaderTerminal(env: Env = process.env): Promise<boolean> {
  const terminalId = env.ANTIFAN_TERMINAL_SESSION_ID?.trim();
  if (!terminalId) return false;
  const dataRoot = env.ANTIFAN_DATA_ROOT?.trim();
  const configDir = env.ANTIFAN_CONFIG_DIR?.trim() || (dataRoot ? path.join(dataRoot, "config") : "");
  if (!configDir) return false;
  const registryPath = path.join(configDir, LEADER_REGISTRY_FILE);
  for (let attempt = 0; ; attempt += 1) {
    try {
      const leaders = readLeaders(registryPath);
      return Array.isArray(leaders) && leaders.includes(terminalId);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (typeof code !== "string" || TRANSIENT_READ_CODES[code] !== true) return false;
      if (attempt >= REGISTRY_READ_RETRIES) return false;
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, REGISTRY_RETRY_DELAY_MS);
      await promise;
    }
  }
}

// ---------------------------------------------------------------------------
// session_stop: open jobs
// ---------------------------------------------------------------------------

export interface OpenJob {
  dir: string;
  state: string;
  lastRound: number;
  /**
   * The job was started under the Leader-QA model (`job.leaderQa`): the worker only edits and hands
   * over, the Leader reviews the result itself, so the files a report lists are the Leader's to read.
   */
  leaderQa: boolean;
  /** The report file of every round, oldest first; the newest one on disk is the current hand-over. */
  reportPaths: string[];
  /** The worker terminal of the newest round, whose run file names the directory the job works in. */
  workerTerminal: string | null;
}

/**
 * The jobs of `terminalId` whose state says the Leader still owes work. A job file that cannot be read
 * or parsed is skipped, never reported: the stop guard fails open.
 */
export function findOpenJobs(terminalId: string, env: Env = process.env): OpenJob[] {
  const root = leaderJobsRoot(env);
  let names: string[];
  try {
    names = fs.readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return [];
  }
  const open: OpenJob[] = [];
  for (const name of names.sort()) {
    try {
      const job = JSON.parse(fs.readFileSync(path.join(root, name, JOB_FILE), "utf8")) as {
        leader?: { terminal?: unknown };
        state?: unknown;
        leaderQa?: unknown;
        rounds?: Array<{ n?: unknown; reportPath?: unknown; worker?: { terminal?: unknown } }>;
      };
      if (job?.leader?.terminal !== terminalId) continue;
      const state = job.state;
      if (typeof state !== "string" || OPEN_JOB_STATES[state] !== true) continue;
      const rounds = Array.isArray(job.rounds) ? job.rounds : [];
      const lastN = rounds.length > 0 ? Number(rounds[rounds.length - 1]?.n) : NaN;
      const lastRound = Number.isFinite(lastN) && lastN > 0 ? lastN : 1;
      const reportPaths = rounds
        .map((round) => round?.reportPath)
        .filter((file): file is string => typeof file === "string" && file.trim().length > 0)
        .map((file) => file.trim());
      const lastWorker = rounds[rounds.length - 1]?.worker?.terminal;
      open.push({
        dir: path.join(root, name).replace(/\\/g, "/"),
        state,
        lastRound,
        leaderQa: job.leaderQa === 1 || job.leaderQa === true,
        reportPaths,
        workerTerminal: typeof lastWorker === "string" && TERMINAL_ID_RE.test(lastWorker) ? lastWorker : null,
      });
    } catch {
      /* unreadable or corrupt job.json: fail open */
    }
  }
  return open;
}

const CLI = "node scripts/leader/leader-job.mjs";

function nextStep(job: OpenJob): string {
  if (job.state === "dispatched") {
    return `worker still running -> covered by the single ${CLI} wait-any below`;
  }
  if (job.state === "worker_dead") {
    return `worker died -> inspect its repo (git log/status, report file), then ${CLI} dispatch --job ${job.dir} --worker <NEW terminal> --prompt <resume prompt>; never re-wait the dead worker`;
  }
  if (job.state === "settled") {
    return `worker settled -> ${CLI} validate-report --job ${job.dir} --round ${job.lastRound}, then ${CLI} verify-sheet --job ${job.dir} --round ${job.lastRound} (a job with a sheet), then QA the result yourself (a theme job: the report's handover.checks with AntiFan, mobile + desktop, then ${CLI} record --job ${job.dir} --round ${job.lastRound} --kind storefront; a sheet-only job: the sheet and dashboard row)`;
  }
  return `report received -> ${CLI} verify-sheet --job ${job.dir} --round ${job.lastRound} (a job with a sheet), then QA the result yourself (a theme job: the report's handover.checks with AntiFan, mobile + desktop, then ${CLI} record --job ${job.dir} --round ${job.lastRound} --kind storefront; a sheet-only job: the sheet and dashboard row); the job is verified only after YOUR records`;
}

export function buildStopReason(open: OpenJob[]): string {
  const running = open.filter((job) => job.state === "dispatched");
  const lines = open.map((job) => `- ${job.dir} [${job.state}]: ${nextStep(job)}`);
  const waitAny =
    running.length > 0
      ? [
          `Wait for the running jobs with ONE call, bash {async:true, timeout:0}: ${CLI} wait-any  (returns as soon as the FIRST of them settles, dies or needs the user; its result wakes this session).`,
          "When it wakes, handle that job right away (validate-report, verify, ask the user, close) and run wait-any again for the rest. Never hold a finished job back for a slower one.",
        ]
      : [];
  return [
    "Do not end the turn: you still have open Leader jobs. Run these from E:/Work/apps/AntiFan:",
    ...lines,
    ...waitAny,
    "Stopping is allowed once each job is needs_input, verified, user-approved or closed.",
  ].join("\n");
}

export interface LeakedWorker {
  terminal: string;
  job: string;
  why: "closed" | "replaced";
  runState: string | null;
}

/** The per-terminal OMP run files; `LEADER_RUNS_DIR` is the test seam, as in `leader-job.mjs`. */
export function leaderRunsDir(env: Env = process.env): string {
  const override = env.LEADER_RUNS_DIR?.trim();
  if (override) return path.resolve(override);
  return path.join(path.resolve(env.ANTIFAN_DATA_ROOT?.trim() || DEFAULT_DATA_ROOT), "runtime", "runs");
}

/** `undefined`: no run file, so the terminal is closed. Otherwise its OMP state, `null` when the file cannot say. */
function runStateOf(runsDir: string, terminal: string): string | null | undefined {
  try {
    const state = (JSON.parse(fs.readFileSync(path.join(runsDir, `${terminal}.json`), "utf8")) as { state?: unknown } | null)?.state;
    return typeof state === "string" ? state : null;
  } catch (err) {
    return (err as NodeJS.ErrnoException | undefined)?.code === "ENOENT" ? undefined : null;
  }
}

/**
 * Worker terminals of the Leader's jobs that are open and that nobody needs: every worker of a closed
 * job and the workers a later round replaced. The latest round's worker of an unfinished job is needed,
 * and so is any terminal another unfinished job of the same Leader still uses. Mirrors `liveWorkers` in
 * `scripts/leader/leader-job.mjs`. A job file that cannot be read is skipped: the stop guard fails open.
 */
export function findLeakedWorkers(terminalId: string, env: Env = process.env): LeakedWorker[] {
  const root = leaderJobsRoot(env);
  const runsDir = leaderRunsDir(env);
  let names: string[];
  try {
    names = fs.readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return [];
  }
  const jobs: Array<{ name: string; closed: boolean; terminals: string[] }> = [];
  for (const name of names.sort()) {
    try {
      const job = JSON.parse(fs.readFileSync(path.join(root, name, JOB_FILE), "utf8")) as {
        leader?: { terminal?: unknown };
        state?: unknown;
        workersKept?: unknown;
        rounds?: Array<{ worker?: { terminal?: unknown } }>;
      };
      if (job?.leader?.terminal !== terminalId || typeof job.state !== "string" || job.workersKept === true) continue;
      const rounds = Array.isArray(job.rounds) ? job.rounds : [];
      const terminals = rounds
        .map((round) => round?.worker?.terminal)
        .filter((id): id is string => typeof id === "string" && TERMINAL_ID_RE.test(id));
      jobs.push({ name, closed: job.state === "closed", terminals });
    } catch {
      /* unreadable or corrupt job.json: skipped */
    }
  }
  const inUse = new Set<string>();
  for (const job of jobs) {
    const current = job.terminals[job.terminals.length - 1];
    if (!job.closed && current !== undefined) inUse.add(current);
  }
  const leaked: LeakedWorker[] = [];
  const seen = new Set<string>();
  for (const job of jobs) {
    for (const terminal of job.terminals) {
      if (inUse.has(terminal) || seen.has(terminal)) continue;
      const runState = runStateOf(runsDir, terminal);
      if (runState === undefined) continue;
      seen.add(terminal);
      leaked.push({ terminal, job: job.name, why: job.closed ? "closed" : "replaced", runState });
    }
  }
  return leaked;
}

export function buildLeakReason(leaked: LeakedWorker[]): string {
  const lines = leaked.map((worker) => {
    const why = worker.why === "closed" ? "its job is closed" : "a later round replaced it";
    const busy = worker.runState === "running" ? "; still running: wait for it to settle first" : "";
    return `- ${worker.terminal}: ${why}, OMP ${worker.runState ?? "state unknown"}${busy}`;
  });
  return [
    "Do not end the turn: worker terminals of your jobs are still open and nobody needs them.",
    "Close each with terminal.close {sessionId, removeMintedProject:true}, then confirm with terminal.list {includeBuffer:false} that none is left:",
    ...lines,
    `A terminal of a closed job that must stay open on purpose: ${CLI} close --job <JOB DIR> --keep-workers.`,
  ].join("\n");
}

// ---------------------------------------------------------------------------
// tool_call: Leader work boundary
// ---------------------------------------------------------------------------

export interface LeaderRefusal {
  code: string;
  reason: string;
}

const HAND_OFF = "The Leader only coordinates and verifies: hand this to a worker (put it in the worker prompt and send it with the job's dispatch).";

function refuse(code: string, what: string): LeaderRefusal {
  return { code, reason: `${code}: ${what}. ${HAND_OFF}` };
}

/** `mcp__antifan_browser_anti_sheet_write_cell` | `anti.sheet.write_cell` | `xd://...` -> `anti_sheet_write_cell`. */
export function canonicalTool(name: string): string {
  return String(name ?? "")
    .trim()
    .toLowerCase()
    .replace(/^(?:xd|mcp):\/\//, "")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .replace(/^mcp_antifan_browser_/, "")
    .replace(/^mcp_/, "");
}

const SHEET_WRITERS = ["anti_sheet_write_cell", "anti_sheet_write_range"];
/** Tools that write theme files through a session; a Leader never edits a theme. */
const THEME_WRITERS = ["theme_transaction_write_cas"];

function toolsRegex(names: string[]): RegExp {
  const body = names.map((name) => name.split("_").join("[._]")).join("|");
  return new RegExp(`(?<![a-z0-9])(?:${body})(?![a-z0-9])`, "i");
}
const SHEET_WRITER_TEXT_RE = toolsRegex(SHEET_WRITERS);
const THEME_WRITER_TEXT_RE = toolsRegex(THEME_WRITERS);

interface ResolvedCall {
  tool: string;
  input: Record<string, unknown>;
}

/** A `write xd://<tool>` call is that tool: its name is in the path and its arguments are the JSON content. */
function resolveCall(toolName: string, input: Record<string, unknown>): ResolvedCall {
  const tool = canonicalTool(toolName);
  if (tool === "write") {
    const target = typeof input.path === "string" ? input.path.trim() : "";
    if (DEVICE_PATH_RE.test(target)) {
      const body = typeof input.content === "string" ? input.content : "";
      let parsed: Record<string, unknown> = {};
      try {
        parsed = record(JSON.parse(body));
      } catch {
        /* a body that is not JSON carries no arguments */
      }
      return { tool: canonicalTool(target), input: parsed };
    }
  }
  return { tool, input };
}

function isDirectory(target: string): boolean {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

/**
 * True when `abs` lies in a theme workspace (Shopify or Haravan) and not in the job ledgers. The root
 * `resolveWorkspaceShape` finds must also hold the real theme shape: `templates/` next to one of
 * `layout/`, `sections/`, `snippets/`. A lone `.hrv-sync-state.json` or a stray `templates/` (both sit
 * in the user's home folder) would otherwise turn a whole drive subtree into "a theme".
 */
function isThemePath(abs: string, jobsRoot: string, env: Env): boolean {
  if (isInside(jobsRoot, abs)) return false;
  const start = isDirectory(abs) ? abs : path.dirname(abs);
  const themeRoot = resolveWorkspaceShape(start, env).themeRoot;
  if (themeRoot === null || !isDirectory(path.join(themeRoot, "templates"))) return false;
  return ["layout", "sections", "snippets"].some((sub) => isDirectory(path.join(themeRoot, sub)));
}

const FILE_WRITERS: Record<string, true> = { ...WRITE_TOOLS, file_write: true };

/** File targets a write-class tool names: the path keys, `[path#TAG]` headers and `ast_edit` `paths` (glob prefix). */
function fileTargetsOf(input: Record<string, unknown>): string[] {
  const targets = extractTargetPaths(input).filter((target) => !DEVICE_PATH_RE.test(target));
  if (Array.isArray(input.paths)) {
    for (const entry of input.paths) {
      if (typeof entry !== "string" || entry.trim().length === 0) continue;
      const fixed = entry.trim().replace(/[*?[{].*$/, "");
      targets.push(fixed.length > 0 ? fixed : ".");
    }
  }
  return targets;
}

// A redirect into `/dev/null`, `NUL` or `$null` (and `2>&1`) discards output: it writes nothing into a theme folder.
const SHELL_WRITE_RE =
  /\d?>{1,2}(?!>)(?!&|\s*(?:\/dev\/null|nul|\$null)(?![\w./)-]))|(?:^|[\s;&|()])(?:(?:set-content|add-content|out-file|tee-object|tee|cp|copy|copy-item|mv|move|move-item|rm|del|erase|remove-item|ren|rename-item|new-item|touch|mkdir|md)(?![\w-]))/i;

/** A null-device redirect target swallows output; it can never be a theme file. */
const SHELL_NULL_TARGET_RE = /^(?:\/dev\/null|nul|\$null)$/i;

/** The PowerShell cmdlets that write a file, and their parameters whose value is data or an option, never a path. */
const POWERSHELL_FILE_WRITERS = new Set(["out-file", "set-content", "add-content", "tee-object"]);
const POWERSHELL_NON_PATH_PARAMS = new Set(["-encoding", "-width", "-stream", "-inputobject"]);
const POWERSHELL_PATH_COLON_RE = /^-(?:filepath|path|literalpath|pspath):(.+)$/i;

/**
 * Words with a redirect that the tokenizer left glued to something else cut apart: `2>$null)>` after a subshell
 * and `x>file` inside one word. A `>` after `-`, `=` or `&` (arrows, `&>`) and one a word starts with stay as they are.
 */
function splitGluedRedirects(words: string[], masks: string[]): string[] {
  const out: string[] = [];
  const cut = (word: string, mask: string): void => {
    for (let k = 1; k < word.length; k += 1) {
      if (word.charAt(k) !== ">" || mask.charAt(k) !== "0") continue;
      let j = k;
      while (j > 0 && /\d/.test(word.charAt(j - 1)) && mask.charAt(j - 1) === "0") j -= 1;
      if (j > 0 && !"-=<>&".includes(word.charAt(j - 1))) {
        out.push(word.slice(0, j));
        cut(word.slice(j), mask.slice(j));
        return;
      }
    }
    out.push(word);
  };
  words.forEach((word, index) => cut(word, masks[index] ?? "0".repeat(word.length)));
  return out;
}

/**
 * The shell's write verbs and which operand the shell writes to: create, delete and modify verbs take every
 * operand; `cp` and `copy` only the destination (copying a file out of a theme reads it); moves and renames
 * take both sides (a move removes its source, which is a write into where it came from).
 */
const SHELL_WRITE_TARGETS: Record<string, "all" | "last"> = {
  rm: "all",
  del: "all",
  erase: "all",
  "remove-item": "all",
  touch: "all",
  mkdir: "all",
  md: "all",
  "new-item": "all",
  tee: "all",
  "tee-object": "all",
  "set-content": "all",
  "add-content": "all",
  "out-file": "all",
  mv: "all",
  move: "all",
  "move-item": "all",
  ren: "all",
  "rename-item": "all",
  cp: "last",
  copy: "last",
  "copy-item": "last",
};

/** The redirect operator leading a word (`> out`, `2>>log`, `<<'EOF'`, `&>both.log`, `2>&1`) and what is glued after it. */
function splitRedirect(word: string): { kind: "out" | "in" | "dup" | "heredoc" | null; target: string } {
  if (word.startsWith("&>")) return { kind: "out", target: word.replace(/^&>>?/, "") };
  const m = /^(\d*)(>>|>|<<|<)(.*)$/.exec(word);
  if (m === null) return { kind: null, target: "" };
  const op = m[2] as string;
  const rest = m[3] as string;
  if (op === "<<") return { kind: "heredoc", target: rest };
  if (op === "<") return rest.startsWith("&") ? { kind: "dup", target: "" } : { kind: "in", target: rest };
  return rest.startsWith("&") ? { kind: "dup", target: "" } : { kind: "out", target: rest };
}

/**
 * The unquoted command spans of `line`: `$(...)`, backticks and `(...)` subshells - text the shell runs as a
 * command line of its own. Quoted text is skipped, nesting is counted, and a span left open runs to the line end.
 */
function shellCodeSpans(line: string): string[] {
  const spans: string[] = [];
  let quote = "";
  const skipQuoted = (from: number): number => {
    const open = line.charAt(from);
    let j = from + 1;
    while (j < line.length && line.charAt(j) !== open) j += open === "'" || line.charAt(j) !== "\\" ? 1 : 2;
    return j;
  };
  for (let i = 0; i < line.length && spans.length < 12; i += 1) {
    const ch = line.charAt(i);
    if (quote !== "") {
      if (ch === "\\" && quote !== "'") i += 1;
      else if (ch === quote) quote = "";
      continue;
    }
    if (ch === "\\") {
      i += 1;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "`") {
      const end = line.indexOf("`", i + 1);
      spans.push(line.slice(i + 1, end < 0 ? line.length : end));
      if (end < 0) break;
      i = end;
    } else if ((ch === "$" && line.charAt(i + 1) === "(") || ch === "(") {
      const content = i + (ch === "$" ? 2 : 1);
      let depth = 1;
      let j = content;
      while (j < line.length && depth > 0) {
        const c = line.charAt(j);
        if (c === "'" || c === '"') j = skipQuoted(j) + 1;
        else if (c === "`") {
          const e = line.indexOf("`", j + 1);
          j = e < 0 ? line.length : e + 1;
        } else if ((c === "$" && line.charAt(j + 1) === "(") || c === "(") {
          depth += 1;
          j += c === "$" ? 2 : 1;
        } else if (c === ")") {
          depth -= 1;
          j += 1;
        } else j += 1;
      }
      spans.push(line.slice(content, Math.max(content, j - 1)));
      i = j - 1;
    }
  }
  return spans;
}

/**
 * The theme workspace a shell line writes into, or null. A write verb counts only for its actual target operand:
 * relative operands resolve against the cwd the line runs in (a leading `cd <theme>` moves it), absolute operands
 * resolve themselves, and a bare word inside a quoted argument of a plain program (a `--title "..."` string) is
 * data, never a verb. Code the shell runs itself - `-c` strings of shell interpreters, `$(...)`, backticks and
 * subshells - is re-read as a command line. Best-effort, like everything here: a script (`node x.js`, `sed -i`)
 * that writes the file itself is not a shell verb and is not seen.
 */
function shellWritesTheme(command: string, cwd: string, jobsRoot: string, env: Env, depth = 0): string | null {
  // The line may run in bash or in PowerShell (the hook guards Windows terminals): they read quotes differently
  // (bash escapes with a backslash, PowerShell with a backtick), so it is read both ways and either finding refuses it.
  return shellWritesThemeAs(command, cwd, jobsRoot, env, depth, false) ?? shellWritesThemeAs(command, cwd, jobsRoot, env, depth, true);
}

function shellWritesThemeAs(command: string, cwd: string, jobsRoot: string, env: Env, depth: number, ps: boolean): string | null {
  const line = maskHeredocBodies(command);
  // The regex is only the cheap gate: it must also fire when a verb sits directly behind a quote (the
  // `-c "rm ..."` string), which the per-word analysis below then judges by position, not by this text.
  if (!SHELL_WRITE_RE.test(line) && !SHELL_WRITE_RE.test(line.replace(/["'`]/g, " "))) return null;
  let eff = cwd;
  let checks = 0;
  const writesIntoTheme = (rawToken: string): boolean => {
    // A target glued to the `)` of a subshell or a `;` (`(cmd 2>$null)`) is the word before it.
    const stripped = rawToken.replace(/[);]+$/, "");
    const token = stripped.length > 0 ? stripped : rawToken;
    if (checks >= SHELL_TOKEN_LIMIT || token.length === 0 || token.startsWith("&") || SHELL_NULL_TARGET_RE.test(token)) return false;
    checks += 1;
    return isThemePath(path.resolve(eff, token), jobsRoot, env);
  };
  const quoting = { openGt: false };
  const statements = shellStatements(line, ps, quoting);
  // A quote that never closes and holds a `>` may be a redirect the other reading of the quotes would see.
  if (quoting.openGt) return line.trim().slice(0, 80);
  for (const statement of statements) {
    const words = splitGluedRedirects(statement.words, statement.masks);
    if (words.length === 0) continue;
    const cmdIndex = words.length - leadingCommand(words).length;
    const cmd = verbOf((words[cmdIndex] ?? "") as string);
    const outs: string[] = [];
    const operands: string[] = [];
    let pending: "out" | "skip" | null = null;
    let skipValue = false;
    let skipNoTarget = false;
    let afterClosedTarget = false;
    const skipped: string[] = [];
    for (let i = 0; i < words.length; i += 1) {
      const word = words[i] as string;
      if (skipValue) {
        skipValue = false;
        if (skipNoTarget) skipNoTarget = false;
        else skipped.push(word);
        continue;
      }
      if (afterClosedTarget && i > cmdIndex) {
        // `cmd > $null) assets/a.css`: a word after a redirect target that closed its subshell is not read as plain data.
        outs.push(word);
        continue;
      }
      if (pending !== null) {
        if (pending === "out") {
          outs.push(word);
          if (/[);]$/.test(word)) afterClosedTarget = true;
        }
        pending = null;
        continue;
      }
      const redirect = splitRedirect(word);
      if (redirect.kind !== null) {
        if (redirect.kind === "out") {
          if (redirect.target.length > 0) {
            outs.push(redirect.target);
            if (/[);]$/.test(redirect.target)) afterClosedTarget = true;
          } else pending = "out";
        } else if (redirect.kind !== "dup") {
          pending = "skip"; // `< file` reads a file, `<< TAG` names the here-doc delimiter: neither is a write target
        }
        continue;
      }
      if (i > cmdIndex && POWERSHELL_FILE_WRITERS.has(cmd)) {
        if (POWERSHELL_NON_PATH_PARAMS.has(word.toLowerCase())) {
          skipValue = true; // `-Encoding UTF8`: the value is an option, not a path
          continue;
        }
        if (cmd === "tee-object" && word.toLowerCase() === "-variable") {
          skipValue = true; // names a variable, never a path
          skipNoTarget = true;
          continue;
        }
        const colon = POWERSHELL_PATH_COLON_RE.exec(word);
        if (colon !== null) {
          operands.push(colon[1] as string); // `-FilePath:assets/a.css`
          continue;
        }
      }
      if (i > cmdIndex && !word.startsWith("-")) operands.push(word);
    }
    for (const token of outs) {
      if (writesIntoTheme(token)) return token;
    }
    // The only word after an option that was not a path (`Out-File -Encoding layout/theme.liquid`) is still the target.
    if (operands.length === 0 && outs.length === 0) operands.push(...skipped);
    if (cmd === "cd") {
      const first = operands[0];
      if (first !== undefined) eff = path.resolve(eff, first);
      continue;
    }
    const role = SHELL_WRITE_TARGETS[cmd];
    if (role === "last" && operands.length > 0) {
      if (writesIntoTheme(operands[operands.length - 1] as string)) return operands[operands.length - 1] as string;
    } else if (role !== undefined) {
      for (const token of operands) {
        if (writesIntoTheme(token)) return token;
      }
    } else if (words.some((word, index) => index > cmdIndex && SHELL_WRITE_TARGETS[verbOf(word)] !== undefined)) {
      // A write verb as an argument of another command (`git rm x.liquid`): the verb runs, and any path the
      // statement names is a plausible target of it.
      for (const token of operands) {
        if (writesIntoTheme(token)) return token;
      }
    }
    if (depth < 2) {
      if (NESTED_SHELLS[cmd] === true) {
        for (let i = cmdIndex + 1; i + 1 < words.length; i += 1) {
          if (!NESTED_SHELL_FLAG_RE.test(words[i] as string)) continue;
          const nested = shellWritesTheme(words[i + 1] as string, eff, jobsRoot, env, depth + 1);
          if (nested !== null) return nested;
          i += 1;
        }
      }
      for (const span of shellCodeSpans(statement.raw)) {
        const nested = shellWritesTheme(span, eff, jobsRoot, env, depth + 1);
        if (nested !== null) return nested;
      }
    }
  }
  return null;
}

/** A value a leading shell assignment may carry and still be read as the literal it is: no quote, expansion, escape or operator. */
const LITERAL_VALUE_RE = /^[A-Za-z0-9 _./:=,@%+-]+$/;
const LEADING_ASSIGNMENT_RE = /^[ \t]*([A-Za-z_]\w*)=(?:"([^"$`\\\r\n]*)"|'([^'\r\n]*)'|([^\s"'$`\\;&|<>()*?~{}!]+))[ \t]*(?:;|\r?\n)/;
/** Shell words that can change a variable after the leading assignments (or run text that does), in command position. */
const VARIABLE_MUTATOR_RE =
  /(?:^|[;&|(){\n])[ \t]*(?:(?:builtin|command|time|exec|nohup|then|do|else|!)[ \t]+)*["'\\]*(?:(?:eval|source|export|declare|typeset|readonly|read|mapfile|readarray|getopts|unset|local|let|set|alias|function|trap)(?![\w-])|\.(?=[ \t]))/;

/**
 * The shell line with `$NAME` / `${NAME}` replaced by the literal a leading `NAME=value;` statement gave
 * it, so `LJ="node job.mjs"; $LJ close` is read as `node job.mjs close` rather than as an unknown command
 * word. Only the run of plain assignment statements at the very start of the line counts (they run
 * unconditionally, in this shell, before anything else); a value must be a plain literal; and a name is
 * left alone when the rest of the line assigns it again, loops over it or contains a shell word that can
 * change variables. Everything the shell would run stays in the text, so a theme CLI the variables spell
 * out (`H=hrv; $H theme push`) shows up in the result, and a name this cannot resolve stays unresolved.
 */
function resolveLeadingAssignments(source: string): string {
  const known = new Map<string, string>();
  let rest = source;
  for (;;) {
    const match = LEADING_ASSIGNMENT_RE.exec(rest);
    if (!match) break;
    const name = match[1] ?? "";
    const value = match[2] ?? match[3] ?? match[4] ?? "";
    if (name === "IFS" || !LITERAL_VALUE_RE.test(value)) known.delete(name);
    else known.set(name, value);
    rest = rest.slice(match[0].length);
  }
  if (known.size === 0 || VARIABLE_MUTATOR_RE.test(rest)) return source;
  for (const name of [...known.keys()]) {
    if (new RegExp(`(?<![\\w$])${name}\\s*\\+?=|\\b(?:for|select)\\s+${name}\\b|printf\\s+-v\\s+${name}\\b`).test(rest)) known.delete(name);
  }
  if (known.size === 0) return source;
  const expanded = rest.replace(/\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/g, (whole, braced?: string, bare?: string) => known.get(braced ?? bare ?? "") ?? whole);
  return source.slice(0, source.length - rest.length) + expanded;
}

const THEME_CLI_VERBS = new Set(["hrv", "haravan", "shopify", "sapo"]);
const LEADER_JOB_SCRIPT_RE = /(?:^|[/\\])leader-job\.mjs$/i;
const SHELL_CONTROL_WORDS = new Set(["for", "in", "do", "done", "if", "then", "else", "elif", "fi", "while", "until", "case", "esac", "select", "!"]);
const SAFE_LEADER_WRAPPER_VERBS = new Set(["echo", "printf", "jq", "true", "false", "sleep", "cd", "pwd", "mkdir", "set-location", "sl"]);
const LEADER_JOB_SAFE_SUBCMDS = new Set([
  "init", "fill-task", "dispatch", "quick-dispatch", "help", "worker-status", "status", "next", "needs-me", "ready", "wait", "wait-any",
  "validate-report", "lint-report", "record", "approve", "close", "abandon", "park", "read", "queue",
  "assess", "models", "broadcast", "reply", "questions", "verify-adhoc", "verify-sheet", "worker",
  "answer", "send", "reap", "restore", "deps", "load", "health", "probe",
  "gate-create", "gate-resolve", "gates", "admin-theme-approve", "admin-theme-preflight",
  "intake-check", "baseline-capture", "worktree-check", "worktree-clean", "lessons", "approve-push", "request-show",
]);
const NODE_CODE_EXEC_FLAG_RE = /^(?:-[a-z]*[epr]|--(?:eval|print|require|import|loader|experimental-loader)(?:=|$))/i;

/**
 * True only when a bash snippet exclusively orchestrates `node ...leader-job.mjs <subcmd>` (optionally inside a simple
 * loop/substitution with safe echo/jq helpers) and NEVER invokes a theme CLI verb (`hrv`/`haravan`/`shopify`/`sapo`),
 * nested shell, or arbitrary command — preventing false `REFUSED_LEADER_THEME_CLI` when `--title` mentions "Sapo theme".
 */
function isSafeLeaderJobCliOnly(source: string, depth = 0): boolean {
  if (depth > 2) return false;
  let sawLeaderJob = false;
  for (const statement of shellStatements(source)) {
    const spans = shellCodeSpans(statement.raw);
    let strippedRaw = statement.raw;
    for (const span of spans) {
      if (!isSafeLeaderJobCliOnly(span, depth + 1)) return false;
      sawLeaderJob = true;
      strippedRaw = strippedRaw.replace(`$(${span})`, "__SUB__").replace(`\`${span}\``, "__SUB__");
    }
    const outerWords = spans.length > 0 ? (shellStatements(strippedRaw)[0]?.words ?? []) : statement.words;
    let words = leadingCommand(outerWords);
    while (words.length > 0 && SHELL_CONTROL_WORDS.has(words[0]!.toLowerCase())) {
      const kw = words[0]!.toLowerCase();
      if (kw === "for" || kw === "select") {
        // Skip loop header `for x in a b c` (only variable + literal iteration list, never commands).
        words = [];
        break;
      }
      words = leadingCommand(words.slice(1));
    }
    if (words.length === 0) continue;
    const head = words[0]!;
    const verb = verbOf(head);
    if (THEME_CLI_VERBS.has(verb) || NESTED_SHELLS[verb] === true || verb === "eval" || verb === "exec") return false;
    if (verb === "node") {
      const nodeArgs = words.slice(1);
      const scriptIdxInArgs = nodeArgs.findIndex((w) => !w.startsWith("-"));
      if (scriptIdxInArgs < 0) return false;
      // Reject code-execution / preload flags (`-e`, `--eval`, `-p`, `--print`, `-r`, `--require`, `--import`, `--loader`)
      // before the script path so `node --eval="..." leader-job.mjs` can never bypass theme-CLI refusal.
      for (let i = 0; i < scriptIdxInArgs; i += 1) {
        if (NODE_CODE_EXEC_FLAG_RE.test(nodeArgs[i]!)) return false;
      }
      const scriptArg = nodeArgs[scriptIdxInArgs]!;
      if (!LEADER_JOB_SCRIPT_RE.test(scriptArg)) return false;
      const subcmd = nodeArgs[scriptIdxInArgs + 1]?.toLowerCase() ?? "";
      if (subcmd && !LEADER_JOB_SAFE_SUBCMDS.has(subcmd) && subcmd !== "--help" && subcmd !== "-h") return false;
      sawLeaderJob = true;
      continue;
    }
    if (SAFE_LEADER_WRAPPER_VERBS.has(verb)) continue;
    return false;
  }
  return sawLeaderJob;
}

/** The refusal for a shell line or eval cell that runs the theme CLI with a write-class action. */
function themeCliRefusal(source: string, kind: "bash" | "eval"): LeaderRefusal | null {
  const text = kind === "bash" ? resolveLeadingAssignments(source) : source;
  if (!mentionsThemeCli(text, { auth: false })) return null;
  if (kind === "bash" && isSafeLeaderJobCliOnly(text)) return null;
  if (kind === "eval") {
    // `mentionsThemeCli` reads the cell as shell text, so a JS template literal or a prose "hrv" next to a
    // `${...}` looks like a hidden CLI call. The worker's cell reader tells a string handed to a process
    // from one that is only text; the refusal needs both readings, so it never grows past the plain one.
    if (!SUBPROCESS_RE.test(text) || planEvalThemeCode(text).decision !== "block") return null;
    return refuse(LEADER_GUARD_CODES.THEME_CLI, "this eval cell runs the theme CLI (hrv/haravan/shopify/sapo ... theme). Instead: run a read-only theme command (list, info, help) as one plain bash call, or have a worker run it");
  }
  const plan = classifyThemeLine(text, { auth: false });
  if (plan.decision === "none") return null;
  if (plan.decision === "block") {
    return refuse(
      LEADER_GUARD_CODES.THEME_CLI,
      `'${plan.command}' names the theme CLI in a shape that cannot be read as a plain read-only command (${plan.code}). Use one plain command per call, e.g. hrv theme info -j`,
    );
  }
  for (const cmd of plan.commands) {
    const helpOnly = cmd.flags.some((flag) => flag === "--help" || flag === "-h");
    const syncs = (cmd.action === "dev" || cmd.action === "push") && !helpOnly;
    const planned = planThemeCommand(cmd, null);
    if (!syncs && cmd.cli === "sapo" && sapoIsReadOnly(cmd) && planned.decision === "block" && planned.code === THEME_PUSH_CODES.COMPLEX) {
      // A read-only command that shares its line with another command or a redirect: refused for its shape, not as a write.
      return refuse(LEADER_GUARD_CODES.THEME_CLI, `'${cmd.text.slice(0, 160)}' is read-only but shares its line with another command or a redirect (${planned.code}). Instead: run it as one plain command per bash call`);
    }
    if (syncs || (cmd.cli === "sapo" && !sapoIsReadOnly(cmd)) || planned.decision !== "allow") {
      return refuse(LEADER_GUARD_CODES.THEME_CLI, `'${cmd.text.slice(0, 160)}' changes or syncs a theme. Instead: have a worker run it (terminal.create); a Leader runs only read-only theme commands (list, info, help)`);
    }
  }
  return null;
}

/** Names a tool a Leader never uses (the sheet writers, the theme file writer) inside a bash/eval text. */
function toolNameInTextRefusal(text: string): LeaderRefusal | null {
  if (SHEET_WRITER_TEXT_RE.test(text)) {
    return refuse(LEADER_GUARD_CODES.SHEET_WRITE, "this call writes a Google Sheet cell (anti.sheet.write_cell)");
  }
  if (THEME_WRITER_TEXT_RE.test(text)) {
    return refuse(LEADER_GUARD_CODES.THEME_EDIT, "this call writes a theme file (theme.transaction.write_cas). Instead: have a worker make the edit (terminal.create)");
  }
  return null;
}

/**
 * The refusal for one tool call of a Leader terminal, or null when it may run. Pure over the call plus
 * the filesystem (workspace shape, `expressionFile`); the caller decides that the terminal is a Leader.
 */
export function planLeaderToolCall(
  params: { toolName: string; input: Record<string, unknown>; cwd: string },
  env: Env = process.env,
): LeaderRefusal | null {
  const jobsRoot = leaderJobsRoot(env);
  const call = resolveCall(params.toolName, params.input);
  const { tool, input } = call;

  if (FILE_WRITERS[tool] === true) {
    for (const target of fileTargetsOf(input)) {
      const abs = path.resolve(params.cwd, target);
      if (isThemePath(abs, jobsRoot, env)) {
        return refuse(LEADER_GUARD_CODES.THEME_EDIT, `'${target}' is inside a theme workspace and a Leader never edits theme files. Instead: have a worker make the edit (terminal.create)`);
      }
    }
    return null;
  }

  if (SHEET_WRITERS.includes(tool)) {
    return refuse(LEADER_GUARD_CODES.SHEET_WRITE, "anti.sheet.write_cell writes a cell of the customer's sheet; only a worker writes it (read it back with the leader-job verify-sheet command)");
  }
  if (THEME_WRITERS.includes(tool)) {
    return refuse(LEADER_GUARD_CODES.THEME_EDIT, `'${tool}' writes a theme file and a Leader never edits theme files. Instead: have a worker make the edit (terminal.create)`);
  }

  if (tool === "bash") {
    const command = typeof input.command === "string" ? input.command : "";
    const cwd = typeof input.cwd === "string" && input.cwd.trim().length > 0 ? path.resolve(params.cwd, input.cwd.trim()) : params.cwd;
    const restart = planAppRestartBash(command, readProtectedAntifanPids(env), 0, resolveAppRestartApproval(env).approval);
    if (restart.decision === "block") return { code: restart.code, reason: restart.reason };
    const cli = themeCliRefusal(command, "bash");
    if (cli !== null) return cli;
    const named = toolNameInTextRefusal(command);
    if (named !== null) return named;
    const hit = shellWritesTheme(command, cwd, jobsRoot, env);
    if (hit !== null) return refuse(LEADER_GUARD_CODES.THEME_EDIT, `this shell line writes into a theme workspace ('${hit}'). Instead: have a worker make the change (terminal.create); to only read, drop the write verb or redirect (2>/dev/null is fine)`);
    return null;
  }
  if (tool === "eval") {
    const code = typeof input.code === "string" ? input.code : "";
    const restart = planAppRestartEval(code, readProtectedAntifanPids(env), 0, resolveAppRestartApproval(env).approval);
    if (restart.decision === "block") return { code: restart.code, reason: restart.reason };
    return themeCliRefusal(code, "eval") ?? toolNameInTextRefusal(code);
  }
  return null;
}

// ---------------------------------------------------------------------------
// tool_call and session_stop: decide, don't ask
// ---------------------------------------------------------------------------

/**
 * The only reasons a Leader stops to ask the owner, the stop conditions of the ak-atoz skill (gate 3); owner
 * Tài, 29/11/2026: "Bạn là leader mà, tự quyết những gì tốt nhất tới khi hoàn thành mục tiêu của tôi chứ?".
 */
export const LEADER_STOP_CLASSES = {
  destructive: "a destructive or irreversible action the brief did not name",
  scope: "a change to a Done-means item, or leaving the brief's scope or repository",
  money: "spending money or sending a message on the owner's behalf",
  unexplained: "a failure still unexplained after a worker's diagnosis and kongming",
  prereq: "a prerequisite proved invalid at use (wrong password, revoked grant, a login the # LOGIN block cannot do; a dead hrv token is not one)",
} as const;

const STOP_LINE_RE = new RegExp(`^stop\\s*:\\s*(?:${Object.keys(LEADER_STOP_CLASSES).join("|")})(?![a-z0-9_-])`, "i");

/** True when a line of `text` declares `stop: <class>`; an HTML tag (an `ask` form) ends a line, a list or quote marker may lead it. */
export function declaresStopClass(text: string): boolean {
  return text
    .replace(/<[^>]*>/g, "\n")
    .split(/\r?\n/)
    .some((line) => STOP_LINE_RE.test(line.replace(/^[\s>*`_-]+/, "")));
}

/** Every string inside a tool input (an `ask` form, a question list, a plain question), depth-bounded. */
function inputText(value: unknown, depth = 0): string {
  if (typeof value === "string") return value;
  if (depth > 6 || !value || typeof value !== "object") return "";
  return Object.values(value as Record<string, unknown>)
    .map((item) => inputText(item, depth + 1))
    .join("\n");
}

function askRefusal(what: string): LeaderRefusal {
  const code = LEADER_GUARD_CODES.ASK_REVERSIBLE;
  const classes = Object.entries(LEADER_STOP_CLASSES)
    .map(([name, when]) => `${name} (${when})`)
    .join("; ");
  return {
    code,
    reason: `${code}: ${what}. A Leader decides inside the owner's brief: pick the safest option yourself, state it with a one-line reason, keep going, and list every such decision in the final report. Ask the owner only on one of these stop conditions, named on its own line \`stop: <class>\` in the question: ${classes}.`,
  };
}

/** The refusal for a Leader's call of a tool that asks the user and names no stop condition, or null. */
export function planLeaderAsk(params: { toolName: string; input: Record<string, unknown> }): LeaderRefusal | null {
  if (!isAskTool(params.toolName) || declaresStopClass(inputText(params.input))) return null;
  return askRefusal("this asks the owner for a decision the Leader makes itself");
}

/** The text blocks of an assistant message (`content` is a string or an array of blocks). */
function assistantText(message: unknown): string {
  const content = record(message).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map(record)
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text as string)
    .join("\n");
}

/** `last_assistant_message` of a `session_stop` event, else the last assistant entry of its `messages`. */
function lastAssistantMessage(event: Record<string, unknown>): unknown {
  if (event.last_assistant_message !== undefined) return event.last_assistant_message;
  const messages = Array.isArray(event.messages) ? event.messages : [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (record(messages[index]).role === "assistant") return messages[index];
  }
  return undefined;
}

/** The last line that holds text ends with a question mark; closing emphasis, quotes and brackets are ignored. */
function endsWithQuestion(text: string): boolean {
  const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
  const last = lines[lines.length - 1] ?? "";
  return /[?？]$/u.test(last.replace(/[\s*_`"'”’)\]]+$/u, ""));
}

/**
 * The refusal for a Leader turn that ends with a question to the owner and names no stop condition, or null.
 * A turn a stop hook already continued (`stop_hook_active`) is let through: a forced continuation is never
 * refused twice, so this cannot trap the session.
 */
export function planLeaderStopQuestion(event: Record<string, unknown>): LeaderRefusal | null {
  if (event.stop_hook_active === true) return null;
  const text = assistantText(lastAssistantMessage(event));
  if (!endsWithQuestion(text) || declaresStopClass(text)) return null;
  return askRefusal("this turn ends with a question to the owner (nothing left to decide: end the turn without one)");
}

// ---------------------------------------------------------------------------
// tool_call: investigation budget
// ---------------------------------------------------------------------------

/** Investigation calls a Leader may make between two worker dispatches; the next one is refused. */
export const LEADER_INVESTIGATE_LIMIT = 4;

/** Visible characters a `terminal.write` text needs before it counts as handing work to a worker. */
export const LEADER_DISPATCH_MIN_CHARS = 16;

/** Exact single-file reads that stay free per dispatch window, and the largest file that qualifies. */
export const LEADER_EXACT_READ_LIMIT = 8;
export const LEADER_EXACT_READ_MAX_BYTES = 2 * 1024 * 1024;

/**
 * Where a Leader reads freely: its job ledger, the AntiFan data root, OMP config and skills, and the
 * Leader's own skill text and scripts. The job ledger and the data root also follow `LEADER_JOBS_ROOT`
 * and `ANTIFAN_DATA_ROOT`. Past OMP sessions (`<.omp>/agent/sessions`) are carved out of `.omp`: mining
 * them is investigating.
 */
export const LEADER_READ_ALLOW_ROOTS = [
  "E:/Work/scratch/leader",
  "E:/Work/.antifan-data",
  "C:/Users/Admin/.omp",
  "E:/Work/apps/AntiFan/skills",
  "E:/Work/apps/AntiFan/scripts/leader",
  // The ledgers, loop logs and night STATE files the Leader keeps for the Gác channels it runs: reading its own books is not investigating.
  "E:/Work/Gác/plans/reports/muagi",
  "E:/Work/Gác/plans/reports/engage",
  "E:/Work/Gác/scratch/tap-night-261115",
] as const;

/** Internal URIs are free to read; any other URL (`https://`, `pr://`, `ssh://` ...) is not a local path and is not. */
const FREE_URI_RE = /^(?:skill|xd|memory|local|out|agent|proc|history|artifact):\/\//i;
const ANY_URI_RE = /^[a-z][a-z0-9+.-]+:\/\//i;

const INVESTIGATE_HAND_OFF =
  'Bạn là Leader (điều phối). Đừng tự điều tra/làm việc: viết "Bước 0: điều tra và báo cáo" vào prompt rồi `terminal.create` một worker. Các tool điều phối vẫn dùng bình thường.';

const INVESTIGATE_PATH_TOOLS: Record<string, true> = { read: true, grep: true, glob: true, lsp: true, ast_edit: true };

/** Programs that list or search files. A Leader's own commands (`node scripts/leader/...`) never start with one. */
const FILE_READ_VERBS: Record<string, true> = {
  rg: true,
  grep: true,
  egrep: true,
  fgrep: true,
  findstr: true,
  "select-string": true,
  sls: true,
  cat: true,
  type: true,
  head: true,
  tail: true,
  more: true,
  less: true,
  bat: true,
  wc: true,
  "get-content": true,
  gc: true,
  ls: true,
  dir: true,
  tree: true,
  find: true,
  fd: true,
  "get-childitem": true,
  gci: true,
};
/** For these the first operand is the pattern, not a path. */
const PATTERN_FIRST_VERBS: Record<string, true> = { rg: true, grep: true, egrep: true, fgrep: true, findstr: true, "select-string": true, sls: true, fd: true };
const CD_VERBS: Record<string, true> = { cd: true, chdir: true, pushd: true, "set-location": true, sl: true };
const NESTED_SHELLS: Record<string, true> = { bash: true, sh: true, zsh: true, pwsh: true, powershell: true, cmd: true };
const NESTED_SHELL_FLAG_RE = /^(?:-[a-z]*c|-command|\/[ck])$/i;
const SHELL_PREFIXES: Record<string, true> = { env: true, time: true, nohup: true, command: true, exec: true, sudo: true };
const PATH_LIKE_RE = /[\\/]|^~|^\.{1,2}$|^[A-Za-z]:|\.[A-Za-z0-9]+$/;

/** Inspecting git subcommands. Merging, worktree add/remove, commit, push ... are the Leader's integration steps, not investigating. */
const GIT_INSPECT_SUBCOMMANDS: Record<string, true> = {
  log: true,
  status: true,
  diff: true,
  show: true,
  blame: true,
  grep: true,
  "ls-files": true,
  "ls-tree": true,
  "rev-parse": true,
  "rev-list": true,
  shortlog: true,
  reflog: true,
  "cat-file": true,
  describe: true,
  "show-ref": true,
  "for-each-ref": true,
  "diff-tree": true,
  whatchanged: true,
};
const GIT_OPTIONS_WITH_VALUE: Record<string, true> = { "-C": true, "-c": true, "--git-dir": true, "--work-tree": true, "--namespace": true, "--exec-path": true };
const GIT_BRANCH_WRITE_FLAG_RE = /^-(?:[dDmMcCuf]|-(?:delete|move|copy|force|set-upstream-to|unset-upstream|edit-description))/;

const EVAL_ARCHIVE_RE = /(?<![\w.$\\/-])archive\s*\.\s*[A-Za-z_]\w*\s*\(/;
const SESSIONS_PATH_RE = /\.omp[\\/]+(?:profiles[\\/]+[^\\/]+[\\/]+)?agent[\\/]+sessions/i;
const EVAL_WEB_RE = /\btool\s*\.\s*web_search\s*\(/;
const EVAL_READ_CALL_RE =
  /\b(?:open|read|read_text|read_bytes|readlines|readFile|readFileSync|readdir|readdirSync|listdir|scandir|walk|glob|rglob|iterdir)\s*\(|\bBun\s*\.\s*(?:file|Glob)\b|\bfs\s*\.|\btool\s*\.\s*(?:read|grep|glob|lsp|ast_edit)\s*\(/;
const ABSOLUTE_PATH_RE = /(?<!\w)(?:[A-Za-z]:[\\/]|~[\\/])[^\s"'`<>|?*)\]}]+/g;
const EVAL_SHELL_VERB_RE = /(?:^|\s)(git|rg|grep|egrep|fgrep|cat|ls|find|fd|head|tail|findstr|get-content|get-childitem|select-string)(?=\s|$)/gi;

function readRoots(env: Env): { allow: string[]; deny: string[] } {
  const allow: string[] = [...LEADER_READ_ALLOW_ROOTS, leaderJobsRoot(env), path.join(os.homedir(), ".omp")];
  const data = env.ANTIFAN_DATA_ROOT?.trim();
  if (data) allow.push(data);
  const deny = allow.filter((root) => path.basename(root) === ".omp").map((root) => path.join(root, "agent", "sessions"));
  return { allow, deny };
}

function expandHome(target: string): string {
  return /^~(?:[\\/]|$)/.test(target) ? path.join(os.homedir(), target.slice(1)) : target;
}

/** Past OMP sessions by name or by deny root; the string test that `readFree` and the exact-read check share. */
function inSessions(abs: string, deny: string[]): boolean {
  return SESSIONS_PATH_RE.test(abs) || deny.some((root) => isInside(root, abs));
}

/**
 * Whether the path, once symlinks, junctions and 8.3 short names are resolved, lands in past OMP sessions.
 * `missing` is what to answer when the path does not exist (a path that cannot be resolved has nothing to leak).
 */
function realPathInSessions(abs: string, deny: string[], missing: boolean): boolean {
  let real: string;
  try {
    real = fs.realpathSync.native(abs);
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "ENOENT" || (err as NodeJS.ErrnoException)?.code === "ENOTDIR" ? missing : true;
  }
  const realDeny = deny.map((root) => {
    try {
      return fs.realpathSync.native(root);
    } catch {
      return root;
    }
  });
  return inSessions(real, [...deny, ...realDeny]);
}

/** True when a Leader may read `target` (a path, a glob or a URL as a tool names it) without it counting. */
function readFree(target: string, cwd: string, env: Env): boolean {
  if (FREE_URI_RE.test(target)) return true;
  if (ANY_URI_RE.test(target)) return false;
  const base = expandHome(target.replace(/[*?[{].*$/, ""));
  const abs = path.resolve(cwd, base.length > 0 ? base : ".");
  const roots = readRoots(env);
  if (inSessions(abs, roots.deny)) return false;
  if (!roots.allow.some((root) => isInside(root, abs))) return false;
  return !realPathInSessions(abs, roots.deny, false);
}

function pathEntries(value: unknown): string[] {
  return typeof value === "string" ? value.split(";").map((entry) => entry.trim()).filter((entry) => entry.length > 0 && !entry.startsWith("!")) : [];
}

/** The files or folders an investigation tool looks into; the session cwd stands in where the tool defaults to it. */
function investigateTargets(tool: string, input: Record<string, unknown>, cwd: string): string[] {
  if (tool === "read") return extractTargetPaths(input);
  if (tool === "grep" || tool === "glob") {
    const entries = pathEntries(input.path);
    return entries.length > 0 ? entries : [cwd];
  }
  if (tool === "lsp") {
    const file = typeof input.file === "string" ? input.file.trim() : "";
    return file === "*" ? [cwd] : file.length > 0 ? [file] : [];
  }
  return Array.isArray(input.paths)
    ? input.paths.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0).map((entry) => entry.trim())
    : [];
}

interface ShellStatement {
  words: string[];
  /** The stage filters the previous stage's output (it follows a `|`) instead of reading a file of its own. */
  piped: boolean;
  /** The statement's source text (quotes included), so command spans inside it can be found. */
  raw: string;
  /** Per word, one `1` for each character that sat inside quotes and one `0` for each that did not. */
  masks: string[];
}

/** Splits a shell line into statements (`;` `&&` `||` `&` newline) and pipeline stages (`|`) outside quotes. */
function shellStatements(line: string, ps = false, info?: { openGt: boolean }): ShellStatement[] {
  const statements: ShellStatement[] = [];
  let words: string[] = [];
  let masks: string[] = [];
  let word = "";
  let mask = "";
  let started = false;
  let quote = "";
  let ansi = false;
  let quoteStart = 0;
  let piped = false;
  let start = 0;
  const endWord = (): void => {
    if (started) {
      words.push(word);
      masks.push(mask);
    }
    word = "";
    mask = "";
    started = false;
  };
  const endStatement = (nextPiped: boolean, at: number): void => {
    endWord();
    if (words.length > 0) statements.push({ words, piped, raw: line.slice(start, at), masks });
    words = [];
    masks = [];
    start = at;
    piped = nextPiped;
  };
  for (let i = 0; i < line.length && statements.length < SHELL_TOKEN_LIMIT; i += 1) {
    const ch = line.charAt(i);
    if (ps && ch === "`" && quote !== "'" && i + 1 < line.length) {
      // PowerShell's escape: the next character is plain data, a quote included; its backslash is an ordinary character.
      word += line.charAt(i + 1);
      mask += quote.length > 0 ? "1" : "0";
      started = true;
      i += 1;
    } else if (quote.length > 0) {
      const next = line.charAt(i + 1);
      if (!ps && ch === "\\" && i + 1 < line.length && ((quote === '"' && '"\\$`'.includes(next)) || ansi)) {
        // Inside "..." a backslash escapes " \ $ and `; inside $'...' it escapes any character: neither closes the quote.
        word += next;
        mask += "1";
        i += 1;
      } else if (ch === quote) {
        quote = "";
        ansi = false;
      } else {
        word += ch;
        mask += "1";
      }
    } else if (!ps && ch === "\\" && (line.charAt(i + 1) === '"' || line.charAt(i + 1) === "'")) {
      word += line.charAt(i + 1); // an escaped quote outside quotes is a plain character
      mask += "0";
      started = true;
      i += 1;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      quoteStart = i;
      ansi = !ps && ch === "'" && word.endsWith("$");
      started = true;
    } else if (ch === "\n" || ch === "\r" || ch === ";") {
      endStatement(false, i + 1);
    } else if (ch === "|") {
      const double = line.charAt(i + 1) === "|";
      if (double) i += 1;
      endStatement(!double, i + 1);
    } else if (ch === "&") {
      const prev = line.charAt(i - 1);
      const next = line.charAt(i + 1);
      if (next === "&") {
        i += 1;
        endStatement(false, i + 1);
      } else if (prev === ">" || prev === "<" || next === ">") {
        word += ch;
        mask += "0";
        started = true;
      } else if (words.length > 0 || started) {
        endStatement(false, i + 1);
      }
    } else if (/\s/.test(ch)) {
      endWord();
    } else {
      word += ch;
      mask += "0";
      started = true;
    }
  }
  if (info !== undefined && quote.length > 0 && line.indexOf(">", quoteStart) >= 0) info.openGt = true;
  endStatement(false, line.length);
  return statements;
}

function verbOf(word: string): string {
  const base = word.replace(/\\/g, "/").split("/").pop() ?? word;
  return base.toLowerCase().replace(/\.(?:exe|cmd|bat|ps1|com)$/, "");
}

/** The command of a statement: past `NAME=value` assignments and wrappers such as `env`, `time`, `sudo`. */
function leadingCommand(words: string[]): string[] {
  let i = 0;
  while (i < words.length) {
    const word = words[i] as string;
    if (/^[A-Za-z_]\w*=/.test(word) || SHELL_PREFIXES[verbOf(word)] === true) i += 1;
    else break;
  }
  return words.slice(i);
}

/** Drops redirections (`> file`, `>file`, `2>&1`, `<<EOF`) so their targets are not mistaken for operands. */
function withoutRedirects(words: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i] as string;
    const redirect = /^(?:\d*[<>]{1,2}&?\d*|&>>?)(.*)$/.exec(word);
    if (redirect === null) {
      out.push(word);
    } else if ((redirect[1] as string).length === 0 && !/&\d*$/.test(word)) {
      i += 1;
    }
  }
  return out;
}

function gitInvestigation(args: string[]): string | null {
  let i = 0;
  while (i < args.length) {
    const arg = args[i] as string;
    if (GIT_OPTIONS_WITH_VALUE[arg] === true) i += 2;
    else if (arg.startsWith("-")) i += 1;
    else break;
  }
  const sub = args[i];
  if (sub === undefined) return null;
  const rest = args.slice(i + 1);
  const inspects =
    GIT_INSPECT_SUBCOMMANDS[sub] === true ||
    (sub === "worktree" && rest[0] === "list") ||
    (sub === "stash" && (rest[0] === "list" || rest[0] === "show")) ||
    (sub === "branch" && !rest.some((arg) => !arg.startsWith("-") || GIT_BRANCH_WRITE_FLAG_RE.test(arg)));
  // Where HEAD is (`rev-parse`, `branch --show-current`): the Leader's integration bookkeeping, not an investigation.
  const headOnly = sub === "rev-parse" || (sub === "branch" && rest.length === 1 && rest[0] === "--show-current");
  return inspects && !headOnly ? `git ${sub}` : null;
}

function fileReadInvestigation(verb: string, args: string[], cwd: string, env: Env): string | null {
  if (FILE_READ_VERBS[verb] !== true) return null;
  const words = withoutRedirects(args);
  let operands: string[];
  if (verb === "find") {
    const end = words.findIndex((word) => word.startsWith("-") || word === "(" || word === "\\(" || word === "!");
    operands = end < 0 ? words : words.slice(0, end);
  } else {
    operands = words.filter((word) => !word.startsWith("-"));
    if (PATTERN_FIRST_VERBS[verb] === true && operands.length > 1) operands = operands.slice(1);
  }
  const targets = operands.filter((word) => PATH_LIKE_RE.test(word));
  for (const target of targets.length > 0 ? targets : ["."]) {
    if (!readFree(target, cwd, env)) return `${verb} ${target}`.slice(0, 160);
  }
  return null;
}

/**
 * The investigation a shell line performs, or null. Only the first stage of a pipeline reads (a
 * `| rg ok` filters another command's output), `cd` moves the directory later statements run in, and
 * `bash -c` / `powershell -Command` bodies are read too.
 */
function shellInvestigation(line: string, cwd: string, env: Env, depth = 0): string | null {
  let here = cwd;
  for (const statement of shellStatements(line)) {
    if (statement.piped) continue;
    const words = leadingCommand(statement.words);
    const head = words[0];
    if (head === undefined) continue;
    const verb = verbOf(head);
    const args = words.slice(1);
    if (CD_VERBS[verb] === true) {
      const dest = args.find((arg) => !arg.startsWith("-") && arg.toLowerCase() !== "/d");
      if (dest !== undefined) here = path.resolve(here, expandHome(dest));
      continue;
    }
    if (NESTED_SHELLS[verb] === true) {
      const flag = args.findIndex((arg) => NESTED_SHELL_FLAG_RE.test(arg));
      if (flag >= 0 && depth < 2) {
        const hit = shellInvestigation(args.slice(flag + 1).join(" "), here, env, depth + 1);
        if (hit !== null) return hit;
      }
      continue;
    }
    const hit = verb === "git" ? gitInvestigation(args) : fileReadInvestigation(verb, args, here, env);
    if (hit !== null) return hit;
  }
  return null;
}

/**
 * The investigation an eval cell performs, or null: `archive.*`, past OMP sessions, a web search, a
 * subprocess that runs a file-reading program, or a file read on a path literal outside the allow-list.
 */
function evalInvestigation(code: string, cwd: string, env: Env): string | null {
  if (EVAL_ARCHIVE_RE.test(code)) return "eval archive.*";
  if (SESSIONS_PATH_RE.test(code)) return "eval ~/.omp/agent/sessions";
  if (EVAL_WEB_RE.test(code)) return "eval web_search";
  if (SUBPROCESS_RE.test(code)) {
    // Put every quote, bracket and comma between words, so ["git", "-C", p, "log"] and "git -C p log" read alike.
    const flat = code.replace(/\b[rbfu]{1,2}(?=["'])/gi, "").replace(/[[\](){}'"`,!%]/g, " ");
    for (const match of flat.matchAll(EVAL_SHELL_VERB_RE)) {
      const start = (match.index ?? 0) + match[0].length - (match[1] as string).length;
      const hit = shellInvestigation(flat.slice(start).split(/\r?\n/, 1)[0] ?? "", cwd, env);
      if (hit !== null) return `eval ${hit}`;
    }
  }
  if (EVAL_READ_CALL_RE.test(code)) {
    for (const literal of code.match(ABSOLUTE_PATH_RE) ?? []) {
      if (!readFree(literal, cwd, env)) return `eval reads ${literal}`.slice(0, 160);
    }
  }
  return null;
}

/**
 * A literal local path to an image (a screenshot the Leader's own QA captured), selectors allowed. Looking at a
 * rendered capture is not looking into the work's source, so it never spends the investigation budget (user,
 * 23/11/2026: "Leader mới là người review/QA lại"). Past OMP sessions and URLs are not covered.
 */
const SCREENSHOT_FILE_RE = /\.(?:png|jpe?g|webp|gif)(?::(?:raw|[\d,+-]+))*$/i;
function isScreenshotRead(target: string): boolean {
  const t = target.trim();
  return SCREENSHOT_FILE_RE.test(t) && !ANY_URI_RE.test(t) && !/[*?[{]/.test(t) && !SESSIONS_PATH_RE.test(t);
}

/**
 * What a call investigates, or null when it is not investigating: a native read-class tool (or its
 * `write xd://` spelling) on a path outside `LEADER_READ_ALLOW_ROOTS`, a shell or eval line that looks
 * into files or history, or a web search. Pure over the call plus the filesystem-free path rules.
 */
export function investigationLabel(
  params: { toolName: string; input: Record<string, unknown>; cwd: string },
  env: Env = process.env,
): string | null {
  const { tool, input } = resolveCall(params.toolName, record(params.input));
  if (tool === "web_search") return "web_search";
  if (INVESTIGATE_PATH_TOOLS[tool] === true) {
    for (const target of investigateTargets(tool, input, params.cwd)) {
      if (tool === "read" && isScreenshotRead(target)) continue;
      if (!readFree(target, params.cwd, env)) return `${tool} ${target}`.slice(0, 160);
    }
    return null;
  }
  if (tool === "bash") {
    const command = typeof input.command === "string" ? input.command : "";
    const cwd = typeof input.cwd === "string" && input.cwd.trim().length > 0 ? path.resolve(params.cwd, input.cwd.trim()) : params.cwd;
    return shellInvestigation(resolveLeadingAssignments(command), cwd, env);
  }
  if (tool === "eval") return evalInvestigation(typeof input.code === "string" ? input.code : "", params.cwd, env);
  return null;
}

/**
 * True when a read call names exactly one existing regular file by a literal local path (selectors
 * such as `:10-40` or `:raw` allowed) that fits `LEADER_EXACT_READ_MAX_BYTES` and is not a past OMP
 * session. Touches the filesystem and fails closed: a path that cannot be statted is not exact.
 */
export function isExactFileRead(
  params: { toolName: string; input: Record<string, unknown>; cwd: string },
  env: Env = process.env,
): boolean {
  try {
    const { tool, input } = resolveCall(params.toolName, record(params.input));
    if (tool !== "read") return false;
    const targets = extractTargetPaths(input);
    if (targets.length !== 1) return false;
    let target = (targets[0] as string).trim();
    if (target.length === 0 || ANY_URI_RE.test(target) || /[*?[{]/.test(target)) return false;
    for (let next = target.replace(/:(?:raw|[\d,+-]+)$/i, ""); next !== target; next = target.replace(/:(?:raw|[\d,+-]+)$/i, "")) target = next;
    if (target.length === 0 || /[*?[{]/.test(target) || SESSIONS_PATH_RE.test(target)) return false;
    const abs = path.resolve(params.cwd, expandHome(target));
    const deny = readRoots(env).deny;
    if (inSessions(abs, deny)) return false;
    const stat = fs.statSync(abs);
    if (!stat.isFile() || stat.size > LEADER_EXACT_READ_MAX_BYTES) return false;
    return !realPathInSessions(abs, deny, true);
  } catch {
    return false;
  }
}

/** A report's first line, as `scripts/leader/report.mjs` requires it. */
const REPORT_STATUS_RE = /^STATUS:\s*(?:DONE|PENDING|NEEDS_INPUT|FAILED)\s*$/;
/** The single ```json fence of a report (the validator rejects zero and several). */
const REPORT_JSON_RE = /^[ \t]{0,3}```json[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]{0,3}```[ \t]*$/gm;

/** The `leader-report/1` object of a report file, or null when the file is not one. */
function reportObject(text: string): Record<string, unknown> | null {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  if (!REPORT_STATUS_RE.test(src.split(/\r?\n/, 1)[0] ?? "")) return null;
  const blocks = [...src.matchAll(REPORT_JSON_RE)];
  if (blocks.length !== 1) return null;
  try {
    const parsed: unknown = JSON.parse(blocks[0]?.[1] ?? "");
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** A path as this guard compares it: absolute, one separator, case folded (the filesystem ignores case). */
function pathKey(target: string): string {
  return path.resolve(target).replace(/\\/g, "/").toLowerCase();
}

/** `E:/x/a.md:12-40:raw` -> `E:/x/a.md`: the read tool's line and raw selectors are not part of the name. */
function withoutReadSelector(target: string): string {
  let text = target.trim().replace(/^["'`]+|["'`]+$/g, "");
  for (let next = text.replace(/:(?:raw|[\d,+-]+)$/i, ""); next !== text; next = text.replace(/:(?:raw|[\d,+-]+)$/i, "")) text = next;
  return text;
}

/** True when a report string reads as a local path: a drive letter, UNC, `~`, a separator, or a bare file name with an extension. */
function looksLikePath(text: string): boolean {
  return (
    /^[A-Za-z]:[\\/]/.test(text) ||
    /^\\\\/.test(text) ||
    /^~[\\/]/.test(text) ||
    /[\\/]/.test(text) ||
    /^[^\\/:*?"<>|\s]+\.[A-Za-z0-9]{1,8}$/.test(text)
  );
}

/**
 * The files a report hands over: `files[]`, `handover.backup` and every local path named inside a
 * `handover.checks` entry. An absolute path stands as written; a relative one (a theme path such as
 * `assets/slider.css`) is resolved against the directory the job's worker ran in, so it matches the
 * file the worker actually edited and never another shop's copy of the same name.
 */
function handoverPaths(report: Record<string, unknown>, workspace: string | null): string[] {
  const out: string[] = [];
  const add = (value: unknown): void => {
    if (typeof value !== "string") return;
    const text = withoutReadSelector(value);
    if (text.length === 0 || ANY_URI_RE.test(text) || /[*?[{]/.test(text) || !looksLikePath(text)) return;
    const expanded = expandHome(text);
    if (path.isAbsolute(expanded)) out.push(pathKey(expanded));
    else if (workspace !== null) out.push(pathKey(path.resolve(workspace, expanded)));
  };
  if (Array.isArray(report.files)) for (const file of report.files) add(file);
  const handover = record(report.handover);
  add(handover.backup);
  if (Array.isArray(handover.checks)) {
    for (const check of handover.checks) {
      for (const value of Object.values(record(check))) add(value);
    }
  }
  return out;
}

/** The newest report file among `reportPaths` that exists, parsed; null when there is none or it does not parse. */
function newestReportObject(reportPaths: string[]): Record<string, unknown> | null {
  let newest: { path: string; mtimeMs: number } | null = null;
  for (const file of reportPaths) {
    try {
      const stat = fs.statSync(file);
      if (!stat.isFile()) continue;
      if (newest === null || stat.mtimeMs > newest.mtimeMs) newest = { path: file, mtimeMs: stat.mtimeMs };
    } catch {
      /* a round whose report is not on disk yet */
    }
  }
  if (newest === null) return null;
  try {
    return reportObject(fs.readFileSync(newest.path, "utf8"));
  } catch {
    return null;
  }
}

/** The directory the job's newest worker ran in, from its OMP run file; null once that terminal is gone. */
function jobWorkspace(workerTerminal: string | null, env: Env): string | null {
  if (workerTerminal === null) return null;
  try {
    const run = JSON.parse(fs.readFileSync(path.join(leaderRunsDir(env), `${workerTerminal}.json`), "utf8")) as { cwd?: unknown } | null;
    const cwd = typeof run?.cwd === "string" ? run.cwd.trim() : "";
    return cwd.length > 0 ? path.resolve(expandHome(cwd)) : null;
  } catch {
    return null;
  }
}

/**
 * The files the open `leaderQa` jobs of this Leader handed over in their newest report (user,
 * 23/11/2026: "Leader mới là người review/QA lại", so the Leader reading what a worker named is
 * the review, not an investigation). Empty when there is no such job, no report on disk, the newest
 * report does not parse, or a relative name has no workspace to resolve against: every one of those
 * fails closed to the budget.
 */
export function handedOverFiles(terminalId: string, env: Env = process.env): Set<string> {
  const out = new Set<string>();
  for (const job of findOpenJobs(terminalId, env)) {
    if (!job.leaderQa) continue;
    const report = newestReportObject(job.reportPaths);
    if (report === null) continue;
    for (const key of handoverPaths(report, jobWorkspace(job.workerTerminal, env))) out.add(key);
  }
  return out;
}

/**
 * True when a `read` or `grep` looks at exactly the files a `leaderQa` report handed over: every
 * target is a literal local path (no glob, URL, internal URI or past OMP session) that resolves to
 * one of them and exists as a regular file. A directory, a glob or a missing file is not a hand-over.
 */
export function isHandedOverRead(
  params: { toolName: string; input: Record<string, unknown>; cwd: string },
  env: Env = process.env,
): boolean {
  try {
    const { tool, input } = resolveCall(params.toolName, record(params.input));
    if (tool !== "read" && tool !== "grep") return false;
    const targets = investigateTargets(tool, input, params.cwd);
    if (targets.length === 0) return false;
    const terminalId = env.ANTIFAN_TERMINAL_SESSION_ID?.trim();
    if (!terminalId) return false;
    const files = handedOverFiles(terminalId, env);
    if (files.size === 0) return false;
    return targets.every((target) => {
      const text = withoutReadSelector(target);
      if (text.length === 0 || ANY_URI_RE.test(text) || /[*?[{]/.test(text)) return false;
      const abs = path.resolve(params.cwd, expandHome(text));
      if (SESSIONS_PATH_RE.test(abs)) return false;
      if (!files.has(pathKey(abs))) return false;
      try {
        return fs.statSync(abs).isFile();
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

function investigateRefusal(label: string, limit: number): LeaderRefusal {
  return {
    code: LEADER_GUARD_CODES.INVESTIGATE,
    reason: `${LEADER_GUARD_CODES.INVESTIGATE}: ${INVESTIGATE_HAND_OFF} (${limit} lệnh điều tra đã dùng từ lần giao việc gần nhất - terminal.create một pane mới, hoặc terminal.write written:true có input/text kết thúc bằng xuống dòng hay message, từ ${LEADER_DISPATCH_MIN_CHARS} ký tự, vào pane đang chạy agent (hoặc dòng omp ... "@<file prompt>"); phím bấm, chữ ngắn, chữ chưa Enter hay chữ gõ vào shell trần không tính; đọc đúng một file cục bộ ≤ 2 MiB (không phải phiên cũ) miễn phí tối đa ${LEADER_EXACT_READ_LIMIT} lần mỗi lượt; file tạm của Leader đặt dưới ${LEADER_READ_ALLOW_ROOTS[0]}/ - đọc ở đó miễn phí; với job có job.leaderQa, read/grep đúng các file report bàn giao (files[], handover.backup, handover.checks) cũng miễn phí; lệnh bị chặn: ${label})`,
  };
}

function createInvestigateBudget(limit: number = LEADER_INVESTIGATE_LIMIT): {
  spend(label: string | null, exactFree?: boolean): LeaderRefusal | null;
  reset(): void;
} {
  let used = 0;
  let exactUsed = 0;
  return {
    spend(label, exactFree = false) {
      if (label === null) return null;
      if (exactFree && exactUsed < LEADER_EXACT_READ_LIMIT) {
        exactUsed += 1;
        return null;
      }
      if (used >= limit) return investigateRefusal(label, limit);
      used += 1;
      return null;
    },
    reset() {
      used = 0;
      exactUsed = 0;
    },
  };
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => (typeof part === "string" ? part : String(record(part).text ?? ""))).join("\n");
}

function visible(text: unknown): string {
  return typeof text === "string" ? text.replace(/\s+/g, " ").replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim() : "";
}

/** The text a `terminal.write` carries (`input`, its alias `text`, or a Leader's chat `message`), reduced to its visible characters. */
function visibleWriteText(args: Record<string, unknown>): string {
  // `input` / `text` reach the pane as typed: only a line break at the end submits them. A `message` is a chat line
  // the host submits itself.
  const submitted = [args.input, args.text].filter((part): part is string => typeof part === "string" && /[\r\n]$/.test(part));
  return [...submitted, args.message].map(visible).filter((part) => part.length > 0).join(" ");
}

/** A submitted `omp "@<prompt file>"` line: how a Leader hands a fresh worker its prompt file (`leader-job.mjs dispatch`). */
const OMP_START_RE = /^omp(?:\.exe)?\s.*@[\w./\\:~-]/i;
/** A submitted Agy launcher script (`launch-r1.ps1`, `launch-r2.ps1`, ...) written by `leader-job.mjs dispatch`. */
const AGY_LAUNCH_RE = /(?:^|[\s"'&\\])(?:[A-Za-z]:[\\/][^"'\s]*?)?launch-r\d+\.ps1(?:\\?["']|\s|$)/i;
const BASH_MCP_TERM_CREATE_RE = /^(?:.*[/\\])?mcp__antifan_browser_terminal_create$/i;
const BASH_MCP_TERM_WRITE_RE = /^(?:.*[/\\])?mcp__antifan_browser_terminal_write$/i;

function parseJsonObjectsFromText(raw: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const trimmed = raw.trim();
  if (!trimmed) return out;
  try {
    const whole = JSON.parse(trimmed);
    if (whole && typeof whole === "object" && !Array.isArray(whole)) {
      out.push(whole as Record<string, unknown>);
      return out;
    }
  } catch {
    /* multi-line output: inspect individual JSON lines below */
  }
  for (const line of trimmed.split(/\r?\n/)) {
    const s = line.trim();
    if (!s.startsWith("{") || !s.endsWith("}")) continue;
    try {
      const parsed = JSON.parse(s);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        out.push(parsed as Record<string, unknown>);
      }
    } catch {
      /* ignore non-JSON lines */
    }
  }
  return out;
}

function classifyBashWorkerDispatchCommand(command: string): "leader-dispatch" | "mcp-create" | "mcp-write" | null {
  const expanded = resolveLeadingAssignments(command);
  for (const statement of shellStatements(expanded)) {
    const words = leadingCommand(statement.words);
    if (words.length === 0) continue;
    const head = words[0]!;
    const verb = verbOf(head);
    if (verb === "node") {
      const scriptIdx = words.findIndex((w, i) => i > 0 && LEADER_JOB_SCRIPT_RE.test(w));
      const sub = scriptIdx > 0 ? words[scriptIdx + 1]?.toLowerCase() : "";
      if (sub === "dispatch" || sub === "quick-dispatch") {
        return "leader-dispatch";
      }
    }
    if (BASH_MCP_TERM_CREATE_RE.test(head)) return "mcp-create";
    if (BASH_MCP_TERM_WRITE_RE.test(head)) return "mcp-write";
  }
  return null;
}

function extractBashMcpWritePayload(command: string): Record<string, unknown> | null {
  const expanded = resolveLeadingAssignments(command);
  for (const statement of shellStatements(expanded)) {
    const words = leadingCommand(statement.words);
    if (words.length === 0 || !BASH_MCP_TERM_WRITE_RE.test(words[0]!)) continue;
    const args = words.slice(1);
    for (const token of args) {
      const trimmed = token.trim();
      if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
        try {
          const parsed = JSON.parse(trimmed);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            return parsed as Record<string, unknown>;
          }
        } catch {
          /* try CLI flags below */
        }
      }
    }
    const parsedFlags: Record<string, unknown> = {};
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!;
      if ((arg === "--input" || arg === "--text" || arg === "--message" || arg === "--key") && i + 1 < args.length) {
        parsedFlags[arg.slice(2)] = args[i + 1]!;
        i += 1;
      } else if (/^--(input|text|message|key)=/.test(arg)) {
        const eq = arg.indexOf("=");
        parsedFlags[arg.slice(2, eq)] = arg.slice(eq + 1);
      }
    }
    if (Object.keys(parsedFlags).length > 0) return parsedFlags;
    return {};
  }
  return null;
}

/**
 * A `tool_result` that shows the Leader handed work to a worker, judged on the result as well as the
 * arguments, and fail-closed for the reset (an unreadable result resets nothing):
 * - `terminal.create` that opened a fresh pane (`reused:true` returned an existing one);
 * - `terminal.write` confirmed (`written` strictly true) whose text (`input`, `text` or `message`) has at
 *   least `LEADER_DISPATCH_MIN_CHARS` visible characters, submitted (`input` / `text` end with a line break;
 *   `message` always is), and whose target runs an agent: the result's pre-write `run` is present, not
 *   `ended` and not stale - or the text is a submitted `omp ... @<prompt file>` or Agy `launch-rN.ps1` start;
 * - `bash` executing `node ...leader-job.mjs dispatch` (stdout JSON `cmd:"dispatch"` + `ok:true` or `queued:true`)
 *   or the `mcp__antifan_browser_terminal_{create,write}` wrapper with matching confirmed result JSON.
 * Keys alone, a short or unsubmitted text, a text typed into a bare shell, spoofed echo and unreadable arguments do not count.
 */
function isWorkerDispatch(event: Record<string, unknown>): boolean {
  if (event.isError === true) return false;
  const call = resolveCall(String(event.toolName ?? ""), record(event.input));
  const rawContent = contentText(event.content);

  if (call.tool === "bash") {
    const command = typeof call.input.command === "string" ? call.input.command : "";
    const kind = classifyBashWorkerDispatchCommand(command);
    if (kind === null) return false;
    const objs = parseJsonObjectsFromText(rawContent);
    if (objs.length === 0) return false;
    if (kind === "leader-dispatch") {
      return objs.some(
        (obj) =>
          (obj.cmd === "dispatch" || obj.cmd === "quick-dispatch") &&
          (obj.ok === true || (obj.queued === true && typeof obj.ticketId === "string" && obj.ticketId.length > 0)),
      );
    }
    if (kind === "mcp-create") {
      return objs.some((obj) => obj.reused !== true && typeof obj.sessionId === "string" && obj.sessionId.length > 0);
    }
    // kind === "mcp-write": judge the actual submitted payload text (never raw command length).
    const payload = extractBashMcpWritePayload(command);
    if (!payload) return false;
    const text = visibleWriteText(payload);
    if (Array.from(text).length < LEADER_DISPATCH_MIN_CHARS) return false;
    return objs.some((obj) => {
      if (obj.written !== true) return false;
      const run = record(obj.run);
      const agentRuns = typeof run.state === "string" && run.state !== "ended" && run.stale !== true;
      return agentRuns || OMP_START_RE.test(text) || AGY_LAUNCH_RE.test(text);
    });
  }

  if (call.tool !== "terminal_create" && call.tool !== "terminal_write") return false;
  let result: Record<string, unknown>;
  try {
    result = record(JSON.parse(rawContent));
  } catch {
    return false;
  }
  if (call.tool === "terminal_create") return result.reused !== true && typeof result.sessionId === "string";
  if (result.written !== true) return false;
  const text = visibleWriteText(call.input);
  if (Array.from(text).length < LEADER_DISPATCH_MIN_CHARS) return false;
  const run = record(result.run);
  const agentRuns = typeof run.state === "string" && run.state !== "ended" && run.stale !== true;
  return agentRuns || OMP_START_RE.test(text) || AGY_LAUNCH_RE.test(text);
}

// ---------------------------------------------------------------------------
// hook wiring
// ---------------------------------------------------------------------------

interface GuardPi {
  on?: (event: string, handler: (event: unknown, ctx?: unknown) => unknown) => void;
  logger?: { info?: (message: string) => void; warn?: (message: string) => void };
}

function warnSafely(pi: GuardPi, message: string): void {
  try {
    pi.logger?.warn?.(message);
  } catch {
    /* a logger that throws must not change a decision */
  }
}

export default function leaderGuardHook(pi: GuardPi): void {
  if (!pi || typeof pi.on !== "function") return;
  const budget = createInvestigateBudget();

  pi.on("session_stop", async (event) => {
    try {
      const terminalId = process.env.ANTIFAN_TERMINAL_SESSION_ID?.trim();
      if (!terminalId || !(await isLeaderTerminal())) return undefined;
      const question = planLeaderStopQuestion(record(event));
      const open = findOpenJobs(terminalId);
      const leaked = findLeakedWorkers(terminalId);
      if (question === null && open.length === 0 && leaked.length === 0) return undefined;
      const reason = [question?.reason ?? "", open.length > 0 ? buildStopReason(open) : "", leaked.length > 0 ? buildLeakReason(leaked) : ""]
        .filter((part) => part.length > 0)
        .join("\n\n");
      warnSafely(
        pi,
        `[leader-guard] session_stop blocked: ${question === null ? "" : "turn ends with a question, "}${open.length} open job(s), ${leaked.length} leaked worker terminal(s)`,
      );
      return { decision: "block", reason };
    } catch {
      return undefined; // fail open: never trap the session
    }
  });

  pi.on("tool_call", async (event, ctx) => {
    try {
      if (!process.env.ANTIFAN_TERMINAL_SESSION_ID?.trim()) return undefined;
      const call = record(event);
      const toolName = String(call.toolName ?? call.name ?? "");
      if (toolName.trim().length === 0) return undefined;
      if (!(await isLeaderTerminal())) return undefined;
      const params = { toolName, input: record(call.input), cwd: cwdOf(ctx) };
      // The write boundary first: a call refused there spends nothing and keeps its own code; the budget
      // check and its count run in one synchronous step, so parallel calls cannot overdraw it. Only a
      // session that reports a UI is the Leader's own; an unclassifiable context fails open.
      const ownSession = record(ctx).hasUI === true;
      const label = ownSession ? investigationLabel(params) : null;
      // A `leaderQa` report hands the Leader exactly the files it must review: reading those back is
      // the review itself, so it spends nothing. Any other read keeps its budget.
      const refusal =
        planLeaderToolCall(params) ??
        planLeaderAsk(params) ??
        (label === null ? null : isHandedOverRead(params) ? null : budget.spend(label, isExactFileRead(params)));
      if (refusal === null) return undefined;
      warnSafely(pi, refusal.reason);
      return { block: true, reason: refusal.reason };
    } catch (err) {
      // A guard failure is not a verdict: the gate is advisory and a stuck Leader is an outage.
      warnSafely(pi, `[leader-guard] tool_call check failed, call allowed: ${(err as Error)?.message ?? String(err)}`);
      return undefined;
    }
  });

  pi.on("tool_result", (event) => {
    try {
      if (isWorkerDispatch(record(event))) budget.reset();
    } catch {
      /* a result that cannot be read leaves the count as it is */
    }
    return undefined;
  });
}
