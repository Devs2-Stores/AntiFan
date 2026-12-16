// dispatch validates worker registration, Leader ownership and project owner in leader-terminals.json before writing state, launchers or queue tickets.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, describe, test } from "node:test";

import { checkWorkerOwner } from "../../scripts/leader/leader-job.mjs";
import { cleanup, cli, dispatch, initJob, world } from "./leader-job-cli-helpers.mjs";

after(cleanup);

const writeRegistry = (w, workers, leaders = ["terminal-1"]) =>
  fs.writeFileSync(path.join(w.config, "leader-terminals.json"), JSON.stringify({ schema: 1, leaders, workers }));
const record = (extra = {}) => ({ leaderId: "terminal-1", assignedAt: 1, ...extra });

describe("dispatch owner and registration check", () => {
  test("an unregistered split pane (terminal.create with parentId, no workerOf) is refused before writing job.json or launcher, even with --allow-no-owner", () => {
    const w = world();
    const j = initJob(w);
    writeRegistry(w, { "terminal-7": record({ ownerKey: "project:p9" }) });
    const beforeJob = fs.readFileSync(path.join(j.dir, "job.json"), "utf8");

    for (const extra of [[], ["--allow-no-owner"]]) {
      const r = dispatch(w, j, "split-226", "work", "", extra);
      assert.equal(r.code, 4, `extra=${JSON.stringify(extra)}: ${r.stderr}`);
      assert.match(r.stderr, /split-226/);
      assert.match(r.stderr, /workerOf/);
      assert.match(r.stderr, /parentId/);
      assert.match(r.stderr, /terminal\.create/);
      assert.equal(j.job().rounds.length, 0, "refused split dispatch appends nothing");
      assert.equal(fs.readFileSync(path.join(j.dir, "job.json"), "utf8"), beforeJob, "job.json untouched");
      assert.equal(fs.existsSync(path.join(j.dir, "launch-r1.ps1")), false, "no launcher written");
    }
  });

  test("an unregistered non-split terminal is refused when leader-terminals.json is readable, even with --allow-no-owner", () => {
    const w = world();
    const j = initJob(w);
    writeRegistry(w, { "terminal-7": record({ ownerKey: "project:p9" }) });
    const r = dispatch(w, j, "terminal-8", "work", "", ["--allow-no-owner"]);
    assert.equal(r.code, 4);
    assert.match(r.stderr, /terminal-8/);
    assert.match(r.stderr, /not registered in leader-terminals\.json/);
    assert.match(r.stderr, /NO parentId/);
    assert.equal(j.job().rounds.length, 0);
  });

  test("a worker owned by another Leader or a Leader terminal itself is refused, even with --allow-no-owner", () => {
    const w = world();
    const j = initJob(w);
    writeRegistry(
      w,
      {
        "terminal-foreign": { leaderId: "terminal-2", assignedAt: 1, ownerKey: "project:p9" },
        "terminal-no-leader": { assignedAt: 1, ownerKey: "project:p9" },
      },
      ["terminal-1", "terminal-2"],
    );

    const foreign = dispatch(w, j, "terminal-foreign", "work", "", ["--allow-no-owner"]);
    assert.equal(foreign.code, 4);
    assert.match(foreign.stderr, /belongs to another Leader \(terminal-2\), not terminal-1/);
    assert.equal(j.job().rounds.length, 0);

    const missingLeader = dispatch(w, j, "terminal-no-leader", "work", "", ["--allow-no-owner"]);
    assert.equal(missingLeader.code, 4);
    assert.match(missingLeader.stderr, /has no leaderId \(workerOf\)/);

    const ownLeader = dispatch(w, j, "terminal-1", "work", "", ["--allow-no-owner"]);
    assert.equal(ownLeader.code, 4);
    assert.match(ownLeader.stderr, /is a Leader terminal/);

    const otherLeader = dispatch(w, j, "terminal-2", "work", "", ["--allow-no-owner"]);
    assert.equal(otherLeader.code, 4);
    assert.match(otherLeader.stderr, /is a Leader terminal/);
    assert.equal(j.job().rounds.length, 0);
  });

  test("a worker the registry records under no project is refused with the fix, and nothing is appended", () => {
    const w = world();
    const j = initJob(w);
    writeRegistry(w, { "terminal-7": record({ ownerKey: "unassigned" }) });
    const r = dispatch(w, j, "terminal-7", "work");
    assert.equal(r.code, 4);
    assert.match(r.stderr, /terminal-7/);
    assert.match(r.stderr, /no AntiFan project/);
    assert.match(r.stderr, /close-worker\.mjs terminal-7/);
    assert.match(r.stderr, /open the folder as an AntiFan project/i);
    assert.match(r.stderr, /quick-dispatch --auto-create-worker/);
    assert.match(r.stderr, /E:\/Work\/customizes/);
    assert.match(r.stderr, /--allow-no-owner/);
    assert.equal(j.job().rounds.length, 0, "a refused dispatch appends nothing");
  });

  test("valid registered workers pass: project owner (ok), unassigned with --allow-no-owner (allowed), and inherited worker split (unknown)", () => {
    const w = world();
    const j = initJob(w);
    writeRegistry(w, {
      "terminal-7": record({ ownerKey: "project:p9" }),
      "terminal-8": record({ ownerKey: "unassigned" }),
      "split-77": record(), // inheritWorker() registers a child split of a worker with leaderId and no ownerKey
    });

    const ok = dispatch(w, j, "terminal-7", "work");
    assert.equal(ok.code, 0, ok.stderr);
    assert.equal(ok.last.ownerCheck, "ok");

    const allowed = dispatch(w, j, "terminal-8", "followup", "", ["--allow-no-owner"]);
    assert.equal(allowed.code, 0, allowed.stderr);
    assert.equal(allowed.last.ownerCheck, "allowed");

    const inheritedSplit = dispatch(w, j, "split-77", "followup");
    assert.equal(inheritedSplit.code, 0, inheritedSplit.stderr);
    assert.equal(inheritedSplit.last.ownerCheck, "unknown");
  });

  test("compatibility branches: registered record without ownerKey, missing registry, and broken JSON registry stay unknown (not refused)", () => {
    const w = world();
    const j = initJob(w);
    writeRegistry(w, { "terminal-7": record() });
    const noField = dispatch(w, j, "terminal-7", "work");
    assert.equal(noField.code, 0, noField.stderr);
    assert.equal(noField.last.ownerCheck, "unknown");

    fs.rmSync(path.join(w.config, "leader-terminals.json"));
    const noFile = dispatch(w, j, "terminal-9", "followup");
    assert.equal(noFile.code, 0, noFile.stderr);
    assert.equal(noFile.last.ownerCheck, "unknown");

    fs.writeFileSync(path.join(w.config, "leader-terminals.json"), "{not json");
    const broken = dispatch(w, j, "terminal-9", "followup");
    assert.equal(broken.code, 0, broken.stderr);
    assert.equal(broken.last.ownerCheck, "unknown");

    // Even without a readable registry, dispatching to the Leader's own terminal is still refused.
    assert.throws(() => checkWorkerOwner(null, "terminal-1", true, "terminal-1"), /is a Leader terminal/);
  });

  test("the --allow-no-owner flag does not change a worker that has a project", () => {
    const w = world();
    const j = initJob(w);
    writeRegistry(w, { "terminal-7": record({ ownerKey: "project:p9" }) });
    const r = dispatch(w, j, "terminal-7", "work", "", ["--allow-no-owner"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.last.ownerCheck, "ok");
  });

  test("spawn queue path refuses unregistered split before enqueueing and re-checks ownership on drain", () => {
    const lowRam = { ANTIFAN_SPAWN_PROBE_TEST_OVERRIDE: JSON.stringify({ freeMb: 512, totalMb: 16384, cpuPct: 10, lagMs: 2 }) };
    const highRam = { ANTIFAN_SPAWN_PROBE_TEST_OVERRIDE: JSON.stringify({ freeMb: 8192, totalMb: 16384, cpuPct: 10, lagMs: 2 }) };

    // 1. Unregistered split under low RAM is refused immediately and never enters queue.json.
    const w1 = world(lowRam);
    const j1 = initJob(w1, "q-split");
    writeRegistry(w1, { "terminal-7": record({ ownerKey: "project:p9" }) });
    const refusedEnq = dispatch(w1, j1, "split-226", "work");
    assert.equal(refusedEnq.code, 4, refusedEnq.stderr);
    assert.match(refusedEnq.stderr, /unregistered split pane/);
    const q1 = cli(w1, ["queue", "list"]);
    assert.equal(q1.code, 0, q1.stderr);
    assert.equal(q1.last.totalPending, 0, "unregistered split must not be queued");

    // 2. Valid worker enqueued under low RAM, then removed from registry before drain -> drain fails cleanly without writing job.json.
    const w2 = world(lowRam);
    const j2 = initJob(w2, "q-stale");
    writeRegistry(w2, { "terminal-7": record({ ownerKey: "project:p9" }) });
    const enq = dispatch(w2, j2, "terminal-7", "work");
    assert.equal(enq.code, 0, enq.stderr);
    assert.equal(enq.last.queued, true);
    assert.equal(j2.job().rounds.length, 0);

    writeRegistry(w2, {});
    const drainedFail = cli(w2, ["queue", "drain"], highRam);
    assert.equal(drainedFail.code, 0, drainedFail.stderr);
    assert.equal(drainedFail.last.spawned.length, 0);
    assert.equal(drainedFail.last.failed.length, 1);
    assert.match(drainedFail.last.failed[0].error, /not registered in leader-terminals\.json/);
    assert.equal(j2.job().rounds.length, 0, "failed drain must not append round");

    // 3. Valid worker still registered at drain time -> drains and dispatches cleanly.
    const w3 = world(lowRam);
    const j3 = initJob(w3, "q-ok");
    writeRegistry(w3, { "terminal-7": record({ ownerKey: "project:p9" }) });
    const enq3 = dispatch(w3, j3, "terminal-7", "work");
    assert.equal(enq3.code, 0, enq3.stderr);
    assert.equal(enq3.last.queued, true);
    const drainedOk = cli(w3, ["queue", "drain"], highRam);
    assert.equal(drainedOk.code, 0, drainedOk.stderr);
    assert.equal(drainedOk.last.spawned.length, 1);
    assert.equal(drainedOk.last.failed.length, 0);
    assert.equal(j3.job().rounds.length, 1);
  });
});
