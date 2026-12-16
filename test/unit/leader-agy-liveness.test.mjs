// leader-agy-liveness.test.mjs - unit and CLI tests for Agy worker liveness sources
// (worktree/cwd, progress.log, Agy transcript/WAL, terminal pane buffer), worker-status --terminal,
// wait/wait-any stalled verdict + sources payload, agy prompt progress template, and status/needs-me display.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  extractWorktreePathsFromPrompt,
  inspectAgyLiveness,
  parseAgyPaneBuffer,
  probeAgyPane,
  probeAgyTranscript,
  progressLogPathFor,
  readAgyProgressLog,
  scanWorktreeMtime,
  stripAnsi,
} from "../../scripts/leader/agy-liveness.mjs";
import { buildBoard } from "../../scripts/leader/board.mjs";
import { agyLastActivityAt, ensureAgyProgressBlock } from "../../scripts/leader/leader-job.mjs";
import { status, statusAsync } from "../../scripts/leader/worker-status.mjs";
import { CLI, cleanup, cli, initJob, world } from "./leader-job-cli-helpers.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const WORKER_STATUS = path.join(REPO, "scripts", "leader", "worker-status.mjs");
const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), "agy-liveness-test-"));

after(() => {
  cleanup();
  fs.rmSync(TEMP, { recursive: true, force: true });
});

function setMtime(file, ms) {
  const d = new Date(ms);
  fs.utimesSync(file, d, d);
}

function rawLeader(w, args, envExtra = {}) {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env: { ...w.env, ...envExtra } });
  const lines = r.stdout.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l));
  return { code: r.status, lines, last: lines.at(-1), stdout: r.stdout, stderr: r.stderr };
}

function rawWorkerStatus(args, env = {}) {
  const r = spawnSync(process.execPath, [WORKER_STATUS, ...args], { encoding: "utf8", env });
  const parsed = r.stdout.trim() ? JSON.parse(r.stdout.trim()) : null;
  return { code: r.status, out: parsed, stdout: r.stdout, stderr: r.stderr };
}

function setupAgyWorld({ terminal = "terminal-agy-1", slug = "agy-live", wtPath = null, extraPrompt = "", withCwd = false } = {}) {
  const w = world();
  fs.writeFileSync(
    path.join(w.config, "leader-terminals.json"),
    JSON.stringify({ schema: 1, leaders: ["terminal-1"], workers: { [terminal]: { leaderId: "terminal-1", title: "agy", assignedAt: Date.now() - 35 * 60_000 } } }),
  );
  const init = rawLeader(w, ["init", "--kind", "adhoc", "--slug", slug, "--title", "Agy liveness test"]);
  assert.equal(init.code, 0, init.stderr);
  const dir = init.last.jobDir;
  const promptPath = init.last.promptPath;
  const basePrompt = fs.readFileSync(promptPath, "utf8");
  const taskLines = [
    wtPath ? `Worktree: ${wtPath}` : "",
    extraPrompt,
    "Implement the change and write the report.",
  ]
    .filter(Boolean)
    .join("\n");
  fs.writeFileSync(promptPath, basePrompt.replace("{{TASK}}", taskLines));
  const dispatchArgs = ["dispatch", "--job", dir, "--worker", terminal, "--cli", "agy", "--tier", "standard"];
  if (withCwd && wtPath) dispatchArgs.push("--cwd", wtPath);
  const d = rawLeader(w, dispatchArgs);
  assert.equal(d.code, 0, d.stderr);
  const patch = (fn) => {
    const file = path.join(dir, "job.json");
    const job = JSON.parse(fs.readFileSync(file, "utf8"));
    fn(job);
    fs.writeFileSync(file, JSON.stringify(job, null, 2));
  };
  return {
    w,
    dir,
    terminal,
    slug,
    promptPath: d.last.promptPath,
    reportPath: d.last.reportPath,
    job: () => JSON.parse(fs.readFileSync(path.join(dir, "job.json"), "utf8")),
    patch,
  };
}

