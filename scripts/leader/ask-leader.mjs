#!/usr/bin/env node
// ask-leader.mjs - worker-side mid-round question channel.
// Writes <job>/questions/q-<n>.json atomically, waits via fs.watch + fallback tick for
// <job>/questions/q-<n>.answer.json, prints the answer as one JSON line to stdout (exit 0),
// or exits 3 on timeout. Never writes to job.json.

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { FALLBACK_TICK_MS, nextRunChange } from "./event-wait.mjs";

export const EXIT = { OK: 0, USAGE: 2, TIMEOUT: 3 };

const DEFAULT_JOBS_ROOT = "E:/Work/scratch/leader";
const JOB_SCHEMA = "leader-job/1";
const WORKER_RE = /^[A-Za-z0-9._-]+$/;
const QUESTION_FILE_RE = /^q-(\d+)(?:\.answer)?\.json$/;
const MAX_ALLOC_ATTEMPTS = 1000;
const RENAME_RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const ANSWER_RETRY_CODES = new Set(["ENOENT", "EBUSY", "EPERM", "EACCES"]);

const HELP = `ask-leader.mjs - worker-side mid-round question channel

Usage:
  node scripts/leader/ask-leader.mjs --job DIR --text "..." [--option A --option B] [--timeout-min N]
       [--round N] [--worker TERMINAL] [--poll-ms N]

Options:
  --job DIR          Job directory (or folder name under LEADER_JOBS_ROOT) containing job.json
  --text TEXT        Question text for the Leader (required, non-empty)
  --option VALUE     Suggested option (repeatable, optional)
  --timeout-min N    Minutes to wait before timing out (optional; finite number > 0)
  --poll-ms N        Fallback tick interval in ms (default: ${FALLBACK_TICK_MS})
  --round N          Override round number (positive integer >= 1)
  --worker TERMINAL  Override worker terminal ID
  -h, --help         Show this help message

Exit codes:
  0  Answer received (one JSON line printed to stdout)
  2  Usage, validation, or job.json I/O error
  3  Timed out waiting for answer (--timeout-min elapsed)
`;

export class UsageError extends Error {}

const fwd = (p) => String(p).replace(/\\/g, "/");

export function parseAskArgv(argv) {
  let help = false;
  let job = null;
  let text = null;
  const options = [];
  let timeoutMin = null;
  let pollMs = FALLBACK_TICK_MS;
  let round = null;
  let worker = null;

  const takeValue = (name, inline, index) => {
    if (inline !== undefined) return { value: inline, nextIndex: index };
    const next = argv[index + 1];
    if (next === undefined) throw new UsageError(`--${name} needs a value`);
    return { value: next, nextIndex: index + 1 };
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      help = true;
      continue;
    }
    if (!arg.startsWith("--")) {
      throw new UsageError(`unexpected argument ${JSON.stringify(arg)}`);
    }
    const eq = arg.indexOf("=");
    const name = eq < 0 ? arg.slice(2) : arg.slice(2, eq);
    const inline = eq < 0 ? undefined : arg.slice(eq + 1);

    if (name === "job") {
      const { value, nextIndex } = takeValue(name, inline, i);
      i = nextIndex;
      if (!value.trim()) throw new UsageError("--job must be non-empty");
      job = value;
    } else if (name === "text") {
      const { value, nextIndex } = takeValue(name, inline, i);
      i = nextIndex;
      const trimmed = value.trim();
      if (!trimmed) throw new UsageError("--text must be non-empty");
      text = trimmed;
    } else if (name === "option") {
      const { value, nextIndex } = takeValue(name, inline, i);
      i = nextIndex;
      const trimmed = value.trim();
      if (!trimmed) throw new UsageError("--option must be non-empty");
      options.push(trimmed);
    } else if (name === "timeout-min") {
      const { value, nextIndex } = takeValue(name, inline, i);
      i = nextIndex;
      const n = Number(value);
      if (!Number.isFinite(n) || n <= 0) throw new UsageError(`--timeout-min must be a finite number > 0: ${value}`);
      timeoutMin = n;
    } else if (name === "poll-ms") {
      const { value, nextIndex } = takeValue(name, inline, i);
      i = nextIndex;
      const n = Number(value);
      if (!Number.isFinite(n) || n <= 0) throw new UsageError(`--poll-ms must be a finite number > 0: ${value}`);
      pollMs = n;
    } else if (name === "round") {
      const { value, nextIndex } = takeValue(name, inline, i);
      i = nextIndex;
      const n = Number(value);
      if (!Number.isInteger(n) || n < 1) throw new UsageError(`--round must be an integer >= 1: ${value}`);
      round = n;
    } else if (name === "worker") {
      const { value, nextIndex } = takeValue(name, inline, i);
      i = nextIndex;
      const trimmed = value.trim();
      if (!WORKER_RE.test(trimmed)) throw new UsageError(`--worker ${JSON.stringify(value)} is not a valid terminal id`);
      worker = trimmed;
    } else {
      throw new UsageError(`unknown flag --${name}`);
    }
  }

  if (help) return { help: true };
  if (job === null) throw new UsageError("missing required --job DIR");
  if (text === null) throw new UsageError("missing required --text TEXT");

  return { help: false, job, text, options, timeoutMin, pollMs, round, worker };
}

