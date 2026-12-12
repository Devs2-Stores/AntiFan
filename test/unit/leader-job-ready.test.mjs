// leader-job-ready.test.mjs - dependency reading, ready command, needs-me groups, and wait-any unblocked wake.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, describe, test } from "node:test";

import { buildBoard } from "../../scripts/leader/board.mjs";
import {
  DEP_DONE_STATES,
  enrichNeedsMeBoard,
  evaluateJobDeps,
  inspectDep,
  readJobDeps,
} from "../../scripts/leader/job-ready.mjs";
import {
  CLI,
  cleanup,
  cli,
  dispatch,
  initJob,
  settle,
  verifiedJob,
  world,
  writeReport,
  writeRun,
} from "./leader-job-cli-helpers.mjs";

after(cleanup);

const snapshotOf = (w) =>
  fs
    .readdirSync(w.jobs)
    .sort()
    .map((n) => `${n}:${fs.readFileSync(path.join(w.jobs, n, "job.json"), "utf8")}`)
    .join("\n");

const putRawJob = (w, name, over = {}) => {
  const dir = path.join(w.jobs, name);
  fs.mkdirSync(dir, { recursive: true });
  const job = {
    schema: "leader-job/1",
    job: name,
    slug: name,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    leader: { terminal: "terminal-1", ompSessionId: null },
    subject: { kind: "adhoc", title: name },
    state: "open",
    rounds: [],
    ...over,
  };
  fs.writeFileSync(path.join(dir, "job.json"), JSON.stringify(job, null, 2));
  return { dir, job: () => JSON.parse(fs.readFileSync(path.join(dir, "job.json"), "utf8")) };
};

const spawnWaitAny = (w, extra = ["--poll-ms", "100", "--timeout-min", "0.25"]) => {
  let settled = false;
  let childRef;
  const promise = new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, "wait-any", ...extra], { env: w.env });
    childRef = child;
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) => {
      settled = true;
      const lines = out
        .split("\n")
        .filter((l) => l.startsWith("{"))
        .map((l) => JSON.parse(l));
      resolve({ code, lines, last: lines.at(-1), stdout: out, stderr: err });
    });
  });
  return { promise, isSettled: () => settled, kill: () => childRef?.kill() };
};