describe("source 1a: worktree / cwd path extraction and bounded mtime scan", () => {
  test("extracts worktree paths from Worktree: lines, .../wt/<slug> references, and git worktree add commands", () => {
    const promptFile = path.join(TEMP, "prompt-wt.md");
    fs.writeFileSync(
      promptFile,
      [
        "- Worktree: `C:/tmp/my-custom-wt`",
        "- Placeholder text mentioning E:/Work/scratch/wt/... must not add the parent wt root",
        "- Create: `git -C E:/Work/apps/AntiFan worktree add -b feat/x E:/Work/scratch/wt/demo-slug main`",
        "- Junction: `cmd /c mklink /J E:\\Work\\scratch\\wt\\demo-slug\\node_modules E:\\Work\\apps\\AntiFan\\node_modules`",
      ].join("\n"),
    );
    const paths = extractWorktreePathsFromPrompt(promptFile).map((p) => p.replace(/\\/g, "/"));
    assert.ok(paths.includes("C:/tmp/my-custom-wt"));
    assert.ok(paths.includes("E:/Work/scratch/wt/demo-slug"));
    assert.ok(!paths.includes("E:/Work/scratch/wt"), "placeholder E:/Work/scratch/wt/... must never resolve to parent wt container");
  });

  test("scanWorktreeMtime skips node_modules and .git and enforces depth/file caps", () => {
    const wt = fs.mkdtempSync(path.join(TEMP, "wt-scan-"));
    const oldMs = Date.now() - 40 * 60_000;
    const recentCodeMs = Date.now() - 2 * 60_000;
    const brandNewMs = Date.now() - 1_000;

    fs.mkdirSync(path.join(wt, "src"), { recursive: true });
    fs.mkdirSync(path.join(wt, "node_modules", "pkg"), { recursive: true });
    fs.mkdirSync(path.join(wt, ".git", "objects"), { recursive: true });
    fs.mkdirSync(path.join(wt, "a", "b", "c", "d"), { recursive: true });

    const codeFile = path.join(wt, "src", "index.js");
    const nmFile = path.join(wt, "node_modules", "pkg", "fresh.js");
    const gitFile = path.join(wt, ".git", "objects", "fresh.pack");
    const deepFile = path.join(wt, "a", "b", "c", "d", "too-deep.js");

    fs.writeFileSync(codeFile, "export const x = 1;\n");
    fs.writeFileSync(nmFile, "module.exports = {};\n");
    fs.writeFileSync(gitFile, "pack");
    fs.writeFileSync(deepFile, "deep");

    setMtime(codeFile, recentCodeMs);
    setMtime(nmFile, brandNewMs);
    setMtime(gitFile, brandNewMs);
    setMtime(deepFile, brandNewMs);

    const res = scanWorktreeMtime([wt], { maxDepth: 2, maxFiles: 100, maxMs: 500 });
    assert.equal(res.checked, true);
    assert.equal(res.latestFile, codeFile.replace(/\\/g, "/"));
    assert.ok(Math.abs(res.mtimeMs - recentCodeMs) < 2000, "must ignore node_modules, .git and files past maxDepth");

    const capped = scanWorktreeMtime([wt], { maxDepth: 5, maxFiles: 1, maxMs: 500 });
    assert.equal(capped.truncated, true);
    assert.equal(capped.scannedFiles, 1);

    // Performance smoke against this real AntiFan worktree (7k+ files): must stay bounded within a few hundred ms.
    const realScan = scanWorktreeMtime([REPO]);
    assert.equal(realScan.checked, true);
    assert.ok(realScan.elapsedMs < 600, `real worktree scan took ${realScan.elapsedMs}ms (expected bounded < 600ms)`);
  });
});

