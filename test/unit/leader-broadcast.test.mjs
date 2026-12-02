import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, describe, test } from "node:test";

import {
  BROADCAST_SCHEMA,
  BroadcastError,
  LINE_MAX_CHARS,
  activeWorkersOfJob,
  inspectWorkerForBroadcast,
  resolveFilter,
  runBroadcast,
  validateBroadcastText,
} from "../../scripts/leader/broadcast.mjs";
import { cleanup, cli, dispatch, initJob, settle, world, writeRun } from "./leader-job-cli-helpers.mjs";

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

describe("broadcast CLI validation and flags", () => {
  test("rejects missing, empty, flag-swallowed, multi-line, control-char, sigil, and oversized --text", () => {
    const w = world();
    assert.equal(cli(w, ["broadcast"]).code, 2);
    assert.equal(cli(w, ["broadcast", "--text", ""]).code, 2);
    assert.equal(cli(w, ["broadcast", "--text", "   "]).code, 2);
    assert.equal(cli(w, ["broadcast", "--text", "--idle"]).code, 2);
    assert.equal(cli(w, ["broadcast", "--text", "line1\nline2"]).code, 2);
    assert.equal(cli(w, ["broadcast", "--text", "line1\rline2"]).code, 2);
    assert.equal(cli(w, ["broadcast", "--text", "col1\tcol2"]).code, 2);
    assert.equal(cli(w, ["broadcast", "--text", "hi\u200bthere"]).code, 2);
    assert.equal(cli(w, ["broadcast", "--text", "/exit"]).code, 2);
    assert.equal(cli(w, ["broadcast", "--text", "!dir"]).code, 2);
    assert.equal(cli(w, ["broadcast", "--text", "$env:PATH"]).code, 2);
    assert.equal(cli(w, ["broadcast", "--text", "> out.txt"]).code, 2);
    assert.equal(cli(w, ["broadcast", "--text", "a".repeat(LINE_MAX_CHARS + 1)]).code, 2);
    assert.equal(validateBroadcastText("  hello workers  "), "hello workers");
  });

  test("rejects conflicting filters and missing leader without --job", () => {
    const w = world();
    assert.equal(cli(w, ["broadcast", "--text", "hi", "--idle", "--busy"]).code, 2);
    assert.equal(cli(w, ["broadcast", "--text", "hi", "--all", "--idle"]).code, 2);
    assert.throws(() => resolveFilter({ all: true, busy: true }), BroadcastError);
    assert.equal(cli(w, ["broadcast", "--text", "hi"], { ANTIFAN_TERMINAL_SESSION_ID: "" }).code, 2);
  });
});

