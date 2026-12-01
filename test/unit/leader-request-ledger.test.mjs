// leader-request-ledger.test.mjs - unit + CLI tests for --request-id idempotency and LJ request-show.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, describe, test } from "node:test";

import {
  canonicalParamsHash,
  checkIdempotentRequest,
  IDEMPOTENT_COMMANDS,
  readRequestId,
  recordRequest,
  showRequest,
  validateRequestId,
} from "../../scripts/leader/request-ledger.mjs";
import { cleanup, cli, cliRaw, dispatch, initJob, settle, verifiedJob, world, writeReport, writeRun } from "./leader-job-cli-helpers.mjs";

after(cleanup);

function makePrompt(w, j, n = 1) {
  const file = path.join(w.root, `prompt-${path.basename(j.dir)}-${n}.md`);
  fs.writeFileSync(file, `Việc của vòng ${n}. issue ${j.job().subject.issueId} host Taiz shop s.example.\nGhi report vào {{REPORT_PATH}}\n`);
  return file;
}

function makeDashboardEvidence(w, name = "dash-ev.json") {
  const file = path.join(w.root, name);
  fs.writeFileSync(file, JSON.stringify({ ok: true, value: { found: true, commentsSource: "getComments", commentCount: 1 } }));
  return file;
}

function adhocVerifiedJob(w, slug = "adhoc-idemp") {
  const r = cli(w, ["init", "--kind", "adhoc", "--slug", slug]);
  assert.equal(r.code, 0, r.stderr);
  const dir = r.last.jobDir;
  const prompt = r.last.promptPath;
  fs.writeFileSync(prompt, fs.readFileSync(prompt, "utf8").replace("{{TASK}}", "Kiểm tra idempotency cho close."));
  writeRun(w, "terminal-7", { runSeq: 0, state: "idle" });
  const d = cli(w, ["dispatch", "--job", dir, "--worker", "terminal-7", "--prompt", prompt]);
  assert.equal(d.code, 0, d.stderr);
  settle(w, { dir }, "terminal-7", 1);
  const job = JSON.parse(fs.readFileSync(path.join(dir, "job.json"), "utf8"));
  const json = { schema: "leader-report/1", status: "DONE", job: job.job, key: job.slug, round: 1, summary: "ok", notChecked: ["none"] };
  fs.writeFileSync(job.rounds[0].reportPath, `STATUS: DONE\n\nprose\n\n\`\`\`json\n${JSON.stringify(json, null, 2)}\n\`\`\`\n`);
  assert.equal(cli(w, ["validate-report", "--job", dir]).code, 0);
  assert.equal(cli(w, ["record", "--job", dir, "--round", "1", "--kind", "adhoc", "--status", "PASS", "--note", "ok"]).code, 0);
  fs.rmSync(path.join(w.runs, "terminal-7.json"), { force: true });
  return { dir, job: () => JSON.parse(fs.readFileSync(path.join(dir, "job.json"), "utf8")) };
}

