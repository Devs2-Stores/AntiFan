// worker-questions.mjs - Leader-side mid-round worker questions (<job>/questions/q-<n>.json -> q-<n>.answer.json).
// Pure Node ESM, no side effects at load, no dependency on leader-job.mjs.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const JOB_SCHEMA = "leader-job/1";
const QUESTIONS_DIR = "questions";
const QUESTION_FILE_RE = /^q-(\d+)\.json$/;
const MAX_BOARD_LINES = 40;
const COALESCE_MS = 100;

export const EXIT_QUESTION = 10;
export const QUESTION_ID_RE = /^q-(\d+)$/;

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const fwd = (p) => String(p).replace(/\\/g, "/");

function clipText(value, max = 90) {
  const s = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  return s.length > max ? `${s.slice(0, max - 3)}...` : s;
}

function readJsonSafe(file) {
  try {
    let text = fs.readFileSync(file, "utf8");
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    const parsed = JSON.parse(text);
    return isObj(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function toEpochMs(askedAt) {
  if (typeof askedAt === "number" && Number.isFinite(askedAt)) return askedAt;
  if (typeof askedAt === "string" && askedAt.trim()) {
    const ms = Date.parse(askedAt);
    if (Number.isFinite(ms)) return ms;
  }
  return Infinity;
}

function questionNumOf(id) {
  const m = QUESTION_ID_RE.exec(String(id ?? ""));
  return m ? Number(m[1]) : Number.MAX_SAFE_INTEGER;
}

export function validateQuestionId(id) {
  if (typeof id !== "string" || !QUESTION_ID_RE.test(id)) {
    return { ok: false, error: `invalid question id ${JSON.stringify(id)}: expected q-<n> (for example q-1)` };
  }
  const m = QUESTION_ID_RE.exec(id);
  return { ok: true, id, num: Number(m[1]) };
}

export const questionsDirOf = (jobDir) => path.join(jobDir, QUESTIONS_DIR);
export const questionPathOf = (jobDir, id) => path.join(jobDir, QUESTIONS_DIR, `${id}.json`);
export const answerPathOf = (jobDir, id) => path.join(jobDir, QUESTIONS_DIR, `${id}.answer.json`);

/** Read and normalize one question file `<job>/questions/q-<n>.json`. */
export function readQuestionFile(jobDir, id) {
  const chk = validateQuestionId(id);
  if (!chk.ok) return { ok: false, code: "INVALID", error: chk.error };
  const qPath = questionPathOf(jobDir, chk.id);
  const aPath = answerPathOf(jobDir, chk.id);
  let raw;
  try {
    raw = fs.readFileSync(qPath, "utf8");
  } catch (e) {
    if (e?.code === "ENOENT") return { ok: false, code: "ENOENT", error: `question ${chk.id} does not exist (${fwd(qPath)})` };
    return { ok: false, code: "INVALID", error: `cannot read question ${chk.id} (${fwd(qPath)}): ${e.message}` };
  }
  let parsed;
  try {
    const clean = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
    parsed = JSON.parse(clean);
  } catch (e) {
    return { ok: false, code: "INVALID", error: `question ${chk.id} is not valid JSON (${fwd(qPath)}): ${e.message}` };
  }
  if (!isObj(parsed)) {
    return { ok: false, code: "INVALID", error: `question ${chk.id} must be a JSON object (${fwd(qPath)})` };
  }
  const question = {
    id: typeof parsed.id === "string" && parsed.id.trim() ? parsed.id.trim() : chk.id,
    round: parsed.round ?? null,
    worker: typeof parsed.worker === "string" ? parsed.worker : null,
    text: typeof parsed.text === "string" ? parsed.text : "",
    ...(Array.isArray(parsed.options) ? { options: parsed.options } : {}),
    askedAt: parsed.askedAt ?? null,
  };
  return { ok: true, question, questionPath: qPath, answerPath: aPath };
}

/** List unanswered questions in one job directory, sorted by numeric question id ascending. */
export function listPendingQuestions(jobDir, meta = {}) {
  const qDir = questionsDirOf(jobDir);
  let names;
  try {
    names = fs.readdirSync(qDir);
  } catch {
    return [];
  }
  const items = [];
  for (const name of names) {
    const m = QUESTION_FILE_RE.exec(name);
    if (!m) continue;
    const id = `q-${m[1]}`;
    const qPath = path.join(qDir, name);
    const aPath = answerPathOf(jobDir, id);
    if (fs.existsSync(aPath)) continue;
    const parsed = readJsonSafe(qPath);
    if (!parsed) continue;
    items.push({
      num: Number(m[1]),
      entry: {
        ...(meta.job ? { job: meta.job } : {}),
        ...(meta.jobDir ? { jobDir: fwd(meta.jobDir) } : {}),
        id,
        round: parsed.round ?? null,
        worker: typeof parsed.worker === "string" ? parsed.worker : null,
        text: typeof parsed.text === "string" ? parsed.text : "",
        ...(Array.isArray(parsed.options) ? { options: parsed.options } : {}),
        askedAt: parsed.askedAt ?? null,
        questionPath: fwd(qPath),
        answerPath: fwd(aPath),
      },
    });
  }
  items.sort((a, b) => a.num - b.num);
  return items.map((x) => x.entry);
}

/** Collect unanswered questions across jobs, ordered earliest-asked first (tie-broken by job, then numeric id). */
export function collectPendingQuestions(jobs) {
  const out = [];
  for (const { dir, job } of Array.isArray(jobs) ? jobs : []) {
    out.push(...listPendingQuestions(dir, { job: job?.job ?? path.basename(dir), jobDir: dir }));
  }
  out.sort((a, b) => {
    const ta = toEpochMs(a.askedAt);
    const tb = toEpochMs(b.askedAt);
    if (ta !== tb) return ta - tb;
    const ja = String(a.job ?? "");
    const jb = String(b.job ?? "");
    if (ja !== jb) return ja < jb ? -1 : 1;
    return questionNumOf(a.id) - questionNumOf(b.id);
  });
  return out;
}

/** Validate `--choice` against `question.options` when options exist; reject any choice when options are absent. */
export function validateReplyChoice(question, rawChoice) {
  if (rawChoice === undefined) return { ok: true, choice: null };
  const choice = String(rawChoice).trim();
  const options = Array.isArray(question?.options) ? question.options.filter((x) => typeof x === "string") : [];
  if (!options.length) {
    return {
      ok: false,
      error: `question ${question?.id ?? "?"} lists no options: omit --choice and put the decision in --text`,
    };
  }
  if (!choice || !options.includes(choice)) {
    const listed = options.map((o) => JSON.stringify(o)).join(", ");
    return {
      ok: false,
      error: `--choice ${JSON.stringify(choice)} is not one of the options the worker listed (${listed}): quote one of them verbatim, or leave --choice out and put the decision in --text`,
    };
  }
  return { ok: true, choice };
}

/** Atomically write `<job>/questions/q-<n>.answer.json`; refuses if the answer file already exists. */
export function writeAnswerAtomic(jobDir, id, answer) {
  const qDir = questionsDirOf(jobDir);
  const answerPath = answerPathOf(jobDir, id);
  if (fs.existsSync(answerPath)) {
    return { ok: false, alreadyAnswered: true, existing: readJsonSafe(answerPath), answerPath };
  }
  fs.mkdirSync(qDir, { recursive: true });
  const tmp = path.join(qDir, `.${id}.answer.json.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`);
  fs.writeFileSync(tmp, `${JSON.stringify(answer, null, 2)}\n`);
  if (fs.existsSync(answerPath)) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {}
    return { ok: false, alreadyAnswered: true, existing: readJsonSafe(answerPath), answerPath };
  }
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(tmp, answerPath);
      return { ok: true, answerPath, answer };
    } catch (e) {
      if (attempt >= 8 || !["EPERM", "EBUSY", "EACCES"].includes(e.code)) {
        try {
          fs.rmSync(tmp, { force: true });
        } catch {}
        throw e;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (attempt + 1));
    }
  }
}

