import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { openCore } from "../../packages/super-core/dist/index.js";
import { acknowledgeGuidance, learningProfile, learningStats, prepareGuidance, selectAttributedPacks } from "../../scripts/leader/autonomy-learning.mjs";
import { buildOutcome, ingestOutcome } from "../../scripts/leader/learn.mjs";

const digest = (s) => createHash("sha256").update(s).digest("hex");
const guidance = "Check the adhoc output digest independently before reporting success.";

function sandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "autonomy-core-"));
  const env = { SUPER_CORE_DB: path.join(root, "temp.db"), LEADER_LEARN: "on", ANTIFAN_CORE_PACK_ID: "pack-unrelated" };
  const core = openCore(env.SUPER_CORE_DB);
  t.after(() => {
    core.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  function makeJob(cli = "omp", projectId = "project-a") {
    const job = {
      schema: "leader-job/1", job: "same-job", state: "open", subject: { kind: "adhoc", title: "untrusted customer title" },
      autonomy: { caseKey: digest(projectId), scopeDigest: digest("scope"), projectId, mode: "observe", epoch: 1 },
      receiptId: "rcpt-unverified", packIds: ["pack-unrelated"], rounds: [],
    };
    const round = {
      n: 1, kind: "work", worker: { terminal: "terminal-2", ...(cli === "agy" ? { cli } : {}) },
      promptPath: path.join(root, `${projectId}.prompt.md`), autonomyEpoch: 1, autonomyRevision: digest("product"),
    };
    return { job, round };
  }
  function promote(job, statement = guidance, scope = "production") {
    // Exercise human adjudication on an isolated, disposable database, never on a live corpus.
    const { unitId, platform } = learningProfile(job);
    const { candidateId } = core.ingestOutcome({ unitId, platform, task: "training", outcome: "checked", lesson: statement, lessonKind: "RULE" });
    core.adjudicate({ candidateId, decision: "PROMOTE", authority: "fixture-reviewer", scope });
    return `claim-${candidateId}`;
  }
  function dispatch({ job, round }, { verified = true, mutate, replacePrompt } = {}) {
    const { prompt, delivery } = prepareGuidance(job, round, "Task only", { env });
    fs.writeFileSync(round.promptPath, replacePrompt ?? prompt);
    round.sent = true;
    round.dispatchedAt = round.writtenAt = Date.now();
    job.state = "dispatched";
    job.rounds.push(round);
    mutate?.(delivery);
    round.autonomyLearning = acknowledgeGuidance(job, round, delivery, { env, verified });
    return { prompt, receipt: round.autonomyLearning };
  }
  function close({ job, round }, options = {}) {
    round.report = { valid: true, status: "DONE", checkedAt: Date.now() };
    round.settledAt = round.report.checkedAt;
    job.state = "closed";
    job.closedAt = Date.now();
    return ingestOutcome(job, { env, ...options });
  }
  return { core, env, root, makeJob, promote, dispatch, close };
}

for (const cli of ["omp", "agy"]) test(`${cli}: foreign pack cannot teach this case; a delivered, scoped rule links exactly once`, (t) => {
  const { core, env, makeJob, promote, dispatch, close } = sandbox(t);
  const target = makeJob(cli);
  const foreign = makeJob(cli, "project-b");
  const good = promote(target.job);
  promote(target.job, "Read adhoc details at https://private.invalid/customer");
  promote(target.job, "Use this adhoc acceptance fixture only.", "acceptance-test");
  promote(foreign.job, "Foreign adhoc guidance must not appear.");
  const other = dispatch(foreign).receipt;
  const { prompt, receipt } = dispatch(target);
  assert.ok(prompt.includes(guidance), receipt.reason);
  assert.doesNotMatch(prompt, /private|fixture|Foreign|untrusted customer title/);
  assert.equal(prompt.split(guidance).length - 1, 1);
  assert.deepEqual(receipt.acknowledged, [good]);
  assert.equal(receipt.applied, "unknown");
  const again = prepareGuidance(target.job, target.round, prompt, { env });
  assert.equal(again.prompt, prompt);
  assert.equal(again.delivery.packId, receipt.packId);
  assert.deepEqual(selectAttributedPacks(target.job, [other, receipt]).packIds, [receipt.packId]);
  assert.deepEqual(selectAttributedPacks(target.job, [other]).packIds, []);
  const outcome = buildOutcome(target.job, { ...env, ANTIFAN_CORE_PACK_ID: other.packId });
  assert.deepEqual(outcome.packIds, [receipt.packId]);
  assert.equal(outcome.verificationRef, null);
  assert.doesNotMatch(JSON.stringify(outcome), /untrusted|unrelated|project-a/);
  const before = ingestOutcome(target.job, { env });
  assert.equal(before.error, "awaiting-close");
  const learned = close(target);
  assert.equal(learned.ok, true, learned.error);
  assert.deepEqual(learned.packIds, [receipt.packId]);
  const row = core.db.prepare(`SELECT l.packId, l.link, s.task, s.verificationRef, c.status FROM cases s
    JOIN outcome_pack_links l USING(caseId) JOIN candidates c USING(caseId) WHERE s.caseId=?`).get(learned.caseId);
  assert.deepEqual({ ...row }, { packId: receipt.packId, link: "leader-job", task: receipt.task, verificationRef: null, status: "PENDING" });
  assert.deepEqual(core.reuseMetric({ task: receipt.task }).outcomeLinked.claimIds, [good]);
  assert.equal(core.db.prepare("SELECT lastReinforced FROM claims WHERE claimId=?").get(good).lastReinforced, null);
  target.job.lesson = learned;
  const rowInput = { ...target.job.autonomy, receivedAt: target.round.dispatchedAt, kind: "adhoc", cohort: "internal", revision: target.round.autonomyRevision };
  const [stats] = learningStats([rowInput], [target.job, foreign.job], Date.now()).groups;
  assert.deepEqual([stats.opportunities, stats.applied, stats.unknown, stats.outcomeLinked], [1, 0, 1, 1]);
  const replay = ingestOutcome(target.job, { env });
  assert.equal(replay.caseId, learned.caseId);
  assert.equal(core.db.prepare("SELECT count(*) AS n FROM cases WHERE task=?").get(receipt.task).n, 1);
});

test("recurrence follows intake order across modes and revisions but never crosses project scope", () => {
  const first = { cohort: "internal", kind: "adhoc", mode: "observe", revision: "a", projectId: "p",
    scopeDigest: "scope", caseKey: "first", receivedAt: 10, failed: ["adhoc"] };
  const repaired = { ...first, mode: "pilot", revision: "b", caseKey: "second", receivedAt: 20 };
  const foreign = { ...repaired, projectId: "other", caseKey: "third", receivedAt: 30 };
  const { groups } = learningStats([foreign, repaired, first], [], 100);
  assert.equal(groups.find(g => g.mode === "observe").recurrences, 0);
  assert.equal(groups.find(g => g.mode === "pilot").recurrences, 1);
});

test("no matching claim, unconfirmed transport, prompt mutation and non-member ACK never produce a link", (t) => {
  const { core, makeJob, promote, dispatch, close } = sandbox(t);
  const unknown = makeJob();
  const otherClaim = promote(makeJob("agy", "another").job);
  const noMatch = dispatch(unknown);
  assert.equal(noMatch.prompt, "Task only");
  assert.equal(noMatch.receipt.reason, "no-match");
  assert.deepEqual(close(unknown).packIds, []);
  for (const [i, opts] of [
    { verified: false }, { replacePrompt: "Task only" }, { mutate: (d) => { d.rendered.push(otherClaim); } },
  ].entries()) {
    const item = makeJob("agy", `project-${i}`);
    promote(item.job);
    const { receipt } = dispatch(item, opts);
    assert.deepEqual(receipt.acknowledged, []);
    assert.deepEqual(close(item).packIds, []);
  }
  assert.equal(core.db.prepare("SELECT count(*) AS n FROM pack_injections").get().n, 0);
  assert.equal(core.db.prepare("SELECT count(*) AS n FROM outcome_pack_links").get().n, 0);
});

test("a reissued pack, a superseded epoch, an ACK after close or a forged receipt cannot receive credit", (t) => {
  const { core, makeJob, promote, dispatch, close } = sandbox(t);
  const item = makeJob();
  const other = makeJob("agy", "another");
  promote(item.job);
  promote(other.job, "Use a different adhoc approach here.");
  const { receipt } = dispatch(item);
  item.job.autonomy.epoch++;
  assert.deepEqual(selectAttributedPacks(item.job, [receipt]).packIds, []);
  item.job.autonomy.epoch--;
  item.job.closedAt = receipt.acknowledgedAt - 1;
  assert.deepEqual(selectAttributedPacks(item.job, [receipt]).packIds, []);
  delete item.job.closedAt;
  const reissued = core.contextPack({ task: receipt.task, platform: receipt.platform, sessionId: receipt.sessionId,
    unitIds: [learningProfile(other.job).unitId] });
  assert.equal(reissued.packId, receipt.packId);
  const learned = close(item, { deliveryVerdict: { verdict: "accepted", receiptId: "rcpt-forged" } });
  assert.equal(learned.ok, true, learned.error);
  assert.deepEqual(learned.packIds, []);
  assert.equal(core.db.prepare("SELECT verificationRef FROM cases WHERE caseId=?").get(learned.caseId).verificationRef, null);
});

test("learning off and an inaccessible database neither change the prompt nor block closing", (t) => {
  const { env, makeJob, root, close } = sandbox(t);
  const disabled = { ...env, LEADER_LEARN: "off", SUPER_CORE_DB: path.join(root, "disabled.db") };
  const item = makeJob();
  assert.equal(prepareGuidance(item.job, item.round, "Task", { env: disabled }).prompt, "Task");
  assert.equal(close(item, { env: disabled }).error, "disabled");
  assert.equal(fs.existsSync(disabled.SUPER_CORE_DB), false);
  const blocker = path.join(root, "not-a-directory");
  fs.writeFileSync(blocker, "x");
  const broken = { ...env, SUPER_CORE_DB: path.join(blocker, "temp.db") };
  const failed = makeJob();
  assert.equal(prepareGuidance(failed.job, failed.round, "Task", { env: broken }).prompt, "Task");
  assert.equal(close(failed, { env: broken }).ok, false);
});
