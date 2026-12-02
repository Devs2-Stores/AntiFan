// headless-dispatch.test.mjs - verifies `--headless` ACP worker dispatch, status/next/wait/board liveness,
// validate-report, close-worker stop signal, LJ close auto-stop, and answer refusal.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, test } from "node:test";

import { buildBoard } from "../../scripts/leader/board.mjs";
import { pidAlive } from "../../scripts/leader/worker-liveness.mjs";
import { CLI, REPO, cleanup, cli, initJob, world, writeReport } from "./leader-job-cli-helpers.mjs";

const WORKER_STATUS = path.join(REPO, "scripts", "leader", "worker-status.mjs");
const WAIT_WORKERS = path.join(REPO, "scripts", "leader", "wait-workers.mjs");
const CLOSE_WORKER = path.join(REPO, "scripts", "leader", "close-worker.mjs");

const TEST_TEMP = fs.mkdtempSync(path.join(os.tmpdir(), "headless-dispatch-"));
const FAKE_SCRIPT = path.join(TEST_TEMP, "fake-acp-worker.mjs");
const SPAWNED_PIDS = new Set();

function trackPid(pid) {
  if (Number.isInteger(pid) && pid > 0) SPAWNED_PIDS.add(pid);
  return pid;
}

function killPid(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // already exited
  }
}

after(() => {
  for (const pid of SPAWNED_PIDS) killPid(pid);
  cleanup();
  fs.rmSync(TEST_TEMP, { recursive: true, force: true });
});

