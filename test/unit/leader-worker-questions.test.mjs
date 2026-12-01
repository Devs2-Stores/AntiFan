// leader-worker-questions.test.mjs - Leader-side mid-round questions: questions, reply, wait/wait-any event, and needs-me priority.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, describe, test } from "node:test";

import { buildBoard } from "../../scripts/leader/board.mjs";
import { applyQuestionsToBoard, EXIT_QUESTION } from "../../scripts/leader/worker-questions.mjs";
import { CLI, cleanup, cli, dispatch, initJob, settle, world, writeReport, writeRun } from "./leader-job-cli-helpers.mjs";

after(cleanup);

function writeQuestion(jobDir, id, body = {}) {
  const qDir = path.join(jobDir, "questions");
  fs.mkdirSync(qDir, { recursive: true });
  const data = {
    id,
    round: 1,
    worker: "terminal-7",
    text: `Question ${id}?`,
    askedAt: Date.now(),
    ...body,
  };
  const file = path.join(qDir, `${id}.json`);
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
  return { qDir, file, data };
}

function writeAnswerFile(jobDir, id, body = {}) {
  const qDir = path.join(jobDir, "questions");
  fs.mkdirSync(qDir, { recursive: true });
  const file = path.join(qDir, `${id}.answer.json`);
  fs.writeFileSync(file, `${JSON.stringify({ id, text: "answered", answeredBy: "leader", answeredAt: Date.now(), ...body }, null, 2)}\n`);
  return file;
}

function spawnCli(w, args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { env: w.env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => {
      const lines = stdout.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l));
      resolve({ code, lines, last: lines.at(-1), stdout, stderr });
    });
  });
}

