#!/usr/bin/env node
// leader-wake.mjs - push-wake an idle Leader pane from fleet events and read the FIFO inbox.
//
// Usage:
//   node scripts/leader/leader-wake.mjs --leader <terminalId> [--once] [--watch] [--dry-run] [--peek]
//        [--throttle-sec 60] [--poll-ms 2000] [--timeout-min N] [--inbox-only] [--json]
//        [--inbox-file FILE] [--cursor-file FILE] [--events-file FILE]
//        [--config-dir DIR] [--runs-dir DIR] [--sessions-dir DIR] [--jobs-root DIR]
//
//   node scripts/leader/leader-wake.mjs inbox [--leader <terminalId>] [--peek] [--json] [--wake-only]
//        [--inbox-file FILE] [--cursor-file FILE] [--config-dir DIR]
//
// Design:
// - Reads append-only `<leaderDir>/inbox.jsonl` (populated by `fleet-watch.mjs` or synced via `scanFleet` when no
//   live `fleet-watch --serve` owns the ledger).
// - Durable cursor `<leaderDir>/inbox.cursor` tracks `readSeq` (FIFO inbox reads), `wokenSeq` (already pushed to
//   the Leader pane so every event wakes at most once), and `lastWakeAt` (60 s anti-storm throttle).
// - Only types into the Leader pane when its OMP run file reports `state === "idle"` and live, never interrupting
//   a running or `waiting_user` turn. Coalesces all pending wake events into one short single-line message.
// - Non-wake events (`note`, `progress`, `new-worker`, `wake: false`) never wake the Leader.
// - `--watch` runs as one background process and exits cleanly (code 0) once no open jobs remain for the Leader.

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { classifyAgyActivity, readAgyActivity } from "./agy-activity.mjs";
import { MESSAGE_CONTROL_CHARS, validateBroadcastText } from "./broadcast.mjs";
import { McpStdio } from "./close-worker.mjs";
import {
  NON_WAKE_INBOX_KINDS,
  WAKE_INBOX_KINDS,
  appendEvents,
  appendInboxEvents,
  defaultDirs,
  inboxFileOf,
  inboxReader,
  jobIndexOf,
  jobsCache,
  ledgerFileOf,
  liveServeHolder,
  normalizeInboxEvent,
  readInbox,
  readRunFile,
  scanFleet,
  serveLockFileOf,
} from "./fleet-watch.mjs";
import { defaultSessionsDir, effectiveRunState, pidAlive } from "./worker-liveness.mjs";

export const CURSOR_SCHEMA = "leader-inbox-cursor/1";
export const DEFAULT_THROTTLE_SEC = 60;
export const DEFAULT_POLL_MS = 2_000;
export const DEFAULT_JOBS_ROOT = "E:/Work/scratch/leader";

const TERMINAL_ID = /^[A-Za-z0-9._-]+$/;
const RENAME_RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const SUMMARY_BUDGET_CHARS = 320;
const COALESCE_WATCH_MS = 100;
const SCRIPT_PATH = fileURLToPath(import.meta.url).replace(/\\/g, "/");

const EXTRA_WAKE_KINDS = new Set([
  "worker_done",
  "done",
  "needs-input",
  "stale",
  "failed",
  "worker-dead",
  "worker-stale",
  "worker-ended",
  "worker-undelivered",
  "worker-no-omp",
  "idle-without-report",
  "overlap",
  "spawned",
  "spawn_failed",
  "spawn_expired",
]);

const fwd = (p) => String(p).replace(/\\/g, "/");

const HELP = `leader-wake.mjs - push-wake an idle Leader pane from fleet events and read the FIFO inbox

Usage:
  node scripts/leader/leader-wake.mjs --leader <terminalId> [--once] [--watch] [--dry-run] [--peek]
       [--throttle-sec ${DEFAULT_THROTTLE_SEC}] [--poll-ms ${DEFAULT_POLL_MS}] [--timeout-min N] [--inbox-only] [--json]
       [--inbox-file FILE] [--cursor-file FILE] [--events-file FILE]
       [--config-dir DIR] [--runs-dir DIR] [--sessions-dir DIR] [--jobs-root DIR]

  node scripts/leader/leader-wake.mjs inbox [--leader <terminalId>] [--peek] [--json] [--wake-only]
       [--inbox-file FILE] [--cursor-file FILE] [--config-dir DIR]

Options:
  --leader ID         Leader terminal ID (default: env ANTIFAN_TERMINAL_SESSION_ID)
  --once              Run one scan/wake pass and exit (default when --watch is not set)
  --watch             Run continuously until no open jobs remain for --leader (or timeout/signal)
  --dry-run           Build wake payload without writing to the Leader pane or advancing cursor
  --peek              Read-only look: never write to pane, inbox, ledger, or cursor
  --throttle-sec N    Minimum seconds between wake messages (default: ${DEFAULT_THROTTLE_SEC})
  --poll-ms N         Fallback watch poll interval in ms (default: ${DEFAULT_POLL_MS})
  --timeout-min N     Optional maximum runtime in minutes for --watch (exit 3 on timeout)
  --inbox-only        Do not run fleet-watch scanFleet; read existing inbox.jsonl only
  --wake-only         (inbox subcommand) Return wake-class events only
  --json              Emit machine-readable JSON output
  --inbox-file FILE   Override <leaderDir>/inbox.jsonl path
  --cursor-file FILE  Override <leaderDir>/inbox.cursor path
  --events-file FILE  Override fleet-watch ledger path
  --jobs-root DIR     Jobs directory (default: env LEADER_JOBS_ROOT or ${DEFAULT_JOBS_ROOT})
  --config-dir DIR    AntiFan config dir (leader-terminals.json)
  --runs-dir DIR      OMP runs dir (<terminal>.json)
  --sessions-dir DIR  OMP sessions dir
  -h, --help          Show this help
`;

