import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = new URL("../../scripts/leader/kaizen-trial.mjs", import.meta.url);
const minute = 60_000;
const start = Date.UTC(2025, 0, 1);

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(import.meta.dirname, "leader-kaizen-trial-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const jobsRoot = path.join(dir, "jobs");
  fs.mkdirSync(jobsRoot);
  return { jobsRoot, stateDir: path.join(dir, "state") };
}

function series(kind, minutes) {
  return minutes.map((duration, i) => {
    const dispatchedAt = start + i * 60 * minute;
    return { n: i + 1, kind, dispatchedAt, settledAt: dispatchedAt + duration * minute, sent: true };
  });
}

function job({ jobsRoot }, name, rounds, extra = {}) {
  const dir = path.join(jobsRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "job.json");
  fs.writeFileSync(file, JSON.stringify({ schema: "leader-job/1", rounds, ...extra }));
  return file;
}

function cli({ jobsRoot, stateDir }, ...extra) {
  return spawnSync(process.execPath, [fileURLToPath(script), "cycle", "--jobs-root", jobsRoot, "--state-dir", stateDir, ...extra],
    { encoding: "utf8", timeout: 10_000, windowsHide: true });
}

const improving = () => series("work", [2, 3, 4, 6, 7, 8, 4, 5, 6]);

test("CLI calibrates on earlier rounds, measures both forecasts on the same holdout and only proposes review", async (t) => {
  const roots = fixture(t);
  const file = job(roots, "private-job", improving().reverse(), { command: "private-command", task: "private-task" });
  const bytes = fs.readFileSync(file);
  const result = cli(roots);
  assert.equal(result.status, 0, result.stderr);
  const { trials: [trial], next } = JSON.parse(result.stdout);
  assert.equal(next, "review-proposals");
  assert.equal(trial.status, "pending-review");
  assert.equal(trial.estimateMs, 300_000);
  assert.equal(trial.baselineMs, 420_000);
  assert.equal(trial.impactMs, 120_000);
  assert.match(trial.id, /^[a-f0-9]{64}$/);
  const { readTrialDecisions } = await import(script);
  assert.deepEqual(readTrialDecisions(roots.stateDir), [
    { id: trial.id, kind: "work", baselineMs: 420_000, estimateMs: 300_000, beforeMs: 120_000, afterMs: 40_000,
      beforeP90Ms: 180_000, afterP90Ms: 60_000, samples: 3 },
  ]);
  assert.deepEqual(fs.readFileSync(file), bytes);
  const saved = fs.readFileSync(path.join(roots.stateDir, "kaizen-trials.json"), "utf8");
  assert.doesNotMatch(result.stdout + saved, /private-|dispatchedAt|settledAt|job\.json|1735689600000/);
  assert.equal(cli(roots, "--apply").status, 2);
});

