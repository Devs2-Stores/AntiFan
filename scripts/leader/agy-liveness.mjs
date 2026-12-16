// agy-liveness.mjs - multi-source liveness and progress probing for Agy (Gemini CLI) workers.
//
// Read-only: safe to run while an Agy worker is busy. No dependency on leader-job.mjs so board.mjs,
// worker-status.mjs and leader-job.mjs can all share it without cycles.
//
// Sources combined (fail-open; a missing or unreadable source never fails the check):
//   1. jobDir      - artifacts in the job directory (excluding job.json, snapshots, prompts, launchers)
//   2. progressLog - <jobDir>/<slug>.progress.log (<ISO time> <step> <status> appended by the worker)
//   3. worktree    - newest file mtime in round/job cwd or Worktree:/.../wt/<slug> paths from prompt
//                    (skips node_modules, .git, symlinks/junctions; bounded depth, entries and wall time)
//   4. transcript  - mtime-only probe of Agy's state dir (<agyDataDir>/brain/<id>/..., conversations/<id>.db*)
//   5. pane        - terminal.list state + ANSI-stripped tail buffer (N task(s), spinner, idle prompt, ended)

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { agyActivityPath, classifyAgyActivity, readAgyActivity } from "./agy-activity.mjs";
import { McpStdio } from "./close-worker.mjs";
import { isOpenRound } from "./round-fence.mjs";
import { defaultAgyDataDir } from "./worker-resume.mjs";

const DEFAULT_DATA_ROOT = "E:/Work/.antifan-data";
const DEFAULT_JOBS_ROOT = "E:/Work/scratch/leader";
const ID_RE = /^[\w-]+$/;

const PROGRESS_TAIL_BYTES = 8 * 1024;
const PROMPT_READ_BYTES = 64 * 1024;
const TRANSCRIPT_HEAD_BYTES = 4 * 1024;
const TRANSCRIPT_MTIME_SLACK_MS = 5_000;
const MAX_TRANSCRIPT_CANDIDATES = 24;

export const DEFAULT_WORKTREE_MAX_DEPTH = 5;
export const DEFAULT_WORKTREE_MAX_FILES = 2500;
export const DEFAULT_WORKTREE_MAX_MS = 250;
export const DEFAULT_PANE_TIMEOUT_MS = 2500;
export const DEFAULT_AGY_IDLE_MS = 15 * 60_000;

const DEFAULT_IGNORE_DIRS = new Set([
  "node_modules",
  ".git",
  ".hg",
  ".svn",
  ".pnpm-store",
  ".yarn",
  ".cache",
  ".parcel-cache",
  ".venv",
  "venv",
  "__pycache__",
  ".next",
  ".nuxt",
  ".turbo",
]);

// Priority directories scanned first at depth 0 so code/theme edits are seen well inside the wall-time budget
// even in repos with thousands of archived plan/report files.
const PRIORITY_DIRS = new Set([
  "src",
  "scripts",
  "test",
  "tests",
  "packages",
  "lib",
  "app",
  "sections",
  "snippets",
  "assets",
  "templates",
  "config",
  "locales",
  "layout",
  "tools",
  "docs",
]);

const LOW_PRIORITY_DIRS = new Set(["plans", "reports", "fixtures", "snapshots", "dist", "build", "out", "coverage"]);

const fwd = (p) => String(p).replace(/\\/g, "/");

function readHeadBytes(file, maxBytes) {
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    const n = fs.readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, n).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

function readTailBytes(file, maxBytes) {
  const st = fs.statSync(file);
  if (!st.isFile()) return null;
  const start = Math.max(0, st.size - maxBytes);
  const len = st.size - start;
  const buf = Buffer.alloc(len);
  const fd = fs.openSync(file, "r");
  try {
    fs.readSync(fd, buf, 0, len, start);
  } finally {
    fs.closeSync(fd);
  }
  return { mtimeMs: st.mtimeMs, text: buf.toString("utf8") };
}

/** Remove ANSI CSI/OSC/ESC control sequences and normalize line endings. */
export function stripAnsi(text) {
  if (typeof text !== "string" || !text) return "";
  return text
    .replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[@-Z\\-_]/g, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n");
}

/** Canonical path for a job's Agy progress log: `<jobDir>/<slug>.progress.log`. */
export function progressLogPathFor(jobDir, slug) {
  if (!jobDir || !slug) return null;
  return fwd(path.join(jobDir, `${slug}.progress.log`));
}

/** Infer job slug from `job.slug` or a round's `reportPath`. */
export function inferSlug(job, round) {
  if (typeof job?.slug === "string" && job.slug.trim()) return job.slug.trim();
  if (typeof round?.reportPath === "string" && round.reportPath) {
    const base = path.basename(round.reportPath);
    const m = /^(.+?)(?:\.r\d+)?\.report\.md$/i.exec(base);
    if (m && m[1]) return m[1];
  }
  return null;
}

/** Read mtime and last non-empty line of `<jobDir>/<slug>.progress.log`. Never throws. */
export function readAgyProgressLog(jobDir, slug, { afterMs = 0 } = {}) {
  const logPath = progressLogPathFor(jobDir, slug);
  const empty = { path: logPath, exists: false, fresh: false, mtimeMs: null, lastLine: null, lastLineAt: null };
  if (!logPath) return empty;
  let tail;
  try {
    tail = readTailBytes(logPath, PROGRESS_TAIL_BYTES);
  } catch {
    return empty;
  }
  if (!tail) return empty;
  const lines = tail.text
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const rawLast = lines.at(-1) ?? null;
  const lastLine = rawLast ? rawLast.slice(0, 240) : null;
  let lastLineAt = null;
  if (lastLine) {
    const m = /^(\d{4}-\d{2}-\d{2}T\S+)/.exec(lastLine);
    if (m) {
      const parsed = Date.parse(m[1]);
      if (Number.isFinite(parsed)) lastLineAt = parsed;
    }
  }
  const fresh = !(afterMs > 0) || tail.mtimeMs >= afterMs;
  return { path: logPath, exists: true, fresh, mtimeMs: tail.mtimeMs, lastLine, lastLineAt };
}

/** Scan `jobDir` for worker-written artifacts (excluding ledger metadata, prompts, launchers and the progress log). */
export function scanAgyJobDirMtime(jobDir, round, progressLogPath = null) {
  if (!jobDir) return { checked: false, mtimeMs: null, latestFile: null };
  const promptName = typeof round?.promptPath === "string" ? path.basename(round.promptPath) : null;
  const reportName = typeof round?.reportPath === "string" ? path.basename(round.reportPath) : null;
  const progressName = progressLogPath ? path.basename(progressLogPath) : null;
  let latest = 0;
  let latestFile = null;
  try {
    for (const name of fs.readdirSync(jobDir)) {
      if (
        name === "job.json" ||
        name.startsWith("job.json.tmp-") ||
        name === "evidence-cache.json" ||
        name.startsWith(".evidence-cache.tmp-") ||
        name === "snapshot-before.csv" ||
        name.endsWith(".prompt.md") ||
        (reportName && name !== reportName && /\.report\.md$/i.test(name)) ||
        /^launch-r\d+\.ps1$/.test(name) ||
        /^omp-mcp-r\d+\.yml$/.test(name) ||
        name === promptName ||
        name === progressName
      ) {
        continue;
      }
      const full = path.join(jobDir, name);
      try {
        const st = fs.statSync(full);
        if (st.isFile() && st.mtimeMs > latest) {
          latest = st.mtimeMs;
          latestFile = fwd(full);
        }
      } catch {
        // ignore transient file races
      }
    }
  } catch {
    return { checked: false, mtimeMs: null, latestFile: null };
  }
  return { checked: true, mtimeMs: latest || null, latestFile };
}

