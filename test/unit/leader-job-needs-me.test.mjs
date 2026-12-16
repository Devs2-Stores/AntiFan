// needs-me: read-only board of the Leader's jobs.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, describe, test } from "node:test";

import { main as leaderJobMain, setWorkerCloserImpl } from "../../scripts/leader/leader-job.mjs";
import { cleanup, cli, initJob, world } from "./leader-job-cli-helpers.mjs";

after(cleanup);

const snapshotOf = (w) =>
  fs
    .readdirSync(w.jobs)
    .map((n) => fs.readFileSync(path.join(w.jobs, n, "job.json"), "utf8"))
    .join("\n");

describe("needs-me", () => {
  test("orders needs_input, worker_dead, verified, stale, others; never changes a job", () => {
    const w = world();
    const make = (slug, state, patch = () => {}) => {
      const j = initJob(w, slug);
      j.patch((job) => {
        job.state = state;
        patch(job);
      });
      return j;
    };
    const old = Date.now() - 3 * 24 * 3600 * 1000;
    const fresh = make("fresh-open", "open");
    const stale = make("stale-open", "open", (job) => {
      job.updatedAt = old;
      job.createdAt = old;
    });
    const verified = make("verified-one", "verified");
    const dead = make("dead-one", "worker_dead", (job) => {
      job.rounds.push({ n: 1, kind: "work", worker: { terminal: "terminal-7" }, deadAt: Date.now(), deadWhy: "pid gone", report: null, verification: {} });
    });
    const asking = make("asking", "needs_input");
    const closed = make("closed-one", "closed");
    // a job of another Leader is not listed
    const other = initJob(world(), "foreign");
    assert.ok(other.dir);

    const before = snapshotOf(w);
    const r = cli(w, ["needs-me"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.last.cmd, "needs-me");
    const names = r.last.rows.map((x) => x.job);
    const pos = (j) => names.indexOf(path.basename(j.dir));
    assert.ok(pos(asking) < pos(dead) && pos(dead) < pos(verified) && pos(verified) < pos(stale) && pos(stale) < pos(fresh), names.join(","));
    assert.equal(pos(closed), -1, "closed jobs are omitted");
    assert.equal(r.last.rows.length, 5);
    const row = (j) => r.last.rows.find((x) => x.job === path.basename(j.dir));
    assert.equal(row(stale).stale, true);
    assert.equal(row(fresh).stale, false);
    assert.equal(row(dead).deadWhy, "pid gone");
    assert.deepEqual(r.last.needsMe.slice(0, 3), [asking, dead, verified].map((j) => path.basename(j.dir)));
    assert.ok(!r.last.needsMe.includes(path.basename(fresh.dir)));
    assert.ok(r.last.text.split("\n").length <= 40);
    assert.equal(snapshotOf(w), before, "read-only");

    const withClosed = cli(w, ["needs-me", "--all"]);
    assert.equal(withClosed.last.rows.length, 6);

    const hours = cli(w, ["needs-me", "--stale-hours", "100000"]);
    assert.equal(hours.last.rows.find((x) => x.job === path.basename(stale.dir)).stale, false);
  });

  test("--text prints only the one-screen text", () => {
    const w = world();
    initJob(w, "one");
    const r = cli(w, ["needs-me", "--text"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.lines.length, 0, "no JSON on stdout");
    assert.match(r.stdout, /Leader board/);
    assert.match(r.stdout, /one/);
  });

  test("needs a Leader terminal", () => {
    const w = world();
    const r = cli(w, ["needs-me"], { ANTIFAN_TERMINAL_SESSION_ID: "" });
    assert.equal(r.code, 2);
  });

  test("(a) dead-Leader orphan worker panes and closed-job open panes appear in status --all, needs-me --text, and block close", async () => {
    const w = world();
    // 1. Simulate dead Leader terminal-2047 leaving open agy pane terminal-2351 (run ended, job closed)
    //    and a historical stale registry entry terminal-1455 (NOT in terminal-sessions.json -> must NOT be counted).
    fs.writeFileSync(
      path.join(w.config, "leader-terminals.json"),
      JSON.stringify({
        schema: 1,
        leaders: ["terminal-1"],
        workers: {
          "terminal-2351": { leaderId: "terminal-2047", title: "l14rg-static", assignedAt: 1000, cli: "agy" },
          "terminal-1455": { leaderId: "terminal-1268", title: "old-closed-pane", assignedAt: 500 },
        },
      }),
    );
    fs.writeFileSync(
      path.join(w.config, "terminal-sessions.json"),
      JSON.stringify([
        { id: "terminal-1", state: "running", cwd: w.root },
        { id: "terminal-2289", state: "running", cwd: w.root },
        { id: "terminal-2351", role: "agent", state: "running", cwd: w.root },
      ]),
    );
    fs.writeFileSync(
      path.join(w.runs, "terminal-2351.json"),
      JSON.stringify({ schema: 1, terminalSessionId: "terminal-2351", state: "ended", runSeq: 1, lastEventAt: Date.now() }),
    );
    // Closed job under dead leader terminal-2047
    const deadJobDir = path.join(w.jobs, "261216-0935-purity36-l14rg-static");
    fs.mkdirSync(deadJobDir, { recursive: true });
    fs.writeFileSync(
      path.join(deadJobDir, "job.json"),
      JSON.stringify({
        schema: "leader-job/1",
        job: "261216-0935-purity36-l14rg-static",
        slug: "purity36-l14rg-static",
        leader: { terminal: "terminal-2047" },
        subject: { kind: "adhoc", title: "static" },
        state: "closed",
        rounds: [{ n: 1, kind: "work", worker: { terminal: "terminal-2351", cli: "agy" }, settledAt: Date.now() }],
      }),
    );

    const st = cli(w, ["status", "--all"]);
    assert.equal(st.code, 0, st.stderr);
    assert.equal(st.last.orphanCount, 1);
    assert.equal(st.last.leakedWorkers, 1);
    assert.equal(st.last.orphanWorkers[0].terminal, "terminal-2351");
    assert.equal(st.last.orphanWorkers[0].reason, "dead-leader");
    assert.equal(st.last.orphanWorkers[0].ownerLeader, "terminal-2047");
    assert.equal(st.last.orphanWorkers[0].runState, "ended");
    assert.match(st.last.note, /terminal-2351/);

    const nm = cli(w, ["needs-me"]);
    assert.equal(nm.code, 0, nm.stderr);
    assert.equal(nm.last.orphanCount, 1);
    assert.match(nm.last.text, /Orphan\/leaked worker panes \(1\): terminal-2351 \(dead-leader terminal-2047, ended\)/);

    const nmText = cli(w, ["needs-me", "--text"]);
    assert.equal(nmText.code, 0, nmText.stderr);
    assert.match(nmText.stdout, /Orphan\/leaked worker panes \(1\): terminal-2351/);

    // 2. Own Leader's closed job with an Agy pane STILL open in terminal-sessions.json (no .json run file):
    //    must show up in status --all (leakedWorkers) AND needs-me --text, AND block `LJ close` while open.
    const ownJob = initJob(w, "own-agy");
    ownJob.patch((job) => {
      job.state = "verified";
      job.rounds.push({
        n: 1,
        kind: "work",
        worker: { terminal: "terminal-2360", cli: "agy" },
        settledAt: Date.now(),
        report: { status: "DONE", valid: true, errors: [], required: [] },
        verification: {},
      });
    });
    fs.writeFileSync(
      path.join(w.config, "leader-terminals.json"),
      JSON.stringify({
        schema: 1,
        leaders: ["terminal-1"],
        workers: {
          "terminal-2360": { leaderId: "terminal-1", title: "own-agy", assignedAt: 2000, cli: "agy" },
        },
      }),
    );
    fs.writeFileSync(
      path.join(w.config, "terminal-sessions.json"),
      JSON.stringify([
        { id: "terminal-1", state: "running", cwd: w.root },
        { id: "terminal-2360", role: "agent", state: "running", cwd: w.root },
      ]),
    );
    fs.rmSync(path.join(w.runs, "terminal-2351.json"), { force: true });

    // `LJ close --force` sees terminal-2360 open in terminal-sessions.json, tries closer, and refuses while it stays open.
    const closerSeen = [];
    setWorkerCloserImpl((ids) => {
      closerSeen.push(...ids);
      return { exit: 1, lines: ids.map((id) => ({ type: "close", terminal: id, result: "still-open" })) };
    });
    const savedEnv = { ...process.env };
    Object.assign(process.env, w.env);
    const errChunks = [];
    const realWrite = process.stdout.write.bind(process.stdout);
    const realErr = process.stderr.write.bind(process.stderr);
    process.stdout.write = () => true;
    process.stderr.write = (s) => (errChunks.push(String(s)), true);
    let closeCode;
    try {
      closeCode = await leaderJobMain(["close", "--job", ownJob.dir, "--force"]);
    } finally {
      setWorkerCloserImpl(null);
      process.stdout.write = realWrite;
      process.stderr.write = realErr;
      for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
      Object.assign(process.env, savedEnv);
    }
    assert.equal(closeCode, 4);
    assert.deepEqual(closerSeen, ["terminal-2360"]);
    assert.match(errChunks.join(""), /still open: terminal-2360/);

    // Even if job is already closed on disk while terminal-2360 stays open, status and needs-me flag it.
    ownJob.patch((job) => {
      job.state = "closed";
    });
    const stOwn = cli(w, ["status", "--all"]);
    assert.equal(stOwn.code, 0, stOwn.stderr);
    const ownRow = stOwn.lines.find((l) => l.job === path.basename(ownJob.dir));
    assert.deepEqual(ownRow.leakedWorkers, ["terminal-2360"]);
    assert.equal(stOwn.last.leakedWorkers, 1);

    const nmOwn = cli(w, ["needs-me", "--text"]);
    assert.equal(nmOwn.code, 0, nmOwn.stderr);
    assert.match(nmOwn.stdout, /Orphan\/leaked worker panes \(1\): terminal-2360 \(closed-job /);

    // Once terminal-2360 is removed from terminal-sessions.json, orphanCount and leakedWorkers both return to 0.
    fs.writeFileSync(path.join(w.config, "terminal-sessions.json"), JSON.stringify([{ id: "terminal-1", state: "running", cwd: w.root }]));
    const stClean = cli(w, ["status", "--all"]);
    assert.equal(stClean.code, 0, stClean.stderr);
    assert.equal(stClean.last.leakedWorkers, 0);
    assert.equal(stClean.last.orphanCount, 0);
  });
});
