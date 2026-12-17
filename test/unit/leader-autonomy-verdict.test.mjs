import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { evaluateDelivery, readProofs, recordProof } from "../../scripts/leader/autonomy-verdict.mjs";

const digest = (value) => createHash("sha256").update(value).digest("hex");
const revision = digest("delivered product");
const now = () => Date.now();

function fixture(t, checks = ["adhoc"]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "verdict-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const start = now() - 10_000;
  const spec = {
    caseKey: digest("case"), projectId: "project-a", scopeDigest: digest("scope"), mode: "pilot", revision,
    source: checks.includes("adhoc") ? "adhoc" : "feedback", receivedAt: start, dueAt: start + 99_000,
    requiredChecks: checks.map((checkId) => ({ checkId, targetDigest: digest(checkId) })),
  };
  const job = {
    schema: "leader-job/1", job: "work-1", state: "reported", cwd: root,
    subject: { kind: spec.source, issueId: "7", shop: "store-a", host: "board-a" }, leader: { terminal: "terminal-1" },
    autonomy: { caseKey: spec.caseKey, projectId: spec.projectId, scopeDigest: spec.scopeDigest, mode: spec.mode, epoch: 1 },
    rounds: [],
  };
  const add = (kind, n = job.rounds.length + 1) => {
    const dispatchedAt = start + n * 1_000;
    const round = {
      n, kind, worker: { terminal: `terminal-${n + 1}` }, dispatchedAt, settledAt: dispatchedAt + 20,
      report: { valid: true, status: "DONE", checkedAt: dispatchedAt + 40 },
      autonomyEpoch: 1, autonomyRevision: revision, verification: {},
    };
    job.rounds.push(round);
    return round;
  };
  const round = add("work");
  let seq = 0;
  function save(checkId = "adhoc", result = "PASS", overrides = {}, work = round, recordedAt = now()) {
    const measuredAt = work.report.checkedAt + 100 + ++seq;
    const measurement = {
      adhoc: { passed: 5, failed: result === "FAIL" ? 1 : 0 },
      storefront: { summary: { verdict: result === "FAIL" ? "FAIL" : "PASS", certification: "CERTIFIED", passed: result !== "FAIL", matrixVerdict: "PASS" } },
      dashboard: { found: true, id: "7", host: "board-a", shop: "store-a", commentCount: 2, commentsSource: "getComments" },
      sheet: { cmd: "verify-sheet", job: job.job, round: work.n, status: result, changedCells: 1, claimed: 1, foreign: 0, added: 0, removed: 0 },
    }[checkId];
    const artifact = {
      caseKey: spec.caseKey, job: job.job, round: work.n, epoch: work.autonomyEpoch, checkId, revision,
      targetDigest: digest(checkId), actor: job.leader.terminal, result, measuredAt, measurement, ...overrides,
    };
    const artifactPath = path.join(root, "measurement.json");
    const json = JSON.stringify(artifact);
    fs.writeFileSync(artifactPath, json);
    const entry = work.verification[checkId] = {
      status: result, at: recordedAt, evidence: [{ path: artifactPath, sha256: digest(json), bytes: Buffer.byteLength(json) }],
      ...(checkId === "sheet" ? { from: "verify-sheet", changedCells: [{}], claimedCount: 1, foreign: [], added: [], removed: [] } : {}),
    };
    const proof = recordProof(root, spec, job, work, {
      checkId, revision, targetDigest: digest(checkId), actor: job.leader.terminal, result, measuredAt: artifact.measuredAt, artifactPath,
    });
    entry.proofId = proof.proofId;
    return proof;
  }
  const evaluate = (asOf = now()) => evaluateDelivery(spec, [job], readProofs(root, spec.caseKey), asOf);
  return { root, spec, job, round, add, save, evaluate };
}

