import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  EXIT,
  inferQuestionContext,
  readAnswer,
  resolveJobDir,
  writeQuestion,
} from "../../scripts/leader/ask-leader.mjs";
import { cleanup, dispatch, initJob, TEMP, world } from "./leader-job-cli-helpers.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const ASK_SCRIPT = path.join(REPO, "scripts", "leader", "ask-leader.mjs");
const TEMPLATE_FILE = path.join(REPO, "scripts", "leader", "templates", "ask-leader.md");
const REFERENCE_FILE = path.join(REPO, "skills", "antifan-leader", "references", "ask-leader.md");

const children = [];
after(() => {
  for (const c of children) {
    if (c.exitCode === null) {
      try {
        c.kill();
      } catch {}
    }
  }
  cleanup();
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function startAsk(args, env) {
  const child = spawn(process.execPath, [ASK_SCRIPT, ...args], {
    stdio: ["ignore", "pipe", "pipe"],
    env,
  });
  children.push(child);
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const exited = new Promise((resolve) =>
    child.on("exit", (code) => resolve({ code, stdout, stderr, at: Date.now() })),
  );
  return { child, exited };
}

function runAskSync(args, env) {
  return spawnSync(process.execPath, [ASK_SCRIPT, ...args], {
    encoding: "utf8",
    env,
  });
}

function writeAtomicJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.tmp-${process.pid}-${Date.now()}`);
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, file);
}

async function waitForFile(file, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(file)) {
      try {
        return JSON.parse(fs.readFileSync(file, "utf8"));
      } catch {}
    }
    await sleep(25);
  }
  throw new Error(`timed out waiting for ${file}`);
}

describe("ask-leader", () => {
  test("writes q-<n>.json contract, wakes fast via fs.watch on atomic answer, and prints single-line JSON", { timeout: 30_000 }, async () => {
    const w = world();
    const j = initJob(w, "ask-happy");
    assert.equal(dispatch(w, j, "terminal-7", "work").code, 0);

    const env = { ...w.env, ANTIFAN_TERMINAL_SESSION_ID: "terminal-7" };
    const { exited } = startAsk(
      ["--job", j.dir, "--text", "Keep old padding or tighten?", "--option", "Keep old", "--option", "Tighten"],
      env,
    );

    const qFile = path.join(j.dir, "questions", "q-1.json");
    const q = await waitForFile(qFile);
    assert.equal(q.id, "q-1");
    assert.equal(q.round, 1);
    assert.equal(q.worker, "terminal-7");
    assert.equal(q.text, "Keep old padding or tighten?");
    assert.deepEqual(q.options, ["Keep old", "Tighten"]);
    assert.equal(typeof q.askedAt, "number");

    await sleep(300);
    const answerPayload = {
      id: "q-1",
      text: "Use Tighten on mobile only",
      choice: "Tighten",
      answeredBy: "leader",
      answeredAt: Date.now(),
    };
    const answeredAt = Date.now();
    writeAtomicJson(path.join(j.dir, "questions", "q-1.answer.json"), answerPayload);

    const res = await exited;
    assert.equal(res.code, EXIT.OK, res.stderr);
    assert.ok(res.at - answeredAt < 4_000, `woke ${res.at - answeredAt} ms after answer (expected fs.watch + 2s fallback tick)`);

    const lines = res.stdout.trim().split(/\r?\n/);
    assert.equal(lines.length, 1);
    assert.deepEqual(JSON.parse(lines[0]), answerPayload);
  });

  test("free-text question omits options from q-<n>.json and accepts answer without choice", { timeout: 30_000 }, async () => {
    const w = world();
    const j = initJob(w, "ask-freetext");
    assert.equal(dispatch(w, j, "terminal-7", "work").code, 0);

    const { exited } = startAsk(["--job", j.dir, "--text", "Which section file owns the hero?", "--poll-ms", "100"], w.env);
    const qFile = path.join(j.dir, "questions", "q-1.json");
    const q = await waitForFile(qFile);
    assert.equal(Object.hasOwn(q, "options"), false);

    const answerPayload = {
      id: "q-1",
      text: "sections/hero-banner.liquid",
      answeredBy: "owner",
      answeredAt: Date.now(),
    };
    writeAtomicJson(path.join(j.dir, "questions", "q-1.answer.json"), answerPayload);

    const res = await exited;
    assert.equal(res.code, EXIT.OK, res.stderr);
    assert.deepEqual(JSON.parse(res.stdout.trim()), answerPayload);
  });

  test("allocates monotonic q-<n> across existing questions and answer-only gaps", () => {
    const w = world();
    const j = initJob(w, "ask-seq");
    const q1 = writeQuestion(j.dir, { round: 1, worker: "terminal-7", text: "first", askedAt: 100 });
    const q2 = writeQuestion(j.dir, { round: 1, worker: "terminal-7", text: "second", askedAt: 200 });
    assert.equal(q1.id, "q-1");
    assert.equal(q2.id, "q-2");

    writeAtomicJson(path.join(j.dir, "questions", "q-5.answer.json"), {
      id: "q-5",
      text: "pre-existing",
      answeredBy: "leader",
      answeredAt: 300,
    });
    const q6 = writeQuestion(j.dir, { round: 1, worker: "terminal-7", text: "after gap", askedAt: 400 });
    assert.equal(q6.id, "q-6");
    assert.equal(fs.existsSync(path.join(j.dir, "questions", "q-6.json")), true);
  });

  test("concurrent callers on the same job allocate distinct q-1 and q-2 and wake independently", { timeout: 30_000 }, async () => {
    const w = world();
    const j = initJob(w, "ask-concurrent");
    assert.equal(dispatch(w, j, "terminal-7", "work").code, 0);

    const p1 = startAsk(["--job", j.dir, "--text", "Question A", "--poll-ms", "100"], w.env);
    const p2 = startAsk(["--job", j.dir, "--text", "Question B", "--poll-ms", "100"], w.env);

    const q1File = path.join(j.dir, "questions", "q-1.json");
    const q2File = path.join(j.dir, "questions", "q-2.json");
    const q1 = await waitForFile(q1File);
    const q2 = await waitForFile(q2File);
    assert.notEqual(q1.text, q2.text);

    const procForQ1 = q1.text === "Question A" ? p1 : p2;
    const procForQ2 = q2.text === "Question B" ? p2 : p1;

    writeAtomicJson(path.join(j.dir, "questions", "q-2.answer.json"), {
      id: "q-2",
      text: "Answer 2",
      answeredBy: "leader",
      answeredAt: Date.now(),
    });

    const res2 = await procForQ2.exited;
    assert.equal(res2.code, EXIT.OK, res2.stderr);
    assert.equal(JSON.parse(res2.stdout.trim()).id, "q-2");

    await sleep(250);
    assert.equal(procForQ1.child.exitCode, null, "q-1 process must stay waiting when only q-2 is answered");

    writeAtomicJson(path.join(j.dir, "questions", "q-1.answer.json"), {
      id: "q-1",
      text: "Answer 1",
      answeredBy: "leader",
      answeredAt: Date.now(),
    });
    const res1 = await procForQ1.exited;
    assert.equal(res1.code, EXIT.OK, res1.stderr);
    assert.equal(JSON.parse(res1.stdout.trim()).id, "q-1");
  });

  test("ignores partial JSON and mismatched-id answer files until a valid matching answer appears", { timeout: 30_000 }, async () => {
    const w = world();
    const j = initJob(w, "ask-resilient");
    assert.equal(dispatch(w, j, "terminal-7", "work").code, 0);

    const { child, exited } = startAsk(["--job", j.dir, "--text", "Valid wait?", "--poll-ms", "80"], w.env);
    await waitForFile(path.join(j.dir, "questions", "q-1.json"));

    const answerPath = path.join(j.dir, "questions", "q-1.answer.json");
    fs.writeFileSync(answerPath, '{"id":"q-1","text":');
    await sleep(250);
    assert.equal(child.exitCode, null, "truncated JSON must not crash or resolve");
    assert.equal(readAnswer(answerPath, "q-1"), null);

    writeAtomicJson(answerPath, { id: "q-99", text: "wrong id", answeredBy: "leader", answeredAt: Date.now() });
    await sleep(250);
    assert.equal(child.exitCode, null, "mismatched id must be ignored");
    assert.equal(readAnswer(answerPath, "q-1"), null);

    const valid = { id: "q-1", text: "matched", answeredBy: "leader", answeredAt: Date.now() };
    writeAtomicJson(answerPath, valid);
    const res = await exited;
    assert.equal(res.code, EXIT.OK, res.stderr);
    assert.deepEqual(JSON.parse(res.stdout.trim()), valid);
  });

  test("exits 3 on --timeout-min elapsed and leaves question file on disk", { timeout: 30_000 }, async () => {
    const w = world();
    const j = initJob(w, "ask-timeout");
    assert.equal(dispatch(w, j, "terminal-7", "work").code, 0);

    const { exited } = startAsk(
      ["--job", j.dir, "--text", "Will anyone answer?", "--timeout-min", "0.02", "--poll-ms", "50"],
      w.env,
    );
    const res = await exited;
    assert.equal(res.code, EXIT.TIMEOUT, res.stderr);
    assert.match(res.stderr, /timeout:/i);

    const out = JSON.parse(res.stdout.trim());
    assert.equal(out.id, "q-1");
    assert.equal(out.timeout, true);
    assert.equal(out.timeoutMin, 0.02);
    assert.equal(fs.existsSync(path.join(j.dir, "questions", "q-1.json")), true);
  });

  test("infers round and worker context from job.json, env, overrides, and resolves relative job folder via LEADER_JOBS_ROOT", { timeout: 30_000 }, async () => {
    const w = world();
    const j = initJob(w, "ask-ctx");
    assert.equal(dispatch(w, j, "terminal-7", "work").code, 0);

    // 1. Unset ANTIFAN_TERMINAL_SESSION_ID -> infers from open round in job.json
    const envNoTerminal = { ...w.env };
    delete envNoTerminal.ANTIFAN_TERMINAL_SESSION_ID;
    assert.deepEqual(inferQuestionContext(j.job(), {}, envNoTerminal), { round: 1, worker: "terminal-7" });

    // 2. Two open rounds simultaneously -> picks round matching worker terminal
    const twoOpen = {
      rounds: [
        { n: 1, worker: { terminal: "terminal-7" }, settledAt: null, deadAt: null },
        { n: 2, worker: { terminal: "terminal-8" }, settledAt: null, deadAt: null },
      ],
    };
    assert.deepEqual(
      inferQuestionContext(twoOpen, {}, { ANTIFAN_TERMINAL_SESSION_ID: "terminal-7" }),
      { round: 1, worker: "terminal-7" },
    );
    assert.deepEqual(
      inferQuestionContext(twoOpen, {}, { ANTIFAN_TERMINAL_SESSION_ID: "terminal-8" }),
      { round: 2, worker: "terminal-8" },
    );

    // 3. Explicit --round and --worker overrides + --job <folderName> resolved via LEADER_JOBS_ROOT
    const folderName = path.basename(j.dir);
    assert.equal(path.resolve(resolveJobDir(folderName, w.env).dir), path.resolve(j.dir));

    const { exited } = startAsk(
      ["--job", folderName, "--text", "Override check", "--round", "3", "--worker", "custom-worker", "--poll-ms", "80"],
      envNoTerminal,
    );
    const q = await waitForFile(path.join(j.dir, "questions", "q-1.json"));
    assert.equal(q.round, 3);
    assert.equal(q.worker, "custom-worker");

    writeAtomicJson(path.join(j.dir, "questions", "q-1.answer.json"), {
      id: "q-1",
      text: "done",
      answeredBy: "leader",
      answeredAt: Date.now(),
    });
    const res = await exited;
    assert.equal(res.code, EXIT.OK, res.stderr);
  });

  test("returns exit 2 for usage/validation errors and bad job.json", () => {
    const w = world();
    const j = initJob(w, "ask-bad");

    const badCases = [
      [],
      ["--job", j.dir],
      ["--text", "hello"],
      ["--job", j.dir, "--text", "   "],
      ["--job", j.dir, "--text", "ok", "--option", "  "],
      ["--job", j.dir, "--text", "ok", "--timeout-min", "0"],
      ["--job", j.dir, "--text", "ok", "--timeout-min", "abc"],
      ["--job", j.dir, "--text", "ok", "--unknown", "1"],
      ["--job", path.join(TEMP, "does-not-exist-job"), "--text", "ok"],
    ];

    for (const args of badCases) {
      const r = runAskSync(args, w.env);
      assert.equal(r.status, EXIT.USAGE, `expected exit 2 for ${JSON.stringify(args)}, got ${r.status}: ${r.stderr}`);
      assert.match(r.stderr, /^error:/);
    }

    const wrongSchemaDir = path.join(w.root, "wrong-schema-job");
    fs.mkdirSync(wrongSchemaDir, { recursive: true });
    fs.writeFileSync(path.join(wrongSchemaDir, "job.json"), JSON.stringify({ schema: "other/99" }));
    const rSchema = runAskSync(["--job", wrongSchemaDir, "--text", "ok"], w.env);
    assert.equal(rSchema.status, EXIT.USAGE);
    assert.match(rSchema.stderr, /schema/);
  });

  test("--help prints usage and exits 0", () => {
    const r = runAskSync(["--help"], process.env);
    assert.equal(r.status, EXIT.OK, r.stderr);
    assert.match(r.stdout, /ask-leader\.mjs/);
    assert.match(r.stdout, /--timeout-min/);
  });

  test("worker template and reference doc exist with required guidance", () => {
    const tpl = fs.readFileSync(TEMPLATE_FILE, "utf8");
    for (const token of ["ask-leader.mjs", "{{JOB_DIR}}", "{{REPORT_PATH}}", "--timeout-min", "Exit 0", "Exit 3", "STATUS: NEEDS_INPUT"]) {
      assert.ok(tpl.includes(token), `template missing ${token}`);
    }

    const ref = fs.readFileSync(REFERENCE_FILE, "utf8");
    for (const token of ["ask-leader.mjs", "questions/q-<n>.json", "questions/q-<n>.answer.json", "scripts/leader/templates/ask-leader.md"]) {
      assert.ok(ref.includes(token), `reference doc missing ${token}`);
    }
  });
});
