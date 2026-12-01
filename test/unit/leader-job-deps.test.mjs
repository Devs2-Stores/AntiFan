// leader-job-deps.test.mjs - job dependencies: init --after, deps --add|--remove, cycle check, dispatch block, next hint, depState.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, describe, test } from "node:test";

import { canonDir, depState, DONE_DEP_STATES, findCycle } from "../../scripts/leader/job-deps.mjs";
import { cleanup, cli, dispatch, initJob, settle, verifiedJob, world, writeReport } from "./leader-job-cli-helpers.mjs";

after(cleanup);

function adhocInit(w, slug, extra = []) {
  const r = cli(w, ["init", "--kind", "adhoc", "--slug", slug, ...extra]);
  assert.equal(r.code, 0, r.stderr);
  const dir = r.last.jobDir;
  const prompt = r.last.promptPath;
  fs.writeFileSync(prompt, fs.readFileSync(prompt, "utf8").replace("{{TASK}}", `Task for ${slug}`));
  const job = () => JSON.parse(fs.readFileSync(path.join(dir, "job.json"), "utf8"));
  const patch = (fn) => {
    const j = job();
    fn(j);
    fs.writeFileSync(path.join(dir, "job.json"), JSON.stringify(j, null, 2));
  };
  return { dir, prompt, job, patch, init: r };
}

describe("job-deps module (depState / findCycle / canonDir)", () => {
  test("legacy jobs without deps or with empty deps are ready", () => {
    const w = world();
    const a = initJob(w, "legacy-a");
    assert.equal(a.job().deps, undefined);
    assert.deepEqual(depState(a.dir), { ready: true, blocking: [] });

    a.patch((j) => {
      j.deps = [];
    });
    assert.deepEqual(depState(a.dir), { ready: true, blocking: [] });
    assert.deepEqual(depState(path.join(w.jobs, "does-not-exist")), { ready: true, blocking: [] });
  });

  test("distinguishes done states from blocking states, missing dirs, and unreadable job.json", () => {
    const w = world();
    const dep = initJob(w, "dep-states");
    const target = initJob(w, "target-states");
    const missingDir = path.join(w.jobs, "ghost-dep");
    const corruptDir = path.join(w.jobs, "corrupt-dep");
    fs.mkdirSync(corruptDir, { recursive: true });
    fs.writeFileSync(path.join(corruptDir, "job.json"), "{bad json");

    target.patch((j) => {
      j.deps = [canonDir(dep.dir)];
    });

    for (const state of ["open", "dispatched", "settled", "reported", "needs_input", "worker_dead"]) {
      dep.patch((j) => {
        j.state = state;
      });
      const ds = depState(target.dir);
      assert.equal(ds.ready, false, `state ${state} must block`);
      assert.deepEqual(ds.blocking, [{ job: dep.job().job, state, jobDir: canonDir(dep.dir) }]);
    }

    for (const state of DONE_DEP_STATES) {
      dep.patch((j) => {
        j.state = state;
      });
      assert.deepEqual(depState(target.dir), { ready: true, blocking: [] }, `state ${state} must unblock`);
    }

    target.patch((j) => {
      j.deps = [canonDir(dep.dir), canonDir(missingDir), canonDir(corruptDir)];
    });
    const mixed = depState(target.dir);
    assert.equal(mixed.ready, false);
    assert.deepEqual(mixed.blocking, [
      { job: "ghost-dep", state: "missing", jobDir: canonDir(missingDir) },
      { job: "corrupt-dep", state: "unreadable", jobDir: canonDir(corruptDir) },
    ]);
  });
});