test("dashboard cannot clear a storefront warning, even after administrative close", (t) => {
  const { job, add, save, evaluate } = fixture(t, ["storefront", "dashboard"]);
  save("storefront", "WARN");
  save("dashboard");
  const review = add("review");
  review.report.review = { verdict: "PASS" };
  const close = add("close");
  close.verification.storefront = { status: "PASS" };
  job.state = "closed";
  assert.equal(evaluate().verdict, "needs-review");
  assert.equal(evaluate().qualifiedAt, null);
});

test("a later PASS cannot overwrite a FAIL in place: require a new handover and remeasure the affected scope", (t) => {
  const { root, spec, add, save, evaluate } = fixture(t, ["storefront", "dashboard"]);
  save("storefront", "FAIL");
  save("dashboard");
  assert.deepEqual(evaluate().failed, ["storefront"]);
  save("storefront");
  assert.equal(evaluate().verdict, "failed");
  assert.equal(readProofs(root, spec.caseKey).length, 3);
  save("dashboard", "PASS", {}, add("followup"));
  assert.equal(evaluate().verdict, "failed", "a different check after followup cannot clear the failure");
  const repair = add("followup");
  save("storefront", "PASS", {}, repair);
  assert.deepEqual(evaluate().missing, ["dashboard"]);
  save("dashboard", "PASS", {}, repair);
  assert.equal(evaluate().verdict, "accepted");
});

test("all checks must bind a valid DONE work round, not a review, close or a pending child", (t) => {
  const { spec, job, round, save, add, evaluate } = fixture(t, ["storefront", "dashboard", "sheet"]);
  save("storefront");
  save("sheet");
  assert.deepEqual(evaluate().missing, ["dashboard"]);
  save("dashboard");
  assert.equal(evaluate().verdict, "accepted");
  assert.equal(evaluate().qualifiedAt, round.verification.dashboard.at);
  assert.equal(evaluate().revision, spec.revision);
  round.report.status = "PENDING";
  assert.equal(evaluate().verdict, "incomplete");
  round.report.status = "DONE";
  job.deps = [path.join(job.cwd, "missing")];
  assert.equal(evaluate().verdict, "incomplete");
  job.deps = [];
  const review = add("review");
  review.report.review = { verdict: "PASS" };
  review.reviewIndependence = { sameWorker: true, authorRound: 1 };
  assert.equal(evaluate().verdict, "needs-review");
  review.reviewIndependence.sameWorker = false;
  review.report.review.verdict = "CONCERNS";
  assert.equal(evaluate().verdict, "needs-review");
  review.report.review.verdict = "PASS";
  job.closeForceOverride = { reason: "force" };
  assert.equal(evaluate().verdict, "needs-review");
  round.xcheck = { contradicted: ["claimed action missing"] };
  assert.equal(evaluate().verdict, "failed");
});

test("proofs are immutable redacted snapshots, not links to mutable input or a typed status", (t) => {
  const { root, round, save, evaluate } = fixture(t);
  const proof = save("adhoc", "PASS", { private: "must never persist", measurement: { passed: 5, failed: 0, note: "must never persist" } });
  const snapshot = path.resolve(root, proof.artifactRef);
  assert.equal(digest(fs.readFileSync(snapshot)), proof.sha256);
  assert.equal(fs.statSync(snapshot).size, proof.bytes);
  assert.doesNotMatch(fs.readFileSync(snapshot, "utf8"), /must never persist/);
  fs.writeFileSync(path.join(root, "measurement.json"), "not evidence anymore");
  assert.equal(evaluate().verdict, "accepted");
  delete round.verification.adhoc.proofId;
  assert.equal(evaluate().verdict, "incomplete", "crash after proof write before the job update");
  round.verification.adhoc.proofId = proof.proofId;
  fs.writeFileSync(snapshot, "{}");
  assert.throws(evaluate, /proof|snapshot/i);
});

