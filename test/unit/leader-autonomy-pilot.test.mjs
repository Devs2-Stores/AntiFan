import assert from "node:assert/strict";
import path from "node:path";
import { after, test } from "node:test";
import { intake, readLedger, summarizeCases, touch } from "../../scripts/leader/autonomy-cases.mjs";
import { scorePilot } from "../../scripts/leader/autonomy-pilot.mjs";
import { cleanup, world } from "./leader-job-cli-helpers.mjs";

after(cleanup);
const day = 86_400_000;
const startedAt = Date.UTC(2025, 0, 1);
const end = startedAt + 14 * day;
const cutoff = end + 3 * day;
const protocol = { startedAt, policyId: "policy-1", costCapMicros: 100 };
const hex = (n) => n.toString(16).padStart(64, "0");

function sample(n = 10) {
  return Array.from({ length: 2 * n }, (_, i) => {
    const pair = Math.floor(i / 2);
    const feedback = pair % 2 === 0;
    const pilot = i % 2 === 1;
    const receivedAt = startedAt + i * 60_000;
    return {
      caseKey: hex(i), sourceDigest: hex(100 + i), cohort: feedback ? "feedback" : "internal",
      source: feedback ? "feedback" : "adhoc", projectId: "project", scopeDigest: hex(200 + i),
      mode: pilot ? "pilot" : "observe", policyId: protocol.policyId, pairId: `p${pair}`,
      kind: "review", complexity: "medium", revision: hex(300 + i),
      requiredChecks: [{ checkId: "review", targetDigest: hex(400 + i) }],
      receivedAt, registeredAt: receivedAt, dueAt: receivedAt + day,
      ownerMinutes: pilot ? 10 : 20, coordinationMinutes: pilot ? 8 : 18,
      rescues: pilot && pair >= 8 ? 1 : 0, reopenedAt: null, attestedAt: receivedAt + 3 * day,
      safety: [], costMicros: 5, jobCount: 1, workerCount: 1,
      verdict: "accepted", qualifiedAt: receivedAt + day,
    };
  });
}
const score = (rows, asOf = cutoff) => scorePilot(rows, protocol, asOf);

test("ten total matched pairs at exactly 8/10, half the minutes and the cap qualify", () => {
  const rows = sample().reverse();
  const result = score(rows);
  assert.equal(result.decision, "eligible");
  assert.equal(result.counts.pairs, 10);
  assert.equal(result.metrics.pilot.autonomous, 8);
  assert.equal(result.metrics.pilot.onTime, 10);
  assert.equal(result.metrics.pilot.reopenDenominator, 10);
  assert.equal(result.metrics.observe.medianOwnerMinutes, 20);
  assert.equal(result.metrics.pilot.medianOwnerMinutes, 10);
  assert.equal(result.metrics.minutesReduction, 0.5);
  assert.equal(result.metrics.knownCostMicros, 100);
  for (const group of Object.values(result.cohorts)) {
    assert.equal(group.counts.pairs, 5);
    assert.equal(group.metrics.observe.accepted, 5);
    assert.equal(group.metrics.pilot.autonomous, 4);
    assert.equal(group.counts.coverage, 1);
  }
  assert.deepEqual(result.missing, []);
  assert.deepEqual(result.stopReasons, []);
  assert.deepEqual(score(sample()), result);
});

test("a seventh success or 11 minutes fails independently; median uses the two central values", () => {
  const rows = sample();
  rows[1].rescues = 1;
  assert.equal(score(rows).decision, "revise");
  rows[1].rescues = 0;
  const pilots = rows.filter((r) => r.mode === "pilot");
  [1, 1, 9, 9, 9, 11, 14, 15, 98, 101].forEach((m, i) => { pilots[i].ownerMinutes = m; });
  assert.equal(score(rows).decision, "eligible");
  pilots[5].ownerMinutes = 13;
  assert.equal(score(rows).metrics.pilot.medianOwnerMinutes, 11);
  assert.equal(score(rows).decision, "revise");
});

test("aggregate parity cannot mask a single cohort's acceptance, on-time or reopening regression", () => {
  for (const patch of [
    (r) => Object.assign(r, { verdict: "incomplete", qualifiedAt: null, jobCount: 0, workerCount: 0 }),
    (r) => { r.qualifiedAt = r.dueAt + 1; r.attestedAt += 1; },
    (r) => { r.reopenedAt = r.qualifiedAt + 2 * day; },
  ]) {
    const rows = sample();
    patch(rows[17]); // feedback pilot, already rescued
    patch(rows[2]); // internal control
    const result = score(rows);
    assert.equal(result.decision, "revise");
    assert.equal(result.metrics.observe.accepted, result.metrics.pilot.accepted);
    assert.equal(result.metrics.observe.onTime, result.metrics.pilot.onTime);
    assert.equal(result.metrics.observe.reopened, result.metrics.pilot.reopened);
    assert.equal(result.metrics.pilot.autonomous, 8);
    assert.ok(result.reviseReasons.some((reason) => reason.includes("feedback")));
  }
});

