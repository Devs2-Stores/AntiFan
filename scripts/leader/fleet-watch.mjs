#!/usr/bin/env node
// fleet-watch.mjs - one waiter for EVERY worker a Leader drives, including workers created while it waits.
//
//   node scripts/leader/fleet-watch.mjs [--leader <terminalId>] [--timeout-min N] [--stale-min N] [--grace-sec N]
//        [--report <terminal>=<path>]... [--once] [--peek] [--table] [--poll-ms N]
//        [--config-dir DIR] [--runs-dir DIR] [--sessions-dir DIR] [--events-file FILE]
//   node scripts/leader/wait-workers.mjs --mine ...     (same program; the command the Leader types)
//   node scripts/leader/fleet-watch.mjs --serve [--leader <id>] [--coalesce-sec 60] [--realert-min 15] [--alive-min 10]
//        [--stale-min 15] [--stale-confirm-min 10] [--overlap-sec 60] [--jobs-root DIR] [--timeout-min N]
//   node scripts/leader/fleet-watch.mjs --table --watch [--interval-sec 5]   (read-only table, redrawn every N s)
//
// Why it exists (04/11/2026): `wait-workers.mjs --w ...` takes a FIXED worker list and exits when ONE worker
// settles. The Leader re-launched it with only the workers it remembered and forgot terminal-213, which had
// finished 5 minutes earlier; a `terminal.close` answered EXECUTION_UNCERTAIN, nobody read the list back, and
// the worker stayed open. This program takes no list: every scan reads the Manager's Leader registry
// (<config>/leader-terminals.json, `workers[<id>].leaderId`) and the run files, so a worker made after the
// script started is picked up, and a worker the Leader forgot about is still in the table.
//
// A scan returns when something HAPPENED to any worker and was not reported before:
//   new-worker      a terminal appeared under this Leader            worker-gone    a known terminal is gone
//   worker-idle     a run finished (runSeq N is done; once per run)    needs-input    an `ask` dialog is open
//   worker-dead     OMP pid gone / heartbeat lost                      worker-stale   silent for --stale-min
//   worker-ended    OMP exited cleanly                                 worker-undelivered  idle at runSeq 0 past --grace-sec
//   worker-no-omp   registered terminal with no run file past --grace-sec
//   report          the worker's report file appeared or its first line (`STATUS: ...`) changed
// Reported events are appended to <data>/leader/<leader>-events.jsonl; each is reported once. `--peek` reads
// that ledger but never writes it (a read-only look that must not use up the real Leader's events).
// Whatever the exit reason, stdout ends with EVERY open worker, and `openUnclosed`: workers that are idle,
// ended or dead and still open. That list is printed every call, reported before or not (the terminal-181 bug).
//
// Worker -> Leader, no new channel: a worker rewrites line 1 of its report to `STATUS: NEEDS_INPUT` (or any
// STATUS) at any moment; the waiter wakes on the next 2 s tick and reports it.
//
// Report file of a worker: --report <terminal>=<path>, else the `.report.md` path the prompt file in its `promptHead`
// (`<file name="...x.prompt.md">` or a path in a follow-up line) names on a line saying STATUS, `report vào` or `Report to`,
// else derived from that file: `x.prompt.md` -> `x.report.md`, `x.md` -> `x.report.md`, plus `x.rN.report.md`; only files
// newer than the worker's assignment count.
//
// stdout: JSON lines `summary`, `event`, `worker` (or a text table with --table). Exit: 0 events, 3 timeout with
// nothing new, 4 a worker is dead / stale / has no OMP, 5 a worker needs input (and none dead), 7 a worker never
// started its run (and none of the above), 2 usage or unreadable registry.
//
// --serve (owner, 29/11/2026: terminal-1437 sat at `STATUS: NEEDS_INPUT` for 25 min and terminal-1438 ran silent for 33 min,
// both unnoticed, because the Leader only heard of a worker when a one-shot waiter exited): the same scan, looped until
// killed, run by the Leader as an OMP service whose notify regex `^FLEET!` turns each wake line into a message. It is the
// only writer of the ledger while it runs (lock `<leader>-serve.lock` beside the ledger: a second --serve exits 6, a lock
// whose pid is gone or whose beat is older than 2 min is taken over, a one-shot call without --peek becomes a peek).
// stdout, one message per line:
//   FLEET! <n> event(s) <iso> :: [<kind> <terminal>, ...] :: <kind> <terminal> "<title>" job=<dir> report=<path> (<detail>) -> <action> | ...
//       wake kinds: needs-input, worker-dead, worker-stale (confirmed), worker-ended, worker-undelivered, worker-no-omp,
//       report (a STATUS first line), overlap (two open jobs touch one file), idle-without-report, worker-idle (report
//       rewritten with the same first line), worker-gone (vanished while working). Events found within --coalesce-sec
//       share one line, and at most one FLEET! line goes out per --coalesce-sec. The `[...] ::` index comes only on a line
//       with more than one item: OMP cuts a notify message at ~400 chars (measured 29/11/2026), so the index names every
//       item (`+N more` past ~300 chars) even when their details are cut; the service output keeps the whole line.
//   FLEET! unresolved <n> <iso> :: [...] :: ...   every --realert-min while a worker needs input, is dead or stale, or is
//       still open after its work ended, or an overlap pair is still open (added to a wake line instead when one goes out
//       anyway).
//   FLEET! watcher-error <iso> :: ...    the loop failed and exits 1: restart the service.
//   FLEET-LOG, FLEET-ALIVE <iso> workers=N (every --alive-min), FLEET-START, FLEET-STOP, FLEET-REFUSED: never a wake.
// A wake is recorded in the ledger when its line is printed (a restarted serve finds again what was still waiting in the
// window, and repeats an unresolved item only --realert-min after the ledger last recorded it); log-only events (new-worker,
// worker-idle after a STATUS report, worker-gone of an idle worker, a report whose
// first line is not STATUS) are recorded at once. Stall rule: a running worker silent for --stale-min (no run-file event,
// no transcript or subagent write) is only logged as `suspect`; it becomes a worker-stale wake when a second look
// --stale-confirm-min later finds the same signature (runSeq, lastEventAt, newest transcript write), less than 3 s of CPU
// used by the OMP's child processes (Win32_Process / ps) and no change to the job's declared files or its report. Limits:
// work that burns no child CPU and writes no watched file (a model call hung for 25 min, a tool blocked on the network) is
// reported stale; a busy child that is not the work (an MCP server polling) can hide a real stall.
// Exit: 0 stopped (--timeout-min or a signal), 1 watcher-error, 2 usage or the first scan failed, 6 another serve owns the
// ledger or took the lock over. As an OMP service: name "fleet", pty false, notify "^FLEET!", ready log "^FLEET-START".

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { pendingAskOf } from "./ask-dialog.mjs";
import { FALLBACK_TICK_MS, nextRunChange } from "./event-wait.mjs";
import { collectOverlaps, DONE_STATES, isGlob } from "./file-overlap.mjs";
import { parseReport } from "./report.mjs";
import { defaultSessionsDir, effectiveRunState, pidAlive, sessionActivityAt, START_GRACE_MS } from "./worker-liveness.mjs";
import { collectPendingQuestions } from "./worker-questions.mjs";
import { liveness, workerTranscriptText } from "./worker-status.mjs";

const DEFAULT_DATA_ROOT = "E:/Work/.antifan-data";
const TERMINAL_ID = /^[A-Za-z0-9_-]+$/;
/** Phases whose terminal is still open although its work is over: the Leader owes a close. */
const UNCLOSED_PHASES = new Set(["idle", "ended", "dead", "stale", "no-run-started"]);

export function defaultDirs(env = process.env) {
  const dataRoot = env.ANTIFAN_DATA_ROOT || DEFAULT_DATA_ROOT;
  return {
    dataRoot,
    configDir: env.ANTIFAN_CONFIG_DIR || path.join(dataRoot, "config"),
    runsDir: env.LEADER_RUNS_DIR || path.join(dataRoot, "runtime", "runs"),
    ledgerDir: path.join(dataRoot, "leader"),
  };
}

export function ledgerFileOf(dirs, leader) {
  return path.join(dirs.ledgerDir, `${leader}-events.jsonl`);
}

export const INBOX_SCHEMA = "leader-inbox/1";
export const WAKE_INBOX_KINDS = new Set(["settled", "worker_done", "question", "escalation", "dead", "stalled", "needs_input", "spawned", "spawn_failed", "spawn_expired"]);
export const NON_WAKE_INBOX_KINDS = new Set(["note", "progress", "status", "info", "log", "alive", "task-note", "task_update", "new-worker"]);

/** Per-leader mailbox directory: `<ledgerDir>/<leader>`. */
export function leaderDirOf(dirs, leader) {
  return path.join(dirs.ledgerDir, leader);
}

/** Append-only mailbox file `<leaderDir>/inbox.jsonl` (derived from `dirs` + `leader`, or sibling of `eventsFile`). */
export function inboxFileOf(eventsFileOrDirs, leader = null) {
  if (typeof eventsFileOrDirs === "string") {
    const dir = path.dirname(eventsFileOrDirs);
    const base = path.basename(eventsFileOrDirs);
    const suffix = "-events.jsonl";
    const id = leader || (base.endsWith(suffix) ? base.slice(0, -suffix.length) : base.replace(/\.jsonl$/, ""));
    return path.join(dir, id, "inbox.jsonl");
  }
  return path.join(leaderDirOf(eventsFileOrDirs, leader), "inbox.jsonl");
}

/** The Manager's Leader registry; null when it cannot be read (a lock error is retried twice). */
export function readRegistry(configDir) {
  const file = path.join(configDir, "leader-terminals.json");
  for (let attempt = 0; ; attempt++) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch (e) {
      if (attempt >= 2 || !["EBUSY", "EPERM", "EACCES"].includes(e.code)) return null;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
}

const numberOf = (id) => Number(/(\d+)$/.exec(id)?.[1] ?? 0);

/** The terminals this Leader drives, from the registry: [{ terminal, title, assignedAt }], by terminal number. */
export function workersOf(registry, leader) {
  const workers = registry && typeof registry.workers === "object" && registry.workers ? registry.workers : {};
  return Object.entries(workers)
    .filter(([id, rec]) => TERMINAL_ID.test(id) && rec && rec.leaderId === leader)
    .map(([terminal, rec]) => ({
      terminal,
      title: typeof rec.title === "string" ? rec.title : "",
      assignedAt: typeof rec.assignedAt === "number" ? rec.assignedAt : 0,
    }))
    .sort((a, b) => numberOf(a.terminal) - numberOf(b.terminal));
}

export const incarnationOf = (w) => `${w.terminal}@${w.assignedAt}`;

// ---------------------------------------------------------------------------------------------- ledger

export function emptyLedger() {
  return { reported: new Set(), known: new Set(), gone: new Set(), prompts: new Map(), at: new Map() };
}

/** Fold one ledger record into `ledger` (loadLedger and the serve's follower share it; folding a record twice changes nothing). */
export function applyLedgerRecord(ledger, ev) {
  if (!ev || typeof ev.key !== "string") return;
  ledger.reported.add(ev.key);
  if (typeof ev.at === "number") ledger.at.set(ev.key, Math.max(ledger.at.get(ev.key) ?? ev.at, ev.at));
  if (ev.kind === "new-worker" && ev.incarnation) ledger.known.add(ev.incarnation);
  if (ev.kind === "worker-gone" && ev.incarnation) ledger.gone.add(ev.incarnation);
  if (typeof ev.prompt === "string" && ev.prompt && ev.terminal) {
    const list = ledger.prompts.get(ev.terminal) ?? [];
    if (!list.includes(ev.prompt)) list.push(ev.prompt);
    ledger.prompts.set(ev.terminal, list);
  }
}

function applyLedgerText(ledger, text) {
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    applyLedgerRecord(ledger, ev);
  }
}

/** Parse the events ledger (JSON lines; a damaged line is skipped). Missing file = empty ledger. */
export function loadLedger(file) {
  const ledger = emptyLedger();
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return ledger;
  }
  applyLedgerText(ledger, text);
  return ledger;
}

/**
 * Follow the ledger file as other writers append to it (close-worker.mjs records `gone:` while --serve runs): poll() folds
 * only the bytes added since the last call; an unfinished last line waits for its newline, and a file that shrank or was
 * replaced is folded again from the start (folding is idempotent).
 */
