import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  ackAlerts, decideStep, holdShift, pendingAlerts, planSteps, readShift, resumeShift, startShift,
} from "../../scripts/leader/autonomy-policy.mjs";
import { beginStep, finishStep, readOwner, withCaseLock } from "../../scripts/leader/autonomy-recovery.mjs";

const now = Date.UTC(2026, 5, 1, 23, 50);
const hour = 3_600_000;
const hex = (n) => n.toString(16).padStart(64, "0");
const projectId = "project-1";
const actor = { terminal: "terminal-1", ompSessionId: "session-1", projectId };
const fallback = { terminal: "terminal-2", ompSessionId: "session-2", projectId };
const shiftId = "shift-1";

function world(t, resources = [10]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "leader-policy-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const targets = resources.map((resource, i) => ({
    caseKey: hex(i + 1), scopeDigest: hex(30 + i), revision: hex(40 + i), targetDigest: hex(50 + i),
    action: "inspect", resourceId: hex(resource), inputDigest: hex(60 + i),
  }));
  const specs = targets.map(({ caseKey, scopeDigest, revision, targetDigest }) => ({
    caseKey, projectId, scopeDigest, revision, mode: "pilot", dueAt: now + hour,
    requiredChecks: [{ checkId: "check", targetDigest }],
  }));
  const contract = {
    shiftId, projectId, owner: actor, fallback, caseKeys: specs.map((s) => s.caseKey), targets,
    dueAt: now + hour, expiresAt: now + 2 * hour, maxExtraCostVnd: 0, maxRounds: 2,
    ownerDecisionRef: "approval-1", actions: ["inspect"],
  };
  const start = () => startShift(root, contract, specs, actor, now);
  const context = (i = 0) => ({
    ...targets[i], actor, owner: readOwner(root, targets[i].caseKey), authority: true, isolated: true,
    activity: "idle", ready: true, dependenciesMet: true, loadOk: true, costVnd: 0, gates: [],
    ticket: false, unresolvedEffects: false, rounds: 0, reviews: 0, kind: "work",
  });
  return { root, contract, specs, targets, start, context };
}

test("shift refuses mixed ownership, mismatched targets, stale time, and budget expansion before owning any case", (t) => {
  const { root, contract, specs, targets, start } = world(t, [10, 11]);
  const badTarget = (change) => ({ targets: [targets[0], { ...targets[1], ...change }] });
  for (const change of [
    { caseKeys: [hex(1), hex(1)] }, { fallback: actor }, { owner: fallback }, { maxExtraCostVnd: 1 },
    { actions: ["publish"] }, { expiresAt: now }, { expiresAt: now + 12 * hour + 1 }, { maxRounds: 3 },
    { ownerDecisionRef: "approved by customer" }, { projectId: "project-2" }, { shiftId: "../escape" },
    badTarget({ action: "stage" }), badTarget({ revision: hex(77) }), badTarget({ scopeDigest: hex(78) }),
    badTarget({ targetDigest: hex(79) }), badTarget({ inputDigest: "unbound" }), { targets: [targets[0]] },
  ]) assert.throws(() => startShift(root, { ...contract, ...change }, specs, actor, now));
  assert.throws(() => startShift(root, contract, [specs[0], { ...specs[1], mode: "observe" }], actor, now));
  assert.throws(() => startShift(root, contract, specs, { ...actor, ompSessionId: "replacement" }, now));
  start();
  assert.throws(() => startShift(root, { ...contract, shiftId: "other" }, specs, actor, now));
  assert.equal(readOwner(root, hex(2)).shiftId, shiftId);
});