describe("source 1b: Agy transcript/state mtime probe", () => {
  test("reads mtime from matching brain transcript, background task logs, and conversation WAL without exposing secret contents", () => {
    const agyData = fs.mkdtempSync(path.join(TEMP, "agy-data-"));
    const convId = "11111111-2222-3333-4444-555555555555";
    const logsDir = path.join(agyData, "brain", convId, ".system_generated", "logs");
    const tasksDir = path.join(agyData, "brain", convId, ".system_generated", "tasks");
    const convDir = path.join(agyData, "conversations");
    fs.mkdirSync(logsDir, { recursive: true });
    fs.mkdirSync(tasksDir, { recursive: true });
    fs.mkdirSync(convDir, { recursive: true });

    const promptPath = "E:/Work/scratch/leader/261202-9999-demo/demo.prompt.md";
    const transcriptFile = path.join(logsDir, "transcript.jsonl");
    const taskLog = path.join(tasksDir, "task-7.log");
    const walFile = path.join(convDir, `${convId}.db-wal`);

    const tOld = Date.now() - 25 * 60_000;
    const tWal = Date.now() - 30_000;
    fs.writeFileSync(transcriptFile, JSON.stringify({ role: "user", text: `Read ${promptPath}`, secret: "TOP_SECRET_TOKEN_XYZ" }) + "\n");
    fs.writeFileSync(taskLog, "running...\n");
    fs.writeFileSync(walFile, "wal-bytes");
    setMtime(transcriptFile, tOld);
    setMtime(taskLog, tOld + 10_000);
    setMtime(tasksDir, tOld + 10_000);
    setMtime(walFile, tWal);

    const probed = probeAgyTranscript({ agyDataDir: agyData, promptPath, afterMs: tOld - 60_000 });
    assert.equal(probed.checked, true);
    assert.equal(probed.sessionId, convId);
    assert.ok(Math.abs(probed.mtimeMs - tWal) < 2000);
    assert.ok(!JSON.stringify(probed).includes("TOP_SECRET_TOKEN_XYZ"), "probe must never leak transcript contents");

    // Direct sessionId lookup uses stat-only without reading any transcript bytes.
    const byId = probeAgyTranscript({ agyDataDir: agyData, sessionId: convId });
    assert.equal(byId.sessionId, convId);
    assert.ok(Math.abs(byId.mtimeMs - tWal) < 2000);
  });
});