describe("job-ready unit contract", () => {
  test("readJobDeps handles missing, empty, malformed, and duplicate Windows/POSIX paths", () => {
    assert.deepEqual(readJobDeps(null), []);
    assert.deepEqual(readJobDeps({}), []);
    assert.deepEqual(readJobDeps({ deps: "not-an-array" }), []);
    assert.deepEqual(readJobDeps({ deps: [] }), []);
    assert.deepEqual(readJobDeps({ deps: ["", "   ", null, 42] }), []);

    const w = world();
    const a = initJob(w, "dep-a");
    const b = initJob(w, "dep-b");
    const winVariant = a.dir.replace(/\//g, "\\") + "\\";
    const fwdVariant = a.dir.replace(/\\/g, "/");
    const upperDrive = fwdVariant.replace(/^([a-z]):/, (_, d) => `${d.toUpperCase()}:`);
    const deps = readJobDeps({ deps: [winVariant, fwdVariant, upperDrive, b.dir] });
    assert.equal(deps.length, 2);
    assert.equal(path.basename(deps[0]), path.basename(a.dir));
    assert.equal(path.basename(deps[1]), path.basename(b.dir));
  });

  test("inspectDep and evaluateJobDeps recognize all done states and handle missing/corrupt deps", () => {
    const w = world();
    for (const doneState of DEP_DONE_STATES) {
      const d = putRawJob(w, `done-${doneState}`, { state: doneState });
      const res = inspectDep(d.dir);
      assert.equal(res.done, true, doneState);
      assert.equal(res.state, doneState);
      assert.equal(res.status, "done");
    }

    for (const pendingState of ["open", "dispatched", "settled", "reported", "needs_input", "worker_dead"]) {
      const p = putRawJob(w, `pend-${pendingState}`, { state: pendingState });
      const res = inspectDep(p.dir);
      assert.equal(res.done, false, pendingState);
      assert.equal(res.state, pendingState);
      assert.equal(res.status, "pending");
    }

    const missing = inspectDep(path.join(w.jobs, "does-not-exist"));
    assert.equal(missing.done, false);
    assert.equal(missing.status, "missing");

    const corruptDir = path.join(w.jobs, "corrupt");
    fs.mkdirSync(corruptDir, { recursive: true });
    fs.writeFileSync(path.join(corruptDir, "job.json"), "{broken");
    const corrupt = inspectDep(corruptDir);
    assert.equal(corrupt.done, false);
    assert.equal(corrupt.status, "unreadable");

    const wrongSchemaDir = path.join(w.jobs, "wrong-schema");
    fs.mkdirSync(wrongSchemaDir, { recursive: true });
    fs.writeFileSync(path.join(wrongSchemaDir, "job.json"), JSON.stringify({ schema: "other/1", state: "closed" }));
    const wrongSchema = inspectDep(wrongSchemaDir);
    assert.equal(wrongSchema.done, false);
    assert.equal(wrongSchema.status, "unreadable");

    const dDone = putRawJob(w, "ev-done", { state: "verified" });
    const dPend = putRawJob(w, "ev-pend");
    const child = putRawJob(w, "ev-child");
    const evBlocked = evaluateJobDeps(child.dir, { deps: [dDone.dir, dPend.dir] });
    assert.equal(evBlocked.hasDeps, true);
    assert.equal(evBlocked.allDone, false);
    assert.equal(evBlocked.unblocked, false);
    assert.equal(evBlocked.blockedByDeps, true);
    assert.equal(evBlocked.satisfied.length, 1);
    assert.equal(evBlocked.pending.length, 1);

    const evNoDeps = evaluateJobDeps(child.dir, {});
    assert.equal(evNoDeps.hasDeps, false);
    assert.equal(evNoDeps.allDone, true);
    assert.equal(evNoDeps.unblocked, false);
    assert.equal(evNoDeps.blockedByDeps, false);
  });

  test("enrichNeedsMeBoard preserves buildBoard output verbatim when no job has deps", () => {
    const w = world();
    initJob(w, "plain-a");
    const b = initJob(w, "plain-b");
    b.patch((job) => {
      job.state = "verified";
    });
    const raw = buildBoard({ jobsRoot: w.jobs, runsDir: w.runs, leader: "terminal-1" });
    const enriched = enrichNeedsMeBoard(raw, { jobsRoot: w.jobs, leader: "terminal-1" });
    assert.deepEqual(enriched.rows, raw.rows);
    assert.deepEqual(enriched.needsMe, raw.needsMe);
    assert.equal(enriched.text, raw.text);
    assert.deepEqual(enriched.groups, { ready: [], "blocked-by-deps": [] });
  });
});

describe("LJ ready", () => {
  test("lists open jobs with satisfied deps first and plain open jobs, omits non-open and blocked, suggests dispatch", () => {
    const w = world();
    const depVerified = initJob(w, "dep-v");
    depVerified.patch((j) => {
      j.state = "verified";
    });
    const depApproved = initJob(w, "dep-a");
    depApproved.patch((j) => {
      j.state = "user-approved";
    });
    const depClosed = initJob(w, "dep-c");
    depClosed.patch((j) => {
      j.state = "closed";
    });
    const depOpen = initJob(w, "dep-open");

    // Cross-leader dependency should still be readable by absolute path.
    const foreignDep = initJob(w, "foreign-dep");
    foreignDep.patch((j) => {
      j.leader = { terminal: "terminal-2", ompSessionId: null };
      j.state = "verified";
    });

    const themeCwd = path.join(w.root, "theme-dir");
    fs.mkdirSync(themeCwd, { recursive: true });

    const plainOpen = initJob(w, "plain-open");
    const unblockedMulti = initJob(w, "unblocked-multi");
    unblockedMulti.patch((j) => {
      j.cwd = themeCwd;
      j.deps = [depVerified.dir, depApproved.dir, depClosed.dir, foreignDep.dir];
    });

    const blockedJob = initJob(w, "blocked-job");
    blockedJob.patch((j) => {
      j.deps = [depVerified.dir, depOpen.dir];
    });

    const alreadyDispatched = initJob(w, "already-dispatched");
    alreadyDispatched.patch((j) => {
      j.state = "dispatched";
      j.deps = [depVerified.dir];
    });

    const foreignReady = initJob(w, "foreign-ready");
    foreignReady.patch((j) => {
      j.leader = { terminal: "terminal-2", ompSessionId: null };
      j.deps = [depVerified.dir];
    });

    const before = snapshotOf(w);
    const r = cli(w, ["ready"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.last.cmd, "ready");
    assert.equal(r.last.ok, true);
    assert.equal(r.last.leader, "terminal-1");

    const readyNames = r.last.ready.map((x) => x.job);
    const blockedNames = r.last.blocked.map((x) => x.job);

    assert.equal(readyNames[0], path.basename(unblockedMulti.dir), "unblocked job listed first");
    assert.ok(readyNames.includes(path.basename(plainOpen.dir)), "plain open job is ready");
    assert.ok(readyNames.includes(path.basename(depOpen.dir)), "open dep without deps is ready");
    assert.ok(!readyNames.includes(path.basename(blockedJob.dir)), "blocked job omitted from ready");
    assert.ok(!readyNames.includes(path.basename(alreadyDispatched.dir)), "dispatched job omitted");
    assert.ok(!readyNames.includes(path.basename(foreignReady.dir)), "other leader job omitted");

    assert.deepEqual(blockedNames, [path.basename(blockedJob.dir)]);

    const row = r.last.ready[0];
    assert.equal(row.unblocked, true);
    assert.equal(row.hasDeps, true);
    assert.equal(row.deps.length, 4);
    assert.ok(row.deps.every((d) => d.done === true));
    assert.match(row.dispatch, /leader-job\.mjs assess --job \S+/);
    assert.ok(row.dispatch.includes(`--job ${row.jobDir} `), "names this job");
    assert.doesNotMatch(row.dispatch, /--model|--cwd/, "assess picks the model per job; dispatch reuses the stored cwd");

    const foreignRun = cli(w, ["ready", "--leader", "terminal-2"]);
    assert.equal(foreignRun.code, 0, foreignRun.stderr);
    assert.deepEqual(
      foreignRun.last.ready.map((x) => x.job),
      [path.basename(foreignReady.dir)],
    );

    assert.equal(snapshotOf(w), before, "ready is read-only");
  });

  test("requires a Leader terminal", () => {
    const w = world();
    const r = cli(w, ["ready"], { ANTIFAN_TERMINAL_SESSION_ID: "" });
    assert.equal(r.code, 2);
  });
});

describe("needs-me ready and blocked-by-deps groups", () => {
  test("groups ready and blocked-by-deps jobs, ranks ready after verified and before stale, keeps plain open unflagged", () => {
    const w = world();
    const old = Date.now() - 3 * 24 * 3600 * 1000;

    const depDone = initJob(w, "dep-done");
    depDone.patch((j) => {
      j.state = "user-approved";
    });
    const depPending = initJob(w, "dep-pending");
    depPending.patch((j) => {
      j.state = "dispatched";
      j.rounds.push({ n: 1, kind: "work", worker: { terminal: "terminal-7" }, preRunSeq: 0, settledAt: null });
    });

    const verified = initJob(w, "verified-one");
    verified.patch((j) => {
      j.state = "verified";
    });
    const staleOpen = initJob(w, "stale-open");
    staleOpen.patch((j) => {
      j.updatedAt = old;
      j.createdAt = old;
    });
    const plainOpen = initJob(w, "plain-open");

    const readyJob = initJob(w, "child-ready");
    readyJob.patch((j) => {
      j.deps = [depDone.dir];
    });
    const blockedJob = initJob(w, "child-blocked");
    blockedJob.patch((j) => {
      j.deps = [depDone.dir, depPending.dir];
    });

    const before = snapshotOf(w);
    const r = cli(w, ["needs-me"]);
    assert.equal(r.code, 0, r.stderr);

    const readyName = path.basename(readyJob.dir);
    const blockedName = path.basename(blockedJob.dir);
    const verifiedName = path.basename(verified.dir);
    const staleName = path.basename(staleOpen.dir);
    const plainName = path.basename(plainOpen.dir);

    assert.deepEqual(r.last.groups.ready, [readyName]);
    assert.deepEqual(r.last.groups["blocked-by-deps"], [blockedName]);

    const names = r.last.rows.map((x) => x.job);
    const pos = (n) => names.indexOf(n);
    assert.ok(pos(verifiedName) < pos(readyName), "ready appears after verified");
    assert.ok(pos(readyName) < pos(staleName), "ready appears before stale");
    assert.ok(pos(plainName) < pos(blockedName), "blocked-by-deps appears at end");

    const readyRow = r.last.rows.find((x) => x.job === readyName);
    assert.equal(readyRow.depGroup, "ready");
    assert.equal(readyRow.needsMe, true);
    assert.match(readyRow.dispatch, /assess --job /);
    assert.ok(r.last.needsMe.includes(readyName));

    const blockedRow = r.last.rows.find((x) => x.job === blockedName);
    assert.equal(blockedRow.depGroup, "blocked-by-deps");
    assert.equal(blockedRow.needsMe, false);
    assert.equal(blockedRow.pendingDeps.length, 1);
    assert.equal(blockedRow.pendingDeps[0].job, path.basename(depPending.dir));
    assert.ok(!r.last.needsMe.includes(blockedName));

    const plainRow = r.last.rows.find((x) => x.job === plainName);
    assert.equal(plainRow.depGroup, undefined);
    assert.equal(plainRow.needsMe, false);
    assert.ok(!r.last.needsMe.includes(plainName));

    const txt = cli(w, ["needs-me", "--text"]);
    assert.equal(txt.code, 0, txt.stderr);
    assert.match(txt.stdout, /--- ready \(1\) ---/);
    assert.match(txt.stdout, /--- blocked-by-deps \(1\) ---/);
    assert.match(txt.stdout, /\[ready\]/);
    assert.match(txt.stdout, /\[blocked-by-deps\]/);
    assert.equal(snapshotOf(w), before, "needs-me is read-only");
  });

  test("keeps --text within 40 lines even with >40 jobs across dep groups", () => {
    const w = world();
    const doneDep = putRawJob(w, "done-dep", { state: "closed" });
    const pendDep = putRawJob(w, "pend-dep", { state: "open" });
    for (let i = 0; i < 25; i++) {
      putRawJob(w, `r-${String(i).padStart(2, "0")}`, { deps: [doneDep.dir] });
      putRawJob(w, `b-${String(i).padStart(2, "0")}`, { deps: [pendDep.dir] });
    }
    const r = cli(w, ["needs-me", "--text"]);
    assert.equal(r.code, 0, r.stderr);
    const lines = r.stdout.trimEnd().split("\n");
    assert.ok(lines.length <= 40, `got ${lines.length} lines`);
    assert.match(lines.at(-1), /more not shown/);
  });
});

describe("LJ wait-any unblocked event", () => {
  test("wakes with event unblocked when dep transitions to verified via CLI record", async () => {
    const w = world();
    const dep = initJob(w, "dep-rec");
    assert.equal(dispatch(w, dep, "terminal-7").code, 0);
    assert.equal(settle(w, dep, "terminal-7", 1).code, 0);
    writeReport(dep, 1);
    assert.equal(cli(w, ["validate-report", "--job", dep.dir]).code, 0);
    assert.equal(dep.job().state, "reported");

    const child = initJob(w, "child-rec");
    child.patch((j) => {
      j.deps = [dep.dir];
    });

    const waiter = spawnWaitAny(w);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(waiter.isSettled(), false);

    const rec = cli(w, ["record", "--job", dep.dir, "--round", "1", "--kind", "dashboard", "--status", "PASS"]);
    assert.equal(rec.code, 0, rec.stderr);
    assert.equal(rec.last.state, "verified");

    const res = await waiter.promise;
    assert.equal(res.code, 0, res.stderr);
    assert.equal(res.last.cmd, "wait-any");
    assert.equal(res.last.event, "unblocked");
    assert.equal(res.last.job, path.basename(child.dir));
    assert.match(res.last.dispatch, /assess --job /);
    assert.equal(res.last.jobs.length, 1);
  });

  test("wakes with event unblocked when dep transitions to user-approved and closed", async () => {
    // 1. Transition to user-approved via approve
    const w1 = world();
    const dep1 = initJob(w1, "dep-app");
    verifiedJob(w1, dep1);
    // Keep child blocked until dep1 moves from open? verified is ALREADY done, so test open -> user-approved transition!
    dep1.patch((j) => {
      j.state = "reported";
    });
    const child1 = initJob(w1, "child-app");
    child1.patch((j) => {
      j.deps = [dep1.dir];
    });
    const waiter1 = spawnWaitAny(w1);
    await new Promise((r) => setTimeout(r, 250));
    const app = cli(w1, ["approve", "--job", dep1.dir, "--force"]);
    assert.equal(app.code, 0, app.stderr);
    assert.equal(app.last.state, "user-approved");
    const r1 = await waiter1.promise;
    assert.equal(r1.code, 0, r1.stderr);
    assert.equal(r1.last.event, "unblocked");
    assert.equal(r1.last.job, path.basename(child1.dir));
    assert.equal(r1.last.deps[0].state, "user-approved");

    // 2. Transition to closed via close --force
    const w2 = world();
    const dep2 = initJob(w2, "dep-cls");
    const child2 = initJob(w2, "child-cls");
    child2.patch((j) => {
      j.deps = [dep2.dir];
    });
    const waiter2 = spawnWaitAny(w2);
    await new Promise((r) => setTimeout(r, 250));
    const cls = cli(w2, ["close", "--job", dep2.dir, "--force"]);
    assert.equal(cls.code, 0, cls.stderr);
    assert.equal(cls.last.state, "closed");
    const r2 = await waiter2.promise;
    assert.equal(r2.code, 0, r2.stderr);
    assert.equal(r2.last.event, "unblocked");
    assert.equal(r2.last.job, path.basename(child2.dir));
    assert.equal(r2.last.deps[0].state, "closed");
  });

  test("waits until ALL deps in a multi-dep job are done", async () => {
    const w = world();
    const d1 = initJob(w, "d1");
    const d2 = initJob(w, "d2");
    const child = initJob(w, "multi-child");
    child.patch((j) => {
      j.deps = [d1.dir, d2.dir];
    });

    const waiter = spawnWaitAny(w);
    await new Promise((r) => setTimeout(r, 250));
    d1.patch((j) => {
      j.state = "verified";
    });
    await new Promise((r) => setTimeout(r, 350));
    assert.equal(waiter.isSettled(), false, "must stay waiting while d2 is still open");

    d2.patch((j) => {
      j.state = "closed";
    });
    const res = await waiter.promise;
    assert.equal(res.code, 0, res.stderr);
    assert.equal(res.last.event, "unblocked");
    assert.equal(res.last.job, path.basename(child.dir));
    assert.equal(res.last.deps.length, 2);
  });

  test("wakes with unblocked alongside a running dispatched job and reports stillWatching", async () => {
    const w = world();
    const slow = initJob(w, "slow");
    assert.equal(dispatch(w, slow, "terminal-7").code, 0);
    writeRun(w, "terminal-7", { ompSessionId: "omp-new", state: "running", pid: process.pid, runSeq: 1, lastEventAt: Date.now() + 60_000 });

    const dep = initJob(w, "dep-side");
    const child = initJob(w, "child-side");
    child.patch((j) => {
      j.deps = [dep.dir];
    });

    const waiter = spawnWaitAny(w);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(waiter.isSettled(), false);

    assert.equal(cli(w, ["close", "--job", dep.dir, "--force"]).code, 0);
    const res = await waiter.promise;
    assert.equal(res.code, 0, res.stderr);
    assert.equal(res.last.event, "unblocked");
    assert.equal(res.last.job, path.basename(child.dir));
    assert.equal(res.last.stillWatching, 1);
  });

  test("returns unblocked immediately when an open job already has all deps done, and ignores dispatched jobs", async () => {
    const w = world();
    const dep = initJob(w, "dep-imm");
    dep.patch((j) => {
      j.state = "verified";
    });
    const alreadyDispatched = initJob(w, "disp-with-deps");
    alreadyDispatched.patch((j) => {
      j.deps = [dep.dir];
      j.state = "dispatched";
      j.rounds.push({ n: 1, kind: "work", worker: { terminal: "terminal-7" }, preRunSeq: 0, settledAt: null });
    });
    const openChild = initJob(w, "open-imm");
    openChild.patch((j) => {
      j.deps = [dep.dir];
    });

    const r = cli(w, ["wait-any"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.last.event, "unblocked");
    assert.equal(r.last.job, path.basename(openChild.dir));

    // Once openChild is no longer open (dispatched) and no running worker exists: check dispatched without open dep jobs
    openChild.patch((j) => {
      j.state = "closed";
    });
    alreadyDispatched.patch((j) => {
      j.state = "closed";
    });
    const plain = cli(w, ["wait-any"]);
    assert.equal(plain.code, 0, plain.stderr);
    assert.equal(plain.last.event, "nothing-to-wait");
  });

  test("times out with exit 3 when only blocked jobs exist and deps remain pending", async () => {
    const w = world();
    const dep = initJob(w, "dep-stuck");
    const child = initJob(w, "child-stuck");
    child.patch((j) => {
      j.deps = [dep.dir];
    });

    const r = cli(w, ["wait-any", "--poll-ms", "30", "--timeout-min", "0.005"]);
    assert.equal(r.code, 3, r.stderr);
    assert.equal(r.last.event, "timeout");
    assert.deepEqual(r.last.blocked, [path.basename(child.dir)]);
  });
});
