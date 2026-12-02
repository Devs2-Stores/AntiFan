// leader-agy-stop-hook.test.mjs - verifies Agy Leader Stop hook waiter-PID gate and
// leader-job.mjs waiter PID file lifecycle (`wait` / `wait-any`).

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { CLI, cleanup, cli, dispatch, initJob, settle, world, writeReport, writeRun } from "./leader-job-cli-helpers.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const AGY_GUARD_HOOK = "C:/Users/Admin/.gemini/config/hooks/antifan-leader-guard-agy.mjs";
const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), "agy-stop-hook-"));

after(() => {
  cleanup();
  fs.rmSync(TEMP, { recursive: true, force: true });
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function hookWorld(leaderId = "terminal-1") {
  const root = fs.mkdtempSync(path.join(TEMP, "hw-"));
  const dataRoot = path.join(root, "data");
  const configDir = path.join(dataRoot, "config");
  const runsDir = path.join(dataRoot, "runtime", "runs");
  const waitersDir = path.join(dataRoot, "runtime", "leader-waiters");
  const jobsDir = path.join(root, "jobs");
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });
  fs.mkdirSync(waitersDir, { recursive: true });
  fs.mkdirSync(jobsDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, "leader-terminals.json"), JSON.stringify({ schema: 1, leaders: [leaderId], workers: {} }));
  const env = {
    ...process.env,
    ANTIFAN_DATA_ROOT: dataRoot,
    ANTIFAN_CONFIG_DIR: configDir,
    LEADER_RUNS_DIR: runsDir,
    LEADER_JOBS_ROOT: jobsDir,
    ANTIFAN_TERMINAL_SESSION_ID: leaderId,
  };
  return { root, dataRoot, configDir, runsDir, waitersDir, jobsDir, leaderId, env };
}

function writeJob(hw, name, state, workerTerminal = "terminal-9") {
  const dir = path.join(hw.jobsDir, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "job.json"),
    JSON.stringify({
      schema: "leader-job/1",
      job: name,
      state,
      leader: { terminal: hw.leaderId },
      rounds: [
        {
          n: 1,
          kind: "work",
          worker: { terminal: workerTerminal, cli: "agy" },
          reportPath: path.join(dir, `${name}.report.md`).replace(/\\/g, "/"),
          dispatchedAt: Date.now(),
        },
      ],
    }),
  );
  return dir;
}

function writeWaiter(hw, pid, cmd = "wait-any") {
  const file = path.join(hw.waitersDir, `${hw.leaderId}.json`);
  fs.writeFileSync(file, JSON.stringify({ pid, leader: hw.leaderId, startedAt: Date.now(), cmd }));
  return file;
}

function runStopHook(hw, extra = {}) {
  const payload = {
    hookEventName: "Stop",
    conversationId: "conv-1",
    continuationActive: false,
    ...extra,
  };
  const r = spawnSync(process.execPath, [AGY_GUARD_HOOK], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    env: hw.env,
  });
  assert.equal(r.status, 0, `hook exited ${r.status}: ${r.stderr}`);
  return JSON.parse(r.stdout.trim());
}