describe("broadcast target selection, filters, liveness, and logging", () => {
  test("selects live workers of open jobs, defers busy/waiting_user without force, skips dead/closed/other-leader, preserves job.json", () => {
    const w = world({ LEADER_MAX_LIVE_WORKERS: "10" });
    const now = Date.now();

    const jIdle = initJob(w, "job-idle", "101");
    assert.equal(dispatch(w, jIdle, "terminal-10", "work").code, 0);
    writeRun(w, "terminal-10", { state: "idle", runSeq: 1, pid: process.pid, lastEventAt: now - 10_000, updatedAt: now });

    const jRunning = initJob(w, "job-run", "102");
    assert.equal(dispatch(w, jRunning, "terminal-11", "work").code, 0);
    writeRun(w, "terminal-11", { state: "running", runSeq: 1, pid: process.pid, lastEventAt: now - 5_000, updatedAt: now });

    const jWait = initJob(w, "job-wait", "103");
    assert.equal(dispatch(w, jWait, "terminal-12", "work").code, 0);
    writeRun(w, "terminal-12", { state: "waiting_user", runSeq: 1, pid: process.pid, lastEventAt: now - 5_000, updatedAt: now });

    const jEnded = initJob(w, "job-dead-end", "104");
    assert.equal(dispatch(w, jEnded, "terminal-13", "work").code, 0);
    writeRun(w, "terminal-13", { state: "ended", runSeq: 1, pid: process.pid, lastEventAt: now - 5_000, updatedAt: now });

    const jNoRun = initJob(w, "job-dead-norun", "105");
    assert.equal(dispatch(w, jNoRun, "terminal-14", "work").code, 0);
    fs.rmSync(path.join(w.runs, "terminal-14.json"), { force: true });

    const jStale = initJob(w, "job-dead-stale", "106");
    assert.equal(dispatch(w, jStale, "terminal-15", "work").code, 0);
    writeRun(w, "terminal-15", {
      state: "running",
      runSeq: 1,
      pid: process.pid,
      lastEventAt: now - 100 * 60_000,
      updatedAt: now,
    });

    const jClosed = initJob(w, "job-closed", "107");
    assert.equal(dispatch(w, jClosed, "terminal-16", "work").code, 0);
    writeRun(w, "terminal-16", { state: "idle", runSeq: 1, pid: process.pid, lastEventAt: now - 5_000, updatedAt: now });
    jClosed.patch((job) => {
      job.state = "closed";
    });

    const jOtherLeader = initJob(w, "job-other", "108");
    assert.equal(dispatch(w, jOtherLeader, "terminal-17", "work").code, 0);
    writeRun(w, "terminal-17", { state: "idle", runSeq: 1, pid: process.pid, lastEventAt: now - 5_000, updatedAt: now });
    jOtherLeader.patch((job) => {
      job.leader = { terminal: "terminal-2" };
    });

    // Job with no pid field in run file but fresh heartbeat should still be considered alive (ompAlive: null).
    const jNoPidIdle = initJob(w, "job-nopid", "109");
    assert.equal(dispatch(w, jNoPidIdle, "terminal-18", "work").code, 0);
    writeRun(w, "terminal-18", { state: "idle", runSeq: 1, lastEventAt: now - 5_000, updatedAt: now });

    const snapshotJobJson = new Map();
    for (const j of [jIdle, jRunning, jWait, jEnded, jNoRun, jStale, jClosed, jOtherLeader, jNoPidIdle]) {
      snapshotJobJson.set(j.dir, fs.readFileSync(path.join(j.dir, "job.json"), "utf8"));
    }

    const rAll = cli(w, ["broadcast", "--text", "Sync status now", "--all"]);
    assert.equal(rAll.code, 0, rAll.stderr);
    const summaryAll = rAll.last;
    assert.equal(summaryAll.cmd, "broadcast");
    assert.equal(summaryAll.mode, "plan");
    assert.equal(summaryAll.filter, "all");
    assert.equal(summaryAll.total, 4);
    assert.equal(summaryAll.ready, 2);
    assert.equal(summaryAll.deferred, 2);
    assert.equal(summaryAll.failed, 0);

    const byTerminal = new Map(summaryAll.targets.map((t) => [t.terminal, t]));
    assert.deepEqual([...byTerminal.keys()].sort(), ["terminal-10", "terminal-11", "terminal-12", "terminal-18"]);

    const tIdle = byTerminal.get("terminal-10");
    assert.equal(tIdle.status, "ready");
    assert.equal(tIdle.deferred, false);
    assert.deepEqual(tIdle.payload, { sessionId: "terminal-10", message: "Sync status now" });
    assert.equal("force" in tIdle.payload, false);

    const tNoPid = byTerminal.get("terminal-18");
    assert.equal(tNoPid.status, "ready");

    const tRun = byTerminal.get("terminal-11");
    assert.equal(tRun.status, "deferred");
    assert.equal(tRun.deferred, true);
    assert.match(tRun.deferredReason, /running/);
    assert.equal("force" in tRun.payload, false);

    const tWait = byTerminal.get("terminal-12");
    assert.equal(tWait.status, "deferred");
    assert.equal(tWait.deferred, true);
    assert.match(tWait.deferredReason, /waiting_user/);

    const targetLines = rAll.lines.filter((l) => l.type === "target");
    assert.equal(targetLines.length, 4);

    // Dead and closed jobs must not get broadcasts.jsonl; matched jobs do.
    for (const deadOrClosed of [jEnded, jNoRun, jStale, jClosed, jOtherLeader]) {
      assert.equal(readBroadcastLog(deadOrClosed.dir).length, 0, `${deadOrClosed.dir} should not have broadcasts.jsonl`);
    }
    const idleLogs = readBroadcastLog(jIdle.dir);
    assert.equal(idleLogs.length, 1);
    assert.equal(idleLogs[0].schema, BROADCAST_SCHEMA);
    assert.equal(idleLogs[0].id, summaryAll.id);
    assert.equal(idleLogs[0].status, "ready");
    assert.equal(idleLogs[0].deferred, false);
    assert.equal(idleLogs[0].sent, false);

    const runLogs = readBroadcastLog(jRunning.dir);
    assert.equal(runLogs.length, 1);
    assert.equal(runLogs[0].status, "deferred");
    assert.equal(runLogs[0].deferred, true);

    // --idle selects only idle live workers
    const rIdle = cli(w, ["broadcast", "--text", "Only idle", "--idle"]);
    assert.equal(rIdle.code, 0);
    assert.deepEqual(rIdle.last.targets.map((t) => t.terminal).sort(), ["terminal-10", "terminal-18"]);
    assert.equal(rIdle.last.deferred, 0);
    assert.equal(readBroadcastLog(jIdle.dir).length, 2, "second broadcast appends to broadcasts.jsonl");
    assert.notEqual(readBroadcastLog(jIdle.dir)[0].id, readBroadcastLog(jIdle.dir)[1].id);
    assert.equal(readBroadcastLog(jRunning.dir).length, 1, "--idle must not append log to running job");

    // --busy selects only running/waiting_user live workers (all deferred)
    const rBusy = cli(w, ["broadcast", "--text", "Only busy", "--busy"]);
    assert.equal(rBusy.code, 0);
    assert.deepEqual(rBusy.last.targets.map((t) => t.terminal).sort(), ["terminal-11", "terminal-12"]);
    assert.equal(rBusy.last.ready, 0);
    assert.equal(rBusy.last.deferred, 2);

    // --job DIR... restricts and deduplicates duplicate job args and filters mismatched --leader
    const rJobScoped = cli(w, [
      "broadcast",
      "--text",
      "Scoped check",
      "--job",
      jIdle.dir,
      "--job",
      jIdle.dir,
      "--job",
      jOtherLeader.dir,
      "--leader",
      "terminal-1",
    ]);
    assert.equal(rJobScoped.code, 0);
    assert.deepEqual(rJobScoped.last.targets.map((t) => t.terminal), ["terminal-10"]);
    assert.ok(rJobScoped.last.skipped.some((s) => s.job === jOtherLeader.job().job && /belongs to leader terminal-2/.test(s.reason)));

    // job.json must remain byte-for-byte untouched across all broadcast calls
    for (const [dir, before] of snapshotJobJson.entries()) {
      assert.equal(fs.readFileSync(path.join(dir, "job.json"), "utf8"), before);
    }
  });

  test("ignores replaced worker from earlier round and deduplicates terminal shared across open jobs", () => {
    const w = world();
    const now = Date.now();

    const j1 = initJob(w, "replaced-worker", "201");
    assert.equal(dispatch(w, j1, "terminal-20", "work").code, 0);
    settle(w, j1, "terminal-20", 1);
    // Keep terminal-20 idle run file around as a leaked/replaced pane, then dispatch round 2 to terminal-21.
    writeRun(w, "terminal-20", { state: "idle", runSeq: 1, pid: process.pid, lastEventAt: now - 5_000, updatedAt: now });
    assert.equal(dispatch(w, j1, "terminal-21", "followup").code, 0);
    writeRun(w, "terminal-21", { state: "idle", runSeq: 1, pid: process.pid, lastEventAt: now - 5_000, updatedAt: now });

    // Second open job sharing terminal-21
    const j2 = initJob(w, "shared-pane", "202");
    writeRun(w, "terminal-21", { state: "idle", runSeq: 1, pid: process.pid, lastEventAt: now - 5_000, updatedAt: now });
    assert.equal(dispatch(w, j2, "terminal-21", "work", "", ["--allow-busy"]).code, 0);

    assert.deepEqual(
      activeWorkersOfJob(j1.job()).map((x) => x.terminal),
      ["terminal-21"],
    );

    const res = cli(w, ["broadcast", "--text", "Pause edits"]);
    assert.equal(res.code, 0, res.stderr);
    assert.equal(res.last.total, 1, "shared terminal receives a single payload");
    assert.equal(res.last.targets[0].terminal, "terminal-21");
    assert.equal(res.last.targets[0].jobs.length, 2);
    assert.equal(readBroadcastLog(j1.dir).length, 1);
    assert.equal(readBroadcastLog(j2.dir).length, 1);
  });

  test("starting and agy workers are treated as live but deferred", () => {
    const w = world();
    const now = Date.now();
    writeRegistryFile(w, {
      schema: 1,
      leaders: ["terminal-1"],
      workers: {
        "terminal-30": { leaderId: "terminal-1", assignedAt: now - 10_000 },
        "terminal-31": { leaderId: "terminal-1", assignedAt: now - 10_000 },
      },
    });
    const starting = inspectWorkerForBroadcast("terminal-30", "omp", { runsDir: w.runs, sessionsDir: w.root, configDir: w.config }, now);
    assert.equal(starting.alive, true);
    assert.equal(starting.bucket, "busy");
    assert.equal(starting.state, "starting");

    const agyAlive = inspectWorkerForBroadcast("terminal-31", "agy", { registry: { workers: { "terminal-31": {} } } }, now);
    assert.equal(agyAlive.alive, true);
    assert.equal(agyAlive.bucket, "busy");
    assert.equal(agyAlive.state, "agy");

    const agyGone = inspectWorkerForBroadcast("terminal-32", "agy", { registry: { workers: { "terminal-31": {} } } }, now);
    assert.equal(agyGone.alive, false);
    assert.equal(agyGone.bucket, "dead");
  });
});

