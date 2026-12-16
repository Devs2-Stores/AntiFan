// leader-k3c-wait-early-settle.test.mjs - Regression tests for K3c:
// `leader-job.mjs wait` must never falsely emit `all-settled` when a job is still `open`
// (undispatched or queued/spawning in the FIFO spawn queue) or has 0 rounds; and must still
// emit `all-settled` cleanly once a real round has settled (and after a queued ticket drains).

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, test } from "node:test";

import * as lj from "../../scripts/leader/leader-job.mjs";
import { CLI, cleanup, cli, dispatch, initJob, world, writeReport, writeRun } from "./leader-job-cli-helpers.mjs";

const require = createRequire(import.meta.url);
const { SpawnQueue } = require("../../scripts/lib/spawn-queue.cjs");

const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), "leader-k3c-wait-"));

after(() => {
  cleanup();
  fs.rmSync(TEMP, { recursive: true, force: true });
});

function writeRegistry(configDir, workers, leaders = ["terminal-1"]) {
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, "leader-terminals.json"), JSON.stringify({ schema: 1, leaders, workers }, null, 2));
}

function readJob(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, "job.json"), "utf8"));
}

function writeJob(dir, job) {
  fs.writeFileSync(path.join(dir, "job.json"), `${JSON.stringify(job, null, 2)}\n`);
}

function runCliAsync(w, args, envOverride = {}) {
  return new Promise((resolve, reject) => {
    const env = { ...w.env, ...envOverride };
    const child = spawn(process.execPath, [CLI, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      const lines = stdout
        .split("\n")
        .filter((l) => l.startsWith("{"))
        .map((l) => JSON.parse(l));
      resolve({ code, lines, last: lines.at(-1), stdout, stderr });
    });
  });
}

function withWorldEnv(w, extra, fn) {
  const merged = { ...w.env, ...extra };
  const saved = {};
  for (const k of Object.keys(merged)) {
    saved[k] = process.env[k];
    process.env[k] = merged[k];
  }
  const restore = () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  const out = fn();
  if (out && typeof out.finally === "function") return out.finally(restore);
  restore();
  return out;
}

describe("K3c-1: classifyWaitNoOpenRounds pure decision matrix", () => {
  test("never classifies open, queued, spawning, or zero-round jobs as settled", () => {
    assert.equal(lj.classifyWaitNoOpenRounds({ job: "j1", state: "open", rounds: [] }, []).action, "not-dispatched");
    assert.equal(lj.classifyWaitNoOpenRounds({ job: "j1", state: "dispatched", rounds: [] }, []).action, "not-dispatched");
    assert.equal(
      lj.classifyWaitNoOpenRounds({ job: "j1", state: "open", rounds: [] }, [{ ticketId: "sq-1", status: "queued" }]).action,
      "wait-queue",
    );
    assert.equal(
      lj.classifyWaitNoOpenRounds({ job: "j1", state: "open", rounds: [] }, [{ ticketId: "sq-2", status: "spawning" }]).action,
      "wait-queue",
    );
    assert.equal(
      lj.classifyWaitNoOpenRounds(
        { job: "j1", state: "settled", rounds: [{ n: 1, settledAt: 1000 }] },
        [{ ticketId: "sq-3", status: "queued" }],
      ).action,
      "wait-queue",
    );
  });

  test("preserves dead, closed, and genuinely settled decisions when no queue ticket is active", () => {
    assert.equal(
      lj.classifyWaitNoOpenRounds({ job: "j1", state: "worker_dead", rounds: [{ n: 1, deadAt: 1000 }] }, []).action,
      "dead",
    );
    assert.equal(
      lj.classifyWaitNoOpenRounds({ job: "j1", state: "settled", rounds: [{ n: 1, settledAt: 1000 }] }, []).action,
      "settled",
    );
    assert.equal(
      lj.classifyWaitNoOpenRounds({ job: "j1", state: "dispatched", rounds: [{ n: 1, settledAt: 1000 }] }, []).action,
      "settled",
    );
    assert.equal(lj.classifyWaitNoOpenRounds({ job: "j1", state: "closed", rounds: [{ n: 1, settledAt: 1000 }] }, []).action, "settled");
  });
});

