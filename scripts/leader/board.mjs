// board.mjs - one-screen "what needs me" view over the Leader job ledger.
// Read-only: it only reads <jobsRoot>/*/job.json and (optionally) <runsDir>/<terminal>.json.
// Importable ESM, no side effects at load, no dependency on leader-job.mjs.

import fs from "node:fs";
import path from "node:path";

import { inferSlug, readAgyProgressLog } from "./agy-liveness.mjs";
import { headlessJobProgress, isHeadlessRound, judgeHeadlessRound } from "./headless-dispatch.mjs";
import { reportHeadOf } from "./report-head.mjs";
import { formatGateSummary, pendingGatesOf } from "./job-gates.mjs";
import { scanLeaderJobs } from "./job-ready.mjs";
import { boardStatus } from "./autonomy-run.mjs";

const HOUR_MS = 3600 * 1000;
const MAX_LINES = 40;

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function readRun(runsDir, terminal) {
  if (!runsDir || typeof terminal !== "string" || !/^[A-Za-z0-9._-]+$/.test(terminal)) return null;
  return readJson(path.join(runsDir, `${terminal}.json`));
}

/** Line 1 of a report as `STATUS: <word>`: only the word, and only when the file is newer than the round's dispatch. */
const reportStatusOf = (round) => reportHeadOf(round)?.status ?? null;

/** Manual overrides the Leader recorded over a failed or missing check: [{round, kind, reason, verifySheetStatus}]. */
export function overridesOf(job) {
  const out = [];
  for (const r of Array.isArray(job?.rounds) ? job.rounds : []) {
    for (const [kind, v] of Object.entries(r?.verification ?? {})) {
      if (typeof v?.override?.reason === "string") out.push({ round: r.n, kind, reason: v.override.reason, verifySheetStatus: v.override.verifySheetStatus ?? null });
    }
  }
  return out;
}

/** " [OVERRIDE sheet r1: <reason>]" for a job with a manual override, else "": the owner must see it next to the verdict. */
export const overrideSuffix = (job) => {
  const o = overridesOf(job);
  return o.length ? ` [OVERRIDE ${o.map((x) => `${x.kind} r${x.round}: ${x.reason}`).join("; ")}]` : "";
};

/**
 * How far along a job is: its latest round, the worker's run file (silence, last tool) and the first line of the
 * round's report. Every field is null when its source is missing or half-written; it never throws.
 */
export function jobProgress(job, runsDir, now = Date.now(), jobDir = null) {
  const rounds = Array.isArray(job?.rounds) ? job.rounds : [];
  const last = rounds.at(-1) ?? null;
  if (isHeadlessRound(last)) return headlessJobProgress(job, last, now);
  const terminal = typeof last?.worker?.terminal === "string" ? last.worker.terminal : null;
  const run = last ? readRun(runsDir, terminal) : null;
  const usable = run !== null && typeof run === "object" && !run.unreadable;
  const isAgy = last?.worker?.cli === "agy";
  let agyProgress = null;
  if (isAgy) {
    const resolvedDir = jobDir || (typeof last?.reportPath === "string" && last.reportPath ? path.dirname(last.reportPath) : null);
    const pl = readAgyProgressLog(resolvedDir, inferSlug(job, last));
    if (pl.lastLine) agyProgress = { progressLastLine: pl.lastLine, progressAt: pl.mtimeMs };
  }
  return {
    round: typeof last?.n === "number" ? last.n : null,
    kind: typeof last?.kind === "string" ? last.kind : null,
    roundsUsed: rounds.filter((r) => (r?.kind === "work" || r?.kind === "followup") && !r.deadAt).length,
    worker: terminal,
    runState: usable && typeof run.state === "string" ? run.state : null,
    silentMin: usable && Number.isFinite(run.lastEventAt) ? Math.max(0, Math.floor((now - run.lastEventAt) / 60_000)) : null,
    lastTool: usable && typeof run.lastTool === "string" ? run.lastTool : null,
    workerAlive: usable ? run.state !== "ended" : null,
    reportStatus: last ? reportStatusOf(last) : null,
    ...(agyProgress ?? {}),
  };
}