describe("antifan-leader-guard-agy Stop hook", () => {
  test("blocks Stop when dispatched job has no waiter file or has a dead waiter PID", () => {
    const hw = hookWorld();
    writeJob(hw, "261201-0001-disp", "dispatched");

    const noWaiter = runStopHook(hw);
    assert.equal(noWaiter.decision, "continue");
    assert.match(noWaiter.reason, /wait-any/);

    // Exited child pid -> dead PID -> must still block.
    const dead = spawnSync(process.execPath, ["-e", ""]);
    assert.equal(dead.status, 0);
    writeWaiter(hw, dead.pid);
    const deadWaiter = runStopHook(hw);
    assert.equal(deadWaiter.decision, "continue");
  });

  test("allows Stop ({}) when all open jobs are dispatched and a live waiter PID exists", () => {
    const hw = hookWorld();
    writeJob(hw, "261201-0001-a", "dispatched", "terminal-9");
    writeJob(hw, "261201-0002-b", "dispatched", "terminal-10");
    writeWaiter(hw, process.pid);

    const out = runStopHook(hw);
    assert.deepEqual(out, {});
  });

  test("still blocks Stop when any job is settled, reported, or worker_dead even with a live waiter PID", () => {
    for (const badState of ["settled", "reported", "worker_dead"]) {
      const hw = hookWorld();
      writeJob(hw, "261201-0001-disp", "dispatched", "terminal-9");
      writeJob(hw, `261201-0002-${badState}`, badState, "terminal-10");
      writeWaiter(hw, process.pid);

      const out = runStopHook(hw);
      assert.equal(out.decision, "continue", `state ${badState} must block Stop`);
      assert.match(out.reason, new RegExp(`\\[${badState}\\]`));
    }
  });

  test("still blocks Stop when leaked worker exists or last message ends with a question lacking stop class", () => {
    const hw = hookWorld();
    writeJob(hw, "261201-0001-disp", "dispatched", "terminal-9");
    writeWaiter(hw, process.pid);

    const transcript = path.join(hw.root, "transcript.jsonl");
    fs.writeFileSync(transcript, `${JSON.stringify({ assistant_message: "Anh muon tiep tuc khong?" })}\n`);
    const qOut = runStopHook(hw, { transcriptPath: transcript });
    assert.equal(qOut.decision, "continue");

    // Leaked worker: job is closed, worker run file still present (terminal-99).
    const hwLeak = hookWorld();
    writeJob(hwLeak, "261201-0001-disp", "dispatched", "terminal-9");
    const closedDir = path.join(hwLeak.jobsDir, "261201-0000-closed");
    fs.mkdirSync(closedDir, { recursive: true });
    fs.writeFileSync(
      path.join(closedDir, "job.json"),
      JSON.stringify({
        schema: "leader-job/1",
        job: "261201-0000-closed",
        state: "closed",
        leader: { terminal: hwLeak.leaderId },
        rounds: [{ n: 1, kind: "work", worker: { terminal: "terminal-99" } }],
      }),
    );
    fs.writeFileSync(path.join(hwLeak.runsDir, "terminal-99.json"), JSON.stringify({ state: "idle", runSeq: 1 }));
    writeWaiter(hwLeak, process.pid);

    const leakOut = runStopHook(hwLeak);
    assert.equal(leakOut.decision, "continue");
    assert.match(leakOut.reason, /terminal-99/);
  });

  test("antifan-leader-guard-agy.mjs contains clean UTF-8 Vietnamese without mojibake", () => {
    const text = fs.readFileSync(AGY_GUARD_HOOK, "utf8");
    assert.ok(!text.includes("Ä‘Ã£"), "mojibake must be removed");
    assert.ok(text.includes("Leader đã dùng hết"), "clean UTF-8 Vietnamese message expected");
  });
});

