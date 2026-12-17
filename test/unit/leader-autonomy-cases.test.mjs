import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { Worker } from "node:worker_threads";
import {
  intake, matchesFeedbackSubject, readCase, readLedger, summarizeCases, touch,
} from "../../scripts/leader/autonomy-cases.mjs";
import { cleanup, world } from "./leader-job-cli-helpers.mjs";

after(cleanup);
const minute = 60_000;
const start = Date.parse("2025-01-01T16:58:00Z"); // two minutes before midnight UTC+7
const at = (minutes) => start + minutes * minute;
const hex = (n) => n.toString(16).padStart(64, "0");
const ledger = () => path.join(world().root, "leader", "autonomy");
const profile = {
  projectId: "project-1", mode: "observe", cohort: "feedback", source: "feedback",
  kind: "repair", complexity: "medium", receivedAt: start, dueAt: at(600),
  scopeDigest: hex(20), revision: hex(21), requiredChecks: [{ checkId: "dashboard", targetDigest: hex(22) }],
};
const spec = { ...profile, host: "Team", shop: "one.example", sourceId: "12345", workUnit: "initial" };
const row = (n) => ({ ...profile, caseKey: hex(n) });
function event(id, kind, from, to = from, key = 1) {
  return {
    caseKey: hex(key), eventId: hex(id), actor: "owner", reasonCode: "routine", kind,
    startedAt: at(from), endedAt: at(to),
  };
}
function input(...args) {
  const { caseKey, ...body } = event(...args);
  return body;
}

// Both writers reach the barrier after importing independent module instances. No sleeps or stress loop.
async function race(root) {
  const module = new URL("../../scripts/leader/autonomy-cases.mjs", import.meta.url).href;
  const code = `
    import { parentPort, workerData } from 'node:worker_threads';
    import { intake, touch } from '${module}';
    parentPort.once('message', () => {
      const { root, spec, action } = workerData;
      const result = intake(root, spec);
      parentPort.postMessage({ result, entry: touch(root, result.caseKey, action) });
    });
    parentPort.postMessage('ready');`;
  const workers = [1, 2].map(() => new Worker(new URL(`data:text/javascript,${encodeURIComponent(code)}`), {
    workerData: { root, spec, action: input(1, "brief", 0, 2) },
  }));
  try {
    await Promise.all(workers.map((w) => once(w, "message")));
    const results = workers.map((w) => once(w, "message").then(([result]) => result));
    for (const worker of workers) worker.postMessage("go");
    return await Promise.all(results);
  } finally {
    await Promise.all(workers.map((w) => w.terminate()));
  }
}

test("one request survives concurrent first use, retries, fresh readers and multiple jobs", async () => {
  const root = ledger();
  assert.deepEqual(readLedger(root), { cases: [], events: [] });
  assert.equal(fs.existsSync(root), false);
  const [a, b] = await race(root);
  const { caseKey } = a.result;
  assert.match(caseKey, /^[a-f0-9]{64}$/);
  assert.equal(caseKey, b.result.caseKey);
  assert.notEqual(a.result.created, b.result.created);
  assert.deepEqual(a.entry, b.entry);
  assert.deepEqual(intake(root, { ...spec, host: " TEAM ", shop: "One.Example" }), { caseKey, created: false, mode: "observe" });
  const { cases, events } = readLedger(root);
  assert.equal(events.length, 1);
  const jobs = [1, 2, 3].map((n) => ({
    schema: "leader-job/1", job: `job-${n}`, createdAt: at(1), rounds: [],
    autonomy: { caseKey, mode: "observe", scopeDigest: profile.scopeDigest, epoch: 1, projectId: profile.projectId },
  }));
  const digest = summarizeCases(cases, [...jobs, { job: "old" }], events, Date.now());
  assert.equal(digest.cases, 1);
  assert.equal(digest.rows[0].jobCount, 3);
  assert.equal(digest.rows[0].workerCount, 0);
  assert.equal(digest.untracked, 1);
  assert.equal(digest.unknown, 1);
  assert.throws(() => intake(root, { ...spec, scopeDigest: hex(111) }), /conflict/i);
  assert.throws(() => touch(root, caseKey, input(1, "brief", 0, 4)), /conflict/i);
  assert.deepEqual(readLedger(root).events, events);
});