describe("LJ init --after", () => {
  test("records repeatable --after in job.json.deps, deduplicates paths, and supports relative job dir names", () => {
    const w = world();
    const a = initJob(w, "init-a");
    const b = initJob(w, "init-b");
    const winBackslashA = a.dir.replace(/\//g, "\\");
    const upperA = process.platform === "win32" ? winBackslashA.toUpperCase() : winBackslashA;
    const relB = path.basename(b.dir);

    const fb = cli(w, [
      "init",
      "--slug",
      "init-fb",
      "--issue-id",
      "11",
      "--shop",
      "s.example",
      "--no-sheet",
      "--after",
      winBackslashA,
      "--after",
      upperA,
      "--after",
      relB,
    ]);
    assert.equal(fb.code, 0, fb.stderr);
    const expected = [canonDir(a.dir), canonDir(b.dir)];
    assert.deepEqual(fb.last.deps, expected);
    const fbJob = JSON.parse(fs.readFileSync(path.join(fb.last.jobDir, "job.json"), "utf8"));
    assert.deepEqual(fbJob.deps, expected);

    const adhoc = adhocInit(w, "init-adhoc", ["--after", a.dir, "--after", b.dir]);
    assert.deepEqual(adhoc.init.last.deps, expected);
    assert.deepEqual(adhoc.job().deps, expected);
  });

  test("rejects missing --after target with exit 2 without creating a job directory", () => {
    const w = world();
    const beforeCount = fs.readdirSync(w.jobs).length;
    const missing = path.join(w.jobs, "nonexistent-dep");
    const r1 = cli(w, ["init", "--slug", "bad-fb", "--issue-id", "12", "--shop", "s.example", "--no-sheet", "--after", missing]);
    assert.equal(r1.code, 2);
    assert.match(r1.stderr, /no job\.json/);
    const r2 = cli(w, ["init", "--kind", "adhoc", "--slug", "bad-adhoc", "--after", missing]);
    assert.equal(r2.code, 2);
    assert.equal(fs.readdirSync(w.jobs).length, beforeCount);
  });
});

describe("LJ deps --job DIR", () => {
  test("lists deps in any state, adds idempotently, removes even deleted dep, and refuses edits when not open", () => {
    const w = world();
    const a = initJob(w, "deps-a");
    const b = initJob(w, "deps-b");
    const c = initJob(w, "deps-c");

    const add = cli(w, ["deps", "--job", c.dir, "--add", a.dir, "--add", b.dir, "--add", a.dir]);
    assert.equal(add.code, 0, add.stderr);
    assert.deepEqual(add.last.deps, [canonDir(a.dir), canonDir(b.dir)]);
    assert.deepEqual(add.last.added, [canonDir(a.dir), canonDir(b.dir)]);
    assert.equal(add.last.ready, false);
    assert.equal(add.last.blocking.length, 2);

    // Removing works even if the dependency folder has already been deleted from disk.
    fs.rmSync(b.dir, { recursive: true, force: true });
    const rem = cli(w, ["deps", "--job", c.dir, "--remove", path.basename(b.dir)]);
    assert.equal(rem.code, 0, rem.stderr);
    assert.deepEqual(rem.last.deps, [canonDir(a.dir)]);
    assert.deepEqual(rem.last.removed, [canonDir(b.dir)]);
    assert.equal(c.job().deps.length, 1);

    // Invalid add target fails exit 2 without mutating job.json.
    const badAdd = cli(w, ["deps", "--job", c.dir, "--add", path.join(w.jobs, "no-such-job")]);
    assert.equal(badAdd.code, 2);
    assert.deepEqual(c.job().deps, [canonDir(a.dir)]);

    // Once job is no longer open, view still works (exit 0) while --add/--remove is refused (exit 4).
    c.patch((j) => {
      j.state = "dispatched";
    });
    const view = cli(w, ["deps", "--job", c.dir]);
    assert.equal(view.code, 0, view.stderr);
    assert.deepEqual(view.last.deps, [canonDir(a.dir)]);
    assert.equal(view.last.ready, false);

    const refusedAdd = cli(w, ["deps", "--job", c.dir, "--add", a.dir]);
    assert.equal(refusedAdd.code, 4);
    assert.match(refusedAdd.stderr, /open/);

    c.patch((j) => {
      j.state = "closed";
    });
    const refusedRemove = cli(w, ["deps", "--job", c.dir, "--remove", a.dir]);
    assert.equal(refusedRemove.code, 4);
    assert.deepEqual(c.job().deps, [canonDir(a.dir)]);
  });

  test("detects self-cycles, 2-node cycles, and transitive cycles (exit 2), while allowing diamond DAGs", () => {
    const w = world();
    const a = initJob(w, "cyc-a");
    const b = initJob(w, "cyc-b");
    const c = initJob(w, "cyc-c");
    const d = initJob(w, "dag-d");

    // Self-dependency A -> A
    const self = cli(w, ["deps", "--job", a.dir, "--add", a.dir]);
    assert.equal(self.code, 2);
    assert.match(self.stderr, /cycle/i);
    assert.equal(a.job().deps, undefined);

    // B -> A, then A -> B fails
    assert.equal(cli(w, ["deps", "--job", b.dir, "--add", a.dir]).code, 0);
    const two = cli(w, ["deps", "--job", a.dir, "--add", b.dir]);
    assert.equal(two.code, 2);
    assert.match(two.stderr, /cycle/i);
    assert.equal(a.job().deps, undefined);

    // C -> B -> A, then A -> C fails
    assert.equal(cli(w, ["deps", "--job", c.dir, "--add", b.dir]).code, 0);
    const three = cli(w, ["deps", "--job", a.dir, "--add", c.dir]);
    assert.equal(three.code, 2);
    assert.match(three.stderr, /cycle/i);
    assert.equal(a.job().deps, undefined);
    assert.ok(findCycle(a.dir, c.dir));

    // Diamond DAG: D -> B, D -> C (both -> A) must succeed
    const diamond = cli(w, ["deps", "--job", d.dir, "--add", b.dir, "--add", c.dir]);
    assert.equal(diamond.code, 0, diamond.stderr);
    assert.deepEqual(diamond.last.deps, [canonDir(b.dir), canonDir(c.dir)]);
  });
});

describe("LJ dispatch dependency gate and LJ next --job", () => {
  test("blocks kind work with exit 4 and next: hint, lists blocking deps in next --job, and unblocks when done", () => {
    const w = world();
    const dep = initJob(w, "gate-dep");
    const blocked = initJob(w, "gate-child");
    assert.equal(cli(w, ["deps", "--job", blocked.dir, "--add", dep.dir]).code, 0);

    // next --job lists the blocking dependency
    const n1 = cli(w, ["next", "--job", blocked.dir]);
    assert.equal(n1.code, 0, n1.stderr);
    assert.equal(n1.last.state, "open");
    assert.match(n1.last.blocking, new RegExp(dep.job().job));
    assert.deepEqual(n1.last.blockingDeps, [{ job: dep.job().job, state: "open", jobDir: canonDir(dep.dir) }]);
    assert.match(n1.last.next.join("\n"), new RegExp(`next --job ${canonDir(dep.dir).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    assert.match(n1.last.next.join("\n"), /--ignore-deps --reason/);

    // Missing dep in next --job recommends `deps --remove`
    const deletedDep = initJob(w, "gate-deleted");
    assert.equal(cli(w, ["deps", "--job", blocked.dir, "--add", deletedDep.dir]).code, 0);
    fs.rmSync(deletedDep.dir, { recursive: true, force: true });
    const nMissing = cli(w, ["next", "--job", blocked.dir]);
    assert.equal(nMissing.code, 0, nMissing.stderr);
    assert.match(nMissing.last.next.join("\n"), new RegExp(`deps --job .* --remove ${canonDir(deletedDep.dir).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    assert.equal(cli(w, ["deps", "--job", blocked.dir, "--remove", deletedDep.dir]).code, 0);

    // dispatch defaults to kind work on round 1 -> refused exit 4 with next: naming blocking dep
    const refDefault = dispatch(w, blocked, "terminal-7", null);
    assert.equal(refDefault.code, 4);
    assert.match(refDefault.stderr, /blocked by unfinished dependencies/);
    assert.match(refDefault.stderr, /next:/);
    assert.match(refDefault.stderr, new RegExp(dep.job().job));
    assert.match(refDefault.last.next, new RegExp(canonDir(dep.dir).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.equal(blocked.job().state, "open");
    assert.equal(blocked.job().rounds.length, 0);

    // explicit --kind work is also refused exit 4
    const refWork = dispatch(w, blocked, "terminal-7", "work");
    assert.equal(refWork.code, 4);
    assert.equal(blocked.job().rounds.length, 0);

    // Finish dep -> verified -> blocked becomes ready
    verifiedJob(w, dep, "terminal-8");
    const n2 = cli(w, ["next", "--job", blocked.dir]);
    assert.equal(n2.code, 0, n2.stderr);
    assert.equal(n2.last.blockingDeps, undefined);
    assert.match(n2.last.blocking, /no round dispatched yet/);
    assert.match(n2.last.next[0], /dispatch --job/);

    const ok = dispatch(w, blocked, "terminal-7", "work");
    assert.equal(ok.code, 0, ok.stderr);
    assert.equal(blocked.job().state, "dispatched");
    assert.equal(blocked.job().rounds[0].ignoreDeps, undefined);
  });

  test("--ignore-deps requires --reason (exit 2), stores reason on round, and never blocks followup/review/close", () => {
    const w = world();
    const dep = initJob(w, "bypass-dep");
    const child = initJob(w, "bypass-child");
    assert.equal(cli(w, ["deps", "--job", child.dir, "--add", dep.dir]).code, 0);

    // Missing or blank --reason -> exit 2
    const noReason = dispatch(w, child, "terminal-7", "work", "", ["--ignore-deps"]);
    assert.equal(noReason.code, 2);
    assert.match(noReason.stderr, /--reason/);
    const blankReason = dispatch(w, child, "terminal-7", "work", "", ["--ignore-deps", "--reason", "   "]);
    assert.equal(blankReason.code, 2);
    assert.equal(child.job().rounds.length, 0);

    // Valid --ignore-deps --reason stores reason + blocking snapshot on the round
    const bypassed = dispatch(w, child, "terminal-7", "work", "", ["--ignore-deps", "--reason", "khẩn cấp sửa live trước"]);
    assert.equal(bypassed.code, 0, bypassed.stderr);
    assert.equal(bypassed.last.ignoreDeps.reason, "khẩn cấp sửa live trước");
    assert.deepEqual(bypassed.last.ignoreDeps.blocking, [{ job: dep.job().job, state: "open", jobDir: canonDir(dep.dir) }]);
    assert.deepEqual(child.job().rounds[0].ignoreDeps, {
      reason: "khẩn cấp sửa live trước",
      blocking: [{ job: dep.job().job, state: "open", jobDir: canonDir(dep.dir) }],
    });

    // Settle round 1 and verify followup, review, and close are NOT blocked even while dep is still open
    settle(w, child, "terminal-7", 1);
    writeReport(child, 1);
    assert.equal(cli(w, ["validate-report", "--job", child.dir]).code, 0);

    const review = dispatch(w, child, "terminal-8", "review", "{{REVIEW_TARGETS}}");
    assert.equal(review.code, 0, review.stderr);
    settle(w, child, "terminal-8", 1);

    const followup = dispatch(w, child, "terminal-7", "followup");
    assert.equal(followup.code, 0, followup.stderr);
    settle(w, child, "terminal-7", 2);
    writeReport(child, 3);
    assert.equal(cli(w, ["validate-report", "--job", child.dir]).code, 0);
    assert.equal(cli(w, ["record", "--job", child.dir, "--round", "3", "--kind", "dashboard", "--status", "PASS"]).code, 0);
    assert.equal(cli(w, ["approve", "--job", child.dir]).code, 0);

    const close = dispatch(w, child, "terminal-9", "close");
    assert.equal(close.code, 0, close.stderr);
  });

  test("user-approved and closed dependencies also unblock dispatch without --ignore-deps", () => {
    const w = world();
    const depApproved = initJob(w, "dep-ua");
    const depClosed = initJob(w, "dep-cl");
    const child = adhocInit(w, "child-done", ["--after", depApproved.dir, "--after", depClosed.dir]);

    depApproved.patch((j) => {
      j.state = "user-approved";
    });
    depClosed.patch((j) => {
      j.state = "closed";
    });

    const d = cli(w, ["dispatch", "--job", child.dir, "--worker", "terminal-7", "--prompt", child.prompt]);
    assert.equal(d.code, 0, d.stderr);
  });
});
