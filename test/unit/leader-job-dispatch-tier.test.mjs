// The Leader names the worker's model and effort for every work round (owner Tài, 30/11/2026: "Tùy leader chọn model
// sử dụng", "effort cũng linh động không cố định"). These tests drive the CLI exactly as typed, without the
// leader-tier-args.mjs shim the other suites use: a work round without --tier/--model is refused, the choice lands on
// the launch line and on round.worker, the paid AIBox model needs --reason, a FAIL suggests the next tier, a pane that
// already runs OMP keeps its model, and the machine catalog file moves a tier or stops dispatch when it is broken.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, describe, test } from "node:test";

import { CLI, TEMP, cleanup, cli, initJob, settle, world, writeReport, writeRun } from "./leader-job-cli-helpers.mjs";

after(cleanup);

const HAIKU = "anthropic/claude-haiku-5-5";
const SONNET = "anthropic/claude-sonnet-5-5";
const OPUS = "anthropic/claude-opus-5-5";
const QWEN = "aibox/qwen3.8-flash";
const OMP_ID = "01a1a204-61ed-74d8-8cc4-818fcfdc0eaf";
let n = 0;

/** The CLI exactly as typed: nothing is added to a dispatch. */
function raw(w, args, envExtra = {}) {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env: { ...w.env, ...envExtra } });
  const lines = r.stdout.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l));
  return { code: r.status, lines, last: lines.at(-1), stdout: r.stdout, stderr: r.stderr };
}

/** One OMP dispatch with a prompt that names the report path and the guard values; `flags` go on as typed. */
function send(w, j, worker, kind, flags = [], opts = {}) {
  const round = j.job().rounds.length + 1;
  const file = path.join(w.root, `tier-prompt-${path.basename(j.dir)}-${round}.md`);
  fs.writeFileSync(file, `Việc của vòng ${round}. issue ${j.job().subject.issueId} host Taiz shop s.example.\nGhi report vào {{REPORT_PATH}}\n`);
  const cliFlags = opts.viaFallback
    ? []
    : ["--cli", "omp", ...(flags.includes("--reason") ? [] : ["--reason", "omp-tier-test"])];
  return raw(
    w,
    ["dispatch", "--job", j.dir, "--worker", worker, "--prompt", file, "--kind", kind, ...cliFlags, ...flags],
    opts.viaFallback ? { LEADER_AGY_BIN: "" } : {},
  );
}

const launch = (r, model, effort) => `omp --model ${model} --thinking ${effort} "@${r.last.promptPath}"\r`;
const pick = (worker, keys) => Object.fromEntries(keys.map((k) => [k, worker[k]]));

/** This world's machine catalog file (leader-worker-models.json in its ANTIFAN_CONFIG_DIR). */
function catalogFile(w, body) {
  const file = path.join(w.config, "leader-worker-models.json");
  fs.writeFileSync(file, typeof body === "string" ? body : JSON.stringify(body));
  return file;
}

/** Round 1 ran on terminal-7 with `flags` and the Leader recorded its dashboard check FAIL. */
function failedRound(w, flags) {
  const j = initJob(w);
  const d = send(w, j, "terminal-7", "work", flags);
  assert.equal(d.code, 0, d.stderr);
  settle(w, j, "terminal-7", 1);
  writeReport(j, 1);
  assert.equal(cli(w, ["validate-report", "--job", j.dir]).code, 0);
  assert.equal(cli(w, ["record", "--job", j.dir, "--round", "1", "--kind", "dashboard", "--status", "FAIL"]).code, 1);
  return j;
}

/** An OMP transcript for OMP_ID that names `model` and `effort`, in a sessions dir of its own. */
function sessionsWith(model, effort) {
  const sessions = path.join(TEMP, `tier-sessions-${++n}`);
  const dir = path.join(sessions, "--E--Work-x--");
  fs.mkdirSync(dir, { recursive: true });
  const rows = [{ type: "model_change", timestamp: "2026-11-30T01:00:00.000Z", model }, { type: "thinking_level_change", timestamp: "2026-11-30T01:00:00.100Z", thinkingLevel: effort }];
  fs.writeFileSync(path.join(dir, `2026-11-30T01-00-00-000Z_${OMP_ID}.jsonl`), `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`);
  return sessions;
}

