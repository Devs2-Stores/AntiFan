// The record that moves a job to verified or user-approved closes the job's worker panes nothing needs any more
// (owner, 29/11/2026: "Worker nào hết việc thì đóng Terminal luôn"). A fake close-worker.mjs (LEADER_CLOSE_WORKER)
// records the spawn instead of touching a terminal: no real pane is ever closed here.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, describe, test } from "node:test";

import { TEMP, cleanup, cli, dispatch, initJob, settle, world, writeReport, writeRun } from "./leader-job-cli-helpers.mjs";

after(cleanup);

let n = 0;
/** One fake close-worker: records its argv (after the script path) to argsFile and exits with `exitCode`. */
function closer(exitCode) {
  const argsFile = path.join(TEMP, `closer-${++n}-argv.json`);
  const file = path.join(TEMP, `closer-${++n}.mjs`);
  fs.writeFileSync(
    file,
    `import fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)));\nprocess.stdout.write(${JSON.stringify(JSON.stringify({ type: "summary", exit: exitCode }) + "\n")});\nprocess.exit(${exitCode});\n`,
  );
  return { file, argsFile };
}

const registry = { leaders: ["terminal-1"], workers: { "terminal-7": { leaderId: "terminal-1", assignedAt: 1 } } };

/** A job whose round 1 settled on an idle terminal-7 with a valid DONE report, ready for the verifying record. */
function reportedJob(w) {
  fs.writeFileSync(path.join(w.config, "leader-terminals.json"), JSON.stringify(registry));
  const j = initJob(w);
  const d = dispatch(w, j, "terminal-7", "work");
  assert.equal(d.code, 0, d.stderr);
  settle(w, j, "terminal-7", 1);
  writeReport(j, 1);
  const v = cli(w, ["validate-report", "--job", j.dir]);
  assert.equal(v.code, 0, v.stderr);
  return j;
}

describe("record auto-close", () => {
  test("the record reaching verified closes the job's idle worker through close-worker.mjs", () => {
    const w = world();
    const j = reportedJob(w);
    const c = closer(0);
    const r = cli(w, ["record", "--job", j.dir, "--round", "1", "--kind", "dashboard", "--status", "PASS"], { LEADER_CLOSE_WORKER: c.file });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.last.state, "verified");
    assert.equal(r.last.closedWorkers?.exit, 0);
    const argv = JSON.parse(fs.readFileSync(c.argsFile, "utf8"));
    assert.deepEqual(argv.slice(0, 2), ["--leader", "terminal-1"]);
    assert.ok(argv.includes("terminal-7"), `the worker was passed to the close: ${argv.join(" ")}`);
  });

  test("--keep-worker leaves the pane open for a planned followup", () => {
    const w = world();
    const j = reportedJob(w);
    const c = closer(0);
    const r = cli(w, ["record", "--job", j.dir, "--round", "1", "--kind", "dashboard", "--status", "PASS", "--keep-worker"], { LEADER_CLOSE_WORKER: c.file });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.last.state, "verified");
    assert.equal(r.last.closedWorkers, undefined);
    assert.ok(!fs.existsSync(c.argsFile), "close-worker.mjs never ran");
  });

  test("a worker whose OMP is running when the record lands is not closed", () => {
    const w = world();
    const j = reportedJob(w);
    writeRun(w, "terminal-7", { ompSessionId: "omp-new", state: "running", runSeq: 1, lastEventAt: Date.now() });
    const c = closer(0);
    const r = cli(w, ["record", "--job", j.dir, "--round", "1", "--kind", "dashboard", "--status", "PASS"], { LEADER_CLOSE_WORKER: c.file });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.last.state, "verified");
    assert.equal(r.last.closedWorkers, undefined);
    assert.ok(!fs.existsSync(c.argsFile), "a busy worker is never closed");
  });

  test("a worker a still-open second job ran on is kept; the close only takes done-job workers", () => {
    const w = world();
    const j = reportedJob(w);
    const other = initJob(w, "other", "2");
    const d = dispatch(w, other, "terminal-7", "work");
    assert.equal(d.code, 0, d.stderr);
    const c = closer(0);
    const r = cli(w, ["record", "--job", j.dir, "--round", "1", "--kind", "dashboard", "--status", "PASS"], { LEADER_CLOSE_WORKER: c.file });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.last.state, "verified");
    assert.equal(r.last.closedWorkers, undefined, "the second job is dispatched, so its worker is needed");
    assert.ok(!fs.existsSync(c.argsFile));
  });

  test("a failing close comes back as closeError without breaking the record", () => {
    const w = world();
    const j = reportedJob(w);
    const c = closer(4);
    const r = cli(w, ["record", "--job", j.dir, "--round", "1", "--kind", "dashboard", "--status", "PASS"], { LEADER_CLOSE_WORKER: c.file });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.last.ok, true);
    assert.equal(r.last.state, "verified");
    assert.equal(r.last.closedWorkers?.exit, 4);
    assert.match(String(r.last.closeError), /exited 4/);
  });
});