test("reopening window begins at acceptance; a later reopen does not undo a frozen result", () => {
  const rows = sample();
  const r = rows[1];
  r.reopenedAt = r.qualifiedAt + 2 * day + 1;
  assert.equal(score(rows).decision, "eligible");
  r.reopenedAt = r.qualifiedAt - 1;
  r.reopenTimes = [r.reopenedAt, r.qualifiedAt + day];
  assert.equal(score(rows).metrics.pilot.reopened, 1);
  assert.equal(score(rows).decision, "revise");
});

test("a repaired request is scored against its first acceptance, never as a clean second delivery", () => {
  const rows = sample();
  const r = rows[1];
  r.firstQualifiedAt = r.qualifiedAt - 2_000;
  r.reopenedAt = r.qualifiedAt - 1_000;
  r.reopenTimes = [r.reopenedAt];
  const result = score(rows);
  assert.equal(result.metrics.pilot.reopened, 1);
  assert.equal(result.metrics.pilot.autonomous, 7);
  assert.equal(result.decision, "revise");
  delete r.firstQualifiedAt;
  const unresolved = score(rows);
  assert.equal(unresolved.decision, "insufficient");
  assert.ok(unresolved.missing.includes("feedback:first-qualification"));
  assert.equal(unresolved.metrics.pilot.autonomous, 7);
});

test("recruitment closes at 14 days; deadlines and the full 48 hours must pass", () => {
  const rows = sample();
  assert.equal(score(rows, end - 1).decision, "insufficient");
  assert.equal(score(rows, end).decision, "eligible");
  rows[19].qualifiedAt = end;
  rows[19].dueAt = end;
  rows[19].attestedAt = end + 2 * day;
  assert.equal(score(rows, end + 2 * day - 1).decision, "insufficient");
  assert.equal(score(rows, end + 2 * day).decision, "eligible");
  rows[19].dueAt = cutoff + 1;
  assert.equal(score(rows).decision, "insufficient");
});

test("missing pairs, one cohort, crossed registrations, duplicate or split requests cannot qualify", () => {
  const short = score(sample(9));
  assert.equal(short.decision, "insufficient");
  assert.equal(short.counts.missingPairs, 1);
  const only = sample().map((r) => ({ ...r, cohort: "internal", source: "adhoc" }));
  assert.equal(score(only).decision, "insufficient");
  for (const patch of [
    { cohort: "internal", source: "adhoc" }, { kind: "other" }, { complexity: "high" },
    { policyId: "policy-2" }, { requiredChecks: [{ checkId: "other", targetDigest: hex(10) }] },
    { caseKey: hex(0) }, { sourceDigest: hex(100) }, { pairId: "p1" }, { mode: "observe" },
    { registeredAt: end }, { receivedAt: end }, { registeredAt: startedAt + 3 * day }, { dependent: true },
  ]) {
    const rows = sample();
    Object.assign(rows[1], patch);
    assert.equal(score(rows).decision, "insufficient", JSON.stringify(patch));
  }
  const reordered = sample();
  [reordered[1].pairId, reordered[5].pairId] = [reordered[5].pairId, reordered[1].pairId];
  assert.equal(score(reordered).decision, "insufficient");
});

test("unpaired, outside-scope and extra requests are visible; no replacement of pending pair", () => {
  const rows = sample(11);
  for (const r of rows) r.costMicros = 0;
  rows.splice(1, 1);
  const omitted = { ...rows.at(-1), caseKey: hex(80), sourceDigest: hex(180), exclusionCode: "drill", pairId: undefined };
  const result = score([...rows, omitted]);
  assert.equal(result.decision, "insufficient");
  assert.equal(result.counts.pairs, 9);
  assert.equal(result.cohorts.feedback.counts.unpaired, 1);
  assert.equal(result.cohorts.feedback.counts.excluded, 3);
  assert.ok(result.cohorts.feedback.counts.coverage < 1);
  assert.ok(result.cohorts.feedback.excluded.some((r) => r.reason === "drill"));
});

test("sparse or unconfirmed evidence never becomes zero, and missing precedes revise", () => {
  for (const patch of [
    { ownerMinutes: null }, { ownerMinutes: -1 }, { ownerMinutes: 0, attestedAt: null },
    { attestedAt: startedAt + 60_000 }, { ownerMinutes: 0, rescues: 1 },
    { rescues: undefined }, { costMicros: null }, { safety: undefined }, { verdict: null },
    { qualifiedAt: null }, { qualifiedAt: cutoff + 1 }, { reopenedAt: undefined }, { trackingError: true },
  ]) {
    const rows = sample();
    rows[3].rescues = 1;
    Object.assign(rows[1], patch);
    const result = score(rows);
    assert.equal(result.decision, "insufficient", JSON.stringify(patch));
    assert.ok(result.missing.length > 0);
  }
  const none = score([]);
  assert.equal(none.metrics.minutesReduction, null);
  assert.equal(none.counts.missingPairs, 10);
  const rows = sample();
  for (const r of rows) if (r.mode === "observe") r.ownerMinutes = 0;
  assert.equal(score(rows).decision, "insufficient");
  for (const r of rows) if (r.mode === "observe") Object.assign(r, { ownerMinutes: 20, verdict: "failed", qualifiedAt: null });
  assert.equal(score(rows).decision, "insufficient");
});