export function cursorFileOf(inboxFile) {
  return path.join(path.dirname(inboxFile), "inbox.cursor");
}

function emptyCursor() {
  return { schema: CURSOR_SCHEMA, readSeq: 0, wokenSeq: 0, lastWakeAt: 0, updatedAt: 0 };
}

function nonNegInt(v, fallback = 0) {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : fallback;
}

/** Read `<leaderDir>/inbox.cursor` (supports JSON schema or a bare integer seq). Missing/corrupt -> zero cursor. */
export function readCursor(cursorFile) {
  let raw;
  try {
    raw = fs.readFileSync(cursorFile, "utf8").trim();
  } catch {
    return emptyCursor();
  }
  if (!raw) return emptyCursor();
  if (/^\d+$/.test(raw)) {
    const seq = Number(raw);
    return { schema: CURSOR_SCHEMA, readSeq: seq, wokenSeq: seq, lastWakeAt: 0, updatedAt: 0 };
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return emptyCursor();
    const readSeq = nonNegInt(parsed.readSeq, nonNegInt(parsed.seq, 0));
    const wokenSeq = nonNegInt(parsed.wokenSeq, readSeq);
    const lastWakeAt = typeof parsed.lastWakeAt === "number" && Number.isFinite(parsed.lastWakeAt) && parsed.lastWakeAt >= 0 ? parsed.lastWakeAt : 0;
    const updatedAt = typeof parsed.updatedAt === "number" && Number.isFinite(parsed.updatedAt) && parsed.updatedAt >= 0 ? parsed.updatedAt : 0;
    const wokenKeys = Array.isArray(parsed.wokenKeys) ? parsed.wokenKeys.filter((key) => typeof key === "string" && key) : [];
    return { schema: CURSOR_SCHEMA, readSeq, wokenSeq, lastWakeAt, updatedAt, ...(wokenKeys.length ? { wokenKeys } : {}) };
  } catch {
    return emptyCursor();
  }
}

/** Atomically write `<leaderDir>/inbox.cursor` with Windows transient-rename retries. */
export function writeCursorAtomic(cursorFile, cursor) {
  const dir = path.dirname(cursorFile);
  fs.mkdirSync(dir, { recursive: true });
  const payload = {
    schema: CURSOR_SCHEMA,
    readSeq: nonNegInt(cursor.readSeq, 0),
    wokenSeq: nonNegInt(cursor.wokenSeq, 0),
    ...(cursor.wokenKeys?.length ? { wokenKeys: cursor.wokenKeys } : {}),
    lastWakeAt: typeof cursor.lastWakeAt === "number" && Number.isFinite(cursor.lastWakeAt) ? cursor.lastWakeAt : 0,
    updatedAt: typeof cursor.updatedAt === "number" && Number.isFinite(cursor.updatedAt) ? cursor.updatedAt : Date.now(),
  };
  const tmp = path.join(dir, `.inbox.cursor.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`);
  fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(tmp, cursorFile);
      return payload;
    } catch (e) {
      if (attempt >= 8 || !RENAME_RETRY_CODES.has(e.code)) {
        try {
          fs.rmSync(tmp, { force: true });
        } catch {}
        throw e;
      }
      Atomics.wait(sleepBuf, 0, 0, 25 * (attempt + 1));
    }
  }
}

export const WAKE_STATE_SCHEMA = "leader-wake-state/1";

/** `<leaderDir>/wake-state.json`: what the watcher last saw, so a busy pane's backlog is not invisible. */
export function wakeStateFileOf(inboxFile) {
  return path.join(path.dirname(inboxFile), "wake-state.json");
}

/**
 * Write `<leaderDir>/wake-state.json` atomically. Only the `--watch` loop that owns a Leader writes it,
 * every tick, after it has seen the inbox: the host (and a human reading the data root) can then tell
 * "no events" from "12 wake events waiting behind a busy pane" without re-deriving the wake rules.
 */
export function writeWakeStateAtomic(inboxFile, state, now = Date.now()) {
  const dir = path.dirname(inboxFile);
  fs.mkdirSync(dir, { recursive: true });
  const payload = {
    schema: WAKE_STATE_SCHEMA,
    leader: state.leader ?? null,
    at: nonNegInt(state.at, now),
    action: typeof state.action === "string" ? state.action : null,
    reason: typeof state.reason === "string" ? state.reason : null,
    pendingWake: nonNegInt(state.pendingWake, 0),
    pendingNotes: nonNegInt(state.pendingNotes, 0),
    openJobs: nonNegInt(state.openJobs, 0),
    lastWakeAt: nonNegInt(state.lastWakeAt, 0),
    cursor: {
      readSeq: nonNegInt(state.cursor?.readSeq, 0),
      wokenSeq: nonNegInt(state.cursor?.wokenSeq, 0),
    },
  };
  const file = wakeStateFileOf(inboxFile);
  const tmp = path.join(dir, `.wake-state.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`);
  fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(tmp, file);
      return payload;
    } catch (e) {
      if (attempt >= 8 || !RENAME_RETRY_CODES.has(e.code)) {
        try {
          fs.rmSync(tmp, { force: true });
        } catch {}
        throw e;
      }
      Atomics.wait(sleepBuf, 0, 0, 25 * (attempt + 1));
    }
  }
}

