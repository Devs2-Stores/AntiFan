// Two workers on one file: dispatch --files refuses OVERLAP (exit 8) against another open job of the same Leader
// and repo, and the overlap command (also wait/status/validate-report) finds it from the transcripts - declared or
// edited since dispatchedAt; bash calls never count.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, describe, test } from "node:test";

import { TEMP, cleanup, cli, dispatch, initJob, settle, world, writeReport } from "./leader-job-cli-helpers.mjs";

after(cleanup);

let n = 0;
/** A fake repo: a folder with a .git marker, so gitToplevel stops there. */
function repo(w, name = "repo") {
  const dir = path.join(w.root, `${name}-${++n}`);
  fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
  fs.mkdirSync(path.join(dir, "layout"), { recursive: true });
  return dir;
}
const F = (dir, rel) => `${dir.replace(/\\/g, "/")}/${rel}`.toLowerCase();
const sessions = (w) => {
  const d = path.join(w.root, "sessions");
  fs.mkdirSync(path.join(d, "--stub--"), { recursive: true });
  return d;
};
/** A worker OMP whose transcript shows `paths` edited via the edit tool at `at` (one stub session file). */
function stubWorker(w, terminal, omp, paths, at) {
  fs.writeFileSync(path.join(w.runs, `${terminal}.json`), JSON.stringify({ schema: 1, terminalSessionId: terminal, ompSessionId: omp, state: "idle", runSeq: 0, lastEventAt: 1, updatedAt: Date.now() }));
  const lines = paths.map((p) => JSON.stringify({ customType: "tool_execution_start", timestamp: at, data: { startedAt: at, toolName: "edit", args: { path: p } } }));
  fs.writeFileSync(path.join(w.root, "sessions", "--stub--", `2026-12-01_${omp}.jsonl`), `${lines.join("\n")}\n`);
}

describe("dispatch declared overlap", () => {
  test("a second open job declaring a matching file is refused with exit 8, the override needs a reason", () => {
    const w = world();
    const r = repo(w);
    const j1 = initJob(w, "one", "1");
    const d1 = dispatch(w, j1, "terminal-7", "work", "", ["--cwd", r, "--files", "layout/theme.liquid,assets/*.css"]);
    assert.equal(d1.code, 0, d1.stderr);
    const norm = (x) => x.replace(/\\/g, "/").toLowerCase();
    assert.deepEqual(d1.last.files.map(norm), [F(r, "layout/theme.liquid"), F(r, "assets/*.css")]);
    const j2 = initJob(w, "two", "2");
    const d2 = dispatch(w, j2, "terminal-8", "work", "", ["--cwd", r, "--files", "layout/*.liquid"]);
    assert.equal(d2.code, 8, `OVERLAP exit expected: ${d2.stdout} ${d2.stderr}`);
    assert.ok(/OVERLAP/.test(String(d2.stderr) + JSON.stringify(d2.last)));
    const groups = d2.last.overlap;
    assert.ok(groups.length && groups[0].jobs.length === 2 && groups[0].workers.includes("terminal-7"));
    const noReason = dispatch(w, j2, "terminal-8", "work", "", ["--cwd", r, "--files", "layout/*.liquid", "--allow-overlap"]);
    assert.equal(noReason.code, 2, "--allow-overlap without --reason is a usage error");
    const ok = dispatch(w, j2, "terminal-8", "work", "", ["--cwd", r, "--files", "layout/*.liquid", "--allow-overlap", "--reason", "cả hai sửa block header riêng dòng"]);
    assert.equal(ok.code, 0, ok.stderr);
    assert.ok(ok.last.overlapOverride?.reason);
    assert.equal(j2.job().rounds[0].files.length, 1);
  });

  test("a different repo with the same relative file is not an overlap", () => {
    const w = world();
    const ra = repo(w, "repoA");
    const rb = repo(w, "repoB");
    const j1 = initJob(w, "one", "1");
    assert.equal(dispatch(w, j1, "terminal-7", "work", "", ["--cwd", ra, "--files", "layout/theme.liquid"]).code, 0);
    const j2 = initJob(w, "two", "2");
    assert.equal(dispatch(w, j2, "terminal-8", "work", "", ["--cwd", rb, "--files", "layout/theme.liquid"]).code, 0);
  });

  test("a verified job's declared files no longer contend", () => {
    const w = world();
    const r = repo(w);
    const j1 = initJob(w, "one", "1");
    assert.equal(dispatch(w, j1, "terminal-7", "work", "", ["--cwd", r, "--files", "layout/theme.liquid"]).code, 0);
    settle(w, j1, "terminal-7", 1);
    writeReport(j1, 1);
    assert.equal(cli(w, ["validate-report", "--job", j1.dir]).code, 0);
    const rec = cli(w, ["record", "--job", j1.dir, "--round", "1", "--kind", "dashboard", "--status", "PASS"]);
    assert.equal(rec.last.state, "verified", JSON.stringify(rec.last));
    const j2 = initJob(w, "two", "2");
    assert.equal(dispatch(w, j2, "terminal-8", "work", "", ["--cwd", r, "--files", "layout/theme.liquid"]).code, 0);
  });
});