export function ledgerFollower(file, ledger = emptyLedger()) {
  let offset = 0;
  let ino = null;
  let carry = Buffer.alloc(0);
  return {
    ledger,
    poll() {
      let st;
      try {
        st = fs.statSync(file);
      } catch {
        return;
      }
      if (st.size < offset || (ino !== null && st.ino !== ino)) {
        offset = 0;
        carry = Buffer.alloc(0);
      }
      ino = st.ino;
      if (st.size === offset) return;
      const buf = Buffer.alloc(st.size - offset);
      const fd = fs.openSync(file, "r");
      let n;
      try {
        n = fs.readSync(fd, buf, 0, buf.length, offset);
      } finally {
        fs.closeSync(fd);
      }
      offset += n;
      // Split on the newline byte, never inside a multi-byte character.
      const all = Buffer.concat([carry, buf.subarray(0, n)]);
      const cut = all.lastIndexOf(0x0a);
      carry = Buffer.from(all.subarray(cut + 1));
      if (cut >= 0) applyLedgerText(ledger, all.subarray(0, cut).toString("utf8"));
    },
  };
}

/** True when the file exists, is not empty and its last byte is not a newline (a writer died mid-line). */
function endsMidLine(file) {
  let fd;
  try {
    fd = fs.openSync(file, "r");
  } catch {
    return false;
  }
  try {
    const size = fs.fstatSync(fd).size;
    if (size === 0) return false;
    const b = Buffer.alloc(1);
    fs.readSync(fd, b, 0, 1, size - 1);
    return b[0] !== 0x0a;
  } finally {
    fs.closeSync(fd);
  }
}

export function appendEvents(file, events, now) {
  if (!events.length) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lines = events.map((ev) =>
    JSON.stringify({ at: now, key: ev.key, kind: ev.kind, terminal: ev.terminal, incarnation: ev.incarnation, ...(ev.prompt ? { prompt: ev.prompt } : {}), ...(ev.by ? { by: ev.by } : {}) }),
  );
  // A line cut by a crashed writer is closed first, so it costs one damaged line instead of gluing to the next record.
  fs.appendFileSync(file, `${endsMidLine(file) ? "\n" : ""}${lines.join("\n")}\n`);
}

/** Map a fleet-watch event (or raw mailbox event) into a normalized append-only inbox record (without `seq`). */
export function normalizeInboxEvent(ev, ctx = {}) {
  if (!ev || typeof ev !== "object") return null;
  const rawKind = String(ev.rawKind ?? ev.kind ?? "");
  const lower = String(ev.kind ?? "").toLowerCase();
  const jobInfo = ev.terminal && ctx.jobIndex ? ctx.jobIndex.get(ev.terminal) ?? null : null;
  const job = ev.job ?? jobInfo?.id ?? null;
  const jobDir = ev.jobDir ?? jobInfo?.dir ?? null;
  const questionId = ev.questionId ?? ev.question?.id ?? null;
  let kind = "note";
  let wake = false;

  if (lower === "question") {
    kind = "question";
    wake = true;
  } else if (lower === "needs-input" || lower === "needs_input") {
    kind = "needs_input";
    wake = true;
  } else if (lower === "report") {
    const st = typeof ev.status === "string" ? ev.status.toUpperCase() : null;
    if (st === "NEEDS_INPUT") {
      kind = "needs_input";
      wake = true;
    } else if (st === "DONE" || st === "PENDING") {
      kind = "settled";
      wake = true;
    } else if (st === "FAILED") {
      kind = "escalation";
      wake = true;
    } else {
      kind = "note";
      wake = false;
    }
  } else if (lower === "worker_done") {
    kind = "worker_done";
    wake = true;
  } else if (lower === "settled" || lower === "done" || lower === "worker-idle") {
    kind = "settled";
    wake = true;
  } else if (lower === "worker-dead" || lower === "dead") {
    kind = "dead";
    wake = true;
  } else if (lower === "worker-stale" || lower === "stalled" || lower === "stale") {
    kind = "stalled";
    wake = true;
  } else if (
    lower === "escalation" ||
    lower === "failed" ||
    lower === "worker-ended" ||
    lower === "worker-undelivered" ||
    lower === "worker-no-omp" ||
    lower === "idle-without-report" ||
    lower === "overlap"
  ) {
    kind = "escalation";
    wake = true;
  } else if (lower === "worker-gone") {
    if (ev.by === "close-worker" || ctx.wakeGone === false) {
      kind = "note";
      wake = false;
    } else {
      kind = "escalation";
      wake = true;
    }
  } else if (NON_WAKE_INBOX_KINDS.has(lower)) {
    kind = lower === "progress" ? "progress" : "note";
    wake = false;
  } else if (ev.wake === true) {
    kind = lower || "escalation";
    wake = true;
  }

  if (ev.wake === false) wake = false;

  const rawDetail = ev.detail ?? ev.why ?? (typeof ev.question?.text === "string" ? ev.question.text : null) ?? ev.message ?? null;
  const detail = rawDetail ? String(rawDetail).replace(/\s+/g, " ").trim().slice(0, 240) : null;
  return {
    schema: INBOX_SCHEMA,
    at: typeof ev.at === "number" && Number.isFinite(ev.at) ? ev.at : (ctx.now ?? Date.now()),
    leader: ctx.leader ?? ev.leader ?? null,
    ...(typeof ev.key === "string" && ev.key ? { key: ev.key } : {}),
    kind,
    rawKind: rawKind || kind,
    wake,
    terminal: ev.terminal ?? null,
    job,
    jobDir: jobDir ? String(jobDir).replace(/\\/g, "/") : null,
    ...(questionId ? { questionId } : {}),
    ...(typeof ev.round === "number" ? { round: ev.round } : {}),
    ...(typeof ev.outcome === "string" && ev.outcome ? { outcome: ev.outcome } : {}),
    ...(typeof ev.answerAt === "number" && Number.isFinite(ev.answerAt) ? { answerAt: ev.answerAt } : {}),
    ...(ev.status ? { status: ev.status } : {}),
    ...(ev.report ? { report: String(ev.report).replace(/\\/g, "/") } : {}),
    ...(detail ? { detail } : {}),
  };
}

function parseInboxLines(text, out) {
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const rec = JSON.parse(line);
      if (rec && typeof rec === "object" && !Array.isArray(rec)) out.push(rec);
    } catch {
      // skip damaged line
    }
  }
  return out;
}

/** One-shot callers own the result and can sort it in place. */
export function readInbox(inboxFile) {
  try {
    return parseInboxLines(fs.readFileSync(inboxFile, "utf8"), []);
  } catch {
    return [];
  }
}