describe("K3c-1: wait refuses undispatched open/zero-round jobs instead of returning all-settled", () => {
  test("wait --validate on an open job with 0 rounds and no queue ticket exits REFUSED (4) without all-settled", () => {
    const w = world();
    const init = cli(w, ["init", "--kind", "adhoc", "--slug", "k3c-open-only", "--title", "Open only"]);
    assert.equal(init.code, 0, init.stderr);
    const dir = init.last.jobDir;

    const res = cli(w, ["wait", "--job", dir, "--validate", "--poll-ms", "20", "--timeout-min", "0.02"]);
    assert.equal(res.code, lj.EXIT.REFUSED, res.stdout + res.stderr);
    assert.equal(res.last?.event, "not-dispatched");
    assert.equal(res.last?.state, "open");
    assert.equal(
      res.lines.some((l) => l.event === "all-settled"),
      false,
      "must never emit all-settled for an undispatched open job",
    );
    assert.equal(readJob(dir).state, "open");
  });

  test("wait on a corrupted dispatched job with 0 rounds exits REFUSED (4) and does not mark it settled", () => {
    const w = world();
    const init = cli(w, ["init", "--kind", "adhoc", "--slug", "k3c-dispatched-zero", "--title", "Zero rounds"]);
    assert.equal(init.code, 0, init.stderr);
    const dir = init.last.jobDir;
    const job = readJob(dir);
    job.state = "dispatched";
    writeJob(dir, job);

    const res = cli(w, ["wait", "--job", dir, "--poll-ms", "20", "--timeout-min", "0.02"]);
    assert.equal(res.code, lj.EXIT.REFUSED, res.stdout + res.stderr);
    assert.equal(res.last?.event, "not-dispatched");
    assert.equal(
      res.lines.some((l) => l.event === "all-settled"),
      false,
    );
    assert.equal(readJob(dir).state, "dispatched", "must not mutate zero-round dispatched job to settled");
  });
});