function readLatestQueueTerminalEvent(dir) {
  if (!dir) return null;
  const evFile = path.join(dir, "queue-events.jsonl");
  try {
    if (!fs.existsSync(evFile)) return null;
    const lines = fs.readFileSync(evFile, "utf8").split(/\r?\n/).filter((l) => l.trim().startsWith("{"));
    let latestTerminal = null;
    let latestAny = null;
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const rec = JSON.parse(lines[i]);
        if (!rec || typeof rec !== "object" || typeof rec.event !== "string") continue;
        if (!latestAny) latestAny = rec;
        if (rec.event === "failed" || rec.event === "expired" || rec.event === "spawned" || rec.event === "cancelled") {
          latestTerminal = rec;
          break;
        }
      } catch {}
    }
    return { latestAny, latestTerminal };
  } catch {
    return null;
  }
}

function readActiveSpawnError(dir, job) {
  const state = typeof job?.state === "string" ? job.state : "open";
  if (state !== "open") return null;
  const events = readLatestQueueTerminalEvent(dir);
  if (job?.spawnError && typeof job.spawnError === "object") {
    const e = job.spawnError;
    const errAt = Number.isFinite(e.at) ? Number(e.at) : null;
    const term = events?.latestTerminal;
    if (term && (term.event === "spawned" || term.event === "cancelled")) {
      const termAt = Number.isFinite(term.at) ? Number(term.at) : null;
      if (errAt === null || termAt === null || termAt >= errAt) return null;
    }
    return {
      event: typeof e.event === "string" ? e.event : "failed",
      at: errAt,
      ticketId: typeof e.ticketId === "string" ? e.ticketId : null,
      source: typeof e.source === "string" ? e.source : null,
      kind: typeof e.kind === "string" ? e.kind : null,
      error: typeof e.error === "string" && e.error.trim() ? e.error.trim() : "queued spawn failed",
      waitedMs: Number.isFinite(e.waitedMs) ? e.waitedMs : null,
    };
  }
  if (!dir || (Array.isArray(job?.rounds) && job.rounds.length > 0)) return null;
  const rec = events?.latestAny;
  if (rec && (rec.event === "failed" || rec.event === "expired")) {
    return {
      event: rec.event,
      at: Number.isFinite(rec.at) ? rec.at : null,
      ticketId: typeof rec.ticketId === "string" ? rec.ticketId : null,
      source: typeof rec.source === "string" ? rec.source : null,
      kind: typeof rec.kind === "string" ? rec.kind : null,
      error:
        typeof rec.error === "string" && rec.error.trim()
          ? rec.error.trim()
          : rec.event === "expired"
            ? "queued spawn expired"
            : "queued spawn failed",
      waitedMs: Number.isFinite(rec.waitedMs) ? rec.waitedMs : null,
    };
  }
  return null;
}

function blockingText(job, last, spawnError = null) {
  switch (job.state) {
    case "open":
      if (spawnError) {
        return `spawn queue ${spawnError.event} (${spawnError.ticketId ?? "?"}): ${spawnError.error} — inspect/re-dispatch`;
      }
      return "no round dispatched yet";
    case "dispatched":
      if (isHeadlessRound(last)) return `worker ${last?.worker?.terminal ?? "?"} (headless ${last?.worker?.cli ?? "omp"}) running round ${last?.n ?? "?"}`;
      return `worker ${last?.worker?.terminal ?? "?"}${last?.worker?.cli === "agy" ? " (agy)" : ""} running round ${last?.n ?? "?"}`;
    case "settled":
      return "worker idle: validate-report";
    case "reported":
      return "independent verification pending";
    case "worker_dead":
      return `worker ${last?.worker?.terminal ?? "?"} died in round ${last?.n ?? "?"}: dispatch a new round to a fresh worker${job.subject?.kind === "adhoc" ? " (or close --force once the user says the work stops)" : ""}`;
    case "needs_input":
      return "worker asks (NEEDS_INPUT): decide it yourself unless it touches a stop condition (leader-discipline.md section 4b: then ask the owner with a stop: <class> line), then answer --job DIR --text \"<the answer>\" [--choice \"<option>\"]";
    case "verified":
      return "verified; waiting for the user's approval";
    case "user-approved":
      if (last?.kind === "close" && last.deadAt) return `close round ${last.n} died: dispatch --kind close again to a fresh worker (approval stands)`;
      if (last?.kind === "close" && last.settledAt && !last.report?.valid) return `close round ${last.n} finished: validate-report`;
      return job.closeVerifiedAt ? "ready to close" : "dispatch the close round";
    case "closed":
      return "closed";
    default:
      return "";
  }
}

