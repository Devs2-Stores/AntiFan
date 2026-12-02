import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, test } from "node:test";
import { main, setWorkerCloserImpl } from "../../scripts/leader/leader-job.mjs";
import { cleanup, dispatch, initJob, settle, world, writeRun } from "./leader-job-cli-helpers.mjs";

afterEach(() => setWorkerCloserImpl(null));

/** Run the CLI in this process (the closer seam lives here): returns {code, lines}. */
async function inproc(w, args) {
  const saved = { ...process.env };
  Object.assign(process.env, w.env);
  const out = [];
  const realWrite = process.stdout.write.bind(process.stdout);
  const realErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = (s) => (out.push(String(s)), true);
  process.stderr.write = () => true;
  try {
    const code = await main(args);
    const lines = out.join("").split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l));
    return { code, last: lines.at(-1), lines };
  } finally {
    process.stdout.write = realWrite;
    process.stderr.write = realErr;
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
}

function settledJob(w, slug) {
  const j = initJob(w, slug);
  assert.equal(dispatch(w, j, "terminal-7").code, 0);
  assert.equal(settle(w, j, "terminal-7").code, 0);
  return j;
}

describe("close auto-closes the job's worker panes", () => {
  test("closes the open worker through the closer and lands in closed", async () => {
    const w = world();
    const j = settledJob(w, "autoc");
    const seen = [];
    setWorkerCloserImpl((ids) => {
      seen.push(...ids);
      for (const id of ids) fs.rmSync(path.join(w.runs, `${id}.json`), { force: true });
      return { exit: 0, lines: ids.map((id) => ({ type: "close", terminal: id, result: "closed" })) };
    });
    const r = await inproc(w, ["close", "--job", j.dir, "--force"]);
    assert.equal(r.code, 0);
    assert.deepEqual(seen, ["terminal-7"]);
    assert.equal(r.last.autoClosed.requested[0], "terminal-7");
    assert.equal(j.job().state, "closed");
  });

  test("--keep-workers never calls the closer and leaves the pane open", async () => {
    const w = world();
    const j = settledJob(w, "keepw");
    let called = false;
    setWorkerCloserImpl(() => {
      called = true;
      return { exit: 0, lines: [] };
    });
    const r = await inproc(w, ["close", "--job", j.dir, "--force", "--keep-workers"]);
    assert.equal(r.code, 0);
    assert.equal(called, false);
    assert.deepEqual(r.last.leftOpen, ["terminal-7"]);
    assert.equal(j.job().workersKept, true);
    assert.ok(fs.existsSync(path.join(w.runs, "terminal-7.json")));
  });

  test("a pane the closer refuses (not opened by this Leader) stays open and close is refused", async () => {
    const w = world();
    const j = settledJob(w, "foreign");
    setWorkerCloserImpl((ids) => ({ exit: 4, lines: ids.map((id) => ({ type: "close", terminal: id, result: "refused" })) }));
    const r = await inproc(w, ["close", "--job", j.dir, "--force"]);
    assert.equal(r.code, 4);
    assert.ok(fs.existsSync(path.join(w.runs, "terminal-7.json")));
    assert.notEqual(j.job().state, "closed");
  });
});

test("cleanup", () => cleanup());
