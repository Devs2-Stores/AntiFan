// worker-protocol.mjs - Orca-aligned worker protocol helpers:
//   - `worker note`: append bounded (<= 500 char) status note to progress log without waking Leader
//   - `worker done`: lint report and append `worker_done` wake event into `<leaderDir>/inbox.jsonl`
//   - `read`: read worker output (Agy transcript tail first, fallback to ANSI-stripped pane buffer; no tool dumps/secrets)
//   - `checkWorkerCloseGuard`: refuse closing live working/waiting_tool panes or panes with recent (<= 5 min) worktree edits

import * as fs from "node:fs";
import * as path from "node:path";
import { classifyAgyActivity, readAgyActivity } from "./agy-activity.mjs";
import {
  findAgyJobForTerminal,
  inferSlug,
  progressLogPathFor,
  readPaneSnapshot,
  resolveAgyTranscriptPath,
  resolveAgyWorktreeDirs,
  scanWorktreeMtime,
  stripAnsi,
} from "./agy-liveness.mjs";
import { appendInboxEvents, defaultDirs, inboxFileOf } from "./fleet-watch.mjs";
import { effectiveRunState, pidAlive } from "./worker-liveness.mjs";

export const WORKER_NOTE_MAX_CHARS = 500;
export const WORKER_DONE_OUTCOMES = ["succeeded", "failed"];
export const RECENT_WORKTREE_MS = 5 * 60_000;
export const DEFAULT_READ_LIMIT = 40;
export const MAX_READ_LIMIT = 200;

const TRANSCRIPT_TAIL_BYTES = 256 * 1024;
const MAX_LINE_CHARS = 300;
const DEFAULT_JOBS_ROOT = "E:/Work/scratch/leader";
const DEFAULT_DATA_ROOT = "E:/Work/.antifan-data";

const fwd = (p) => String(p).replace(/\\/g, "/");

const SECRET_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{12,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{16,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}\b/gi,
  /\bANTIFAN_SECRET_[A-Z0-9_]*\s*=\s*\S+/gi,
  /\b(password|passwd|secret|api[_-]?key|access[_-]?token|refresh[_-]?token)\s*[:=]\s*["']?[^\s"',;]{6,}["']?/gi,
];

/** Redact secret-looking tokens and collapse control chars before printing worker output tail. */
export function redactSecrets(text) {
  if (typeof text !== "string" || !text) return "";
  let out = text;
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, (match, key) => (key ? `${key}=[REDACTED]` : "[REDACTED]"));
  }
  return out;
}

