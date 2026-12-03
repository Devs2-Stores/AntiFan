// `LJ read` keeps a cursor: the next call returns `sinceLast` = only the lines printed after the last one the Leader
// saw, and says so when the buffer rotated instead of pretending it saw everything.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, describe, test } from "node:test";

import { cleanup, cli, dispatch, initJob, world, writeRun } from "./leader-job-cli-helpers.mjs";

after(cleanup);

function snapshot(w, buffer) {
  const file = path.join(w.root, "pane.json");
  fs.writeFileSync(file, JSON.stringify({ sessions: [{ id: "terminal-7", buffer }] }));
  return { AGY_PANE_SNAPSHOT_FILE: file };
}

function jobWithRound(w) {
  const j = initJob(w, "cursor");
  writeRun(w, "terminal-7", { ompSessionId: "omp-a", state: "idle", runSeq: 1, pid: process.pid });
  assert.equal(dispatch(w, j, "terminal-7", "work").code, 0);
  return j;
}

describe("read cursor", () => {
  test("first read shows the tail and stores a cursor; the next read shows only new lines", () => {
    const w = world();
    const j = jobWithRound(w);
    const first = cli(w, ["read", "--job", j.dir, "--round", "1"], snapshot(w, "alpha\nbravo"));
    assert.equal(first.code, 0, first.stderr);
    assert.equal(first.last.sinceLast, undefined, "nothing was read before: no cursor yet");
    assert.ok(first.last.readCursor);

    const second = cli(w, ["read", "--job", j.dir, "--round", "1"], snapshot(w, "alpha\nbravo\ncharlie"));
    assert.equal(second.code, 0, second.stderr);
    assert.deepEqual(second.last.sinceLast, ["charlie"]);
    assert.equal(second.last.cursor.matched, true);
    assert.equal(j.job().rounds[0].readCursor.lastLine, "charlie");
  });

  test("a rotated buffer is reported, not silently treated as new output", () => {
    const w = world();
    const j = jobWithRound(w);
    cli(w, ["read", "--job", j.dir, "--round", "1"], snapshot(w, "alpha\nbravo"));
    const rotated = cli(w, ["read", "--job", j.dir, "--round", "1"], snapshot(w, "zulu\nyankee"));
    assert.equal(rotated.code, 0, rotated.stderr);
    assert.equal(rotated.last.cursor.matched, false);
    assert.match(String(rotated.last.cursor.note), /no longer in the buffer/);
    assert.deepEqual(rotated.last.sinceLast, ["zulu", "yankee"]);
  });

  test("--reset drops the cursor", () => {
    const w = world();
    const j = jobWithRound(w);
    cli(w, ["read", "--job", j.dir, "--round", "1"], snapshot(w, "alpha\nbravo"));
    const reset = cli(w, ["read", "--job", j.dir, "--round", "1", "--reset"], snapshot(w, "alpha\nbravo\ncharlie"));
    assert.equal(reset.code, 0, reset.stderr);
    assert.equal(reset.last.sinceLast, undefined);
    assert.equal(j.job().rounds[0].readCursor.lastLine, "charlie", "the cursor moves to what this read showed");
  });
});