describe("source 1c: ANSI-stripped pane buffer classification", () => {
  test("detects waiting_background for N task(s), working for spinners, idle_prompt, and ended", () => {
    assert.equal(stripAnsi("\x1b[36mHello\x1b[0m \x1b]0;title\x07World"), "Hello World");

    const waiting = parseAgyPaneBuffer("\x1b[2m? for shortcuts · Gemini 4 Neon · high · 1 task(s) · /tasks\x1b[0m", "running");
    assert.equal(waiting.state, "waiting_background");
    assert.equal(waiting.active, true);
    assert.equal(waiting.backgroundTasks, 1);

    for (const label of ["Running command", "Editing files", "Generating"]) {
      const working = parseAgyPaneBuffer(`\x1b[33m⠋ ${label}...\x1b[0m\n? for shortcuts · Gemini 4 Neon · high`, "running");
      assert.equal(working.state, "working", `expected working for ${label}`);
      assert.equal(working.active, true);
    }

    const idle = parseAgyPaneBuffer("Done.\n? for shortcuts · Gemini 4 Neon · high", "running");
    assert.equal(idle.state, "idle_prompt");
    assert.equal(idle.active, false);

    // Stale spinner far above the bottom 12 lines must not mask a current idle prompt.
    const staleScrollback = ["Running command...", ...Array.from({ length: 15 }, (_, i) => `output line ${i}`), "? for shortcuts · Gemini 4 Neon · high"].join("\n");
    const idleAfterOldSpinner = parseAgyPaneBuffer(staleScrollback, "running");
    assert.equal(idleAfterOldSpinner.state, "idle_prompt");
    assert.equal(idleAfterOldSpinner.active, false);

    const exitedShell = parseAgyPaneBuffer("Goodbye\nPS E:\\Work\\scratch\\wt\\agy-liveness> ", "running");
    assert.equal(exitedShell.state, "ended");
    assert.equal(exitedShell.active, false);

    const exitedSession = parseAgyPaneBuffer("? for shortcuts · 1 task(s)", "exited");
    assert.equal(exitedSession.state, "ended");
    assert.equal(exitedSession.active, false);

    // Restored shell after daemon/app restart: stale spinner BEFORE `── phiên trước ──` must never read "working".
    const restoredShell = parseAgyPaneBuffer(
      "\x1b[?2026h\r\x1b[2A⣾  \x1b[90mEditing files... 1\x1b[m\n\n\x1b[?2026l\r\n── phiên trước ──\r\n\x1b[1t\x1b[?1004h\x1b[?9001hPS E:\\Work\\themes\\f1genz\\Hestia\\Haravan> ",
      "running",
    );
    assert.equal(restoredShell.state, "ended");
    assert.equal(restoredShell.active, false);

    // Exited back to shell prompt with stale spinner + agy footer right above it: still ended.
    const exitedAfterAgy = parseAgyPaneBuffer(
      "⠋ Generating...\n? for shortcuts · Gemini 4 Neon · high\nPS E:\\Work\\themes\\f1genz> ",
      "running",
    );
    assert.equal(exitedAfterAgy.state, "ended");
    assert.equal(exitedAfterAgy.active, false);

    // Synchronized-update repaint: older sync frame had spinner, newest sync frame painted only the idle footer.
    const syncIdleAfterSpinner = parseAgyPaneBuffer(
      "\x1b[?2026h\r\x1b[2A⣻  \x1b[90mEditing files... 1\x1b[m\x1b[?2026l" +
        "\x1b[?2026h\x1b[0m\x1b[90m? for shortcuts\x1b[m\x1b[185X\x1b[185C\x1b[32maccept-edits\x1b[39;2m · Gemini 4 Neon · high\x1b[m\r\x1b[2A\x1b[2C\x1b[?2026l",
      "running",
    );
    assert.equal(syncIdleAfterSpinner.state, "idle_prompt");
    assert.equal(syncIdleAfterSpinner.active, false);

    // Plain prose mentioning "Generating" / "Thinking" above an idle footer must not trigger "working".
    const proseIdle = parseAgyPaneBuffer(
      "Summary: Generating report finished cleanly.\n? for shortcuts · Gemini 4 Neon · high",
      "running",
    );
    assert.equal(proseIdle.state, "idle_prompt");
    assert.equal(proseIdle.active, false);
  });
});