describe("request-ledger module", () => {
  test("IDEMPOTENT_COMMANDS and validateRequestId rules", () => {
    assert.deepEqual([...IDEMPOTENT_COMMANDS].sort(), ["answer", "approve", "close", "dispatch", "record"]);
    for (const good of ["req-1", "a1b2c3_d.e:f@g/h", "550e8400-e29b-41d4-a716-446655440000", "x".repeat(128)]) {
      assert.equal(validateRequestId(good).ok, true, good);
    }
    for (const bad of ["", "has space", "line\nbreak", "bad$char", "x".repeat(129), "__proto__", "constructor", "prototype", null, 123]) {
      assert.equal(validateRequestId(bad).ok, false, String(bad));
    }
  });

  test("readRequestId handles absence, duplicate flag, and invalid value", () => {
    assert.deepEqual(readRequestId(new Map()), { present: false, id: null });
    assert.deepEqual(readRequestId(new Map([["request-id", ["req-1"]]])), { present: true, id: "req-1" });
    assert.match(readRequestId(new Map([["request-id", ["a", "b"]]])).error, /only be given once/);
    assert.match(readRequestId(new Map([["request-id", ["bad id"]]])).error, /1-128 characters/);
  });

  test("canonicalParamsHash normalizes order, transport flags, paths, bools, and repeatable sets", () => {
    const h1 = canonicalParamsHash("dispatch", new Map([
      ["job", ["E:/jobs/j1"]],
      ["request-id", ["r1"]],
      ["runs-dir", ["E:/runs-a"]],
      ["sessions-dir", ["E:/sess-a"]],
      ["worker", ["terminal-7"]],
      ["tier", ["standard"]],
      ["prompt", ["E:\\Temp\\p.md"]],
      ["cap", ["spend=10", "joins=2"]],
      ["forbid", ["b", "a"]],
      ["allow-busy", [false]],
    ]));
    const h2 = canonicalParamsHash("dispatch", new Map([
      ["forbid", ["a", "b"]],
      ["cap", ["joins=2", "spend=10"]],
      ["prompt", ["E:/Temp/p.md/"]],
      ["tier", ["standard"]],
      ["worker", ["terminal-7"]],
      ["job", ["E:/jobs/j1/"]],
      ["request-id", ["r2"]],
      ["runs-dir", ["E:/runs-b"]],
      ["sessions-dir", ["E:/sess-b"]],
    ]));
    assert.equal(h1, h2);

    const hWithBool = canonicalParamsHash("dispatch", new Map([
      ["worker", ["terminal-7"]],
      ["tier", ["standard"]],
      ["prompt", ["E:/Temp/p.md"]],
      ["allow-busy", [true]],
    ]));
    assert.notEqual(h1, hWithBool);

    // `note` preserves order while `evidence` is order-insensitive.
    const n1 = canonicalParamsHash("record", new Map([["note", ["first", "second"]], ["evidence", ["E:\\a.json", "E:/b.json/"]]]));
    const n2 = canonicalParamsHash("record", new Map([["evidence", ["E:/b.json", "E:/a.json"]], ["note", ["first", "second"]]]));
    const n3 = canonicalParamsHash("record", new Map([["evidence", ["E:/a.json", "E:/b.json"]], ["note", ["second", "first"]]]));
    assert.equal(n1, n2);
    assert.notEqual(n1, n3);
  });

  test("checkIdempotentRequest / recordRequest / showRequest handle legacy and malformed job.requests", () => {
    const legacyJob = { job: "261202-0001-x", rounds: [] };
    assert.deepEqual(showRequest(legacyJob, "req-1"), {
      ok: true,
      requestId: "req-1",
      applied: false,
      command: null,
      at: null,
      receipt: null,
    });
    assert.equal(showRequest(legacyJob, "bad id").ok, false);

    const malformed = { job: "261202-0002-x", requests: [] };
    const ctx = checkIdempotentRequest(malformed, "approve", new Map([["request-id", ["app-1"]]]));
    assert.equal(ctx.mode, "record");
    const saved = recordRequest(malformed, ctx, { cmd: "approve", ok: true, replayed: true }, 12345);
    assert.equal(saved.requestId, "app-1");
    assert.equal("replayed" in saved, false);
    assert.equal(malformed.requests["app-1"].at, 12345);
    assert.equal("replayed" in malformed.requests["app-1"].receipt, false);

    const replay = checkIdempotentRequest(malformed, "approve", new Map([["request-id", ["app-1"]]]));
    assert.equal(replay.mode, "replay");
    assert.equal(replay.receipt.replayed, true);
    assert.equal(replay.receipt.requestId, "app-1");

    const diffParams = checkIdempotentRequest(malformed, "approve", new Map([["request-id", ["app-1"]], ["force", [true]]]));
    assert.equal(diffParams.mode, "conflict");
    assert.equal(diffParams.code, 2);

    const diffCmd = checkIdempotentRequest(malformed, "close", new Map([["request-id", ["app-1"]]]));
    assert.equal(diffCmd.mode, "conflict");
    assert.equal(diffCmd.code, 2);
  });
});

