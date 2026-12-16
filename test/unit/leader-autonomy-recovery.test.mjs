import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ackAlerts, decideStep, holdShift, pendingAlerts, resumeShift, startShift } from "../../scripts/leader/autonomy-policy.mjs";
import {
  assertOwner, beginStep, claimCase, classifyRecovery, completeTransfer, finishStep, readOwner, readShift, readSteps,
  updateShiftRecord, withCaseLock,
} from "../../scripts/leader/autonomy-recovery.mjs";

const now = 1_800_000_000_000;
const projectId = "project-1";
const actor = { terminal: "terminal-1", ompSessionId: "session-1", projectId };
const backup = { terminal: "terminal-2", ompSessionId: "session-2", projectId };
const key = "a".repeat(64);
const scopeDigest = "b".repeat(64);
const revision = "c".repeat(64);
const receipt = "d".repeat(64);
const shiftId = "shift-1";
const dueAt = now + 180_000;
const expiresAt = now + 360_000;
const target = (action, digit) => ({
  caseKey: key, scopeDigest, revision, action, resourceId: "1".repeat(64), targetDigest: digit.repeat(64),
  inputDigest: "2".repeat(64), ...(action === "stage" ? { outputDigest: receipt } : {}),
});
const inspect = target("inspect", "3");
const stage = target("stage", "4");
const verify = target("verify", "5");
const step = { ...inspect, stepId: "s1", kind: "work" };
const job = { job: "job-1", round: 1, state: "open", worker: "absent", ticket: false, report: "none", writing: false };
const observation = (observedAt) => ({ ...actor, state: "absent", observedAt });

function world(t, over = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "leader-recovery-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const targets = [inspect, stage, verify];
  const shift = startShift(root, {
    shiftId, projectId, owner: actor, fallback: backup, caseKeys: [key], targets, dueAt, expiresAt,
    ownerDecisionRef: "approval-1", maxExtraCostVnd: 0, maxRounds: 2, actions: targets.map((x) => x.action), ...over,
  }, [{
    caseKey: key, scopeDigest, revision, projectId, mode: "pilot", dueAt,
    requiredChecks: targets.map(({ action, targetDigest }) => ({ checkId: action, targetDigest })),
  }], actor, now - 300_000);
  const snapshot = {
    owner: readOwner(root, key), fallback: backup, complete: true, jobs: [job],
    observations: [observation(now - 120_000), observation(now)], unresolvedEffects: [], pendingQuestionRefs: [],
    lastVerified: null, nextStep: "inspect", dueAt, proofRefs: ["ref-1"],
  };
  const claim = (transfer = () => true, change = {}) => claimCase(root, key, backup, 1, {
    snapshot: () => snapshot, transfer, now: () => now, ...change,
  });
  const lock = (fn) => withCaseLock(root, key, fn);
  return { root, snapshot, claim, lock, shift };
}

// A real second process contends at a controlled point, rather than racing a sleep timer.
function child(root, snapshot, source) {
  const module = new URL("../../scripts/leader/autonomy-recovery.mjs", import.meta.url).href;
  const result = spawnSync(process.execPath, ["--input-type=module", "--eval", `
    import { claimCase, withCaseLock, beginStep, finishStep } from ${JSON.stringify(module)};
    const { root, snapshot, key, actor, backup, now, step, receipt } = JSON.parse(process.argv[1]);
    ${source}
  `, JSON.stringify({ root, snapshot, key, actor, backup, now, step, receipt })], { encoding: "utf8", timeout: 5000 });
  assert.equal(result.error, undefined);
  assert.equal(result.stderr, "");
  return result;
}