function cleanExtractedPath(raw) {
  if (typeof raw !== "string") return null;
  const cleaned = raw
    .trim()
    .replace(/^[`"'(\[]+/, "")
    .replace(/[`"'),.;:\]]+$/, "")
    .trim();
  if (!cleaned) return null;
  // Windows drive path (E:/... or E:\...) or POSIX absolute path (/...)
  if (!/^(?:[A-Za-z]:[\\/]|\/)/.test(cleaned)) return null;
  return cleaned;
}

/**
 * Extract worktree / cwd paths referenced in an Agy prompt file:
 * - lines containing `Worktree: <path>`
 * - paths matching `<drive>:/.../wt/<slug>` (e.g. `E:/Work/scratch/wt/agy-liveness`)
 * - target paths in `git ... worktree add [-b <branch>] <path>`
 */
export function extractWorktreePathsFromPrompt(promptPath) {
  if (typeof promptPath !== "string" || !promptPath.trim()) return [];
  let text;
  try {
    text = readHeadBytes(promptPath, PROMPT_READ_BYTES);
  } catch {
    return [];
  }
  const found = [];
  const push = (candidate) => {
    const p = cleanExtractedPath(candidate);
    if (p) found.push(p);
  };

  // 1. Explicit `Worktree: <path>` directive
  for (const m of text.matchAll(/(?:^|\n)\s*(?:[-*]\s*)?Worktree\s*:\s*([^\r\n]+)/gi)) {
    const line = m[1].trim();
    const pathHit = /([A-Za-z]:[\\/][^\s"'`<>|*?()[\]{};,]+|\/[^\s"'`<>|*?()[\]{};,]+)/.exec(line);
    if (pathHit) push(pathHit[1]);
  }

  // 2. Canonical scratch worktree paths `.../wt/<slug>` (slug must start with alnum, never placeholder `...`)
  for (const m of text.matchAll(/[A-Za-z]:[\\/]+[^\s"'`<>|*?()[\]{};,]*?[\\/]wt[\\/][A-Za-z0-9][A-Za-z0-9._-]*/gi)) {
    push(m[0]);
  }

  // 3. `worktree add [-b <branch>] <path>`
  for (const m of text.matchAll(/\bworktree\s+add\s+(?:(?:-b|-B)\s+\S+\s+)?([`"'A-Za-z/\\][^\s"'`<>|*?()[\]{};,]+)/gi)) {
    push(m[1]);
  }

  // Drop bare worktree container roots (`.../wt`) so placeholder prose like `E:/Work/scratch/wt/...`
  // never scans sibling workers' worktrees.
  return found.filter((p) => !/[\\/]wt$/i.test(p.replace(/[\\/]+$/, "")));
}

/** Resolve existing, deduplicated worktree/cwd directories for an Agy round. */
export function resolveAgyWorktreeDirs({ job = null, round = null, paneCwd = null } = {}) {
  const raw = [];
  if (typeof round?.cwd === "string" && round.cwd.trim()) raw.push(round.cwd.trim());
  if (typeof job?.cwd === "string" && job.cwd.trim()) raw.push(job.cwd.trim());
  if (typeof paneCwd === "string" && paneCwd.trim()) raw.push(paneCwd.trim());
  if (typeof round?.promptPath === "string" && round.promptPath.trim()) {
    raw.push(...extractWorktreePathsFromPrompt(round.promptPath));
  }
  const seen = new Set();
  const dirs = [];
  for (const candidate of raw) {
    let resolved;
    try {
      resolved = path.resolve(candidate);
      if (!fs.statSync(resolved).isDirectory()) continue;
    } catch {
      continue;
    }
    const key = resolved.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    dirs.push(fwd(resolved));
  }
  return dirs;
}

/**
 * Bounded BFS mtime scan across worktree/cwd directories.
 * Skips `node_modules`, `.git`, symlinks/junctions, and enforces depth, file count and wall-clock budgets.
 */
export function scanWorktreeMtime(dirs, opts = {}) {
  const list = Array.isArray(dirs) ? dirs.filter((d) => typeof d === "string" && d.trim()) : [];
  if (!list.length) {
    return { checked: false, paths: [], mtimeMs: null, latestFile: null, scannedFiles: 0, truncated: false, elapsedMs: 0 };
  }
  const maxDepth = Number.isFinite(opts.maxDepth) ? Math.max(0, opts.maxDepth) : DEFAULT_WORKTREE_MAX_DEPTH;
  const maxFiles = Number.isFinite(opts.maxFiles) ? Math.max(1, opts.maxFiles) : DEFAULT_WORKTREE_MAX_FILES;
  const maxMs = Number.isFinite(opts.maxMs) ? Math.max(5, opts.maxMs) : DEFAULT_WORKTREE_MAX_MS;
  const ignoreDirs = opts.ignoreDirs ?? DEFAULT_IGNORE_DIRS;
  const ignoreFile = typeof opts.ignoreFile === "function" ? opts.ignoreFile : null;

  const start = Date.now();
  let latestMs = 0;
  let latestFile = null;
  let scannedFiles = 0;
  let truncated = false;

  const queue = list.map((d) => {
    const abs = path.resolve(d);
    return { rootAbs: abs, dir: abs, depth: 0 };
  });
  let qi = 0;

  // Stat any declared relative files inside each worktree first (O(k) < 1 ms).
  if (Array.isArray(opts.hintFiles) && opts.hintFiles.length) {
    for (const root of list) {
      const rootAbs = path.resolve(root);
      for (const f of opts.hintFiles) {
        if (typeof f !== "string" || !f.trim()) continue;
        const rel = path.isAbsolute(f) ? null : f;
        const target = rel ? path.resolve(rootAbs, rel) : null;
        if (!target) continue;
        const within = path.relative(rootAbs, target);
        if (!within || within.startsWith("..") || path.isAbsolute(within)) continue;
        if (ignoreFile && ignoreFile(rootAbs, target)) continue;
        try {
          const st = fs.statSync(target);
          if (st.isFile()) {
            scannedFiles++;
            if (st.mtimeMs > latestMs) {
              latestMs = st.mtimeMs;
              latestFile = fwd(target);
            }
          }
        } catch {
          // hint file may not exist in this dir
        }
      }
    }
  }

  while (qi < queue.length) {
    if (scannedFiles >= maxFiles || Date.now() - start >= maxMs) {
      truncated = true;
      break;
    }
    const { rootAbs, dir, depth } = queue[qi++];
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    const subDirs = [];
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth >= maxDepth) continue;
        const lower = entry.name.toLowerCase();
        if (ignoreDirs.has(lower)) continue;
        const prio = depth === 0 ? (PRIORITY_DIRS.has(lower) ? 0 : LOW_PRIORITY_DIRS.has(lower) ? 2 : 1) : 1;
        subDirs.push({ rootAbs, dir: full, depth: depth + 1, prio });
      } else if (entry.isFile()) {
        if (ignoreFile && ignoreFile(rootAbs, full)) continue;
        scannedFiles++;
        try {
          const st = fs.statSync(full);
          if (st.mtimeMs > latestMs) {
            latestMs = st.mtimeMs;
            latestFile = fwd(full);
          }
        } catch {
          // ignore transient file races
        }
        if (scannedFiles >= maxFiles || (scannedFiles % 64 === 0 && Date.now() - start >= maxMs)) {
          truncated = true;
          break;
        }
      }
    }
    if (truncated) break;
    if (subDirs.length) {
      if (depth === 0) subDirs.sort((a, b) => a.prio - b.prio);
      for (const s of subDirs) queue.push({ rootAbs: s.rootAbs, dir: s.dir, depth: s.depth });
    }
  }

  return {
    checked: true,
    paths: list.map(fwd),
    mtimeMs: latestMs || null,
    latestFile,
    scannedFiles,
    truncated,
    elapsedMs: Date.now() - start,
  };
}

function statMtime(filePath) {
  try {
    return fs.statSync(filePath).mtimeMs;
  } catch {
    return 0;
  }
}

/** Stat-only max mtime across an Agy conversation's state files (reads zero content). */
function statAgySessionMtime(agyDataDir, sessionId) {
  if (!agyDataDir || typeof sessionId !== "string" || !ID_RE.test(sessionId)) {
    return { mtimeMs: null, sourcePath: null };
  }
  const brainDir = path.join(agyDataDir, "brain", sessionId);
  const sysDir = path.join(brainDir, ".system_generated");
  const candidates = [
    path.join(sysDir, "logs", "transcript.jsonl"),
    path.join(sysDir, "logs", "transcript_full.jsonl"),
    path.join(sysDir, "steps"),
    path.join(sysDir, "tasks"),
    path.join(agyDataDir, "conversations", `${sessionId}.db-wal`),
    path.join(agyDataDir, "conversations", `${sessionId}.db`),
  ];
  let best = 0;
  let bestPath = null;
  for (const p of candidates) {
    const m = statMtime(p);
    if (m > best) {
      best = m;
      bestPath = fwd(p);
    }
  }
  // Background task logs under brain/<id>/.system_generated/tasks/*.log update continuously while running.
  const tasksDir = path.join(sysDir, "tasks");
  try {
    for (const name of fs.readdirSync(tasksDir)) {
      const full = path.join(tasksDir, name);
      const m = statMtime(full);
      if (m > best) {
        best = m;
        bestPath = fwd(full);
      }
    }
  } catch {
    // no tasks dir yet
  }
  return { mtimeMs: best || null, sourcePath: bestPath };
}

/**
 * Find the matching Agy session id for `promptPath` by checking the newest brain transcript headers
 * (only the first 4 KiB to match the prompt file path; never returns transcript contents).
 */
function locateAgySessionId(agyDataDir, promptPath, afterMs = 0) {
  if (!agyDataDir || typeof promptPath !== "string" || !promptPath.trim()) return null;
  const brainRoot = path.join(agyDataDir, "brain");
  let ids;
  try {
    ids = fs.readdirSync(brainRoot);
  } catch {
    return null;
  }
  const ranked = [];
  for (const id of ids) {
    if (!ID_RE.test(id)) continue;
    const tFile = path.join(brainRoot, id, ".system_generated", "logs", "transcript.jsonl");
    const m = statMtime(tFile);
    if (!m) continue;
    if (afterMs > 0 && m < afterMs - TRANSCRIPT_MTIME_SLACK_MS) continue;
    ranked.push({ id, tFile, mtimeMs: m });
  }
  ranked.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const needles = [...new Set([fwd(promptPath), promptPath.replace(/\//g, "\\"), promptPath.replace(/\//g, "\\\\")])];
  for (const cand of ranked.slice(0, MAX_TRANSCRIPT_CANDIDATES)) {
    let head;
    try {
      head = readHeadBytes(cand.tFile, TRANSCRIPT_HEAD_BYTES);
    } catch {
      continue;
    }
    if (needles.some((n) => head.includes(n))) return cand.id;
  }
  return null;
}

/**
 * Probe Agy CLI transcript/state mtime on disk without exposing any transcript contents.
 * When `sessionId` is known, only `statSync` is called. When only `promptPath` is given, matches the
 * session id via prompt path and then stats its transcript, task logs and conversation DB/WAL files.
 */
export function probeAgyTranscript({ agyDataDir = null, promptPath = null, sessionId = null, afterMs = 0, env = process.env } = {}) {
  const dataDir = agyDataDir || defaultAgyDataDir(env);
  if (!dataDir) return { checked: false, sessionId: null, mtimeMs: null, sourcePath: null };
  let sid = typeof sessionId === "string" && ID_RE.test(sessionId) ? sessionId : null;
  if (!sid && promptPath) {
    sid = locateAgySessionId(dataDir, promptPath, afterMs);
  }
  if (!sid) {
    return { checked: true, sessionId: null, mtimeMs: null, sourcePath: null };
  }
  const st = statAgySessionMtime(dataDir, sid);
  const tFile = path.join(dataDir, "brain", sid, ".system_generated", "logs", "transcript.jsonl");
  const transcriptPath = fs.existsSync(tFile) ? fwd(tFile) : null;
  return { checked: true, sessionId: sid, mtimeMs: st.mtimeMs, sourcePath: st.sourcePath, transcriptPath };
}

/**
 * Resolve the Agy transcript.jsonl path for a round/terminal (using hook conversationId, resumed session, or prompt match).
 * Returns `{ sessionId, transcriptPath, sourcePath }` (null fields when unavailable).
 */
export function resolveAgyTranscriptPath({
  agyDataDir = null,
  promptPath = null,
  sessionId = null,
  terminal = null,
  runsDir = null,
  afterMs = 0,
  env = process.env,
} = {}) {
  let sid = typeof sessionId === "string" && ID_RE.test(sessionId) ? sessionId : null;
  if (!sid && terminal) {
    const hook = readAgyActivity(terminal, { runsDir, env });
    const hookAt = parseIsoMs(hook?.lastEventAt);
    const hookIsFresh = !(afterMs > 0) || hookAt === null || hookAt >= afterMs;
    if (hookIsFresh && typeof hook?.conversationId === "string" && ID_RE.test(hook.conversationId)) {
      sid = hook.conversationId;
    }
  }
  const res = probeAgyTranscript({ agyDataDir, promptPath, sessionId: sid, afterMs, env });
  return {
    sessionId: res.sessionId,
    transcriptPath: res.transcriptPath ?? null,
    sourcePath: res.sourcePath ?? null,
  };
}

// ----------------------------------------------------------------------------------------- pane buffer

const BRAILLE_SPINNER_CLASS = "[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⣾⣽⣻⢿⡿⣟⣯⣷]";
const SPINNER_VERBS = "(?:Working|Running command|Editing files?|Generating|Thinking|Reading files?|Searching files?|Writing|Exploring|Analyzing|Planning|Calling tool)";
const SPINNER_RE = new RegExp(
  `(?:Esc to cancel|esc to interrupt|(?:${BRAILLE_SPINNER_CLASS}\\s*(?:\\d+\\/\\d+\\s+steps\\s*·\\s*)?|^)(?:${SPINNER_VERBS})(?:\\s*(?:\\.{1,3}|…|·\\s*\\d+[smh]))?|${BRAILLE_SPINNER_CLASS}\\s*\\d+\\/\\d+\\s+steps\\s*·[^\\n]*)`,
  "im",
);
const SPINNER_LINE_RE = new RegExp(
  `(?:Esc to cancel|esc to interrupt|${BRAILLE_SPINNER_CLASS}\\s*(?:\\d+\\/\\d+\\s+steps\\s*·\\s*)?(?:${SPINNER_VERBS})\\b|${BRAILLE_SPINNER_CLASS}\\s*\\d+\\/\\d+\\s+steps\\s*·|^(?:\\d+\\/\\d+\\s+steps\\s*·\\s*)?(?:${SPINNER_VERBS})(?:\\s*(?:\\.\\.\\.|…|·\\s*\\d+[smh])|$))`,
  "im",
);
const BG_TASKS_RE = /\b([1-9]\d*)\s+(?:task\(s\)|background\s+tasks?\b)/i;
const AGY_UI_RE = /(?:\?\s*for shortcuts|\/tasks\b|Gemini\s+\d|Antigravity|Type your message|Ask anything)/i;
const SHELL_PROMPT_RE = /^(?:PS\s+[A-Za-z]:\\.*>|[A-Za-z]:\\[^>\r\n]*>|[^@\s]+@[^:\s]+:[^$#\r\n]*[$#])\s*$/;
const RESTORE_MARKER_RE = /^─{2,}\s*phiên trước\s*─{2,}$/m;
const SYNC_UPDATE_START_RE = /\x1b\[\?2026h/;

function extractPostRestore(raw) {
  const idx = raw.lastIndexOf("── phiên trước ──");
  if (idx < 0) return { raw, restored: false };
  const after = raw.slice(idx + "── phiên trước ──".length);
  return { raw: after, restored: true };
}

function classifyLines(lines) {
  if (!lines.length) return null;
  const bottomLines = lines.slice(-12);
  const bottomText = bottomLines.join("\n");
  const lastLine = bottomLines.at(-1) ?? "";

  if (SHELL_PROMPT_RE.test(lastLine)) {
    return { state: "ended", active: false, backgroundTasks: 0, indicator: "shell-prompt" };
  }
  const bgMatch = BG_TASKS_RE.exec(bottomText);
  const backgroundTasks = bgMatch ? Number(bgMatch[1]) : 0;
  const spinnerMatch = SPINNER_LINE_RE.exec(bottomText);
  const hasAgyUi = AGY_UI_RE.test(bottomText);

  if (spinnerMatch) {
    const label = SPINNER_RE.exec(spinnerMatch[0])?.[0]?.trim() || spinnerMatch[0].trim();
    return { state: "working", active: true, backgroundTasks, indicator: label };
  }
  if (backgroundTasks > 0) {
    return { state: "waiting_background", active: true, backgroundTasks, indicator: `${backgroundTasks} task(s)` };
  }
  if (hasAgyUi) {
    return { state: "idle_prompt", active: false, backgroundTasks: 0, indicator: "idle-prompt" };
  }
  return null;
}

/**
 * Classify an Agy terminal pane from its `terminal.list` session state and raw ANSI buffer tail.
 * Returns `{ state: "working"|"waiting_background"|"idle_prompt"|"ended"|null, active: boolean, backgroundTasks: number, indicator: string|null }`.
 */
export function parseAgyPaneBuffer(rawBuffer, sessionState = null) {
  if (sessionState === "exited" || sessionState === "closed") {
    return { state: "ended", active: false, backgroundTasks: 0, indicator: `session:${sessionState}` };
  }
  const rawStr = typeof rawBuffer === "string" ? rawBuffer : "";
  const { raw: currentRaw, restored } = extractPostRestore(rawStr);
  const clean = stripAnsi(currentRaw);
  const lines = clean
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !RESTORE_MARKER_RE.test(l));
  if (!lines.length) {
    if (restored) {
      return { state: "ended", active: false, backgroundTasks: 0, indicator: "restored-empty" };
    }
    if (sessionState === "sleeping") {
      return { state: "idle_prompt", active: false, backgroundTasks: 0, indicator: "session:sleeping" };
    }
    return { state: null, active: false, backgroundTasks: 0, indicator: null };
  }

  // Shell prompt on the newest line always proves the foreground agent exited back to the shell,
  // even when scrollback lines above it still contain old TUI/spinner text.
  const lastLine = lines.at(-1) ?? "";
  if (SHELL_PROMPT_RE.test(lastLine)) {
    return { state: "ended", active: false, backgroundTasks: 0, indicator: "shell-prompt" };
  }

  // Agy's Ink TUI wraps each redraw in DEC synchronized-update frames (`\x1b[?2026h ... \x1b[?2026l`).
  // When a turn ends, the newest sync frame erases the spinner and paints only the idle prompt/footer;
  // stripping ANSI from the raw ConPTY stream leaves older spinner frames right above it, so inspect
  // the latest non-empty sync frame first before falling back to the bottom-12-line window.
  if (SYNC_UPDATE_START_RE.test(currentRaw)) {
    const frames = currentRaw.split(SYNC_UPDATE_START_RE);
    for (let i = frames.length - 1; i >= 1; i--) {
      const frameClean = stripAnsi(frames[i]);
      const frameLines = frameClean
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l && !RESTORE_MARKER_RE.test(l));
      if (!frameLines.length) continue;
      const hit = classifyLines(frameLines);
      if (hit) return hit;
    }
  }

  const classified = classifyLines(lines);
  if (classified) return classified;
  if (sessionState === "sleeping") {
    return { state: "idle_prompt", active: false, backgroundTasks: 0, indicator: "session:sleeping" };
  }
  return { state: null, active: false, backgroundTasks: 0, indicator: null };
}

/** Synchronous pane lookup from an optional snapshot JSON file (used in hermetic tests/offline runs). */
export function readPaneSnapshot(terminal, env = process.env) {
  const file = env?.AGY_PANE_SNAPSHOT_FILE?.trim();
  if (!file || !terminal) return null;
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
  let row = null;
  if (Array.isArray(data?.sessions)) {
    row = data.sessions.find((s) => s && s.id === terminal) ?? null;
    if (!row) {
      return { checked: true, available: true, present: false, state: "ended", active: false, backgroundTasks: 0, indicator: "not-in-terminal-list", sessionState: "closed", cwd: null };
    }
  } else if (data && typeof data === "object" && Object.hasOwn(data, terminal)) {
    row = data[terminal];
    if (row === null) {
      return { checked: true, available: true, present: false, state: "ended", active: false, backgroundTasks: 0, indicator: "not-in-terminal-list", sessionState: "closed", cwd: null };
    }
  }
  if (!row || typeof row !== "object") return null;
  const parsed = parseAgyPaneBuffer(row.buffer ?? "", row.state ?? null);
  return {
    checked: true,
    available: true,
    present: true,
    ...parsed,
    sessionState: row.state ?? null,
    cwd: typeof row.cwd === "string" && row.cwd.trim() ? row.cwd.trim() : null,
  };
}

function configDirOf(env = process.env) {
  return env.ANTIFAN_CONFIG_DIR?.trim() || (env.ANTIFAN_DATA_ROOT?.trim() ? path.join(env.ANTIFAN_DATA_ROOT.trim(), "config") : path.join(DEFAULT_DATA_ROOT, "config"));
}

/** Fast check whether an AntiFan bridge endpoint is configured for this process/configDir. */
function hasBridgeCandidate(env = process.env) {
  if (env.ANTIFAN_BRIDGE_PORT?.trim()) return true;
  const configDir = configDirOf(env);
  for (const name of ["bridge-dev.json", "bridge.json", "antifan_bridge_dev.json", "antifan_bridge.json"]) {
    if (fs.existsSync(path.join(configDir, name))) return true;
  }
  return false;
}

/** True only when `own` is registered as a Leader terminal in leader-terminals.json (required for fleet-wide terminal.list). */
function isLeaderCaller(own, env = process.env) {
  if (!own) return false;
  try {
    const reg = JSON.parse(fs.readFileSync(path.join(configDirOf(env), "leader-terminals.json"), "utf8"));
    return Array.isArray(reg?.leaders) && reg.leaders.includes(own);
  } catch {
    return false;
  }
}

const defaultPaneMcpFactory = () => new McpStdio();
/** Live pane-probe proxies, one per factory. Each proxy start pairs a fresh bridge attachment and retires its secret when it
 * exits, so a `wait` that re-probes a busy worker every minute must reuse one proxy instead of pairing once per probe. */
const paneMcpByFactory = new WeakMap();

function sharedPaneMcp(factory, timeoutMs) {
  const cached = paneMcpByFactory.get(factory);
  if (cached) return cached;
  const mcp = factory();
  const stopOnExit = () => mcp.stop();
  let ready = null;
  const forget = () => {
    if (paneMcpByFactory.get(factory) === ready) paneMcpByFactory.delete(factory);
    process.off("exit", stopOnExit);
    mcp.stop();
  };
  ready = (async () => {
    try {
      await Promise.race([mcp.start(), new Promise((_, reject) => setTimeout(() => reject(new Error("mcp start timeout")), timeoutMs))]);
    } catch (e) {
      forget();
      throw e;
    }
    // The idle proxy must not keep the caller's process alive, and must go when it ends.
    mcp.child?.once?.("exit", forget);
    mcp.child?.unref?.();
    mcp.child?.stdin?.unref?.();
    mcp.child?.stdout?.unref?.();
    process.once("exit", stopOnExit);
    return { mcp, forget };
  })();
  ready.catch(() => {
    if (paneMcpByFactory.get(factory) === ready) paneMcpByFactory.delete(factory);
  });
  paneMcpByFactory.set(factory, ready);
  return ready;
}

/**
 * Probe live pane state via AntiFan `terminal.list({ includeBuffer: true })` (or injected `readPane` /
 * `AGY_PANE_SNAPSHOT_FILE`). Fail-open and fast (< 1 ms when no bridge or Leader scope is present). The MCP proxy is
 * started once per process (`mcpFactory`, default a stdio `antifan-agent.cjs mcp` client) and dropped when a call fails.
 */
export async function probeAgyPane(terminal, opts = {}) {
  const env = opts.env ?? process.env;
  if (opts.paneInfo) {
    return { checked: true, available: true, ...opts.paneInfo };
  }
  if (typeof opts.readPane === "function") {
    try {
      const res = await opts.readPane(terminal);
      if (res && typeof res === "object") {
        if ("buffer" in res && !("active" in res)) {
          const parsed = parseAgyPaneBuffer(res.buffer ?? "", res.state ?? null);
          return { checked: true, available: true, present: true, ...parsed, sessionState: res.state ?? null, cwd: res.cwd ?? null };
        }
        return { checked: true, available: true, ...res };
      }
      return { checked: true, available: false, state: null, active: false, backgroundTasks: 0, indicator: null, sessionState: null, cwd: null, reason: "empty-pane-probe" };
    } catch (e) {
      return { checked: true, available: false, state: null, active: false, backgroundTasks: 0, indicator: null, sessionState: null, cwd: null, reason: String(e?.message ?? e).slice(0, 120) };
    }
  }
  const snap = readPaneSnapshot(terminal, env);
  if (snap) return snap;

  const own = env.ANTIFAN_TERMINAL_SESSION_ID?.trim() || null;
  if (env.LEADER_DISABLE_PANE_PROBE === "1" || !terminal || !own || !hasBridgeCandidate(env)) {
    return { checked: false, available: false, state: null, active: false, backgroundTasks: 0, indicator: null, sessionState: null, cwd: null, reason: "no-bridge" };
  }
  if (own === terminal) {
    return { checked: false, available: false, state: null, active: false, backgroundTasks: 0, indicator: null, sessionState: null, cwd: null, reason: "self-terminal" };
  }
  if (!isLeaderCaller(own, env)) {
    return { checked: false, available: false, state: null, active: false, backgroundTasks: 0, indicator: null, sessionState: null, cwd: null, reason: "not-leader-scope" };
  }

  const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : DEFAULT_PANE_TIMEOUT_MS;
  let shared = null;
  try {
    shared = await sharedPaneMcp(opts.mcpFactory ?? defaultPaneMcpFactory, timeoutMs);
    const mcp = shared.mcp;
    const answer = await Promise.race([
      mcp.call("terminal.list", { includeBuffer: true }),
      new Promise((_, reject) => setTimeout(() => reject(new Error("terminal.list timeout")), timeoutMs)),
    ]);
    const sessions = Array.isArray(answer?.sessions) ? answer.sessions : null;
    if (!sessions) {
      return { checked: true, available: false, state: null, active: false, backgroundTasks: 0, indicator: null, sessionState: null, cwd: null, reason: "invalid-terminal-list" };
    }
    const row = sessions.find((s) => s && s.id === terminal);
    if (!row) {
      // Only treat missing from terminal.list as ended when no out-of-scope terminals were omitted (Leader scope).
      const present = false;
      return {
        checked: true,
        available: true,
        present,
        state: "ended",
        active: false,
        backgroundTasks: 0,
        indicator: "not-in-terminal-list",
        sessionState: "closed",
        cwd: null,
      };
    }
    const parsed = parseAgyPaneBuffer(row.buffer ?? "", row.state ?? null);
    return {
      checked: true,
      available: true,
      present: true,
      ...parsed,
      sessionState: row.state ?? null,
      cwd: typeof row.cwd === "string" && row.cwd.trim() ? row.cwd.trim() : null,
    };
  } catch (e) {
    shared?.forget();
    return { checked: true, available: false, state: null, active: false, backgroundTasks: 0, indicator: null, sessionState: null, cwd: null, reason: String(e?.message ?? e).slice(0, 120) };
  }
}

// ----------------------------------------------------------------------------------- combined verdict

/**
 * Find the latest job & round under `jobsRoot` associated with Agy `terminal`.
 * Prefers open (`dispatched`) rounds; falls back to the newest round matching `terminal`.
 */
export function findAgyJobForTerminal(terminal, jobsRoot = null, env = process.env) {
  if (!terminal) return null;
  const root = jobsRoot || env.LEADER_JOBS_ROOT || DEFAULT_JOBS_ROOT;
  let names;
  try {
    names = fs.readdirSync(root);
  } catch {
    return null;
  }
  let best = null;
  for (const name of names) {
    const dir = path.join(root, name);
    const file = path.join(dir, "job.json");
    let job;
    try {
      job = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      continue;
    }
    if (!job || job.schema !== "leader-job/1" || !Array.isArray(job.rounds)) continue;
    for (let i = job.rounds.length - 1; i >= 0; i--) {
      const r = job.rounds[i];
      if (r?.worker?.terminal !== terminal || r?.worker?.cli !== "agy") continue;
      const open = isOpenRound(job, r) ? 1 : 0;
      const ts = typeof r.dispatchedAt === "number" ? r.dispatchedAt : job.updatedAt ?? 0;
      if (!best || open > best.open || (open === best.open && ts > best.ts)) {
        best = { dir: fwd(dir), job, round: r, open, ts };
      }
      break;
    }
  }
  return best ? { dir: best.dir, job: best.job, round: best.round } : null;
}

export const DEFAULT_AGY_ESCALATION_MIN = 3;
export const DEFAULT_AGY_ESCALATION_MAX_MIN = 15;
export const POST_STOP_ACTIVITY_SLACK_MS = 5_000;

/**
 * Normalize either a parsed `probeAgyPane` result or a raw `readPaneSnapshot` (`{ buffer, state, present, cwd }`)
 * into a unified `{ checked, available, present, state, active, backgroundTasks, indicator, sessionState, cwd }` object.
 */
export function normalizeAgyPaneProbe(raw) {
  if (!raw || typeof raw !== "object") return null;
  if ("active" in raw && "checked" in raw) return raw;
  if (raw.present === false) {
    return {
      checked: true,
      available: true,
      present: false,
      state: "ended",
      active: false,
      backgroundTasks: 0,
      indicator: "not-in-terminal-list",
      sessionState: raw.state ?? "closed",
      cwd: typeof raw.cwd === "string" && raw.cwd.trim() ? raw.cwd.trim() : null,
    };
  }
  const parsed = parseAgyPaneBuffer(raw.buffer ?? "", raw.state ?? null);
  return {
    checked: true,
    available: true,
    present: raw.present ?? true,
    ...parsed,
    sessionState: raw.state ?? null,
    cwd: typeof raw.cwd === "string" && raw.cwd.trim() ? raw.cwd.trim() : null,
  };
}

/**
 * Decide whether a Stop/PostInvocation hook past `escalationMs` should escalate now or defer while Agy is still
 * actively working (e.g. waiting on a background task `"1 task(s)"`, active spinner `"Working..."`, or scoped
 * post-Stop transcript/task-log/progress.log writes), bounded by `escalationMaxMs` so a stuck/frozen worker can
 * never hang `wait` indefinitely.
 *
 * Returns `{ action: "none"|"wait"|"defer"|"escalate", idleAfterStopMs, remainingMs?, remainingDeferMs?,
 *   deferReason, deferExpired, paneState, activeSignal }`.
 */
export function evaluateAgyStopEscalation({
  stoppedAt,
  now = Date.now(),
  escalationMs = DEFAULT_AGY_ESCALATION_MIN * 60_000,
  escalationMaxMs = DEFAULT_AGY_ESCALATION_MAX_MIN * 60_000,
  paneInfo = null,
  transcriptMtimeMs = null,
  progressMtimeMs = null,
  postStopSlackMs = POST_STOP_ACTIVITY_SLACK_MS,
} = {}) {
  if (!Number.isFinite(stoppedAt) || !(escalationMs > 0)) {
    return { action: "none", idleAfterStopMs: 0, deferReason: null, deferExpired: false, paneState: null, activeSignal: null };
  }
  const idleAfterStopMs = Math.max(0, now - stoppedAt);
  if (idleAfterStopMs < escalationMs) {
    return {
      action: "wait",
      idleAfterStopMs,
      remainingMs: escalationMs - idleAfterStopMs,
      deferReason: null,
      deferExpired: false,
      paneState: null,
      activeSignal: null,
    };
  }

  const pane = normalizeAgyPaneProbe(paneInfo);
  const paneEnded = Boolean(
    pane &&
      (pane.present === false ||
        pane.state === "ended" ||
        pane.state === "exited" ||
        pane.state === "closed" ||
        pane.sessionState === "exited" ||
        pane.sessionState === "closed"),
  );
  const paneState = paneEnded ? "ended" : pane?.state ?? null;
  const paneActive = Boolean(!paneEnded && pane && (pane.active === true || paneState === "waiting_background" || paneState === "working"));

  let activeSignal = null;
  if (!paneEnded) {
    if (paneActive) {
      const reason = paneState === "waiting_background" ? "pane:waiting_background" : "pane:working";
      activeSignal = {
        source: "pane",
        reason,
        state: paneState,
        indicator: pane.indicator ?? null,
        backgroundTasks: pane.backgroundTasks ?? 0,
      };
    } else {
      const minPostStopAt = stoppedAt + Math.max(0, postStopSlackMs);
      let bestDiskAt = 0;
      let bestDiskSource = null;
      if (typeof transcriptMtimeMs === "number" && Number.isFinite(transcriptMtimeMs) && transcriptMtimeMs > minPostStopAt && now - transcriptMtimeMs < escalationMs) {
        bestDiskAt = transcriptMtimeMs;
        bestDiskSource = "transcript";
      }
      if (typeof progressMtimeMs === "number" && Number.isFinite(progressMtimeMs) && progressMtimeMs > minPostStopAt && now - progressMtimeMs < escalationMs && progressMtimeMs > bestDiskAt) {
        bestDiskAt = progressMtimeMs;
        bestDiskSource = "progress_log";
      }
      if (bestDiskSource) {
        activeSignal = {
          source: bestDiskSource,
          reason: `disk:${bestDiskSource}`,
          mtimeMs: bestDiskAt,
        };
      }
    }
  }

  if (activeSignal && escalationMaxMs > 0) {
    const effectiveMaxMs = Math.max(escalationMs, escalationMaxMs);
    if (idleAfterStopMs < effectiveMaxMs) {
      return {
        action: "defer",
        idleAfterStopMs,
        remainingDeferMs: effectiveMaxMs - idleAfterStopMs,
        deferReason: activeSignal.reason,
        deferExpired: false,
        paneState,
        activeSignal,
      };
    }
    return {
      action: "escalate",
      idleAfterStopMs,
      deferReason: activeSignal.reason,
      deferExpired: true,
      paneState,
      activeSignal,
    };
  }

  return {
    action: "escalate",
    idleAfterStopMs,
    deferReason: null,
    deferExpired: false,
    paneState,
    activeSignal: null,
  };
}

function parseIsoMs(value) {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  if (typeof value !== "string" || !value.trim()) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/**
 * Three-valued liveness + state + next action classifier for Agy workers.
 * Hook activity (`<runs>/<terminal>.agy.json`) is the priority source; heuristics from agy-liveness are fallback.
 * Invariant: silence or timeout NEVER proves exit (`liveness: "exited"` requires positive proof).
 */
export function classifyAgyThreeValuedLiveness({
  terminal = null,
  hookState = null,
  hookRec = null,
  hookFresh = false,
  paneState = null,
  registryState = "unknown",
  round = null,
  reportComplete = false,
  lastActivityAt = null,
  source = null,
  now = Date.now(),
  idleThresholdMs = DEFAULT_AGY_IDLE_MS,
} = {}) {
  const toolLabel = typeof hookRec?.tool === "string" && hookRec.tool ? ` (${hookRec.tool})` : "";
  const termHint = terminal ? ` --terminal ${terminal}` : "";

  // 1. Positive exit proof ONLY: removed from Leader registry, pane explicitly closed/shell-prompt, or round marked dead.
  if (paneState === "ended" || registryState === "gone" || round?.deadAt) {
    return {
      liveness: "exited",
      state: "ended",
      source: source ?? (paneState === "ended" ? "pane" : "registry"),
      next: reportComplete
        ? "run validate-report to inspect the report"
        : "worker exited without a valid report: inspect output (leader-job read) and dispatch a fresh round",
    };
  }

  // 2. Priority source: fresh hook activity (`<runs>/<terminal>.agy.json`).
  if (hookFresh && hookState && hookState !== "unknown") {
    if (hookState === "working") {
      return {
        liveness: "live",
        state: "working",
        source: "hook",
        next: "wait: worker is actively thinking/working",
      };
    }
    if (hookState === "waiting_tool") {
      return {
        liveness: "live",
        state: "waiting_tool",
        source: "hook",
        next: `wait: worker is running tool${toolLabel} (silence never proves exit)`,
      };
    }
    if (hookState === "stopped" && paneState !== "waiting_background" && paneState !== "working") {
      return {
        liveness: "live",
        state: "stopped",
        source: "hook",
        next: reportComplete
          ? "run validate-report to accept the finished report"
          : "inspect worker output (leader-job read), nudge or recycle: agy emitted Stop without a valid report",
      };
    }
    if (hookState === "idle_prompt" && paneState !== "waiting_background" && paneState !== "working") {
      return {
        liveness: "live",
        state: "idle_prompt",
        source: "hook",
        next: reportComplete
          ? "run validate-report to accept the finished report"
          : "inspect worker output (leader-job read) or send follow-up/nudge: agy is idle at prompt",
      };
    }
  }

  // 3. Fallback heuristic sources (pane buffer, report, disk mtimes).
  if (paneState === "working") {
    return {
      liveness: "live",
      state: "working",
      source: source ?? "pane",
      next: "wait: terminal pane shows active work",
    };
  }
  if (paneState === "waiting_background") {
    return {
      liveness: "live",
      state: "waiting_background",
      source: "pane",
      next: "wait: terminal pane has active background task(s)",
    };
  }
  if (paneState === "idle_prompt") {
    return {
      liveness: "live",
      state: "idle_prompt",
      source: source ?? "pane",
      next: reportComplete
        ? "run validate-report to accept the finished report"
        : "inspect worker output (leader-job read) or send follow-up: pane is idle at prompt",
    };
  }
  if (round?.settledAt || reportComplete) {
    return {
      liveness: registryState === "alive" ? "live" : "unverifiable",
      state: "idle_prompt",
      source: source ?? "report",
      next: "run validate-report to check the settled report",
    };
  }
  if (typeof lastActivityAt === "number" && now - lastActivityAt < idleThresholdMs && source && source !== "dispatch" && source !== "registry") {
    return {
      liveness: "live",
      state: "working",
      source,
      next: `wait: recent activity from ${source}`,
    };
  }

  // 4. Silence / missing hook / no recent heuristic signal: NEVER prove exit -> `unverifiable`.
  const recentDispatch = typeof lastActivityAt === "number" && now - lastActivityAt < idleThresholdMs;
  return {
    liveness: "unverifiable",
    state: recentDispatch ? "working" : "idle_prompt",
    source: source ?? "registry",
    next: `inspect with leader-job read or worker-status${termHint}; silence never proves exit — do not close without verification`,
  };
}

/**
 * Evaluate all Agy liveness sources synchronously (hook activity first, then disk sources + optional pre-fetched `paneInfo` / snapshot).
 * Returns `{ lastActivityAt, source, active, paneState, hookState, hookActivity, hookEventAt, hookStopAt, hookTool, hookFresh, progressLastLine, sources }`.
 */
export function inspectAgyLiveness({
  jobDir = null,
  job = null,
  round = null,
  reportInfo = null,
  agyDataDir = null,
  paneInfo = null,
  terminal = null,
  runsDir = null,
  hookActivity = undefined,
  now = Date.now(),
  worktreeOpts = {},
  env = process.env,
} = {}) {
  const termId = terminal ?? round?.worker?.terminal ?? null;
  const resolvedPane = paneInfo ?? readPaneSnapshot(termId, env) ?? {
    checked: false,
    available: false,
    state: null,
    active: false,
    backgroundTasks: 0,
    indicator: null,
    sessionState: null,
    cwd: null,
  };

  const slug = inferSlug(job, round);
  const dispatchedAt = typeof round?.dispatchedAt === "number" ? round.dispatchedAt : 0;

  // Priority source: hook lifecycle activity (`<runs>/<terminal>.agy.json`).
  const hookRec = hookActivity !== undefined ? hookActivity : termId ? readAgyActivity(termId, { runsDir, env }) : null;
  const hookState = hookRec ? classifyAgyActivity(hookRec, now) : "unknown";
  const hookEventAt = parseIsoMs(hookRec?.lastEventAt);
  const hookStopAt = parseIsoMs(hookRec?.stopAt);
  const hookTool = typeof hookRec?.tool === "string" && hookRec.tool ? hookRec.tool : null;
  const hookConvId = typeof hookRec?.conversationId === "string" && hookRec.conversationId ? hookRec.conversationId : null;
  const hookAvailable = Boolean(hookRec && hookState !== "unknown");
  const hookFresh = hookAvailable && (!(dispatchedAt > 0) || hookEventAt === null || hookEventAt >= dispatchedAt);

  const progressLog = readAgyProgressLog(jobDir, slug, { afterMs: dispatchedAt });
  const jobDirScan = scanAgyJobDirMtime(jobDir, round, progressLog.path);

  const wtDirs = resolveAgyWorktreeDirs({ job, round, paneCwd: resolvedPane?.cwd ?? null });
  const hintFiles = Array.isArray(round?.files) ? round.files : [];
  const worktreeScan = scanWorktreeMtime(wtDirs, { ...worktreeOpts, hintFiles });

  const sessionId = round?.resumedFrom?.session ?? (hookFresh ? hookConvId : null) ?? null;
  const transcript = probeAgyTranscript({
    agyDataDir,
    promptPath: round?.promptPath ?? null,
    sessionId,
    afterMs: dispatchedAt,
    env,
  });

  let lastActivityAt = dispatchedAt;
  let source = dispatchedAt > 0 ? "dispatch" : null;

  const bump = (ts, name) => {
    if (typeof ts === "number" && Number.isFinite(ts) && ts > lastActivityAt) {
      lastActivityAt = ts;
      source = name;
    }
  };

  if (hookFresh && typeof hookEventAt === "number") bump(hookEventAt, "hook");
  if (reportInfo?.fresh && typeof reportInfo.mtimeMs === "number") bump(reportInfo.mtimeMs, "report");
  bump(jobDirScan.mtimeMs, "job_dir");
  if (progressLog.exists && progressLog.fresh) bump(progressLog.mtimeMs, "progress_log");
  bump(worktreeScan.mtimeMs, "worktree");
  bump(transcript.mtimeMs, "transcript");

  const hookActive = hookFresh && (hookState === "working" || hookState === "waiting_tool");
  const paneActive = resolvedPane?.active === true;
  const active = hookActive || paneActive;
  if (hookActive) {
    // Hook proves active thinking/tool execution right now: silence during a long tool never proves exit.
    if (typeof hookEventAt === "number" && hookEventAt >= lastActivityAt) {
      lastActivityAt = hookEventAt;
    }
    source = "hook";
  } else if (paneActive) {
    // Active pane spinner / background task proves liveness right now even when disk writes paused.
    if (now > lastActivityAt) {
      lastActivityAt = now;
      source = "pane";
    } else if (!source) {
      source = "pane";
    }
  }

  const quietMinOf = (ts) => (typeof ts === "number" && Number.isFinite(ts) && ts > 0 ? Math.max(0, Math.floor((now - ts) / 60_000)) : null);

  const sources = {
    hook: {
      checked: Boolean(termId),
      available: hookAvailable,
      fresh: hookFresh,
      path: termId ? fwd(agyActivityPath(termId, { runsDir, env }) ?? "") || null : null,
      state: hookAvailable ? hookState : null,
      rawState: hookRec?.state ?? null,
      lastEvent: hookRec?.lastEvent ?? null,
      lastEventAt: hookEventAt,
      quietMin: quietMinOf(hookEventAt),
      ...(hookStopAt ? { stopAt: hookStopAt } : {}),
      ...(hookTool ? { tool: hookTool } : {}),
      ...(hookConvId ? { conversationId: hookConvId } : {}),
      ...(hookRec?.counts ? { counts: hookRec.counts } : {}),
    },
    jobDir: {
      checked: jobDirScan.checked,
      mtimeMs: jobDirScan.mtimeMs,
      quietMin: quietMinOf(jobDirScan.mtimeMs),
      ...(jobDirScan.latestFile ? { latestFile: jobDirScan.latestFile } : {}),
    },
    progressLog: {
      checked: Boolean(progressLog.path),
      exists: progressLog.exists,
      path: progressLog.path,
      mtimeMs: progressLog.mtimeMs,
      quietMin: quietMinOf(progressLog.mtimeMs),
      lastLine: progressLog.lastLine,
    },
    worktree: {
      checked: worktreeScan.checked,
      paths: worktreeScan.paths,
      mtimeMs: worktreeScan.mtimeMs,
      quietMin: quietMinOf(worktreeScan.mtimeMs),
      ...(worktreeScan.latestFile ? { latestFile: worktreeScan.latestFile } : {}),
      scannedFiles: worktreeScan.scannedFiles,
      truncated: worktreeScan.truncated,
      elapsedMs: worktreeScan.elapsedMs,
    },
    transcript: {
      checked: transcript.checked,
      sessionId: transcript.sessionId,
      ...(transcript.transcriptPath ? { transcriptPath: transcript.transcriptPath } : {}),
      mtimeMs: transcript.mtimeMs,
      quietMin: quietMinOf(transcript.mtimeMs),
    },
    pane: {
      checked: Boolean(resolvedPane?.checked),
      available: Boolean(resolvedPane?.available),
      state: resolvedPane?.state ?? null,
      active: paneActive,
      backgroundTasks: resolvedPane?.backgroundTasks ?? 0,
      indicator: resolvedPane?.indicator ?? null,
      sessionState: resolvedPane?.sessionState ?? null,
    },
  };

  return {
    lastActivityAt: lastActivityAt || null,
    source,
    active,
    paneState: resolvedPane?.state ?? null,
    hookState: hookFresh ? hookState : null,
    hookActivity: hookFresh ? hookRec : null,
    hookEventAt: hookFresh ? hookEventAt : null,
    hookStopAt: hookFresh ? hookStopAt : null,
    hookTool: hookFresh ? hookTool : null,
    hookFresh,
    progressLastLine: progressLog.lastLine,
    sources,
  };
}

/**
 * Derive worker-status output for an Agy worker terminal:
 * `{ ok: true, terminal, cli: "agy", liveness: live|exited|unverifiable, state: working|waiting_tool|waiting_background|idle_prompt|stopped|ended, next, lastActivityAt, idleSec, source, ... }`.
 */
export function buildAgyWorkerStatus({
  terminal,
  registryState = "unknown",
  assignedAt = null,
  jobMatch = null,
  paneInfo = null,
  agyDataDir = null,
  runsDir = null,
  hookActivity = undefined,
  now = Date.now(),
  idleThresholdMs = DEFAULT_AGY_IDLE_MS,
  worktreeOpts = {},
  env = process.env,
}) {
  const live = inspectAgyLiveness({
    jobDir: jobMatch?.dir ?? null,
    job: jobMatch?.job ?? null,
    round: jobMatch?.round ?? null,
    agyDataDir,
    paneInfo,
    terminal,
    runsDir,
    hookActivity,
    now,
    worktreeOpts,
    env,
  });

  let lastActivityAt = live.lastActivityAt;
  let source = live.source;
  if (!lastActivityAt && typeof assignedAt === "number" && assignedAt > 0) {
    lastActivityAt = assignedAt;
    source = "registry";
  }

  const round = jobMatch?.round ?? null;
  const classified = classifyAgyThreeValuedLiveness({
    terminal,
    hookState: live.hookState,
    hookRec: live.hookActivity,
    hookFresh: live.hookFresh,
    paneState: live.paneState,
    registryState,
    round,
    reportComplete: Boolean(round?.settledAt),
    lastActivityAt,
    source,
    now,
    idleThresholdMs,
  });

  return {
    ok: true,
    terminal,
    cli: "agy",
    liveness: classified.liveness,
    state: classified.state,
    next: classified.next,
    lastActivityAt: lastActivityAt ?? null,
    idleSec: typeof lastActivityAt === "number" ? Math.max(0, Math.round((now - lastActivityAt) / 1000)) : null,
    source: classified.source ?? source ?? "none",
    ...(live.hookTool ? { lastTool: live.hookTool } : {}),
    ...(live.hookActivity?.lastEvent ? { hookEvent: live.hookActivity.lastEvent } : {}),
    ...(jobMatch?.job?.job ? { job: jobMatch.job.job } : {}),
    ...(typeof round?.n === "number" ? { round: round.n } : {}),
    ...(live.progressLastLine ? { progressLastLine: live.progressLastLine } : {}),
    sources: live.sources,
  };
}
