import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { planSendRoute } from "../../scripts/leader/send-route.mjs";
import { createJobWorktree, removeJobWorktree, worktreeDirtyEntries } from "../../scripts/leader/job-worktree.mjs";
import { cli, initJob, world } from "./leader-job-cli-helpers.mjs";

test("planSendRoute: closed job refused, one pending question replies, none and no open round follows up", () => {
  assert.equal(planSendRoute({ job: { state: "closed", rounds: [] } }).route, "refuse");
  const q = [{ id: "q-1" }];
  assert.equal(planSendRoute({ job: { state: "dispatched", rounds: [] }, pendingQuestions: q }).route, "reply");
  assert.equal(planSendRoute({ job: { state: "dispatched", rounds: [] }, pendingQuestions: [{ id: "q-1" }, { id: "q-2" }] }).route, "refuse");
  assert.equal(planSendRoute({ job: { state: "dispatched", rounds: [] }, pendingQuestions: q, questionId: "q-9" }).route, "refuse");
  assert.equal(planSendRoute({ job: { state: "verified", rounds: [{ n: 1, settledAt: 1 }] } }).route, "followup");
  assert.equal(planSendRoute({ job: { state: "needs_input", rounds: [{ n: 1, worker: { terminal: "t" } }] } }).route, "answer");
});

test("send --dry-run on a fresh job plans a followup and writes nothing", () => {
  const w = world();
  const j = initJob(w, "sendjob");
  const r = cli(w, ["send", "--job", j.dir, "--text", "hello", "--dry-run"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.last.route, "followup");
  assert.equal(r.last.dryRun, true);
  assert.ok(!fs.existsSync(path.join(j.dir, "sends.jsonl")));
});

const git = (cwd, ...a) => spawnSync("git", a, { cwd, encoding: "utf8" });

test("job worktree: created on a branch, dirty detected, junction removed without touching its target", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wt-test-"));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "t@t");
  git(repo, "config", "user.name", "t");
  fs.writeFileSync(path.join(repo, "a.txt"), "a");
  fs.writeFileSync(path.join(repo, ".gitignore"), "link\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "init");
  const wt = createJobWorktree({ repoDir: repo, slug: "x1", base: "main", root: path.join(root, "wt") });
  assert.ok(fs.existsSync(path.join(wt.path, "a.txt")));
  assert.ok(!fs.existsSync(path.join(wt.path, "node_modules")));
  assert.equal(worktreeDirtyEntries(wt.path).length, 0);
  fs.writeFileSync(path.join(wt.path, "b.txt"), "b");
  assert.equal(worktreeDirtyEntries(wt.path).length, 1);
  assert.throws(() => removeJobWorktree(wt), /uncommitted/);
  fs.unlinkSync(path.join(wt.path, "b.txt"));
  const target = path.join(root, "shared");
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, "keep.txt"), "k");
  fs.symlinkSync(target, path.join(wt.path, "link"), "junction");
  const res = removeJobWorktree(wt);
  assert.equal(res.removed, true);
  assert.equal(res.unlinked.length, 1);
  assert.ok(!fs.existsSync(wt.path));
  assert.ok(fs.existsSync(path.join(target, "keep.txt")));
  fs.rmSync(root, { recursive: true, force: true });
});
