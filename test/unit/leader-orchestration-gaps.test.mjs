// leader-orchestration-gaps.test.mjs - tests for dependency chains in status/needs-me,
// broadcast file queue (--pending / --flush) for busy workers, and fleet-watch mid-round question events.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  BROADCAST_QUEUE_SCHEMA,
  queueFileOf,
  readBroadcastQueue,
  runBroadcast,
  runBroadcastFlush,
  runBroadcastPending,
} from "../../scripts/leader/broadcast.mjs";
import { createServe, watchFleet } from "../../scripts/leader/fleet-watch.mjs";
import { canonDir, depChain } from "../../scripts/leader/job-deps.mjs";
import { cleanup, cli, dispatch, initJob, world, writeRun } from "./leader-job-cli-helpers.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const ASK_SCRIPT = path.join(REPO, "scripts", "leader", "ask-leader.mjs");
const TEMP_FLEET = fs.mkdtempSync(path.join(os.tmpdir(), "leader-orch-gaps-"));
const children = [];

after(() => {
  for (const c of children) {
    if (c.exitCode === null) {
      try {
        c.kill();
      } catch {}
    }
  }
  fs.rmSync(TEMP_FLEET, { recursive: true, force: true });
  cleanup();
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function putRawJob(jobsRoot, name, over = {}) {
  const dir = path.join(jobsRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  const now = Date.now();
  const job = {
    schema: "leader-job/1",
    job: name,
    slug: name,
    createdAt: now,
    updatedAt: now,
    leader: { terminal: "terminal-1", ompSessionId: null },
    subject: { kind: "adhoc", title: name },
    state: "open",
    rounds: [],
    ...over,
  };
  fs.writeFileSync(path.join(dir, "job.json"), JSON.stringify(job, null, 2));
  return {
    dir,
    job: () => JSON.parse(fs.readFileSync(path.join(dir, "job.json"), "utf8")),
    patch: (fn) => {
      const cur = JSON.parse(fs.readFileSync(path.join(dir, "job.json"), "utf8"));
      fn(cur);
      fs.writeFileSync(path.join(dir, "job.json"), JSON.stringify(cur, null, 2));
    },
  };
}

describe("dependency chains in job-deps, status, and needs-me", () => {
  test("depChain walks multi-hop DAG chains, reports done/blocking, and guards against malformed cycles", () => {
    const w = world();
    const a = putRawJob(w.jobs, "chain-a", { state: "open" });
    const b = putRawJob(w.jobs, "chain-b", { state: "open", deps: [canonDir(a.dir)] });
    const c = putRawJob(w.jobs, "chain-c", { state: "open", deps: [canonDir(b.dir)] });
    const plain = putRawJob(w.jobs, "chain-plain", { state: "open" });

    assert.deepEqual(depChain(plain.dir), { hasDeps: false, ready: true, deps: [], blocking: [], chains: [] });

    const dc = depChain(c.dir);
    assert.equal(dc.hasDeps, true);
    assert.equal(dc.ready, false);
    assert.equal(dc.deps.length, 1);
    assert.equal(dc.deps[0].job, "chain-b");
    assert.equal(dc.deps[0].done, false);
    assert.deepEqual(dc.blocking, [{ job: "chain-b", state: "open", jobDir: canonDir(b.dir) }]);
    assert.deepEqual(dc.chains, ["chain-c -> chain-b (open) -> chain-a (open)"]);

    // Hand-corrupted cycle on disk must terminate cleanly instead of recursing forever.
    a.patch((j) => {
      j.deps = [canonDir(c.dir)];
    });
    const cyclic = depChain(c.dir);
    assert.equal(cyclic.chains.length, 1);
    assert.match(cyclic.chains[0], /\(cycle\)/);
  });

  test("LJ status and LJ needs-me surface multi-hop dependency chains and preserve plain jobs", () => {
    const w = world();
    const a = putRawJob(w.jobs, "261202-0001-root-a", { state: "dispatched" });
    const b = putRawJob(w.jobs, "261202-0002-mid-b", { state: "open", deps: [canonDir(a.dir)] });
    const c = putRawJob(w.jobs, "261202-0003-leaf-c", { state: "open", deps: [canonDir(b.dir)] });
    const plain = putRawJob(w.jobs, "261202-0004-plain", { state: "open" });

    const stC = cli(w, ["status", "--job", c.dir]);
    assert.equal(stC.code, 0, stC.stderr);
    const rowC = stC.lines.find((l) => l.job === "261202-0003-leaf-c");
    assert.ok(rowC, "status must emit job row");
    assert.match(rowC.blocking, /blocked by unfinished deps: 261202-0002-mid-b \(open\)/);
    assert.deepEqual(rowC.depChain, ["261202-0003-leaf-c -> 261202-0002-mid-b (open) -> 261202-0001-root-a (dispatched)"]);
    assert.deepEqual(rowC.blockingDeps, [{ job: "261202-0002-mid-b", state: "open", jobDir: canonDir(b.dir) }]);
    assert.equal(rowC.deps[0].done, false);

    // Plain job without deps keeps legacy status output without extra dep fields.
    const stPlain = cli(w, ["status", "--job", plain.dir]);
    assert.equal(stPlain.code, 0, stPlain.stderr);
    const rowPlain = stPlain.lines.find((l) => l.job === "261202-0004-plain");
    assert.equal("deps" in rowPlain, false);
    assert.equal("depChain" in rowPlain, false);
    assert.equal("blockingDeps" in rowPlain, false);

    // needs-me includes transitive depChain on blocked-by-deps row.
    const nm = cli(w, ["needs-me"]);
    assert.equal(nm.code, 0, nm.stderr);
    const nmRowC = nm.last.rows.find((r) => r.job === "261202-0003-leaf-c");
    assert.equal(nmRowC.depGroup, "blocked-by-deps");
    assert.deepEqual(nmRowC.depChain, ["261202-0003-leaf-c -> 261202-0002-mid-b (open) -> 261202-0001-root-a (dispatched)"]);
    assert.match(nmRowC.blocking, /chain: 261202-0003-leaf-c -> 261202-0002-mid-b \(open\) -> 261202-0001-root-a \(dispatched\)/);

    // Once mid-b reaches verified, status clears blockingDeps and shows done:true.
    b.patch((j) => {
      j.state = "verified";
    });
    const stUnblocked = cli(w, ["status", "--job", c.dir]);
    assert.equal(stUnblocked.code, 0, stUnblocked.stderr);
    const rowReady = stUnblocked.lines.find((l) => l.job === "261202-0003-leaf-c");
    assert.equal("blockingDeps" in rowReady, false);
    assert.equal(rowReady.deps[0].done, true);
    assert.match(rowReady.blocking, /no round dispatched yet/);
  });
});

describe("broadcast queue for running workers (--pending and --flush)", () => {
  test("queues running and TERMINAL_BUSY workers in broadcast-queue.jsonl on --send, reports --pending, and flushes FIFO once idle", async () => {
    const w = world();
    const now = Date.now();
    const jIdle = putRawJob(w.jobs, "261202-0101-bc-idle", {
      state: "dispatched",
      rounds: [{ n: 1, kind: "work", worker: { terminal: "terminal-10" }, settledAt: null, deadAt: null }],
    });
    const jBusy = putRawJob(w.jobs, "261202-0102-bc-busy", {
      state: "dispatched",
      rounds: [{ n: 1, kind: "work", worker: { terminal: "terminal-11" }, settledAt: null, deadAt: null }],
    });
    const jRace = putRawJob(w.jobs, "261202-0103-bc-race", {
      state: "dispatched",
      rounds: [{ n: 1, kind: "work", worker: { terminal: "terminal-12" }, settledAt: null, deadAt: null }],
    });

    writeRun(w, "terminal-10", { state: "idle", runSeq: 1, pid: process.pid, lastEventAt: now - 2_000, updatedAt: now });
    writeRun(w, "terminal-11", { state: "running", runSeq: 1, pid: process.pid, lastEventAt: now - 2_000, updatedAt: now });
    writeRun(w, "terminal-12", { state: "idle", runSeq: 1, pid: process.pid, lastEventAt: now - 2_000, updatedAt: now });

    const registry = {
      schema: 1,
      leaders: ["terminal-1"],
      workers: {
        "terminal-10": { leaderId: "terminal-1" },
        "terminal-11": { leaderId: "terminal-1" },
        "terminal-12": { leaderId: "terminal-1" },
      },
    };
    fs.writeFileSync(path.join(w.config, "leader-terminals.json"), JSON.stringify(registry));

    const jobs = [
      { dir: jIdle.dir, job: jIdle.job() },
      { dir: jBusy.dir, job: jBusy.job() },
      { dir: jRace.dir, job: jRace.job() },
    ];
    const sharedOpts = {
      jobs,
      leader: "terminal-1",
      runsDir: w.runs,
      sessionsDir: path.join(w.root, "no-sessions"),
      configDir: w.config,
      configFile: path.join(w.root, "no-omp", "config.yml"),
      env: w.env,
    };

    // Broadcast 1: terminal-10 sent, terminal-11 busy -> queued, terminal-12 races TERMINAL_BUSY -> queued.
    const sentCalls = [];
    const r1 = await runBroadcast(
      { ...sharedOpts, text: "First notice", send: true, now },
      {
        registry,
        sendMessage: async (payload) => {
          sentCalls.push(payload);
          if (payload.sessionId === "terminal-12") {
            throw Object.assign(new Error("busy race"), { code: "TERMINAL_BUSY" });
          }
          return { written: true, writtenAt: now + 10, delivery: "started" };
        },
      },
    );
    assert.equal(r1.exitCode, 0);
    assert.equal(r1.sent, 1);
    assert.equal(r1.deferred, 2);
    assert.equal(r1.queued, 2);
    assert.equal(r1.queueFiles.length, 2);
    assert.equal(readBroadcastQueue(jIdle.dir).length, 0);
    assert.equal(readBroadcastQueue(jBusy.dir).length, 1);
    assert.equal(readBroadcastQueue(jBusy.dir)[0].schema, BROADCAST_QUEUE_SCHEMA);
    assert.equal(readBroadcastQueue(jBusy.dir)[0].text, "First notice");
    assert.equal(readBroadcastQueue(jRace.dir).length, 1);

    // Broadcast 2 while terminal-11 is still running -> second FIFO entry queued.
    const r2 = await runBroadcast(
      { ...sharedOpts, jobs: [{ dir: jBusy.dir, job: jBusy.job() }], text: "Second notice", send: true, now: now + 1000 },
      { registry, sendMessage: async () => ({ written: true }) },
    );
    assert.equal(r2.queued, 1);
    assert.equal(readBroadcastQueue(jBusy.dir).length, 2);

    // --pending reports queued items with current live states (read-only).
    const pend1 = runBroadcastPending({ ...sharedOpts, now: now + 2000 }, { registry });
    assert.equal(pend1.total, 3);
    assert.equal(pend1.ready, 1, "terminal-12 is idle again");
    assert.equal(pend1.deferred, 2, "terminal-11 still running");

    // CLI --pending works read-only and rejects invalid flag combinations.
    const cliPend = cli(w, ["broadcast", "--pending"]);
    assert.equal(cliPend.code, 0, cliPend.stderr);
    assert.equal(cliPend.last.mode, "pending");
    assert.equal(cliPend.last.total, 3);
    assert.equal(cli(w, ["broadcast", "--pending", "--flush"]).code, 2);
    assert.equal(cli(w, ["broadcast", "--pending", "--send"]).code, 2);
    assert.equal(cli(w, ["broadcast", "--flush", "--text", "nope"]).code, 2);

    // Transition terminal-11 to idle and close jRace (dropped on flush --send).
    writeRun(w, "terminal-11", { state: "idle", runSeq: 2, pid: process.pid, lastEventAt: now + 3_000, updatedAt: now + 3_000 });
    jRace.patch((j) => {
      j.state = "closed";
    });
    const updatedJobs = [
      { dir: jIdle.dir, job: jIdle.job() },
      { dir: jBusy.dir, job: jBusy.job() },
      { dir: jRace.dir, job: jRace.job() },
    ];

    // Flush plan mode does not mutate queue files.
    const planFlush = await runBroadcastFlush({ ...sharedOpts, jobs: updatedJobs, send: false, now: now + 3_000 }, { registry });
    assert.equal(planFlush.mode, "flush-plan");
    assert.equal(planFlush.ready, 1, "at most one FIFO message per idle terminal");
    assert.equal(planFlush.deferred, 1, "second message for terminal-11 waits for next idle");
    assert.equal(planFlush.dropped, 1, "closed job entry flagged dropped");
    assert.equal(readBroadcastQueue(jBusy.dir).length, 2, "plan mode keeps queue intact");
    assert.equal(readBroadcastQueue(jRace.dir).length, 1, "plan mode keeps closed queue intact");

    // Flush --send delivers "First notice" to terminal-11, keeps "Second notice" queued, drops closed jRace.
    const flushed = [];
    const sendFlush1 = await runBroadcastFlush(
      { ...sharedOpts, jobs: updatedJobs, send: true, now: now + 4_000 },
      {
        registry,
        sendMessage: async (payload) => {
          flushed.push(payload);
          return { written: true, writtenAt: now + 4_050, delivery: "started" };
        },
      },
    );
    assert.equal(sendFlush1.exitCode, 0);
    assert.equal(sendFlush1.sent, 1);
    assert.equal(sendFlush1.deferred, 1);
    assert.equal(sendFlush1.dropped, 1);
    assert.deepEqual(flushed, [{ sessionId: "terminal-11", message: "First notice" }]);
    assert.equal(readBroadcastQueue(jBusy.dir).length, 1);
    assert.equal(readBroadcastQueue(jBusy.dir)[0].text, "Second notice");
    assert.equal(fs.existsSync(queueFileOf(jRace.dir)), false, "empty queue file is removed");

    // Second flush --send delivers "Second notice" and removes broadcast-queue.jsonl.
    const sendFlush2 = await runBroadcastFlush(
      { ...sharedOpts, jobs: updatedJobs, send: true, now: now + 5_000 },
      {
        registry,
        sendMessage: async (payload) => {
          flushed.push(payload);
          return { written: true, writtenAt: now + 5_050, delivery: "started" };
        },
      },
    );
    assert.equal(sendFlush2.exitCode, 0);
    assert.equal(sendFlush2.sent, 1);
    assert.equal(fs.existsSync(queueFileOf(jBusy.dir)), false);
    assert.deepEqual(
      flushed.map((p) => p.message),
      ["First notice", "Second notice"],
    );
  });
});

describe("fleet-watch mid-round question events and end-to-end ask/reply", () => {
  function makeFleetWorld() {
    const root = fs.mkdtempSync(path.join(TEMP_FLEET, "fw-"));
    const t0 = Date.now();
    const f = {
      t0,
      root,
      configDir: path.join(root, "config"),
      runsDir: path.join(root, "runs"),
      sessionsDir: path.join(root, "sessions"),
      jobsRoot: path.join(root, "jobs"),
      eventsFile: path.join(root, "leader", "terminal-1-events.jsonl"),
    };
    for (const d of [f.configDir, f.runsDir, f.sessionsDir, f.jobsRoot]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(
      path.join(f.configDir, "leader-terminals.json"),
      JSON.stringify({
        schema: 1,
        leaders: ["terminal-1"],
        workers: {
          "terminal-11": { leaderId: "terminal-1", title: "worker-ask", assignedAt: t0 - 600_000 },
        },
      }),
    );
    fs.writeFileSync(
      path.join(f.runsDir, "terminal-11.json"),
      JSON.stringify({
        schema: 1,
        terminalSessionId: "terminal-11",
        pid: process.pid,
        cwd: root,
        ompSessionId: "sess-11",
        state: "running",
        runSeq: 1,
        lastEventAt: t0 - 5_000,
        updatedAt: t0,
        promptHead: "",
      }),
    );
    return f;
  }

  test("fleet-watch --serve emits FLEET! question wake, reminds until answered, and suppresses false worker-stale", () => {
    const f = makeFleetWorld();
    const job = putRawJob(f.jobsRoot, "261202-0201-mid-ask", {
      state: "dispatched",
      rounds: [{ n: 1, kind: "work", worker: { terminal: "terminal-11" }, dispatchedAt: f.t0 - 600_000 }],
    });
    const qDir = path.join(job.dir, "questions");
    fs.mkdirSync(qDir, { recursive: true });
    fs.writeFileSync(
      path.join(qDir, "q-1.json"),
      JSON.stringify({ id: "q-1", round: 1, worker: "terminal-11", text: "Keep sticky header on mobile?", options: ["Keep", "Hide"], askedAt: f.t0 }, null, 2),
    );

    // Simulate worker silent past stale threshold (15m + 10m confirm) while waiting for answer.
    fs.writeFileSync(
      path.join(f.runsDir, "terminal-11.json"),
      JSON.stringify({
        schema: 1,
        terminalSessionId: "terminal-11",
        pid: process.pid,
        cwd: f.root,
        ompSessionId: "sess-11",
        state: "running",
        runSeq: 1,
        lastEventAt: f.t0 - 30 * 60_000,
        updatedAt: f.t0,
        promptHead: "",
      }),
    );

    let clock = f.t0;
    const lines = [];
    const serve = createServe(
      {
        leader: "terminal-1",
        timeoutMin: null,
        staleMin: 15,
        graceSec: 180,
        pollMs: 50,
        configDir: f.configDir,
        runsDir: f.runsDir,
        sessionsDir: f.sessionsDir,
        eventsFile: f.eventsFile,
        reports: new Map(),
        once: false,
        peek: false,
        table: false,
        serve: true,
        watch: false,
        intervalSec: 5,
        coalesceSec: 60,
        realertMin: 15,
        aliveMin: 10,
        staleConfirmMin: 10,
        overlapSec: 60,
        jobsRoot: f.jobsRoot,
        pidOf: () => true,
      },
      { now: () => clock, out: (l) => lines.push(l), cpuOf: () => null, isAlive: () => true },
    );

    assert.equal(serve.start(), 0);
    serve.tick();
    // Advance past 60s coalesce window -> FLEET! question wake goes out.
    clock += 65_000;
    serve.tick();
    const wakes1 = lines.filter((l) => l.startsWith("FLEET! "));
    assert.equal(wakes1.length, 1, lines.join("\n"));
    assert.match(wakes1[0], /question terminal-11/);
    assert.match(wakes1[0], /Keep sticky header on mobile\?/);
    assert.match(wakes1[0], /leader-job\.mjs reply --job .* --id q-1 --text "<answer>" \[--choice "<option>"\]/);

    // Advance 16 minutes -> unresolved digest reminds about q-1, and NO worker-stale wake or suspect fires.
    clock += 16 * 60_000;
    serve.tick();
    const wakes2 = lines.filter((l) => l.startsWith("FLEET! "));
    assert.equal(wakes2.length, 2, lines.join("\n"));
    assert.match(wakes2[1], /FLEET! unresolved 1/);
    assert.match(wakes2[1], /question terminal-11/);
    assert.equal(lines.some((l) => /worker-stale|suspect terminal-11/.test(l)), false, "pending mid-round question suppresses false stall");

    // Once q-1.answer.json is written, question disappears from unresolved digest.
    fs.writeFileSync(
      path.join(qDir, "q-1.answer.json"),
      JSON.stringify({ id: "q-1", text: "Keep it", choice: "Keep", answeredBy: "leader", answeredAt: clock }),
    );
    clock += 16 * 60_000;
    serve.tick();
    assert.equal(lines.filter((l) => l.startsWith("FLEET! ")).length, 2, "no more reminders after reply");
    serve.stop();
  });

  test("end-to-end: ask-leader.mjs writes question -> fleet-watch detects it (exit 5) -> LJ reply unblocks ask-leader.mjs", { timeout: 30_000 }, async () => {
    const w = world();
    const now = Date.now();
    const j = initJob(w, "e2e-ask");
    assert.equal(dispatch(w, j, "terminal-11", "work").code, 0);
    writeRun(w, "terminal-11", { state: "running", runSeq: 1, pid: process.pid, lastEventAt: now - 2_000, updatedAt: now });
    fs.writeFileSync(
      path.join(w.config, "leader-terminals.json"),
      JSON.stringify({
        schema: 1,
        leaders: ["terminal-1"],
        workers: { "terminal-11": { leaderId: "terminal-1", title: "e2e-worker", assignedAt: now - 600_000 } },
      }),
    );

    const eventsFile = path.join(w.root, "leader", "terminal-1-events.jsonl");
    const fleetOpts = {
      leader: "terminal-1",
      timeoutMin: null,
      staleMin: 90,
      graceSec: 180,
      pollMs: 30,
      configDir: w.config,
      runsDir: w.runs,
      sessionsDir: path.join(w.root, "no-sessions"),
      eventsFile,
      jobsRoot: w.jobs,
      reports: new Map(),
      once: true,
      peek: false,
      table: false,
      serve: false,
      pidOf: () => true,
    };

    // Baseline scan consumes new-worker.
    const base = await watchFleet(fleetOpts);
    assert.equal(base.code, 0);

    // Worker invokes ask-leader.mjs without ending its turn.
    const workerEnv = { ...w.env, ANTIFAN_TERMINAL_SESSION_ID: "terminal-11" };
    const child = spawn(
      process.execPath,
      [ASK_SCRIPT, "--job", j.dir, "--text", "Use strict mode?", "--option", "Yes", "--option", "No", "--poll-ms", "80"],
      { stdio: ["ignore", "pipe", "pipe"], env: workerEnv },
    );
    children.push(child);
    let askOut = "";
    let askErr = "";
    child.stdout.on("data", (d) => (askOut += d));
    child.stderr.on("data", (d) => (askErr += d));
    const askDone = new Promise((resolve) => child.on("exit", (code) => resolve({ code, stdout: askOut, stderr: askErr })));

    // Wait for q-1.json to appear.
    const qFile = path.join(j.dir, "questions", "q-1.json");
    const deadline = Date.now() + 10_000;
    while (!fs.existsSync(qFile) && Date.now() < deadline) await sleep(40);
    assert.equal(fs.existsSync(qFile), true, "ask-leader.mjs must write q-1.json");

    // One-shot fleet waiter detects the mid-round question and returns exit 5.
    const detected = await watchFleet(fleetOpts);
    assert.equal(detected.code, 5, JSON.stringify(detected));
    const qEv = detected.events.find((e) => e.kind === "question");
    assert.ok(qEv, "fleet-watch must emit question event");
    assert.equal(qEv.questionId, "q-1");
    assert.equal(qEv.job, path.basename(j.dir));
    assert.equal(qEv.terminal, "terminal-11");
    assert.match(qEv.message, /reply --job/);

    // Subsequent scan does not re-emit the same question event.
    const secondScan = await watchFleet(fleetOpts);
    assert.equal(secondScan.events.length, 0);

    // Leader replies with LJ reply -> writes q-1.answer.json -> ask-leader.mjs wakes and prints answer JSON.
    const rep = cli(w, ["reply", "--job", j.dir, "--id", "q-1", "--text", "Enable strict mode", "--choice", "Yes"]);
    assert.equal(rep.code, 0, rep.stderr);

    const askRes = await askDone;
    assert.equal(askRes.code, 0, askRes.stderr);
    const parsed = JSON.parse(askRes.stdout.trim());
    assert.equal(parsed.id, "q-1");
    assert.equal(parsed.choice, "Yes");
    assert.equal(parsed.text, "Enable strict mode");
    assert.equal(parsed.answeredBy, "leader");
    assert.equal(j.job().state, "dispatched", "mid-round ask/reply keeps round dispatched");
  });
});
