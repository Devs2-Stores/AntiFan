// leader-job.mjs integration with autonomy cases, the legacy side: a job without a case keeps its shape, --case-key
// binds only at init, and a pilot marker or a malformed binding stops every legacy writer before it has an effect.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { cleanup, cliRaw, initJob, world } from "./leader-job-cli-helpers.mjs";

after(cleanup);

const KEY = "a".repeat(64);
const jobDirs = (w) => fs.readdirSync(w.jobs).filter((d) => fs.existsSync(path.join(w.jobs, d, "job.json")));

test("--case-key binds only at init: every other command refuses it before any effect", () => {
  const w = world();
  const j = initJob(w, "plain");
  for (const args of [
    ["status", "--job", j.dir, "--case-key", KEY],
    ["park", "--job", j.dir, "--reason", "dead", "--case-key", KEY],
    ["quick-dispatch", "--slug", "quick", "--task", "do it", "--worker", "terminal-3", "--no-send", "--case-key", KEY],
  ]) {
    const r = cliRaw(w, args);
    assert.notEqual(r.code, 0, args[0]);
    assert.match(r.stderr, /--case-key/, args[0]);
  }
  assert.equal(jobDirs(w).length, 1);
  assert.equal(j.job().state, "open");
});

test("a job without a case keeps the legacy prompt and job shape, and refuses --proof", () => {
  const w = world();
  const r = cliRaw(w, ["init", "--kind", "adhoc", "--slug", "legacy"]);
  assert.equal(r.code, 0, r.stderr);
  const file = path.join(r.last.jobDir, "job.json");
  const job = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(Object.hasOwn(job, "autonomy"), false);
  assert.equal(fs.existsSync(path.join(r.last.jobDir, ".pilot")), false);
  const prompt = fs.readFileSync(r.last.promptPath, "utf8");
  assert.ok(prompt.endsWith("\n# Việc\n{{TASK}}\n"));
  assert.doesNotMatch(prompt, /Theo dõi tự động/);
  const proof = path.join(w.root, "proof.json");
  fs.writeFileSync(proof, "{}");
  const before = fs.readFileSync(file, "utf8");
  const rec = cliRaw(w, ["record", "--job", r.last.jobDir, "--kind", "adhoc", "--status", "PASS", "--proof", proof]);
  assert.notEqual(rec.code, 0);
  assert.match(rec.stderr, /--proof/);
  assert.equal(fs.readFileSync(file, "utf8"), before);
});

test("a planted pilot marker or a malformed binding refuses legacy commands without touching the job", () => {
  const w = world();
  const marked = initJob(w, "marked");
  fs.writeFileSync(path.join(marked.dir, ".pilot"), "{}");
  const broken = initJob(w, "broken", "2");
  broken.patch((job) => {
    job.autonomy = { mode: "pilot" };
  });
  for (const j of [marked, broken]) {
    const file = path.join(j.dir, "job.json");
    const before = fs.readFileSync(file, "utf8");
    for (const args of [
      ["dispatch", "--job", j.dir, "--worker", "terminal-3", "--no-send"],
      ["park", "--job", j.dir, "--reason", "dead"],
      ["gate-create", "--job", j.dir, "--title", "Check scope"],
      ["status", "--job", j.dir],
    ]) {
      assert.notEqual(cliRaw(w, args).code, 0, `${args[0]} on ${path.basename(j.dir)}`);
    }
    assert.equal(fs.readFileSync(file, "utf8"), before);
  }
});

test("the exported writers refuse a pilot job directly, before any effect", async () => {
  const w = world();
  const j = initJob(w, "direct");
  fs.writeFileSync(path.join(j.dir, ".pilot"), "{}");
  const before = fs.readFileSync(path.join(j.dir, "job.json"), "utf8");
  const saved = { ...process.env };
  Object.assign(process.env, w.env);
  try {
    const { cmdAnswer, cmdDispatch, cmdWait, reconcileSettled } = await import("../../scripts/leader/leader-job.mjs");
    const flags = (extra) => new Map([["job", [j.dir]], ...extra]);
    await assert.rejects(cmdDispatch(flags([["worker", ["terminal-3"]], ["no-send", [true]]])), /pilot/);
    await assert.rejects(cmdAnswer(flags([["text", ["yes"]]])), /pilot/);
    await assert.rejects(cmdWait(flags([["timeout", ["1"]]])), /pilot/);
    assert.equal(reconcileSettled(j.dir, j.job(), w.runs), false);
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
  assert.equal(fs.readFileSync(path.join(j.dir, "job.json"), "utf8"), before);
});