describe("requirement 2: worker-status.mjs --terminal for Agy workers", () => {
  test("returns {cli:'agy', state, lastActivityAt, source} instead of NO_RUN_FILE across all 4 states", async () => {
    const wt = fs.mkdtempSync(path.join(TEMP, "ws-wt-"));
    const srcFile = path.join(wt, "app.mjs");
    fs.writeFileSync(srcFile, "export const v = 1;\n");
    const now = Date.now();
    const s = setupAgyWorld({ terminal: "terminal-agy-ws", slug: "ws-demo", wtPath: wt });

    // Backdate dispatch to 31 min ago, but worktree file was edited 2 min ago -> working, source worktree.
    s.patch((job) => {
      job.rounds[0].dispatchedAt = now - 31 * 60_000;
    });
    setMtime(srcFile, now - 2 * 60_000);

    const working = status({ terminal: s.terminal, runsDir: s.w.runs, configDir: s.w.config, jobsRoot: s.w.jobs, agyDataDir: path.join(TEMP, "no-agy"), env: s.w.env }, now);
    assert.equal(working.code, 0);
    assert.equal(working.out.cli, "agy");
    assert.equal(working.out.state, "working");
    assert.equal(working.out.source, "worktree");
    assert.ok(Math.abs(working.out.lastActivityAt - (now - 2 * 60_000)) < 2000);

    // Waiting on background task via pane snapshot CLI invocation.
    const snapFile = path.join(TEMP, "pane-snap.json");
    fs.writeFileSync(
      snapFile,
      JSON.stringify({
        sessions: [{ id: s.terminal, state: "running", cwd: wt, buffer: "? for shortcuts · Gemini 4 Neon · high · 1 task(s) · /tasks" }],
      }),
    );
    const cliWaiting = rawWorkerStatus(
      ["--terminal", s.terminal, "--runs-dir", s.w.runs, "--config-dir", s.w.config, "--jobs-root", s.w.jobs, "--agy-data-dir", path.join(TEMP, "no-agy")],
      { ...s.w.env, AGY_PANE_SNAPSHOT_FILE: snapFile },
    );
    assert.equal(cliWaiting.code, 0, cliWaiting.stderr);
    assert.equal(cliWaiting.out.cli, "agy");
    assert.equal(cliWaiting.out.state, "waiting_background");
    assert.equal(cliWaiting.out.source, "pane");

    // Idle prompt via statusAsync readPane hook.
    setMtime(srcFile, now - 25 * 60_000);
    const idle = await statusAsync(
      {
        terminal: s.terminal,
        runsDir: s.w.runs,
        configDir: s.w.config,
        jobsRoot: s.w.jobs,
        agyDataDir: path.join(TEMP, "no-agy"),
        env: s.w.env,
        readPane: async () => ({ state: "running", buffer: "? for shortcuts · Gemini 4 Neon · high" }),
      },
      now,
    );
    assert.equal(idle.code, 0);
    assert.equal(idle.out.cli, "agy");
    assert.equal(idle.out.state, "idle_prompt");

    // Ended when terminal disappears from leader-terminals.json.
    fs.writeFileSync(path.join(s.w.config, "leader-terminals.json"), JSON.stringify({ schema: 1, leaders: ["terminal-1"], workers: {} }));
    const ended = status({ terminal: s.terminal, runsDir: s.w.runs, configDir: s.w.config, jobsRoot: s.w.jobs, agyDataDir: path.join(TEMP, "no-agy"), env: s.w.env }, now);
    assert.equal(ended.code, 0);
    assert.equal(ended.out.cli, "agy");
    assert.equal(ended.out.state, "ended");
  });
});

describe("pane probe MCP proxy", () => {
  test("one proxy (one bridge pairing) serves every probe in a process; a failed call drops it for a fresh one", async () => {
    const configDir = fs.mkdtempSync(path.join(TEMP, "pane-mcp-"));
    fs.writeFileSync(path.join(configDir, "leader-terminals.json"), JSON.stringify({ schema: 1, leaders: ["terminal-L"], workers: {} }));
    const env = { ANTIFAN_TERMINAL_SESSION_ID: "terminal-L", ANTIFAN_BRIDGE_PORT: "1", ANTIFAN_CONFIG_DIR: configDir };
    let starts = 0;
    let stops = 0;
    let failNext = false;
    const mcpFactory = () => ({
      async start() {
        starts++;
      },
      async call(name) {
        assert.equal(name, "terminal.list");
        if (failNext) {
          failNext = false;
          throw new Error("MCP proxy exited");
        }
        return { sessions: [{ id: "terminal-W", state: "running", buffer: "? for shortcuts · Gemini 4 Neon · high" }] };
      },
      stop() {
        stops++;
      },
    });

    const first = await probeAgyPane("terminal-W", { env, mcpFactory });
    const second = await probeAgyPane("terminal-W", { env, mcpFactory });
    assert.equal(first.present, true);
    assert.equal(second.present, true);
    assert.equal(starts, 1);
    assert.equal(stops, 0);

    failNext = true;
    const failed = await probeAgyPane("terminal-W", { env, mcpFactory });
    assert.equal(failed.available, false);
    assert.equal(stops, 1);
    const recovered = await probeAgyPane("terminal-W", { env, mcpFactory });
    assert.equal(recovered.present, true);
    assert.equal(starts, 2);
  });
});