/**
 * True iff an inbox record should wake the Leader.
 * Wake classes: settled (worker_done), question, escalation/dead/stalled, needs_input.
 * Notes / progress / informational records never wake.
 */
export function isWakeEvent(ev) {
  if (!ev || typeof ev !== "object") return false;
  if (ev.wake === false) return false;
  const kind = String(ev.kind ?? "").toLowerCase().trim();
  if (!kind) return false;
  if (NON_WAKE_INBOX_KINDS.has(kind)) return false;
  if (WAKE_INBOX_KINDS.has(kind) || EXTRA_WAKE_KINDS.has(kind)) return true;
  if (kind === "report") {
    const st = typeof ev.status === "string" ? ev.status.toUpperCase() : "";
    return st === "DONE" || st === "PENDING" || st === "NEEDS_INPUT" || st === "FAILED";
  }
  return ev.wake === true;
}

/**
 * Inspect the Leader's OMP run file to prove the pane is alive and idle before typing a wake message.
 * Note: OMP run files do not expose unsent user keystrokes in the input box; `hasPendingUserInput` is an
 * optional hook for tests or future host telemetry (reported as `"unmeasurable"` when omitted).
 */
export function inspectLeaderPane(leader, opts = {}, now = Date.now()) {
  const run = readRunFile(opts.runsDir, leader);
  if (!run) {
    const agy = readAgyActivity(leader, { runsDir: opts.runsDir });
    if (agy) {
      const agyState = classifyAgyActivity(agy, now);
      if (agyState === "idle_prompt" || agyState === "stopped") {
        return { ready: true, reason: "idle", state: "idle", cli: "agy", agyState, runSeq: null, ompAlive: null, userInputCheck: "unmeasurable" };
      }
      if (agyState === "working" || agyState === "waiting_tool") {
        return { ready: false, reason: "leader-busy", state: agyState, cli: "agy", runSeq: null, ompAlive: null, userInputCheck: "unavailable" };
      }
    }
    return { ready: false, reason: "no-run-file", state: null, runSeq: null, ompAlive: false, userInputCheck: "unavailable" };
  }
  if (run.unreadable) {
    return {
      ready: false,
      reason: "run-file-unreadable",
      state: null,
      runSeq: null,
      ompAlive: null,
      why: run.error ?? "bad JSON",
      userInputCheck: "unavailable",
    };
  }
  const checkPid = opts.pidOf ?? ((r) => pidAlive(r.pid));
  const eff = effectiveRunState(run, { now, pidAlive: checkPid(run) });
  const runSeq = typeof run.runSeq === "number" ? run.runSeq : null;
  if (eff.state === "ended" || eff.ompAlive === false) {
    return {
      ready: false,
      reason: "leader-not-alive",
      state: eff.state ?? "ended",
      runSeq,
      ompAlive: eff.ompAlive,
      why: eff.why ?? "OMP is not alive",
      userInputCheck: "unavailable",
    };
  }
  if (eff.state === "running") {
    return { ready: false, reason: "leader-busy", state: "running", runSeq, ompAlive: eff.ompAlive, userInputCheck: "unavailable" };
  }
  if (eff.state === "waiting_user") {
    return { ready: false, reason: "leader-waiting-user", state: "waiting_user", runSeq, ompAlive: eff.ompAlive, userInputCheck: "unavailable" };
  }
  if (eff.state !== "idle") {
    return {
      ready: false,
      reason: `leader-state-${eff.state ?? "unknown"}`,
      state: eff.state,
      runSeq,
      ompAlive: eff.ompAlive,
      userInputCheck: "unavailable",
    };
  }
  if (typeof opts.hasPendingUserInput === "function") {
    const typing = opts.hasPendingUserInput(leader, run);
    const pending = typeof typing === "object" && typing !== null ? Boolean(typing.pending) : Boolean(typing);
    if (pending) {
      return { ready: false, reason: "user-typing", state: "idle", runSeq, ompAlive: eff.ompAlive, userInputCheck: "measured-pending" };
    }
    return { ready: true, reason: "idle", state: "idle", runSeq, ompAlive: eff.ompAlive, userInputCheck: "measured-empty" };
  }
  return { ready: true, reason: "idle", state: "idle", runSeq, ompAlive: eff.ompAlive, userInputCheck: "unmeasurable" };
}