test("no spend means no unpriced call; recheck limits, gates and admission even after a ready decision", (t) => {
  const { start, context } = world(t);
  const shift = start();
  const base = context();
  const check = (overrides, at = now) => decideStep(shift, { ...base, ...overrides }, at).action;
  assert.equal(check({}), "run");
  for (const costVnd of [null, undefined, NaN, "0", 1, -1]) assert.equal(check({ costVnd }), "ask");
  assert.equal(check({ gates: [{ state: "pending" }] }), "ask");
  assert.equal(check({ gates: [{ state: "approved" }] }), "run");
  for (const change of [
    { actor: { ...actor, ompSessionId: "replacement" } }, { actor: fallback }, { owner: null },
    { owner: { ...base.owner, epoch: 2 } }, { authority: false }, { isolated: false },
    { action: "publish" }, { inputDigest: hex(101) }, { resourceId: hex(102) }, { revision: hex(103) },
    { scopeDigest: hex(104) }, { targetDigest: hex(105) }, { ticket: true }, { unresolvedEffects: true },
    { gates: [{ state: "pending" }, { state: "rejected" }] }, { gates: [null] }, { gates: undefined },
    { ready: undefined }, { activity: "unknown" }, { rounds: 2 }, { reviews: 1, kind: "review" },
  ]) assert.equal(check(change), "hold", JSON.stringify(change));
  for (const change of [{ loadOk: false }, { dependenciesMet: false }, { activity: "busy" }, { ready: false }]) {
    assert.equal(check(change), "wait");
  }
  assert.equal(check({ rounds: 2, kind: "review" }), "run");
  assert.equal(check({}, shift.expiresAt), "hold");
  assert.equal(decideStep(shift, base, shift.expiresAt - 1).nextCheckAt, shift.expiresAt);
});

test("only the independent branch may proceed even when a blocked resource sorts last", (t) => {
  const { start, context } = world(t, [10, 10, 20, 30]);
  const shift = start();
  const plans = planSteps(shift, [
    { ...context(0), gates: [{ state: "pending" }] }, { ...context(1), priority: 2 },
    { ...context(2), dueAt: now + 30_000 }, { ...context(3), priority: 4 },
  ], now);
  assert.deepEqual(plans.map((d) => d.caseKey), [hex(3), hex(4), hex(2), hex(1)]);
  assert.deepEqual(plans.map((d) => d.action), ["run", "run", "alternate", "ask"]);
  assert.equal(plans[2].alternateCaseKey, hex(3));
  assert.throws(() => planSteps(shift, [context(), context()], now));
});

test("estimated slack orders alternatives only after authority, gate, admission and resource checks", (t) => {
  const { start, context } = world(t, [10, 10, 20, 30, 40, 50, 60]);
  const shift = start();
  const contexts = [
    { ...context(0), gates: [{ state: "pending" }] }, context(1),
    { ...context(2), dueAt: now + hour / 2 },
    { ...context(3), estimateMs: 2 * hour, samples: 7 },
    { ...context(4), authority: false, estimateMs: 5 * hour },
    { ...context(5), ticket: true }, { ...context(6), dependenciesMet: false },
  ];
  const rows = planSteps(shift, contexts, now);
  const find = n => rows.find(row => row.caseKey === hex(n));
  assert.deepEqual(rows.filter(r => r.action === "run").map(r => r.caseKey), [hex(4), hex(3)]);
  assert.equal(find(1).action, "ask");
  assert.deepEqual(find(1).alternatives, [hex(4), hex(3)]);
  assert.equal(find(2).alternateCaseKey, hex(4));
  assert.equal(find(4).slackMs, -hour);
  assert.equal(find(5).action, "hold");
  assert.equal(find(6).action, "hold");
  assert.equal(find(7).action, "wait");
  for (const row of planSteps({ ...shift, heldAt: now }, contexts, now)) {
    assert.equal(row.action, "hold");
    assert.ok(!row.alternatives?.length && !row.alternateCaseKey);
  }
});

