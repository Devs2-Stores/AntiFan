// headless-dispatch.test.mjs - headless workers were removed: dispatch --headless is refused,
// no new headless rounds or spawn-queue tickets are produced, and legacy runs/tickets remain readable.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, describe, test } from "node:test";

import { planSendRoute } from "../../scripts/leader/send-route.mjs";
import { cleanup, cli, initJob, world } from "./leader-job-cli-helpers.mjs";

after(cleanup);

describe("leader headless removal", () => {
  test("dispatch --headless is refused with the clear removal message and records no round", () => {
    const w = world();
    const j = initJob(w, "nohl");
    const prompt = `${j.dir}/p.md`;
    fs.writeFileSync(prompt, "do it\n");
    const r = cli(w, ["dispatch", "--job", j.dir, "--headless", "--worker", "terminal-9", "--prompt", prompt]);
    assert.notEqual(r.code, 0);
    assert.match(r.stderr + r.stdout, /headless workers were removed; dispatch without --headless/);
    const job = JSON.parse(fs.readFileSync(`${j.dir}/job.json`, "utf8"));
    assert.equal(job.rounds.length, 0);
  });

  test("send --headless is refused with the clear removal message", () => {
    const w = world();
    const j = initJob(w, "nohl-send");
    const r = cli(w, ["send", "--job", j.dir, "--headless", "--text", "continue"]);
    assert.notEqual(r.code, 0);
    assert.match(r.stderr + r.stdout, /headless workers were removed; dispatch without --headless/);
  });

  test("legacy round.headless remains readable by status/next and planSendRoute never requests headless", () => {
    const w = world();
    const j = initJob(w, "legacy-hl");
    const runDir = path.join(j.dir, "r1");
    fs.mkdirSync(runDir, { recursive: true });
    const now = Date.now();
    const reportPath = path.join(j.dir, "legacy-hl.report.md");
    fs.writeFileSync(reportPath, "STATUS: NEEDS_INPUT\nNeed choice\n");
    fs.writeFileSync(
      path.join(runDir, "acp-worker.json"),
      JSON.stringify({ pid: 999999, cli: "agy", state: "done", startedAt: now - 5000, updatedAt: now, endedAt: now, stopReason: "end_turn" }),
    );
    const jobPath = path.join(j.dir, "job.json");
    const job = JSON.parse(fs.readFileSync(jobPath, "utf8"));
    job.state = "needs_input";
    job.rounds.push({
      n: 1,
      kind: "work",
      mode: "fresh",
      worker: { terminal: "headless-r1", cli: "agy", model: "gemini-4-neon-high" },
      promptPath: path.join(j.dir, "legacy-hl.prompt.md"),
      reportPath,
      dispatchedAt: now - 5000,
      settledAt: now,
      headless: { runDir: runDir.replace(/\\/g, "/"), pid: 999999 },
    });
    fs.writeFileSync(jobPath, JSON.stringify(job, null, 2));

    const st = cli(w, ["next", "--job", j.dir]);
    assert.equal(st.code, 0, st.stderr);
    assert.equal(st.last.lastRound.worker, "headless-r1");
    assert.ok(st.last.lastRound.headless?.runDir);

    const route = planSendRoute({ job });
    assert.equal(route.route, "followup");
    assert.equal("headless" in route, false);
  });

  test("legacy headless spawn-queue ticket remains readable by queue list and fails cleanly on drain", () => {
    const w = world();
    const j = initJob(w, "legacy-q");
    const qDir = path.join(w.root, "spawn-queue");
    fs.mkdirSync(qDir, { recursive: true });
    const now = Date.now();
    fs.writeFileSync(
      path.join(qDir, "queue.json"),
      JSON.stringify({
        schema: "spawn-queue/1",
        nextSeq: 2,
        updatedAt: now,
        tickets: [
          {
            ticketId: "sq-legacy-1-abcd",
            seq: 1,
            source: "leader-dispatch",
            kind: "headless",
            status: "queued",
            createdAt: now - 1000,
            updatedAt: now - 1000,
            expiresAt: now + 600_000,
            estimatedMb: 450,
            leaderId: "terminal-1",
            jobDir: j.dir.replace(/\\/g, "/"),
            jobName: j.job,
            label: "legacy-q r1 (work/headless)",
            reasons: ["RAM pressure"],
            payload: {
              jobDir: j.dir.replace(/\\/g, "/"),
              worker: "headless-r1",
              promptPath: path.join(j.dir, "legacy-q.prompt.md").replace(/\\/g, "/"),
              kind: "work",
              headless: true,
            },
          },
        ],
        recentSpawns: [],
      }),
    );

    const listRes = cli(w, ["queue", "list", "--all", "--spawn-queue-dir", qDir]);
    assert.equal(listRes.code, 0, listRes.stderr);
    assert.equal(listRes.last.pending.length, 1);
    assert.equal(listRes.last.pending[0].ticketId, "sq-legacy-1-abcd");
    assert.equal(listRes.last.pending[0].kind, "headless");

    const drainRes = cli(w, ["queue", "drain", "--spawn-queue-dir", qDir], {
      ANTIFAN_SPAWN_PROBE_TEST_OVERRIDE: JSON.stringify({ freeMb: 8192, totalMb: 16384, commitFreeMb: 16384, cpuPct: 10, lagMs: 1, liveWorkers: 0 }),
    });
    assert.equal(drainRes.code, 0, drainRes.stderr);
    assert.equal(drainRes.last.spawned.length, 0);
    assert.equal(drainRes.last.failed.length, 1);
    assert.match(drainRes.last.failed[0].error, /headless workers were removed; dispatch without --headless/);
  });
});