describe("CLI idempotency end-to-end", () => {
  test("without --request-id preserves existing behavior and creates no job.requests", () => {
    const w = world();
    const j = initJob(w, "no-req", "10");
    assert.equal(j.job().requests, undefined);

    const showMissing = cli(w, ["request-show", "--job", j.dir, "--request-id", "req-0"]);
    assert.equal(showMissing.code, 0, showMissing.stderr);
    assert.equal(showMissing.last.cmd, "request-show");
    assert.equal(showMissing.last.applied, false);
    assert.equal(showMissing.last.command, null);
    assert.equal(showMissing.last.at, null);
    assert.equal(showMissing.last.receipt, null);

    verifiedJob(w, j, "terminal-7");
    assert.equal(cli(w, ["approve", "--job", j.dir]).code, 0);
    assert.equal(j.job().requests, undefined);
  });

  test("dispatch --request-id replays same params, rejects conflicts, and ignores refused calls", () => {
    const w = world();
    const j = initJob(w, "disp", "20");
    const prompt = makePrompt(w, j, 1);

    // Refused call (worker busy) does not consume the request id.
    writeRun(w, "terminal-7", { state: "running", runSeq: 1 });
    const refused = cliRaw(w, ["dispatch", "--job", j.dir, "--worker", "terminal-7", "--prompt", prompt, "--tier", "standard", "--request-id", "req-d1"]);
    assert.equal(refused.code, 4);
    assert.equal(j.job().rounds.length, 0);
    assert.equal(j.job().requests, undefined);
    const showBefore = cliRaw(w, ["request-show", "--job", j.dir, "--request-id", "req-d1"]);
    assert.equal(showBefore.code, 0);
    assert.equal(showBefore.last.applied, false);

    // Worker goes idle; same request-id succeeds and records into job.requests.
    writeRun(w, "terminal-7", { state: "idle", runSeq: 1 });
    const d1 = cliRaw(w, ["dispatch", "--job", j.dir, "--worker", "terminal-7", "--prompt", prompt, "--tier", "standard", "--request-id", "req-d1"]);
    assert.equal(d1.code, 0, d1.stderr);
    assert.equal(d1.last.round, 1);
    assert.equal(d1.last.requestId, "req-d1");
    assert.equal(d1.last.replayed, undefined);

    const jobAfterFirst = j.job();
    assert.equal(jobAfterFirst.rounds.length, 1);
    assert.equal(jobAfterFirst.requests["req-d1"].command, "dispatch");
    assert.equal(typeof jobAfterFirst.requests["req-d1"].at, "number");
    assert.equal(jobAfterFirst.requests["req-d1"].receipt.round, 1);
    assert.equal(jobAfterFirst.requests["req-d1"].receipt.replayed, undefined);

    const showAfter = cliRaw(w, ["request-show", "--job", j.dir, "--request-id", "req-d1"]);
    assert.equal(showAfter.code, 0, showAfter.stderr);
    assert.equal(showAfter.last.applied, true);
    assert.equal(showAfter.last.command, "dispatch");
    assert.equal(showAfter.last.at, jobAfterFirst.requests["req-d1"].at);
    assert.deepEqual(showAfter.last.receipt, jobAfterFirst.requests["req-d1"].receipt);

    // Replay with reordered flags and slash-normalized prompt path, even while worker is running again.
    writeRun(w, "terminal-7", { state: "running", runSeq: 2 });
    const altPrompt = prompt.replace(/\\/g, "/");
    const d2 = cliRaw(w, ["dispatch", "--tier", "standard", "--request-id", "req-d1", "--prompt", altPrompt, "--worker", "terminal-7", "--job", j.dir]);
    assert.equal(d2.code, 0, d2.stderr);
    assert.equal(d2.last.replayed, true);
    assert.equal(d2.last.round, 1);
    assert.equal(d2.last.input, d1.last.input);
    assert.equal(d2.last.dispatchedAt, d1.last.dispatchedAt);
    assert.equal(j.job().rounds.length, 1);
    assert.equal(j.job().updatedAt, jobAfterFirst.updatedAt);

    // Same id with different params or different command exits 2 with request-show hint.
    const diffWorker = cliRaw(w, ["dispatch", "--job", j.dir, "--worker", "terminal-8", "--prompt", prompt, "--tier", "standard", "--request-id", "req-d1"]);
    assert.equal(diffWorker.code, 2);
    assert.match(diffWorker.stderr, /different parameters/);
    assert.match(diffWorker.stderr, /next:.*request-show/);
    assert.equal(j.job().rounds.length, 1);

    const diffTier = cliRaw(w, ["dispatch", "--job", j.dir, "--worker", "terminal-7", "--prompt", prompt, "--tier", "deep", "--request-id", "req-d1"]);
    assert.equal(diffTier.code, 2);

    const diffCmd = cliRaw(w, ["approve", "--job", j.dir, "--request-id", "req-d1"]);
    assert.equal(diffCmd.code, 2);
    assert.match(diffCmd.stderr, /already used for dispatch/);
  });

  test("record --request-id replays PASS (even after evidence removal) and FAIL (exit 1 first, exit 0 replay)", () => {
    const w = world();
    const j = initJob(w, "rec", "30");
    assert.equal(dispatch(w, j, "terminal-7").code, 0);
    assert.equal(settle(w, j, "terminal-7", 1).code, 0);
    writeReport(j, 1);
    assert.equal(cli(w, ["validate-report", "--job", j.dir]).code, 0);

    // Record FAIL first: exits 1 and persists request entry.
    const fail1 = cliRaw(w, ["record", "--job", j.dir, "--round", "1", "--kind", "dashboard", "--status", "FAIL", "--note", "missing comment", "--request-id", "rec-fail"]);
    assert.equal(fail1.code, 1);
    assert.equal(fail1.last.ok, false);
    assert.equal(fail1.last.status, "FAIL");
    assert.equal(fail1.last.replayed, undefined);

    const showFail = cliRaw(w, ["request-show", "--job", j.dir, "--request-id", "rec-fail"]);
    assert.equal(showFail.last.applied, true);
    assert.equal(showFail.last.receipt.status, "FAIL");

    const fail2 = cliRaw(w, ["record", "--job", j.dir, "--round", "1", "--kind", "dashboard", "--status", "FAIL", "--note", "missing comment", "--request-id", "rec-fail"]);
    assert.equal(fail2.code, 0, fail2.stderr);
    assert.equal(fail2.last.replayed, true);
    assert.equal(fail2.last.status, "FAIL");

    const conflictStatus = cliRaw(w, ["record", "--job", j.dir, "--round", "1", "--kind", "dashboard", "--status", "PASS", "--note", "missing comment", "--request-id", "rec-fail"]);
    assert.equal(conflictStatus.code, 2);

    // Record PASS with explicit evidence file, then delete file and replay.
    const evFile = makeDashboardEvidence(w);
    const pass1 = cliRaw(w, ["record", "--job", j.dir, "--round", "1", "--kind", "dashboard", "--status", "PASS", "--evidence", evFile, "--note", "ok", "--request-id", "rec-pass"]);
    assert.equal(pass1.code, 0, pass1.stderr);
    assert.equal(pass1.last.state, "verified");
    const updated1 = j.job().updatedAt;

    fs.rmSync(evFile);
    const pass2 = cliRaw(w, ["record", "--job", j.dir, "--round", "1", "--kind", "dashboard", "--status", "PASS", "--evidence", evFile.replace(/\\/g, "/"), "--note", "ok", "--request-id", "rec-pass"]);
    assert.equal(pass2.code, 0, pass2.stderr);
    assert.equal(pass2.last.replayed, true);
    assert.equal(pass2.last.state, "verified");
    assert.equal(j.job().updatedAt, updated1);

    const conflictNote = cliRaw(w, ["record", "--job", j.dir, "--round", "1", "--kind", "dashboard", "--status", "PASS", "--evidence", evFile, "--note", "other", "--request-id", "rec-pass"]);
    assert.equal(conflictNote.code, 2);
  });

  test("answer --request-id replays safely even after state left needs_input", () => {
    const w = world();
    const j = initJob(w, "ans", "40");
    assert.equal(dispatch(w, j, "terminal-7").code, 0);
    assert.equal(settle(w, j, "terminal-7", 1).code, 0);
    writeReport(j, 1, { status: "NEEDS_INPUT", needsInput: { question: "Chọn?", options: ["Cách 1", "Cách 2"] } });
    assert.equal(cli(w, ["validate-report", "--job", j.dir]).code, 0);
    assert.equal(j.job().state, "needs_input");

    const a1 = cliRaw(w, ["answer", "--job", j.dir, "--text", "dùng cách 2", "--choice", "Cách 2", "--request-id", "ans-1"]);
    assert.equal(a1.code, 0, a1.stderr);
    assert.equal(a1.last.state, "dispatched");
    const job1 = j.job();
    assert.equal(job1.answers.length, 1);

    const a2 = cliRaw(w, ["answer", "--job", j.dir, "--text", "dùng cách 2", "--choice", "Cách 2", "--request-id", "ans-1"]);
    assert.equal(a2.code, 0, a2.stderr);
    assert.equal(a2.last.replayed, true);
    assert.equal(a2.last.message, a1.last.message);
    assert.equal(j.job().answers.length, 1);
    assert.equal(j.job().rounds[0].dispatchedAt, job1.rounds[0].dispatchedAt);

    const conflict = cliRaw(w, ["answer", "--job", j.dir, "--text", "dùng cách 1", "--choice", "Cách 1", "--request-id", "ans-1"]);
    assert.equal(conflict.code, 2);
  });

  test("approve --request-id replays without minting a new closeToken", () => {
    const w = world();
    const j = initJob(w, "app", "50");
    verifiedJob(w, j, "terminal-7");

    const ap1 = cliRaw(w, ["approve", "--job", j.dir, "--request-id", "app-1"]);
    assert.equal(ap1.code, 0, ap1.stderr);
    assert.equal(ap1.last.state, "user-approved");
    const job1 = j.job();
    const token1 = job1.approval.closeToken;
    const approvedAt1 = job1.approvedAt;

    const ap2 = cliRaw(w, ["approve", "--job", j.dir, "--request-id", "app-1"]);
    assert.equal(ap2.code, 0, ap2.stderr);
    assert.equal(ap2.last.replayed, true);
    assert.equal(j.job().approval.closeToken, token1);
    assert.equal(j.job().approvedAt, approvedAt1);

    const conflict = cliRaw(w, ["approve", "--job", j.dir, "--force", "--request-id", "app-1"]);
    assert.equal(conflict.code, 2);
    assert.equal(j.job().approval.closeToken, token1);
  });

  test("close --request-id replays stored receipt including lesson and rejects flag changes", () => {
    const w = world();
    const j = adhocVerifiedJob(w, "cls");

    const c1 = cliRaw(w, ["close", "--job", j.dir, "--request-id", "cls-1"]);
    assert.equal(c1.code, 0, c1.stderr);
    assert.equal(c1.last.state, "closed");
    assert.equal(c1.last.replayed, undefined);
    const job1 = j.job();
    assert.equal(job1.requests["cls-1"].receipt.lesson.at, c1.last.lesson.at);

    const c2 = cliRaw(w, ["close", "--job", j.dir, "--request-id", "cls-1"]);
    assert.equal(c2.code, 0, c2.stderr);
    assert.equal(c2.last.replayed, true);
    assert.equal(c2.last.state, "closed");
    assert.deepEqual(c2.last.lesson, c1.last.lesson);
    assert.equal(j.job().closedAt, job1.closedAt);

    const conflict = cliRaw(w, ["close", "--job", j.dir, "--force", "--request-id", "cls-1"]);
    assert.equal(conflict.code, 2);
  });

  test("CLI rejects invalid --request-id and incomplete request-show usage with exit 2", () => {
    const w = world();
    const j = initJob(w, "bad", "60");
    const prompt = makePrompt(w, j, 1);

    for (const badId of ["", "bad space", "__proto__"]) {
      const r = cliRaw(w, ["dispatch", "--job", j.dir, "--worker", "terminal-7", "--prompt", prompt, "--tier", "standard", "--request-id", badId]);
      assert.equal(r.code, 2, `expected exit 2 for ${JSON.stringify(badId)}`);
    }
    const dup = cliRaw(w, ["approve", "--job", j.dir, "--request-id", "a", "--request-id", "b"]);
    assert.equal(dup.code, 2);

    assert.equal(cliRaw(w, ["request-show", "--job", j.dir]).code, 2);
    assert.equal(cliRaw(w, ["request-show", "--request-id", "r1"]).code, 2);
  });
});
