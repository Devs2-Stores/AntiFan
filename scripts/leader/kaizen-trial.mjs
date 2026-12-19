#!/usr/bin/env node
// Offline duration calibration, not evidence of missed deadlines. Never change the shift's
// 30-minute warning floor, grant authority, dispatch a job or apply a proposal.
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { JOB_SCHEMA } from "./job-ready.mjs";
import { check, digest, fields, hash, readBytes } from "./opportunity-storage.mjs";
import { forecastMs, measuredRound, ROUND_KINDS } from "./ops-history.mjs";

const MIN_TRAIN = 6;
const MIN_HOLDOUT = 3;
const MAX_ROUNDS = 32_768;
const MAX_DURATION = Math.floor(Number.MAX_SAFE_INTEGER / MAX_ROUNDS); // exact error sums
const MAX_HISTORY = 4 * 1024 * 1024;
const SCHEMA = "kaizen-trials/1";
const integer = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;

// Both roots are operator-selected, local and disjoint. Never create through a junction.
function directory(input, create = false) {
  check(typeof input === "string" && path.isAbsolute(input) && !/^[\\/]{2}/.test(input) && !input.includes("\0"), "invalid-root");
  if (process.platform === "win32") check(/^[a-z]:[\\/]/i.test(input) && !input.slice(2).includes(":"), "invalid-root");
  const dir = path.resolve(input);
  let cursor = path.parse(dir).root;
  check(dir !== cursor, "invalid-root");
  for (const part of dir.slice(cursor.length).split(path.sep)) {
    cursor = path.join(cursor, part);
    let info = fs.lstatSync(cursor, { throwIfNoEntry: false });
    if (!info) {
      if (!create) break;
      fs.mkdirSync(cursor, { mode: 0o700 });
      info = fs.lstatSync(cursor);
    }
    check(info.isDirectory() && !info.isSymbolicLink() && !path.relative(cursor, fs.realpathSync.native(cursor)), "unsafe-directory");
  }
  return dir;
}

function outside(base, other) {
  const rel = path.relative(base, other);
  return path.isAbsolute(rel) || rel === ".." || rel.startsWith(`..${path.sep}`);
}

function collect(job, groups, asOf) {
  const seen = new Set();
  const ambiguous = new Set();
  for (const row of job.rounds) {
    if (seen.has(row?.n)) ambiguous.add(row?.n);
    seen.add(row?.n);
  }
  let excluded = 0;
  for (const row of job.rounds) {
    // Fence against the entire job, including unsuccessful retries, before sampling.
    if (!measuredRound(job, row, asOf) || ambiguous.has(row.n) || row.settledAt - row.dispatchedAt > MAX_DURATION) {
      excluded++;
      continue;
    }
    groups.get(row.kind).push({ start: row.dispatchedAt, end: row.settledAt });
  }
  return excluded;
}

function scan(root) {
  const groups = new Map(ROUND_KINDS.map((kind) => [kind, []]));
  const asOf = Date.now();
  let entries = 0, bytes = 0, rounds = 0, excludedJobs = 0, excludedRounds = 0;
  // Unlike scanLeaderJobs, a cross-project scan must not follow linked jobs or retain job text.
  const dir = fs.opendirSync(root);
  try {
    for (let entry; (entry = dir.readSync());) {
      check(++entries <= 16_384, "scan-limit");
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      let job;
      try {
        const input = readBytes(path.join(root, entry.name, "job.json"), 2 * 1024 * 1024);
        bytes += input.length;
        job = JSON.parse(input);
      } catch (error) {
        // Count bad JSON against the byte limit too; unexpected I/O failures abort the scan.
        if (!(error instanceof SyntaxError) && error.code !== "ENOENT" &&
            !["unsafe-directory", "unsafe-file", "changed-file"].includes(error.message)) throw error;
      }
      check(bytes <= 256 * 1024 * 1024, "scan-limit");
      if (job?.schema !== JOB_SCHEMA || !Array.isArray(job.rounds) || job.rounds.length > 1024) {
        excludedJobs++;
        continue;
      }
      rounds += job.rounds.length;
      check(rounds <= MAX_ROUNDS, "scan-limit");
      excludedRounds += collect(job, groups, asOf);
    }
  } finally {
    dir.closeSync();
  }
  return { groups, excludedJobs, excludedRounds };
}