describe("a work round names the worker's model and effort", () => {
  test("without --tier or --model the dispatch is refused (exit 2) with the catalog to choose from, and nothing is recorded", () => {
    const w = world();
    const j = initJob(w);
    const r = send(w, j, "terminal-7", "work");
    assert.equal(r.code, 2, r.stderr);
    assert.match(r.stderr, /pick the worker's model: pass --tier mechanical\|standard\|deep/);
    assert.match(r.stderr, /nothing falls back to the session default/);
    assert.match(r.stderr, /paid per use \(needs --reason\): aibox\/qwen3\.8-flash/);
    assert.deepEqual(r.last.models, [`${HAIKU} (included)`, `${SONNET} (included)`, `${OPUS} (included)`, `${QWEN} (paid)`]);
    assert.match(r.last.next, /--tier mechanical\|standard\|deep/);
    assert.equal(j.job().rounds.length, 0);
    assert.equal(j.job().state, "open");
  });

  test("--tier launches the tier's model at its suggested effort and records where each came from", () => {
    const w = world();
    const j = initJob(w);
    const r = send(w, j, "terminal-7", "work", ["--tier", "deep"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.last.input, launch(r, OPUS, "high"));
    const worker = j.job().rounds[0].worker;
    assert.deepEqual(pick(worker, ["model", "modelSource", "tier", "tierSource", "effort", "effortSource", "cost", "reason"]), {
      model: OPUS,
      modelSource: "tier",
      tier: "deep",
      tierSource: "flag",
      effort: "high",
      effortSource: "tier",
      cost: "included",
      reason: "omp-tier-test",
    });
  });

  test("--effort overrides the suggestion; a level the model does not take, or omp does not know, is refused", () => {
    const w = world();
    const j = initJob(w);
    const qwen = send(w, j, "terminal-7", "work", ["--model", QWEN, "--effort", "xhigh", "--reason", "thử"]);
    assert.equal(qwen.code, 2, qwen.stderr);
    assert.match(qwen.stderr, /aibox\/qwen3\.8-flash takes thinking levels minimal, low, medium, high/);
    const unknown = send(w, j, "terminal-7", "work", ["--tier", "standard", "--effort", "turbo"]);
    assert.equal(unknown.code, 2, unknown.stderr);
    assert.match(unknown.stderr, /--effort turbo is not a thinking level omp accepts/);
    assert.equal(j.job().rounds.length, 0);
    const r = send(w, j, "terminal-7", "work", ["--tier", "mechanical", "--effort", "max"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.last.input, launch(r, HAIKU, "max"));
    assert.deepEqual([r.last.effort, r.last.effortSource], ["max", "flag"]);
  });

  test("the paid AIBox model needs --reason, which the round keeps on one line", () => {
    const w = world();
    const j = initJob(w);
    const refused = send(w, j, "terminal-7", "work", ["--model", QWEN, "--effort", "low"], { viaFallback: true });
    assert.equal(refused.code, 2, refused.stderr);
    assert.match(refused.stderr, /aibox\/qwen3\.8-flash is paid per use while the Anthropic models are included in the plan/);
    assert.equal(j.job().rounds.length, 0);
    const r = send(w, j, "terminal-7", "work", ["--tier", "standard", "--model", QWEN, "--reason", "  Anthropic hết quota \t tuần này "]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.last.input, launch(r, QWEN, "medium"), "--tier beside --model gives the tier's suggested effort");
    const worker = j.job().rounds[0].worker;
    assert.deepEqual(pick(worker, ["tier", "modelSource", "effortSource", "cost", "reason"]), {
      tier: "standard",
      modelSource: "flag",
      effortSource: "tier",
      cost: "paid",
      reason: "Anthropic hết quota tuần này",
    });
    assert.match(r.stderr, /paid per use; the reason is stored on the round/);
  });

  test("a review round names nothing and starts on the mechanical tier", () => {
    const w = world();
    const j = initJob(w);
    assert.equal(send(w, j, "terminal-7", "work", ["--tier", "standard"]).code, 0);
    const r = send(w, j, "terminal-8", "review");
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.last.input, launch(r, HAIKU, "low"));
    assert.deepEqual([r.last.tier, r.last.tierSource], ["mechanical", "kind-default"]);
  });
});

describe("after a FAILed round", () => {
  test("a fresh pane that names no choice takes the suggestion: one tier and one effort level up", () => {
    const w = world();
    const j = failedRound(w, ["--tier", "standard", "--effort", "high"]);
    const r = send(w, j, "terminal-8", "followup");
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.last.input, launch(r, OPUS, "xhigh"));
    const worker = j.job().rounds[1].worker;
    assert.deepEqual([worker.tier, worker.tierSource, worker.effortSource], ["deep", "after-fail", "after-fail"]);
    assert.deepEqual(worker.afterFail, { fromRound: 1, failed: ["dashboard"], tier: "deep", model: OPUS, effort: "xhigh", applied: true });
    assert.match(r.stderr, /round 1 FAILed \(dashboard\): this round takes tier deep/);
  });

  test("a dispatch that names its choice keeps it, and the suggestion stays on the round with applied false", () => {
    const w = world();
    const j = failedRound(w, ["--tier", "standard"]);
    const r = send(w, j, "terminal-8", "followup", ["--tier", "standard"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.last.input, launch(r, SONNET, "medium"));
    assert.deepEqual(j.job().rounds[1].worker.afterFail, { fromRound: 1, failed: ["dashboard"], tier: "deep", model: OPUS, effort: "high", applied: false });
    assert.match(r.stderr, /the suggestion was tier deep \(anthropic\/claude-opus-5-5, effort high\); this dispatch keeps the choice it names/);
  });

  test("the pane whose round failed is not reused silently: without --tier the follow-up is refused, naming the suggestion", () => {
    const w = world();
    const j = failedRound(w, ["--tier", "standard"]);
    const r = send(w, j, "terminal-7", "followup");
    assert.equal(r.code, 2, r.stderr);
    assert.match(r.stderr, /round 1 FAILed \(dashboard\), so the next round is suggested on tier deep/);
    assert.match(r.stderr, /Close the pane and dispatch a fresh one with --tier/);
    assert.equal(r.last.afterFail.tier, "deep");
    assert.equal(j.job().rounds.length, 1);
  });
});

describe("a pane that already runs OMP keeps its model and effort", () => {
  test("the round names the tier it needs; --effort is refused there and a model below the tier is warned about", () => {
    const w = world({ OMP_SESSIONS_DIR: sessionsWith(SONNET, "medium") });
    writeRun(w, "terminal-7", { ompSessionId: OMP_ID, runSeq: 1 });
    const j = initJob(w);
    const none = send(w, j, "terminal-7", "work");
    assert.equal(none.code, 2, none.stderr);
    assert.match(none.stderr, /terminal-7 already runs anthropic\/claude-sonnet-5-5 at effort medium \(from its OMP transcript\)/);
    const effort = send(w, j, "terminal-7", "work", ["--tier", "deep", "--effort", "high"]);
    assert.equal(effort.code, 2, effort.stderr);
    assert.match(effort.stderr, /--effort high only fits a fresh pane/);
    assert.equal(j.job().rounds.length, 0);
    const r = send(w, j, "terminal-7", "work", ["--tier", "deep"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.last.mode, "followup");
    assert.match(r.last.input, /^Đọc .+ rồi làm theo/);
    assert.match(r.stderr, /TIER_MODEL_MISMATCH: terminal-7 runs anthropic\/claude-sonnet-5-5 \(tier standard\) while tier deep recommends anthropic\/claude-opus-5-5/);
    const worker = j.job().rounds[0].worker;
    assert.deepEqual(pick(worker, ["model", "modelSource", "effort", "effortSource", "tier", "tierSource"]), {
      model: SONNET,
      modelSource: "transcript",
      effort: "medium",
      effortSource: "transcript",
      tier: "deep",
      tierSource: "flag",
    });
    assert.equal(worker.warnings.length, 1);
  });
});

describe("the model catalog", () => {
  test("models lists the built-in catalog: Anthropic included, the AIBox model paid, the thinking levels omp takes", () => {
    const w = world();
    const r = raw(w, ["models"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.last.override, false);
    assert.deepEqual(r.last.tiers.map((t) => [t.name, t.model, t.effort, t.cost]), [
      ["mechanical", HAIKU, "low", "included"],
      ["standard", SONNET, "medium", "included"],
      ["deep", OPUS, "high", "included"],
    ]);
    assert.deepEqual(r.last.models.map((m) => [m.id, m.cost]), [[HAIKU, "included"], [SONNET, "included"], [OPUS, "included"], [QWEN, "paid"]]);
    assert.ok(r.last.efforts.includes("xhigh") && r.last.efforts.includes("auto"));
  });

  test("the machine file moves a tier; a tier model that cannot serve the round moves up a tier on its own", () => {
    const w = world();
    catalogFile(w, { models: [{ id: "9router/cc/claude-haiku-5-5", cost: "included", efforts: ["low", "medium", "high"] }], tiers: { mechanical: { model: "9router/cc/claude-haiku-5-5", effort: "low" } } });
    const listed = raw(w, ["models"]);
    assert.equal(listed.code, 0, listed.stderr);
    assert.equal(listed.last.override, true);
    assert.equal(listed.last.tiers[0].model, "9router/cc/claude-haiku-5-5");
    const j = initJob(w);
    const r = send(w, j, "terminal-7", "work", ["--tier", "mechanical"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.last.input, launch(r, SONNET, "medium"));
    const worker = j.job().rounds[0].worker;
    assert.equal(worker.tier, "standard");
    assert.deepEqual(worker.escalatedFrom.map((row) => [row.tier, row.model]), [["mechanical", "9router/cc/claude-haiku-5-5"]]);
    assert.match(r.stderr, /tier mechanical \(9router\/cc\/claude-haiku-5-5\) cannot serve this round/);
    assert.match(r.stderr, /the round starts on tier standard: anthropic\/claude-sonnet-5-5, effort medium/);
  });

  test("a catalog file that cannot be used stops models and dispatch with exit 2, naming the problem", () => {
    const w = world();
    catalogFile(w, "{ not json");
    const listed = raw(w, ["models"]);
    assert.equal(listed.code, 2, listed.stderr);
    assert.match(listed.stderr, /leader-worker-models\.json is not JSON/);
    const j = initJob(w);
    const r = send(w, j, "terminal-7", "work", ["--tier", "standard"]);
    assert.equal(r.code, 2, r.stderr);
    assert.match(r.stderr, /is not JSON/);
    assert.equal(j.job().rounds.length, 0);
    catalogFile(w, { tiers: { deep: { model: "openai/gpt-9", effort: "high" } } });
    const orphan = raw(w, ["models"]);
    assert.equal(orphan.code, 2, orphan.stderr);
    assert.match(orphan.stderr, /tier deep recommends openai\/gpt-9, which is not in its models/);
  });

  test("--help documents the choice flags and the models command", () => {
    const r = raw(world(), ["--help"]);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /\[--tier mechanical\|standard\|deep\] \[--model ID\] \[--effort LEVEL\] \[--brief fast\|standard\|deep\|none\] \[--reason "<why>"\]/);
    assert.match(r.stdout, /^ {2}models \[--cli omp\|agy\] {3}The worker model catalog in force/m);
    assert.match(r.stdout, /^ {2}assess --job DIR /m);
  });
});