/** Build the JSON event emitted by `wait` when an unanswered mid-round question exists. */
export function formatQuestionEvent(job, jobDir, pendingQs, cliDir) {
  const first = pendingQs[0];
  const cli = fwd(path.join(cliDir, "leader-job.mjs"));
  const optFlag = Array.isArray(first?.options) && first.options.length ? ' [--choice "<option>"]' : "";
  return {
    cmd: "wait",
    event: "question",
    job: job.job,
    jobDir: fwd(jobDir),
    id: first.id,
    round: first.round,
    worker: first.worker,
    question: first,
    pendingCount: pendingQs.length,
    pendingIds: pendingQs.map((q) => q.id),
    note: `worker asked ${first.id} mid-round; reply with: node ${cli} reply --job ${fwd(jobDir)} --id ${first.id} --text "<answer>"${optFlag}, then run wait again`,
  };
}

/** Wait for a run-file/job change or a new `<job>/questions/q-<n>.json` file, whichever comes first. */
export function nextWaitWake(jobDir, runsDir, { fallbackMs = 2_000, names = null, agyOnly = false } = {}) {
  return new Promise((resolve) => {
    const watchers = [];
    let coalesce = null;
    let tick = null;
    let done = false;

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

    const schedule = () => {
      if (done) return;
      clearTimeout(coalesce);
      coalesce = setTimeout(finish, COALESCE_MS);
    };

    const watchDir = (dir, filter) => {
      try {
        const w = fs.watch(dir, (_event, filename) => {
          if (filter && filename && !filter(String(filename))) return;
          schedule();
        });
        w.on("error", finish);
        watchers.push(w);
      } catch {}
    };

    tick = setTimeout(finish, fallbackMs);

    if (agyOnly) {
      watchDir(jobDir, null);
      if (runsDir) {
        watchDir(runsDir, names ? (f) => names.has(f) : (f) => f.endsWith(".agy.json"));
      }
    } else {
      watchDir(runsDir, names ? (f) => names.has(f) : null);
    }

    const qDir = questionsDirOf(jobDir);
    if (fs.existsSync(qDir)) {
      watchDir(qDir, (f) => QUESTION_FILE_RE.test(f));
    } else if (!agyOnly) {
      watchDir(jobDir, (f) => f === QUESTIONS_DIR);
    }
  });
}