export function resolveJobDir(arg, env = process.env) {
  if (typeof arg !== "string" || !arg.trim()) throw new UsageError("missing required --job DIR");
  const candidates = path.isAbsolute(arg)
    ? [arg]
    : [path.resolve(arg), path.join(env.LEADER_JOBS_ROOT || DEFAULT_JOBS_ROOT, arg)];

  for (const dir of candidates) {
    const jobFile = path.join(dir, "job.json");
    if (!fs.existsSync(jobFile)) continue;
    let job;
    try {
      job = JSON.parse(fs.readFileSync(jobFile, "utf8"));
    } catch (e) {
      throw new UsageError(`job.json is not valid JSON in ${fwd(dir)}: ${e.message}`);
    }
    if (!job || typeof job !== "object" || Array.isArray(job)) {
      throw new UsageError(`job.json must be a JSON object in ${fwd(dir)}`);
    }
    if (job.schema !== undefined && job.schema !== JOB_SCHEMA) {
      throw new UsageError(`job.json schema is ${JSON.stringify(job.schema)}, expected ${JOB_SCHEMA}`);
    }
    return { dir, job };
  }

  throw new UsageError(`no job.json found for ${fwd(arg)}`);
}

export function inferQuestionContext(job, opts = {}, env = process.env) {
  const envWorker = opts.worker || env.ANTIFAN_TERMINAL_SESSION_ID?.trim() || null;
  const rounds = Array.isArray(job?.rounds) ? job.rounds : [];
  const open = rounds.filter((r) => r && !r.settledAt && !r.deadAt);

  let picked = null;
  if (opts.round != null) {
    picked = rounds.find((r) => r?.n === opts.round) ?? null;
  } else {
    const openReversed = [...open].reverse();
    const roundsReversed = [...rounds].reverse();
    picked =
      (envWorker ? openReversed.find((r) => r?.worker?.terminal === envWorker) : null) ??
      openReversed[0] ??
      (envWorker ? roundsReversed.find((r) => r?.worker?.terminal === envWorker) : null) ??
      rounds.at(-1) ??
      null;
  }

  const round = opts.round ?? (typeof picked?.n === "number" ? picked.n : null);
  const worker = envWorker || (typeof picked?.worker?.terminal === "string" ? picked.worker.terminal : null);
  return { round, worker };
}