// Fixture script implementing the shared s-acp-client <-> s-acp-dispatch contract.
fs.writeFileSync(
  FAKE_SCRIPT,
  `import * as fs from "node:fs";
import * as path from "node:path";

function parseArgs(argv) {
  const out = { cli: null, cwd: null, promptFile: null, runDir: null, model: null, effort: null, env: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--cli") out.cli = argv[++i];
    else if (a === "--cwd") out.cwd = argv[++i];
    else if (a === "--prompt-file") out.promptFile = argv[++i];
    else if (a === "--run-dir") out.runDir = argv[++i];
    else if (a === "--model") out.model = argv[++i];
    else if (a === "--effort") out.effort = argv[++i];
    else if (a === "--env") out.env.push(argv[++i]);
  }
  return out;
}

function writeAtomic(file, obj) {
  const tmp = file + ".tmp-" + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\\n");
  fs.renameSync(tmp, file);
}

const args = parseArgs(process.argv.slice(2));
const mode = process.env.FAKE_ACP_MODE || "done-with-report";
const delayMs = Number(process.env.FAKE_ACP_DELAY_MS || "60");
const now0 = Date.now();

fs.mkdirSync(args.runDir, { recursive: true });
fs.writeFileSync(
  path.join(args.runDir, "invoked.json"),
  JSON.stringify({
    args,
    cwd: process.cwd(),
    hasTerminalEnv: Object.hasOwn(process.env, "ANTIFAN_TERMINAL_SESSION_ID"),
    hasAffinityEnv: Object.hasOwn(process.env, "ANTIFAN_TERMINAL_AFFINITY_SESSION_ID"),
  }, null, 2),
);

const stateFile = path.join(args.runDir, "acp-worker.json");
const transcriptFile = path.join(args.runDir, "transcript.jsonl");
const stopFile = path.join(args.runDir, "stop");

const state = {
  pid: process.pid,
  agentPid: process.pid + 100000,
  cli: args.cli,
  state: "starting",
  startedAt: now0,
  updatedAt: now0,
  sessionId: "acp-sess-1",
};
writeAtomic(stateFile, state);

const appendTranscript = (update) => {
  fs.appendFileSync(transcriptFile, JSON.stringify({ at: Date.now(), update }) + "\\n");
};

const writeJobReport = (statusOverride) => {
  const jobFile = path.join(path.dirname(args.runDir), "job.json");
  const promptText = fs.readFileSync(args.promptFile, "utf8");
  const m = /([A-Za-z]:[/\\\\][^\\s\`"'()]+\\.report\\.md)/.exec(promptText);
  let reportPath = m ? m[1] : null;
  let meta = { job: "job", slug: "job", round: 1, guard: { issueId: "1", host: "Taiz", shop: "s.example", sheetId: "" } };
  if (fs.existsSync(jobFile)) {
    const job = JSON.parse(fs.readFileSync(jobFile, "utf8"));
    const r = job.rounds.find((x) => x.promptPath && path.resolve(x.promptPath) === path.resolve(args.promptFile)) || job.rounds.at(-1);
    if (r?.reportPath) reportPath = r.reportPath;
    meta = {
      job: job.job,
      slug: job.slug,
      round: r?.n ?? 1,
      guard: { issueId: job.subject.issueId, host: job.subject.host, shop: job.subject.shop, sheetId: job.subject.sheetId },
    };
  }
  if (!reportPath) return;
  const st = statusOverride || "DONE";
  const body = {
    schema: "leader-report/1",
    status: st,
    job: meta.job,
    key: meta.slug,
    round: meta.round,
    guard: meta.guard,
    summary: "headless ok",
    dashboard: { commentsAdded: 0, stageBefore: "Feedback", stageAfter: "Feedback" },
    notChecked: [],
    ...(st === "NEEDS_INPUT" ? { needsInput: { question: "Pick one?", options: ["A", "B"] } } : {}),
  };
  fs.writeFileSync(reportPath, "STATUS: " + st + "\\n\\nheadless report\\n\\n\`\`\`json\\n" + JSON.stringify(body, null, 2) + "\\n\`\`\`\\n");
};

setTimeout(() => {
  state.state = "running";
  state.updatedAt = Date.now();
  writeAtomic(stateFile, state);
  appendTranscript({ sessionUpdate: "tool_call", toolCallId: "tc-1", title: "read", status: "completed" });
  appendTranscript({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working" } });

  if (mode === "crash") {
    process.exit(1);
  }
  if (mode === "stay-running") {
    const started = Date.now();
    const timer = setInterval(() => {
      if (fs.existsSync(stopFile)) {
        clearInterval(timer);
        const t = Date.now();
        state.state = "stopped";
        state.updatedAt = t;
        state.endedAt = t;
        state.stopReason = "cancelled";
        writeAtomic(stateFile, state);
        process.exit(0);
      }
      if (Date.now() - started > 30_000) {
        clearInterval(timer);
        process.exit(0);
      }
    }, 30);
    return;
  }
  if (mode === "ignore-stop") {
    setTimeout(() => process.exit(0), 30_000);
    return;
  }

  setTimeout(() => {
    const t = Date.now();
    if (mode === "fail") {
      state.state = "failed";
      state.updatedAt = t;
      state.endedAt = t;
      state.error = "simulated acp failure";
      writeAtomic(stateFile, state);
      process.exit(1);
    }
    if (mode === "done-with-report") writeJobReport();
    if (mode === "needs-input-report") writeJobReport("NEEDS_INPUT");
    state.state = "done";
    state.updatedAt = Date.now();
    state.endedAt = Date.now();
    state.stopReason = "end_turn";
    writeAtomic(stateFile, state);
    process.exit(0);
  }, delayMs);
}, 25);
`,
);

function headlessWorld(extraEnv = {}) {
  const w = world({
    LEADER_ACP_WORKER_SCRIPT: FAKE_SCRIPT,
    AGY_SETTINGS_PATH: path.join(TEST_TEMP, `agy-${Date.now()}-${Math.random().toString(16).slice(2)}.json`),
    ...extraEnv,
  });
  return w;
}

function runScript(script, args, env) {
  const r = spawnSync(process.execPath, [script, ...args], { encoding: "utf8", env });
  const lines = r.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.startsWith("{"))
    .map((l) => JSON.parse(l));
  return { code: r.status, lines, last: lines.at(-1), stdout: r.stdout, stderr: r.stderr };
}

function makePrompt(w, j, label = "work") {
  const n = j.job().rounds.length + 1;
  const file = path.join(w.root, `prompt-${path.basename(j.dir)}-${n}-${label}.md`);
  fs.writeFileSync(file, `Việc ${label} vòng ${n}. issue ${j.job().subject.issueId} host Taiz shop s.example.\nGhi report vào {{REPORT_PATH}}\n`);
  return file;
}