test("one bounded Worker scores ranked kinds, rejects MAE and tail regressions and never replays unchanged evidence", async (t) => {
  const { runTrialCycle, readTrialDecisions } = await import(script);
  const roots = fixture(t);
  const review = series("review", [15, 15, 15, 15, 30, 30, 30, 30, 30]);
  job(roots, "first", review);
  job(roots, "second", series("close", [2, 3, 4, 6, 7, 8, 5, 5, 5]));
  job(roots, "third", series("followup", [10, 10, 10, 10, 30, 30, 10, 10, 32]));
  const workers = [];
  // Node's own loader can also emit a worker event. Count only workers returning trial scores.
  const record = (worker) => {
    const limits = worker.resourceLimits;
    const receive = (scores) => {
      if (Array.isArray(scores) && scores[0]?.beforeMs !== undefined) workers.push(limits);
    };
    worker.once("message", receive);
    t.after(() => worker.off("message", receive));
  };
  process.on("worker", record);
  t.after(() => process.off("worker", record));
  const { trials } = await runTrialCycle(roots);
  assert.deepEqual(trials.map((row) => [row.kind, row.status, row.lesson]), [
    ["followup", "rejected", "tail-regression"],
    ["review", "rejected", "mae-regression"],
    ["close", "pending-review", "lower-median-error"],
  ]);
  assert.equal(trials[0].beforeMs, 840_000);
  assert.equal(trials[0].afterMs, 440_000);
  assert.equal(trials[1].beforeMs, 0);
  assert.equal(trials[1].afterMs, 900_000);
  assert.deepEqual(readTrialDecisions(roots.stateDir).map((row) => row.kind), ["close"]);
  const ledger = path.join(roots.stateDir, "kaizen-trials.json");
  const saved = fs.readFileSync(ledger, "utf8");
  assert.match(saved, /mae-regression/);
  job(roots, "first", review.reverse(), { task: "metadata only" });
  const repeat = await runTrialCycle(roots);
  assert.equal(repeat.next, "no-new-evidence");
  assert.deepEqual(repeat.trials, []);
  assert.equal(fs.readFileSync(ledger, "utf8"), saved);
  assert.equal(workers.length, 1);
  assert.ok(workers[0].maxOldGenerationSizeMb > 0 && workers[0].maxOldGenerationSizeMb <= 64);
  job(roots, "second", series("close", [2, 3, 4, 6, 7, 8, 7, 7, 7]));
  const changed = await runTrialCycle(roots);
  assert.deepEqual(changed.trials.map((row) => [row.kind, row.status]), [["close", "rejected"]]);
  assert.deepEqual(readTrialDecisions(roots.stateDir), [], "a later regression retires the earlier pending win");
});

test("overlap, fences, dead or malformed rounds and future settlements cannot train or inflate the holdout", async (t) => {
  const { runTrialCycle } = await import(script);
  const roots = fixture(t);
  const rows = series("work", [3, 4, 5, 6, 7, 8, 9, 180, 50, 50, 50, 50]);
  const other = series("work", Array(15).fill(15));
  const invalid = [
    {}, { retryOf: 1, deadAt: start }, {}, { adoptedFromRound: 3, undelivered: true }, { supersededBy: 100 },
    { sent: false }, { settledAt: start }, { dispatchedAt: "1" }, { kind: "private-kind" }, { settledAt: null },
    { settledAt: Date.UTC(2099, 0, 1), dispatchedAt: Date.UTC(2098, 11, 31) }, { recoveredFromDead: true },
    { n: 0 }, { n: 99 }, { n: 99 },
  ];
  job(roots, "one", rows.reverse());
  job(roots, "two", [...invalid.map((override, i) => ({ ...other[i], ...override })), null]);
  job(roots, "three", other, { schema: "unrelated/1" });
  fs.writeFileSync(job(roots, "four", []), "{bad-json");
  const { trials: [trial] } = await runTrialCycle(roots);
  assert.equal(trial.trainSamples, 7);
  assert.equal(trial.samples, 4);
  assert.equal(trial.estimateMs, 360_000);
  assert.equal(trial.afterMs, 2_640_000);
  assert.equal(trial.status, "rejected");
});

test("missing state and insufficient or simultaneous observations never create a decision", async (t) => {
  const { runTrialCycle, readTrialDecisions } = await import(script);
  const roots = fixture(t);
  assert.deepEqual(readTrialDecisions(roots.stateDir), []);
  assert.equal(fs.existsSync(roots.stateDir), false);
  job(roots, "short", improving().slice(0, 3));
  job(roots, "tied", series("review", Array(12).fill(5)).map((row) => ({ ...row, dispatchedAt: start })));
  const result = await runTrialCycle(roots);
  assert.equal(result.next, "collect-more-rounds");
  assert.deepEqual(result.trials, []);
  assert.deepEqual(readTrialDecisions(roots.stateDir), []);
});

