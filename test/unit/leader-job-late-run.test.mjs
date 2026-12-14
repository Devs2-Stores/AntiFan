// A round marked undelivered whose run starts late (input sat unsent until Enter) is revived and settled;
// wait presses Enter once before calling a worker undelivered; reap lists dead worker panes of one Leader only.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, describe, test } from "node:test";

import { planReap } from "../../scripts/leader/reap-workers.mjs";
import { cleanup, cli, dispatch, initJob, world, writeReport, writeRun } from "./leader-job-cli-helpers.mjs";

after(cleanup);

/** A job whose round 1 was dispatched to terminal-7 and then marked undelivered, as `wait` does after 90 s. */
function undeliveredJob(w) {
  const j = initJob(w, "late");
  writeRun(w, "terminal-7", { ompSessionId: "omp-a", state: "idle", runSeq: 3, pid: process.pid });
  assert.equal(dispatch(w, j, "terminal-7", "followup").code, 0);
  j.patch((job) => {
    const r = job.rounds[0];
    r.deadAt = r.dispatchedAt + 91_000;
    r.deadWhy = "undelivered: OMP is alive and idle but started no run in 91 s after the input: it never took the prompt";
    r.undelivered = true;
    job.state = "worker_dead";
  });
  return j;
}

describe("late run after an undelivered verdict", () => {
  test("status revives the round, validate-report reads its report", () => {
    const w = world();
    const j = undeliveredJob(w);
    assert.equal(j.job().state, "worker_dead");
    writeRun(w, "terminal-7", { ompSessionId: "omp-a", state: "idle", runSeq: 4, pid: process.pid, lastEventAt: Date.now() + 5000 });
    assert.equal(cli(w, ["status", "--job", j.dir]).code, 0);
    const job = j.job();
    assert.equal(job.state, "settled");
    assert.equal(job.rounds[0].deadAt, undefined);
    assert.equal(job.rounds[0].undelivered, undefined);
    assert.ok(job.rounds[0].settledAt > 0);
    assert.match(job.rounds[0].revivedFrom.why, /^undelivered:/);
    writeReport(j, 1);
    const v = cli(w, ["validate-report", "--job", j.dir]);
    assert.equal(v.code, 0, v.stderr);
  });

  test("a run that never started keeps the verdict", () => {
    const w = world();
    const j = undeliveredJob(w);
    cli(w, ["status", "--job", j.dir]);
    assert.equal(j.job().state, "worker_dead");
    assert.ok(j.job().rounds[0].deadAt);
  });

  test("wait emits round-settled for the revived round", () => {
    const w = world();
    const j = undeliveredJob(w);
    writeRun(w, "terminal-7", { ompSessionId: "omp-a", state: "idle", runSeq: 4, pid: process.pid, lastEventAt: Date.now() + 5000 });
    const waited = cli(w, ["wait", "--job", j.dir, "--poll-ms", "20", "--timeout-min", "0.05"]);
    assert.equal(waited.code, 0, waited.stderr);
    assert.ok(waited.lines.some((l) => l.event === "round-settled" && l.round === 1 && l.revivedFromUndelivered));
  });

  test("wait-any watches a worker_dead job whose run started late", () => {
    const w = world();
    const j = undeliveredJob(w);
    writeRun(w, "terminal-7", { ompSessionId: "omp-a", state: "idle", runSeq: 4, pid: process.pid, lastEventAt: Date.now() + 5000 });
    const waited = cli(w, ["wait-any", "--leader", "terminal-1", "--poll-ms", "20", "--timeout-min", "0.05"]);
    assert.equal(waited.code, 0, waited.stderr);
    assert.equal(j.job().state, "settled");
  });

  test("a report the worker wrote under the next round's name (turn typed by hand) is adopted as that round", () => {
    const w = world();
    const j = undeliveredJob(w);
    const next = path.join(j.dir, "late.r2.report.md");
    writeRun(w, "terminal-7", { ompSessionId: "omp-a", state: "idle", runSeq: 4, pid: process.pid, lastEventAt: Date.now() + 5000 });
    fs.writeFileSync(next, "STATUS: PENDING\n");
    const future = new Date(Date.now() + 10_000);
    fs.utimesSync(next, future, future);
    cli(w, ["status", "--job", j.dir]);
    const job = j.job();
    assert.equal(job.rounds.length, 2);
    assert.equal(job.rounds[1].adoptedFromRound, 1);
    assert.equal(job.rounds[1].reportPath.endsWith("late.r2.report.md"), true);
    assert.ok(job.rounds[1].settledAt);
    assert.equal(job.state, "settled");
  });
});