describe("broadcast --send mode and scope safety", () => {
  test("CLI refuses --send with exit 4 when Leader scope is missing or mismatched, without writing logs", () => {
    const w = world();
    const now = Date.now();
    const j = initJob(w, "send-scope", "301");
    assert.equal(dispatch(w, j, "terminal-40", "work").code, 0);
    writeRun(w, "terminal-40", { state: "idle", runSeq: 1, pid: process.pid, lastEventAt: now - 5_000, updatedAt: now });

    // No registry file yet
    const noReg = cli(w, ["broadcast", "--text", "Ping", "--send"]);
    assert.equal(noReg.code, 4);
    assert.equal(readBroadcastLog(j.dir).length, 0);

    // Registry exists, but --leader differs from ANTIFAN_TERMINAL_SESSION_ID
    writeRegistryFile(w, { schema: 1, leaders: ["terminal-1", "terminal-2"], workers: {} });
    const wrongScope = cli(w, ["broadcast", "--text", "Ping", "--leader", "terminal-2", "--send"]);
    assert.equal(wrongScope.code, 4);
    assert.equal(readBroadcastLog(j.dir).length, 0);

    // ANTIFAN_TERMINAL_SESSION_ID is not a marked Leader
    const notLeader = cli(w, ["broadcast", "--text", "Ping", "--send"], { ANTIFAN_TERMINAL_SESSION_ID: "terminal-99" });
    assert.equal(notLeader.code, 4);
    assert.equal(readBroadcastLog(j.dir).length, 0);
  });

  test("runBroadcast --send dispatches only ready owned workers, handles TERMINAL_BUSY and errors, never forces busy panes", async () => {
    const w = world();
    const now = Date.now();

    const jIdle = initJob(w, "send-idle", "401");
    assert.equal(dispatch(w, jIdle, "terminal-50", "work").code, 0);
    writeRun(w, "terminal-50", { state: "idle", runSeq: 2, pid: process.pid, lastEventAt: now - 5_000, updatedAt: now });

    const jBusy = initJob(w, "send-busy", "402");
    assert.equal(dispatch(w, jBusy, "terminal-51", "work").code, 0);
    writeRun(w, "terminal-51", { state: "running", runSeq: 3, pid: process.pid, lastEventAt: now - 5_000, updatedAt: now });

    const jRaceBusy = initJob(w, "send-race", "403");
    assert.equal(dispatch(w, jRaceBusy, "terminal-52", "work").code, 0);
    writeRun(w, "terminal-52", { state: "idle", runSeq: 1, pid: process.pid, lastEventAt: now - 5_000, updatedAt: now });

    const jForeign = initJob(w, "send-foreign", "404");
    assert.equal(dispatch(w, jForeign, "terminal-53", "work").code, 0);
    writeRun(w, "terminal-53", { state: "idle", runSeq: 1, pid: process.pid, lastEventAt: now - 5_000, updatedAt: now });

    const registry = {
      schema: 1,
      leaders: ["terminal-1"],
      workers: {
        "terminal-50": { leaderId: "terminal-1" },
        "terminal-51": { leaderId: "terminal-1" },
        "terminal-52": { leaderId: "terminal-1" },
        "terminal-53": { leaderId: "terminal-2" },
      },
    };
    writeRegistryFile(w, registry);

    const calls = [];
    const res = await runBroadcast(
      {
        text: "Report progress",
        send: true,
        jobs: [
          { dir: jIdle.dir, job: jIdle.job() },
          { dir: jBusy.dir, job: jBusy.job() },
          { dir: jRaceBusy.dir, job: jRaceBusy.job() },
          { dir: jForeign.dir, job: jForeign.job() },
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
        sendMessage: async (payload) => {
          calls.push(payload);
          if (payload.sessionId === "terminal-50") {
            return { written: true, writtenAt: now + 5, delivery: "started" };
          }
          if (payload.sessionId === "terminal-52") {
            throw Object.assign(new Error("Terminal terminal-52 is running"), { code: "TERMINAL_BUSY" });
          }
          throw new Error("unexpected target");
        },
      },
    );

    assert.equal(calls.length, 2, "only owned idle targets call terminal.write");
    assert.deepEqual(
      calls.map((c) => c.sessionId).sort(),
      ["terminal-50", "terminal-52"],
    );
    assert.ok(calls.every((c) => !("force" in c)));

    assert.equal(res.exitCode, 1, "foreign worker refusal marks one failed target");
    assert.equal(res.sent, 1);
    assert.equal(res.deferred, 2);
    assert.equal(res.failed, 1);

    const byT = new Map(res.targets.map((t) => [t.terminal, t]));
    assert.equal(byT.get("terminal-50").status, "sent");
    assert.equal(byT.get("terminal-50").sent, true);
    assert.equal(byT.get("terminal-50").delivery, "started");

    assert.equal(byT.get("terminal-51").status, "deferred");
    assert.equal(byT.get("terminal-51").sent, false);

    assert.equal(byT.get("terminal-52").status, "deferred");
    assert.equal(byT.get("terminal-52").deferred, true);
    assert.match(byT.get("terminal-52").deferredReason, /TERMINAL_BUSY/);

    assert.equal(byT.get("terminal-53").status, "failed");
    assert.equal(byT.get("terminal-53").error.code, "NOT_YOUR_WORKER");

    assert.equal(readBroadcastLog(jIdle.dir)[0].status, "sent");
    assert.equal(readBroadcastLog(jIdle.dir)[0].sent, true);
    assert.equal(readBroadcastLog(jRaceBusy.dir)[0].status, "deferred");
    assert.equal(readBroadcastLog(jForeign.dir)[0].status, "failed");
  });

  test("runBroadcast --send records failures for written:false and OMP_NOT_RUNNING, and skips MCP when all targets are deferred", async () => {
    const w = world();
    const now = Date.now();

    const jWriteFail = initJob(w, "send-writefail", "405");
    assert.equal(dispatch(w, jWriteFail, "terminal-60", "work").code, 0);
    writeRun(w, "terminal-60", { state: "idle", runSeq: 1, pid: process.pid, lastEventAt: now - 5_000, updatedAt: now });

    const jOmpGone = initJob(w, "send-ompgone", "406");
    assert.equal(dispatch(w, jOmpGone, "terminal-61", "work").code, 0);
    writeRun(w, "terminal-61", { state: "idle", runSeq: 1, pid: process.pid, lastEventAt: now - 5_000, updatedAt: now });

    const jDeferredOnly = initJob(w, "send-deferred", "407");
    assert.equal(dispatch(w, jDeferredOnly, "terminal-62", "work").code, 0);
    writeRun(w, "terminal-62", { state: "running", runSeq: 1, pid: process.pid, lastEventAt: now - 5_000, updatedAt: now });

    const registry = {
      schema: 1,
      leaders: ["terminal-1"],
      workers: {
        "terminal-60": { leaderId: "terminal-1" },
        "terminal-61": { leaderId: "terminal-1" },
        "terminal-62": { leaderId: "terminal-1" },
      },
    };
    writeRegistryFile(w, registry);

    const failRes = await runBroadcast(
      {
        text: "Check status",
        send: true,
        jobs: [
          { dir: jWriteFail.dir, job: jWriteFail.job() },
          { dir: jOmpGone.dir, job: jOmpGone.job() },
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
        sendMessage: async (payload) => {
          if (payload.sessionId === "terminal-60") return { written: false, message: "no live shell" };
          throw Object.assign(new Error("OMP exited"), { code: "OMP_NOT_RUNNING" });
        },
      },
    );

    assert.equal(failRes.exitCode, 1);
    assert.equal(failRes.failed, 2);
    assert.equal(failRes.targets.find((t) => t.terminal === "terminal-60").error.code, "NOT_WRITTEN");
    assert.equal(failRes.targets.find((t) => t.terminal === "terminal-61").error.code, "OMP_NOT_RUNNING");

    let sendCalled = false;
    const deferredOnlyRes = await runBroadcast(
      {
        text: "Check status",
        busy: true,
        send: true,
        jobs: [{ dir: jDeferredOnly.dir, job: jDeferredOnly.job() }],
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
        sendMessage: async () => {
          sendCalled = true;
          return { written: true };
        },
      },
    );
    assert.equal(sendCalled, false);
    assert.equal(deferredOnlyRes.exitCode, 0);
    assert.equal(deferredOnlyRes.deferred, 1);
  });
});