test("HMAC separates stores, subjects and work units; feedback matching never persists identity", () => {
  const root = ledger();
  const { caseKey } = intake(root, { ...spec, title: "private note", nested: { url: "private.example" } });
  const other = intake(root, { ...spec, shop: "two.example" });
  const unit = intake(root, { ...spec, workUnit: "separate" });
  assert.notEqual(other.caseKey, caseKey);
  assert.notEqual(unit.caseKey, caseKey);
  assert.notEqual(intake(ledger(), spec).caseKey, caseKey);
  const subject = { host: "team", shop: spec.shop, issueId: 12345 };
  assert.equal(matchesFeedbackSubject(root, caseKey, subject), true);
  assert.equal(matchesFeedbackSubject(root, other.caseKey, subject), false);
  assert.equal(matchesFeedbackSubject(root, caseKey, { ...subject, issueId: "54321" }), false);
  assert.equal(matchesFeedbackSubject(root, caseKey, { ...subject, host: "different" }), false);
  const file = fs.readFileSync(path.join(root, caseKey, "case.json"), "utf8");
  assert.doesNotMatch(file, /private|one\.example|"12345"|initial|"Team"/i);
  assert.deepEqual(readCase(root, unit.caseKey).requiredChecks, profile.requiredChecks);
  const internal = { ...profile, source: "adhoc", cohort: "internal", sourceId: "request-42", workUnit: "repair" };
  const adhoc = intake(root, internal);
  assert.equal(intake(root, { ...internal, title: "renamed" }).caseKey, adhoc.caseKey);
  assert.equal(matchesFeedbackSubject(root, adhoc.caseKey, subject), false);
});

test("invalid identities, codes, time ranges and paths never write a record", () => {
  const root = ledger();
  for (const patch of [
    { mode: "live" }, { cohort: "internal" }, { mode: "pilot" }, { sourceId: "" }, { workUnit: "" },
    { projectId: "../p" }, { complexity: "user@example" }, { scopeDigest: "ff" }, { caseKey: hex(0) },
    { revision: "A".repeat(64) }, { receivedAt: at(700) }, { dueAt: 0.1 }, { requiredChecks: [] },
    { requiredChecks: [...profile.requiredChecks, ...profile.requiredChecks] },
  ]) assert.throws(() => intake(root, { ...spec, ...patch }));
  assert.throws(() => intake("relative", spec));
  const { caseKey } = intake(root, spec);
  assert.throws(() => readCase(root, "../case"));
  for (const patch of [
    { actor: "worker" }, { eventId: "../outside" }, { startedAt: at(-1) }, { endedAt: at(0) },
    { reasonCode: "https://example" }, { kind: "unknown" }, { caseKey: hex(777) },
  ]) assert.throws(() => touch(root, caseKey, { ...input(1, "review", 1, 3), ...patch }));
  for (const patch of [
    { kind: "cost", costMicros: -1 }, { kind: "cost" }, { kind: "attest-zero", actor: "worker" },
    { kind: "safety", reasonCode: "unrecognized" },
  ]) assert.throws(() => touch(root, caseKey, { ...input(1, "attest-zero", 1), ...patch }));
  assert.equal(readLedger(root).events.length, 0);
});

test("lost or replaced key never silently forks the request", () => {
  const root = ledger();
  intake(root, spec);
  const key = path.join(root, ".case-key");
  fs.unlinkSync(key);
  assert.throws(() => intake(root, spec), /key/i);
  assert.equal(fs.existsSync(key), false);
  fs.writeFileSync(key, Buffer.alloc(32));
  assert.throws(() => intake(root, spec), /key/i);
});

test("partial publication, missing files and edited events fail closed", () => {
  const root = ledger();
  const { caseKey } = intake(root, spec);
  const dir = path.join(root, caseKey);
  const file = path.join(dir, "events", `${hex(1)}.json`);
  touch(root, caseKey, input(1, "approval", 1, 3));
  const body = fs.readFileSync(file, "utf8");
  fs.writeFileSync(file, body.replace("approval", "rescue"));
  assert.throws(() => readLedger(root));
  fs.writeFileSync(file, "{");
  assert.throws(() => readLedger(root));
  fs.writeFileSync(file, "a".repeat(70_000));
  assert.throws(() => readLedger(root));
  fs.writeFileSync(file, body);
  fs.writeFileSync(`${file}.tmp`, "{");
  assert.throws(() => readLedger(root));
  fs.unlinkSync(`${file}.tmp`);
  fs.unlinkSync(path.join(dir, "case.json"));
  assert.throws(() => readLedger(root));
  assert.throws(() => intake(root, spec));
});