describe("Enter nudge before undelivered", () => {
  async function runWait(w, j, stub) {
    const env = { ...w.env };
    const saved = {};
    for (const k of Object.keys(env)) {
      saved[k] = process.env[k];
      process.env[k] = env[k];
    }
    const mod = await import("../../scripts/leader/leader-job.mjs");
    mod.setNudgeImpl(stub);
    const out = [];
    const orig = process.stdout.write.bind(process.stdout);
    process.stdout.write = (s, ...rest) => (String(s).startsWith('{"cmd"') ? (out.push(String(s)), true) : orig(s, ...rest));
    let code;
    try {
      code = await mod.main(["wait", "--job", j.dir, "--poll-ms", "30", "--timeout-min", "0.5", "--undelivered-sec", "0.3"]);
    } finally {
      process.stdout.write = orig;
      for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    return { code, lines: out.join("").split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l)) };
  }

  function dispatched(w) {
    const j = initJob(w, "nudge");
    writeRun(w, "terminal-7", { ompSessionId: "omp-a", state: "idle", runSeq: 2, pid: process.pid });
    assert.equal(dispatch(w, j, "terminal-7", "followup").code, 0);
    return j;
  }

  test("Enter is sent exactly once, then the round is undelivered", async () => {
    const w = world();
    const j = dispatched(w);
    let calls = 0;
    const r = await runWait(w, j, async () => (calls++, { sent: true }));
    assert.equal(calls, 1);
    assert.equal(r.code, 7);
    assert.ok(r.lines.some((l) => l.event === "worker-nudged" && l.nudge.sent));
    assert.match(j.job().rounds[0].deadWhy, /Enter sent once, still no run/);
  });

  test("when the Enter starts the run the round settles instead", async () => {
    const w = world();
    const j = dispatched(w);
    const r = await runWait(w, j, async () => {
      writeRun(w, "terminal-7", { ompSessionId: "omp-a", state: "idle", runSeq: 3, pid: process.pid, lastEventAt: Date.now() + 5000 });
      return { sent: true };
    });
    assert.equal(r.code, 0);
    assert.equal(j.job().rounds[0].deadAt, undefined);
    assert.ok(j.job().rounds[0].settledAt);
  });

  test("a refused Enter (TERMINAL_BUSY) is not retried and the verdict follows at once", async () => {
    const w = world();
    const j = dispatched(w);
    let calls = 0;
    const r = await runWait(w, j, async () => (calls++, { sent: false, error: "TERMINAL_BUSY: x" }));
    assert.equal(calls, 1);
    assert.equal(r.code, 7);
  });
});

