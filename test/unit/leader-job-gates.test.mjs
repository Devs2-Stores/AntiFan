// leader-job-gates.test.mjs - mid-job approval gates (gate-create, gate-resolve, gates, dispatch/close blocking, needs-me/next/status).

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, test } from "node:test";

import { buildBoard } from "../../scripts/leader/board.mjs";
import { createGate, formatGateSummary, gateBlockCheck, gatesOf, listGatesForJobs, nextGateId, pendingGatesOf, resolveGate } from "../../scripts/leader/job-gates.mjs";
import { cleanup, cli, cliRaw, dispatch, initJob, settle, verifiedJob, world, writeReport } from "./leader-job-cli-helpers.mjs";

const TEMP_BOARD = fs.mkdtempSync(path.join(os.tmpdir(), "leader-gates-board-"));
after(() => {
  fs.rmSync(TEMP_BOARD, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  cleanup();
});

function adhocReadyToClose(w, slug = "adhoc-gate", worker = "terminal-7") {
  const r = cli(w, ["init", "--kind", "adhoc", "--slug", slug, "--title", "Deploy test"]);
  assert.equal(r.code, 0, r.stderr);
  const dir = r.last.jobDir;
  const job = () => JSON.parse(fs.readFileSync(path.join(dir, "job.json"), "utf8"));
  const prompt = r.last.promptPath;
  fs.writeFileSync(prompt, fs.readFileSync(prompt, "utf8").replace("{{TASK}}", "Check deploy."));
  assert.equal(cli(w, ["dispatch", "--job", dir, "--worker", worker]).code, 0);
  assert.equal(settle(w, { dir }, worker, 1).code, 0);
  const j = job();
  const report = { schema: "leader-report/1", status: "DONE", job: j.job, key: j.slug, round: 1, summary: "ok", notChecked: ["none"] };
  fs.writeFileSync(j.rounds[0].reportPath, `STATUS: DONE\n\nok\n\n\`\`\`json\n${JSON.stringify(report, null, 2)}\n\`\`\`\n`);
  assert.equal(cli(w, ["validate-report", "--job", dir]).code, 0);
  assert.equal(cli(w, ["record", "--job", dir, "--round", "1", "--kind", "adhoc", "--status", "PASS", "--note", "checked"]).code, 0);
  fs.rmSync(path.join(w.runs, `${worker}.json`), { force: true });
  return { dir, job };
}

describe("job-gates module unit", () => {
  test("handles legacy jobs without gates and assigns sequential g-<n> ids even with gaps", () => {
    const legacy = { schema: "leader-job/1", job: "old-1", state: "open", rounds: [] };
    assert.deepEqual(gatesOf(legacy), []);
    assert.deepEqual(pendingGatesOf(legacy), []);
    assert.equal(nextGateId(legacy), "g-1");

    const gapped = {
      gates: [
        { id: "g-1", title: "a", blocks: "dispatch", state: "approved", createdAt: 1 },
        { id: "g-5", title: "b", blocks: "close", state: "pending", createdAt: 2 },
        "bad-entry",
      ],
    };
    assert.equal(gatesOf(gapped).length, 2);
    assert.equal(pendingGatesOf(gapped).length, 1);
    assert.equal(pendingGatesOf(gapped, "dispatch").length, 0);
    assert.equal(pendingGatesOf(gapped, "close").length, 1);
    assert.equal(nextGateId(gapped), "g-6");
  });

  test("createGate validates title, blocks, and closed state", () => {
    const job = { state: "open" };
    assert.equal(createGate(job, { title: undefined }).code, "USAGE");
    assert.equal(createGate(job, { title: "   " }).code, "USAGE");
    assert.equal(createGate(job, { title: "line1\nline2" }).code, "USAGE");
    assert.equal(createGate(job, { title: "x".repeat(501) }).code, "USAGE");
    assert.equal(createGate(job, { title: "ok", blocks: "approve" }).code, "USAGE");

    const created = createGate(job, { title: "  Confirm price tier  ", now: 1234 });
    assert.equal(created.ok, true);
    assert.deepEqual(created.gate, {
      id: "g-1",
      title: "Confirm price tier",
      blocks: "dispatch",
      state: "pending",
      createdAt: 1234,
    });
    assert.equal(created.pendingGates, 1);

    const closed = createGate({ state: "closed" }, { title: "nope" });
    assert.equal(closed.ok, false);
    assert.equal(closed.code, "REFUSED");
  });

  test("resolveGate validates flags, ownerQuote, missing id, already-resolved, and closed job", () => {
    const job = { state: "open", gates: [{ id: "g-1", title: "Scope change?", blocks: "dispatch", state: "pending", createdAt: 100 }] };
    assert.equal(resolveGate(job, { id: "", approve: true, ownerQuote: "ok" }).code, "USAGE");
    assert.equal(resolveGate(job, { id: "g-1", ownerQuote: "ok" }).code, "USAGE");
    assert.equal(resolveGate(job, { id: "g-1", approve: true, reject: true, ownerQuote: "ok" }).code, "USAGE");
    assert.equal(resolveGate(job, { id: "g-1", approve: true }).code, "USAGE");
    assert.equal(resolveGate(job, { id: "g-1", approve: true, ownerQuote: "  \n  " }).code, "USAGE");
    assert.equal(resolveGate(job, { id: "g-9", approve: true, ownerQuote: "yes" }).code, "USAGE");
    assert.equal(resolveGate({ state: "closed", gates: job.gates }, { id: "g-1", approve: true, ownerQuote: "yes" }).code, "REFUSED");

    const ok = resolveGate(job, { id: "g-1", reject: true, ownerQuote: "  Bỏ phần này nhé  ", now: 500 });
    assert.equal(ok.ok, true);
    assert.deepEqual(ok.gate, {
      id: "g-1",
      title: "Scope change?",
      blocks: "dispatch",
      state: "rejected",
      createdAt: 100,
      resolvedAt: 500,
      ownerQuote: "Bỏ phần này nhé",
    });
    assert.equal(ok.pendingGates, 0);

    const twice = resolveGate(job, { id: "g-1", approve: true, ownerQuote: "đổi ý" });
    assert.equal(twice.ok, false);
    assert.equal(twice.code, "REFUSED");
  });

  test("gateBlockCheck, formatGateSummary, and listGatesForJobs sort pending first and filter closed", () => {
    const jobA = {
      job: "job-a",
      state: "open",
      gates: [
        { id: "g-2", title: "Later", blocks: "close", state: "pending", createdAt: 2 },
        { id: "g-1", title: "Earlier", blocks: "dispatch", state: "approved", createdAt: 1, resolvedAt: 2, ownerQuote: "yes" },
      ],
    };
    const jobClosed = {
      job: "job-c",
      state: "closed",
      gates: [{ id: "g-1", title: "Old", blocks: "dispatch", state: "pending", createdAt: 1 }],
    };
    assert.equal(gateBlockCheck(jobA, "dispatch", "E:/jobs/a", "node lj"), null);
    const blk = gateBlockCheck(jobA, "close", "E:/jobs/a", "node lj");
    assert.ok(blk);
    assert.match(blk.error, /g-2/);
    assert.match(blk.next, /gate-resolve --job E:\/jobs\/a --id g-2 --approve\|--reject --owner-quote/);
    assert.equal(formatGateSummary(pendingGatesOf(jobA)), "GATE pending: g-2 (blocks close): Later");

    const openOnly = listGatesForJobs([
      { dir: "E:/jobs/a", job: jobA },
      { dir: "E:/jobs/c", job: jobClosed },
    ]);
    assert.equal(openOnly.pending, 1);
    assert.equal(openOnly.total, 2);
    assert.deepEqual(openOnly.gates.map((g) => `${g.job}:${g.id}`), ["job-a:g-2", "job-a:g-1"]);

    const withClosed = listGatesForJobs(
      [
        { dir: "E:/jobs/a", job: jobA },
        { dir: "E:/jobs/c", job: jobClosed },
      ],
      { includeClosed: true },
    );
    assert.equal(withClosed.pending, 2);
    assert.equal(withClosed.total, 3);
    assert.deepEqual(withClosed.gates.map((g) => `${g.job}:${g.id}`), ["job-a:g-2", "job-c:g-1", "job-a:g-1"]);
  });
});

describe("gate-create, gate-resolve, and gates CLI", () => {
  test("creates gates with exact schema, resolves with required owner-quote, and lists them read-only", () => {
    const w = world();
    const j1 = initJob(w, "alpha", "101");
    const j2 = initJob(w, "beta", "102");

    const c1 = cli(w, ["gate-create", "--job", j1.dir, "--title", "Duyệt sửa layout header"]);
    assert.equal(c1.code, 0, c1.stderr);
    assert.equal(c1.last.cmd, "gate-create");
    assert.equal(c1.last.gate.id, "g-1");
    assert.equal(c1.last.gate.blocks, "dispatch");
    assert.equal(c1.last.gate.state, "pending");
    assert.equal(c1.last.pendingGates, 1);

    const c2 = cli(w, ["gate-create", "--job", j1.dir, "--title", "Xác nhận deploy live", "--blocks", "close"]);
    assert.equal(c2.code, 0, c2.stderr);
    assert.equal(c2.last.gate.id, "g-2");
    assert.equal(c2.last.gate.blocks, "close");
    assert.equal(c2.last.pendingGates, 2);

    // Contract shape check on disk: no extra keys on pending gates
    const saved = j1.job();
    assert.deepEqual(Object.keys(saved.gates[0]).sort(), ["blocks", "createdAt", "id", "state", "title"]);
    assert.deepEqual(Object.keys(saved.gates[1]).sort(), ["blocks", "createdAt", "id", "state", "title"]);

    // Missing/invalid flags
    assert.equal(cli(w, ["gate-create", "--job", j1.dir]).code, 2);
    assert.equal(cli(w, ["gate-create", "--job", j1.dir, "--title", "ok", "--blocks", "nope"]).code, 2);
    assert.equal(cli(w, ["gate-resolve", "--job", j1.dir, "--id", "g-1", "--approve"]).code, 2);
    assert.equal(cli(w, ["gate-resolve", "--job", j1.dir, "--id", "g-1", "--approve", "--owner-quote", ""]).code, 2);
    assert.equal(cli(w, ["gate-resolve", "--job", j1.dir, "--id", "g-1", "--approve", "--owner-quote", "a\nb"]).code, 2);
    assert.equal(cli(w, ["gate-resolve", "--job", j1.dir, "--id", "g-1", "--owner-quote", "ok"]).code, 2);
    assert.equal(cli(w, ["gate-resolve", "--job", j1.dir, "--id", "g-1", "--approve", "--reject", "--owner-quote", "ok"]).code, 2);
    assert.equal(cli(w, ["gate-resolve", "--job", j1.dir, "--id", "g-99", "--approve", "--owner-quote", "ok"]).code, 2);

    // Resolve g-1 approved and g-2 rejected
    const r1 = cli(w, ["gate-resolve", "--job", j1.dir, "--id", "g-1", "--approve", "--owner-quote", "Đồng ý sửa header nha"]);
    assert.equal(r1.code, 0, r1.stderr);
    assert.equal(r1.last.gate.state, "approved");
    assert.equal(r1.last.gate.ownerQuote, "Đồng ý sửa header nha");
    assert.equal(typeof r1.last.gate.resolvedAt, "number");
    assert.equal(r1.last.pendingGates, 1);

    // Cannot resolve twice
    const r1Again = cli(w, ["gate-resolve", "--job", j1.dir, "--id", "g-1", "--reject", "--owner-quote", "huỷ"]);
    assert.equal(r1Again.code, 4);

    // Add one pending gate on j2 and resolve g-2 on j1
    assert.equal(cli(w, ["gate-create", "--job", j2.dir, "--title", "Duyệt màu nút"]).code, 0);
    const r2 = cli(w, ["gate-resolve", "--job", j1.dir, "--id", "g-2", "--reject", "--owner-quote", "Chưa deploy vội"]);
    assert.equal(r2.code, 0, r2.stderr);
    assert.equal(r2.last.gate.state, "rejected");
    assert.equal(r2.last.pendingGates, 0);
    assert.deepEqual(Object.keys(j1.job().gates[0]).sort(), ["blocks", "createdAt", "id", "ownerQuote", "resolvedAt", "state", "title"]);

    // gates --job DIR and read-only guarantee
    const snap = () => fs.readFileSync(path.join(j1.dir, "job.json"), "utf8");
    const beforeBytes = snap();
    const gJob = cli(w, ["gates", "--job", j1.dir]);
    assert.equal(gJob.code, 0, gJob.stderr);
    assert.equal(gJob.last.pending, 0);
    assert.equal(gJob.last.total, 2);
    assert.equal(snap(), beforeBytes);

    // gates across Leader (via env and --leader)
    const gLeader = cli(w, ["gates"]);
    assert.equal(gLeader.code, 0, gLeader.stderr);
    assert.equal(gLeader.last.pending, 1);
    assert.equal(gLeader.last.total, 3);
    assert.equal(gLeader.last.gates[0].id, "g-1");
    assert.equal(gLeader.last.gates[0].job, path.basename(j2.dir));
    assert.equal(gLeader.last.gates[0].state, "pending");

    const gNamed = cli(w, ["gates", "--leader", "terminal-1"]);
    assert.equal(gNamed.code, 0);
    assert.equal(gNamed.last.total, 3);

    // Closed job excluded unless --all
    j1.patch((job) => {
      job.state = "closed";
    });
    assert.equal(cli(w, ["gates"]).last.total, 1);
    assert.equal(cli(w, ["gates", "--all"]).last.total, 3);
    assert.equal(cli(w, ["gate-create", "--job", j1.dir, "--title", "nope"]).code, 4);
    assert.equal(cli(w, ["gates"], { ANTIFAN_TERMINAL_SESSION_ID: "" }).code, 2);
  });
});

describe("dispatch and close blocking", () => {
  test("blocks=dispatch refuses dispatch with exit 4 and next: gate-resolve until all dispatch gates are resolved", () => {
    const w = world();
    const j = initJob(w, "blk-disp", "201");
    assert.equal(cli(w, ["gate-create", "--job", j.dir, "--title", "Duyệt phương án A"]).code, 0);
    assert.equal(cli(w, ["gate-create", "--job", j.dir, "--title", "Duyệt phương án B", "--blocks", "dispatch"]).code, 0);
    // A close gate must NOT block dispatch
    assert.equal(cli(w, ["gate-create", "--job", j.dir, "--title", "Duyệt đóng cuối", "--blocks", "close"]).code, 0);

    const refused1 = dispatch(w, j, "terminal-7", "work");
    assert.equal(refused1.code, 4);
    assert.match(refused1.stderr, /next:/);
    assert.match(refused1.stderr, /gate-resolve --job .* --id g-1/);
    assert.match(refused1.stderr, /gate-resolve --job .* --id g-2/);
    assert.doesNotMatch(refused1.stderr, /--id g-3/);
    assert.match(refused1.last.next, /gate-resolve .* --id g-1/);
    assert.equal(refused1.last.pendingGates.length, 2);
    assert.equal(j.job().rounds.length, 0, "no round written on refusal");

    // Resolving one leaves the other blocking
    assert.equal(cli(w, ["gate-resolve", "--job", j.dir, "--id", "g-1", "--approve", "--owner-quote", "OK phương án A"]).code, 0);
    const refused2 = dispatch(w, j, "terminal-7", "work");
    assert.equal(refused2.code, 4);
    assert.match(refused2.last.next, /--id g-2/);
    assert.doesNotMatch(refused2.last.next, /--id g-1/);

    // Rejecting also unblocks dispatch so Leader can run an adjusted plan
    assert.equal(cli(w, ["gate-resolve", "--job", j.dir, "--id", "g-2", "--reject", "--owner-quote", "Bỏ B, làm A thôi"]).code, 0);
    const ok = dispatch(w, j, "terminal-7", "work");
    assert.equal(ok.code, 0, ok.stderr);
    assert.equal(j.job().rounds.length, 1);
  });

  test("blocks=close refuses close (even with --force) with exit 4 and next: gate-resolve; dispatch gate does not block close", () => {
    const w = world();
    const j = adhocReadyToClose(w, "blk-close");
    assert.equal(cli(w, ["gate-create", "--job", j.dir, "--title", "Chủ duyệt chốt bản này", "--blocks", "close"]).code, 0);
    // A pending dispatch gate does not block close
    assert.equal(cli(w, ["gate-create", "--job", j.dir, "--title", "Vòng thêm nếu cần", "--blocks", "dispatch"]).code, 0);

    const refused = cli(w, ["close", "--job", j.dir]);
    assert.equal(refused.code, 4);
    assert.match(refused.stderr, /next:/);
    assert.match(refused.stderr, /gate-resolve --job .* --id g-1/);
    assert.doesNotMatch(refused.stderr, /--id g-2/);
    assert.equal(j.job().state, "verified");

    const refusedForce = cli(w, ["close", "--job", j.dir, "--force"]);
    assert.equal(refusedForce.code, 4);
    assert.equal(j.job().state, "verified");

    assert.equal(cli(w, ["gate-resolve", "--job", j.dir, "--id", "g-1", "--approve", "--owner-quote", "Chốt đóng job đi"]).code, 0);
    const ok = cli(w, ["close", "--job", j.dir]);
    assert.equal(ok.code, 0, ok.stderr);
    assert.equal(ok.last.state, "closed");
  });

  test("blocks=close also refuses feedback close after close round is verified", () => {
    const w = world();
    const j = initJob(w, "fb-close", "301");
    verifiedJob(w, j, "terminal-7");
    assert.equal(cli(w, ["approve", "--job", j.dir]).code, 0);
    assert.equal(dispatch(w, j, "terminal-7", "close").code, 0);
    assert.equal(settle(w, j, "terminal-7", 2).code, 0);
    writeReport(j, 2, { closeToken: j.job().approval.closeToken, dashboard: { commentsAdded: 1, stageBefore: "Feedback", stageAfter: "Done" } });
    assert.equal(cli(w, ["validate-report", "--job", j.dir]).code, 0);
    assert.equal(cli(w, ["record", "--job", j.dir, "--round", "2", "--kind", "dashboard", "--status", "PASS"]).code, 0);
    fs.rmSync(path.join(w.runs, "terminal-7.json"), { force: true });

    assert.equal(cli(w, ["gate-create", "--job", j.dir, "--title", "Xác nhận đóng feedback", "--blocks", "close"]).code, 0);
    const refused = cli(w, ["close", "--job", j.dir]);
    assert.equal(refused.code, 4);
    assert.match(refused.last.next, /gate-resolve .* --id g-1/);

    assert.equal(cli(w, ["gate-resolve", "--job", j.dir, "--id", "g-1", "--approve", "--owner-quote", "Ok đóng đi em"]).code, 0);
    const closed = cli(w, ["close", "--job", j.dir]);
    assert.equal(closed.code, 0, closed.stderr);
    assert.equal(closed.last.state, "closed");
  });
});

describe("needs-me, next, status, legacy compatibility, and --help", () => {
  test("needs-me surfaces pending gates at top priority and keeps GATE text visible even on long needs_input rows", () => {
    const w = world();
    const jOpen = initJob(w, "gated-open", "401");
    const jPlain = initJob(w, "plain-open", "402");
    const jAsk = initJob(w, "gated-ask", "403");
    jAsk.patch((job) => {
      job.state = "needs_input";
    });

    assert.equal(cli(w, ["gate-create", "--job", jOpen.dir, "--title", "Duyệt sửa giá"]).code, 0);
    assert.equal(cli(w, ["gate-create", "--job", jAsk.dir, "--title", "Duyệt chi phí API", "--blocks", "close"]).code, 0);

    const nm = cli(w, ["needs-me"]);
    assert.equal(nm.code, 0, nm.stderr);
    assert.ok(nm.last.needsMe.includes(path.basename(jOpen.dir)));
    assert.ok(nm.last.needsMe.includes(path.basename(jAsk.dir)));
    assert.ok(!nm.last.needsMe.includes(path.basename(jPlain.dir)));
    assert.equal(nm.last.pendingGates.length, 2);

    const openRow = nm.last.rows.find((r) => r.job === path.basename(jOpen.dir));
    assert.equal(openRow.needsMe, true);
    assert.equal(openRow.pendingGates.length, 1);
    assert.match(openRow.blocking, /^GATE pending: g-1 \(blocks dispatch\): Duyệt sửa giá/);

    const txt = cli(w, ["needs-me", "--text"]);
    assert.equal(txt.code, 0);
    assert.match(txt.stdout, /! .*gated-open.*GATE pending: g-1 \(blocks dispatch\): Duyệt sửa giá/);
    assert.match(txt.stdout, /! .*gated-ask.*GATE pending: g-1 \(blocks close\): Duyệt chi phí API/);

    // status and next
    const st = cli(w, ["status", "--job", jOpen.dir]);
    assert.equal(st.code, 0);
    assert.equal(st.lines[0].pendingGates.length, 1);
    assert.match(st.lines[0].blocking, /^GATE pending: g-1/);

    const nx = cli(w, ["next", "--job", jOpen.dir]);
    assert.equal(nx.code, 0);
    assert.equal(nx.last.pendingGates.length, 1);
    assert.match(nx.last.next[0], /gate-resolve --job .* --id g-1/);

    // Resolve open gate -> needsMe clears for jOpen
    assert.equal(cli(w, ["gate-resolve", "--job", jOpen.dir, "--id", "g-1", "--approve", "--owner-quote", "Duyệt"]).code, 0);
    const nmAfter = cli(w, ["needs-me"]);
    assert.ok(!nmAfter.last.needsMe.includes(path.basename(jOpen.dir)));
    assert.equal(nmAfter.last.pendingGates.length, 1);
    const nxAfter = cli(w, ["next", "--job", jOpen.dir]);
    assert.match(nxAfter.last.next[0], /dispatch --job/);
  });

  test("buildBoard stays unchanged when jobs have no gates and never flags closed jobs with pending gates", () => {
    const dir = path.join(TEMP_BOARD, "j-closed");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "job.json"),
      JSON.stringify({
        schema: "leader-job/1",
        job: "j-closed",
        createdAt: 1000,
        updatedAt: 2000,
        leader: { terminal: "terminal-1" },
        state: "closed",
        rounds: [],
        gates: [{ id: "g-1", title: "old", blocks: "dispatch", state: "pending", createdAt: 1500 }],
      }),
    );
    const b = buildBoard({ jobsRoot: TEMP_BOARD, leader: "terminal-1", now: 3000, includeClosed: true });
    assert.equal(b.rows[0].needsMe, false);
    assert.equal(b.pendingGates.length, 0);
  });

  test("legacy job without gates field runs normally and --help documents gate commands", () => {
    const w = world();
    const j = initJob(w, "legacy", "501");
    assert.equal("gates" in j.job(), false);
    assert.equal(dispatch(w, j, "terminal-7", "work").code, 0);
    settle(w, j, "terminal-7", 1);
    writeReport(j, 1);
    assert.equal(cli(w, ["validate-report", "--job", j.dir]).code, 0);
    assert.equal(cli(w, ["record", "--job", j.dir, "--round", "1", "--kind", "dashboard", "--status", "PASS"]).code, 0);
    assert.equal(cli(w, ["approve", "--job", j.dir]).code, 0);
    fs.rmSync(path.join(w.runs, "terminal-7.json"), { force: true });
    const c = cli(w, ["close", "--job", j.dir, "--without-done"]);
    assert.equal(c.code, 0, c.stderr);

    const h = cliRaw(w, ["--help"]);
    assert.equal(h.code, 0);
    assert.match(h.stdout, /gate-create/);
    assert.match(h.stdout, /gate-resolve/);
    assert.match(h.stdout, /\n\s+gates\s+\[--job/);
  });
});