function propose(groups) {
  const ranked = [], insufficient = [];
  for (const [kind, rows] of groups) {
    if (!rows.length) continue;
    // Split on dispatch, not settlement. No round in training was still running when the
    // holdout began. Equal dispatch times stay together, regardless of filesystem order.
    rows.sort((a, b) => a.start - b.start);
    const cutoff = rows[Math.floor(2 * rows.length / 3)].start;
    const train = [], counts = new Map();
    let samples = 0;
    for (const { start, end } of rows) {
      const duration = end - start;
      if (end < cutoff) {
        train.push(duration);
      } else if (start >= cutoff) {
        counts.set(duration, (counts.get(duration) ?? 0) + 1);
        samples++;
      }
    }
    const trainSamples = train.length;
    if (trainSamples < MIN_TRAIN || samples < MIN_HOLDOUT) {
      insufficient.push({ kind, trainSamples, samples });
      continue;
    }
    // Median minimizes absolute loss on the training set. Holdout data never select the
    // estimate or its priority. Fingerprint exactly the comparison, not paths or metadata.
    train.sort((a, b) => a - b);
    const baselineMs = forecastMs(train);
    const mid = Math.floor(trainSamples / 2);
    const estimateMs = trainSamples % 2 ? train[mid] : Math.round((train[mid - 1] + train[mid]) / 2);
    // Rank avoidable forecast error, not time saved or changes to the warning floor.
    const impactMs = train.reduce((sum, ms) => sum + Math.abs(baselineMs - ms) - Math.abs(estimateMs - ms), 0);
    const histogram = [...counts].sort((a, b) => a[0] - b[0]);
    const id = hash([SCHEMA, kind, baselineMs, estimateMs, histogram]);
    ranked.push({ id, kind, trainSamples, samples, impactMs, baselineMs, estimateMs, histogram });
  }
  ranked.sort((a, b) => b.impactMs - a.impactMs);
  return { ranked, insufficient };
}

async function compare(candidates) {
  const worker = new Worker(new URL("./kaizen-trial-worker.mjs", import.meta.url), {
    workerData: candidates.map(({ baselineMs, estimateMs, histogram }) => ({ baselineMs, estimateMs, histogram })),
    env: {}, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 32, maxYoungGenerationSizeMb: 8, stackSizeMb: 2 },
  });
  let scores;
  worker.once("message", (result) => { scores = result; });
  try {
    const [code] = await once(worker, "exit", { signal: AbortSignal.timeout(5_000) });
    check(code === 0 && Array.isArray(scores) && scores.length === candidates.length, "invalid-score");
    return scores;
  } catch {
    await worker.terminate();
    throw new Error("trial-worker-failed");
  }
}

function verdict({ beforeMs, afterMs, beforeP90Ms, afterP90Ms }) {
  if (afterMs > beforeMs) return { status: "rejected", lesson: "mae-regression" };
  if (afterP90Ms > beforeP90Ms) return { status: "rejected", lesson: "tail-regression" };
  if (afterMs === beforeMs || afterMs * 10 > beforeMs * 9) return { status: "rejected", lesson: "insufficient-gain" };
  return { status: "pending-review", lesson: "lower-median-error" };
}

const METRICS = ["beforeMs", "afterMs", "beforeP90Ms", "afterP90Ms"];
const TRIAL_FIELDS = ["id", "kind", "trainSamples", "samples", "impactMs", "baselineMs", "estimateMs", ...METRICS, "status", "lesson"];
function validTrial(row) {
  if (!fields(row, TRIAL_FIELDS) || !digest(row.id) || !ROUND_KINDS.includes(row.kind) ||
      !integer(row.trainSamples, MIN_TRAIN, MAX_ROUNDS) || !integer(row.samples, MIN_HOLDOUT, MAX_ROUNDS - row.trainSamples) ||
      !integer(row.impactMs, 0, row.trainSamples * MAX_DURATION) || !integer(row.baselineMs, 1, MAX_DURATION) ||
      !integer(row.estimateMs, 1, row.baselineMs) ||
      !METRICS.every((key) => integer(row[key], 0, MAX_DURATION))) return false;
  // Moving the estimate by d cannot move any sample's absolute error by more than d.
  const delta = row.baselineMs - row.estimateMs;
  if (Math.abs(row.beforeMs - row.afterMs) > delta || Math.abs(row.beforeP90Ms - row.afterP90Ms) > delta) return false;
  const { status, lesson } = verdict(row);
  return row.status === status && row.lesson === lesson;
}

const ledger = (dir) => path.join(dir, "kaizen-trials.json");
function history(file) {
  try {
    const data = JSON.parse(readBytes(file, MAX_HISTORY));
    check(fields(data, ["schema", "trials", "checksum"]) && data.schema === SCHEMA &&
      Array.isArray(data.trials) && data.trials.every(validTrial) && data.checksum === hash(data.trials) &&
      new Set(data.trials.map((row) => row.id)).size === data.trials.length);
    return data.trials;
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw new Error("invalid-history");
  }
}