/** One watcher, one append-only inbox. The returned rows are borrowed, not a mutable CLI result. */
export function inboxReader() {
  let previous;
  let rows = [];
  let committedBytes = 0;
  let committedRows = 0;
  let boundary;
  const sameFile = (file, st) => previous && previous.file === file && previous.stat.dev === st.dev &&
    previous.stat.ino === st.ino && previous.stat.birthtimeNs === st.birthtimeNs;

  return (file) => {
    let fd;
    try {
      const info = fs.statSync(file, { bigint: true });
      if (sameFile(file, info) && info.size === previous.stat.size &&
          info.mtimeNs === previous.stat.mtimeNs && info.ctimeNs === previous.stat.ctimeNs) return rows;

      fd = fs.openSync(file, "r");
      const stat = fs.fstatSync(fd, { bigint: true });
      let start = 0;
      // A truncate + refill can grow the same inode between two polls. Check the
      // seam before trusting the old prefix. Never retain the whole read buffer.
      if (sameFile(file, stat) && stat.size > previous.stat.size && committedBytes) {
        const probe = Buffer.allocUnsafe(boundary.length);
        if (fs.readSync(fd, probe, 0, probe.length, committedBytes - probe.length) === probe.length &&
            probe.equals(boundary)) start = committedBytes;
      }
      const bytes = Buffer.allocUnsafe(Number(stat.size) - start);
      if (fs.readSync(fd, bytes, 0, bytes.length, start) !== bytes.length) {
        previous = undefined;
        return readInbox(file);
      }
      if (start) rows.length = committedRows;
      else rows = [];
      // The CLI accepts a complete final object even without LF. Revisit that
      // provisional line on growth, including a partially written UTF-8 codepoint.
      const cut = bytes.lastIndexOf(0x0a) + 1;
      if (cut) {
        parseInboxLines(bytes.toString("utf8", 0, cut), rows);
        boundary = Buffer.from(bytes.subarray(Math.max(0, cut - 64), cut));
      }
      committedBytes = start + cut;
      committedRows = rows.length;
      if (cut < bytes.length) parseInboxLines(bytes.toString("utf8", cut), rows);
      previous = { file, stat };
      return rows;
    } catch (err) {
      previous = undefined;
      rows = [];
      return err.code === "ENOENT" ? rows : readInbox(file);
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  };
}

// Windows reports a lockfile that another process is still deleting (an open handle keeps it
// delete-pending) as EPERM/EACCES/EBUSY instead of EEXIST; every one of them means "held, retry".
const INBOX_LOCK_BUSY = new Set(["EEXIST", "EPERM", "EACCES", "EBUSY"]);

function acquireInboxLock(inboxFile, timeoutMs = 5_000) {
  const lockFile = `${inboxFile}.lock`;
  fs.mkdirSync(path.dirname(inboxFile), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  let stolen = false;
  for (let attempt = 0; ; attempt++) {
    try {
      const fd = fs.openSync(lockFile, "wx");
      try {
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
      } finally {
        fs.closeSync(fd);
      }
      return lockFile;
    } catch (e) {
      if (!INBOX_LOCK_BUSY.has(e?.code)) throw e;
      try {
        const st = fs.statSync(lockFile);
        if (Date.now() - st.mtimeMs > 5_000) {
          fs.rmSync(lockFile, { force: true });
          continue;
        }
      } catch {}
      if (Date.now() >= deadline) {
        // Steal once; if the lock is still unavailable, append unlocked (readers tolerate a repeated
        // seq) rather than fail the emitter and lose its events.
        if (stolen) return null;
        stolen = true;
        try {
          fs.rmSync(lockFile, { force: true });
        } catch {}
        continue;
      }
      const waitMs = Math.min(25, 5 + (attempt % 5) * 4);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs);
    }
  }
}

/**
 * Append normalized fleet events to `<leaderDir>/inbox.jsonl` with monotonic `seq` and `key` dedupe.
 * Serialized by an exclusive lockfile so concurrent emitters do not collide on `seq`; when the lock stays
 * unavailable past its timeout, the events are appended unlocked instead of being dropped.
 */
export function appendInboxEvents(inboxFile, rawEvents, ctx = {}) {
  if (!inboxFile || !Array.isArray(rawEvents) || !rawEvents.length) return [];
  const lockFile = acquireInboxLock(inboxFile);
  try {
    const existing = (ctx.readInbox ?? readInbox)(inboxFile);
    let lastSeq = 0;
    const seenKeys = new Set();
    for (const rec of existing) {
      if (Number.isInteger(rec.seq) && rec.seq > lastSeq) lastSeq = rec.seq;
      if (typeof rec.key === "string" && rec.key) seenKeys.add(rec.key);
    }
    const appended = [];
    for (const raw of rawEvents) {
      const norm = normalizeInboxEvent(raw, ctx);
      if (!norm) continue;
      if (norm.key) {
        if (seenKeys.has(norm.key)) continue;
        seenKeys.add(norm.key);
      }
      lastSeq += 1;
      appended.push({ seq: lastSeq, ...norm });
    }
    if (!appended.length) return [];
    fs.mkdirSync(path.dirname(inboxFile), { recursive: true });
    const lines = appended.map((r) => JSON.stringify(r));
    fs.appendFileSync(inboxFile, `${endsMidLine(inboxFile) ? "\n" : ""}${lines.join("\n")}\n`);
    return appended;
  } finally {
    if (lockFile) {
      try {
        fs.rmSync(lockFile, { force: true });
      } catch {}
    }
  }
}

// ----------------------------------------------------------------------------------------- report files

const FILE_TAG = /<file name="([^"]+?\.md)"/;
const MD_PATH = /([A-Za-z]:[\\/][^\s"'<>|*?]+?\.md)(?![A-Za-z0-9])/;

/** The prompt file a run was started from, read from the head of its prompt; null when the head names none. */
export function promptPathOf(head) {
  if (typeof head !== "string") return null;
  const m = FILE_TAG.exec(head) || MD_PATH.exec(head);
  return m ? m[1].replace(/\\/g, "/") : null;
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const NAMED_REPORT = /[A-Za-z]:[\\/][^\s"'`<>|*?]+?\.report\.md(?![A-Za-z0-9])/g;
const MAX_PROMPT_BYTES = 300_000;
/** promptPath -> { mtimeMs, size, names }: --serve scans every second and a prompt file rarely changes. */
const namedReportCache = new Map();

/**
 * Report paths the prompt file itself names as THE worker's report: a line with a `.report.md` path that also says
 * `STATUS`, `report vào` or `report to` / `report into` (a Leader follow-up written in English: "Report to X.report.md";
 * inputs such as another job's plan.report.md sit on other lines and are not taken).
 */
export function reportsNamedIn(promptPath) {
  let st;
  let text;
  try {
    st = fs.statSync(promptPath);
    if (st.size > MAX_PROMPT_BYTES) return [];
    const hit = namedReportCache.get(promptPath);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return [...hit.names];
    text = fs.readFileSync(promptPath, "utf8");
  } catch {
    return [];
  }
  const out = new Set();
  for (const line of text.split(/\r?\n/)) {
    if (!/STATUS|report vào|\breport (?:to|into)\b/i.test(line)) continue;
    for (const m of line.matchAll(NAMED_REPORT)) out.add(m[0].replace(/\\/g, "/"));
  }
  namedReportCache.set(promptPath, { mtimeMs: st.mtimeMs, size: st.size, names: [...out] });
  return [...out];
}

/**
 * Where the report of a prompt file is, or will be: { expected, found }. `expected` is every path it can be written to
 * (named in the prompt, x.prompt.md / x.md -> x.report.md); an empty list means UNKNOWN, which is not the same as
 * "not written yet". `found` are those that exist now, plus x.rN.report.md follow-up rounds.
 */
export function reportCandidates(promptPath) {
  const dir = path.dirname(promptPath);
  const name = path.basename(promptPath);
  const base = name.replace(/\.prompt\.md$/i, "").replace(/\.md$/i, "");
  const root = base.replace(/\.r\d+$/, "");
  const expected = [...reportsNamedIn(promptPath), ...new Set([base, root]).values()].map((b) => (b.endsWith(".report.md") ? b : path.join(dir, `${b}.report.md`).replace(/\\/g, "/")));
  const found = new Set(expected.filter((f) => fs.existsSync(f)));
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    // no folder, no reports
  }
  const rounds = new RegExp(`^${escapeRe(root)}\\.r\\d+\\.report\\.md$`);
  for (const n of names) if (rounds.test(n)) found.add(path.join(dir, n));
  return { expected: [...new Set(expected)], found: [...found] };
}

/** The newest report among `files` written after `since`: { path, mtime, firstLine, status } or null. */
export function pickReport(files, since) {
  let best = null;
  for (const file of files) {
    let st;
    try {
      st = fs.statSync(file);
    } catch {
      continue;
    }
    if (!st.isFile() || !(st.mtimeMs > since)) continue;
    if (!best || st.mtimeMs > best.mtime) best = { path: file.replace(/\\/g, "/"), mtime: st.mtimeMs };
  }
  if (!best) return null;
  let firstLine = "";
  try {
    firstLine = fs.readFileSync(best.path, "utf8").replace(/^\uFEFF/, "").split(/\r?\n/, 1)[0].trim();
  } catch {
    // unreadable: report the file without a status
  }
  const m = /^STATUS:\s*([A-Za-z_]+)/.exec(firstLine);
  return { ...best, firstLine, status: m ? m[1].toUpperCase() : null };
}

// ------------------------------------------------------------------------------------------- one worker

/** A run file that exists but stays unparseable this long (a live OMP rewrites it every 15 s) belongs to a dead OMP. */
const UNREADABLE_DEAD_MS = 120_000;

/**
 * A worker's run file: the parsed object, null when there is none, or { unreadable: true, mtimeMs, error } when it exists
 * but does not parse twice in a row 50 ms apart (a torn read while the OMP hook rewrites it is retried once).
 */
export function readRunFile(runsDir, terminal) {
  const file = path.join(runsDir, `${terminal}.json`);
  for (let attempt = 0; ; attempt++) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
      throw new Error("not a JSON object");
    } catch (e) {
      if (e?.code === "ENOENT") return null;
      if (attempt >= 1) {
        let mtimeMs = null;
        try {
          mtimeMs = fs.statSync(file).mtimeMs;
        } catch {
          return null;
        }
        return { unreadable: true, mtimeMs, error: String(e?.code ?? e?.message ?? e) };
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
}

/**
 * Judge one worker. `run` is its run file from readRunFile (object, null, or { unreadable }). ctx: { now, staleMs,
 * graceMs, sessionsDir, pidOf(run) (default pidAlive), reportOverride (path | undefined), ledgerPrompts (paths) }.
 * phase: running | idle | waiting_user | starting | no-run-started | no-omp | ended | dead | stale | unreadable.
 */
export function inspectWorker(worker, run, ctx) {
  const { now } = ctx;
  const age = worker.assignedAt ? now - worker.assignedAt : Infinity;
  const row = {
    terminal: worker.terminal,
    incarnation: incarnationOf(worker),
    title: worker.title,
    assignedAt: worker.assignedAt,
    phase: null,
    state: null,
    rawState: run?.state ?? null,
    ompAlive: null,
    runSeq: run?.runSeq ?? null,
    idleSec: null,
    lastTool: run?.lastTool ?? null,
    why: null,
    prompt: null,
    report: null,
    reportExpected: null,
    pid: run?.pid ?? null,
    cwd: run?.cwd ?? null,
    ompSessionId: run?.ompSessionId ?? null,
    runStartedAt: typeof run?.runStartedAt === "number" ? run.runStartedAt : null,
  };
  const head = promptPathOf(run?.promptHead);
  const jobCtx = ctx.job ?? null;
  const isAgy = jobCtx?.cli === "agy";
  if (isAgy) row.cli = "agy";
  const prompts = [...new Set([...(ctx.ledgerPrompts ?? []), ...(head ? [head] : []), ...(jobCtx?.promptPath ? [jobCtx.promptPath] : [])])];
  row.prompt = head ?? prompts[0] ?? null;
  const cands = ctx.reportOverride ? null : prompts.map((p) => reportCandidates(p));
  const expectedList = ctx.reportOverride
    ? [ctx.reportOverride]
    : [...new Set([...(jobCtx?.reportPath ? [jobCtx.reportPath] : []), ...cands.flatMap((c) => c.expected)])];
  const foundList = ctx.reportOverride
    ? [ctx.reportOverride]
    : [...new Set([...(jobCtx?.reportPath && fs.existsSync(jobCtx.reportPath) ? [jobCtx.reportPath] : []), ...cands.flatMap((c) => c.found)])];
  const info = { expected: expectedList, found: foundList };
  row.reportExpected = info.expected[0] ?? null;
  const reportSince = isAgy && jobCtx?.dispatchedAt > 0 ? jobCtx.dispatchedAt - 1 : worker.assignedAt;
  row.report = pickReport(info.found, reportSince);

  if (run?.unreadable) {
    // Judged again on the next scan; only a file nobody rewrote for UNREADABLE_DEAD_MS means the OMP is gone.
    const stuck = typeof run.mtimeMs === "number" && now - run.mtimeMs > UNREADABLE_DEAD_MS;
    row.phase = stuck ? "dead" : "unreadable";
    row.why = stuck
      ? `run file unreadable (${run.error ?? "bad JSON"}) and not rewritten for ${Math.round((now - run.mtimeMs) / 60_000)} min: the OMP stopped heartbeating`
      : `run file unreadable (${run.error ?? "bad JSON"}): judged again on the next scan`;
    return row;
  }
  if (!run) {
    if (isAgy) {
      let complete = false;
      if (row.report?.path) {
        try {
          const parsed = parseReport(fs.readFileSync(row.report.path, "utf8"));
          const j = parsed.json;
          complete =
            parsed.errors.length === 0 &&
            parsed.status !== null &&
            j !== null &&
            typeof j === "object" &&
            !Array.isArray(j) &&
            j.schema === "leader-report/1" &&
            j.job === jobCtx.id &&
            j.round === jobCtx.n &&
            (j.status === undefined || j.status === parsed.status);
        } catch {}
      }
      row.ompAlive = false;
      row.runSeq = jobCtx.n ?? 1;
      if (complete) {
        row.phase = "idle";
        row.state = "idle";
        row.lastEventAt = row.report.mtime;
        row.idleSec = Math.max(0, Math.round((now - row.report.mtime) / 1000));
      } else if (jobCtx.settledAt || jobCtx.done) {
        row.phase = "idle";
        row.state = "idle";
      } else {
        const lastAt = Math.max(jobCtx.dispatchedAt || 0, worker.assignedAt || 0, row.report?.mtime || 0);
        const quiet = lastAt ? Math.max(0, now - lastAt) : 0;
        if (ctx.staleMs && lastAt && quiet > ctx.staleMs) {
          row.phase = "stale";
          row.state = null;
          row.why = `agy worker: no report or progress for ${Math.round(quiet / 60_000)} min`;
        } else {
          row.phase = "running";
          row.state = "running";
          row.why = null;
        }
      }
      return row;
    }
    row.phase = age < ctx.graceMs ? "starting" : "no-omp";
    row.state = null;
    row.ompAlive = false;
    row.why = row.phase === "no-omp" ? "no run file: the terminal has no OMP (a shell or a split, or OMP never started)" : null;
    return row;
  }
  const eff = effectiveRunState(run, { now, pidAlive: (ctx.pidOf ?? ((r) => pidAlive(r.pid)))(run) });
  const live = liveness(run, eff, ctx.sessionsDir, now, ctx.staleMs);
  row.state = eff.state;
  row.ompAlive = eff.ompAlive;
  row.lastEventAt = typeof run.lastEventAt === "number" ? run.lastEventAt : null;
  row.idleSec = typeof run.lastEventAt === "number" ? Math.max(0, Math.round((now - run.lastEventAt) / 1000)) : null;
  if (live.dead) {
    row.phase = /no event or session file write/.test(live.why ?? "") ? "stale" : "dead";
    row.why = live.why;
  } else if (run.state === "ended" || eff.state === "ended") {
    row.phase = "ended";
    row.why = eff.why ?? "OMP session ended";
  } else if (eff.state === "waiting_user") {
    row.phase = "waiting_user";
    try {
      row.ask = pendingAskOf(ctx.sessionsDir, run);
    } catch {
      row.ask = null;
    }
  } else if (eff.state === "idle") {
    if ((run.runSeq ?? 0) >= 1) row.phase = "idle";
    else {
      row.phase = age < ctx.graceMs ? "starting" : "no-run-started";
      if (row.phase === "no-run-started") row.why = `OMP is alive and idle but started no run ${Math.round(age / 1000)} s after the worker was assigned: it never took a prompt`;
    }
  } else {
    row.phase = "running";
  }
  return row;
}

// --------------------------------------------------------------------------------------------- events

const KIND_OF_PHASE = {
  idle: "worker-idle",
  waiting_user: "needs-input",
  dead: "worker-dead",
  stale: "worker-stale",
  ended: "worker-ended",
  "no-run-started": "worker-undelivered",
  "no-omp": "worker-no-omp",
};

function describe(kind, row) {
  const who = `${row.terminal}${row.title ? ` (${row.title})` : ""}`;
  switch (kind) {
    case "new-worker":
      return `${who}: worker mới dưới Leader này`;
    case "worker-gone":
      return `${who}: terminal đã biến mất (đã đóng)`;
    case "worker-idle":
      return `${who}: xong lượt ${row.runSeq} (idle), terminal CHƯA đóng`;
    case "needs-input":
      return `${who}: đang chờ trả lời hộp thoại ask`;
    case "worker-dead":
      return `${who}: chết: ${row.why}`;
    case "worker-stale":
      return `${who}: im lặng: ${row.why}`;
    case "worker-ended":
      return `${who}: OMP đã thoát, terminal CHƯA đóng`;
    case "worker-undelivered":
      return `${who}: ${row.why}`;
    case "worker-no-omp":
      return `${who}: ${row.why}`;
    case "report":
      return `${who}: báo cáo ${path.basename(row.report.path)} dòng đầu "${row.report.firstLine}"`;
    default:
      return who;
  }
}

/**
 * Every event the current scan implies, reported before or not. `rows` are the workers now registered;
 * `ledger` what earlier calls recorded. Unreported ones are picked by the caller with `unreported`.
 */
export function computeEvents(rows, ledger) {
  const events = [];
  const push = (kind, row, key, extra = {}) =>
    events.push({ key, kind, terminal: row.terminal, incarnation: row.incarnation, title: row.title, message: describe(kind, row), ...extra });
  const present = new Set(rows.map((r) => r.incarnation));
  for (const row of rows) {
    if (!ledger.known.has(row.incarnation)) push("new-worker", row, `new:${row.incarnation}`, { prompt: row.prompt ?? undefined });
    const kind = KIND_OF_PHASE[row.phase];
    if (kind) {
      const key = row.phase === "waiting_user" ? `ask:${row.terminal}:${row.runSeq}:${row.lastEventAt ?? ""}` : `${row.phase}:${row.terminal}:${row.runSeq}`;
      push(kind, row, key, row.phase === "waiting_user" ? { ask: row.ask ?? null } : row.why ? { why: row.why } : {});
    }
    if (row.report) {
      push("report", row, `report:${row.terminal}:${row.report.firstLine}`, {
        status: row.report.status,
        needsInput: row.report.status === "NEEDS_INPUT",
        report: row.report.path,
      });
    }
  }
  for (const inc of ledger.known) {
    if (present.has(inc) || ledger.gone.has(inc)) continue;
    const terminal = inc.slice(0, inc.lastIndexOf("@"));
    const row = { terminal, incarnation: inc, title: "" };
    push("worker-gone", row, `gone:${inc}`);
  }
  return events;
}

export const unreported = (events, ledger) => events.filter((e) => !ledger.reported.has(e.key));

/** 4 dead / stale / no OMP, 5 needs input (or mid-round question), 7 never started, else 0. */
export function exitCodeFor(events) {
  const has = (pred) => events.some(pred);
  if (has((e) => e.kind === "worker-dead" || e.kind === "worker-stale" || e.kind === "worker-no-omp")) return 4;
  if (has((e) => e.kind === "needs-input" || e.kind === "question" || e.needsInput)) return 5;
  if (has((e) => e.kind === "worker-undelivered")) return 7;
  return 0;
}

/** Workers whose terminal is still open although their work is over: the Leader owes a `close-worker`. */
export function openUnclosed(rows) {
  return rows
    .filter((r) => UNCLOSED_PHASES.has(r.phase))
    .map((r) => ({
      terminal: r.terminal,
      title: r.title,
      phase: r.phase,
      idleSec: r.idleSec,
      report: r.report ? { path: r.report.path, status: r.report.status } : null,
    }));
}

// ------------------------------------------------------------------------------------------------ scan

/** One scan of the Leader's fleet. `ledger` (the serve's followed copy) replaces reading the ledger file. */
export function scanFleet(opts, now = Date.now(), ledger = null) {
  const registry = readRegistry(opts.configDir);
  if (!registry) return { error: `cannot read the Leader registry ${path.join(opts.configDir, "leader-terminals.json")}` };
  const workers = workersOf(registry, opts.leader);
  const isLeader = Array.isArray(registry.leaders) && registry.leaders.includes(opts.leader);
  if (!isLeader && workers.length === 0) {
    return { error: `${opts.leader} is not a marked Leader terminal and drives no worker (pass --leader <terminalId> or run from the Leader's own terminal)` };
  }
  const led = ledger ?? loadLedger(opts.eventsFile);
  // The long-running serve already maintains its own index and checks questions separately.
  const leaderJobs = opts.leaderJobs ?? (opts.serve && opts.jobIndex ? [] : jobsCache(opts.jobsRoot).snapshot(opts.leader).owned);
  const jobIndex = opts.jobIndex ?? jobIndexOf(leaderJobs);
  const rows = workers.map((w) => {
    try {
      return inspectWorker(w, readRunFile(opts.runsDir, w.terminal), {
        now,
        staleMs: opts.staleMin * 60_000,
        graceMs: opts.graceSec * 1000,
        sessionsDir: opts.sessionsDir,
        pidOf: opts.pidOf,
        reportOverride: opts.reports?.get(w.terminal),
        ledgerPrompts: led.prompts.get(w.terminal),
        job: jobIndex?.get(w.terminal) ?? null,
      });
    } catch (e) {
      // A run file of an unexpected shape must not stop the scan of every other worker: judged again next scan.
      return {
        terminal: w.terminal,
        incarnation: incarnationOf(w),
        title: w.title,
        assignedAt: w.assignedAt,
        phase: "unreadable",
        state: null,
        rawState: null,
        ompAlive: null,
        runSeq: null,
        idleSec: null,
        lastTool: null,
        why: `cannot judge this worker: ${e?.message ?? e}`,
        prompt: null,
        report: null,
        reportExpected: null,
        pid: null,
        cwd: null,
        ompSessionId: null,
        runStartedAt: null,
      };
    }
  });
  const all = computeEvents(rows, led);
  if (!opts.serve && typeof opts.jobsRoot === "string" && opts.jobsRoot.length > 0) {
    for (const q of collectPendingQuestions(leaderJobs.filter(({ job }) => job.state !== "closed"))) {
      all.push({
        key: questionKey(q),
        kind: "question",
        terminal: q.worker ?? null,
        incarnation: null,
        title: "",
        job: q.job,
        jobDir: q.jobDir,
        questionId: q.id,
        round: q.round ?? null,
        question: q,
        needsInput: true,
        message: `${q.job} ${q.id}${q.worker ? ` (${q.worker})` : ""}: ${oneLine(q.text, 140)} -> ${questionReplyAction(q)}`,
      });
    }
  }
  return { rows, ledger: led, events: unreported(all, led), registry };
}

/** Scan until something unreported happens; returns { code, rows, events, timedOut, note }. */
export async function watchFleet(opts) {
  const deadline = opts.timeoutMin == null ? Infinity : Date.now() + opts.timeoutMin * 60_000;
  const jobs = jobsCache(opts.jobsRoot);
  for (;;) {
    const now = Date.now();
    const { owned } = jobs.snapshot(opts.leader);
    const jobIndex = opts.jobIndex ?? jobIndexOf(owned);
    const scan = scanFleet({ ...opts, leaderJobs: owned, jobIndex }, now);
    if (scan.error) return { code: 2, error: scan.error, rows: [], events: [] };
    if (scan.events.length) {
      // While a --serve owns the ledger a one-shot call only looks: recording would take the events the serve still owes.
      const servedBy = opts.peek ? null : liveServeHolder(serveLockFileOf(opts.eventsFile), now);
      if (!opts.peek && !servedBy) {
        appendEvents(opts.eventsFile, scan.events, now);
        const inboxFile = opts.inboxFile || inboxFileOf(opts.eventsFile, opts.leader);
        const withStatus = new Set(scan.events.filter((e) => e.kind === "report" && e.status).map((e) => e.terminal));
        const inboxInput = scan.events.map((e) =>
          e.kind === "worker-idle" && withStatus.has(e.terminal) ? { ...e, wake: false } : e,
        );
        try {
          appendInboxEvents(inboxFile, inboxInput, { leader: opts.leader, now, jobIndex });
        } catch {}
      }
      const note = servedBy ? `peek only: --serve pid ${servedBy.pid} owns ${opts.eventsFile}; it reports these events` : undefined;
      return { code: exitCodeFor(scan.events), rows: scan.rows, events: scan.events, timedOut: false, ...(note ? { note } : {}) };
    }
    if (opts.once) return { code: 0, rows: scan.rows, events: [], timedOut: false, note: scan.rows.length === 0 ? "EMPTY FLEET: this Leader drives no worker (nothing new happened)" : "no new event" };
    // An empty fleet keeps waiting: the documented flow starts the waiter first, then terminal.create; `new-worker` or the timeout ends it.
    if (Date.now() > deadline) return { code: 3, rows: scan.rows, events: [], timedOut: true, note: scan.rows.length === 0 ? "timeout: EMPTY FLEET, no worker ever appeared" : "timeout: nothing new happened" };
    await nextRunChange(opts.runsDir, { fallbackMs: opts.pollMs });
  }
}

// ------------------------------------------------------------------------------------------ serve lock

const SERVE_LOCK_STALE_MS = 120_000;
const SERVE_BEAT_MS = 15_000;

/** The lock beside the ledger: <leader>-events.jsonl -> <leader>-serve.lock. */
export function serveLockFileOf(eventsFile) {
  const suffix = "-events.jsonl";
  return eventsFile.endsWith(suffix) ? `${eventsFile.slice(0, -suffix.length)}-serve.lock` : `${eventsFile}.serve.lock`;
}

function readServeLock(file) {
  let st;
  let text;
  try {
    st = fs.statSync(file);
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    if (e?.code === "ENOENT") return null;
    return { corrupt: true, mtimeMs: st?.mtimeMs ?? 0 };
  }
  try {
    const rec = JSON.parse(text);
    if (rec && Number.isInteger(rec.pid) && typeof rec.token === "string") return { ...rec, mtimeMs: st.mtimeMs };
  } catch {
    // judged as corrupt below
  }
  return { corrupt: true, mtimeMs: st.mtimeMs };
}

/** Why a lock no longer protects its ledger, or null while its holder is alive and beating. */
function staleLockWhy(rec, now, isAlive) {
  if (rec.corrupt) return now - rec.mtimeMs > 10_000 ? "unreadable lock file" : null;
  if (isAlive(rec.pid) === false) return `pid ${rec.pid} is gone`;
  const beat = typeof rec.beatAt === "number" ? rec.beatAt : rec.mtimeMs;
  if (now - beat > SERVE_LOCK_STALE_MS) return `no beat for ${Math.round((now - beat) / 1000)} s`;
  return null;
}

/** The --serve that owns this ledger now ({ pid, token, startedAt, beatAt, ... }), or null. */
export function liveServeHolder(lockFile, now = Date.now(), isAlive = pidAlive) {
  const rec = readServeLock(lockFile);
  return rec && !rec.corrupt && !staleLockWhy(rec, now, isAlive) ? rec : null;
}

function createLockFile(file, rec) {
  const body = JSON.stringify(rec);
  const tmp = `${file}.${process.pid}-${rec.token.slice(0, 8)}.tmp`;
  fs.writeFileSync(tmp, body);
  try {
    // A hard link publishes the complete record or nothing: no reader ever sees a half-written lock.
    fs.linkSync(tmp, file);
    return true;
  } catch (e) {
    if (e?.code === "EEXIST") return false;
    try {
      fs.writeFileSync(file, body, { flag: "wx" });
      return true;
    } catch (e2) {
      if (e2?.code === "EEXIST") return false;
      throw e2;
    }
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/** Take the lock: { ok: true, tookOver: { pid, why } | null } or { ok: false, holder }. */
export function acquireServeLock(file, rec, { now = Date.now(), isAlive = pidAlive } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let tookOver = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    if (createLockFile(file, rec)) return { ok: true, tookOver };
    const cur = readServeLock(file);
    if (!cur) continue;
    const why = staleLockWhy(cur, now, isAlive);
    if (!why) return { ok: false, holder: cur };
    const aside = `${file}.stale-${process.pid}-${attempt}`;
    try {
      // Of two starters taking over the same stale lock only one rename succeeds.
      fs.renameSync(file, aside);
      fs.rmSync(aside, { force: true });
      tookOver = { pid: cur.pid ?? null, why };
    } catch {
      // the other starter moved it first: look again
    }
  }
  return { ok: false, holder: readServeLock(file) };
}

/** Refresh the beat: "ok", "recreated" (the lock had been deleted), "lost" (another serve owns it), "skipped" (busy). */
export function beatServeLock(file, rec) {
  const cur = readServeLock(file);
  if (!cur) return createLockFile(file, rec) ? "recreated" : "lost";
  if (!cur.corrupt && cur.token !== rec.token) return "lost";
  const tmp = `${file}.${process.pid}-beat.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(rec));
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(tmp, file);
      return "ok";
    } catch {
      if (attempt >= 3) {
        fs.rmSync(tmp, { force: true });
        return "skipped";
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
}

export function releaseServeLock(file, token) {
  const cur = readServeLock(file);
  if (cur && !cur.corrupt && cur.token === token) fs.rmSync(file, { force: true });
}

// -------------------------------------------------------------------------------------- stall evidence

/** Child-process CPU (s) between the two stall looks that proves a silent worker still works; an idle MCP or LSP child burns far less. */
const CHILD_CPU_ALIVE_SEC = 3;

function psTimeSec(s) {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(s);
  return m ? Number(m[1] ?? 0) * 86_400 + Number(m[2] ?? 0) * 3600 + Number(m[3]) * 60 + Number(m[4]) : 0;
}

/** Every process as { pid, ppid, cpuSec }, or null when the table cannot be read. */
export function processTable() {
  const opts = { encoding: "utf8", timeout: 30_000, windowsHide: true, maxBuffer: 32 << 20, stdio: ["ignore", "pipe", "ignore"] };
  try {
    if (process.platform === "win32") {
      const ps = "Get-CimInstance Win32_Process | ForEach-Object { '{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, ($_.KernelModeTime + $_.UserModeTime) }";
      const text = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], opts);
      return text
        .split(/\r?\n/)
        .map((l) => l.trim().split(/\s+/))
        .filter((p) => p.length === 3 && p.every((x) => /^\d+$/.test(x)))
        .map(([pid, ppid, t]) => ({ pid: Number(pid), ppid: Number(ppid), cpuSec: Number(t) / 1e7 }));
    }
    const text = execFileSync("ps", ["-A", "-o", "pid=,ppid=,time="], opts);
    return text
      .split("\n")
      .map((l) => l.trim().split(/\s+/))
      .filter((p) => p.length === 3)
      .map(([pid, ppid, t]) => ({ pid: Number(pid), ppid: Number(ppid), cpuSec: psTimeSec(t) }));
  } catch {
    return null;
  }
}

/** CPU seconds of every descendant of rootPid (the OMP itself excluded): Map pid -> s, or null when unknown. */
export function childCpuOf(rootPid, table = processTable()) {
  if (!table || !Number.isInteger(rootPid) || rootPid <= 0) return null;
  const kids = new Map();
  for (const p of table) {
    if (!kids.has(p.ppid)) kids.set(p.ppid, []);
    kids.get(p.ppid).push(p);
  }
  const out = new Map();
  const seen = new Set([rootPid]);
  const queue = [rootPid];
  while (queue.length) {
    for (const c of kids.get(queue.shift()) ?? []) {
      if (seen.has(c.pid)) continue;
      seen.add(c.pid);
      out.set(c.pid, c.cpuSec);
      queue.push(c.pid);
    }
  }
  return out;
}

/** CPU the children used between two childCpuOf samples (a pid new in `after` counts whole); null when either is unknown. */
export function cpuDelta(before, after) {
  if (!before || !after) return null;
  let sum = 0;
  for (const [pid, sec] of after) sum += Math.max(0, sec - (before.get(pid) ?? 0));
  return sum;
}

function fileStamps(files) {
  const out = new Map();
  for (const f of files.slice(0, 50)) {
    try {
      const st = fs.statSync(f);
      out.set(f, `${st.mtimeMs}:${st.size}`);
    } catch {
      out.set(f, "missing");
    }
  }
  return out;
}

const changedFile = (before, after) => [...after].find(([f, v]) => before.has(f) && before.get(f) !== v)?.[0] ?? null;

// ------------------------------------------------------------------------------------------------ jobs

const DEFAULT_JOBS_ROOT = "E:/Work/scratch/leader";
const JOB_SCHEMA = "leader-job/1";

const questionKey = (q) => `question:${q.job}:${q.id}`;
const questionReplyAction = (q) => {
  const optFlag = Array.isArray(q.options) && q.options.length ? ' [--choice "<option>"]' : "";
  return `node scripts/leader/leader-job.mjs reply --job ${q.jobDir} --id ${q.id} --text "<answer>"${optFlag}`;
};
const questionDetail = (q) => {
  const opts = Array.isArray(q.options) && q.options.length ? ` | options: ${q.options.map((o) => JSON.stringify(o)).join(", ")}` : "";
  return `${q.id}: "${oneLine(q.text, 140)}"${opts}`;
};

/** Per-watcher cache. An atomic replacement can preserve both size and mtime. */
export function jobsCache(jobsRoot) {
  const cache = new Map();
  return {
    refresh() {
      let names;
      try {
        names = fs.readdirSync(jobsRoot);
      } catch (e) {
        if (e?.code !== "ENOENT") throw new Error(`cannot list ${jobsRoot}: ${e?.code ?? e?.message}`);
        names = [];
      }
      const seen = new Set();
      for (const name of names) {
        const file = path.join(jobsRoot, name, "job.json");
        let st;
        let text;
        try {
          st = fs.statSync(file, { throwIfNoEntry: false });
          if (!st) continue;
        } catch {
          continue;
        }
        seen.add(file);
        const hit = cache.get(file);
        if (hit && hit.ino === st.ino && hit.ctimeMs === st.ctimeMs && hit.mtimeMs === st.mtimeMs && hit.size === st.size) continue;
        try {
          text = fs.readFileSync(file, "utf8");
        } catch {
          cache.delete(file);
          continue; // busy now: the next refresh reads it
        }
        let job = null;
        try {
          const parsed = JSON.parse(text);
          if (parsed?.schema === JOB_SCHEMA) job = parsed;
        } catch {
          // a damaged job file is skipped until it changes
        }
        const { ino, ctimeMs, mtimeMs, size } = st;
        const entry = job && { dir: path.dirname(file).replace(/\\/g, "/"), job };
        cache.set(file, { ino, ctimeMs, mtimeMs, size, entry });
      }
      for (const k of cache.keys()) if (!seen.has(k)) cache.delete(k);
    },
    of(leader) {
      const owned = [];
      for (const { entry } of cache.values()) {
        if (entry && entry.job.leader?.terminal === leader) owned.push(entry);
      }
      return owned;
    },
    // Wake filters need foreign jobs to reject misdirected events. Fleet work only uses owned jobs.
    snapshot(leader) {
      if (typeof jobsRoot !== "string" || !jobsRoot) return { all: [], owned: [] };
      try {
        this.refresh();
      } catch {
        return { all: [], owned: [] };
      }
      const all = [];
      for (const { entry } of cache.values()) if (entry) all.push(entry);
      // A directory added between ticks need not sort after the ones already cached.
      all.sort((a, b) => (a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : 0));
      return { all, owned: leader ? all.filter(({ job }) => job.leader?.terminal === leader) : all };
    },
  };
}

/** terminal -> the job whose LATEST round that terminal works: { dir, id, state, n, reportPath, files, done }. */
export function jobIndexOf(jobs) {
  const idx = new Map();
  for (const { dir, job } of jobs) {
    const r = Array.isArray(job.rounds) ? job.rounds.at(-1) : null;
    const terminal = r?.worker?.terminal;
    if (!terminal) continue;
    const cand = {
      dir,
      id: job.job,
      state: job.state,
      n: r.n,
      cli: typeof r.worker?.cli === "string" ? r.worker.cli : null,
      promptPath: typeof r.promptPath === "string" ? r.promptPath.replace(/\\/g, "/") : null,
      reportPath: typeof r.reportPath === "string" ? r.reportPath.replace(/\\/g, "/") : null,
      files: Array.isArray(r.files) ? r.files.filter((f) => typeof f === "string") : [],
      dispatchedAt: typeof r.dispatchedAt === "number" ? r.dispatchedAt : 0,
      settledAt: r.settledAt ?? null,
      deadAt: r.deadAt ?? null,
      done: DONE_STATES.has(job.state),
    };
    const cur = idx.get(terminal);
    if (!cur || (cur.done && !cand.done) || (cur.done === cand.done && cand.dispatchedAt > cur.dispatchedAt)) idx.set(terminal, cand);
  }
  return idx;
}

/** collectOverlaps groups -> one entry per pair of jobs: key overlap:<a>+<b> (ids sorted), files, workers. */
export function overlapPairs(groups) {
  const pairs = new Map();
  for (const g of groups ?? []) {
    const ids = [...new Set(g.jobs ?? [])].sort();
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        const key = `overlap:${ids[i]}+${ids[j]}`;
        const p = pairs.get(key) ?? { key, jobs: [ids[i], ids[j]], files: [], workers: [] };
        if (!p.files.includes(g.file)) p.files.push(g.file);
        for (const id of [ids[i], ids[j]]) {
          const w = g.sides?.[id]?.worker;
          if (w && !p.workers.includes(w)) p.workers.push(w);
        }
        pairs.set(key, p);
      }
    }
  }
  return pairs;
}

// ----------------------------------------------------------------------------------------------- serve

const SERVE_STALE_MIN = 15;
const GONE_GRACE_MS = 60_000;
const MIN_TICK_MS = 1_000;
const JOBS_REFRESH_MS = 15_000;
/** OMP cuts a notify message at ~400 chars: a line with several items first names them all within this many chars. */
const INDEX_MAX = 300;
/** Phases of a worker still at work: vanishing from one of them is news, vanishing after the work ended is a close. */
const WORKING_PHASES = new Set(["running", "waiting_user", "starting", "stale", "unreadable"]);
/** Phases the unresolved digest repeats as still open (stale counts only once the stall rule confirmed it). */
const OPEN_PHASES = new Set(["idle", "ended", "no-run-started", "no-omp"]);

const isoOf = (t) => (typeof t === "number" && Number.isFinite(t) ? new Date(t).toISOString() : "?");
const oneLine = (s, max = 160) => {
  const t = String(s ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};
/** `kind terminal, ...` of a line's items (an overlap names its two jobs), cut at `max` chars with `+N more`. */
function itemIndex(entries, max = INDEX_MAX) {
  const tags = entries.map((e) => e.tag ?? (e.terminal ? `${e.label} ${e.terminal}` : e.label));
  let s = tags[0] ?? "";
  let n = tags.length ? 1 : 0;
  while (n < tags.length && s.length + 2 + tags[n].length <= max) s += `, ${tags[n++]}`;
  return n < tags.length ? `${s}, +${tags.length - n} more` : s;
}

function askText(ask) {
  const qs = Array.isArray(ask?.questions) ? ask.questions : [];
  if (!qs.length) return "an ask dialog is open (its question is not readable from the transcript)";
  return `ask: "${oneLine(qs[0].question, 140)}"${qs.length > 1 ? ` (+${qs.length - 1} more)` : ""}`;
}

/** The first non-empty line after STATUS of a report (where a worker says what blocks it), or null. */
function reportGist(file) {
  let fd;
  try {
    fd = fs.openSync(file, "r");
  } catch {
    return null;
  }
  try {
    const buf = Buffer.alloc(4096);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    const lines = buf.subarray(0, n).toString("utf8").replace(/^\uFEFF/, "").split(/\r?\n/).slice(1);
    return lines.map((l) => l.trim()).find(Boolean) ?? null;
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

const freshReport = (row) => Boolean(row?.report) && (row.runStartedAt == null || row.report.mtime >= row.runStartedAt);

/**
 * The --serve loop body with its clock and output injected (tests drive it tick by tick). io: { now() ms, out(line),
 * cpuOf(pid) -> Map pid->s | null, isAlive(pid) }. start() takes the lock and returns 0 or an exit code; tick() scans
 * once, prints what it owes and returns { exit } when the serve must stop; stop() releases the lock.
 */
export function createServe(opts, io = {}) {
  const now = io.now ?? (() => Date.now());
  const out = io.out ?? ((line) => process.stdout.write(`${line}\n`));
  const cpuOf = io.cpuOf ?? ((pid) => childCpuOf(pid));
  const isAlive = io.isAlive ?? pidAlive;
  const lockFile = serveLockFileOf(opts.eventsFile);
  const coalesceMs = opts.coalesceSec * 1000;
  const realertMs = opts.realertMin * 60_000;
  const aliveMs = opts.aliveMin * 60_000;
  const confirmMs = opts.staleConfirmMin * 60_000;
  const overlapMs = opts.overlapSec * 1000;
  const follower = ledgerFollower(opts.eventsFile);
  const readMailbox = inboxReader();
  const ledger = follower.ledger;
  const jobs = jobsCache(opts.jobsRoot);
  const lockRec = { pid: process.pid, token: randomUUID(), leader: opts.leader, eventsFile: opts.eventsFile, startedAt: null, beatAt: null };
  const st = {
    holding: false,
    started: false,
    exit: null,
    pending: new Map(), // event key -> { ev, entry, phase, terminal, extra }
    windowStart: null,
    lastWakeAt: -Infinity,
    alerted: new Map(), // key -> ms of the last FLEET! line that carried it
    unsaved: [],
    appendError: null,
    goneSeen: new Map(),
    lastSeen: new Map(), // incarnation -> { phase, title } as this serve saw it
    stall: new Map(), // terminal -> { sig, key, since, cpu, files, confirmed, why }
    overlaps: new Map(),
    overlapAt: -Infinity,
    overlapError: null,
    questions: [],
    questionWorkers: new Set(),
    jobsAt: -Infinity,
    jobsError: null,
    jobIndex: new Map(),
    rows: [],
    aliveAt: -Infinity,
    beatAt: -Infinity,
    scanError: null,
    scanErrorSince: null,
    cpuWarned: false,
    followError: null,
    unreadable: new Set(), // terminals whose unreadable run file was logged once
  };

  const log = (t, msg) => out(`FLEET-LOG ${isoOf(t)} :: ${oneLine(msg, 400)}`);
  const jobOf = (terminal) => (terminal ? st.jobIndex.get(terminal) ?? null : null);
  const rowOf = (terminal) => st.rows.find((r) => r.terminal === terminal) ?? null;
  /** An unresolved item is due once the Leader last heard of it (this serve's line, else its ledger record) --realert-min ago. */
  const due = (t) => (it) => {
    const last = st.alerted.get(it.key) ?? ledger.at.get(it.key);
    return last === undefined || t - last >= realertMs;
  };

  function flush(t) {
    if (!st.unsaved.length) return;
    try {
      appendEvents(opts.eventsFile, st.unsaved, t);
      if (st.appendError) log(t, "ledger append works again");
      st.unsaved = [];
      st.appendError = null;
    } catch (e) {
      if (!st.appendError) log(t, `ledger append failed (${e?.code ?? e?.message}): ${st.unsaved.length} record(s) kept in memory, retried every tick`);
      st.appendError = String(e?.code ?? e?.message ?? e);
    }
  }

  /** Mark events reported: in memory at once (never repeated), on disk now or on a later tick when the append fails. */
  function record(events, t) {
    const fresh = events.filter((e) => !ledger.reported.has(e.key));
    if (!fresh.length) return;
    const recs = fresh.map((e) => ({ key: e.key, kind: e.kind, terminal: e.terminal, incarnation: e.incarnation, ...(e.prompt ? { prompt: e.prompt } : {}), by: "serve" }));
    for (const r of recs) applyLedgerRecord(ledger, { ...r, at: t });
    st.unsaved.push(...recs);
    flush(t);
  }

  function action(label, terminal, job) {
    const validate = job ? `node scripts/leader/leader-job.mjs validate-report --job ${job.dir}` : "read the report";
    switch (label) {
      case "needs-input":
        return `node scripts/leader/worker-status.mjs --terminal ${terminal} shows the ask; answer it in that pane`;
      case "report:NEEDS_INPUT":
        return job ? `node scripts/leader/leader-job.mjs answer --job ${job.dir} --text "<answer>"` : "read the report and answer the worker";
      case "worker-dead":
      case "worker-stale":
        return `node scripts/leader/worker-status.mjs --terminal ${terminal}; if it is stuck, close it and dispatch the round to a fresh worker`;
      case "worker-gone":
        return "if its round was unfinished, dispatch it to a fresh worker";
      case "worker-undelivered":
      case "open:no-run-started":
        return `the prompt never started a run: send it again, or node scripts/leader/close-worker.mjs ${terminal} and use a fresh worker`;
      case "idle-without-report":
        return `node scripts/leader/worker-status.mjs --terminal ${terminal}; send a follow-up or close it`;
      case "worker-ended":
      case "worker-no-omp":
      case "open:ended":
      case "open:no-omp":
        return `node scripts/leader/close-worker.mjs ${terminal}`;
      case "open:idle":
        return `${job ? `${validate}, then ` : ""}node scripts/leader/close-worker.mjs ${terminal} once no round needs it`;
      case "overlap":
        return `node scripts/leader/leader-job.mjs overlap --leader ${opts.leader}; let one job finish the shared file first`;
      case "watcher-error":
        return "check the fleet service output and the Leader registry";
      default:
        return label.startsWith("report:") || label === "worker-idle" ? validate : `node scripts/leader/worker-status.mjs --terminal ${terminal}`;
    }
  }

  function render(e) {
    const parts = [e.label];
    if (e.terminal) parts.push(e.terminal);
    if (e.title) parts.push(`"${oneLine(e.title, 60)}"`);
    if (e.jobDir) parts.push(`job=${e.jobDir}`);
    if (e.report) parts.push(`report=${e.report}`);
    let s = parts.join(" ");
    if (e.detail) s += ` (${oneLine(e.detail, 220)})`;
    if (e.note) s += ` [${e.note}]`;
    return `${s} -> ${e.action}`;
  }

  function entryFor(ev, row, detail = null) {
    const job = jobOf(ev.terminal);
    const label = ev.kind === "report" ? `report:${ev.status}` : ev.kind;
    let d = detail;
    if (d === null && ev.kind === "report") {
      const first = row?.report?.firstLine || `STATUS: ${ev.status}`;
      const gist = ["NEEDS_INPUT", "FAILED"].includes(ev.status) && ev.report ? reportGist(ev.report) : null;
      d = gist ? `${first} :: ${gist}` : first;
    } else if (d === null && ev.kind === "needs-input") d = askText(ev.ask ?? row?.ask);
    else if (d === null) d = ev.why ?? row?.why ?? null;
    return {
      label,
      terminal: ev.terminal ?? null,
      title: ev.title || row?.title || st.lastSeen.get(ev.incarnation)?.title || "",
      jobDir: job?.dir ?? null,
      report: ev.report ?? row?.report?.path ?? row?.reportExpected ?? job?.reportPath ?? null,
      detail: d,
      action: action(label, ev.terminal, job),
    };
  }

  function queue(ev, t, entry, phase, extra = []) {
    if (st.pending.has(ev.key) || ledger.reported.has(ev.key)) return;
    st.pending.set(ev.key, { ev, entry, phase: phase ?? null, terminal: ev.terminal ?? null, extra });
    if (st.windowStart === null) st.windowStart = t;
  }

  /** The STATUS report of the run that just ended was already announced (pending now, or recorded since the run began). */
  function announced(row) {
    if (!row?.report?.status) return false;
    const key = `report:${row.terminal}:${row.report.firstLine}`;
    if (st.pending.has(key)) return true;
    const at = ledger.at.get(key);
    return typeof at === "number" && (row.runStartedAt == null || at >= row.runStartedAt);
  }

  function handleEvents(scan, t) {
    const rows = new Map(scan.rows.map((r) => [r.terminal, r]));
    // Reports first: a run that ends with its STATUS report in the same scan is announced by the report alone.
    const ordered = [...scan.events.filter((e) => e.kind === "report"), ...scan.events.filter((e) => e.kind !== "report")];
    const quiet = [];
    for (const ev of ordered) {
      if (st.pending.has(ev.key)) continue;
      const row = rows.get(ev.terminal) ?? null;
      switch (ev.kind) {
        case "new-worker":
          quiet.push({ ev, msg: `new-worker ${ev.terminal} "${ev.title}"${ev.prompt ? ` prompt=${ev.prompt}` : ""}` });
          break;
        case "worker-stale":
          break; // the stall rule below decides
        case "worker-gone": {
          const first = st.goneSeen.get(ev.key) ?? t;
          st.goneSeen.set(ev.key, first);
          if (t - first < GONE_GRACE_MS) break; // close-worker.mjs records the closes it makes; the follower reads them
          st.goneSeen.delete(ev.key);
          const seen = st.lastSeen.get(ev.incarnation);
          if (seen && WORKING_PHASES.has(seen.phase)) queue(ev, t, entryFor(ev, null, `vanished while ${seen.phase}`), "gone");
          else quiet.push({ ev, msg: `worker-gone ${ev.terminal} "${seen?.title ?? ""}" (${seen ? `last seen ${seen.phase}` : "last phase unknown to this serve"})` });
          break;
        }
        case "report":
          if (ev.status) queue(ev, t, entryFor(ev, row), row?.phase);
          else quiet.push({ ev, msg: `report ${ev.terminal} ${ev.report}: first line has no STATUS ("${oneLine(row?.report?.firstLine, 80)}")` });
          break;
        case "worker-idle":
          if (announced(row)) quiet.push({ ev, msg: `worker-idle ${ev.terminal} run ${row?.runSeq} ended after its STATUS report` });
          else if (row?.report?.status && freshReport(row)) {
            queue(ev, t, entryFor(ev, row, `run ${row.runSeq} ended; its report was rewritten with the same first line "${row.report.firstLine}"`), row.phase);
          } else {
            const why = row?.report
              ? `run ${row?.runSeq} ended; the newest report ${path.basename(row.report.path)} ("${oneLine(row.report.firstLine, 60)}") predates this run`
              : row?.reportExpected
                ? `run ${row?.runSeq} ended without writing its report`
                : `run ${row?.runSeq} ended; report path unknown (pass --report ${ev.terminal}=<path>)`;
            const iev = { ...ev, kind: "idle-without-report" };
            queue(iev, t, entryFor(iev, row, why), row?.phase);
          }
          break;
        default:
          queue(ev, t, entryFor(ev, row), row?.phase);
      }
    }
    for (const q of quiet) log(t, q.msg);
    record(quiet.map((q) => q.ev), t);
  }

  function stallFiles(r) {
    const job = jobOf(r.terminal);
    const declared = (job?.files ?? []).filter((f) => !isGlob(f) && path.isAbsolute(f));
    return [...new Set([...declared, job?.reportPath, r.report?.path, r.reportExpected].filter(Boolean).map((f) => f.replace(/\\/g, "/")))];
  }

  function sampleCpu(t, pid) {
    let cpu = null;
    try {
      cpu = cpuOf(pid);
    } catch {
      cpu = null;
    }
    if (cpu === null && !st.cpuWarned) {
      st.cpuWarned = true;
      log(t, "child-process CPU cannot be read here: the stall rule relies on declared-file changes only");
    }
    return cpu;
  }

  /** worker-stale only after two looks --stale-confirm-min apart see the same silence and no other sign of work. */
  function trackStalls(rows, t) {
    const stale = new Set();
    for (const r of rows) {
      if (r.phase !== "stale") continue;
      if (st.questionWorkers.has(r.terminal)) continue;
      stale.add(r.terminal);
      let activityAt = null;
      try {
        activityAt = sessionActivityAt(opts.sessionsDir, { ompSessionId: r.ompSessionId, cwd: r.cwd });
      } catch {
        activityAt = null;
      }
      const sig = `${r.runSeq}:${r.lastEventAt ?? ""}:${activityAt ?? ""}`;
      const key = `stale:${r.terminal}:${sig}`;
      const quietMin = Math.round((t - Math.max(r.lastEventAt ?? 0, activityAt ?? 0)) / 60_000);
      let s = st.stall.get(r.terminal);
      if (s && s.sig === sig && s.confirmed) continue;
      if (ledger.reported.has(key)) {
        st.stall.set(r.terminal, { sig, key, confirmed: true, why: `no run-file event and no transcript write for ${quietMin} min (reported before this serve started)` });
        continue;
      }
      if (!s || s.sig !== sig) {
        s = { sig, key, since: t, cpu: sampleCpu(t, r.pid), files: fileStamps(stallFiles(r)), confirmed: false };
        st.stall.set(r.terminal, s);
        log(t, `suspect ${r.terminal} "${r.title}": no run-file event and no transcript write for ${quietMin} min; second look in ${opts.staleConfirmMin} min`);
        continue;
      }
      if (t - s.since < confirmMs) continue;
      const cpuNow = sampleCpu(t, r.pid);
      const used = cpuDelta(s.cpu, cpuNow);
      const filesNow = fileStamps(stallFiles(r));
      const changed = changedFile(s.files, filesNow);
      if (changed || (used !== null && used >= CHILD_CPU_ALIVE_SEC)) {
        log(t, `alive ${r.terminal} "${r.title}": silent ${quietMin} min but ${changed ? `${changed} changed` : `its child processes used ${used.toFixed(1)} s CPU`}; next look in ${opts.staleConfirmMin} min`);
        Object.assign(s, { since: t, cpu: cpuNow, files: filesNow });
        continue;
      }
      s.confirmed = true;
      s.why = `no run-file event and no transcript write for ${quietMin} min; a second look ${opts.staleConfirmMin} min later saw the same signature, ${used === null ? "child CPU unknown" : `${used.toFixed(1)} s child CPU`}, no declared file or report changed`;
      const ev = { key, kind: "worker-stale", terminal: r.terminal, incarnation: r.incarnation, title: r.title };
      // Also the one-shot key, so a peek while this serve runs does not report the same silence again.
      queue(ev, t, entryFor(ev, r, s.why), r.phase, [{ key: `stale:${r.terminal}:${r.runSeq}`, kind: "worker-stale", terminal: r.terminal, incarnation: r.incarnation }]);
    }
    const present = new Set(rows.map((r) => r.terminal));
    for (const [terminal, s] of [...st.stall]) {
      if (stale.has(terminal)) continue;
      st.stall.delete(terminal);
      if (present.has(terminal)) log(t, s.confirmed ? `${terminal} moved again after its stale wake` : `${terminal} moved again: suspect cleared`);
    }
  }

  function refreshJobs(t) {
    if (t - st.jobsAt < Math.min(JOBS_REFRESH_MS, overlapMs)) return;
    st.jobsAt = t;
    try {
      jobs.refresh();
      st.jobIndex = jobIndexOf(jobs.of(opts.leader));
      if (st.jobsError) log(t, `jobs readable again under ${opts.jobsRoot}`);
      st.jobsError = null;
    } catch (e) {
      if (!st.jobsError) log(t, `cannot read the jobs (${e?.message ?? e}): job dirs and overlaps are left out until it recovers`);
      st.jobsError = String(e?.message ?? e);
    }
  }

  const overlapDetail = (p) =>
    `jobs ${p.jobs.join(" + ")}${p.workers.length ? ` (workers ${p.workers.join(", ")})` : ""} share ${p.files.slice(0, 3).join(", ")}${p.files.length > 3 ? ` +${p.files.length - 3} more` : ""}`;
  const overlapEntry = (p) => ({ label: "overlap", tag: `overlap ${p.jobs.join("+")}`, terminal: null, title: "", jobDir: null, report: null, detail: overlapDetail(p), action: action("overlap") });

  const questionEntry = (q) => {
    const row = q.worker ? rowOf(q.worker) : null;
    return {
      label: "question",
      tag: `question ${q.worker || q.job} ${q.id}`,
      terminal: q.worker ?? null,
      title: row?.title ?? "",
      jobDir: q.jobDir,
      report: null,
      detail: questionDetail(q),
      action: questionReplyAction(q),
    };
  };

  function refreshQuestions(t) {
    if (st.jobsError) return;
    const openJobs = jobs.of(opts.leader).filter(({ job }) => job.state !== "closed");
    const pending = collectPendingQuestions(openJobs);
    st.questions = pending;
    st.questionWorkers = new Set(pending.map((q) => q.worker).filter(Boolean));
    for (const q of pending) {
      const key = questionKey(q);
      const row = q.worker ? rowOf(q.worker) : null;
      queue(
        { key, kind: "question", terminal: q.worker ?? null, title: row?.title ?? "", job: q.job, jobDir: q.jobDir, questionId: q.id, question: q },
        t,
        questionEntry(q),
        row?.phase ?? null,
      );
    }
  }

  function refreshOverlaps(t) {
    if (t - st.overlapAt < overlapMs || st.jobsError) return;
    st.overlapAt = t;
    let pairs;
    try {
      const groups = collectOverlaps({
        jobs: jobs.of(opts.leader),
        readRunFile: (terminal) => readRunFile(opts.runsDir, terminal),
        transcriptFor: (run) => workerTranscriptText(run, opts.sessionsDir),
        now: t,
      });
      pairs = overlapPairs(groups);
    } catch (e) {
      if (!st.overlapError) log(t, `overlap check failed: ${e?.message ?? e} (retried every ${opts.overlapSec} s)`);
      st.overlapError = String(e?.message ?? e);
      return;
    }
    if (st.overlapError) log(t, "overlap check works again");
    st.overlapError = null;
    st.overlaps = pairs;
    for (const p of pairs.values()) queue({ key: p.key, kind: "overlap", title: "" }, t, overlapEntry(p), null);
  }

  function openDetail(r) {
    const report = r.report ? `report ${r.report.status ? `STATUS: ${r.report.status}` : "without STATUS"}` : r.reportExpected ? "no report" : "report path unknown";
    return `${r.phase}${r.idleSec != null ? ` for ${ago(r.idleSec)}` : ""}, ${report}, terminal still open`;
  }

  /** What the Leader still owes, one entry per worker (the most urgent) plus open overlap pairs. */
  function unresolvedItems(rows, t) {
    const items = [];
    for (const r of rows) {
      const job = jobOf(r.terminal);
      const base = { terminal: r.terminal, title: r.title, jobDir: job?.dir ?? null, report: r.report?.path ?? r.reportExpected ?? job?.reportPath ?? null };
      const stall = st.stall.get(r.terminal);
      const item = (key, label, detail) => items.push({ ...base, key, label, detail, action: action(label, r.terminal, job) });
      if (r.phase === "waiting_user") item(`ask:${r.terminal}:${r.runSeq}:${r.lastEventAt ?? ""}`, "needs-input", askText(r.ask));
      else if (r.report?.status === "NEEDS_INPUT" && freshReport(r)) item(`report:${r.terminal}:${r.report.firstLine}`, "report:NEEDS_INPUT", r.report.firstLine);
      else if (r.phase === "dead") item(`dead:${r.terminal}:${r.runSeq}`, "worker-dead", r.why);
      else if (r.phase === "stale" && stall?.confirmed) item(stall.key, "worker-stale", stall.why);
      else if (OPEN_PHASES.has(r.phase)) item(`${r.phase}:${r.terminal}:${r.runSeq}`, `open:${r.phase}`, openDetail(r));
    }
    for (const q of st.questions) items.push({ key: questionKey(q), ...questionEntry(q) });
    for (const p of st.overlaps.values()) items.push({ key: p.key, ...overlapEntry(p) });
    if (st.scanError && t - st.scanErrorSince >= realertMs) {
      items.push({ key: "scan-error", label: "watcher-error", terminal: null, title: "", jobDir: null, report: null, detail: `scan failing for ${Math.round((t - st.scanErrorSince) / 60_000)} min: ${st.scanError}`, action: action("watcher-error") });
    }
    return items;
  }

  function emitBatch(t, items) {
    for (const k of [...st.pending.keys()]) if (ledger.reported.has(k)) st.pending.delete(k); // another writer recorded it
    let batch = [...st.pending.values()];
    st.pending.clear();
    st.windowStart = null;
    const withStatus = new Set(batch.filter((p) => p.ev.kind === "report" && p.ev.status).map((p) => p.terminal));
    const demoted = batch.filter((p) => p.ev.kind === "idle-without-report" && withStatus.has(p.terminal));
    if (demoted.length) {
      batch = batch.filter((p) => !demoted.includes(p));
      for (const p of demoted) log(t, `worker-idle ${p.terminal}: its STATUS report goes out in the same wake`);
      record(demoted.map((p) => p.ev), t);
    }
    if (!batch.length) return;
    const segs = batch.map((p) => {
      const nowPhase = p.terminal ? rowOf(p.terminal)?.phase ?? "gone" : null;
      return render({ ...p.entry, note: p.phase && nowPhase && nowPhase !== p.phase ? `now ${nowPhase}` : null });
    });
    const covered = (it) => (it.label !== "question" && it.terminal && batch.some((p) => p.terminal === it.terminal)) || batch.some((p) => p.ev.key === it.key);
    const rest = items.filter((it) => !covered(it));
    const tail = rest.some(due(t)) ? rest : [];
    const head = batch.length + tail.length > 1 ? `[${itemIndex(batch.map((p) => p.entry), tail.length ? INDEX_MAX - 100 : INDEX_MAX)}${tail.length ? ` || unresolved: ${itemIndex(tail, 100)}` : ""}] :: ` : "";
    const more = tail.length ? ` || unresolved ${tail.length}: ${tail.map(render).join(" | ")}` : "";
    out(`FLEET! ${batch.length} event${batch.length === 1 ? "" : "s"} ${isoOf(t)} :: ${head}${segs.join(" | ")}${more}`);
    st.lastWakeAt = t;
    record(batch.flatMap((p) => [p.ev, ...p.extra]), t);
    const inboxFile = opts.inboxFile || inboxFileOf(opts.eventsFile, opts.leader);
    try {
      const inboxBatch = batch.map((p) => ({
        ...p.ev,
        jobDir: p.ev.jobDir ?? p.entry?.jobDir ?? null,
        report: p.ev.report ?? p.entry?.report ?? null,
        detail: p.entry?.detail ?? p.ev.why ?? null,
      }));
      appendInboxEvents(inboxFile, inboxBatch, { leader: opts.leader, now: t, jobIndex: st.jobIndex, readInbox: readMailbox });
    } catch (e) {
      log(t, `inbox append failed (${e?.code ?? e?.message}): wake line still emitted`);
    }
    for (const p of batch) st.alerted.set(p.ev.key, t);
    for (const it of items) if (covered(it) || tail.length) st.alerted.set(it.key, t);
  }

  function emitDigest(t, items) {
    out(`FLEET! unresolved ${items.length} ${isoOf(t)} :: ${items.length > 1 ? `[${itemIndex(items)}] :: ` : ""}${items.map(render).join(" | ")}`);
    st.lastWakeAt = t;
    for (const it of items) st.alerted.set(it.key, t);
  }

  /** The pending wake once its window closed and the rate cap allows; else the digest when an unresolved item is due. */
  function emitDue(t, items) {
    if (t < st.lastWakeAt + coalesceMs) return;
    if (st.windowStart !== null) {
      if (t >= st.windowStart + coalesceMs) emitBatch(t, items);
    } else if (items.some(due(t))) emitDigest(t, items);
  }

  function beat(t) {
    st.beatAt = t;
    lockRec.beatAt = t;
    let r;
    try {
      r = beatServeLock(lockFile, lockRec);
    } catch {
      r = "skipped";
    }
    if (r === "lost") {
      const h = readServeLock(lockFile);
      log(t, `lock lost: ${h && !h.corrupt ? `pid ${h.pid}` : "another serve"} owns ${lockFile} now; this serve stops`);
      st.holding = false;
      st.exit = 6;
    } else if (r === "recreated") log(t, `the lock file had been deleted: re-created ${lockFile}`);
  }

  function start() {
    const t = now();
    lockRec.startedAt = t;
    lockRec.beatAt = t;
    let got;
    try {
      got = acquireServeLock(lockFile, lockRec, { now: t, isAlive });
    } catch (e) {
      out(`FLEET! watcher-error ${isoOf(t)} :: cannot write the lock ${lockFile}: ${e?.code ?? e?.message} -> fix it and start the service again`);
      return 2;
    }
    if (!got.ok) {
      const h = got.holder;
      const who = h && !h.corrupt ? ` (pid ${h.pid}, started ${isoOf(h.startedAt)}, last beat ${isoOf(h.beatAt)})` : " (lock being written; try again in 10 s)";
      out(`FLEET-REFUSED ${isoOf(t)} :: another --serve owns ${opts.eventsFile}${who}: stop it first, or look with --peek / --table --watch`);
      return 6;
    }
    st.holding = true;
    st.beatAt = t;
    if (got.tookOver) log(t, `took over the stale lock of pid ${got.tookOver.pid} (${got.tookOver.why})`);
    return 0;
  }

  function stop() {
    if (!st.holding) return;
    st.holding = false;
    try {
      releaseServeLock(lockFile, lockRec.token);
    } catch {
      // a lock left behind names a dead pid: the next serve takes it over
    }
  }

  function alive(t, workers, items) {
    if (t - st.aliveAt < aliveMs) return;
    st.aliveAt = t;
    out(`FLEET-ALIVE ${isoOf(t)} workers=${workers} unresolved=${items.length} pending=${st.pending.size}${st.scanError ? ` scan-error=${JSON.stringify(oneLine(st.scanError, 120))}` : ""}`);
  }

  function tick() {
    const t = now();
    if (st.holding && t - st.beatAt >= SERVE_BEAT_MS) beat(t);
    if (st.exit !== null) return { exit: st.exit };
    try {
      follower.poll();
      if (st.followError) log(t, "ledger readable again");
      st.followError = null;
    } catch (e) {
      if (!st.followError) log(t, `cannot read the ledger (${e?.code ?? e?.message}): records of other writers wait until it works`);
      st.followError = String(e?.code ?? e?.message ?? e);
    }
    flush(t);
    refreshJobs(t);
    const scan = scanFleet({ ...opts, jobIndex: st.jobIndex }, t, ledger);
    if (scan.error) {
      if (!st.started) {
        out(`FLEET! watcher-error ${isoOf(t)} :: ${scan.error} -> fix it and start the service again`);
        return { exit: 2 };
      }
      if (!st.scanError) {
        st.scanErrorSince = t;
        log(t, `scan failed: ${scan.error} (keeps looping)`);
      }
      st.scanError = scan.error;
      emitDue(t, unresolvedItems([], t));
      alive(t, st.rows.length, unresolvedItems([], t));
      return {};
    }
    if (st.scanError) log(t, `scan works again after ${Math.round((t - st.scanErrorSince) / 1000)} s`);
    st.scanError = null;
    st.scanErrorSince = null;
    st.rows = scan.rows;
    if (!st.started) {
      st.started = true;
      out(
        `FLEET-START ${isoOf(t)} leader=${opts.leader} pid=${process.pid} workers=${scan.rows.length} ledger=${opts.eventsFile} coalesce=${opts.coalesceSec}s realert=${opts.realertMin}m alive=${opts.aliveMin}m stale=${opts.staleMin}m+${opts.staleConfirmMin}m overlap=${opts.overlapSec}s`,
      );
    }
    refreshJobs(t);
    handleEvents(scan, t);
    refreshQuestions(t);
    trackStalls(scan.rows, t);
    refreshOverlaps(t);
    for (const r of scan.rows) {
      st.lastSeen.set(r.incarnation, { phase: r.phase, title: r.title });
      if (r.phase !== "unreadable") st.unreadable.delete(r.terminal);
      else if (!st.unreadable.has(r.terminal)) {
        st.unreadable.add(r.terminal);
        log(t, `${r.terminal} "${r.title}": ${r.why}`);
      }
    }
    const items = unresolvedItems(scan.rows, t);
    emitDue(t, items);
    const current = new Set(items.map((it) => it.key));
    for (const [k, at] of [...st.alerted]) if (!current.has(k) && t - at >= realertMs) st.alerted.delete(k);
    alive(t, scan.rows.length, items);
    return {};
  }

  return {
    start,
    tick,
    stop,
    state: st,
    lockFile,
    runFileNames: () => (st.rows.length ? new Set(st.rows.map((r) => `${r.terminal}.json`)) : null),
  };
}

/** Run --serve until killed, --timeout-min or a lost lock. Exit: 0 stopped, 1 watcher-error, 2 first scan failed, 6 lock refused or lost. */
export async function serveFleet(opts, io = {}) {
  const out = io.out ?? ((line) => process.stdout.write(`${line}\n`));
  const serve = createServe(opts, { ...io, out });
  const code = serve.start();
  if (code) return code;
  io.onStart?.(serve);
  const deadline = opts.timeoutMin == null ? Infinity : Date.now() + opts.timeoutMin * 60_000;
  try {
    for (;;) {
      const r = serve.tick();
      if (r.exit != null) return r.exit;
      if (Date.now() >= deadline) {
        out(`FLEET-STOP ${isoOf(Date.now())} :: --timeout-min ${opts.timeoutMin} reached`);
        return 0;
      }
      const t0 = Date.now();
      await nextRunChange(opts.runsDir, { fallbackMs: opts.pollMs, names: serve.runFileNames() });
      const spent = Date.now() - t0;
      if (spent < MIN_TICK_MS) await new Promise((res) => setTimeout(res, MIN_TICK_MS - spent));
    }
  } catch (e) {
    out(`FLEET! watcher-error ${isoOf(Date.now())} :: ${oneLine(e?.stack ?? e?.message ?? e, 300)} -> the fleet service stopped: start it again`);
    return 1;
  } finally {
    serve.stop();
  }
}

/** --table --watch: the read-only table redrawn every --interval-sec until killed or --timeout-min. */
export async function watchTable(opts, io = {}) {
  const write = io.write ?? ((s) => process.stdout.write(s));
  const clear = io.clear ?? Boolean(process.stdout.isTTY);
  const deadline = opts.timeoutMin == null ? Infinity : Date.now() + opts.timeoutMin * 60_000;
  const jobs = jobsCache(opts.jobsRoot);
  for (;;) {
    const t = Date.now();
    const scan = scanFleet({ ...opts, leaderJobs: jobs.snapshot(opts.leader).owned }, t);
    const result = scan.error ? { code: 2, error: scan.error, rows: [], events: [] } : { code: 0, rows: scan.rows, events: scan.events };
    const holder = liveServeHolder(serveLockFileOf(opts.eventsFile), t);
    const footer = `${isoOf(t)}  refresh ${opts.intervalSec}s  ${holder ? `--serve pid ${holder.pid} owns the ledger` : "no --serve running"}  (read-only; Ctrl+C stops)`;
    write(`${clear ? "\x1b[2J\x1b[H" : ""}${renderTable(result, opts)}\n${footer}\n`);
    if (Date.now() + opts.intervalSec * 1000 > deadline) return 0;
    await new Promise((res) => setTimeout(res, opts.intervalSec * 1000));
  }
}

// ----------------------------------------------------------------------------------------------- output

function ago(sec) {
  if (sec === null || sec === undefined) return "-";
  if (sec < 90) return `${sec}s`;
  if (sec < 5400) return `${Math.round(sec / 60)}m`;
  return `${(sec / 3600).toFixed(1)}h`;
}

export function renderTable(result, opts) {
  const lines = [];
  const head = result.error ? `LỖI: ${result.error}` : `Leader ${opts.leader}: ${result.rows.length} worker đang mở, ${result.events.length} sự kiện mới${result.timedOut ? " (hết thời gian chờ)" : ""}`;
  lines.push(head);
  for (const ev of result.events ?? []) lines.push(`  * [${ev.kind}] ${ev.message}`);
  if (result.rows?.length) {
    lines.push("", "terminal      phase            run  idle   report                    tên");
    for (const r of result.rows) {
      lines.push(
        `${r.terminal.padEnd(13)} ${String(r.phase).padEnd(16)} ${String(r.runSeq ?? "-").padEnd(4)} ${ago(r.idleSec).padEnd(6)} ${(r.report ? r.report.status ?? "?" : r.reportExpected ? "(chưa có)" : "? báo cáo không rõ").padEnd(25)} ${r.title}`,
      );
    }
  }
  const open = result.rows ? openUnclosed(result.rows) : [];
  if (open.length) lines.push("", `CÒN MỞ CHƯA ĐÓNG (${open.length}): ${open.map((o) => `${o.terminal}[${o.phase}]`).join(", ")}  -> node scripts/leader/close-worker.mjs <id>...`);
  return `${lines.join("\n")}\n`;
}

export function renderJson(result, opts, now = Date.now()) {
  const rows = result.rows ?? [];
  const open = openUnclosed(rows);
  const out = [
    {
      type: "summary",
      leader: opts.leader,
      at: now,
      exit: result.code,
      ...(result.error ? { error: result.error } : {}),
      timedOut: Boolean(result.timedOut),
      events: result.events?.length ?? 0,
      workers: rows.length,
      openUnclosed: open,
      ...(result.note ? { note: result.note } : {}),
    },
  ];
  for (const ev of result.events ?? []) out.push({ type: "event", ...ev });
  for (const r of rows) {
    out.push({
      type: "worker",
      terminal: r.terminal,
      ...(r.cli ? { cli: r.cli } : {}),
      title: r.title,
      phase: r.phase,
      state: r.state,
      ompAlive: r.ompAlive,
      runSeq: r.runSeq,
      idleSec: r.idleSec,
      lastTool: r.lastTool,
      ...(r.why ? { why: r.why } : {}),
      ...(r.ask ? { ask: r.ask } : {}),
      prompt: r.prompt,
      report: r.report ? { path: r.report.path, status: r.report.status, firstLine: r.report.firstLine, mtime: r.report.mtime } : null,
      reportExpected: r.reportExpected,
      ...(r.reportExpected ? {} : { reportUnknown: "no prompt path or named report found for this worker: pass --report <terminal>=<path>" }),
    });
  }
  return out.map((o) => JSON.stringify(o)).join("\n") + "\n";
}

// ------------------------------------------------------------------------------------------------- CLI

export function parseArgs(argv, env = process.env) {
  const dirs = defaultDirs(env);
  const opts = {
    leader: env.ANTIFAN_TERMINAL_SESSION_ID || null,
    timeoutMin: null,
    staleMin: null,
    graceSec: START_GRACE_MS / 1000,
    pollMs: FALLBACK_TICK_MS,
    configDir: dirs.configDir,
    runsDir: dirs.runsDir,
    sessionsDir: defaultSessionsDir(),
    eventsFile: null,
    inboxFile: null,
    reports: new Map(),
    once: false,
    peek: false,
    table: false,
    serve: false,
    watch: false,
    intervalSec: 5,
    coalesceSec: 60,
    realertMin: 15,
    aliveMin: 10,
    staleConfirmMin: 10,
    overlapSec: 60,
    jobsRoot: env.LEADER_JOBS_ROOT || DEFAULT_JOBS_ROOT,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      if (i + 1 >= argv.length) throw new Error(`${a} needs a value`);
      return argv[++i];
    };
    if (a === "--mine") continue;
    else if (a === "--leader") opts.leader = value();
    else if (a === "--timeout-min") opts.timeoutMin = Number(value());
    else if (a === "--stale-min") opts.staleMin = Number(value());
    else if (a === "--grace-sec") opts.graceSec = Number(value());
    else if (a === "--poll-ms") opts.pollMs = Number(value());
    else if (a === "--config-dir") opts.configDir = value();
    else if (a === "--runs-dir") opts.runsDir = value();
    else if (a === "--sessions-dir") opts.sessionsDir = value();
    else if (a === "--events-file") opts.eventsFile = value();
    else if (a === "--inbox-file") opts.inboxFile = value();
    else if (a === "--report") {
      const spec = value();
      const eq = spec.indexOf("=");
      if (eq < 1 || !TERMINAL_ID.test(spec.slice(0, eq)) || eq === spec.length - 1) throw new Error(`--report needs <terminal>=<path>: ${spec}`);
      opts.reports.set(spec.slice(0, eq), spec.slice(eq + 1));
    } else if (a === "--once") opts.once = true;
    else if (a === "--peek") opts.peek = true;
    else if (a === "--table") opts.table = true;
    else if (a === "--serve") opts.serve = true;
    else if (a === "--watch") opts.watch = true;
    else if (a === "--interval-sec") opts.intervalSec = Number(value());
    else if (a === "--coalesce-sec") opts.coalesceSec = Number(value());
    else if (a === "--realert-min") opts.realertMin = Number(value());
    else if (a === "--alive-min") opts.aliveMin = Number(value());
    else if (a === "--stale-confirm-min") opts.staleConfirmMin = Number(value());
    else if (a === "--overlap-sec") opts.overlapSec = Number(value());
    else if (a === "--jobs-root") opts.jobsRoot = value();
    else throw new Error(`unknown argument: ${a}`);
  }
  if (!opts.leader || !TERMINAL_ID.test(opts.leader)) throw new Error("--leader <terminalId> is required (env ANTIFAN_TERMINAL_SESSION_ID is not set)");
  if (opts.timeoutMin !== null && !(opts.timeoutMin > 0)) throw new Error(`--timeout-min must be > 0: ${opts.timeoutMin}`);
  // A serve confirms a stall with a second look, so it can suspect one sooner than a one-shot waiter reports it.
  opts.staleMin ??= opts.serve ? SERVE_STALE_MIN : 90;
  if (!(opts.staleMin > 0)) throw new Error(`--stale-min must be > 0: ${opts.staleMin}`);
  if (!(opts.graceSec > 0)) throw new Error(`--grace-sec must be > 0: ${opts.graceSec}`);
  if (!(opts.pollMs > 0)) throw new Error(`--poll-ms must be > 0: ${opts.pollMs}`);
  const positive = {
    "--interval-sec": opts.intervalSec,
    "--coalesce-sec": opts.coalesceSec,
    "--realert-min": opts.realertMin,
    "--alive-min": opts.aliveMin,
    "--stale-confirm-min": opts.staleConfirmMin,
    "--overlap-sec": opts.overlapSec,
  };
  for (const [flag, v] of Object.entries(positive)) if (!(v > 0)) throw new Error(`${flag} must be > 0: ${v}`);
  if (opts.serve) {
    const clash = [opts.peek && "--peek", opts.once && "--once", opts.table && "--table", opts.watch && "--watch"].filter(Boolean);
    if (clash.length) throw new Error(`--serve runs alone: drop ${clash.join(" ")} (look at a running serve with --peek or --table --watch)`);
  }
  if (opts.watch) {
    if (opts.once) throw new Error("--watch redraws until stopped: drop --once");
    opts.table = true;
  }
  if (!opts.eventsFile) opts.eventsFile = ledgerFileOf(dirs, opts.leader);
  if (!opts.inboxFile) opts.inboxFile = inboxFileOf(opts.eventsFile, opts.leader);
  return opts;
}

/** --serve as a process: a crash or a stop signal still prints its one line and frees the lock before exit. */
async function runServe(opts) {
  let serve = null;
  const exitWith = (line, code) => {
    serve?.stop();
    process.stdout.write(`${line}\n`, () => process.exit(code));
    setTimeout(() => process.exit(code), 2000).unref();
  };
  const fatal = (e) => exitWith(`FLEET! watcher-error ${isoOf(Date.now())} :: ${oneLine(e?.stack ?? e?.message ?? e, 300)} -> the fleet service stopped: start it again`, 1);
  const halt = (sig) => exitWith(`FLEET-STOP ${isoOf(Date.now())} :: ${sig}`, 0);
  const signals = ["SIGINT", "SIGTERM", ...(process.platform === "win32" ? ["SIGBREAK"] : [])];
  process.on("uncaughtException", fatal);
  process.on("unhandledRejection", fatal);
  for (const s of signals) process.on(s, halt);
  try {
    return await serveFleet(opts, { onStart: (s) => (serve = s) });
  } finally {
    process.off("uncaughtException", fatal);
    process.off("unhandledRejection", fatal);
    for (const s of signals) process.off(s, halt);
  }
}

export async function main(argv, env = process.env) {
  let opts;
  try {
    opts = parseArgs(argv, env);
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    return 2;
  }
  if (opts.serve) return runServe(opts);
  if (opts.watch) return watchTable(opts);
  const result = await watchFleet(opts);
  process.stdout.write(opts.table ? renderTable(result, opts) : renderJson(result, opts));
  return result.code;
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