// Lower rank = listed first.
function rankOf(row) {
  if (row.state === "needs_input") return 0;
  if (row.pendingGates?.length) return 0;
  if (row.reportStatus === "NEEDS_INPUT") return 1;
  if (row.state === "worker_dead" || row.finishedUnseen || row.headlessDead || row.spawnError) return 1;
  if (row.state === "verified" || row.state === "user-approved") return 2;
  if (row.stale) return 3;
  return 4;
}

/**
 * @param {{jobsRoot:string, runsDir?:string, leader?:string|null, now?:number, staleHours?:number, includeClosed?:boolean}} opts
 * `leader` omitted or null lists every Leader's jobs in one pass (one listing, one job.json read each); each row then also
 * carries `leader`, its Leader terminal id (null when the job has none). Rows are sorted as for one Leader: needs-user first.
 * @returns {{at:number, rows:object[], needsMe:string[], text:string}}
 */
export function buildBoard({ jobsRoot, runsDir, leader, now = Date.now(), staleHours = 24, includeClosed = false, entries = scanLeaderJobs({ jobsRoot, leader }) } = {}) {
  const rows = [];
  for (const { dir, job } of entries) {
    const state = typeof job.state === "string" ? job.state : "open";
    if (state === "closed" && !includeClosed) continue;
    const last = job.rounds.at(-1);
    const touched = [job.updatedAt, job.createdAt].find((v) => typeof v === "number" && Number.isFinite(v)) ?? now;
    const ageHours = Math.max(0, Math.round(((now - touched) / HOUR_MS) * 10) / 10);
    const stale = state !== "closed" && now - touched >= staleHours * HOUR_MS;
    // A dispatched round whose worker already finished: nothing has run wait-any since. An OMP worker shows it as an idle
    // run after the dispatch; an Agy worker writes no run file, so its fresh report (STATUS other than NEEDS_INPUT) shows it.
    const isAgy = last?.worker?.cli === "agy";
    let finishedUnseen = false;
    let agyDoneStatus = null;
    let headlessDeadWhy = null;
    const lastHeadless = isHeadlessRound(last);
    if (state === "dispatched" && last && !last.settledAt && !last.deadAt) {
      if (lastHeadless) {
        const v = judgeHeadlessRound(last, { now });
        if (v.kind === "settled") finishedUnseen = true;
        else if (v.kind === "dead") headlessDeadWhy = v.why;
      } else if (isAgy) {
        const head = reportHeadOf(last);
        if (head && head.status.toUpperCase() !== "NEEDS_INPUT") agyDoneStatus = head.status;
        finishedUnseen = agyDoneStatus !== null;
      } else {
        const run = readRun(runsDir, last.worker?.terminal);
        finishedUnseen = !!run && (run.state === "idle" || run.state === "ended") && typeof run.runSeq === "number" && run.runSeq > (last.preRunSeq ?? 0);
      }
    }
    const deadRound = [...job.rounds].reverse().find((r) => r.deadAt || r.deadWhy);
    const deadWhy = headlessDeadWhy ?? deadRound?.deadWhy ?? null;
    const progress = jobProgress(job, runsDir, now, dir);
    const pendingGates = state === "closed" ? [] : pendingGatesOf(job);
    const spawnError = readActiveSpawnError(dir, job);
    const baseBlocking =
      (finishedUnseen && lastHeadless
        ? `worker ${last.worker?.terminal} (headless ${progress.cli ?? "omp"}) FINISHED round ${last.n}: run wait or validate-report`
        : agyDoneStatus !== null
          ? `worker ${last.worker?.terminal} (agy) FINISHED round ${last.n} (report STATUS: ${agyDoneStatus}): run validate-report`
          : finishedUnseen
            ? `worker ${last.worker?.terminal} FINISHED round ${last.n} (idle): run wait-any`
            : headlessDeadWhy
              ? `worker ${last.worker?.terminal} (headless ${progress.cli ?? "omp"}) FAILED/DIED in round ${last.n} (${headlessDeadWhy}): inspect and dispatch a new round`
              : blockingText(job, last, spawnError)) + overrideSuffix(job);
    // A pilot job has no worker: its row is the case verdict (read-only), kept apart from the administrative state.
    const pilot = job.autonomy?.mode === "pilot" ? boardStatus(job) : null;
    const blocking = pilot
      ? `pilot ${pilot.verdict} (${pilot.reasonCode}), scope internal-only`
      : pendingGates.length ? `${formatGateSummary(pendingGates)} | ${baseBlocking}` : baseBlocking;
    const needsMe = pilot ? pilot.needsMe : ["needs_input", "worker_dead", "verified", "user-approved"].includes(state) || finishedUnseen || Boolean(headlessDeadWhy) || Boolean(spawnError) || stale || (state !== "closed" && progress.reportStatus === "NEEDS_INPUT") || pendingGates.length > 0;
    rows.push({
      job: job.job ?? path.basename(dir),
      ...(leader ? {} : { leader: typeof job.leader?.terminal === "string" ? job.leader.terminal : null }),
      state,
      ageHours,
      rounds: job.rounds.length,
      ...progress,
      ...(isAgy ? { cli: "agy" } : {}),
      blocking,
      needsMe,
      stale,
      deadWhy,
      finishedUnseen,
      ...(pendingGates.length ? { pendingGates } : {}),
      ...(spawnError ? { spawnError } : {}),
      headlessDead: Boolean(headlessDeadWhy),
      ...(pilot ? { autonomy: { mode: "pilot", verdict: pilot.verdict, reasonCode: pilot.reasonCode, scope: "internal-only" } } : {}),
    });
  }
  rows.sort((a, b) => rankOf(a) - rankOf(b) || b.ageHours - a.ageHours || (a.job < b.job ? -1 : 1));
  const needsMe = rows.filter((r) => r.needsMe).map((r) => r.job);
  const outRows = rows.map(({ finishedUnseen, headlessDead, ...r }) => r);
  const pendingGates = outRows.flatMap((r) => (r.pendingGates ?? []).map((g) => ({ job: r.job, id: g.id, title: g.title, blocks: g.blocks, createdAt: g.createdAt })));

  const lines = [`Leader board (${rows.length} job${rows.length === 1 ? "" : "s"}, ${needsMe.length} need you)`];
  const room = MAX_LINES - 2;
  rows.slice(0, room).forEach((r) => {
    const flag = r.needsMe ? "!" : " ";
    const dead = r.deadWhy && r.state === "worker_dead" ? ` [${r.deadWhy}]` : "";
    const stale = r.stale ? " STALE" : "";
    const where = r.round !== null ? `r${r.round}/${r.kind ?? "?"}` : `r${r.rounds}`;
    const silent = r.silentMin !== null ? ` | silent ${r.silentMin}m` : "";
    const rep = r.reportStatus ? ` | STATUS: ${r.reportStatus}` : "";
    const prog = r.progressLastLine ? ` | progress: ${r.progressLastLine}` : "";
    lines.push(`${flag} ${r.job} | ${r.state}${stale} | ${r.ageHours}h | ${where}${silent}${rep}${prog} | ${r.blocking}${dead}`.slice(0, 260));
  });
  if (rows.length > room) lines.push(`... ${rows.length - room} more not shown`);
  if (!rows.length) lines.push("(no open jobs)");
  return { at: now, rows: outRows, needsMe, pendingGates, text: lines.join("\n") };
}

/** Format pending durable spawn-queue tickets as concise board lines for `needs-me --text`. */
export function formatSpawnQueueLines(queueSnap) {
  const pending = Array.isArray(queueSnap?.pending) ? queueSnap.pending : [];
  if (!pending.length) return [];
  const lines = [`Spawn queue (${pending.length} pending, inFlightReserved=${queueSnap.inFlightReservedMb ?? 0}MB):`];
  for (const t of pending.slice(0, 10)) {
    const who = t.jobName || t.label || t.source || "spawn";
    const why = Array.isArray(t.reasons) && t.reasons.length ? t.reasons.join("; ") : "waiting for host RAM";
    const waited = Number.isFinite(t.waitedSec) ? `${t.waitedSec}s` : "0s";
    lines.push(`  #${t.position ?? "?"} ${t.ticketId} [${t.kind}/${t.source}] ${who} | waited ${waited} | ${why}`.slice(0, 260));
  }
  if (pending.length > 10) lines.push(`  ... ${pending.length - 10} more queued`);
  return lines;
}