/** Owner inbox: later evidence for a kind supersedes an earlier win, including a rejection. */
export function readTrialDecisions(stateDir) {
  const latest = new Map();
  for (const row of history(ledger(directory(stateDir)))) latest.set(row.kind, row);
  return [...latest.values()].filter((row) => row.status === "pending-review")
    .map(({ id, kind, baselineMs, estimateMs, beforeMs, afterMs, beforeP90Ms, afterP90Ms, samples }) =>
      ({ id, kind, baselineMs, estimateMs, beforeMs, afterMs, beforeP90Ms, afterP90Ms, samples }));
}

// The staging file doubles as an exclusive lock. Claim it before deduplication and the
// Worker launch, never overwrite a stranded lock, and publish only a complete batch.
async function evaluate(stateDir, ranked) {
  const file = ledger(directory(stateDir, true));
  const lock = `${file}.lock`;
  const fd = fs.openSync(lock, "wx", 0o600);
  const stat = (name) => fs.lstatSync(name, { bigint: true, throwIfNoEntry: false });
  let owner;
  const ownsLock = () => {
    directory(stateDir);
    const current = stat(lock);
    return owner && current?.isFile() && current.nlink === 1n && current.dev === owner.dev && current.ino === owner.ino;
  };
  let saved = false;
  try {
    let trials;
    try {
      owner = fs.fstatSync(fd, { bigint: true });
      const original = stat(file);
      const prior = history(file);
      const seen = new Set(prior.map((row) => row.id));
      const fresh = ranked.filter((row) => !seen.has(row.id));
      if (!fresh.length) return [];
      const scores = await compare(fresh);
      // A different writer may have replaced the lock or ledger while the thread ran.
      check(ownsLock(), "lock-changed");
      const current = stat(file);
      check(original?.dev === current?.dev && original?.ino === current?.ino && original?.mtimeNs === current?.mtimeNs &&
        original?.size === current?.size && original?.nlink === current?.nlink, "history-changed");
      trials = fresh.map(({ histogram, ...proposal }, i) => {
        const row = { ...proposal, ...scores[i] };
        return { ...row, ...verdict(row) };
      });
      check(trials.every(validTrial), "invalid-score");
      prior.push(...trials);
      const data = JSON.stringify({ schema: SCHEMA, trials: prior, checksum: hash(prior) });
      check(Buffer.byteLength(data) <= MAX_HISTORY, "history-full");
      fs.writeFileSync(fd, data);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    check(ownsLock(), "lock-changed");
    fs.renameSync(lock, file);
    saved = true;
    return trials;
  } finally {
    if (!saved && ownsLock()) fs.unlinkSync(lock);
  }
}

export async function runTrialCycle({ jobsRoot, stateDir }) {
  const root = directory(jobsRoot);
  const state = directory(stateDir);
  check(outside(root, state) && outside(state, root), "roots-overlap");
  const { groups, excludedJobs, excludedRounds } = scan(root);
  const { ranked, insufficient } = propose(groups);
  const trials = ranked.length ? await evaluate(state, ranked) : [];
  const next = !ranked.length ? "collect-more-rounds" : !trials.length ? "no-new-evidence" :
    trials.some((row) => row.status === "pending-review") ? "review-proposals" : "keep-baseline";
  return { metric: "round-duration-mae", baseline: "p75", candidate: "median", excludedJobs, excludedRounds, insufficient,
    skipped: ranked.length - trials.length, trials, next };
}

const USAGE = "Usage: node scripts/leader/kaizen-trial.mjs cycle --jobs-root <absolute-dir> --state-dir <separate-absolute-dir>";
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--help") {
    console.log(`${USAGE}\nOffline only. Needs ${MIN_TRAIN} earlier completed rounds and ${MIN_HOLDOUT} holdout rounds per kind.
Compare the median against the planner's p75. Review only at ≥10% less holdout MAE with no p90 regression.
Use <dataRoot>/leader/autonomy/kaizen as --state-dir for the global owner-inbox. Never applies changes.`);
  } else if (args.length !== 5 || args[0] !== "cycle" || args[1] !== "--jobs-root" || args[3] !== "--state-dir") {
    console.error(USAGE);
    process.exitCode = 2;
  } else {
    try {
      console.log(JSON.stringify(await runTrialCycle({ jobsRoot: args[2], stateDir: args[4] })));
    } catch {
      console.error("Trial refused. Check separate local roots, scan limits, private history and its lock. No proposal applied.");
      process.exitCode = 1;
    }
  }
}