function sanitizeInline(text) {
  return String(text ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(new RegExp(MESSAGE_CONTROL_CHARS.source, "g"), "")
    .replace(/\s+/g, " ")
    .trim();
}

function formatEventItem(ev) {
  const subject = sanitizeInline(ev.job || ev.terminal || "fleet");
  const kind = String(ev.kind ?? "").toLowerCase();
  if (kind === "question") {
    const qid = sanitizeInline(ev.questionId || ev.question?.id || "q-?");
    return `${subject} question ${qid}`;
  }
  if (kind === "settled" || kind === "worker_done" || kind === "done") {
    const st = typeof ev.status === "string" && ev.status && ev.status.toUpperCase() !== "DONE" ? ` (${sanitizeInline(ev.status)})` : "";
    return `${subject} settled${st}`;
  }
  if (kind === "needs_input" || kind === "needs-input") {
    return `${subject} needs_input`;
  }
  if (kind === "dead" || kind === "worker-dead") {
    return `${subject} dead`;
  }
  if (kind === "stalled" || kind === "stale" || kind === "worker-stale") {
    return `${subject} stalled`;
  }
  if (kind === "spawned") {
    const sid = sanitizeInline(ev.terminal || ev.result?.sessionId || ev.ticketId || "");
    return `${subject} spawned${sid ? ` (${sid})` : ""}`;
  }
  if (kind === "spawn_failed" || kind === "spawn_expired") {
    const tid = sanitizeInline(ev.ticketId || "");
    return `${subject} ${kind}${tid ? ` (${tid})` : ""}`;
  }
  const extra = ev.status ? ` (${sanitizeInline(ev.status)})` : ev.rawKind && ev.rawKind !== "escalation" && ev.rawKind !== kind ? ` (${sanitizeInline(ev.rawKind)})` : "";
  return `${subject} escalation${extra}`;
}

/**
 * Coalesce all pending wake events into one short single-line message validated against `terminal.write { message }` rules.
 */
export function formatWakeMessage(events, { leader = null, scriptPath = SCRIPT_PATH } = {}) {
  const list = Array.isArray(events) ? events : [];
  const items = list.map(formatEventItem);
  let body = "";
  let shown = 0;
  for (const item of items) {
    const next = body ? `${body}; ${item}` : item;
    if (shown > 0 && next.length > SUMMARY_BUDGET_CHARS) break;
    body = next;
    shown += 1;
  }
  if (shown < items.length) {
    body = `${body}; +${items.length - shown} khác`;
  }
  const leaderFlag = leader ? ` --leader ${sanitizeInline(leader)}` : "";
  const cmd = `node ${fwd(scriptPath)} inbox${leaderFlag}`;
  const raw = `[fleet] ${list.length} sự kiện: ${body || "fleet update"}; chạy: ${cmd}`;
  return validateBroadcastText(sanitizeInline(raw));
}

/** List open (state !== "closed") leader-job/1 jobs under `jobsRoot` owned by `leader`. */
export function listOpenJobs(jobsRoot, leader = null) {
  return openJobsOf(jobsCache(jobsRoot).snapshot(leader).owned);
}

function openJobsOf(jobs) {
  const open = [];
  for (const { dir, job } of jobs) {
    if (!Array.isArray(job.rounds)) continue;
    const state = typeof job.state === "string" ? job.state : "open";
    if (state === "closed") continue;
    open.push({ job: job.job ?? path.basename(dir), dir, state });
  }
  return open;
}

// Use the same eligibility rule before delivery and after a potentially slow MCP call.
function pendingInbox(events, cursor, jobs, leader) {
  const floor = Math.max(cursor.readSeq, cursor.wokenSeq);
  const pending = [];
  let byName;
  for (const event of events) {
    if (!Number.isInteger(event.seq) || event.seq < floor || event.seq <= cursor.readSeq) continue;
    // Concurrent appends can share a sequence. Old cursors without keys still cover the entire floor.
    if (event.seq === floor && (!event.key || !cursor.wokenKeys || cursor.wokenKeys.includes(event.key))) continue;
    if (event.job) {
      byName ??= new Map(jobs.map(({ job, dir }) => [job.job ?? path.basename(dir), job]));
      const job = byName.get(event.job);
      if (job && (job.state === "closed" || (leader && job.leader?.terminal !== leader))) continue;
    }
    pending.push(event);
  }
  return pending;
}

/**
 * Sync unreported fleet-watch events into `<leaderDir>/inbox.jsonl` unless a live `--serve` owns the ledger.
 * In `dryRun`/`peek` mode, returns preview events without writing to ledger or inbox.
 */
export function syncFleetToInbox(opts, deps = {}, now = Date.now(), leaderJobs) {
  if (opts.inboxOnly) return { scanned: false, reason: "inbox-only", previewEvents: [] };
  const servedBy = liveServeHolder(serveLockFileOf(opts.eventsFile), now);
  if (servedBy) return { scanned: false, reason: "serve-owns-ledger", servePid: servedBy.pid, previewEvents: [] };

  const runScan = deps.scanFleetImpl ?? scanFleet;
  leaderJobs ??= jobsCache(opts.jobsRoot).snapshot(opts.leader).owned;
  const jobIndex = jobIndexOf(leaderJobs);
  const scan = runScan(
    {
      leader: opts.leader,
      configDir: opts.configDir,
      runsDir: opts.runsDir,
      sessionsDir: opts.sessionsDir,
      eventsFile: opts.eventsFile,
      jobsRoot: opts.jobsRoot,
      leaderJobs,
      jobIndex,
      staleMin: opts.staleMin ?? 90,
      graceSec: opts.graceSec ?? 180,
      reports: new Map(),
      serve: false,
      pidOf: deps.pidOf,
    },
    now,
  );
  if (scan.error) return { scanned: false, reason: "scan-error", error: scan.error, previewEvents: [] };
  if (!scan.events.length) return { scanned: true, appended: 0, previewEvents: [] };

  const withStatus = new Set(scan.events.filter((e) => e.kind === "report" && e.status).map((e) => e.terminal));
  const inboxInput = scan.events.map((e) => (e.kind === "worker-idle" && withStatus.has(e.terminal) ? { ...e, wake: false } : e));

  if (opts.peek || opts.dryRun) {
    const existing = (deps.readInbox ?? readInbox)(opts.inboxFile);
    let lastSeq = existing.reduce((m, r) => (Number.isInteger(r.seq) && r.seq > m ? r.seq : m), 0);
    const seenKeys = new Set(existing.map((r) => r.key).filter(Boolean));
    const previewEvents = [];
    for (const raw of inboxInput) {
      const norm = normalizeInboxEvent(raw, { leader: opts.leader, now, jobIndex });
      if (!norm) continue;
      if (norm.key && seenKeys.has(norm.key)) continue;
      if (norm.key) seenKeys.add(norm.key);
      lastSeq += 1;
      previewEvents.push({ seq: lastSeq, ...norm });
    }
    return { scanned: true, appended: 0, previewEvents };
  }

  appendEvents(opts.eventsFile, scan.events, now);
  const appended = appendInboxEvents(opts.inboxFile, inboxInput, { leader: opts.leader, now, jobIndex, readInbox: deps.readInbox });
  return { scanned: true, appended: appended.length, previewEvents: [] };
}

/** Send one single-line wake message via AntiFan MCP `terminal.write { sessionId, message }`. */
async function sendWakeViaMcp(payload, deps = {}) {
  const client = deps.mcp ?? new McpStdio();
  const ownClient = !deps.mcp;
  if (ownClient) await client.start();
  try {
    return await client.call("terminal.write", payload);
  } finally {
    if (ownClient) client.stop();
  }
}

/**
 * Execute one wake evaluation cycle:
 * 1. Sync fleet events into inbox (unless `--inbox-only` or `--serve` owns the ledger).
 * 2. Collect unwoken events, including new keys sharing the last delivered sequence.
 * 3. Enforce throttle (`throttleSec`, default 60 s) and Leader pane idle check (`inspectLeaderPane`).
 * 4. Coalesce into one short `terminal.write { sessionId, message }` call and advance `wokenSeq` + `lastWakeAt`.
 */
export async function runWakeOnce(opts, deps = {}) {
  const now = typeof deps.now === "function" ? deps.now() : Date.now();
  const jobs = (deps.jobCache ?? jobsCache(opts.jobsRoot)).snapshot(opts.leader);
  const sync = syncFleetToInbox(opts, deps, now, jobs.owned);
  const diskEvents = (deps.readInbox ?? readInbox)(opts.inboxFile);
  const allEvents = sync.previewEvents.length ? [...diskEvents, ...sync.previewEvents] : diskEvents;
  const cursor = readCursor(opts.cursorFile);
  const wakeFloor = Math.max(cursor.readSeq, cursor.wokenSeq);
  const pendingAll = pendingInbox(allEvents, cursor, jobs.all, opts.leader).sort((a, b) => a.seq - b.seq);
  const pendingWake = pendingAll.filter((e) => isWakeEvent(e));
  const skippedNotes = pendingAll.filter((e) => !isWakeEvent(e));

  if (pendingWake.length === 0) {
    return {
      ok: true,
      action: "noop",
      reason: skippedNotes.length > 0 ? "notes-only" : "no-pending-wake",
      leader: opts.leader,
      pendingCount: 0,
      skippedNotesCount: skippedNotes.length,
      cursor,
      sync,
    };
  }

  const throttleMs = (opts.throttleSec ?? DEFAULT_THROTTLE_SEC) * 1000;
  const elapsed = cursor.lastWakeAt > 0 ? now - cursor.lastWakeAt : Infinity;
  if (elapsed < throttleMs) {
    return {
      ok: true,
      action: "throttled",
      reason: "throttle-window",
      retryAfterMs: throttleMs - elapsed,
      leader: opts.leader,
      pendingCount: pendingWake.length,
      skippedNotesCount: skippedNotes.length,
      events: pendingWake,
      cursor,
      sync,
    };
  }

  const pane = (deps.inspectLeader ?? inspectLeaderPane)(
    opts.leader,
    { runsDir: opts.runsDir, pidOf: deps.pidOf, hasPendingUserInput: deps.hasPendingUserInput },
    now,
  );
  if (!pane.ready) {
    return {
      ok: true,
      action: "deferred",
      reason: pane.reason,
      leader: opts.leader,
      pane,
      pendingCount: pendingWake.length,
      skippedNotesCount: skippedNotes.length,
      events: pendingWake,
      cursor,
      sync,
    };
  }

  const message = formatWakeMessage(pendingWake, { leader: opts.leader, scriptPath: opts.scriptPath ?? SCRIPT_PATH });
  const payload = { sessionId: opts.leader, message, purpose: "leader-wake" };
  const maxSeq = pendingWake.reduce((m, e) => Math.max(m, e.seq), wakeFloor);

  if (opts.peek || opts.dryRun) {
    return {
      ok: true,
      action: opts.peek ? "peek" : "dry-run",
      leader: opts.leader,
      pane,
      pendingCount: pendingWake.length,
      skippedNotesCount: skippedNotes.length,
      maxSeq,
      payload,
      message,
      events: pendingWake,
      cursor,
      sync,
    };
  }

  const writer = typeof deps.writeMessage === "function" ? deps.writeMessage : (p) => sendWakeViaMcp(p, deps);
  let res;
  try {
    res = await writer(payload, { leader: opts.leader, events: pendingWake, pane });
  } catch (e) {
    const code = String(e?.code ?? "ERROR");
    const errMsg = String(e?.message ?? e).slice(0, 300);
    const deferred = code === "TERMINAL_BUSY";
    return {
      ok: false,
      action: deferred ? "deferred" : "error",
      reason: code,
      error: { code, message: errMsg },
      leader: opts.leader,
      pane,
      pendingCount: pendingWake.length,
      payload,
      message,
      cursor,
      sync,
    };
  }

  if (res && res.written === false) {
    return {
      ok: false,
      action: "deferred",
      reason: "NOT_WRITTEN",
      error: { code: "NOT_WRITTEN", message: String(res.message ?? "terminal.write returned written:false").slice(0, 300) },
      leader: opts.leader,
      pane,
      pendingCount: pendingWake.length,
      payload,
      message,
      cursor,
      sync,
    };
  }

  const latest = readCursor(opts.cursorFile);
  const wokenSeq = Math.max(latest.wokenSeq, maxSeq);
  const keys = new Set(latest.wokenSeq === wokenSeq ? latest.wokenKeys : undefined);
  for (const event of pendingWake) if (event.seq === wokenSeq && event.key) keys.add(event.key);
  const nextCursor = writeCursorAtomic(opts.cursorFile, {
    readSeq: Math.max(cursor.readSeq, latest.readSeq),
    wokenSeq,
    wokenKeys: [...keys],
    lastWakeAt: now,
    updatedAt: now,
  });

  return {
    ok: true,
    action: "woke",
    leader: opts.leader,
    pane,
    wokenCount: pendingWake.length,
    skippedNotesCount: skippedNotes.length,
    maxSeq,
    payload,
    message,
    delivery: typeof res?.delivery === "string" ? res.delivery : null,
    writtenAt: typeof res?.writtenAt === "number" ? res.writtenAt : null,
    events: pendingWake,
    cursor: nextCursor,
    sync,
  };
}

/**
 * FIFO inbox reader (`leader-wake.mjs inbox [--peek] [--json]`).
 * Returns unread records (`seq > cursor.readSeq`) in ascending `seq` order and advances `readSeq` + `wokenSeq`
 * unless `--peek` is set.
 */
export function readInboxBatch(opts, deps = {}) {
  const now = typeof deps.now === "function" ? deps.now() : Date.now();
  const cursor = readCursor(opts.cursorFile);
  const all = readInbox(opts.inboxFile);
  let unread = all.filter((e) => Number.isInteger(e.seq) && e.seq > cursor.readSeq).sort((a, b) => a.seq - b.seq);
  const highestSeen = unread.length ? unread.at(-1).seq : cursor.readSeq;
  if (opts.wakeOnly) unread = unread.filter((e) => isWakeEvent(e));

  let nextCursor = cursor;
  if (!opts.peek && highestSeen > cursor.readSeq) {
    nextCursor = writeCursorAtomic(opts.cursorFile, {
      readSeq: highestSeen,
      wokenSeq: Math.max(cursor.wokenSeq, highestSeen),
      lastWakeAt: cursor.lastWakeAt,
      updatedAt: now,
    });
  }

  return {
    ok: true,
    cmd: "inbox",
    leader: opts.leader ?? null,
    peek: Boolean(opts.peek),
    wakeOnly: Boolean(opts.wakeOnly),
    inboxFile: fwd(opts.inboxFile),
    cursorFile: fwd(opts.cursorFile),
    count: unread.length,
    events: unread,
    cursor: nextCursor,
  };
}

export function renderInboxText(res) {
  const who = res.leader || path.basename(path.dirname(res.inboxFile));
  const tag = res.peek ? " [peek]" : "";
  if (res.count === 0) {
    return `Inbox (${who})${tag}: 0 sự kiện mới (readSeq=${res.cursor.readSeq})\n`;
  }
  const lines = [`Inbox (${who})${tag}: ${res.count} sự kiện mới (readSeq=${res.cursor.readSeq})`];
  for (const ev of res.events) {
    const whoEv = ev.job ? `${ev.job}${ev.terminal ? ` (${ev.terminal})` : ""}` : ev.terminal || "-";
    const q = ev.questionId ? ` ${ev.questionId}` : "";
    const detail = ev.detail ? ` — ${sanitizeInline(ev.detail).slice(0, 140)}` : "";
    const wakeTag = isWakeEvent(ev) ? "" : " [no-wake]";
    lines.push(`  #${ev.seq} [${ev.kind}]${wakeTag} ${whoEv}${q}${detail}`);
  }
  return `${lines.join("\n")}\n`;
}

const SELF_STATE_WATCH_RE = /^(?:wake-state\.json|\.wake-state\.tmp-)/;
const MAX_ERROR_BACKOFF_MS = 600_000;

function nextWakeWatchTick(dirs, fallbackMs) {
  return new Promise((resolve) => {
    const watchers = [];
    let done = false;
    let tick = null;
    let coalesce = null;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(tick);
      clearTimeout(coalesce);
      for (const w of watchers) {
        try {
          w.close();
        } catch {}
      }
      resolve();
    };
    const schedule = (_eventType, filename) => {
      if (done) return;
      // Ignore our own wake-state.json atomic writes so observability never self-triggers a tight loop.
      if (typeof filename === "string" && SELF_STATE_WATCH_RE.test(filename)) return;
      clearTimeout(coalesce);
      coalesce = setTimeout(finish, COALESCE_WATCH_MS);
    };
    tick = setTimeout(finish, fallbackMs);
    for (const dir of [...new Set(dirs.filter(Boolean))]) {
      try {
        if (!fs.existsSync(dir)) continue;
        const w = fs.watch(dir, schedule);
        w.on("error", () => {});
        watchers.push(w);
      } catch {}
    }
  });
}