describe("requirement 3 & regression: wait/wait-any stalled only when ALL sources are silent", () => {
  test("02/12 regression: jobDir silent 31 min but worktree edited 2 min ago -> NOT stalled", () => {
    const wt = fs.mkdtempSync(path.join(TEMP, "wt-reg-"));
    const edited = path.join(wt, "feature.js");
    fs.writeFileSync(edited, "export const ok = true;\n");
    const now = Date.now();
    const s = setupAgyWorld({ terminal: "terminal-agy-reg", slug: "reg-wt", wtPath: wt });

    s.patch((job) => {
      job.rounds[0].dispatchedAt = now - 31 * 60_000;
    });
    setMtime(edited, now - 2 * 60_000);

    // Direct agyLastActivityAt check.
    const lastAt = agyLastActivityAt(s.dir, s.job().rounds[0], null, { job: s.job(), agyDataDir: path.join(TEMP, "no-agy"), now });
    assert.ok(Math.abs(lastAt - (now - 2 * 60_000)) < 2000);

    // wait must NOT emit stalled (returns timeout exit 3 instead of stalled exit 9).
    const res = rawLeader(s.w, ["wait", "--job", s.dir, "--stall-min", "15", "--poll-ms", "20", "--timeout-min", "0.004", "--agy-data-dir", path.join(TEMP, "no-agy")]);
    assert.equal(res.code, 3, `expected timeout (3), got ${res.code}: ${res.stdout} ${res.stderr}`);
    assert.equal(res.last.event, "timeout");
  });

  test("disk silent 31 min but pane shows 1 task(s) (waiting_background) -> NOT stalled", () => {
    const wt = fs.mkdtempSync(path.join(TEMP, "wt-pane-"));
    const oldFile = path.join(wt, "old.js");
    fs.writeFileSync(oldFile, "old\n");
    const now = Date.now();
    setMtime(oldFile, now - 31 * 60_000);
    const s = setupAgyWorld({ terminal: "terminal-agy-bg", slug: "reg-bg", wtPath: wt });
    s.patch((job) => {
      job.rounds[0].dispatchedAt = now - 31 * 60_000;
    });

    const snapFile = path.join(TEMP, "pane-bg.json");
    fs.writeFileSync(
      snapFile,
      JSON.stringify({
        sessions: [{ id: s.terminal, state: "running", cwd: wt, buffer: "? for shortcuts · Gemini 4 Neon · high · 1 task(s) · /tasks" }],
      }),
    );

    const res = rawLeader(
      s.w,
      ["wait", "--job", s.dir, "--stall-min", "15", "--poll-ms", "20", "--timeout-min", "0.004", "--agy-data-dir", path.join(TEMP, "no-agy")],
      { AGY_PANE_SNAPSHOT_FILE: snapFile },
    );
    assert.equal(res.code, 3, `background task pane must not stall: got ${res.code} ${res.stdout}`);
  });

  test("jobDir + worktree silent 31 min but transcript or progress.log fresh -> NOT stalled", () => {
    const wt = fs.mkdtempSync(path.join(TEMP, "wt-tr-"));
    const oldFile = path.join(wt, "old.js");
    fs.writeFileSync(oldFile, "old\n");
    const now = Date.now();
    setMtime(oldFile, now - 31 * 60_000);
    const s = setupAgyWorld({ terminal: "terminal-agy-tr", slug: "reg-tr", wtPath: wt });
    s.patch((job) => {
      job.rounds[0].dispatchedAt = now - 31 * 60_000;
    });

    // Fresh transcript WAL prevents stalled.
    const agyData = fs.mkdtempSync(path.join(TEMP, "agy-tr-data-"));
    const convId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const logsDir = path.join(agyData, "brain", convId, ".system_generated", "logs");
    const convDir = path.join(agyData, "conversations");
    fs.mkdirSync(logsDir, { recursive: true });
    fs.mkdirSync(convDir, { recursive: true });
    const tFile = path.join(logsDir, "transcript.jsonl");
    const walFile = path.join(convDir, `${convId}.db-wal`);
    fs.writeFileSync(tFile, JSON.stringify({ text: s.promptPath }) + "\n");
    fs.writeFileSync(walFile, "wal");
    setMtime(tFile, now - 30 * 60_000);
    setMtime(walFile, now - 60_000);

    const resTr = rawLeader(s.w, ["wait", "--job", s.dir, "--stall-min", "15", "--poll-ms", "20", "--timeout-min", "0.004", "--agy-data-dir", agyData]);
    assert.equal(resTr.code, 3, `fresh transcript must not stall: got ${resTr.code} ${resTr.stdout}`);

    // Now age the transcript, but write a fresh progress.log -> still NOT stalled.
    setMtime(walFile, now - 30 * 60_000);
    const progFile = progressLogPathFor(s.dir, s.slug);
    fs.writeFileSync(progFile, "2026-12-02T15:50:00+07:00 implement running\n");
    setMtime(progFile, now - 30_000);

    const resProg = rawLeader(s.w, ["wait", "--job", s.dir, "--stall-min", "15", "--poll-ms", "20", "--timeout-min", "0.004", "--agy-data-dir", agyData]);
    assert.equal(resProg.code, 3, `fresh progress.log must not stall: got ${resProg.code} ${resProg.stdout}`);
  });

  test("when ALL sources are silent past --stall-min, wait and wait-any emit stalled with sources {jobDir, worktree, transcript, pane}", () => {
    const wt = fs.mkdtempSync(path.join(TEMP, "wt-stall-"));
    const oldFile = path.join(wt, "old.js");
    fs.writeFileSync(oldFile, "old\n");
    const now = Date.now();
    const silentAt = now - 31 * 60_000;
    setMtime(oldFile, silentAt);

    const s = setupAgyWorld({ terminal: "terminal-agy-stall", slug: "all-silent", wtPath: wt });
    s.patch((job) => {
      job.rounds[0].dispatchedAt = silentAt;
    });

    const snapFile = path.join(TEMP, "pane-idle.json");
    fs.writeFileSync(
      snapFile,
      JSON.stringify({
        sessions: [{ id: s.terminal, state: "running", cwd: wt, buffer: "? for shortcuts · Gemini 4 Neon · high" }],
      }),
    );

    const resWait = rawLeader(
      s.w,
      ["wait", "--job", s.dir, "--stall-min", "15", "--poll-ms", "20", "--timeout-min", "0.02", "--agy-data-dir", path.join(TEMP, "no-agy")],
      { AGY_PANE_SNAPSHOT_FILE: snapFile },
    );
    assert.equal(resWait.code, 9, `expected stalled (9), got ${resWait.code}: ${resWait.stdout} ${resWait.stderr}`);
    assert.equal(resWait.last.event, "stalled");
    assert.equal(resWait.last.cli, "agy");
    assert.ok(resWait.last.sources, "stalled event must include sources");
    assert.ok("jobDir" in resWait.last.sources);
    assert.ok("progressLog" in resWait.last.sources);
    assert.ok("worktree" in resWait.last.sources);
    assert.ok("transcript" in resWait.last.sources);
    assert.ok("pane" in resWait.last.sources);
    assert.equal(resWait.last.sources.pane.state, "idle_prompt");
    assert.equal(resWait.last.sources.pane.active, false);
    assert.deepEqual(resWait.last.sources.worktree.paths, [wt.replace(/\\/g, "/")]);

    // Reset stallNoticeAt and verify wait-any also surfaces stalled with sources.
    s.patch((job) => {
      delete job.rounds[0].stallNoticeAt;
    });
    const resWaitAny = rawLeader(
      s.w,
      ["wait-any", "--leader", "terminal-1", "--stall-min", "15", "--poll-ms", "20", "--timeout-min", "0.02", "--agy-data-dir", path.join(TEMP, "no-agy")],
      { AGY_PANE_SNAPSHOT_FILE: snapFile },
    );
    assert.equal(resWaitAny.code, 9, `wait-any expected stalled (9), got ${resWaitAny.code}: ${resWaitAny.stdout}`);
    const stalledLine = resWaitAny.lines.find((l) => l.event === "stalled");
    assert.ok(stalledLine && stalledLine.sources?.worktree && stalledLine.sources?.pane);
  });
});