describe("LJ questions", () => {
  test("returns empty list for legacy jobs without questions dir", () => {
    const w = world();
    const j = initJob(w, "legacy");
    const r = cli(w, ["questions", "--job", j.dir]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.last.cmd, "questions");
    assert.equal(r.last.count, 0);
    assert.deepEqual(r.last.questions, []);
  });

  test("lists unanswered questions sorted numerically within a job, skipping answered, temp, and malformed files", () => {
    const w = world();
    const j = initJob(w, "multi-q");
    writeQuestion(j.dir, "q-10", { text: "Tenth", askedAt: 300 });
    writeQuestion(j.dir, "q-2", { text: "Second", options: ["A", "B"], askedAt: 200 });
    writeQuestion(j.dir, "q-1", { text: "First", askedAt: 100 });
    writeAnswerFile(j.dir, "q-1");
    fs.writeFileSync(path.join(j.dir, "questions", ".q-3.json.tmp-123"), '{"id":"q-3"}');
    fs.writeFileSync(path.join(j.dir, "questions", "q-4.json"), "{broken json");
    fs.writeFileSync(path.join(j.dir, "questions", "q-5.json"), "[]");

    const r = cli(w, ["questions", "--job", j.dir]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.last.count, 2);
    assert.deepEqual(r.last.questions.map((q) => q.id), ["q-2", "q-10"]);
    assert.deepEqual(r.last.questions[0].options, ["A", "B"]);
  });

  test("aggregates across Leader jobs ordered by askedAt, ignores other Leaders and closed jobs unless --all", () => {
    const w = world();
    const jLater = initJob(w, "later-job");
    const jEarlier = initJob(w, "earlier-job");
    const jClosed = initJob(w, "closed-job");
    jClosed.patch((job) => {
      job.state = "closed";
    });
    const otherWorld = world({ LEADER_JOBS_ROOT: w.jobs, ANTIFAN_TERMINAL_SESSION_ID: "terminal-99" });
    const jOther = initJob(otherWorld, "foreign-job");

    writeQuestion(jLater.dir, "q-1", { text: "Ask later", askedAt: 2000 });
    writeQuestion(jEarlier.dir, "q-1", { text: "Ask earlier", askedAt: 1000 });
    writeQuestion(jClosed.dir, "q-1", { text: "Ask closed", askedAt: 500 });
    writeQuestion(jOther.dir, "q-1", { text: "Ask foreign", askedAt: 100 });

    const r = cli(w, ["questions", "--leader", "terminal-1"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.last.leader, "terminal-1");
    assert.deepEqual(r.last.questions.map((q) => q.job), [path.basename(jEarlier.dir), path.basename(jLater.dir)]);

    const byEnv = cli(w, ["questions"]);
    assert.equal(byEnv.code, 0, byEnv.stderr);
    assert.deepEqual(byEnv.last.questions.map((q) => q.job), [path.basename(jEarlier.dir), path.basename(jLater.dir)]);

    const withClosed = cli(w, ["questions", "--all"]);
    assert.equal(withClosed.code, 0, withClosed.stderr);
    assert.deepEqual(
      withClosed.last.questions.map((q) => q.job),
      [path.basename(jClosed.dir), path.basename(jEarlier.dir), path.basename(jLater.dir)],
    );

    const noLeader = cli(w, ["questions"], { ANTIFAN_TERMINAL_SESSION_ID: "" });
    assert.equal(noLeader.code, 2);
  });
});

describe("LJ reply", () => {
  test("writes atomic answer JSON, validates choice, and rejects replying twice without overwriting", () => {
    const w = world();
    const j = initJob(w, "reply-opts");
    const jobBefore = fs.readFileSync(path.join(j.dir, "job.json"), "utf8");
    writeQuestion(j.dir, "q-1", { round: 1, worker: "terminal-7", text: "Pick branch?", options: ["Way A", "Way B"] });
    writeQuestion(j.dir, "q-2", { round: 1, worker: "terminal-7", text: "Free text?" });

    const badChoice = cli(w, ["reply", "--job", j.dir, "--id", "q-1", "--text", "pick", "--choice", "Way Z"]);
    assert.equal(badChoice.code, 4);
    assert.match(badChoice.stderr, /not one of the options/);
    assert.equal(fs.existsSync(path.join(j.dir, "questions", "q-1.answer.json")), false);

    const choiceOnFree = cli(w, ["reply", "--job", j.dir, "--id", "q-2", "--text", "free", "--choice", "Way A"]);
    assert.equal(choiceOnFree.code, 4);
    assert.match(choiceOnFree.stderr, /lists no options/);
    assert.equal(fs.existsSync(path.join(j.dir, "questions", "q-2.answer.json")), false);

    const ok1 = cli(w, ["reply", "--job", j.dir, "--id", "q-1", "--text", "Go with B", "--choice", "Way B"]);
    assert.equal(ok1.code, 0, ok1.stderr);
    assert.equal(ok1.last.cmd, "reply");
    assert.equal(ok1.last.answer.id, "q-1");
    assert.equal(ok1.last.answer.choice, "Way B");
    assert.equal(ok1.last.answer.answeredBy, "leader");
    assert.equal(typeof ok1.last.answer.answeredAt, "number");

    const answerFile = path.join(j.dir, "questions", "q-1.answer.json");
    const savedRaw = fs.readFileSync(answerFile, "utf8");
    const saved = JSON.parse(savedRaw);
    assert.deepEqual(saved, ok1.last.answer);
    const qFiles = fs.readdirSync(path.join(j.dir, "questions"));
    assert.equal(qFiles.some((f) => f.includes(".tmp-")), false, "no lingering temp files");
    assert.equal(fs.readFileSync(path.join(j.dir, "job.json"), "utf8"), jobBefore, "ordinary reply adds no fields to job.json");

    const twice = cli(w, ["reply", "--job", j.dir, "--id", "q-1", "--text", "Overwrite attempt", "--choice", "Way A"]);
    assert.equal(twice.code, 4);
    assert.match(twice.stderr, /already answered|cannot reply twice/);
    assert.match(twice.stderr, /next:/);
    assert.equal(fs.readFileSync(answerFile, "utf8"), savedRaw, "first answer must remain intact");

    const ok2 = cli(w, ["reply", "--job", j.dir, "--id", "q-2", "--text", "Just proceed"]);
    assert.equal(ok2.code, 0, ok2.stderr);
    const saved2 = JSON.parse(fs.readFileSync(path.join(j.dir, "questions", "q-2.answer.json"), "utf8"));
    assert.equal("choice" in saved2, false, "choice omitted when not passed");
  });

  test("enforces CLI approval with --owner-quote, sets answeredBy, and validates usage/closed errors", () => {
    const w = world();
    const j = initJob(w, "reply-cli");
    writeQuestion(j.dir, "q-1", { text: "Can I list themes?" });
    writeQuestion(j.dir, "q-2", { text: "Owner preference?" });

    const refusedCli = cli(w, ["reply", "--job", j.dir, "--id", "q-1", "--text", "Run hrv theme list now"]);
    assert.equal(refusedCli.code, 4);
    assert.match(refusedCli.stderr, /AGENTS\.md section 8/);

    const okCli = cli(w, ["reply", "--job", j.dir, "--id", "q-1", "--text", "Run hrv theme list now", "--owner-quote", "Tai said run hrv theme list"]);
    assert.equal(okCli.code, 0, okCli.stderr);
    assert.equal(okCli.last.answer.answeredBy, "owner");
    assert.equal(j.job().approvals.length, 1);
    assert.equal(j.job().approvals[0].via, "reply");
    assert.equal(j.job().approvals[0].questionId, "q-1");

    const ownerQuoted = cli(w, ["reply", "--job", j.dir, "--id", "q-2", "--text", "Use color blue", "--owner-quote", "Tai chose blue"]);
    assert.equal(ownerQuoted.code, 0, ownerQuoted.stderr);
    assert.equal(ownerQuoted.last.answer.answeredBy, "owner");

    assert.equal(cli(w, ["reply", "--job", j.dir, "--id", "../bad", "--text", "hi"]).code, 2);
    assert.equal(cli(w, ["reply", "--job", j.dir, "--id", "q-999", "--text", "hi"]).code, 2);
    assert.equal(cli(w, ["reply", "--job", j.dir, "--id", "q-1", "--text", "   "]).code, 2);
    assert.equal(cli(w, ["reply", "--job", j.dir, "--id", "q-1", "--text", "hi", "--answered-by", "bot"]).code, 2);

    j.patch((job) => {
      job.state = "closed";
    });
    writeQuestion(j.dir, "q-3", { text: "Too late?" });
    assert.equal(cli(w, ["reply", "--job", j.dir, "--id", "q-3", "--text", "no"]).code, 4);
  });
});

describe("LJ wait and wait-any question event", () => {
  test("wait returns exit 10 immediately on existing question, does not false-stall, and resumes to settle after reply", () => {
    const w = world();
    const j = initJob(w, "wait-existing");
    writeRun(w, "terminal-7", { state: "idle", runSeq: 0, lastEventAt: 1 });
    assert.equal(dispatch(w, j, "terminal-7").code, 0);
    // Worker ran past stall threshold while waiting on an unanswered question.
    const oldAt = Date.now() - 20 * 60_000;
    writeRun(w, "terminal-7", { state: "running", runSeq: 1, ompSessionId: "omp-new", pid: process.pid, lastEventAt: oldAt });
    writeQuestion(j.dir, "q-1", { text: "Need decision", options: ["Yes", "No"] });

    const r = cli(w, ["wait", "--job", j.dir, "--stall-min", "5", "--poll-ms", "20", "--timeout-min", "0.05"]);
    assert.equal(r.code, EXIT_QUESTION, r.stdout + r.stderr);
    assert.equal(r.last.cmd, "wait");
    assert.equal(r.last.event, "question");
    assert.equal(r.last.id, "q-1");
    assert.equal(r.last.pendingCount, 1);
    assert.equal(r.last.question.id, "q-1");
    assert.equal(j.job().state, "dispatched");
    assert.equal(j.job().rounds[0].settledAt, null);

    assert.equal(cli(w, ["reply", "--job", j.dir, "--id", "q-1", "--text", "Proceed", "--choice", "Yes"]).code, 0);
    writeRun(w, "terminal-7", { state: "idle", runSeq: 1, ompSessionId: "omp-new", pid: process.pid, lastEventAt: Date.now() + 60_000 });
    const settled = cli(w, ["wait", "--job", j.dir, "--poll-ms", "20", "--timeout-min", "0.05"]);
    assert.equal(settled.code, 0, settled.stderr);
    assert.equal(settled.last.event, "all-settled");
  });

  test("wait wakes quickly via fs.watch when q-1.json appears after wait starts (OMP and Agy)", async () => {
    const w = world();
    const jOmp = initJob(w, "watch-omp");
    writeRun(w, "terminal-7", { state: "idle", runSeq: 0, lastEventAt: 1 });
    assert.equal(dispatch(w, jOmp, "terminal-7").code, 0);
    writeRun(w, "terminal-7", { state: "running", runSeq: 1, ompSessionId: "omp-new", pid: process.pid, lastEventAt: Date.now() + 5000 });

    const startedOmp = Date.now();
    const waiterOmp = spawnCli(w, ["wait", "--job", jOmp.dir, "--poll-ms", "15000", "--timeout-min", "0.5"]);
    await new Promise((r) => setTimeout(r, 250));
    writeQuestion(jOmp.dir, "q-1", { worker: "terminal-7", text: "Async OMP ask" });
    const ompRes = await waiterOmp;
    assert.equal(ompRes.code, EXIT_QUESTION, ompRes.stdout + ompRes.stderr);
    assert.equal(ompRes.last.event, "question");
    assert.ok(Date.now() - startedOmp < 5_000, `OMP wait took ${Date.now() - startedOmp} ms instead of waking on question creation`);

    const jAgy = initJob(w, "watch-agy");
    const agyPrompt = path.join(w.root, "agy-prompt.md");
    fs.writeFileSync(agyPrompt, "Việc. issue 1 host Taiz shop s.example.\nGhi report vào {{REPORT_PATH}}\n");
    assert.equal(cli(w, ["dispatch", "--job", jAgy.dir, "--worker", "terminal-agy", "--cli", "agy", "--tier", "standard", "--prompt", agyPrompt]).code, 0);

    const startedAgy = Date.now();
    const waiterAgy = spawnCli(w, ["wait", "--job", jAgy.dir, "--poll-ms", "15000", "--timeout-min", "0.5"]);
    await new Promise((r) => setTimeout(r, 250));
    writeQuestion(jAgy.dir, "q-1", { worker: "terminal-agy", text: "Async Agy ask" });
    const agyRes = await waiterAgy;
    assert.equal(agyRes.code, EXIT_QUESTION, agyRes.stdout + agyRes.stderr);
    assert.equal(agyRes.last.event, "question");
    assert.ok(Date.now() - startedAgy < 5_000, `Agy wait took ${Date.now() - startedAgy} ms instead of waking on question creation`);
  });

  test("wait-any surfaces question event (exit 10) first across dispatched jobs", async () => {
    const w = world();
    const slow = initJob(w, "slow-job");
    const asking = initJob(w, "asking-job");
    assert.equal(dispatch(w, slow, "terminal-7").code, 0);
    assert.equal(dispatch(w, asking, "terminal-8").code, 0);
    writeRun(w, "terminal-7", { state: "running", runSeq: 1, ompSessionId: "omp-a", pid: process.pid, lastEventAt: Date.now() + 5000 });
    writeRun(w, "terminal-8", { state: "running", runSeq: 1, ompSessionId: "omp-b", pid: process.pid, lastEventAt: Date.now() + 5000 });

    const waiter = spawnCli(w, ["wait-any", "--poll-ms", "200", "--timeout-min", "0.5"]);
    await new Promise((r) => setTimeout(r, 300));
    writeQuestion(asking.dir, "q-1", { worker: "terminal-8", text: "Which color?" });
    const r = await waiter;
    assert.equal(r.code, EXIT_QUESTION, r.stdout + r.stderr);
    const waitEv = r.lines.find((l) => l.cmd === "wait");
    assert.equal(waitEv?.event, "question");
    const first = r.lines.find((l) => l.cmd === "wait-any");
    assert.equal(first.event, "first");
    assert.equal(first.exit, EXIT_QUESTION);
    assert.equal(first.firstEvent, "question");
    assert.equal(first.job, path.basename(asking.dir));
    assert.equal(first.question.id, "q-1");
    assert.equal(first.stillWatching, 1);
  });
});

describe("LJ needs-me and help", () => {
  test("needs-me puts waiting questions first (ahead of needs_input and dead), stays read-only, caps at 40 lines, and clears after reply", () => {
    const w = world();
    const askingRound = initJob(w, "needs-input-round");
    askingRound.patch((job) => {
      job.state = "needs_input";
    });
    const dead = initJob(w, "dead-job");
    dead.patch((job) => {
      job.state = "worker_dead";
      job.rounds.push({ n: 1, kind: "work", worker: { terminal: "terminal-7" }, deadAt: Date.now(), deadWhy: "pid gone", report: null, verification: {} });
    });
    const activeAsk = initJob(w, "midround-ask");
    writeRun(w, "terminal-8", { state: "idle", runSeq: 0, lastEventAt: 1 });
    assert.equal(dispatch(w, activeAsk, "terminal-8").code, 0);
    writeRun(w, "terminal-8", { state: "running", runSeq: 1, ompSessionId: "omp-8", pid: process.pid, lastEventAt: Date.now() });
    writeQuestion(activeAsk.dir, "q-1", { worker: "terminal-8", text: "Confirm selector?", options: [".header", ".nav"] });

    const snapBefore = fs.readdirSync(w.jobs, { recursive: true }).sort().join("|");
    const r = cli(w, ["needs-me"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.last.rows[0].job, path.basename(activeAsk.dir));
    assert.equal(r.last.rows[0].needsMe, true);
    assert.equal(r.last.needsMe[0], path.basename(activeAsk.dir));
    assert.equal(r.last.questions.length, 1);
    assert.equal(r.last.questions[0].id, "q-1");

    const txt = cli(w, ["needs-me", "--text"]);
    assert.equal(txt.code, 0, txt.stderr);
    const lines = txt.stdout.trimEnd().split("\n");
    assert.match(lines[0], /1 question waiting/);
    assert.match(lines[1], /^\? .*midround-ask q-1/);
    assert.ok(txt.stdout.indexOf(path.basename(activeAsk.dir)) < txt.stdout.indexOf(path.basename(askingRound.dir)));
    assert.equal(fs.readdirSync(w.jobs, { recursive: true }).sort().join("|"), snapBefore, "needs-me must stay read-only");

    // Reply removes question from needs-me and restores normal order (needs_input first).
    assert.equal(cli(w, ["reply", "--job", activeAsk.dir, "--id", "q-1", "--text", "ok"]).code, 0);
    const afterReply = cli(w, ["needs-me"]);
    assert.equal(afterReply.last.questions.length, 0);
    assert.equal(afterReply.last.rows[0].job, path.basename(askingRound.dir));

    // 40-line cap even with many questions and jobs (uses a separate root so disk setup is instant).
    const wCap = world();
    const askCapDir = path.join(wCap.jobs, "260101-0000-ask");
    fs.mkdirSync(askCapDir, { recursive: true });
    fs.writeFileSync(path.join(askCapDir, "job.json"), JSON.stringify({ schema: "leader-job/1", job: "260101-0000-ask", createdAt: 1, updatedAt: 1, leader: { terminal: "terminal-1" }, state: "dispatched", rounds: [{ n: 1, kind: "work", worker: { terminal: "w-1" } }] }));
    for (let i = 1; i <= 30; i++) writeQuestion(askCapDir, `q-${i}`, { askedAt: 1000 + i, text: `Extra question ${i}` });
    for (let i = 1; i <= 40; i++) {
      const d = path.join(wCap.jobs, `260101-0001-j${String(i).padStart(2, "0")}`);
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, "job.json"), JSON.stringify({ schema: "leader-job/1", job: path.basename(d), createdAt: 1, updatedAt: 1, leader: { terminal: "terminal-1" }, state: "open", rounds: [] }));
    }
    const bigBoard = buildBoard({ jobsRoot: wCap.jobs, runsDir: wCap.runs, leader: "terminal-1" });
    const enriched = applyQuestionsToBoard(bigBoard, { jobsRoot: wCap.jobs, leader: "terminal-1" });
    assert.ok(enriched.text.split("\n").length <= 40, `got ${enriched.text.split("\n").length} lines`);
    assert.equal(enriched.questions.length, 30);
  });

  test("--help documents questions, reply, wait question event, and exit 10", () => {
    const w = world();
    const h = cli(w, ["--help"]);
    assert.equal(h.code, 0);
    assert.match(h.stdout, /\bquestions\b/);
    assert.match(h.stdout, /\breply\b/);
    assert.match(h.stdout, /event "question"/);
    assert.match(h.stdout, /\b10 a worker posted an unanswered mid-round question\b/);
  });
});