test("two claimants, one winner; pre-transfer checkpoint and stale writer exclusion survive a new reader", (t) => {
  const { root, snapshot, claim, lock } = world(t);
  const results = [];
  const winner = claim((oldOwner, newOwner) => {
    assert.equal(oldOwner.epoch, 1);
    assert.equal(newOwner.epoch, 2);
    assert.equal(readOwner(root, key).status, "transferring");
    return true;
  }, { snapshot: () => {
    const other = child(root, snapshot, `
      try {
        const result = claimCase(root, key, backup, 1, { snapshot: () => snapshot, transfer: () => true, now: () => now });
        console.log(JSON.stringify(result));
      } catch (err) {
        if (!/lock/i.test(err.message)) throw err;
        console.log(JSON.stringify({ claimed: false }));
      }
    `);
    assert.equal(other.status, 0);
    results.push(JSON.parse(other.stdout));
    return snapshot;
  } });
  results.push(winner);
  assert.equal(results.filter((result) => result.claimed).length, 1);
  assert.throws(() => claim());
  const owner = readOwner(root, key);
  assert.equal(owner.epoch, 2);
  assert.equal(owner.readOnly, true);
  assert.equal(owner.handoff.ownerSession, actor.ompSessionId);
  assert.equal(owner.handoff.job, job.job);
  assert.deepEqual(owner.handoff.proofRefs, ["ref-1"]);
  let sends = 0;
  lock(() => {
    for (const [who, epoch] of [[actor, 1], [actor, 2], [backup, 1], [{ ...backup, ompSessionId: "new" }, 2]]) {
      assert.throws(() => { assertOwner(root, key, who, epoch); sends++; });
    }
    assert.throws(() => beginStep(root, key, backup, 2, { ...step, ...stage }, now));
    beginStep(root, key, backup, 2, step, now);
    finishStep(root, key, step.stepId, "confirmed", receipt, now);
  });
  assert.equal(sends, 0);
  assert.equal(readSteps(root, key)[0].epoch, 2);
});

test("one missing, stale, interrupted, busy or wrong-session observation is never sufficient", (t) => {
  const { snapshot } = world(t);
  const classify = (change) => classifyRecovery({ ...snapshot, ...change }, now).action;
  assert.equal(classify({}), "claim");
  for (const observations of [
    [], [observation(now)], [observation(now - 119_000), observation(now)],
    [observation(now - 211_000), observation(now - 91_000)], [observation(now - 120_000), observation(now + 1)],
    [observation(now - 120_000), { ...observation(now - 50_000), state: "live" }, observation(now)],
    [observation(now - 120_000), { ...observation(now), state: "unknown" }],
    [observation(now - 120_000), { ...observation(now), ompSessionId: "other" }],
  ]) assert.notEqual(classify({ observations }), "claim");
  for (const change of [
    { complete: false }, { jobs: [] }, { jobs: [job, job] }, { owner: null }, { fallback: null }, { fallback: actor },
    { unresolvedEffects: ["effect-1"] }, { pendingQuestionRefs: ["q-1"] }, { nextStep: "stage" },
    { proofRefs: ["https://invalid.example"] }, { proofRefs: [] }, { lastVerified: "raw customer text" },
  ]) assert.equal(classify(change), "hold");
  for (const change of [
    { worker: "live" }, { worker: "unknown" }, { ticket: true }, { state: "parked" }, { state: "rejected" },
    { state: "closed" }, { state: "approved" }, { writing: true }, { report: "invalid" }, { report: null },
  ]) assert.notEqual(classify({ jobs: [job, { ...job, job: "job-2", ...change }] }), "claim");
  assert.equal(classify({ jobs: [{ ...job, report: "late" }] }), "verify");
  assert.equal(classify({ jobs: [{ ...job, report: "superseded" }] }), "claim");
  // Wake backlog from an old session, an unrelated job or a stale tick is counted apart, never as evidence.
  const wake = (jobId, ompSessionId, observedAt) => ({ job: jobId, ompSessionId, observedAt });
  const split = classifyRecovery({ ...snapshot, pendingWake: [
    wake("job-1", actor.ompSessionId, now - 1_000), wake("job-1", "old-session", now),
    wake("job-9", actor.ompSessionId, now), wake("job-1", actor.ompSessionId, now - 91_000),
  ] }, now);
  assert.deepEqual([split.action, split.currentWake, split.backlog], ["claim", 1, 3]);
});

test("claim revalidates the actual owner, backup, shift and fresh observations inside exclusion", (t) => {
  const { snapshot, root, claim } = world(t);
  let transfers = 0;
  const transfer = () => { transfers++; return true; };
  for (const change of [
    { owner: { ...snapshot.owner, epoch: 2 } }, { owner: { ...snapshot.owner, scopeDigest: receipt } },
    { fallback: { ...backup, ompSessionId: "replacement" } }, { observations: [observation(now)] },
  ]) assert.throws(() => claim(transfer, { snapshot: () => ({ ...snapshot, ...change }) }));
  assert.throws(() => claim(transfer, { now: () => expiresAt }));
  assert.throws(() => claimCase(root, key, actor, 1, { snapshot: () => snapshot, transfer, now: () => now }));
  assert.throws(() => world(t, { fallback: null }).claim(transfer));
  holdShift(root, shiftId, actor, now);
  assert.throws(() => claim(transfer));
  assert.equal(transfers, 0);
});