async function waitForFile(file, predicate = () => true, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(file)) {
      try {
        const val = JSON.parse(fs.readFileSync(file, "utf8"));
        if (predicate(val)) return val;
      } catch {
        // retry while atomic write completes
      }
    }
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`timed out waiting for ${file}`);
}

describe("leader headless ACP dispatch", () => {
  test("dispatch --headless spawns detached acp-worker (omp & agy), strips terminal env, and refuses close/review/followup-mode", async () => {
    const w = headlessWorld({ FAKE_ACP_MODE: "done-with-report", FAKE_ACP_DELAY_MS: "20" });
    const j = initJob(w, "hl-contract");
    const cwdDir = path.join(w.root, "project-dir");
    fs.mkdirSync(cwdDir, { recursive: true });
    const prompt1 = makePrompt(w, j, "r1");

    // Refused kinds and --mode followup
    const badKind = cli(w, ["dispatch", "--job", j.dir, "--headless", "--kind", "close", "--prompt", prompt1]);
    assert.equal(badKind.code, 2);
    assert.match(badKind.stderr, /only supports --kind work or followup/);
    const badReview = cli(w, ["dispatch", "--job", j.dir, "--headless", "--kind", "review", "--prompt", prompt1]);
    assert.equal(badReview.code, 2);

    const badMode = cli(w, ["dispatch", "--job", j.dir, "--headless", "--mode", "followup", "--tier", "mechanical", "--prompt", prompt1]);
    assert.equal(badMode.code, 2);
    assert.match(badMode.stderr, /cannot use --mode followup/);

    // Explicit --cli omp requires --reason because agy is the default worker CLI
    const ompNoReason = cli(w, ["dispatch", "--job", j.dir, "--headless", "--cli", "omp", "--tier", "mechanical", "--cwd", cwdDir, "--prompt", prompt1]);
    assert.equal(ompNoReason.code, 2);
    assert.match(ompNoReason.stderr, /--cli omp requires --reason/);

    // OMP headless dispatch without --worker (defaults to headless-r1)
    const d1 = cli(w, ["dispatch", "--job", j.dir, "--headless", "--cli", "omp", "--reason", "test headless omp dispatch", "--tier", "mechanical", "--cwd", cwdDir, "--prompt", prompt1]);
    assert.equal(d1.code, 0, d1.stderr);
    assert.equal(d1.last.worker, "headless-r1");
    assert.equal(d1.last.cli, "omp");
    assert.equal(d1.last.mode, "fresh");
    assert.equal("input" in d1.last, false);
    assert.equal(d1.last.headless.runDir, path.join(j.dir, "r1").replace(/\\/g, "/"));
    trackPid(d1.last.headless.pid);

    const round1 = j.job().rounds[0];
    assert.deepEqual(round1.headless, d1.last.headless);
    const inv1 = await waitForFile(path.join(round1.headless.runDir, "invoked.json"));
    assert.equal(inv1.hasTerminalEnv, false, "ANTIFAN_TERMINAL_SESSION_ID must be stripped");
    assert.equal(inv1.hasAffinityEnv, false);
    assert.equal(inv1.args.cli, "omp");
    assert.equal(inv1.args.model, "anthropic/claude-haiku-5-5");
    assert.equal(inv1.args.effort, "low");
    assert.equal(path.resolve(inv1.args.cwd), path.resolve(cwdDir));
    assert.equal(path.resolve(inv1.args.promptFile), path.resolve(prompt1));
    assert.equal(path.resolve(inv1.args.runDir), path.resolve(round1.headless.runDir));
    assert.ok(inv1.args.env.includes("ANTIFAN_HEADLESS_WORKER=headless-r1"));

    // Wait and validate round 1
    const w1 = cli(w, ["wait", "--job", j.dir, "--poll-ms", "30", "--timeout-min", "0.1"]);
    assert.equal(w1.code, 0, w1.stderr);
    assert.equal(j.job().state, "settled");
    const v1 = cli(w, ["validate-report", "--job", j.dir]);
    assert.equal(v1.code, 0, v1.stderr);
    assert.equal(v1.last.valid, true);

    // Follow-up headless with --cli agy (always fresh mode, no launch-rN.ps1, no registry needed)
    const prompt2 = makePrompt(w, j, "r2");
    const d2 = cli(
      w,
      ["dispatch", "--job", j.dir, "--headless", "--cli", "agy", "--kind", "followup", "--model", "gemini-4-neon-high", "--prompt", prompt2],
      { LEADER_AGY_BIN: FAKE_SCRIPT },
    );
    assert.equal(d2.code, 0, d2.stderr);
    assert.equal(d2.last.cli, "agy");
    assert.equal(d2.last.mode, "fresh");
    assert.equal(d2.last.worker, "headless-r2");
    assert.equal("launcherPath" in d2.last, false);
    trackPid(d2.last.headless.pid);

    const round2 = j.job().rounds[1];
    const inv2 = await waitForFile(path.join(round2.headless.runDir, "invoked.json"));
    assert.equal(inv2.args.cli, "agy");
    assert.equal(inv2.args.model, "gemini-4-neon-high");
    assert.equal(inv2.args.effort, null);
    assert.ok(inv2.args.env.includes("AGY_CLI_DISABLE_AUTO_UPDATE=true"));

    const w2 = cli(w, ["wait", "--job", j.dir, "--poll-ms", "30", "--timeout-min", "0.1"]);
    assert.equal(w2.code, 0, w2.stderr);
    const v2 = cli(w, ["validate-report", "--job", j.dir]);
    assert.equal(v2.code, 0, v2.stderr);
  });

  test("running state reports correctly across status, next, needs-me, worker-status, and wait-workers; done settles", async () => {
    const w = headlessWorld({ FAKE_ACP_MODE: "stay-running" });
    const j = initJob(w, "hl-running");
    const prompt = makePrompt(w, j, "run");
    const d = cli(w, ["dispatch", "--job", j.dir, "--headless", "--tier", "standard", "--prompt", prompt]);
    assert.equal(d.code, 0, d.stderr);
    const pid = trackPid(d.last.headless.pid);
    const runDir = d.last.headless.runDir;

    try {
      await waitForFile(path.join(runDir, "acp-worker.json"), (s) => s.state === "running");

      const st = cli(w, ["status", "--job", j.dir]);
      assert.equal(st.code, 0, st.stderr);
      assert.equal(st.lines[0].state, "dispatched");
      assert.equal(st.lines[0].headless, true);
      assert.equal(st.lines[0].runState, "running");
      assert.equal(st.lines[0].workerAlive, true);
      assert.equal(st.lines[0].lastTool, "read");
      assert.equal(st.lines[0].liveWorkers.length, 1);
      assert.equal(st.lines[0].liveWorkers[0].headless, true);

      const nx = cli(w, ["next", "--job", j.dir]);
      assert.equal(nx.code, 0, nx.stderr);
      assert.match(nx.last.blocking, /headless omp/);
      assert.deepEqual(nx.last.lastRound.headless, d.last.headless);

      const nm = cli(w, ["needs-me"]);
      assert.equal(nm.code, 0, nm.stderr);
      const row = nm.last.rows.find((r) => r.job === j.job().job);
      assert.equal(row.headless, true);
      assert.equal(row.runState, "running");
      assert.equal(row.needsMe, false);

      // worker-status via --run-dir and via --job
      const ws1 = runScript(WORKER_STATUS, ["--run-dir", runDir, "--report", d.last.reportPath], w.env);
      assert.equal(ws1.code, 0, ws1.stderr);
      assert.equal(ws1.last.headless, true);
      assert.equal(ws1.last.state, "running");
      assert.equal(ws1.last.alive, true);
      assert.equal(ws1.last.dead, false);
      assert.equal(ws1.last.toolCalls.length, 1);
      assert.equal(ws1.last.toolCalls[0].tool, "read");

      const ws2 = runScript(WORKER_STATUS, ["--job", j.dir], w.env);
      assert.equal(ws2.code, 0, ws2.stderr);
      assert.equal(ws2.last.state, "running");
      assert.equal(ws2.last.pid, pid);

      // wait-workers --headless times out with 3 while running
      const ww = runScript(WAIT_WORKERS, ["--headless", `${runDir},${d.last.dispatchedAt},${d.last.reportPath}`, "--poll-ms", "30", "--timeout-min", "0.003"], w.env);
      assert.equal(ww.code, 3, ww.stderr);
      assert.equal(ww.last.settled, false);
      assert.equal(ww.last.dead, false);
      assert.equal(ww.last.state, "running");

      // validate-report while running refuses with unsettled headless message
      const vr = cli(w, ["validate-report", "--job", j.dir]);
      assert.equal(vr.code, 1);
      assert.match(vr.stderr, /headless worker is running/);
    } finally {
      // Stop cleanly via close-worker --headless
      const cw = runScript(CLOSE_WORKER, ["--headless", runDir, "--settle-sec", "5"], w.env);
      assert.equal(cw.code, 0, cw.stderr);
      assert.equal(cw.last.closed, 1);
      assert.equal(cw.lines[0].result, "stopped");
      assert.equal(cw.lines[0].state, "stopped");
    }
  });

  test("done without report -> worker_dead across wait, status, board, worker-status, and wait-workers", async () => {
    const w = headlessWorld({ FAKE_ACP_MODE: "done-no-report", FAKE_ACP_DELAY_MS: "15" });
    const j = initJob(w, "hl-norep");
    const d = cli(w, ["dispatch", "--job", j.dir, "--headless", "--tier", "mechanical", "--prompt", makePrompt(w, j, "nr")]);
    assert.equal(d.code, 0, d.stderr);
    trackPid(d.last.headless.pid);
    const runDir = d.last.headless.runDir;

    await waitForFile(path.join(runDir, "acp-worker.json"), (s) => s.state === "done");

    const ws = runScript(WORKER_STATUS, ["--job", j.dir], w.env);
    assert.equal(ws.code, 0, ws.stderr);
    assert.equal(ws.last.dead, true);
    assert.match(ws.last.why, /without writing report/);

    const ww = runScript(WAIT_WORKERS, ["--headless", `${runDir},${d.last.dispatchedAt},${d.last.reportPath}`, "--poll-ms", "30", "--timeout-min", "0.05"], w.env);
    assert.equal(ww.code, 4, ww.stderr);
    assert.equal(ww.last.dead, true);

    const brd = buildBoard({ jobsRoot: w.jobs, runsDir: w.runs, leader: "terminal-1" });
    assert.equal(brd.rows[0].needsMe, true);
    assert.match(brd.rows[0].blocking, /FAILED\/DIED/);

    const wt = cli(w, ["wait", "--job", j.dir, "--poll-ms", "20", "--timeout-min", "0.05"]);
    assert.equal(wt.code, 6, wt.stderr);
    assert.equal(wt.last.event, "worker-dead");
    assert.equal(j.job().state, "worker_dead");
  });

  test("failed state and unexpected process crash -> worker_dead", async () => {
    // 1. Explicit state: "failed"
    const w1 = headlessWorld({ FAKE_ACP_MODE: "fail", FAKE_ACP_DELAY_MS: "15" });
    const j1 = initJob(w1, "hl-fail");
    const d1 = cli(w1, ["dispatch", "--job", j1.dir, "--headless", "--tier", "mechanical", "--prompt", makePrompt(w1, j1, "fail")]);
    assert.equal(d1.code, 0, d1.stderr);
    trackPid(d1.last.headless.pid);

    const wt1 = cli(w1, ["wait", "--job", j1.dir, "--poll-ms", "20", "--timeout-min", "0.1"]);
    assert.equal(wt1.code, 6, wt1.stderr);
    assert.equal(wt1.last.event, "worker-dead");
    assert.match(wt1.last.why, /simulated acp failure/);
    assert.equal(j1.job().state, "worker_dead");

    // 2. Process crash while state stayed "running"
    const w2 = headlessWorld({ FAKE_ACP_MODE: "crash" });
    const j2 = initJob(w2, "hl-crash");
    const d2 = cli(w2, ["dispatch", "--job", j2.dir, "--headless", "--tier", "mechanical", "--prompt", makePrompt(w2, j2, "crash")]);
    assert.equal(d2.code, 0, d2.stderr);
    const crashPid = trackPid(d2.last.headless.pid);

    // Wait for process exit
    const deadline = Date.now() + 5000;
    while (pidAlive(crashPid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));

    const st2 = cli(w2, ["status", "--job", j2.dir]);
    assert.equal(st2.code, 0, st2.stderr);
    assert.equal(st2.lines[0].state, "worker_dead");
    assert.match(j2.job().rounds[0].deadWhy, /no longer exists/);

    const ws2 = runScript(WORKER_STATUS, ["--job", j2.dir], w2.env);
    assert.equal(ws2.code, 0, ws2.stderr);
    assert.equal(ws2.last.dead, true);
    assert.equal(ws2.last.alive, false);
  });

  test("close-worker --headless/--job and LJ close stop live headless rounds cleanly and honor --keep-workers", async () => {
    // 1. Live round 1 kept running when round 2 finishes -> LJ close stops round 1 via stop file
    const w = headlessWorld({ FAKE_ACP_MODE: "stay-running" });
    const j = initJob(w, "hl-close");
    const d1 = cli(w, ["dispatch", "--job", j.dir, "--headless", "--tier", "mechanical", "--prompt", makePrompt(w, j, "r1")]);
    assert.equal(d1.code, 0, d1.stderr);
    trackPid(d1.last.headless.pid);
    await waitForFile(path.join(d1.last.headless.runDir, "acp-worker.json"), (s) => s.state === "running");

    // Dispatch round 2 in done-with-report mode while round 1 is still alive
    const d2 = cli(w, ["dispatch", "--job", j.dir, "--headless", "--kind", "followup", "--tier", "mechanical", "--prompt", makePrompt(w, j, "r2")], {
      FAKE_ACP_MODE: "done-with-report",
      FAKE_ACP_DELAY_MS: "15",
    });
    assert.equal(d2.code, 0, d2.stderr);
    assert.deepEqual(d2.last.replacedStillRunning, ["headless-r1"]);
    trackPid(d2.last.headless.pid);

    // Wait for round 2 only? wait sees round 1 still running; simulate round 1 settling or directly test LJ close after verifying round 2:
    await waitForFile(path.join(d2.last.headless.runDir, "acp-worker.json"), (s) => s.state === "done");
    // Settle round 2 and verify
    j.patch((job) => {
      job.rounds[1].settledAt = Date.now();
      job.rounds[1].settleRun = { state: "done", headless: true };
      job.state = "settled";
    });
    assert.equal(cli(w, ["validate-report", "--job", j.dir, "--round", "2"]).code, 0);
    assert.equal(cli(w, ["record", "--job", j.dir, "--round", "2", "--kind", "dashboard", "--status", "PASS"]).code, 0);
    assert.equal(cli(w, ["approve", "--job", j.dir]).code, 0);

    // With --keep-workers: round 1 is NOT stopped and job records workersKept: true
    const keepRes = cli(w, ["close", "--job", j.dir, "--without-done", "--keep-workers"]);
    assert.equal(keepRes.code, 0, keepRes.stderr);
    assert.equal(j.job().workersKept, true);
    assert.deepEqual(keepRes.last.leftOpen, ["headless-r1"]);
    assert.equal(JSON.parse(fs.readFileSync(path.join(d1.last.headless.runDir, "acp-worker.json"), "utf8")).state, "running");

    // Re-approve state to test full stop on LJ close (reset closed -> user-approved)
    j.patch((job) => {
      job.state = "user-approved";
      delete job.closedAt;
      delete job.workersKept;
    });
    const closeRes = cli(w, ["close", "--job", j.dir, "--without-done", "--settle-ms", "5000"]);
    assert.equal(closeRes.code, 0, closeRes.stderr);
    assert.equal(j.job().state, "closed");
    assert.equal(closeRes.last.stoppedHeadless.length, 1);
    assert.equal(closeRes.last.stoppedHeadless[0].result, "stopped");
    assert.equal(fs.existsSync(path.join(d1.last.headless.runDir, "stop")), true);

    // Repeat close-worker --job reports already-stopped cleanly without MCP
    const cwAgain = runScript(CLOSE_WORKER, ["--job", j.dir, "--settle-sec", "3"], w.env);
    assert.equal(cwAgain.code, 0, cwAgain.stderr);
    assert.equal(cwAgain.lines[0].result, "already-stopped");

    // 2. Unresponsive worker refuses LJ close and returns exit 1 on close-worker
    const wStub = headlessWorld({ FAKE_ACP_MODE: "ignore-stop" });
    const jStub = initJob(wStub, "hl-stubborn");
    const ds = cli(wStub, ["dispatch", "--job", jStub.dir, "--headless", "--tier", "mechanical", "--prompt", makePrompt(wStub, jStub, "s")]);
    assert.equal(ds.code, 0, ds.stderr);
    const stubbornPid = trackPid(ds.last.headless.pid);
    try {
      await waitForFile(path.join(ds.last.headless.runDir, "acp-worker.json"), (s) => s.state === "running");
      const cwFail = runScript(CLOSE_WORKER, ["--headless", ds.last.headless.runDir, "--settle-sec", "0.3"], wStub.env);
      assert.equal(cwFail.code, 1);
      assert.equal(cwFail.lines[0].result, "still-open");

      const ljFail = cli(wStub, ["close", "--job", jStub.dir, "--force", "--settle-ms", "200"]);
      assert.equal(ljFail.code, 4);
      assert.match(ljFail.stderr, /did not reach state stopped/);
    } finally {
      killPid(stubbornPid);
    }
  });

  test("LJ answer refuses headless NEEDS_INPUT round and worker-status shows stopped cleanly", async () => {
    const w = headlessWorld({ FAKE_ACP_MODE: "needs-input-report", FAKE_ACP_DELAY_MS: "15" });
    const j = initJob(w, "hl-needs-input");
    const d = cli(w, ["dispatch", "--job", j.dir, "--headless", "--tier", "mechanical", "--prompt", makePrompt(w, j, "ask")]);
    assert.equal(d.code, 0, d.stderr);
    trackPid(d.last.headless.pid);

    assert.equal(cli(w, ["wait", "--job", j.dir, "--poll-ms", "20", "--timeout-min", "0.1"]).code, 0);
    const val = cli(w, ["validate-report", "--job", j.dir]);
    assert.equal(val.code, 0, val.stderr);
    assert.equal(j.job().state, "needs_input");

    const ans = cli(w, ["answer", "--job", j.dir, "--choice", "A", "--text", "use A"]);
    assert.equal(ans.code, 4);
    assert.match(ans.stderr, /one-shot ACP and has no interactive pane/);

    // Verify worker-status on a stopped runDir reports dead:false, alive:false, stopped:true
    const stoppedDir = path.join(TEST_TEMP, "stopped-run");
    fs.mkdirSync(stoppedDir, { recursive: true });
    fs.writeFileSync(
      path.join(stoppedDir, "acp-worker.json"),
      JSON.stringify({ pid: process.pid, agentPid: null, cli: "omp", state: "stopped", startedAt: Date.now() - 1000, updatedAt: Date.now(), endedAt: Date.now(), stopReason: "cancelled" }),
    );
    const wsStopped = runScript(WORKER_STATUS, ["--run-dir", stoppedDir], w.env);
    assert.equal(wsStopped.code, 0, wsStopped.stderr);
    assert.equal(wsStopped.last.state, "stopped");
    assert.equal(wsStopped.last.status, "stopped");
    assert.equal(wsStopped.last.stopped, true);
    assert.equal(wsStopped.last.alive, false);
    assert.equal(wsStopped.last.dead, false);

    // Missing acp-worker.json without pid returns exit 4 NO_ACP_WORKER_FILE
    const missingDir = path.join(TEST_TEMP, "missing-run");
    fs.mkdirSync(missingDir, { recursive: true });
    const wsMissing = runScript(WORKER_STATUS, ["--run-dir", missingDir], w.env);
    assert.equal(wsMissing.code, 4);
    assert.equal(wsMissing.last.reason, "NO_ACP_WORKER_FILE");
  });
});
