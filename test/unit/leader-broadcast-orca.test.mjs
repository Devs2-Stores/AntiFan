import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, describe, test } from "node:test";

import {
  createOrcaBroadcastSender,
  isOrcaFromHandle,
  readBroadcastQueue,
  runBroadcast,
  runBroadcastFlush,
} from "../../scripts/leader/broadcast.mjs";
import { cleanup, dispatch, initJob, world, writeRun } from "./leader-job-cli-helpers.mjs";

after(cleanup);

function readBroadcastLog(jobDir) {
  const file = path.join(jobDir, "broadcasts.jsonl");
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function writeRegistryFile(w, data) {
  fs.writeFileSync(path.join(w.config, "leader-terminals.json"), JSON.stringify(data));
}

describe("broadcast --send and --flush --send via orca CLI", () => {
  test("dry-run (no --send) never invokes runOrca and stays mode=plan", async () => {
    const w = world();
    const now = Date.now();
    const j = initJob(w, "dry-run", "501");
    assert.equal(dispatch(w, j, "term_dry", "work").code, 0);
    writeRun(w, "term_dry", { state: "idle", runSeq: 1, pid: process.pid, lastEventAt: now - 5_000, updatedAt: now });
    const registry = { schema: 1, leaders: ["terminal-1"], workers: { term_dry: { leaderId: "terminal-1" } } };
    writeRegistryFile(w, registry);

    let orcaCalls = 0;
    const res = await runBroadcast(
      {
        text: "Dry run status",
        send: false,
        jobs: [{ dir: j.dir, job: j.job() }],
        leader: "terminal-1",
        runsDir: w.runs,
        sessionsDir: path.join(w.root, "no-sessions"),
        configDir: w.config,
        configFile: path.join(w.root, "no-omp", "config.yml"),
        env: w.env,
        now,
      },
      {
        registry,
        runOrca: () => {
          orcaCalls += 1;
          return { code: 0, stdout: "{}", stderr: "" };
        },
      },
    );

    assert.equal(orcaCalls, 0);
    assert.equal(res.mode, "plan");
    assert.equal(res.ready, 1);
    assert.equal(res.sent, 0);
  });

  test("--send delivers to terminal handle via `orca terminal send` and preserves report format", async () => {
    const w = world();
    const now = Date.now();
    const j = initJob(w, "send-orca", "502");
    assert.equal(dispatch(w, j, "term_ok1", "work").code, 0);
    writeRun(w, "term_ok1", { state: "idle", runSeq: 1, pid: process.pid, lastEventAt: now - 5_000, updatedAt: now });
    const registry = { schema: 1, leaders: ["terminal-1"], workers: { term_ok1: { leaderId: "terminal-1" } } };
    writeRegistryFile(w, registry);

    const calls = [];
    const res = await runBroadcast(
      {
        text: "Sync round 1",
        send: true,
        jobs: [{ dir: j.dir, job: j.job() }],
        leader: "terminal-1",
        runsDir: w.runs,
        sessionsDir: path.join(w.root, "no-sessions"),
        configDir: w.config,
        configFile: path.join(w.root, "no-omp", "config.yml"),
        env: w.env,
        now,
      },
      {
        registry,
        runOrca: (args) => {
          calls.push(args);
          return { code: 0, stdout: JSON.stringify({ ok: true, result: { delivery: "orca-cli" } }), stderr: "" };
        },
      },
    );

    assert.equal(res.exitCode, 0);
    assert.equal(res.sent, 1);
    assert.deepEqual(calls, [["terminal", "send", "--terminal", "term_ok1", "--text", "Sync round 1", "--enter", "--json"]]);
    assert.equal(res.targets[0].status, "sent");
    assert.equal(res.targets[0].delivery, "orca-cli");
    const log = readBroadcastLog(j.dir);
    assert.equal(log.length, 1);
    assert.equal(log[0].sent, true);
    assert.equal(log[0].delivery, "orca-cli");
  });

  test("createOrcaBroadcastSender routes dispatch target (ctx_...) to `orca orchestration send`", async () => {
    const calls = [];
    const sender = createOrcaBroadcastSender({
      from: "orca_session_id:leader-1",
      runOrca: (args) => {
        calls.push(args);
        return { code: 0, stdout: JSON.stringify({ ok: true, result: { delivered: true } }), stderr: "" };
      },
    });
    const out = await sender({ sessionId: "ctx_e89b446b247d", message: "Check status" });
    assert.equal(out.written, true);
    assert.equal(out.delivery, "orca-cli");
    assert.deepEqual(calls, [[
      "orchestration",
      "send",
      "--to",
      "dispatch:ctx_e89b446b247d",
      "--subject",
      "Leader broadcast",
      "--body",
      "Check status",
      "--from",
      "orca_session_id:leader-1",
      "--json",
    ]]);
  });

  test("--flush --send delivers FIFO queued broadcasts via runOrca and drains broadcast-queue.jsonl", async () => {
    const w = world();
    const now = Date.now();
    const jBusy = initJob(w, "flush-orca", "503");
    assert.equal(dispatch(w, jBusy, "term_f1", "work").code, 0);
    writeRun(w, "term_f1", { state: "running", runSeq: 1, pid: process.pid, lastEventAt: now - 5_000, updatedAt: now });
    const registry = { schema: 1, leaders: ["terminal-1"], workers: { term_f1: { leaderId: "terminal-1" } } };
    writeRegistryFile(w, registry);

    // Queue while running
    const qRes = await runBroadcast(
      {
        text: "Queued for idle",
        send: true,
        jobs: [{ dir: jBusy.dir, job: jBusy.job() }],
        leader: "terminal-1",
        runsDir: w.runs,
        sessionsDir: path.join(w.root, "no-sessions"),
        configDir: w.config,
        configFile: path.join(w.root, "no-omp", "config.yml"),
        env: w.env,
        now,
      },
      { registry, runOrca: () => ({ code: 0, stdout: "{}", stderr: "" }) },
    );
    assert.equal(qRes.deferred, 1);
    assert.equal(readBroadcastQueue(jBusy.dir).length, 1);

    // Flip worker to idle and flush with --send
    writeRun(w, "term_f1", { state: "idle", runSeq: 2, pid: process.pid, lastEventAt: now - 1_000, updatedAt: now });
    const flushCalls = [];
    const fRes = await runBroadcastFlush(
      {
        send: true,
        jobs: [{ dir: jBusy.dir, job: jBusy.job() }],
        leader: "terminal-1",
        runsDir: w.runs,
        sessionsDir: path.join(w.root, "no-sessions"),
        configDir: w.config,
        configFile: path.join(w.root, "no-omp", "config.yml"),
        env: w.env,
        now: now + 1000,
      },
      {
        registry,
        runOrca: (args) => {
          flushCalls.push(args);
          return { code: 0, stdout: JSON.stringify({ ok: true, result: { delivery: "flushed-orca" } }), stderr: "" };
        },
      },
    );
    assert.equal(fRes.exitCode, 0);
    assert.equal(fRes.sent, 1);
    assert.deepEqual(flushCalls, [["terminal", "send", "--terminal", "term_f1", "--text", "Queued for idle", "--enter", "--json"]]);
    assert.equal(readBroadcastQueue(jBusy.dir).length, 0);
  });

  test("handles TERMINAL_BUSY (queues), CAPABILITY_RETIRED, and ENOENT (fails cleanly)", async () => {
    const w = world();
    const now = Date.now();
    const jBusy = initJob(w, "err-busy", "504");
    const jRet = initJob(w, "err-ret", "505");
    const jEnoent = initJob(w, "err-enoent", "506");
    assert.equal(dispatch(w, jBusy, "term_busy", "work").code, 0);
    assert.equal(dispatch(w, jRet, "term_ret", "work").code, 0);
    assert.equal(dispatch(w, jEnoent, "term_eno", "work").code, 0);
    for (const id of ["term_busy", "term_ret", "term_eno"]) {
      writeRun(w, id, { state: "idle", runSeq: 1, pid: process.pid, lastEventAt: now - 5_000, updatedAt: now });
    }
    const registry = {
      schema: 1,
      leaders: ["terminal-1"],
      workers: {
        term_busy: { leaderId: "terminal-1" },
        term_ret: { leaderId: "terminal-1" },
        term_eno: { leaderId: "terminal-1" },
      },
    };
    writeRegistryFile(w, registry);

    const res = await runBroadcast(
      {
        text: "Error matrix",
        send: true,
        jobs: [
          { dir: jBusy.dir, job: jBusy.job() },
          { dir: jRet.dir, job: jRet.job() },
          { dir: jEnoent.dir, job: jEnoent.job() },
        ],
        leader: "terminal-1",
        runsDir: w.runs,
        sessionsDir: path.join(w.root, "no-sessions"),
        configDir: w.config,
        configFile: path.join(w.root, "no-omp", "config.yml"),
        env: w.env,
        now,
      },
      {
        registry,
        runOrca: (args) => {
          const target = args[3];
          if (target === "term_busy") {
            return { code: 1, stdout: JSON.stringify({ ok: false, error: { code: "TERMINAL_BUSY", message: "pane running" } }), stderr: "" };
          }
          if (target === "term_ret") {
            return { code: 1, stdout: JSON.stringify({ ok: false, error: { code: "CAPABILITY_RETIRED", message: "retired" } }), stderr: "" };
          }
          return { code: 1, stdout: "", stderr: "", error: Object.assign(new Error("not found"), { code: "ENOENT" }) };
        },
      },
    );

    assert.equal(res.exitCode, 1);
    assert.equal(res.deferred, 1);
    assert.equal(res.failed, 2);
    const byT = new Map(res.targets.map((t) => [t.terminal, t]));
    assert.equal(byT.get("term_busy").status, "deferred");
    assert.equal(byT.get("term_ret").error.code, "CAPABILITY_RETIRED");
    assert.equal(byT.get("term_eno").error.code, "ORCA_UNAVAILABLE");
    assert.equal(readBroadcastQueue(jBusy.dir).length, 1);
  });

  test("omits --from for legacy leader ids (terminal-1) while preserving valid Orca handles", async () => {
    assert.equal(isOrcaFromHandle("terminal-1"), false);
    assert.equal(isOrcaFromHandle("orca_session_id:leader-1"), true);
    assert.equal(isOrcaFromHandle("bot:tong-quan"), true);
    assert.equal(isOrcaFromHandle("term_leader"), true);
    assert.equal(isOrcaFromHandle("dispatch:ctx_123"), true);
    assert.equal(isOrcaFromHandle("run:run_123"), true);
    assert.equal(isOrcaFromHandle("structworker_abc"), true);

    const legacyCalls = [];
    const legacySender = createOrcaBroadcastSender({
      from: "terminal-1",
      runOrca: (args) => {
        legacyCalls.push(args);
        return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: "" };
      },
    });
    await legacySender({ sessionId: "ctx_abc123", message: "Ping legacy" });
    assert.equal(legacyCalls[0].includes("--from"), false);
    assert.deepEqual(legacyCalls[0], [
      "orchestration",
      "send",
      "--to",
      "dispatch:ctx_abc123",
      "--subject",
      "Leader broadcast",
      "--body",
      "Ping legacy",
      "--json",
    ]);

    for (const validFrom of [
      "orca_session_id:leader-1",
      "bot:tong-quan",
      "term_abc",
      "dispatch:ctx_leader",
      "run:run_leader",
      "structworker_123",
    ]) {
      const validCalls = [];
      const sender = createOrcaBroadcastSender({
        from: validFrom,
        runOrca: (args) => {
          validCalls.push(args);
          return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: "" };
        },
      });
      await sender({ sessionId: "ctx_abc123", message: "Ping valid" });
      const fromIdx = validCalls[0].indexOf("--from");
      assert.ok(fromIdx >= 0, `${validFrom} should pass --from`);
      assert.equal(validCalls[0][fromIdx + 1], validFrom);
    }

    const w = world();
    const now = Date.now();
    const j = initJob(w, "send-dispatch-legacy-leader", "507");
    assert.equal(dispatch(w, j, "ctx_e89b446b247d", "work").code, 0);
    writeRun(w, "ctx_e89b446b247d", { state: "idle", runSeq: 1, pid: process.pid, lastEventAt: now - 5_000, updatedAt: now });
    const registry = { schema: 1, leaders: ["terminal-1"], workers: { ctx_e89b446b247d: { leaderId: "terminal-1" } } };
    writeRegistryFile(w, registry);

    const broadcastCalls = [];
    const res = await runBroadcast(
      {
        text: "Dispatch sync",
        send: true,
        jobs: [{ dir: j.dir, job: j.job() }],
        leader: "terminal-1",
        runsDir: w.runs,
        sessionsDir: path.join(w.root, "no-sessions"),
        configDir: w.config,
        configFile: path.join(w.root, "no-omp", "config.yml"),
        env: w.env,
        now,
      },
      {
        registry,
        runOrca: (args) => {
          broadcastCalls.push(args);
          return { code: 0, stdout: JSON.stringify({ ok: true, result: { delivery: "orca-cli" } }), stderr: "" };
        },
      },
    );

    assert.equal(res.exitCode, 0);
    assert.equal(res.sent, 1);
    assert.equal(broadcastCalls[0].includes("--from"), false);
    assert.deepEqual(broadcastCalls[0], [
      "orchestration",
      "send",
      "--to",
      "dispatch:ctx_e89b446b247d",
      "--subject",
      "Leader broadcast",
      "--body",
      "Dispatch sync",
      "--json",
    ]);
  });
});