/**
 * Background watch loop (`--watch`): polls/watches fleet events and wakes the Leader when idle.
 * Exits cleanly with code 0 once no open jobs remain for the Leader (and no unwoken wake events wait).
 */
export async function watchLeaderWake(opts, deps = {}) {
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const out = deps.out ?? ((line) => process.stdout.write(`${line}\n`));
  const jobCache = jobsCache(opts.jobsRoot);
  const watchDeps = { ...deps, jobCache, readInbox: inboxReader() };
  const startAt = now();
  const deadline = opts.timeoutMin == null ? Infinity : startAt + opts.timeoutMin * 60_000;
  let ticks = 0;
  let wakes = 0;
  let errorStreak = 0;
  let stoppedReason = null;

  const emit = (obj) => {
    if (opts.json) {
      out(JSON.stringify(obj));
    } else if (obj.type === "start") {
      out(`LEADER-WAKE-START ${new Date(obj.at).toISOString()} leader=${obj.leader} throttle=${obj.throttleSec}s inbox=${obj.inboxFile}`);
    } else if (obj.type === "woke") {
      out(`LEADER-WAKE ${new Date(obj.at).toISOString()} count=${obj.wokenCount} maxSeq=${obj.maxSeq} :: ${obj.message}`);
    } else if (obj.type === "dry-run" || obj.type === "peek") {
      out(`LEADER-WAKE-PREVIEW ${new Date(obj.at).toISOString()} mode=${obj.type} count=${obj.pendingCount} :: ${obj.message}`);
    } else if (obj.type === "error") {
      out(`LEADER-WAKE-ERROR ${new Date(obj.at).toISOString()} code=${obj.error?.code ?? obj.reason} :: ${obj.error?.message ?? ""}`);
    } else if (obj.type === "exit") {
      out(`LEADER-WAKE-STOP ${new Date(obj.at).toISOString()} reason=${obj.reason} wakes=${obj.wakes} ticks=${obj.ticks}`);
    }
  };

  const onSig = (sig) => {
    stoppedReason = sig;
  };
  const signals = deps.installSignals === false ? [] : ["SIGINT", "SIGTERM", ...(process.platform === "win32" ? ["SIGBREAK"] : [])];
  for (const s of signals) process.on(s, onSig);

  emit({
    type: "start",
    at: startAt,
    leader: opts.leader,
    throttleSec: opts.throttleSec,
    inboxFile: fwd(opts.inboxFile),
    cursorFile: fwd(opts.cursorFile),
  });

  try {
    for (;;) {
      ticks += 1;
      const res = await runWakeOnce(opts, watchDeps);
      const t = now();
      if (res.action === "woke") {
        wakes += 1;
        errorStreak = 0;
        emit({ type: "woke", at: t, leader: opts.leader, wokenCount: res.wokenCount, maxSeq: res.maxSeq, message: res.message, cursor: res.cursor });
      } else if (res.action === "dry-run" || res.action === "peek") {
        errorStreak = 0;
        emit({ type: res.action, at: t, leader: opts.leader, pendingCount: res.pendingCount, message: res.message, cursor: res.cursor });
      } else if (res.action === "error") {
        errorStreak += 1;
        emit({ type: "error", at: t, leader: opts.leader, reason: res.reason, error: res.error, errorStreak });
      } else {
        errorStreak = 0;
      }

      // Delivery can await MCP. Recheck jobs and the inbox before deciding to stop.
      const jobs = jobCache.snapshot(opts.leader);
      const openJobs = deps.listOpenJobs ? deps.listOpenJobs(opts.jobsRoot, opts.leader) : openJobsOf(jobs.owned);
      const cur = readCursor(opts.cursorFile);
      const diskEvents = watchDeps.readInbox(opts.inboxFile);
      const remainingWake = pendingInbox(diskEvents, cur, jobs.all, opts.leader).filter(isWakeEvent);

      // A busy pane defers the wake; without this record the deferral looked like an empty inbox.
      try {
        writeWakeStateAtomic(opts.inboxFile, {
          leader: opts.leader,
          at: t,
          action: res.action,
          reason: res.reason ?? res.error?.code ?? null,
          pendingWake: remainingWake.length,
          pendingNotes: Number.isInteger(res.skippedNotesCount) ? res.skippedNotesCount : 0,
          openJobs: openJobs.length,
          lastWakeAt: cur.lastWakeAt,
          cursor: cur,
        });
      } catch {
        // Observability must never stop the watcher.
      }

      const leaderGone = res.action === "deferred" && (res.reason === "leader-not-alive" || res.reason === "no-run-file");
      if (openJobs.length === 0 && (remainingWake.length === 0 || opts.dryRun || opts.peek || leaderGone)) {
        const exitReason = leaderGone && remainingWake.length > 0 ? "no-open-jobs-leader-gone" : "no-open-jobs";
        emit({ type: "exit", at: t, leader: opts.leader, reason: exitReason, openJobs: 0, remainingWake: remainingWake.length, wakes, ticks });
        return { code: 0, reason: exitReason, openJobs: 0, wakes, ticks };
      }

      if (stoppedReason || deps.shouldStop?.()) {
        const reason = stoppedReason || "stopped";
        emit({ type: "exit", at: t, leader: opts.leader, reason, openJobs: openJobs.length, wakes, ticks });
        return { code: 0, reason, openJobs: openJobs.length, wakes, ticks };
      }

      if (t >= deadline) {
        emit({ type: "exit", at: t, leader: opts.leader, reason: "timeout", openJobs: openJobs.length, wakes, ticks });
        return { code: 3, reason: "timeout", openJobs: openJobs.length, wakes, ticks };
      }

      const baseDelayMs = errorStreak > 0
        ? Math.min(
            MAX_ERROR_BACKOFF_MS,
            Math.max((opts.throttleSec ?? DEFAULT_THROTTLE_SEC) * 1000, 15_000) * Math.pow(2, Math.min(errorStreak - 1, 4)),
          )
        : opts.pollMs;
      const waitMs = Number.isFinite(deadline) ? Math.max(10, Math.min(baseDelayMs, deadline - t)) : baseDelayMs;
      if (typeof deps.waitNext === "function") {
        await deps.waitNext(waitMs, { ticks, wakes, openJobs, res, errorStreak });
      } else if (errorStreak > 0) {
        // Hard error backoff (e.g. TERMINAL_FORBIDDEN / bridge offline): sleep without fs.watch so
        // unrelated directory writes cannot spin-loop MCP sessions and mint/close blank tabs.
        await new Promise((resolve) => setTimeout(resolve, waitMs));
      } else {
        await nextWakeWatchTick([opts.runsDir, path.dirname(opts.inboxFile), opts.jobsRoot], waitMs);
      }
    }
  } finally {
    for (const s of signals) process.off(s, onSig);
  }
}

