// leader-job-agy-cli.test.mjs - verifies `--cli agy` dispatch, Gemini model catalog,
// needs-me recognition, and validate-report settlement without breaking the default OMP contract.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, describe, test } from "node:test";

import { CLI, cleanup, cli, initJob, world, writeReport } from "./leader-job-cli-helpers.mjs";

after(cleanup);

// The ids `agy models` lists and `agy --model` resolves without falling back to "Orchestrator (Neon)" (13/12/2026).
const GEMINI_MODELS = [
  "gemini-4-hydrogen-low",
  "gemini-4-hydrogen-medium",
  "gemini-4-hydrogen-high",
  "gemini-4-hydrogen-xhigh",
  "gemini-4-carbon-low",
  "gemini-4-carbon-medium",
  "gemini-4-carbon-high",
  "gemini-4-neon-low",
  "gemini-4-neon-medium",
  "gemini-4-neon-high",
  "gemini-4-neon-xhigh",
  "gemini-pro-orchestrator-neon",
  "gemini-pro-orchestrator",
  "gemini-pro-orchestrator-argon",
];

function raw(w, args) {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env: w.env });
  const lines = r.stdout.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l));
  return { code: r.status, last: lines.at(-1), stdout: r.stdout, stderr: r.stderr };
}

function sendAgy(w, j, worker, flags = [], kind = "work") {
  const round = j.job().rounds.length + 1;
  const file = path.join(w.root, `agy-prompt-${path.basename(j.dir)}-${round}.md`);
  fs.writeFileSync(file, `Việc của vòng ${round}. issue ${j.job().subject.issueId} host Taiz shop s.example.\nGhi report vào {{REPORT_PATH}}\n`);
  return raw(w, ["dispatch", "--job", j.dir, "--worker", worker, "--prompt", file, "--kind", kind, "--cli", "agy", ...flags]);
}

