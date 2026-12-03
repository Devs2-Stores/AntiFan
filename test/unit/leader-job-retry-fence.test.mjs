// A round that replaces a dead/undelivered round is a retry (`retryOf`), and the ledger fences the abandoned round:
// its late report is refused instead of settling the job, and a retry is refused when the round it names already has
// a valid report (an accepted result is never fenced by a retry).

import assert from "node:assert/strict";
import * as path from "node:path";
import { after, describe, test } from "node:test";

import { cleanup, cli, dispatch, initJob, world, writeReport, writeRun } from "./leader-job-cli-helpers.mjs";

after(cleanup);

/** Round 1 dispatched to terminal-7 and then declared dead, the way `wait` marks an exited worker. */
function deadRoundJob(w) {
  const j = initJob(w, "retry");
  writeRun(w, "terminal-7", { ompSessionId: "omp-a", state: "idle", runSeq: 3, pid: process.pid });
  assert.equal(dispatch(w, j, "terminal-7", "work").code, 0);
  j.patch((job) => {
    const r = job.rounds[0];
    r.deadAt = r.dispatchedAt + 60_000;
    r.deadWhy = "worker exited without a report";
    job.state = "worker_dead";
  });
  return j;
}

const dispatchRetry = (w, j, worker = "terminal-8", extra = []) => dispatch(w, j, worker, "work", "", extra);

describe("retry fence", () => {
  test("a dispatch that replaces a dead round records retryOf", () => {
    const w = world();
    const j = deadRoundJob(w);
    const d = dispatchRetry(w, j);
    assert.equal(d.code, 0, d.stderr);
    const job = j.job();
    assert.equal(job.rounds.length, 2);
    assert.equal(job.rounds[1].retryOf, 1);
  });

  test("validate-report refuses the fenced round and names the retry", () => {
    const w = world();
    const j = deadRoundJob(w);
    assert.equal(dispatchRetry(w, j).code, 0);
    writeReport(j, 1);
    const v = cli(w, ["validate-report", "--job", j.dir, "--round", "1"]);
    assert.equal(v.code, 4, v.stdout);
    assert.equal(v.last.fenced.byRound, 2);
    assert.equal(v.last.fenced.via, "retry");
    assert.match(v.last.next, /--round 2$/);
    assert.equal(j.job().state, "dispatched", "a fenced report leaves the job untouched");
  });

  test("the retry round itself still validates", () => {
    const w = world();
    const j = deadRoundJob(w);
    assert.equal(dispatchRetry(w, j).code, 0);
    writeRun(w, "terminal-8", { ompSessionId: "omp-b", state: "idle", runSeq: 2, pid: process.pid, lastEventAt: Date.now() + 5000 });
    assert.equal(cli(w, ["status", "--job", j.dir]).code, 0);
    writeReport(j, 2);
    const v = cli(w, ["validate-report", "--job", j.dir, "--round", "2"]);
    assert.equal(v.code, 0, v.stderr);
  });

  test("--retry-of refuses an unknown round, a second retry of the same round, and a round with a valid report", () => {
    const w = world();
    const j = deadRoundJob(w);
    const missing = dispatchRetry(w, j, "terminal-8", ["--retry-of", "9"]);
    assert.equal(missing.code, 2);

    assert.equal(dispatchRetry(w, j).code, 0); // round 2 retries 1
    const twice = dispatchRetry(w, j, "terminal-9", ["--retry-of", "1"]);
    assert.equal(twice.code, 4, twice.stdout);
    assert.match(twice.stderr, /already has retry round 2/);

    // Round 2 accepted: naming it with --retry-of must not fence an accepted result.
    writeRun(w, "terminal-8", { ompSessionId: "omp-b", state: "idle", runSeq: 2, pid: process.pid, lastEventAt: Date.now() + 5000 });
    cli(w, ["status", "--job", j.dir]);
    writeReport(j, 2);
    assert.equal(cli(w, ["validate-report", "--job", j.dir, "--round", "2"]).code, 0);
    const fenceAccepted = dispatchRetry(w, j, "terminal-9", ["--retry-of", "2"]);
    assert.equal(fenceAccepted.code, 4, fenceAccepted.stdout);
    assert.match(fenceAccepted.stderr, /valid report accepted by the ledger/);
  });

  test("replacing a round that is merely still open is a retry too: its late report is fenced", () => {
    const w = world();
    const j = initJob(w, "stuck");
    writeRun(w, "terminal-7", { ompSessionId: "omp-a", state: "idle", runSeq: 1, pid: process.pid });
    assert.equal(dispatch(w, j, "terminal-7", "work").code, 0);
    assert.equal(dispatch(w, j, "terminal-8", "work").code, 0, "a replacement of an open round is allowed");
    assert.equal(j.job().rounds[1].retryOf, 1, "the replacement is a retry even without a dead verdict");
    // The abandoned worker finishes late: reconcile must not resurrect it, and its report must not settle the job.
    writeRun(w, "terminal-7", { ompSessionId: "omp-a", state: "idle", runSeq: 1, pid: process.pid, lastEventAt: Date.now() + 5000 });
    assert.equal(cli(w, ["status", "--job", j.dir]).code, 0);
    writeReport(j, 1);
    const v = cli(w, ["validate-report", "--job", j.dir, "--round", "1"]);
    assert.equal(v.code, 4, v.stdout);
    assert.equal(v.last.fenced.byRound, 2);
  });

  test("a first round with nothing before it carries no retryOf", () => {
    const w = world();
    const j = initJob(w, "first");
    writeRun(w, "terminal-7", { ompSessionId: "omp-a", state: "idle", runSeq: 1, pid: process.pid });
    assert.equal(dispatch(w, j, "terminal-7", "work").code, 0);
    assert.equal(j.job().rounds[0].retryOf, undefined);
  });
});