// ------------------------------------------------------------------------------------------------- CLI

export function parseArgs(argv, env = process.env) {
  const dirs = defaultDirs(env);
  const args = [...argv];
  let cmd = "wake";
  if (args[0] === "inbox") {
    cmd = "inbox";
    args.shift();
  }
  const opts = {
    cmd,
    help: false,
    leader: env.ANTIFAN_TERMINAL_SESSION_ID || null,
    once: false,
    watch: false,
    dryRun: false,
    peek: false,
    json: false,
    wakeOnly: false,
    inboxOnly: false,
    throttleSec: DEFAULT_THROTTLE_SEC,
    pollMs: DEFAULT_POLL_MS,
    timeoutMin: null,
    staleMin: 90,
    graceSec: 180,
    configDir: dirs.configDir,
    runsDir: dirs.runsDir,
    sessionsDir: defaultSessionsDir(),
    jobsRoot: env.LEADER_JOBS_ROOT || DEFAULT_JOBS_ROOT,
    eventsFile: null,
    inboxFile: null,
    cursorFile: null,
    scriptPath: SCRIPT_PATH,
  };

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const value = () => {
      if (i + 1 >= args.length) throw new Error(`${a} needs a value`);
      return args[++i];
    };
    if (a === "-h" || a === "--help") opts.help = true;
    else if (a === "--leader") opts.leader = value();
    else if (a === "--once") opts.once = true;
    else if (a === "--watch") opts.watch = true;
    else if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--peek") opts.peek = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--wake-only") opts.wakeOnly = true;
    else if (a === "--inbox-only") opts.inboxOnly = true;
    else if (a === "--throttle-sec") opts.throttleSec = Number(value());
    else if (a === "--poll-ms") opts.pollMs = Number(value());
    else if (a === "--timeout-min") opts.timeoutMin = Number(value());
    else if (a === "--stale-min") opts.staleMin = Number(value());
    else if (a === "--grace-sec") opts.graceSec = Number(value());
    else if (a === "--config-dir") opts.configDir = value();
    else if (a === "--runs-dir") opts.runsDir = value();
    else if (a === "--sessions-dir") opts.sessionsDir = value();
    else if (a === "--jobs-root") opts.jobsRoot = value();
    else if (a === "--events-file") opts.eventsFile = value();
    else if (a === "--inbox-file") opts.inboxFile = value();
    else if (a === "--cursor-file") opts.cursorFile = value();
    else throw new Error(`unknown argument: ${a}`);
  }

  if (opts.help) return opts;

  if (opts.cmd === "wake") {
    if (!opts.leader || !TERMINAL_ID.test(opts.leader)) {
      throw new Error("--leader <terminalId> is required (env ANTIFAN_TERMINAL_SESSION_ID is not set)");
    }
    if (opts.once && opts.watch) throw new Error("pass at most one of --once or --watch");
    if (!opts.watch) opts.once = true;
  } else {
    if (!opts.inboxFile && (!opts.leader || !TERMINAL_ID.test(opts.leader))) {
      throw new Error("inbox requires --leader <terminalId> (or --inbox-file FILE)");
    }
    if (opts.leader && !TERMINAL_ID.test(opts.leader)) {
      throw new Error(`invalid --leader id: ${opts.leader}`);
    }
  }

  if (!(opts.throttleSec >= 0) || !Number.isFinite(opts.throttleSec)) throw new Error(`--throttle-sec must be >= 0: ${opts.throttleSec}`);
  if (!(opts.pollMs > 0) || !Number.isFinite(opts.pollMs)) throw new Error(`--poll-ms must be > 0: ${opts.pollMs}`);
  if (opts.timeoutMin !== null && (!(opts.timeoutMin > 0) || !Number.isFinite(opts.timeoutMin))) {
    throw new Error(`--timeout-min must be > 0: ${opts.timeoutMin}`);
  }

  if (!opts.eventsFile && opts.leader) opts.eventsFile = ledgerFileOf(dirs, opts.leader);
  if (!opts.inboxFile) {
    opts.inboxFile = opts.eventsFile ? inboxFileOf(opts.eventsFile, opts.leader) : inboxFileOf(dirs, opts.leader);
  }
  if (!opts.cursorFile) opts.cursorFile = cursorFileOf(opts.inboxFile);
  return opts;
}

export async function main(argv, env = process.env, deps = {}) {
  let opts;
  try {
    opts = parseArgs(argv, env);
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    return 2;
  }
  if (opts.help) {
    process.stdout.write(HELP);
    return 0;
  }
  if (opts.cmd === "inbox") {
    const res = readInboxBatch(opts, deps);
    process.stdout.write(opts.json ? `${JSON.stringify(res)}\n` : renderInboxText(res));
    return 0;
  }
  if (opts.watch) {
    const res = await watchLeaderWake(opts, deps);
    return res.code;
  }
  const res = await runWakeOnce(opts, deps);
  process.stdout.write(`${JSON.stringify(res)}\n`);
  return res.action === "error" ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      process.stderr.write(`${e.stack || e.message}\n`);
      process.exit(2);
    },
  );
}