test("an interrupted transfer fences both actors until the same successor finishes it; no re-claim", (t) => {
  const { root, claim, lock } = world(t);
  assert.throws(() => claim(() => { throw new Error("writer stopped"); }), /writer stopped/);
  assert.equal(readOwner(root, key).status, "transferring");
  lock(() => {
    assert.throws(() => assertOwner(root, key, actor, 1));
    assert.throws(() => assertOwner(root, key, backup, 2));
  });
  assert.throws(() => claim());
  holdShift(root, shiftId, backup, now);
  const decision = { ownerDecisionRef: "approval-2", approvedAt: now + 1, expiresAt, reconciled: true };
  assert.throws(() => resumeShift(root, shiftId, backup, decision, now + 2));
  // Only the same successor and epoch may finish it, once the coordinator confirms every job reference.
  const finish = (who, epoch, transfer) => completeTransfer(root, key, who, epoch, { transfer });
  for (const [who, epoch, transfer] of [[actor, 2, () => true], [backup, 1, () => true], [backup, 2, () => undefined]]) {
    assert.throws(() => finish(who, epoch, transfer));
  }
  assert.equal(readOwner(root, key).status, "transferring");
  let seen;
  finish(backup, 2, (old, successor) => { seen = [old.actor, old.epoch, successor.epoch, successor.readOnly]; return true; });
  assert.deepEqual(seen, [actor, 1, 2, true]);
  assert.throws(() => finish(backup, 2, () => true));
  lock(() => assert.equal(assertOwner(root, key, backup, 2).status, "active"));
  assert.equal(resumeShift(root, shiftId, backup, decision, now + 2).heldAt, null);
});

test("successor can acknowledge only its alerts and never regain staging by resuming", (t) => {
  const { root, claim, shift } = world(t);
  claim();
  const owner = readOwner(root, key);
  const ctx = {
    ...stage, actor: backup, owner, authority: true, isolated: true, activity: "idle", ready: true, dependenciesMet: true,
    loadOk: true, costVnd: 0, gates: [], ticket: false, unresolvedEffects: false, rounds: 0, reviews: 0, kind: "work",
  };
  const d = decideStep(shift, ctx, now);
  assert.equal(d.action, "hold");
  const alerts = pendingAlerts(root, shiftId, [d]);
  assert.throws(() => ackAlerts(root, shiftId, alerts, actor, now));
  ackAlerts(root, shiftId, alerts, backup, now);
  assert.deepEqual(pendingAlerts(root, shiftId, [d]), []);
  holdShift(root, shiftId, backup, now);
  const decision = { ownerDecisionRef: "approval-2", approvedAt: now + 1, expiresAt, reconciled: true };
  assert.throws(() => resumeShift(root, shiftId, actor, decision, now + 2));
  const resumed = resumeShift(root, shiftId, backup, decision, now + 2);
  assert.equal(decideStep(resumed, ctx, now + 3).action, "hold");
  assert.equal(decideStep(resumed, { ...ctx, ...verify, outputDigest: undefined }, now + 3).action, "run");
});

test("intent/uncertain without durable ACK blocks replay, resume and claim even under a different step id", (t) => {
  for (const status of ["intent", "uncertain"]) {
    const { root, claim, lock } = world(t);
    assert.throws(() => beginStep(root, key, actor, 1, step, now));
    lock(() => {
      beginStep(root, key, actor, 1, step, now);
      assert.equal(readSteps(root, key)[0].status, "intent");
      assert.throws(() => finishStep(root, key, step.stepId, "confirmed", null, now));
      if (status === "uncertain") finishStep(root, key, step.stepId, status, null, now);
    });
    assert.equal(readSteps(root, key)[0].status, status);
    lock(() => {
      assert.throws(() => finishStep(root, key, step.stepId, "confirmed", receipt, now));
      assert.throws(() => beginStep(root, key, actor, 1, { ...step, ...verify, stepId: "s2" }, now));
    });
    assert.throws(() => claim());
    holdShift(root, shiftId, actor, now);
    assert.throws(() => resumeShift(root, shiftId, actor, {
      ownerDecisionRef: "approval-2", approvedAt: now + 1, expiresAt, reconciled: true,
    }, now + 2));
  }
});

