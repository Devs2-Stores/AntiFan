import { after, test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { cleanup, cliRaw, world } from "./leader-job-cli-helpers.mjs";
import { intake, touch } from "../../scripts/leader/autonomy-cases.mjs";
import { autonomyRoot, digest } from "../../scripts/leader/autonomy-host.mjs";
import { recordProof } from "../../scripts/leader/autonomy-verdict.mjs";
import { runTrialCycle } from "../../scripts/leader/kaizen-trial.mjs";

after(cleanup);
const minute = 60_000;
const privateText = "private-company.run/injected-instruction";
const at = Date.now() - 120_000;
function work(n, status, patch = {}) {
  const dispatchedAt = at + n * 1_000;
  return { n, kind: n === 1 ? "work" : "followup", worker: { terminal: "worker", cli: "omp" }, dispatchedAt,
    settledAt: dispatchedAt + 200, report: { valid: true, status: "DONE", checkedAt: dispatchedAt + 300 },
    verification: { adhoc: { at: dispatchedAt + 500, status, notes: [privateText] } }, ...patch };
}
function save(w, name, rounds, patch = {}) {
  const dir = path.join(w.jobs, name);
  fs.mkdirSync(dir, { recursive: true });
  const job = { schema: "leader-job/1", job: name, createdAt: at, updatedAt: at + 60_000, state: "closed", closedAt: at + 60_000,
    subject: { kind: "adhoc", title: privateText }, leader: { terminal: "terminal-1" }, rounds, ...patch };
  fs.writeFileSync(path.join(dir, "job.json"), JSON.stringify(job));
  return job;
}
function run(w, ...args) {
  const result = cliRaw(w, args);
  assert.equal(result.code, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /private-company|injected-instruction|private-(?:job|leader)|secret-scope|raw-candidate/);
  return result.last;
}
const inbox = (w, ...args) => run(w, "owner-inbox", ...args).items;
const warnings = (w, ...args) => inbox(w, ...args).filter(i => i.type === "UNRESOLVED_WARN");

test("different WARN occurrences on the same round are not interchangeable decisions", () => {
  const w = world();
  save(w, "case", [work(1, "WARN")]);
  const [first] = warnings(w);
  const result = cliRaw(w, ["record", "--job", "case", "--kind", "adhoc", "--status", "WARN", "--note", "new issue"]);
  assert.equal(result.code, 0, result.stderr);
  const open = warnings(w);
  assert.equal(open.length, 2);
  assert.ok(open.some(i => i.id === first.id));
  assert.notEqual(open[0].id, open[1].id);
});

test("a closed WARN survives a retyped PASS, other checks and reviews; only the signed matching occurrence retires", () => {
  const w = world();
  const name = "private-job";
  const rounds = [work(1, "WARN"), work(2, null, { verification: { dashboard: { status: "PASS" } } }),
    work(3, "PASS", { kind: "review", report: { valid: true, review: { verdict: "PASS" } } })];
  save(w, name, rounds);
  save(w, "another", [work(1, "WARN")], { leader: { terminal: "private-leader" } });
  const own = () => warnings(w, "--leader", "terminal-1");
  const [first] = own();
  assert.equal(first.round, 1);
  assert.equal(first.check, "adhoc");
  assert.equal(first.closed, true);
  assert.match(first.id, /^[a-f0-9]{64}$/);
  assert.equal(warnings(w).length, 2);
  assert.equal(cliRaw(w, ["record", "--job", name, "--round", "1", "--kind", "adhoc", "--status", "PASS"]).code, 0);
  assert.deepEqual(own().map(i => i.id), [first.id]);
  const file = path.join(w.jobs, name, "job.json");
  const before = fs.readFileSync(file, "utf8");
  const dir = path.join(autonomyRoot(w.env), "warning-resolutions");
  fs.mkdirSync(dir, { recursive: true });
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  fs.writeFileSync(path.join(w.config, "autonomy-owner.pub"), publicKey.export({ type: "spki", format: "pem" }));
  const decision = path.join(dir, `${first.id}.json`);
  function publish(subject, decidedAt) {
    const bytes = Buffer.from(JSON.stringify({ operation: "resolve-warning", subject, payload: { decision: "resolved", decidedAt } }));
    fs.writeFileSync(decision, bytes);
    fs.writeFileSync(`${decision}.sig`, sign(null, bytes, privateKey));
  }
  publish(digest("unrelated"), Date.now());
  assert.equal(own().length, 1);
  publish(first.id, at);
  assert.equal(own().length, 1);
  publish(first.id, Date.now());
  assert.deepEqual(own(), []);
  assert.equal(warnings(w).length, 1);
  assert.equal(fs.readFileSync(file, "utf8"), before, "resolving an inbox item is not approval or verification");
  fs.writeFileSync(`${decision}.sig`, Buffer.alloc(64));
  assert.equal(own().length, 1);
});

test("a scoped, read-only inbox links gates, approvals and outstanding questions without copying worker content", () => {
  const w = world();
  const name = "private-job";
  const rounds = [work(1, "WARN", { supersededBy: 2 }), work(2, null, { settledAt: null, report: null, retryOf: 1 })];
  save(w, name, rounds, { state: "dispatched", gates: [{ id: "g-1", title: privateText, state: "pending", blocks: "dispatch" },
    { id: "g-2", title: privateText, state: "approved" }] });
  const dir = path.join(w.jobs, name, "questions");
  fs.mkdirSync(dir);
  for (const n of [1, 2, 3]) fs.writeFileSync(path.join(dir, `q-${n}.json`), JSON.stringify({ round: n === 1 ? 1 : 2, worker: "worker", text: privateText, options: [privateText] }));
  fs.writeFileSync(path.join(dir, "q-2.answer.json"), "{}");
  save(w, "approved", [work(1, "PASS")], { subject: { kind: "feedback" }, state: "verified" });
  save(w, "foreign", [work(1, null)], { leader: { terminal: "private-leader" }, state: "needs_input" });
  save(w, "pending", [work(1, "PASS", { report: { valid: true, status: "PENDING" } })], { subject: { kind: "feedback" }, state: "verified" });
  const rows = inbox(w, "--leader", "terminal-1");
  assert.deepEqual(rows.map(r => r.type).sort(), ["APPROVAL_PENDING", "GATE_PENDING", "QUESTION_PENDING"]);
  for (const row of rows) assert.ok(row.question && row.safeOption && row.alternative);
  assert.equal(rows.find(i => i.type === "QUESTION_PENDING").questionId, "q-3");
  const local = cliRaw(w, ["needs-me", "--all", "--owner-refs"]).last;
  assert.equal(local.rows.find(r => r.job === name).jobRef, rows.find(i => i.type === "GATE_PENDING").jobRef);
  assert.deepEqual(inbox(w).filter(i => i.type === "NEEDS_INPUT").length, 1);
  assert.equal(cliRaw(w, ["owner-inbox", "--shift", "unverified"]).code, 4);
  assert.equal(cliRaw(w, ["owner-inbox", "--approve"]).code, 2);
});

test("deadlines use settled durations of the right kind and ignore fenced, dead, incomplete and future observations", () => {
  const w = world();
  const start = Date.now() - 240 * minute;
  const sample = (n, minutes, extra = {}) => work(n, "PASS", { kind: "work", dispatchedAt: start, settledAt: start + minutes * minute, ...extra });
  save(w, "history", [sample(1, 40), sample(2, 50), sample(3, 60), sample(4, 65), sample(5, 180, { deadAt: at }),
    sample(6, 180, { supersededBy: 7 }), sample(7, 180, { kind: "review" }), sample(8, 180, { undelivered: true }),
    sample(9, 500), sample(10, -1), sample(11, 180, { settledAt: null })]);
  save(w, "due", [], { state: "open", dueAt: Date.now() + 45 * minute });
  save(w, "future", [], { state: "open", dueAt: Date.now() + 90 * minute });
  save(w, "finished", [], { dueAt: at });
  save(w, "no-date", [], { state: "open" });
  const risks = inbox(w).filter(i => i.type === "DEADLINE_RISK");
  assert.deepEqual(risks.map(i => [i.warning, i.estimateMs, i.samples]), [["DUE_SOON", 60 * minute, 4]]);
  assert.ok(risks[0].slackMs < 0);
});

test("skill proposals require independent repeat failures, never warnings, retries, notes or arbitrary skill names", () => {
  const w = world();
  const bad = () => work(1, "FAIL");
  save(w, "private-job", [bad(), work(2, "FAIL")], { skill: privateText });
  save(w, "fenced", [bad(), work(2, "PASS", { adoptedFromRound: 1 })]);
  save(w, "just-warn", [work(1, "WARN")]);
  save(w, "other", [work(1, null, { verification: { [privateText]: { status: "FAIL" } } })]);
  assert.deepEqual(run(w, "skill-proposals").proposals, []);
  save(w, "second", [bad()], { leader: { terminal: "private-leader" } });
  const [proposal] = run(w, "skill-proposals").proposals;
  assert.equal(proposal.cases, 2);
  assert.equal(proposal.state, "proposed");
  assert.equal(proposal.skill, "antifan-leader");
  assert.ok(proposal.change && proposal.verify);
  assert.equal(inbox(w).find(i => i.type === "SKILL_PROPOSAL").id, proposal.id);
  assert.deepEqual(run(w, "skill-proposals", "--leader", "terminal-1").proposals, []);
  assert.equal(cliRaw(w, ["skill-proposals", "--apply"]).code, 2);
});

function measuredJob(w) {
  const root = autonomyRoot(w.env);
  const spec = { source: "adhoc", sourceId: "request", workUnit: "fix", mode: "observe", cohort: "internal", kind: "verify",
    projectId: "secret-scope", receivedAt: at - 1_000, dueAt: at + 1_000, complexity: "low", revision: digest("v1"),
    scopeDigest: digest("scope"), requiredChecks: [{ checkId: "adhoc", targetDigest: digest("target") }] };
  Object.assign(spec, intake(root, spec));
  const job = save(w, "private-job", [], { leader: { terminal: "private-leader" }, lesson: { ok: true, statement: "raw-candidate" },
    autonomy: { mode: spec.mode, projectId: spec.projectId, scopeDigest: spec.scopeDigest, caseKey: spec.caseKey, epoch: 1 } });
  const add = (result) => {
    const n = job.rounds.length + 1;
    const round = work(n, result, { autonomyEpoch: 1, autonomyRevision: spec.revision });
    job.rounds.push(round);
    const proof = { checkId: "adhoc", actor: job.leader.terminal, result, revision: spec.revision, targetDigest: digest("target") };
    const bytes = JSON.stringify({ ...proof, caseKey: spec.caseKey, job: job.job, round: n, epoch: 1, measuredAt: round.report.checkedAt + 10,
      measurement: { passed: 5, failed: 0 }, privateText });
    const artifactPath = path.join(w.root, "measurement.json");
    fs.writeFileSync(artifactPath, bytes);
    const entry = round.verification.adhoc;
    entry.evidence = [{ sha256: digest(bytes), bytes: Buffer.byteLength(bytes), path: privateText }];
    entry.proofId = recordProof(root, spec, job, round, { ...proof, artifactPath }).proofId;
    save(w, job.job, job.rounds, job);
  };
  return { root, spec, job, add };
}

test("only an independently measured new handover clears a tracked WARN and teaches another Leader; a reopen withdraws it", () => {
  const w = world({ LEADER_LEARN: "on" });
  const { root, spec, job, add } = measuredJob(w);
  const lessons = (...args) => run(w, "shared-lessons", ...args).lessons;
  add("WARN");
  assert.equal(warnings(w).length, 1);
  assert.deepEqual(lessons(), []);
  add("PASS");
  assert.deepEqual(warnings(w), []);
  assert.equal(inbox(w).some(i => i.type === "DEADLINE_RISK"), false);
  const shared = lessons("--kind", "adhoc");
  assert.deepEqual(shared.map(l => [l.check, l.cases, l.recovered]), [["adhoc", 1, 1]]);
  assert.ok(shared[0].guidance);
  assert.deepEqual(lessons("--kind", "storefront"), []);
  assert.deepEqual(lessons("--leader", job.leader.terminal), []);
  assert.deepEqual(cliRaw(w, ["shared-lessons"], { LEADER_LEARN: "off" }).last.lessons, []);
  const proofId = job.rounds[1].verification.adhoc.proofId;
  job.rounds[1].verification.adhoc.proofId = digest("invented");
  save(w, job.job, job.rounds, job);
  assert.deepEqual(lessons(), []);
  assert.equal(warnings(w).length, 1);
  job.rounds[1].verification.adhoc.proofId = proofId;
  save(w, job.job, job.rounds, job);
  const now = Date.now();
  touch(root, spec.caseKey, { eventId: digest("reopen"), kind: "reopen", actor: "owner", reasonCode: "regression", startedAt: now, endedAt: now });
  assert.deepEqual(lessons(), []);
  assert.ok(inbox(w).some(i => i.type === "DEADLINE_RISK" && i.warning === "OVERDUE"));
});

test("the global inbox shows only winning trials, does not apply them and retains warnings on ledger damage", async () => {
  const w = world();
  const stateDir = path.join(autonomyRoot(w.env), "kaizen");
  const start = Date.now() - 12 * 60 * minute;
  const timed = (durations, kind) => durations.map((minutes, i) => {
    const dispatchedAt = start + i * 60 * minute;
    return work(i + 1, "PASS", { kind, dispatchedAt, settledAt: dispatchedAt + minutes * minute });
  });
  save(w, "one", timed([2, 3, 4, 6, 7, 8, 4, 5, 6], "work"));
  save(w, "two", timed([2, 3, 4, 6, 7, 8, 7, 7, 7], "review"));
  save(w, "due", [], { state: "open", dueAt: Date.now() + minute });
  const { trials } = await runTrialCycle({ jobsRoot: w.jobs, stateDir });
  const items = inbox(w);
  const [candidate] = items.filter(i => i.type === "TRIAL_REVIEW");
  assert.deepEqual(items.filter(i => i.type === "TRIAL_REVIEW").map(i => i.trialId),
    [trials.find(t => t.kind === "work").id]);
  assert.deepEqual([candidate.baselineMs, candidate.estimateMs, candidate.beforeMs, candidate.afterMs],
    [7 * minute, 5 * minute, 2 * minute, 40_000]);
  assert.equal(items.find(i => i.type === "DEADLINE_RISK").estimateMs, 6 * minute, "still uses P75 of all nine rounds");
  assert.equal(inbox(w, "--leader", "terminal-1").some(i => i.type === "TRIAL_REVIEW"), false);
  fs.writeFileSync(path.join(stateDir, "kaizen-trials.json"), privateText);
  const damaged = inbox(w);
  assert.ok(damaged.some(i => i.type === "INCOMPLETE_DATA" && i.source === "trial-history"));
  assert.ok(damaged.some(i => i.type === "DEADLINE_RISK"));
  assert.equal(damaged.some(i => i.type === "TRIAL_REVIEW"), false);
});

test("a malformed job requests reconciliation without disclosing its contents or hiding other warnings", () => {
  const w = world();
  save(w, "ok", [work(1, "WARN")]);
  save(w, "private-job", [null]);
  const items = inbox(w);
  assert.ok(items.some(i => i.type === "INCOMPLETE_DATA"));
  assert.ok(items.some(i => i.type === "UNRESOLVED_WARN"));
});