export function writeJsonAtomic(file, obj) {
  const dir = path.dirname(file);
  const base = path.basename(file);
  const tmp = path.join(dir, `.${base}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`);
  fs.writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`);
  const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(tmp, file);
      return;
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

export function nextQuestionNumber(questionsDir) {
  let entries = [];
  try {
    entries = fs.readdirSync(questionsDir);
  } catch (e) {
    if (e.code === "ENOENT") return 1;
    throw e;
  }
  let max = 0;
  for (const name of entries) {
    const match = QUESTION_FILE_RE.exec(name);
    if (!match) continue;
    const n = Number(match[1]);
    if (Number.isInteger(n) && n > max) max = n;
  }
  return max + 1;
}

export function writeQuestion(jobDir, { round, worker, text, options = [], askedAt = Date.now() }) {
  const questionsDir = path.join(jobDir, "questions");
  fs.mkdirSync(questionsDir, { recursive: true });

  let n = nextQuestionNumber(questionsDir);
  for (let attempts = 0; attempts < MAX_ALLOC_ATTEMPTS; attempts++) {
    const id = `q-${n}`;
    const claimPath = path.join(questionsDir, `.${id}.lock`);
    let fd;
    try {
      fd = fs.openSync(claimPath, "wx");
    } catch (e) {
      if (e.code === "EEXIST") {
        n++;
        continue;
      }
      throw e;
    }

    try {
      const questionPath = path.join(questionsDir, `${id}.json`);
      const answerPath = path.join(questionsDir, `${id}.answer.json`);
      if (fs.existsSync(questionPath) || fs.existsSync(answerPath)) {
        n++;
        continue;
      }
      const question = {
        id,
        round,
        worker,
        text,
        ...(options.length ? { options } : {}),
        askedAt,
      };
      writeJsonAtomic(questionPath, question);
      return { id, n, questionsDir, questionPath, answerPath, question };
    } finally {
      try {
        fs.closeSync(fd);
      } catch {}
      try {
        fs.rmSync(claimPath, { force: true });
      } catch {}
    }
  }

  throw new Error(`failed to allocate a unique question number in ${fwd(questionsDir)}`);
}

export function readAnswer(answerPath, expectedId) {
  let raw;
  try {
    raw = fs.readFileSync(answerPath, "utf8");
  } catch (e) {
    if (ANSWER_RETRY_CODES.has(e.code)) return null;
    throw e;
  }

  let parsed;
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch (e) {
    if (e instanceof SyntaxError) return null;
    throw e;
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  if (parsed.id !== undefined && parsed.id !== expectedId) return null;
  if (typeof parsed.text !== "string" && typeof parsed.choice !== "string") return null;

  return parsed.id === undefined ? { id: expectedId, ...parsed } : parsed;
}

export async function waitForAnswer(questionsDir, id, { timeoutMin = null, pollMs = FALLBACK_TICK_MS } = {}) {
  const answerPath = path.join(questionsDir, `${id}.answer.json`);
  const deadline = timeoutMin === null ? Infinity : Date.now() + timeoutMin * 60_000;

  for (;;) {
    const answer = readAnswer(answerPath, id);
    if (answer) return { answered: true, answer };

    const remaining = deadline - Date.now();
    if (remaining <= 0) return { answered: false, answer: null };

    const waitMs = Number.isFinite(remaining) ? Math.max(1, Math.min(pollMs, remaining)) : pollMs;
    // questions/ is per-job and low-traffic; omitting names catches Windows atomic tmp+rename immediately
    // instead of stalling when ReadDirectoryChangesW delays or misses RENAMED_NEW_NAME.
    await nextRunChange(questionsDir, { fallbackMs: waitMs });
  }
}

export async function main(argv, env = process.env) {
  let opts;
  try {
    opts = parseAskArgv(argv);
    if (opts.help) {
      process.stdout.write(HELP);
      return EXIT.OK;
    }

    const { dir, job } = resolveJobDir(opts.job, env);
    const { round, worker } = inferQuestionContext(job, { round: opts.round, worker: opts.worker }, env);
    const { id, questionsDir, questionPath } = writeQuestion(dir, {
      round,
      worker,
      text: opts.text,
      options: opts.options,
    });

    const res = await waitForAnswer(questionsDir, id, {
      timeoutMin: opts.timeoutMin,
      pollMs: opts.pollMs,
    });

    if (res.answered) {
      process.stdout.write(`${JSON.stringify(res.answer)}\n`);
      return EXIT.OK;
    }

    process.stderr.write(`timeout: no answer for ${id} after ${opts.timeoutMin} min (question: ${fwd(questionPath)})\n`);
    process.stdout.write(
      `${JSON.stringify({ id, timeout: true, timeoutMin: opts.timeoutMin, questionPath: fwd(questionPath) })}\n`,
    );
    return EXIT.TIMEOUT;
  } catch (e) {
    process.stderr.write(`error: ${e instanceof Error ? e.message : String(e)}\n`);
    return EXIT.USAGE;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then((code) => process.exit(code));
}