describe("K3c-1: wait handles spawn-queued and spawning jobs end-to-end (19:05 hestia-w3-guide repro)", () => {
  test("quick-dispatch queued under CPU pressure -> wait times out while overloaded, then drains -> waits -> settles cleanly once host recovers", async () => {
    const w = world({
      ANTIFAN_LEADER_MAX_CPU: "90",
      ANTIFAN_SPAWN_PROBE_TEST_OVERRIDE: JSON.stringify({ freeMb: 8192, totalMb: 16384, cpuPct: 100, lagMs: 2 }),
      LEADER_AGY_BIN: "",
    });
    writeRegistry(w.config, {
      "terminal-2381": { leaderId: "terminal-1", ownerKey: "project:demo", cli: "omp" },
    });

    // 1. Reproduce 19:05: quick-dispatch --auto-create-worker --queue hits CPU 100% > 90% inside dispatch
    //    and returns ok:true, queued:true while job.json remains state:"open", rounds:[].
    let quickOut = null;
    await withWorldEnv(w, {}, async () => {
      const flags = new Map([
        ["slug", ["hestia-w3-repro"]],
        ["title", ["Hestia W3 guide repro"]],
        ["task", ["Build the user guide"]],
        ["auto-create-worker", [true]],
        ["queue", [true]],
        ["no-send", [true]],
        ["cli", ["omp"]],
        ["reason", ["test fixture picks omp"]],
        ["tier", ["standard"]],
      ]);
      const code = await lj.cmdQuickDispatch(flags, {
        createWorker: async () => ({ sessionId: "terminal-2381", reused: false }),
        suppressEmit: true,
        onEmit: (o) => {
          quickOut = o;
        },
      });
      assert.equal(code, lj.EXIT.OK);
    });
    assert.equal(quickOut?.ok, true);
    assert.equal(quickOut?.queued, true);
    const dir = quickOut.jobDir;
    assert.equal(readJob(dir).state, "open");
    assert.equal(readJob(dir).rounds.length, 0);

    // 2. While host is STILL overloaded, wait --validate must NOT emit all-settled; it waits and times out cleanly.
    const whileHot = cli(w, ["wait", "--job", dir, "--validate", "--poll-ms", "20", "--timeout-min", "0.004"]);
    assert.equal(whileHot.code, lj.EXIT.TIMEOUT, whileHot.stdout + whileHot.stderr);
    assert.equal(whileHot.last?.event, "timeout");
    assert.ok(Array.isArray(whileHot.last?.queuedTickets) && whileHot.last.queuedTickets.length === 1);
    assert.equal(
      whileHot.lines.some((l) => l.event === "all-settled"),
      false,
      "must not emit all-settled while ticket is queued",
    );
    assert.equal(readJob(dir).state, "open");

    // 3. Once host CPU drops below ceiling, wait --validate drains the queued ticket -> dispatches round 1 ->
    //    keeps waiting while round 1 is running -> settles & validates ONLY after the worker finishes!
    const coolEnv = {
      ANTIFAN_SPAWN_PROBE_TEST_OVERRIDE: JSON.stringify({ freeMb: 8192, totalMb: 16384, cpuPct: 12, lagMs: 2 }),
      LEADER_AGY_BIN: "",
    };
    const waitPromise = runCliAsync(w, ["wait", "--job", dir, "--validate", "--poll-ms", "25", "--timeout-min", "0.2"], coolEnv);

    // Wait until the queued ticket drains and writes round 1 into job.json.
    const deadline = Date.now() + 5000;
    let dispatchedJob = null;
    while (Date.now() < deadline) {
      const cur = readJob(dir);
      if (cur.state === "dispatched" && cur.rounds.length === 1) {
        dispatchedJob = cur;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(dispatchedJob, "expected wait to drain queued ticket into dispatched round 1");

    // Worker writes a valid adhoc report and transitions OMP run file to idle with runSeq 1.
    const r1 = dispatchedJob.rounds[0];
    const reportBody = [
      "STATUS: DONE",
      "```json",
      JSON.stringify({
        schema: "leader-report/1",
        status: "DONE",
        job: dispatchedJob.job,
        key: dispatchedJob.slug,
        round: 1,
        summary: "Guide complete.",
        files: [],
        evidence: ["repro->ok"],
        notChecked: ["none"],
      }),
      "```",
    ].join("\n");
    fs.writeFileSync(r1.reportPath, `${reportBody}\n`);
    writeRun(w, r1.worker.terminal, { state: "idle", runSeq: 1, ompSessionId: "omp-new", lastEventAt: Date.now() + 5000 });

    const done = await waitPromise;
    assert.equal(done.code, lj.EXIT.OK, done.stdout + done.stderr);
    assert.ok(done.lines.some((l) => l.event === "round-settled" && l.round === 1));
    assert.ok(done.lines.some((l) => l.event === "all-settled" && l.state === "settled"));
    assert.equal(readJob(dir).rounds[0].report?.valid, true);
  });

  test("wait stays waiting while ticket is spawning (mid-dispatch), then settles once round 1 finishes", async () => {
    const w = world();
    writeRegistry(w.config, { "terminal-7": { leaderId: "terminal-1", ownerKey: "project:demo", cli: "omp" } });
    const j = initJob(w, "k3c-spawning");
    const queueDir = path.join(path.dirname(path.resolve(w.runs)), "spawn-queue");
    fs.mkdirSync(queueDir, { recursive: true });
    const now = Date.now();
    fs.writeFileSync(
      path.join(queueDir, "queue.json"),
      JSON.stringify(
        {
          schema: "spawn-queue/1",
          nextSeq: 2,
          updatedAt: now,
          tickets: [
            {
              ticketId: "sq-spawning-1",
              seq: 1,
              source: "leader-dispatch",
              kind: "omp",
              status: "spawning",
              leaderId: "terminal-1",
              jobDir: j.dir.replace(/\\/g, "/"),
              jobName: j.job().job,
              createdAt: now - 500,
              updatedAt: now,
              expiresAt: now + 60_000,
              ownerPid: process.pid,
            },
          ],
          recentSpawns: [],
        },
        null,
        2,
      ),
    );

    const waitPromise = runCliAsync(w, ["wait", "--job", j.dir, "--poll-ms", "25", "--timeout-min", "0.2"]);
    await new Promise((r) => setTimeout(r, 120));
    // Simulate the draining process finishing dispatch and clearing the spawning ticket.
    assert.equal(dispatch(w, j, "terminal-7").code, 0);
    fs.writeFileSync(
      path.join(queueDir, "queue.json"),
      JSON.stringify({ schema: "spawn-queue/1", nextSeq: 2, updatedAt: Date.now(), tickets: [], recentSpawns: [] }, null, 2),
    );
    writeRun(w, "terminal-7", { state: "idle", runSeq: 1, ompSessionId: "omp-new", lastEventAt: Date.now() + 5000 });

    const done = await waitPromise;
    assert.equal(done.code, lj.EXIT.OK, done.stdout + done.stderr);
    assert.ok(done.lines.some((l) => l.event === "round-settled" && l.round === 1));
    assert.equal(done.last?.event, "all-settled");
    assert.equal(done.last?.state, "settled");
  });

  test("wait exits non-zero with spawn-cancelled if its queued ticket is cancelled while waiting", async () => {
    const w = world({
      ANTIFAN_LEADER_MAX_CPU: "90",
      ANTIFAN_SPAWN_PROBE_TEST_OVERRIDE: JSON.stringify({ freeMb: 8192, totalMb: 16384, cpuPct: 100, lagMs: 2 }),
    });
    const init = cli(w, ["init", "--kind", "adhoc", "--slug", "k3c-cancelled", "--title", "Cancelled queue test"]);
    assert.equal(init.code, 0, init.stderr);
    const dir = init.last.jobDir;
    const queueDir = path.join(path.dirname(path.resolve(w.runs)), "spawn-queue");
    const q = new SpawnQueue({ dataRoot: w.root, queueDir, runsDir: w.runs });
    const enq = q.enqueue({
      source: "leader-dispatch",
      kind: "omp",
      leaderId: "terminal-1",
      jobDir: dir.replace(/\\/g, "/"),
      jobName: readJob(dir).job,
      label: "k3c-cancelled r1",
      reasons: ["CPU 100% > 90%"],
      payload: { jobDir: dir.replace(/\\/g, "/"), worker: "terminal-7", kind: "work" },
    });
    q.stop();

    const emitted = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    let code;
    await withWorldEnv(w, {}, async () => {
      process.stdout.write = (chunk) => {
        for (const line of String(chunk).split("\n")) {
          if (line.startsWith("{")) emitted.push(JSON.parse(line));
        }
        return true;
      };
      try {
        const flags = new Map([
          ["job", [dir]],
          ["poll-ms", ["25"]],
          ["timeout-min", ["0.1"]],
        ]);
        code = await lj.cmdWait(flags, {
          drainQueue: async () => {
            const qCancel = new SpawnQueue({ dataRoot: w.root, queueDir, runsDir: w.runs });
            qCancel.cancel(enq.ticketId, "operator cancelled");
            qCancel.stop();
          },
        });
      } finally {
        process.stdout.write = origWrite;
      }
    });

    assert.equal(code, lj.EXIT.REFUSED);
    assert.equal(emitted.at(-1)?.event, "spawn-cancelled");
    assert.equal(emitted.at(-1)?.ticketId, enq.ticketId);
    assert.equal(
      emitted.some((l) => l.event === "all-settled"),
      false,
    );
  });

  test("control: wait --validate on an already-settled job still emits all-settled and validates normally", () => {
    const w = world();
    writeRegistry(w.config, { "terminal-7": { leaderId: "terminal-1", ownerKey: "project:demo", cli: "omp" } });
    const j = initJob(w, "k3c-already-settled");
    assert.equal(dispatch(w, j, "terminal-7").code, 0);
    writeReport(j, 1, "DONE");
    writeRun(w, "terminal-7", { state: "idle", runSeq: 1, ompSessionId: "omp-new", lastEventAt: Date.now() + 5000 });

    const firstWait = cli(w, ["wait", "--job", j.dir, "--poll-ms", "20", "--timeout-min", "0.05"]);
    assert.equal(firstWait.code, lj.EXIT.OK, firstWait.stdout + firstWait.stderr);
    assert.equal(firstWait.last?.event, "all-settled");
    assert.equal(j.job().state, "settled");

    // Calling wait --validate on the already-settled job (e.g. wait-any alsoReady workflow) must still work.
    const secondWait = cli(w, ["wait", "--job", j.dir, "--validate", "--poll-ms", "20", "--timeout-min", "0.05"]);
    assert.equal(secondWait.code, lj.EXIT.OK, secondWait.stdout + secondWait.stderr);
    assert.ok(secondWait.lines.some((l) => l.event === "all-settled" && l.state === "settled"));
    assert.equal(j.job().rounds[0].report?.valid, true);
  });
});