function readJobsMap(jobsRoot, { leader = null, includeClosed = false } = {}) {
  const jobs = [];
  let names = [];
  try {
    names = fs.readdirSync(jobsRoot).sort();
  } catch {}
  for (const name of names) {
    const dir = path.join(jobsRoot, name);
    const job = readJsonSafe(path.join(dir, "job.json"));
    if (!job || job.schema !== JOB_SCHEMA || !Array.isArray(job.rounds)) continue;
    if (leader && job.leader?.terminal !== leader) continue;
    const state = typeof job.state === "string" ? job.state : "open";
    if (state === "closed" && !includeClosed) continue;
    jobs.push({ dir, job });
  }
  return jobs;
}

function formatBoardRowLine(r) {
  const flag = r.needsMe ? "!" : " ";
  const dead = r.deadWhy && r.state === "worker_dead" ? ` [${r.deadWhy}]` : "";
  const stale = r.stale ? " STALE" : "";
  const groupTag = r.depGroup ? ` [${r.depGroup}]` : "";
  const where = r.round !== null ? `r${r.round}/${r.kind ?? "?"}` : `r${r.rounds}`;
  const silent = r.silentMin !== null ? ` | silent ${r.silentMin}m` : "";
  const rep = r.reportStatus ? ` | STATUS: ${r.reportStatus}` : "";
  return `${flag} ${r.job} | ${r.state}${groupTag}${stale} | ${r.ageHours}h | ${where}${silent}${rep} | ${r.blocking}${dead}`.slice(0, 220);
}