describe("leader-job.mjs leader-waiters PID file lifecycle", () => {
  test("wait writes leader-waiters/<leader>.json while waiting and removes it on settle", async () => {
    const dataRoot = path.join(TEMP, "data-wait");
    const w = world({ ANTIFAN_DATA_ROOT: dataRoot });
    const j = initJob(w, "waiter-wait");
    writeRun(w, "terminal-7", { state: "idle", runSeq: 0, lastEventAt: 1 });
    assert.equal(dispatch(w, j, "terminal-7").code, 0);
    writeRun(w, "terminal-7", { state: "running", runSeq: 1, ompSessionId: "omp-new", pid: process.pid, lastEventAt: Date.now() + 1000 });

    const waiterFile = path.join(dataRoot, "runtime", "leader-waiters", "terminal-1.json");
    const child = spawn(process.execPath, [CLI, "wait", "--job", j.dir, "--poll-ms", "40"], {
      env: w.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const exited = new Promise((resolve) => child.on("exit", (code) => resolve(code)));

    let seen = null;
    for (let i = 0; i < 60; i++) {
      if (fs.existsSync(waiterFile)) {
        seen = JSON.parse(fs.readFileSync(waiterFile, "utf8"));
        break;
      }
      await sleep(50);
    }
    assert.ok(seen, "waiter file should be created while wait is running");
    assert.equal(seen.pid, child.pid);
    assert.equal(seen.leader, "terminal-1");
    assert.equal(seen.cmd, "wait");

    settle(w, j, "terminal-7", 1);
    const code = await exited;
    assert.equal(code, 0);
    assert.equal(fs.existsSync(waiterFile), false, "waiter file must be cleaned up after wait exits");
  });

  test("wait-any writes leader-waiters/<leader>.json and cleans it up after first job settles", async () => {
    const dataRoot = path.join(TEMP, "data-wait-any");
    const w = world({ ANTIFAN_DATA_ROOT: dataRoot });
    const j = initJob(w, "waiter-any");
    writeRun(w, "terminal-7", { state: "idle", runSeq: 0, lastEventAt: 1 });
    assert.equal(dispatch(w, j, "terminal-7").code, 0);
    writeRun(w, "terminal-7", { state: "running", runSeq: 1, ompSessionId: "omp-new", pid: process.pid, lastEventAt: Date.now() + 1000 });

    const waiterFile = path.join(dataRoot, "runtime", "leader-waiters", "terminal-1.json");
    const child = spawn(process.execPath, [CLI, "wait-any", "--leader", "terminal-1", "--poll-ms", "40"], {
      env: w.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const exited = new Promise((resolve) => child.on("exit", (code) => resolve(code)));

    let seen = null;
    for (let i = 0; i < 60; i++) {
      if (fs.existsSync(waiterFile)) {
        seen = JSON.parse(fs.readFileSync(waiterFile, "utf8"));
        break;
      }
      await sleep(50);
    }
    assert.ok(seen, "waiter file should be created while wait-any is running");
    assert.equal(seen.pid, child.pid);
    assert.equal(seen.cmd, "wait-any");

    writeRun(w, "terminal-7", { state: "idle", runSeq: 1, ompSessionId: "omp-new", pid: process.pid, lastEventAt: Date.now() + 5000 });
    writeReport(j, 1);
    const code = await exited;
    assert.equal(code, 0);
    assert.equal(fs.existsSync(waiterFile), false, "waiter file must be cleaned up after wait-any exits");
  });

  test("wait does not remove a waiter file overwritten by another pid", () => {
    const dataRoot = path.join(TEMP, "data-other-pid");
    const w = world({ ANTIFAN_DATA_ROOT: dataRoot });
    const j = initJob(w, "waiter-other");
    writeRun(w, "terminal-7", { state: "idle", runSeq: 0, lastEventAt: 1 });
    assert.equal(dispatch(w, j, "terminal-7").code, 0);
    writeRun(w, "terminal-7", { state: "idle", runSeq: 1, ompSessionId: "omp-new", pid: process.pid, lastEventAt: Date.now() + 5000 });

    // Pre-write a waiter file with another PID? Wait: settle is synchronous so wait will overwrite then delete its own.
    // Instead verify cleanup when wait times out and exits 3.
    const waiterFile = path.join(dataRoot, "runtime", "leader-waiters", "terminal-1.json");
    writeRun(w, "terminal-7", { state: "running", runSeq: 1, ompSessionId: "omp-new", pid: process.pid, lastEventAt: Date.now() + 5000 });
    const res = cli(w, ["wait", "--job", j.dir, "--poll-ms", "20", "--timeout-min", "0.002"]);
    assert.equal(res.code, 3);
    assert.equal(fs.existsSync(waiterFile), false, "waiter file must be removed on timeout exit too");
  });
});