test("cross-case, cross-shop, wrong revision, unsupported and contradictory measurements fail closed", (t) => {
  const { save, round, job } = fixture(t);
  for (const overrides of [
    { caseKey: digest("another case") }, { job: "other" }, { round: 2 }, { epoch: 2 },
    { targetDigest: digest("other target") }, { checkId: "storefront" }, { revision: digest("other revision") },
    { actor: "terminal-2" }, { result: "FAIL" }, { measuredAt: round.report.checkedAt }, { measuredAt: now() + 60_000 },
    { measurement: { note: "PASS" } }, { measurement: { passed: 0, failed: 0 } }, { measurement: { passed: 1, failed: 1 } },
  ]) assert.throws(() => save("adhoc", "PASS", overrides));
  job.leader.terminal = round.worker.terminal;
  assert.throws(() => save(), /author|independent/i);
  const other = fixture(t, ["storefront", "dashboard"]);
  assert.throws(() => other.save("storefront", "PASS", { measurement: { summary: { certification: "STRUCTURAL", verdict: "PASS" } } }));
  assert.throws(() => other.save("dashboard", "PASS", { measurement: { found: true, id: "7", host: "board-a", shop: "other", commentsSource: "getComments", commentCount: 2 } }));
});

test("adhoc can prove a local deliverable only by hashing the file inside the project", (t) => {
  const { root, save, evaluate, round } = fixture(t);
  round.worker = { cli: "local", terminal: "local-1234567890abcdef" };
  assert.throws(() => save(), /digest/);
  const productPath = "result.bin";
  const measurement = { productPath, actualDigest: revision, expectedDigest: revision };
  fs.writeFileSync(path.join(root, productPath), "not delivered");
  assert.throws(() => save("adhoc", "PASS", { measurement }));
  fs.writeFileSync(path.join(root, productPath), "delivered product");
  assert.throws(() => save("adhoc", "PASS", { measurement: { ...measurement, productPath: `../${path.basename(root)}/${productPath}` } }));
  save("adhoc", "PASS", { measurement });
  assert.equal(evaluate().verdict, "accepted");
});

test("a later repair and a new job cannot erase qualification at the first reopen", (t) => {
  const { spec, job, round, add, save, evaluate, root } = fixture(t);
  const accepted = round.report.checkedAt + 200;
  const reopened = accepted + 100;
  save("adhoc", "PASS", {}, round, accepted);
  const repair = add("followup");
  save("adhoc", "PASS", {}, repair);
  spec.reopenedAt = reopened;
  assert.equal(evaluate().verdict, "accepted");
  const later = { ...job, job: "later-job", createdAt: reopened + 1, rounds: [] };
  const prior = evaluateDelivery({ ...spec, reopenedAt: null }, [job, later], readProofs(root, spec.caseKey), reopened);
  assert.equal(prior.qualifiedAt, accepted);
  assert.equal(prior.verdict, "accepted");
});

test("reopening, expiry, stale generation, missing marks and a superseding retry invalidate success", (t) => {
  const { spec, job, round, add, save, evaluate } = fixture(t);
  const expiresAt = now() + 60_000;
  save("adhoc", "PASS", { expiresAt });
  assert.equal(evaluate().verdict, "accepted");
  assert.equal(evaluate(expiresAt).verdict, "incomplete");
  assert.equal(evaluate(round.report.checkedAt).verdict, "incomplete");
  for (const [object, field, replacement] of [
    [spec, "reopenedAt", now()], [spec, "revision", digest("new revision")], [job.autonomy, "projectId", "other"],
    [job.autonomy, "scopeDigest", digest("other")], [job.autonomy, "epoch", 2], [round, "autonomyEpoch", 2],
    [round, "deadAt", now()], [round, "autonomyRevision", undefined], [round.report, "valid", false],
    [round.verification.adhoc, "status", "UNREADABLE"], [round.verification.adhoc, "proofId", digest("unbound")],
  ]) {
    const previous = object[field];
    object[field] = replacement;
    assert.notEqual(evaluate().verdict, "accepted", field);
    object[field] = previous;
  }
  add("followup").retryOf = 1;
  assert.equal(evaluate().verdict, "incomplete");
  assert.throws(() => save(), /round|supersed/i);
});