describe("transcript fact overlap", () => {
  test("two open jobs whose transcripts edit the same file: overlap finds it, bash and pre-dispatch edits do not count", () => {
    const w = world();
    const r = repo(w);
    const d = sessions(w);
    const jA = initJob(w, "alpha", "1");
    const jB = initJob(w, "beta", "2");
    const jC = initJob(w, "gamma", "3");
    const jD = initJob(w, "delta", "4");
    for (const j of [jA, jB, jC, jD]) assert.equal(dispatch(w, j, "terminal-9", "work", "", ["--cwd", r]).code, 0);
    const file = F(r, "layout/theme.liquid");
    const now = Date.now();
    stubWorker(w, "terminal-a", "omp-a", [file, F(r, "assets/x.css")], now + 10);
    stubWorker(w, "terminal-b", "omp-b", [file], now + 10);
    stubWorker(w, "terminal-c", "omp-c", [file], now - 60_000);
    stubWorker(w, "terminal-d", "omp-d", [], now + 10);
    const bash = JSON.stringify({ customType: "tool_execution_start", timestamp: now, data: { startedAt: now, toolName: "bash", args: { path: file } } });
    fs.writeFileSync(path.join(w.root, "sessions", "--stub--", "2026-12-01_omp-d.jsonl"), `${bash}\n`);
    // The jobs' rounds carry the stub workers: patch the ledger the way dispatch would have recorded it.
    for (const [j, t, omp] of [[jA, "terminal-a", "omp-a"], [jB, "terminal-b", "omp-b"], [jC, "terminal-c", "omp-c"], [jD, "terminal-d", "omp-d"]]) {
      j.patch((job) => {
        const rd = job.rounds[0];
        rd.worker.terminal = t;
        rd.dispatchedAt = now;
        rd.preOmpSessionId = null;
      });
    }
    const o = cli(w, ["overlap", "--leader", "terminal-1", "--sessions-dir", path.join(w.root, "sessions")]);
    assert.equal(o.code, 1, `overlap found => exit 1: ${JSON.stringify(o.last)}`);
    const slug = (x) => x.split("-").pop();
    const g = o.last.overlaps.find((x) => x.file === file);
    assert.ok(g, `the shared file is reported: ${JSON.stringify(o.last.overlaps)}`);
    assert.deepEqual([...g.jobs].map(slug).sort(), ["alpha", "beta"]);
    assert.deepEqual([...g.workers].sort(), ["terminal-a", "terminal-b"]);
    const sideOf = (group, name) => group.sides[Object.keys(group.sides).find((k) => slug(k) === name)];
    assert.equal(sideOf(g, "alpha").via, "transcript");
    const nameSlugs = o.last.overlaps.flatMap((x) => x.jobs.map(slug));
    assert.ok(!nameSlugs.includes("gamma"), "an edit before dispatchedAt is another round's work");
    assert.ok(!nameSlugs.includes("delta"), "bash writes never count");
  });

  test("status carries overlaps and wait adds it to the settle events", () => {
    const w = world();
    const r = repo(w);
    const j1 = initJob(w, "one", "1");
    assert.equal(dispatch(w, j1, "terminal-7", "work", "", ["--cwd", r, "--files", "layout/theme.liquid"]).code, 0);
    const j2 = initJob(w, "two", "2");
    assert.equal(dispatch(w, j2, "terminal-8", "work", "", ["--cwd", r, "--files", "layout/theme.liquid", "--allow-overlap", "--reason", "kế toán đã duyệt cả hai sửa"]).code, 0);
    const s = cli(w, ["status", "--leader", "terminal-1"]);
    const ov = s.last.overlaps;
    assert.ok(ov && ov.some((g) => String(g.file).includes("layout/theme.liquid")), `status prints overlaps: ${JSON.stringify(s.last)}`);
    const keys = Object.keys(ov[0].sides).map((k) => k.split("-").pop()).sort();
    assert.deepEqual(keys, ["one", "two"]);
    // terminal-8's run finishes its turn: wait's settle events carry the overlap too.
    fs.writeFileSync(path.join(w.runs, "terminal-8.json"), JSON.stringify({ schema: 1, terminalSessionId: "terminal-8", ompSessionId: "omp-x", state: "idle", runSeq: 1, lastEventAt: Date.now() + 60_000, updatedAt: Date.now() }));
    const wt = cli(w, ["wait", "--job", j2.dir, "--poll-ms", "20", "--timeout-min", "0.05"]);
    assert.equal(wt.code, 0, wt.stderr);
    const settledEvents = wt.lines.filter((l) => l.event === "round-settled" || l.event === "all-settled");
    assert.ok(settledEvents.length >= 1);
    assert.ok(settledEvents.every((l) => Array.isArray(l.overlaps) && l.overlaps.some((g) => String(g.file).includes("layout/theme.liquid"))), `wait emits overlaps: ${JSON.stringify(settledEvents)}`);
  });

  test("validate-report warns (never blocks) when report files[] collide with another open job", () => {
    const w = world();
    const r = repo(w);
    const j1 = initJob(w, "one", "1");
    assert.equal(dispatch(w, j1, "terminal-7", "work", "", ["--cwd", r, "--files", "layout/theme.liquid"]).code, 0);
    const j2 = initJob(w, "two", "2");
    assert.equal(dispatch(w, j2, "terminal-8", "work").code, 0);
    settle(w, j2, "terminal-8", 1);
    writeReport(j2, 1, { files: [`${r.replace(/\\/g, "/")}/layout/theme.liquid`] });
    const v = cli(w, ["validate-report", "--job", j2.dir]);
    assert.equal(v.code, 0, `the overlap never blocks: ${v.stderr}`);
    assert.ok((v.last.warnings ?? []).some((x) => /file overlap/.test(x)), `warnings carry it: ${JSON.stringify(v.last)}`);
    assert.ok(v.last.warnings.some((x) => /one round 1 worker terminal-7/.test(x)));
  });
});