test("hold needs no lock, reports the in-flight writer and stops every next send until a new approval", (t) => {
  const { root, start, context } = world(t, [10, 11]);
  const shift = start();
  const ctx = context(1);
  const step = { ...ctx, stepId: "first" };
  const lock = (fn) => withCaseLock(root, ctx.caseKey, fn);
  assert.throws(() => holdShift(root, shiftId, { ...actor, projectId: "other" }, now));
  lock(() => {
    beginStep(root, ctx.caseKey, actor, 1, step, now);
    // The admitted step may still deliver; the final check of any later step sees the hold.
    assert.deepEqual(holdShift(root, shiftId, fallback, now + 1).draining, [ctx.caseKey]);
    finishStep(root, ctx.caseKey, step.stepId, "confirmed", hex(70), now + 1);
  });
  withCaseLock(root, hex(1), () => {
    assert.throws(() => beginStep(root, hex(1), actor, 1, { ...context(0), stepId: "other" }, now + 2), /SHIFT_INACTIVE/);
  });
  const again = holdShift(root, shiftId, actor, now + 2);
  assert.deepEqual([again.shift.heldAt, again.draining], [now + 1, []]);
  assert.equal(decideStep(readShift(root, shiftId), context(), now + 3).action, "hold");
  const approval = { ownerDecisionRef: "approval-2", approvedAt: now + 3, expiresAt: shift.expiresAt, reconciled: true };
  const resume = (change, who = actor) => resumeShift(root, shiftId, who, { ...approval, ...change }, now + 4);
  for (const change of [
    { ownerDecisionRef: "approval-1" }, { approvedAt: now }, { approvedAt: now + 5 }, { reconciled: false },
    { expiresAt: shift.expiresAt + 1 }, { expiresAt: now + 4 },
  ]) assert.throws(() => resume(change));
  assert.throws(() => resume({}, fallback));
  const resumed = resume({});
  assert.equal(decideStep(resumed, context(), now + 5).action, "run");
  lock(() => assert.throws(() => beginStep(root, ctx.caseKey, actor, 1, { ...step, stepId: "new" }, now + 5)));
  holdShift(root, shiftId, actor, now + 6);
  assert.throws(() => resumeShift(root, shiftId, actor, { ...approval, ownerDecisionRef: "approval-1", approvedAt: now + 7 }, now + 8));
});

test("only published alerts deduplicate; scope, threshold, time estimate and overdue remain independent across midnight", (t) => {
  const { root, start, context } = world(t, [10, 11]);
  const shift = start();
  const tick = (at, estimateMs = 0) => {
    const d = decideStep(shift, { ...context(), costVnd: null }, at);
    return pendingAlerts(root, shiftId, [d, d, decideStep(shift, { ...context(1), estimateMs }, at)]);
  };
  const early = tick(now, hour + 1);
  assert.equal(early.length, 2);
  assert.ok(early.some((a) => a.caseKey === hex(2) && a.reasonCode === "DUE_SOON"));
  assert.deepEqual(tick(now, hour + 1), early);
  assert.throws(() => ackAlerts(root, shiftId, early, fallback, now));
  ackAlerts(root, shiftId, early, actor, now);
  assert.throws(() => ackAlerts(root, shiftId, [], actor, now));
  assert.deepEqual(tick(now + 1), []);
  const warning = tick(now + hour / 2);
  assert.deepEqual(warning.map((a) => a.reasonCode), ["DUE_SOON"]);
  ackAlerts(root, shiftId, warning, actor, now + hour / 2);
  assert.deepEqual(tick(now + hour / 2 + 1), []);
  assert.deepEqual(tick(now + hour).map((a) => a.reasonCode), ["OVERDUE", "OVERDUE"]);
});

test("a compare binds the approved revision and an independent expected digest, not a successful result", (t) => {
  const { targets, contract, start, context } = world(t);
  contract.actions = ["compare"];
  Object.assign(targets[0], { action: "compare", outputDigest: hex(99) });
  const shift = start();
  assert.equal(decideStep(shift, context(), now).action, "run");
  assert.equal(decideStep(shift, { ...context(), outputDigest: hex(100) }, now).action, "hold");
});