test("concurrent cycles cannot double-run, and a sub-threshold improvement stays out of the inbox", async (t) => {
  const { runTrialCycle, readTrialDecisions } = await import(script);
  const roots = fixture(t);
  job(roots, "small-gain", series("work", [29, 29, 29, 29, 30, 30, 10, 10, 10]));
  const [writer, contender] = await Promise.allSettled([runTrialCycle(roots), runTrialCycle(roots)]);
  assert.equal(contender.status, "rejected");
  assert.equal(contender.reason.code, "EEXIST");
  assert.equal(writer.status, "fulfilled");
  assert.equal(writer.value.trials[0].lesson, "insufficient-gain");
  assert.deepEqual(readTrialDecisions(roots.stateDir), []);
});

test("a substituted lock cannot publish or delete somebody else's data while the Worker runs", async (t) => {
  const { runTrialCycle } = await import(script);
  const roots = fixture(t);
  job(roots, "job", improving());
  const ledger = path.join(roots.stateDir, "kaizen-trials.json");
  const lock = `${ledger}.lock`;
  const pending = runTrialCycle(roots);
  fs.renameSync(lock, `${lock}.moved`);
  fs.writeFileSync(lock, "other-writer");
  await assert.rejects(pending, /lock-changed/);
  assert.equal(fs.existsSync(ledger), false);
  assert.equal(fs.readFileSync(lock, "utf8"), "other-writer");
});

test("freshly written history cannot be replaced by an in-flight trial", async (t) => {
  const { runTrialCycle } = await import(script);
  const roots = fixture(t);
  job(roots, "job", improving());
  const ledger = path.join(roots.stateDir, "kaizen-trials.json");
  const pending = runTrialCycle(roots);
  fs.writeFileSync(ledger, "other-history");
  await assert.rejects(pending, /history-changed/);
  assert.equal(fs.readFileSync(ledger, "utf8"), "other-history");
  assert.equal(fs.existsSync(`${ledger}.lock`), false);
});

test("refuses overlapping roots and aliases and never follows a linked job or overwrites damaged history", async (t) => {
  const { runTrialCycle, readTrialDecisions } = await import(script);
  const roots = fixture(t);
  const ledger = path.join(roots.stateDir, "kaizen-trials.json");
  const alias = path.join(roots.jobsRoot, "linked");
  const target = path.join(path.dirname(roots.jobsRoot), "private-source");
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, "job.json"), JSON.stringify({ schema: "leader-job/1", rounds: improving() }));
  fs.symlinkSync(target, alias, "junction");
  try {
    assert.deepEqual((await runTrialCycle(roots)).trials, []);
    await assert.rejects(runTrialCycle({ ...roots, stateDir: path.join(alias, "data") }));
    assert.equal(fs.existsSync(path.join(target, "data")), false);
  } finally {
    fs.unlinkSync(alias);
  }
  job(roots, "real", improving());
  await assert.rejects(runTrialCycle({ ...roots, stateDir: roots.jobsRoot }));
  await assert.rejects(runTrialCycle({ ...roots, stateDir: path.dirname(roots.jobsRoot) }));
  fs.symlinkSync(target, roots.stateDir, "junction");
  try {
    await assert.rejects(runTrialCycle(roots));
    assert.equal(fs.existsSync(path.join(target, "kaizen-trials.json")), false);
  } finally {
    fs.unlinkSync(roots.stateDir);
  }
  await runTrialCycle(roots);
  const state = JSON.parse(fs.readFileSync(ledger, "utf8"));
  state.trials[0].impactMs++;
  fs.writeFileSync(ledger, JSON.stringify(state));
  assert.throws(() => readTrialDecisions(roots.stateDir), /invalid-history/);
  state.trials[0].kind = "private-kind";
  state.checksum = createHash("sha256").update(JSON.stringify(state.trials)).digest("hex");
  const tampered = JSON.stringify(state);
  fs.writeFileSync(ledger, tampered);
  assert.throws(() => readTrialDecisions(roots.stateDir), /invalid-history/);
  const result = cli(roots);
  assert.equal(result.status, 1);
  assert.doesNotMatch(result.stderr, /private-|kaizen-trials\.json|leader-kaizen-trial-/);
  assert.equal(fs.readFileSync(ledger, "utf8"), tampered);
});