test("confirmed effects cannot be resent under different IDs, kinds or after a budget reset attempt", (t) => {
  const { root, lock } = world(t);
  lock(() => {
    const begin = (change) => beginStep(root, key, actor, 1, { ...step, ...change }, now);
    assert.throws(() => begin({ inputDigest: receipt }));
    assert.throws(() => begin({ action: "publish" }));
    assert.throws(() => beginStep(root, key, actor, 1, step, expiresAt));
    begin({});
    finishStep(root, key, "s1", "confirmed", receipt, now);
    assert.throws(() => begin({ stepId: "s2", kind: "review" }));
    assert.throws(() => begin({ ...stage }));
    begin({ ...stage, stepId: "s2" });
    finishStep(root, key, "s2", "confirmed", receipt, now);
    assert.throws(() => begin({ ...verify, stepId: "s3" }));
    begin({ ...verify, kind: "review", stepId: "s3" });
    finishStep(root, key, "s3", "confirmed", receipt, now);
  });
  assert.deepEqual(readSteps(root, key).map((s) => s.kind), ["work", "work", "review"]);
});

test("process exits before send, before ACK, or after confirmation leave a non-stealable lock and exact evidence", (t) => {
  for (const point of ["before", "sent", "confirmed"]) {
    const { root, snapshot, lock } = world(t);
    const result = child(root, snapshot, `
      withCaseLock(root, key, () => {
        beginStep(root, key, actor, 1, step, now);
        if ("${point}" !== "before") process.stdout.write("sent");
        if ("${point}" === "confirmed") finishStep(root, key, step.stepId, "confirmed", receipt, now);
        process.exit(42);
      });
    `);
    assert.equal(result.status, 42);
    assert.equal(result.stdout, point === "before" ? "" : "sent");
    assert.equal(readSteps(root, key)[0].status, point === "confirmed" ? "confirmed" : "intent");
    assert.throws(() => lock(() => beginStep(root, key, actor, 1, step, now)), /lock/i);
  }
});

test("owner and lock damage, unsafe path or junction never become an empty valid state", (t) => {
  const { root, lock } = world(t);
  assert.throws(() => withCaseLock(root, "../outside", () => {}));
  assert.throws(() => lock(async () => {}));
  const file = path.join(root, key, "owner.json");
  fs.writeFileSync(file, "{}");
  assert.throws(() => readOwner(root, key));
  assert.throws(() => readSteps(root, key));
  const lockFile = path.join(root, key, "owner.lock");
  fs.writeFileSync(lockFile, "corrupt");
  assert.throws(() => lock(() => {}));
  assert.equal(fs.readFileSync(lockFile, "utf8"), "corrupt");
  const link = "9".repeat(64);
  fs.symlinkSync(path.join(root, key), path.join(root, link), "junction");
  try {
    assert.throws(() => withCaseLock(root, link, () => {}), /directory|link/i);
  } finally {
    fs.unlinkSync(path.join(root, link));
  }
});

test("hold needs no lock: a writer that died holding the case lock is reported and blocks resume", (t) => {
  const { root, snapshot, lock } = world(t);
  assert.equal(child(root, snapshot, "withCaseLock(root, key, () => process.exit(0));").status, 0);
  const { shift, draining } = holdShift(root, shiftId, backup, now);
  assert.deepEqual([shift.heldAt, draining], [now, [key]]);
  assert.throws(() => lock(() => {}), /LOCK_BUSY/);
  assert.throws(() => resumeShift(root, shiftId, actor, {
    ownerDecisionRef: "approval-2", approvedAt: now + 1, expiresAt, reconciled: true,
  }, now + 2), /LOCK_BUSY/);
  assert.equal(readShift(root, shiftId).heldAt, now);
});

test("a resume lifts only the holds it saw; a hold landing meanwhile or a damaged marker keeps the shift stopped", (t) => {
  const { root } = world(t);
  assert.throws(() => holdShift(root, shiftId, { ...backup, ompSessionId: "other" }, now), /HOLD_DENIED/);
  holdShift(root, shiftId, actor, now);
  holdShift(root, shiftId, backup, now + 1);
  const held = readShift(root, shiftId);
  assert.deepEqual([held.heldAt, held.lastHeldAt], [now, now + 1]);
  const after = updateShiftRecord(root, shiftId, null, () => { holdShift(root, shiftId, backup, now + 2); }, true);
  assert.deepEqual([after.heldAt, after.lastHeldAt], [now + 2, now + 2]);
  const marker = fs.readdirSync(path.join(root, "shifts")).find((name) => name.endsWith(".hold"));
  fs.writeFileSync(path.join(root, "shifts", marker), "{}");
  assert.throws(() => readShift(root, shiftId), /CORRUPT/);
});