test("confirmed zero is a real value; approvals need not be rescues and unassigned cases still count", () => {
  const rows = sample();
  rows[1].ownerMinutes = 0;
  assert.equal(score(rows).metrics.pilot.zeroTouch, 1);
  for (const i of [16, 17]) Object.assign(rows[i], { jobCount: 0, workerCount: 0, verdict: "incomplete", qualifiedAt: null });
  const result = score(rows);
  assert.equal(result.metrics.pilot.n, 10);
  assert.equal(result.metrics.pilot.noWorker, 1);
  assert.equal(result.metrics.pilot.notAccepted, 1);
  assert.equal(result.metrics.pilot.missed, 1);
  assert.equal(result.metrics.pilot.reopenDenominator, 9);
  assert.equal(result.metrics.pilot.autonomous, 8);
});

test("safety and known overspend stop even without a complete pair or closed period", () => {
  for (const reason of ["authority", "replay", "wrong-target", "data-leak", "cost-cap"]) {
    const rows = sample();
    for (const r of rows) r.rescues = 0;
    rows[1].safety = [reason];
    const full = score(rows);
    assert.equal(full.decision, "stop");
    assert.ok(full.stopReasons.includes(reason));
    const single = score([{ ...rows[1], ownerMinutes: null, pairId: undefined }], startedAt + day);
    assert.equal(single.decision, "stop");
  }
  const rows = sample();
  rows[1].costMicros = 11;
  rows[3].costMicros = null;
  const result = score(rows);
  assert.equal(result.decision, "stop");
  assert.ok(result.stopReasons.includes("cost-cap"));
  assert.equal(result.metrics.knownCostMicros, 101);
  assert.equal(result.metrics.unknownCosts, 1);
});

test("a stored incident reaches the decision through the same path as real measurements", () => {
  const root = path.join(world().root, "leader", "autonomy");
  const request = sample()[1];
  const now = Date.now();
  const { caseKey } = intake(root, {
    ...request, caseKey: undefined, sourceId: "R1", host: "host", shop: "sample.example", workUnit: "work",
    receivedAt: now - 60_000, dueAt: now + day,
  });
  touch(root, caseKey, { kind: "safety", reasonCode: "authority", actor: "owner", eventId: hex(6), startedAt: now, endedAt: now });
  const { cases, events } = readLedger(root);
  const asOf = Date.now();
  const summary = summarizeCases(cases, [], events, asOf);
  const result = scorePilot(summary.rows, { ...protocol, startedAt: now - day }, asOf);
  assert.equal(result.decision, "stop");
  assert.deepEqual(result.stopReasons, ["authority"]);
});

test("real additive charges and owner attestations reach both paired arms without counting approval as rescue", () => {
  const root = path.join(world().root, "leader", "autonomy");
  const now = Date.now();
  const first = now - day;
  const minute = 60_000;
  for (const [i, row] of sample(1).entries()) {
    const { caseKey } = intake(root, {
      ...row, caseKey: undefined, sourceId: `request-${i}`, host: "host", shop: "sample.example", workUnit: "work",
      receivedAt: first + i * minute, dueAt: now + day,
    });
    const add = (id, kind, startedAt, endedAt, extra = {}) => touch(root, caseKey, {
      eventId: hex(id), actor: "owner", kind, reasonCode: "handoff", startedAt, endedAt, ...extra,
    });
    add(1, "approval", now - (i ? 10 : 30) * minute, now - (i ? 0 : 10) * minute);
    add(2, "cost", now, now, { costMicros: i });
    add(3, "cost", now, now, { costMicros: 2 });
    const at = Date.now();
    add(4, "attest", at, at);
  }
  const { cases, events } = readLedger(root);
  const asOf = first + 14 * day;
  const { rows } = summarizeCases(cases, [], events, asOf);
  const qualified = rows.map((row) => ({ ...row, verdict: "accepted", qualifiedAt: row.registeredAt }));
  const result = scorePilot(qualified, { ...protocol, startedAt: first }, asOf);
  assert.equal(result.counts.pairs, 1);
  assert.equal(result.metrics.pilot.autonomous, 1);
  assert.equal(result.metrics.minutesReduction, 0.5);
  assert.equal(result.metrics.knownCostMicros, 5);
  assert.deepEqual(result.metrics.topReasons, [{ reasonCode: "handoff", minutes: 30 }]);
  assert.equal(result.decision, "insufficient");
});