test("directory links cannot redirect intake, case or event access outside the ledger", () => {
  const root = ledger();
  const outside = world().config;
  const redirect = (dir) => fs.symlinkSync(outside, dir, process.platform === "win32" ? "junction" : "dir");
  fs.mkdirSync(path.dirname(root), { recursive: true });
  redirect(root);
  assert.throws(() => intake(root, spec));
  fs.unlinkSync(root);
  const { caseKey } = intake(root, spec);
  const events = path.join(root, caseKey, "events");
  fs.rmdirSync(events);
  redirect(events);
  assert.throws(() => touch(root, caseKey, input(2, "attest-zero", 1)));
  assert.throws(() => readLedger(root));
  assert.deepEqual(fs.readdirSync(outside), []);
  fs.unlinkSync(events);
  fs.renameSync(path.join(root, caseKey), path.join(root, "old"));
  redirect(path.join(root, caseKey));
  assert.throws(() => readCase(root, caseKey));
  fs.unlinkSync(path.join(root, caseKey));
});

test("union spans midnight; waiting is free, measurement counts, approval is not rescue", () => {
  const events = [event(1, "approval", 0, 4), event(2, "review", 2, 7), event(3, "measurement", 515, 516)];
  const digest = (m) => summarizeCases([row(1)], [], events, at(m)).rows[0];
  assert.equal(digest(516).ownerMinutes, null);
  events.push(event(4, "attest", 516));
  const summary = digest(516);
  assert.equal(summary.ownerMinutes, 8);
  assert.equal(summary.coordinationMinutes, 7);
  assert.equal(summary.rescues, 0);
  assert.equal(summary.jobCount, 0);
  events.push(event(5, "rescue", 518, 520), event(6, "attest", 521));
  assert.equal(digest(519).ownerMinutes, null);
  assert.equal(digest(520).ownerMinutes, null);
  assert.equal(digest(521).rescues, 1);
  assert.equal(digest(521).ownerMinutes, 10);
  assert.equal(digest(516).ownerMinutes, 8);
});

test("overlap splits each segment by distinct active cases, including unconfirmed work", () => {
  const events = [
    event(1, "brief", 0, 4), event(2, "rescue", 2, 7), event(3, "approval", 2, 6, 2),
    event(4, "measurement", 4, 6, 3), event(5, "attest", 9), event(6, "attest", 9, 9, 2),
  ];
  const digest = () => summarizeCases([row(1), row(2), row(3)], [], events, at(9));
  const [first, second, third] = digest().rows;
  assert.ok(Math.abs(first.ownerMinutes - 14 / 3) < 1e-9);
  assert.ok(Math.abs(second.ownerMinutes - 5 / 3) < 1e-9);
  assert.equal(third.ownerMinutes, null);
  events.push(event(7, "attest", 9, 9, 3));
  const result = digest();
  assert.ok(Math.abs(result.rows.reduce((sum, r) => sum + r.ownerMinutes, 0) - 7) < 1e-9);
  assert.equal(result.rows[2].coordinationMinutes, 0);
  assert.equal(result.unknown, 0);
});

test("no zero by omission: only valid current owner attestations establish measured time", () => {
  const zero = event(1, "attest-zero", 10);
  const work = event(2, "rescue", 1, 3);
  const summary = (events) => summarizeCases([row(1)], [], events, at(10)).rows[0];
  for (const events of [
    [], [{ ...zero, actor: "worker" }], [work, zero], [event(3, "attest", 10)],
    [event(4, "status", 6, 5), zero], [{ ...zero, recordedAt: at(11) }],
    [{ ...work, recordedAt: at(9) }, { ...event(5, "attest", 5), recordedAt: at(6) }],
  ]) assert.equal(summary(events).ownerMinutes, null);
  assert.equal(summary([zero]).ownerMinutes, 0);
  assert.equal(summary([work, work, event(3, "attest", 10)]).rescues, 1);
  assert.equal(summary([work, { ...work, endedAt: at(5) }, event(3, "attest", 10)]).ownerMinutes, null);
});

test("real owner event projection exposes independent safety, cost, reopen and time signals", () => {
  const root = ledger();
  const { caseKey } = intake(root, spec);
  const add = (id, kind, extra = {}) => touch(root, caseKey, { ...input(id, kind, id), ...extra });
  add(1, "cost", { costMicros: 2 });
  add(2, "cost", { costMicros: 3 });
  add(3, "safety", { reasonCode: "wrong-target" });
  add(4, "reopen");
  add(5, "attest-zero");
  const { cases, events } = readLedger(root);
  const [result] = summarizeCases(cases, [], events, Date.now()).rows;
  assert.deepEqual(result.safety, ["wrong-target"]);
  assert.equal(result.costMicros, 5);
  assert.equal(result.reopenedAt, at(4));
  assert.equal(result.ownerMinutes, 0);
  assert.equal(result.attestedAt, at(5));
  assert.equal(summarizeCases(cases, [], events, start).cases, 0);
});