describe("requirement 4: agy prompt progress rule and status/needs-me display", () => {
  test("dispatch --cli agy injects progress.log rule into prompt (idempotent), while OMP dispatch leaves prompt unchanged", () => {
    const s = setupAgyWorld({ terminal: "terminal-agy-tpl", slug: "tpl-agy" });
    const agyPrompt = fs.readFileSync(s.promptPath, "utf8");
    const expectedLog = progressLogPathFor(s.dir, s.slug);
    assert.ok(agyPrompt.includes(expectedLog), "agy prompt must name <jobDir>/<slug>.progress.log");
    assert.match(agyPrompt, /<ISO time>\s+r1\s+note\s+<bước>:\s+<trạng thái ngắn>/);
    // Idempotency check.
    assert.equal(ensureAgyProgressBlock(agyPrompt, expectedLog), agyPrompt);

    // OMP dispatch must NOT receive the Agy progress block.
    const wOmp = world();
    const jOmp = initJob(wOmp, "tpl-omp");
    const ompPromptFile = path.join(wOmp.root, "omp-p.md");
    fs.writeFileSync(ompPromptFile, `Việc. issue 1 host Taiz shop s.example.\nGhi report vào {{REPORT_PATH}}\n`);
    const dOmp = cli(wOmp, ["dispatch", "--job", jOmp.dir, "--worker", "terminal-7", "--prompt", ompPromptFile]);
    assert.equal(dOmp.code, 0, dOmp.stderr);
    const renderedOmp = fs.readFileSync(dOmp.last.promptPath, "utf8");
    assert.ok(!renderedOmp.includes(".progress.log"), "OMP prompt must remain untouched");
  });

  test("status and needs-me display the last line of <jobDir>/<slug>.progress.log", () => {
    const s = setupAgyWorld({ terminal: "terminal-agy-disp", slug: "disp-prog" });
    const progFile = progressLogPathFor(s.dir, s.slug);
    fs.writeFileSync(
      progFile,
      [
        "2026-12-02T15:44:00+07:00 setup done",
        "2026-12-02T15:48:12+07:00 implement in_progress",
        "",
      ].join("\n"),
    );

    const readBack = readAgyProgressLog(s.dir, s.slug);
    assert.equal(readBack.exists, true);
    assert.equal(readBack.lastLine, "2026-12-02T15:48:12+07:00 implement in_progress");

    const st = rawLeader(s.w, ["status", "--job", s.dir]);
    assert.equal(st.code, 0, st.stderr);
    const stRow = st.lines.find((l) => l.job === s.job().job);
    assert.equal(stRow.progressLastLine, "2026-12-02T15:48:12+07:00 implement in_progress");

    const nm = rawLeader(s.w, ["needs-me", "--leader", "terminal-1"]);
    assert.equal(nm.code, 0, nm.stderr);
    const nmRow = nm.last.rows.find((r) => r.job === s.job().job);
    assert.equal(nmRow.progressLastLine, "2026-12-02T15:48:12+07:00 implement in_progress");
    assert.match(nm.last.text, /progress: 2026-12-02T15:48:12\+07:00 implement in_progress/);

    const board = buildBoard({ jobsRoot: s.w.jobs, runsDir: s.w.runs, leader: "terminal-1" });
    assert.equal(board.rows[0].progressLastLine, "2026-12-02T15:48:12+07:00 implement in_progress");
  });
});