describe("reap plan", () => {
  const registry = {
    leaders: ["terminal-1"],
    workers: {
      "terminal-7": { leaderId: "terminal-1" },
      "terminal-8": { leaderId: "terminal-1" },
      "terminal-9": { leaderId: "terminal-2" },
      "terminal-10": { leaderId: "terminal-1" },
      "terminal-11": { leaderId: "terminal-1" },
    },
  };
  const runs = { "terminal-7": { state: "idle", pid: 1 }, "terminal-10": { state: "ended" }, "terminal-11": { state: "idle", pid: 2 } };
  const alive = (pid) => pid === 1;
  test("only this Leader's dead workers without an open round are candidates", () => {
    const jobs = [{ job: { job: "j", rounds: [{ worker: { terminal: "terminal-11" }, settledAt: null }] } }];
    const plan = planReap({ registry, leader: "terminal-1", jobs, readRun: (t) => runs[t] ?? null, pidAlive: alive });
    assert.deepEqual(plan.candidates.map((c) => c.terminal).sort(), ["terminal-10", "terminal-8"]);
    assert.deepEqual(plan.kept.map((c) => c.terminal).sort(), ["terminal-11", "terminal-7"]);
  });

  test("reap --list prints the plan without closing anything", () => {
    const w = world();
    fs.writeFileSync(path.join(w.config, "leader-terminals.json"), JSON.stringify(registry));
    const r = cli(w, ["reap", "--list", "--config-dir", w.config]);
    assert.equal(r.code, 0, r.stderr);
    assert.ok(r.last.candidates.some((c) => c.terminal === "terminal-8"));
    assert.equal(r.last.closed, undefined);
  });

  test("reap defers a stale Leader's workers in both discovery and execution without claiming a close", () => {
    // An accidental handoff to close-worker would fail its scope check before any MCP call.
    const w = world({ ANTIFAN_TERMINAL_SESSION_ID: "" });
    const file = path.join(w.config, "leader-terminals.json");
    const saved = JSON.stringify({ leaders: ["terminal-1"], workers: { "terminal-8": { leaderId: "terminal-1" } } });
    fs.writeFileSync(file, saved);
    fs.writeFileSync(path.join(w.config, "terminal-sessions.json"), JSON.stringify({ sessions: [{ id: "terminal-2" }] }));
    for (const extra of [["--list"], []]) {
      const r = cli(w, ["reap", "--leader", "terminal-1", "--config-dir", w.config, ...extra]);
      assert.equal(r.code, 0, r.stderr);
      assert.deepEqual(r.last.candidates, []);
      assert.equal(r.last.closed, undefined);
      assert.deepEqual(r.last.kept.map((row) => row.terminal), ["terminal-8"]);
      assert.match(r.last.kept[0].why, /Leader.*session/i);
    }
    assert.equal(fs.readFileSync(file, "utf8"), saved);
  });

  test("a saved Leader without an OMP run still gets a plan, and a live worker stays protected", () => {
    const w = world();
    fs.writeFileSync(path.join(w.config, "leader-terminals.json"), JSON.stringify(registry));
    const sessions = path.join(w.config, "terminal-sessions.json");
    writeRun(w, "terminal-7", { state: "running", pid: process.pid });
    for (const snapshot of [{ sessions: [{ id: "terminal-1" }] }, [{ id: "terminal-1" }], { invalid: true }]) {
      fs.writeFileSync(sessions, JSON.stringify(snapshot));
      const r = cli(w, ["reap", "--list", "--config-dir", w.config]);
      assert.equal(r.code, 0, r.stderr);
      assert.ok(r.last.candidates.some((c) => c.terminal === "terminal-8"));
      assert.ok(r.last.kept.some((c) => c.terminal === "terminal-7" && c.why.includes("running")));
    }
  });

  test("a live idle worker is a candidate only when every job that ran on it is done", () => {
    const reg = {
      leaders: ["terminal-1"],
      workers: {
        "terminal-20": { leaderId: "terminal-1" },
        "terminal-21": { leaderId: "terminal-1" },
        "terminal-22": { leaderId: "terminal-1" },
        "terminal-23": { leaderId: "terminal-2" },
        "terminal-24": { leaderId: "terminal-1" },
      },
    };
    const rn = () => ({ state: "idle", pid: 1 });
    const runs = { "terminal-20": rn(), "terminal-21": { state: "running", pid: 1 }, "terminal-22": rn(), "terminal-23": rn(), "terminal-24": rn() };
    const jobs = [
      { job: { job: "a", state: "verified", rounds: [{ worker: { terminal: "terminal-20" }, settledAt: 1 }, { worker: { terminal: "terminal-21" }, settledAt: 1 }, { worker: { terminal: "terminal-23" }, settledAt: 1 }] } },
      { job: { job: "b", state: "dispatched", rounds: [{ worker: { terminal: "terminal-24" }, settledAt: 1 }] } },
      { job: { job: "c", state: "verified", rounds: [{ worker: { terminal: "terminal-22" } }] } },
    ];
    const plan = planReap({ registry: reg, leader: "terminal-1", jobs, readRun: (t) => runs[t] ?? null, pidAlive: () => true });
    assert.deepEqual(plan.candidates.map((c) => c.terminal), ["terminal-20"]);
    assert.ok(plan.candidates[0].why.includes("a:verified"));
    const kept = Object.fromEntries(plan.kept.map((c) => [c.terminal, c.why]));
    assert.ok(kept["terminal-21"].startsWith("alive (running"), "a running worker is never reapable");
    assert.ok(kept["terminal-22"].includes("unfinished round"), "an open round keeps the worker");
    assert.ok(kept["terminal-24"].includes("b (dispatched)"), "a job that is not done keeps the worker");
    assert.ok(!kept["terminal-23"] && !plan.candidates.some((c) => c.terminal === "terminal-23"), "another Leader's worker appears in neither list");
  });
});