/**
 * Enrich `buildBoard()` output with unanswered mid-round questions (read-only), placing waiting questions
 * at the top of both `rows` and `text` while keeping `text` <= 40 lines.
 */
export function applyQuestionsToBoard(board, { jobsRoot, leader = null, includeClosed = false } = {}) {
  const jobs = readJobsMap(jobsRoot, { leader, includeClosed });
  const pendingByJob = new Map();
  for (const { dir, job } of jobs) {
    const qs = listPendingQuestions(dir, { job: job.job ?? path.basename(dir), jobDir: dir });
    if (qs.length) pendingByJob.set(job.job ?? path.basename(dir), qs);
  }
  const allQuestions = collectPendingQuestions(jobs);
  if (!allQuestions.length) return { ...board, questions: [] };

  const enrichedRows = board.rows.map((row) => {
    const qs = pendingByJob.get(row.job);
    if (!qs?.length) return { ...row };
    const first = qs[0];
    const extra = qs.length > 1 ? ` (+${qs.length - 1})` : "";
    const qHint = `QUESTION ${first.id}${extra}: ${clipText(first.text, 80)} — reply --id ${first.id}`;
    return {
      ...row,
      needsMe: true,
      pendingQuestions: qs,
      blocking: row.blocking ? `${qHint} | ${row.blocking}` : qHint,
    };
  });

  const withQ = enrichedRows
    .filter((r) => r.pendingQuestions?.length)
    .sort((a, b) => {
      const ta = toEpochMs(a.pendingQuestions[0]?.askedAt);
      const tb = toEpochMs(b.pendingQuestions[0]?.askedAt);
      if (ta !== tb) return ta - tb;
      return a.job < b.job ? -1 : a.job > b.job ? 1 : 0;
    });
  const withoutQ = enrichedRows.filter((r) => !r.pendingQuestions?.length);
  const rows = [...withQ, ...withoutQ];
  const needsMe = rows.filter((r) => r.needsMe).map((r) => r.job);

  const qCountLabel = `${allQuestions.length} question${allQuestions.length === 1 ? "" : "s"} waiting`;
  const lines = [`Leader board (${rows.length} job${rows.length === 1 ? "" : "s"}, ${needsMe.length} need you, ${qCountLabel})`];

  const maxQuestionLines = Math.min(allQuestions.length, 15);
  const showMoreQs = allQuestions.length > maxQuestionLines;
  const shownQs = showMoreQs ? maxQuestionLines - 1 : maxQuestionLines;
  for (const q of allQuestions.slice(0, shownQs)) {
    const roundTag = q.round !== null ? ` r${q.round}` : "";
    const workerTag = q.worker ? ` [${q.worker}]` : "";
    const optsTag = Array.isArray(q.options) && q.options.length ? ` | options: ${q.options.map((o) => JSON.stringify(o)).join(", ")}` : "";
    lines.push(`? ${q.job} ${q.id}${roundTag}${workerTag}: ${clipText(q.text, 90)}${optsTag}`.slice(0, 220));
  }
  if (showMoreQs) {
    lines.push(`... ${allQuestions.length - shownQs} more question(s) waiting`);
  }

  const remaining = Math.max(0, MAX_BOARD_LINES - lines.length);
  if (rows.length <= remaining) {
    for (const r of rows) lines.push(formatBoardRowLine(r));
  } else if (remaining >= 2) {
    const room = remaining - 1;
    for (const r of rows.slice(0, room)) lines.push(formatBoardRowLine(r));
    lines.push(`... ${rows.length - room} more not shown`);
  } else if (remaining === 1 && rows.length > 0) {
    lines.push(`... ${rows.length} more not shown`);
  }

  if (!rows.length) lines.push("(no open jobs)");
  return { ...board, rows, needsMe, questions: allQuestions, text: lines.join("\n") };
}