function sanitizeLine(text, maxChars = MAX_LINE_CHARS) {
  const clean = redactSecrets(String(text ?? ""))
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars - 1)}…`;
}

/**
 * Append a short (<= 500 chars) progress note to `<jobDir>/<slug>.progress.log`.
 * Never writes to `inbox.jsonl` and never wakes the Leader.
 */
export function appendWorkerNote({ jobDir, job, round, text, now = Date.now() }) {
  if (typeof text !== "string") {
    return { ok: false, code: "USAGE", message: "--text is required" };
  }
  const clean = text
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) {
    return { ok: false, code: "USAGE", message: "--text must be a non-empty note" };
  }
  if (clean.length > WORKER_NOTE_MAX_CHARS) {
    return {
      ok: false,
      code: "USAGE",
      message: `--text is ${clean.length} characters, exceeding the ${WORKER_NOTE_MAX_CHARS}-character limit`,
    };
  }
  const slug = inferSlug(job, round) || job?.slug || "job";
  const logPath = progressLogPathFor(jobDir, slug);
  if (!logPath) {
    return { ok: false, code: "USAGE", message: "cannot resolve progress log path for job" };
  }
  const iso = new Date(now).toISOString();
  const line = `${iso} r${round.n} note ${clean}\n`;
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  fs.appendFileSync(logPath, line, "utf8");
  return {
    ok: true,
    job: job.job,
    round: round.n,
    progressLog: logPath,
    at: iso,
    text: clean,
    wake: false,
  };
}

/**
 * Validate a worker's report with the same `lint-report` rules and emit a `worker_done` wake event
 * into the Leader's `<leaderDir>/inbox.jsonl`.
 */
export function emitWorkerDone({
  jobDir,
  job,
  round,
  outcome,
  reportPath,
  inboxFile = null,
  leader = null,
  lintReportFn,
  now = Date.now(),
  env = process.env,
}) {
  const normOutcome = typeof outcome === "string" ? outcome.trim().toLowerCase() : "";
  if (!WORKER_DONE_OUTCOMES.includes(normOutcome)) {
    return {
      ok: false,
      code: "USAGE",
      message: `--outcome must be ${WORKER_DONE_OUTCOMES.join(" or ")} (got ${JSON.stringify(outcome)})`,
    };
  }
  const resolvedReport = reportPath ? fwd(path.resolve(reportPath)) : round?.reportPath ? fwd(path.resolve(round.reportPath)) : null;
  if (!resolvedReport) {
    return { ok: false, code: "USAGE", message: "--report <path> is required" };
  }
  if (!fs.existsSync(resolvedReport)) {
    return { ok: false, code: "USAGE", message: `report file does not exist: ${resolvedReport}` };
  }
  const lint = lintReportFn(resolvedReport, { kind: round.kind, job, jobDir });
  if (!lint.ok) {
    return {
      ok: false,
      code: "CHECK_FAILED",
      message: `report failed lint-report (${lint.errors.length} error(s)): ${lint.errors.join("; ")}`,
      errors: lint.errors,
      warnings: lint.warnings ?? [],
      report: resolvedReport,
    };
  }

  const resolvedLeader = leader || job?.leader?.terminal || env.ANTIFAN_TERMINAL_SESSION_ID?.trim() || null;
  const targetInbox = inboxFile
    ? fwd(path.resolve(inboxFile))
    : resolvedLeader
      ? fwd(inboxFileOf(defaultDirs(env), resolvedLeader))
      : null;

  const slug = inferSlug(job, round) || job?.slug || "job";
  const logPath = progressLogPathFor(jobDir, slug);
  const iso = new Date(now).toISOString();
  if (logPath) {
    try {
      fs.mkdirSync(path.dirname(logPath), { recursive: true });
      fs.appendFileSync(logPath, `${iso} r${round.n} done outcome=${normOutcome} status=${lint.status ?? "?"}\n`, "utf8");
    } catch {
      // progress log is best-effort
    }
  }

  let appended = [];
  if (targetInbox) {
    appended = appendInboxEvents(
      targetInbox,
      [
        {
          key: `worker_done:${job.job}:r${round.n}:${normOutcome}`,
          kind: "worker_done",
          rawKind: "worker_done",
          wake: true,
          at: now,
          leader: resolvedLeader,
          terminal: round.worker?.terminal ?? null,
          job: job.job,
          jobDir: fwd(jobDir),
          round: round.n,
          outcome: normOutcome,
          status: lint.status ?? null,
          report: resolvedReport,
          detail: `round ${round.n} ${normOutcome} (STATUS: ${lint.status ?? "?"})`,
        },
      ],
      { leader: resolvedLeader, now },
    );
  }

  return {
    ok: true,
    job: job.job,
    round: round.n,
    outcome: normOutcome,
    status: lint.status ?? null,
    report: resolvedReport,
    warnings: lint.warnings ?? [],
    inboxFile: targetInbox,
    event: appended[0] ?? null,
    wake: Boolean(targetInbox),
  };
}

// ----------------------------------------------------------------------------------------- read output

function readTailText(filePath, maxBytes) {
  const st = fs.statSync(filePath);
  if (!st.isFile()) return "";
  const start = Math.max(0, st.size - maxBytes);
  const len = st.size - start;
  const buf = Buffer.alloc(len);
  const fd = fs.openSync(filePath, "r");
  try {
    fs.readSync(fd, buf, 0, len, start);
  } finally {
    fs.closeSync(fd);
  }
  return buf.toString("utf8");
}

function extractSafeTranscriptLines(rawText) {
  const out = [];
  for (const rawLine of rawText.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    let entry;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;

    // 1. High-level planner/assistant text only (never tool arguments, file contents, or raw tool outputs).
    const assistantText =
      typeof entry.planner_response?.response === "string"
        ? entry.planner_response.response
        : typeof entry.assistant_message === "string"
          ? entry.assistant_message
          : typeof entry.response === "string"
            ? entry.response
            : entry.type === "message" && entry.message?.role === "assistant"
              ? Array.isArray(entry.message.content)
                ? entry.message.content
                    .filter((c) => c && c.type === "text" && typeof c.text === "string")
                    .map((c) => c.text)
                    .join(" ")
                : typeof entry.message.content === "string"
                  ? entry.message.content
                  : ""
              : "";
    if (assistantText && assistantText.trim()) {
      for (const piece of assistantText.split(/\r?\n/)) {
        const s = sanitizeLine(piece);
        if (s) out.push(s);
      }
      continue;
    }

    // 2. Tool invocation summary: NAME ONLY (never args, never stdout/output).
    const toolName =
      typeof entry.toolCall?.name === "string"
        ? entry.toolCall.name
        : typeof entry.tool_call?.name === "string"
          ? entry.tool_call.name
          : entry.customType === "tool_execution_start" && typeof entry.data?.toolName === "string"
            ? entry.data.toolName
            : null;
    if (toolName) {
      const safeName = toolName.replace(/[\u0000-\u001f\u007f-\u009f\s]+/g, "").slice(0, 80);
      if (safeName) out.push(`[tool] ${safeName}`);
    }
  }
  return out;
}

/** Read bounded safe tail lines from an Agy transcript JSONL file (never prints tool payloads or secrets). */
export function readAgyTranscriptTail(transcriptPath, { limit = DEFAULT_READ_LIMIT, maxBytes = TRANSCRIPT_TAIL_BYTES } = {}) {
  const cap = Math.max(1, Math.min(MAX_READ_LIMIT, Number.isInteger(limit) ? limit : DEFAULT_READ_LIMIT));
  const raw = readTailText(transcriptPath, maxBytes);
  const lines = extractSafeTranscriptLines(raw);
  return lines.slice(-cap);
}

function readPaneBufferFromSnapshot(terminal, env = process.env) {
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
  } else if (data && typeof data === "object" && Object.hasOwn(data, terminal)) {
    row = data[terminal];
  }
  if (!row || typeof row !== "object" || typeof row.buffer !== "string") return null;
  return row.buffer;
}

function formatPaneTailLines(rawBuffer, limit) {
  const cap = Math.max(1, Math.min(MAX_READ_LIMIT, Number.isInteger(limit) ? limit : DEFAULT_READ_LIMIT));
  const clean = stripAnsi(typeof rawBuffer === "string" ? rawBuffer : "");
  const lines = clean
    .split("\n")
    .map((l) => sanitizeLine(l))
    .filter(Boolean);
  return lines.slice(-cap);
}

/**
 * Read recent worker output for a round:
 * 1. Priority: Agy transcript path resolved by `agy-liveness` (safe text + tool names only, redacted).
 * 2. Fallback: Terminal pane buffer stripped of ANSI (redacted, bounded tail).
 */
export async function readWorkerOutput({
  jobDir,
  job,
  round,
  limit = DEFAULT_READ_LIMIT,
  agyDataDir = null,
  runsDir = null,
  readPane = null,
  mcpFactory = null,
  env = process.env,
}) {
  const cap = Math.max(1, Math.min(MAX_READ_LIMIT, Number.isInteger(limit) ? limit : DEFAULT_READ_LIMIT));
  const terminal = round?.worker?.terminal ?? null;

  // 1. Priority: Agy transcript resolved via agy-liveness.
  const tInfo = resolveAgyTranscriptPath({
    agyDataDir,
    promptPath: round?.promptPath ?? null,
    sessionId: round?.resumedFrom?.session ?? null,
    terminal,
    runsDir,
    afterMs: typeof round?.dispatchedAt === "number" ? round.dispatchedAt : 0,
    env,
  });
  if (tInfo.transcriptPath && fs.existsSync(tInfo.transcriptPath)) {
    try {
      const lines = readAgyTranscriptTail(tInfo.transcriptPath, { limit: cap });
      return {
        ok: true,
        source: "transcript",
        job: job?.job ?? null,
        round: round?.n ?? null,
        worker: terminal,
        sessionId: tInfo.sessionId,
        transcriptPath: tInfo.transcriptPath,
        limit: cap,
        lines,
      };
    } catch {
      // fall through to pane buffer
    }
  }

  // 2. Fallback: pane buffer stripped of ANSI.
  let rawBuffer = null;
  if (typeof readPane === "function" && terminal) {
    try {
      const res = await readPane(terminal);
      if (typeof res === "string") rawBuffer = res;
      else if (res && typeof res === "object" && typeof res.buffer === "string") rawBuffer = res.buffer;
    } catch {
      rawBuffer = null;
    }
  }
  if (rawBuffer === null && terminal) {
    rawBuffer = readPaneBufferFromSnapshot(terminal, env);
  }
  if (rawBuffer === null && terminal && typeof mcpFactory === "function" && env.LEADER_DISABLE_PANE_PROBE !== "1") {
    const own = env.ANTIFAN_TERMINAL_SESSION_ID?.trim() || null;
    if (own && own !== terminal) {
      const mcp = mcpFactory();
      try {
        await Promise.race([
          mcp.start(),
          new Promise((_, rej) => setTimeout(() => rej(new Error("mcp start timeout")), 2500)),
        ]);
        const ans = await Promise.race([
          mcp.call("terminal.list", { includeBuffer: true }),
          new Promise((_, rej) => setTimeout(() => rej(new Error("terminal.list timeout")), 2500)),
        ]);
        const row = Array.isArray(ans?.sessions) ? ans.sessions.find((s) => s && s.id === terminal) : null;
        if (typeof row?.buffer === "string") rawBuffer = row.buffer;
      } catch {
        // fail-open
      } finally {
        try {
          mcp.stop();
        } catch {}
      }
    }
  }

  if (typeof rawBuffer === "string") {
    return {
      ok: true,
      source: "pane",
      job: job?.job ?? null,
      round: round?.n ?? null,
      worker: terminal,
      limit: cap,
      lines: formatPaneTailLines(rawBuffer, cap),
    };
  }

  return {
    ok: true,
    source: "none",
    job: job?.job ?? null,
    round: round?.n ?? null,
    worker: terminal,
    limit: cap,
    lines: [],
    note: "no agy transcript or terminal pane buffer available",
  };
}

// ----------------------------------------------------------------------------------------- close guard

function findAnyJobForTerminal(terminal, jobsRoot = null, env = process.env) {
  if (!terminal) return null;
  const agyMatch = findAgyJobForTerminal(terminal, jobsRoot, env);
  if (agyMatch) return agyMatch;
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
    let job;
    try {
      job = JSON.parse(fs.readFileSync(path.join(dir, "job.json"), "utf8"));
    } catch {
      continue;
    }
    if (!job || job.schema !== "leader-job/1" || !Array.isArray(job.rounds)) continue;
    for (let i = job.rounds.length - 1; i >= 0; i--) {
      const r = job.rounds[i];
      if (r?.worker?.terminal !== terminal) continue;
      const open = !r.settledAt && !r.deadAt ? 1 : 0;
      const ts = typeof r.dispatchedAt === "number" ? r.dispatchedAt : job.updatedAt ?? 0;
      if (!best || open > best.open || (open === best.open && ts > best.ts)) {
        best = { dir: fwd(dir), job, round: r, open, ts };
      }
      break;
    }
  }
  return best ? { dir: best.dir, job: best.job, round: best.round } : null;
}

function readOmpRunSafe(runsDir, terminal) {
  if (!runsDir || !terminal) return null;
  try {
    return JSON.parse(fs.readFileSync(path.join(runsDir, `${terminal}.json`), "utf8"));
  } catch {
    return null;
  }
}

/**
 * Guard against closing a live active worker (`liveness: live` with `state: working|waiting_tool`)
 * or a worker whose worktree has files modified in the last `recentWorktreeMs` (default 5 min).
 * Returns `{ blocked: false }` or `{ blocked: true, code, liveness, state, reason, worktreeRecent? }`.
 */
export function checkWorkerCloseGuard({
  terminal,
  runsDir = null,
  jobsRoot = null,
  job = null,
  round = null,
  paneInfo = null,
  now = Date.now(),
  recentWorktreeMs = RECENT_WORKTREE_MS,
  worktreeOpts = {},
  env = process.env,
} = {}) {
  const effectiveRunsDir = runsDir || env.LEADER_RUNS_DIR || path.join(env.ANTIFAN_DATA_ROOT || DEFAULT_DATA_ROOT, "runtime", "runs");

  // 1. Check Agy hook activity (<runs>/<terminal>.agy.json) first.
  const hookRec = terminal ? readAgyActivity(terminal, { runsDir: effectiveRunsDir, env }) : null;
  const hookState = hookRec ? classifyAgyActivity(hookRec, now) : "unknown";
  if (hookState === "working" || hookState === "waiting_tool") {
    const toolSuffix = hookRec?.tool ? ` (tool: ${hookRec.tool})` : "";
    return {
      blocked: true,
      code: "WORKER_ACTIVE",
      liveness: "live",
      state: hookState,
      reason: `worker ${terminal} is live in state ${hookState}${toolSuffix}`,
    };
  }

  // 2. Check OMP run file (<runs>/<terminal>.json).
  const ompRun = terminal ? readOmpRunSafe(effectiveRunsDir, terminal) : null;
  if (ompRun) {
    const eff = effectiveRunState(ompRun, { now, pidAlive: pidAlive(ompRun.pid) });
    if (eff.ompAlive !== false && eff.state === "running") {
      return {
        blocked: true,
        code: "WORKER_ACTIVE",
        liveness: "live",
        state: "working",
        reason: `OMP worker ${terminal} is live and running (runSeq ${ompRun.runSeq ?? "?"})`,
      };
    }
  }

  // 3. Check pane snapshot / provided paneInfo.
  const resolvedPane = paneInfo ?? (terminal ? readPaneSnapshot(terminal, env) : null);
  if (resolvedPane && (resolvedPane.state === "working" || resolvedPane.state === "waiting_background")) {
    return {
      blocked: true,
      code: "WORKER_ACTIVE",
      liveness: "live",
      state: "working",
      reason: `worker ${terminal} pane is live (${resolvedPane.state})`,
    };
  }

  // 4. Check worktree recent modifications (<= 5 min).
  const match = job || round ? { job, round } : findAnyJobForTerminal(terminal, jobsRoot, env);
  const wtDirs = resolveAgyWorktreeDirs({
    job: match?.job ?? null,
    round: match?.round ?? null,
    paneCwd: resolvedPane?.cwd ?? null,
  });
  if (wtDirs.length > 0 && recentWorktreeMs > 0) {
    const scan = scanWorktreeMtime(wtDirs, worktreeOpts);
    if (typeof scan.mtimeMs === "number" && Number.isFinite(scan.mtimeMs)) {
      const ageMs = now - scan.mtimeMs;
      if (ageMs <= recentWorktreeMs && ageMs >= -60_000) {
        const ageSec = Math.max(0, Math.round(ageMs / 1000));
        return {
          blocked: true,
          code: "WORKTREE_RECENT_EDIT",
          liveness: hookState !== "unknown" ? "live" : "unverifiable",
          state: hookState !== "unknown" ? hookState : "working",
          worktreeRecent: {
            latestFile: scan.latestFile,
            mtimeMs: scan.mtimeMs,
            ageSec,
          },
          reason: `worktree of ${terminal} has a file modified ${ageSec}s ago (${scan.latestFile})`,
        };
      }
    }
  }

  return { blocked: false };
}