describe("leader-job --cli agy integration", () => {
  test("models --cli agy lists the included Gemini models without altering default OMP models", () => {
    const w = world();
    const agy = raw(w, ["models", "--cli", "agy"]);
    assert.equal(agy.code, 0, agy.stderr);
    assert.equal(agy.last.cli, "agy");
    assert.deepEqual(agy.last.models.map((m) => m.id), GEMINI_MODELS);
    assert.ok(agy.last.models.every((m) => m.cost === "included"));

    const omp = raw(w, ["models"]);
    assert.equal(omp.code, 0, omp.stderr);
    assert.equal(omp.last.cli, undefined);
    assert.deepEqual(omp.last.models.map((m) => m.id), [
      "anthropic/claude-haiku-5-5",
      "anthropic/claude-sonnet-5-5",
      "anthropic/claude-opus-5-5",
      "aibox/qwen3.8-flash",
    ]);
  });

  test("dispatch --cli agy supports every Gemini model and emits exact agy CLI invocation", () => {
    for (const model of GEMINI_MODELS) {
      const w = world();
      const j = initJob(w);
      const r = sendAgy(w, j, "terminal-agy-1", ["--model", model]);
      assert.equal(r.code, 0, `${model}: ${r.stderr}`);
      assert.equal(r.last.cli, "agy");
      assert.equal(r.last.model, model);
      assert.equal(r.last.cost, "included");
      assert.equal(r.last.mode, "fresh");
      const expectedLauncher = path.join(j.dir, "launch-r1.ps1").replace(/\\/g, "/");
      assert.equal(r.last.launcherPath, expectedLauncher);
      assert.equal(r.last.input, `& "${expectedLauncher}"\r`);
      const buf = fs.readFileSync(expectedLauncher);
      assert.deepEqual([...buf.subarray(0, 3)], [0xef, 0xbb, 0xbf], "launcher must have UTF-8 BOM for PS 5.1");
      const psText = buf.slice(3).toString("utf8");
      assert.ok(psText.includes(`& agy --model '${model}' --dangerously-skip-permissions -i `));
      assert.ok(psText.includes(r.last.promptPath));
      assert.ok(psText.includes(r.last.reportPath));
      assert.ok(!psText.includes(" -p "), "must never use -p");
      assert.ok(!psText.includes("--mode auto"), "must never use --mode auto");
      assert.equal(j.job().rounds[0].worker.cli, "agy");
    }
  });

  test("dispatch --cli agy --tier maps to Gemini tiers without forcing Anthropic", () => {
    const expectedByTier = {
      mechanical: "gemini-4-hydrogen-medium",
      standard: "gemini-4-hydrogen-high",
      deep: "gemini-4-neon-high",
    };
    for (const [tier, expectedModel] of Object.entries(expectedByTier)) {
      const w = world();
      const j = initJob(w);
      const r = sendAgy(w, j, "terminal-agy-2", ["--tier", tier]);
      assert.equal(r.code, 0, `${tier}: ${r.stderr}`);
      assert.equal(r.last.model, expectedModel);
      assert.equal(r.last.input, `& "${r.last.launcherPath}"\r`);
      const psText = fs.readFileSync(r.last.launcherPath, "utf8");
      assert.match(psText, new RegExp(`& agy --model '${expectedModel}' --dangerously-skip-permissions -i `));
    }
  });

  test("unknown --cli is refused with exit 2", () => {
    const w = world();
    const j = initJob(w);
    const r = raw(w, ["dispatch", "--job", j.dir, "--worker", "terminal-9", "--cli", "bogus", "--tier", "standard"]);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /--cli must be omp or agy/);
  });

  test("needs-me and validate-report recognize Agy workers without an OMP run file", () => {
    const w = world();
    const j = initJob(w);
    const leaderId = j.job().leader.terminal;
    const d = sendAgy(w, j, "terminal-agy-9", ["--model", "gemini-4-neon-high"]);
    assert.equal(d.code, 0, d.stderr);

    // Before report exists: needs-me shows running (agy), validate-report fails cleanly.
    const boardBefore = raw(w, ["needs-me", "--leader", leaderId]);
    assert.equal(boardBefore.code, 0, boardBefore.stderr);
    const rowBefore = boardBefore.last.rows.find((row) => row.job === j.job().job);
    assert.ok(rowBefore, "job row should appear on board");
    assert.equal(rowBefore.cli, "agy");
    assert.equal(rowBefore.needsMe, false);
    assert.match(rowBefore.blocking, /\(agy\) running round 1/);

    const valMissing = cli(w, ["validate-report", "--job", j.dir]);
    assert.equal(valMissing.code, 1);
    assert.match(valMissing.stderr, /agy worker terminal-agy-9/);

    // Once Agy writes a valid report (still no OMP run file): needs-me flags FINISHED, validate-report settles it.
    writeReport(j, 1);
    const boardAfter = raw(w, ["needs-me", "--leader", leaderId]);
    assert.equal(boardAfter.code, 0, boardAfter.stderr);
    const rowAfter = boardAfter.last.rows.find((row) => row.job === j.job().job);
    assert.equal(rowAfter.needsMe, true);
    assert.match(rowAfter.blocking, /\(agy\) FINISHED round 1 \(report STATUS: DONE\): run validate-report/);

    const valOk = cli(w, ["validate-report", "--job", j.dir]);
    assert.equal(valOk.code, 0, valOk.stderr);
    assert.equal(valOk.last.valid, true);
    assert.equal(valOk.last.state, "reported");
    assert.equal(j.job().rounds[0].settleRun?.state, "agy-report");
    assert.equal(j.job().rounds[0].settleRun?.cli, "agy");
  });

  test("cmdWait does not false-dead agy workers past START_GRACE_MS, wakes on NEEDS_INPUT, and settles on valid report", () => {
    const w = world();
    const j = initJob(w, "agy-wait");
    fs.writeFileSync(
      path.join(w.config, "leader-terminals.json"),
      JSON.stringify({ schema: 1, leaders: ["terminal-1"], workers: { "terminal-agy-wait": { leaderId: "terminal-1", title: "agy" } } }),
    );
    const d = sendAgy(w, j, "terminal-agy-wait", ["--model", "gemini-pro-orchestrator-neon"]);
    assert.equal(d.code, 0, d.stderr);

    // Past 3-minute START_GRACE_MS (say 10 minutes ago) without OMP run file: still pending (timeout), NOT worker_dead!
    const tenMinAgo = Date.now() - 10 * 60_000;
    j.patch((job) => {
      job.rounds[0].dispatchedAt = tenMinAgo;
    });
    const w1 = raw(w, ["wait", "--job", j.dir, "--poll-ms", "20", "--timeout-min", "0.002"]);
    assert.equal(w1.code, 3, `expected timeout (3), got ${w1.code}: ${w1.stderr}`);
    assert.equal(j.job().state, "dispatched");

    // Mid-write incomplete report modified < 2s ago: wait does not fail, keeps waiting (timeout).
    const reportPath = d.last.reportPath;
    fs.writeFileSync(reportPath, "STATUS: DONE\n\n```json\n{\"schema\":\"leader-report/1\"");
    const wWriting = raw(w, ["wait", "--job", j.dir, "--poll-ms", "20", "--timeout-min", "0.002"]);
    assert.equal(wWriting.code, 3);
    assert.equal(j.job().state, "dispatched");

    // Early STATUS: NEEDS_INPUT wakes with EXIT.NEEDS_INPUT (5) once per mtime.
    const tNeeds = new Date(Date.now() + 2000);
    fs.writeFileSync(reportPath, "STATUS: NEEDS_INPUT\n\nCần xác nhận.\n");
    fs.utimesSync(reportPath, tNeeds, tNeeds);
    const wNeeds = raw(w, ["wait", "--job", j.dir, "--poll-ms", "20", "--timeout-min", "0.02"]);
    assert.equal(wNeeds.code, 5, wNeeds.stderr);
    assert.equal(wNeeds.last.event, "needs-input");
    assert.equal(wNeeds.last.cli, "agy");

    // Same mtime: does not wake again.
    const wNeedsAgain = raw(w, ["wait", "--job", j.dir, "--poll-ms", "20", "--timeout-min", "0.002"]);
    assert.equal(wNeedsAgain.code, 3);

    // Valid complete report settles round cleanly with EXIT.OK (0).
    writeReport(j, 1);
    const tDone = new Date(Date.now() + 4000);
    fs.utimesSync(reportPath, tDone, tDone);
    const wDone = raw(w, ["wait", "--job", j.dir, "--poll-ms", "20", "--timeout-min", "0.02"]);
    assert.equal(wDone.code, 0, wDone.stderr);
    assert.equal(wDone.last.event, "all-settled");
    assert.equal(j.job().state, "settled");
    assert.equal(j.job().rounds[0].settleRun?.state, "agy-report");
    assert.equal(j.job().rounds[0].settleRun?.cli, "agy");
  });

  test("cmdWait keeps live agy worker alive past --stale-min when in leader-terminals.json, and marks dead when gone or registry missing", () => {
    const w = world();
    const j = initJob(w, "agy-dead");
    fs.writeFileSync(
      path.join(w.config, "leader-terminals.json"),
      JSON.stringify({ schema: 1, leaders: ["terminal-1"], workers: { "terminal-agy-gone": { leaderId: "terminal-1", title: "agy" } } }),
    );
    const d = sendAgy(w, j, "terminal-agy-gone", ["--model", "gemini-4-neon-high"]);
    assert.equal(d.code, 0);
    // Remove terminal from registry -> worker_dead (exit 6).
    fs.writeFileSync(path.join(w.config, "leader-terminals.json"), JSON.stringify({ schema: 1, leaders: ["terminal-1"], workers: {} }));
    const wGone = raw(w, ["wait", "--job", j.dir, "--poll-ms", "20", "--timeout-min", "0.02"]);
    assert.equal(wGone.code, 6, wGone.stderr);
    assert.equal(wGone.last.event, "worker-dead");
    assert.equal(j.job().state, "worker_dead");

    // Live terminal in registry past 90-min stale threshold: emits stalled (exit 9) with --stall-min, never worker_dead.
    const jLive = initJob(w, "agy-long-alive");
    fs.writeFileSync(
      path.join(w.config, "leader-terminals.json"),
      JSON.stringify({ schema: 1, leaders: ["terminal-1"], workers: { "terminal-agy-long": { leaderId: "terminal-1", title: "agy" } } }),
    );
    assert.equal(sendAgy(w, jLive, "terminal-agy-long", ["--model", "gemini-4-neon-high"]).code, 0);
    jLive.patch((job) => {
      job.rounds[0].dispatchedAt = Date.now() - 95 * 60_000;
    });
    const wStalled = raw(w, ["wait", "--job", jLive.dir, "--stall-min", "15", "--poll-ms", "20", "--timeout-min", "0.02"]);
    assert.equal(wStalled.code, 9, wStalled.stderr);
    assert.equal(wStalled.last.event, "stalled");
    assert.equal(wStalled.last.cli, "agy");
    assert.equal(jLive.job().state, "dispatched");
    assert.equal(jLive.job().rounds[0].deadAt, undefined);

    const wTimeout = raw(w, ["wait", "--job", jLive.dir, "--stall-min", "0", "--stale-min", "1", "--poll-ms", "20", "--timeout-min", "0.002"]);
    assert.equal(wTimeout.code, 3, wTimeout.stderr);
    assert.equal(jLive.job().state, "dispatched");
    assert.equal(jLive.job().rounds[0].deadAt, undefined);

    // Fallback case: registry unreadable/missing and dispatchedAt older than --stale-min -> worker_dead (exit 6).
    const j2 = initJob(w, "agy-stale");
    fs.writeFileSync(
      path.join(w.config, "leader-terminals.json"),
      JSON.stringify({ schema: 1, leaders: ["terminal-1"], workers: { "terminal-agy-stale": { leaderId: "terminal-1", title: "agy" } } }),
    );
    assert.equal(sendAgy(w, j2, "terminal-agy-stale", ["--model", "gemini-4-neon-high"]).code, 0);
    fs.rmSync(path.join(w.config, "leader-terminals.json"), { force: true });
    j2.patch((job) => {
      job.rounds[0].dispatchedAt = Date.now() - 5 * 60_000;
    });
    const wStale = raw(w, ["wait", "--job", j2.dir, "--stale-min", "1", "--poll-ms", "20", "--timeout-min", "0.02"]);
    assert.equal(wStale.code, 6, wStale.stderr);
    assert.equal(wStale.last.event, "worker-dead");
    assert.equal(j2.job().state, "worker_dead");
  });

  test("reconcileSettled settles agy round via status when report is valid, and dispatch followup emits one-line message", () => {
    const w = world();
    const j = initJob(w, "agy-followup");
    const d1 = sendAgy(w, j, "terminal-agy-f", ["--model", "gemini-pro-orchestrator-neon"]);
    assert.equal(d1.code, 0, d1.stderr);
    writeReport(j, 1);

    // `status` calls reconcileSettled internally -> settles round 1 without needing OMP run file.
    const st = raw(w, ["status", "--job", j.dir]);
    assert.equal(st.code, 0, st.stderr);
    assert.equal(j.job().state, "settled");
    assert.equal(j.job().rounds[0].settleRun?.state, "agy-report");

    assert.equal(cli(w, ["validate-report", "--job", j.dir]).code, 0);

    // Follow-up dispatch on the same agy terminal emits `message` and does NOT re-launch `agy --model`.
    const d2 = sendAgy(w, j, "terminal-agy-f", [], "followup");
    assert.equal(d2.code, 0, d2.stderr);
    assert.equal(d2.last.cli, "agy");
    assert.equal(d2.last.mode, "followup");
    assert.equal(d2.last.model, "gemini-pro-orchestrator-neon");
    assert.equal(d2.last.modelSource, "pane");
    const expectedMsg = `Đọc ${d2.last.promptPath} rồi làm theo đúng hướng dẫn trong đó (ghi report vào ${d2.last.reportPath}).`;
    assert.equal(d2.last.message, expectedMsg);
    assert.equal(d2.last.input, `${expectedMsg}\r`);
    assert.ok(!d2.last.input.includes("agy --model"), "followup must not re-launch agy CLI");
  });

  test("answer reopens a NEEDS_INPUT agy round while its terminal is open, ignores the old report, and refuses a closed terminal", () => {
    const w = world();
    const registry = (workers) => fs.writeFileSync(path.join(w.config, "leader-terminals.json"), JSON.stringify({ schema: 1, leaders: ["terminal-1"], workers }));
    registry({ "terminal-agy-a": { leaderId: "terminal-1", title: "agy" } });
    const j = initJob(w, "agy-answer");
    assert.equal(sendAgy(w, j, "terminal-agy-a", ["--tier", "mechanical"]).code, 0);
    const ask = { status: "NEEDS_INPUT", needsInput: { question: "Ghi ô nào?", options: ["Dòng 19", "Dòng 20"] } };
    writeReport(j, 1, ask);
    assert.equal(cli(w, ["validate-report", "--job", j.dir]).code, 0);
    assert.equal(j.job().state, "needs_input");
    // the NEEDS_INPUT report predates the answer, as it does in a real pane
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(j.job().rounds[0].reportPath, old, old);

    const a = raw(w, ["answer", "--job", j.dir, "--choice", "Dòng 19", "--text", "chỉ dòng 19"]);
    assert.equal(a.code, 0, a.stderr);
    assert.equal(a.last.cli, "agy");
    assert.equal(a.last.worker, "terminal-agy-a");
    assert.match(a.last.message, /^Trả lời của user: Dòng 19\. chỉ dòng 19 Làm tiếp vòng 1/);
    assert.match(a.last.note, /Agy worker terminal-agy-a/);
    const r1 = j.job().rounds[0];
    assert.equal(j.job().state, "dispatched");
    assert.equal(r1.answer.choice, "Dòng 19");
    assert.equal(r1.report, undefined);
    assert.ok(r1.dispatchedAt > old.getTime());

    // the old NEEDS_INPUT file must not wake or settle the reopened round
    const idle = raw(w, ["wait", "--job", j.dir, "--poll-ms", "20", "--timeout-min", "0.005"]);
    assert.equal(idle.code, 3, idle.stderr);
    assert.equal(j.job().state, "dispatched");
    writeReport(j, 1);
    assert.equal(cli(w, ["validate-report", "--job", j.dir]).code, 0);
    assert.equal(j.job().state, "reported");

    const g = initJob(w, "agy-answer-gone");
    registry({ "terminal-agy-g": { leaderId: "terminal-1", title: "agy" } });
    assert.equal(sendAgy(w, g, "terminal-agy-g", ["--tier", "mechanical"]).code, 0);
    writeReport(g, 1, ask);
    assert.equal(cli(w, ["validate-report", "--job", g.dir]).code, 0);
    registry({});
    const refused = raw(w, ["answer", "--job", g.dir, "--text", "dòng 19"]);
    assert.equal(refused.code, 4, refused.stderr);
    assert.match(refused.stderr, /Agy terminal terminal-agy-g of round 1 is closed/);
    assert.equal(g.job().state, "needs_input");
  });
});
