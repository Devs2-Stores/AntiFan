// leader-k3b-wait-escalation.test.mjs - regression tests for Kaizen K3b:
//   - False-alarm suppression: `leader-job wait` / `wait-any` must NOT emit `stopped-without-report`
//     when Agy emitted `Stop` (e.g. ending a turn to wait on a background task) while live signals
//     still prove Agy is active ("1 task(s)", spinner "Working...", or post-Stop transcript/task-log/progress writes).
//   - Bounded deferral & true positives: deferral is capped by `--escalation-max-min` (default 15),
//     and genuinely idle/exited/dead/hung workers still escalate (exit 11) or report worker-dead (exit 6).

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  classifyAgyThreeValuedLiveness,
  DEFAULT_AGY_ESCALATION_MAX_MIN,
  evaluateAgyStopEscalation,
  parseAgyPaneBuffer,
} from "../../scripts/leader/agy-liveness.mjs";
import { EXIT } from "../../scripts/leader/leader-job.mjs";
import { CLI, cleanup, world, writeReport } from "./leader-job-cli-helpers.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.resolve(HERE, "..", "fixtures", "leader-agy");
const RUNNING_TAIL = fs.readFileSync(path.join(FIXTURES, "running.tail.txt"), "utf8");
const API_ERROR_TAIL = fs.readFileSync(path.join(FIXTURES, "api-error.tail.txt"), "utf8");
const WORKING_SPINNER_TAIL = "\r\x1b[3A⣯  \x1b[90mWorking\x1b[94m...\x1b[m\n\n\n";
const BG_TASK_TAIL = "\x1b[2m? for shortcuts · Gemini 4 Neon · high · 1 task(s) · /tasks\x1b[0m";
const IDLE_TAIL = "Done.\n? for shortcuts · Gemini 4 Neon · high";
const SHELL_PROMPT_TAIL = "Done.\nPS E:\\Work\\apps\\AntiFan> ";

const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), "leader-k3b-wait-esc-"));

after(() => {
  cleanup();
  fs.rmSync(TEMP, { recursive: true, force: true });
});

function setMtime(file, ms) {
  const d = new Date(ms);
  fs.utimesSync(file, d, d);
}

function makeFakeAgyBin(dir) {
  const bin = path.join(dir, process.platform === "win32" ? "agy.exe" : "agy");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(bin, "fake-agy");
  return bin;
}

function raw(w, args, envExtra = {}) {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf8",
    env: { ...w.env, ...envExtra },
  });
  const lines = r.stdout
    .split("\n")
    .filter((l) => l.startsWith("{"))
    .map((l) => JSON.parse(l));
  return { code: r.status, lines, last: lines.at(-1), stdout: r.stdout, stderr: r.stderr };
}

function writeRegistry(configDir, workers, leaders = ["terminal-1"]) {
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(
    path.join(configDir, "leader-terminals.json"),
    JSON.stringify({ schema: 1, leaders, workers }),
    "utf8",
  );
}

function writeAgyHook(runsDir, terminal, payload) {
  fs.mkdirSync(runsDir, { recursive: true });
  fs.writeFileSync(
    path.join(runsDir, `${terminal}.agy.json`),
    JSON.stringify({
      schema: "antifan-agy-activity/1",
      terminalId: terminal,
      pid: process.pid,
      counts: { events: 5, tools: 2 },
      ...payload,
    }),
    "utf8",
  );
}

function setupAgyRound(w, slug, workerId, { dispatchedAt, stopAt, conversationId = null } = {}) {
  const fakeBin = makeFakeAgyBin(path.join(w.root, "bin"));
  writeRegistry(w.config, { [workerId]: { leaderId: "terminal-1", cli: "agy", assignedAt: dispatchedAt ?? Date.now() - 10 * 60_000 } });
  const init = raw(w, ["init", "--kind", "adhoc", "--slug", slug, "--title", `K3b ${slug}`]);
  assert.equal(init.code, 0, init.stderr);
  const dir = init.last.jobDir;
  const promptPath = init.last.promptPath;
  fs.writeFileSync(promptPath, fs.readFileSync(promptPath, "utf8").replace("{{TASK}}", "Run task and report."));
  const d = raw(w, ["dispatch", "--job", dir, "--worker", workerId, "--cli", "agy", "--tier", "deep"], { LEADER_AGY_BIN: fakeBin });
  assert.equal(d.code, 0, d.stderr);
  const patch = (fn) => {
    const f = path.join(dir, "job.json");
    const j = JSON.parse(fs.readFileSync(f, "utf8"));
    fn(j);
    fs.writeFileSync(f, JSON.stringify(j, null, 2));
  };
  const disp = dispatchedAt ?? Date.now() - 10 * 60_000;
  patch((job) => {
    job.rounds[0].dispatchedAt = disp;
  });
  if (stopAt !== undefined) {
    writeAgyHook(w.runs, workerId, {
      ...(conversationId ? { conversationId } : {}),
      lastEvent: "Stop",
      lastEventAt: new Date(stopAt).toISOString(),
      stopAt: new Date(stopAt).toISOString(),
      state: "idle",
    });
  }
  return {
    dir,
    slug,
    workerId,
    promptPath: d.last.promptPath,
    reportPath: d.last.reportPath,
    job: () => JSON.parse(fs.readFileSync(path.join(dir, "job.json"), "utf8")),
    patch,
  };
}

function writeAdhocDoneReport(round) {
  const job = round.job();
  const payload = {
    schema: "leader-report/1",
    status: "DONE",
    job: job.job,
    key: job.slug,
    round: 1,
    summary: "Background task finished and verified cleanly.",
    files: [],
    evidence: ["node --test -> 10/10 pass"],
    notChecked: ["none"],
  };
  fs.writeFileSync(round.reportPath, `STATUS: DONE\n\`\`\`json\n${JSON.stringify(payload, null, 2)}\n\`\`\`\n`, "utf8");
}

async function runWaitInProcess(w, dir, extraArgs, { paneProbe }) {
  const saved = {};
  for (const [k, v] of Object.entries(w.env)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  const mod = await import("../../scripts/leader/leader-job.mjs");
  mod.setPaneProbeImpl(paneProbe);
  const out = [];
  const orig = process.stdout.write.bind(process.stdout);
  process.stdout.write = (s, ...rest) => (String(s).startsWith('{"cmd"') ? (out.push(String(s)), true) : orig(s, ...rest));
  let code;
  try {
    code = await mod.main(["wait", "--job", dir, ...extraArgs]);
  } finally {
    mod.setPaneProbeImpl(null);
    process.stdout.write = orig;
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
  const lines = out
    .join("")
    .split("\n")
    .filter((l) => l.startsWith("{"))
    .map((l) => JSON.parse(l));
  return { code, lines, last: lines.at(-1) };
}

describe("parseAgyPaneBuffer and classifyAgyThreeValuedLiveness", () => {
  test("parseAgyPaneBuffer classifies Working... spinner and real running.tail.txt as working while keeping api-error/prose idle", () => {
    const workingSpinner = parseAgyPaneBuffer(WORKING_SPINNER_TAIL, "running");
    assert.equal(workingSpinner.state, "working");
    assert.equal(workingSpinner.active, true);

    const workingWithFooter = parseAgyPaneBuffer("⣯  Working...\n? for shortcuts · Gemini 4 Neon · high", "running");
    assert.equal(workingWithFooter.state, "working");
    assert.equal(workingWithFooter.active, true);

    const realRunning = parseAgyPaneBuffer(RUNNING_TAIL, "running");
    assert.equal(realRunning.state, "working");
    assert.equal(realRunning.active, true);

    const realApiErr = parseAgyPaneBuffer(API_ERROR_TAIL, "running");
    assert.equal(realApiErr.state, "idle_prompt");
    assert.equal(realApiErr.active, false);

    const proseWorking = parseAgyPaneBuffer("Working on the fix is finished.\n? for shortcuts · Gemini 4 Neon · high", "running");
    assert.equal(proseWorking.state, "idle_prompt");
    assert.equal(proseWorking.active, false);
  });

  test("classifyAgyThreeValuedLiveness prefers active pane (waiting_background / working) over Stop hook state", () => {
    const bg = classifyAgyThreeValuedLiveness({
      terminal: "terminal-2377",
      hookState: "stopped",
      hookRec: { lastEvent: "Stop", state: "idle" },
      hookFresh: true,
      paneState: "waiting_background",
      registryState: "alive",
    });
    assert.equal(bg.liveness, "live");
    assert.equal(bg.state, "waiting_background");
    assert.equal(bg.source, "pane");

    const working = classifyAgyThreeValuedLiveness({
      terminal: "terminal-2377",
      hookState: "stopped",
      hookRec: { lastEvent: "Stop", state: "idle" },
      hookFresh: true,
      paneState: "working",
      registryState: "alive",
    });
    assert.equal(working.liveness, "live");
    assert.equal(working.state, "working");
    assert.equal(working.source, "pane");

    const trulyStopped = classifyAgyThreeValuedLiveness({
      terminal: "terminal-2377",
      hookState: "stopped",
      hookRec: { lastEvent: "Stop", state: "idle" },
      hookFresh: true,
      paneState: "idle_prompt",
      registryState: "alive",
    });
    assert.equal(trulyStopped.liveness, "live");
    assert.equal(trulyStopped.state, "stopped");
    assert.equal(trulyStopped.source, "hook");
  });
});

describe("evaluateAgyStopEscalation pure decision rules", () => {
  const now = 1_800_000_000_000;
  const escalationMs = 3 * 60_000;
  const escalationMaxMs = DEFAULT_AGY_ESCALATION_MAX_MIN * 60_000;

  test("defers when pane shows waiting_background (1 task(s)) or Working... within max cap", () => {
    const stoppedAt = now - 4 * 60_000;
    const bg = evaluateAgyStopEscalation({
      stoppedAt,
      now,
      escalationMs,
      escalationMaxMs,
      paneInfo: { buffer: BG_TASK_TAIL, state: "running" },
    });
    assert.equal(bg.action, "defer");
    assert.equal(bg.deferReason, "pane:waiting_background");
    assert.equal(bg.paneState, "waiting_background");
    assert.equal(bg.deferExpired, false);

    const spinner = evaluateAgyStopEscalation({
      stoppedAt,
      now,
      escalationMs,
      escalationMaxMs,
      paneInfo: { buffer: WORKING_SPINNER_TAIL, state: "running" },
    });
    assert.equal(spinner.action, "defer");
    assert.equal(spinner.deferReason, "pane:working");
    assert.equal(spinner.paneState, "working");
  });

  test("defers on scoped post-Stop transcript/progress writes, but ignores Stop-turn flush slack and stale writes", () => {
    const stoppedAt = now - 4 * 60_000;
    const activeTranscript = evaluateAgyStopEscalation({
      stoppedAt,
      now,
      escalationMs,
      escalationMaxMs,
      transcriptMtimeMs: now - 30_000,
    });
    assert.equal(activeTranscript.action, "defer");
    assert.equal(activeTranscript.deferReason, "disk:transcript");

    // Transcript flush 2s after Stop (inside 5s slack) must NOT defer.
    const flushSlack = evaluateAgyStopEscalation({
      stoppedAt,
      now,
      escalationMs,
      escalationMaxMs,
      transcriptMtimeMs: stoppedAt + 2_000,
    });
    assert.equal(flushSlack.action, "escalate");
    assert.equal(flushSlack.deferExpired, false);

    // Transcript updated after Stop but already quiet >= escalationMs must NOT defer.
    const stalePostStop = evaluateAgyStopEscalation({
      stoppedAt: now - 8 * 60_000,
      now,
      escalationMs,
      escalationMaxMs,
      transcriptMtimeMs: now - 4 * 60_000,
    });
    assert.equal(stalePostStop.action, "escalate");
  });

  test("escalates immediately when pane is idle_prompt or ended, or when hard deferral cap expires", () => {
    const idle = evaluateAgyStopEscalation({
      stoppedAt: now - 4 * 60_000,
      now,
      escalationMs,
      escalationMaxMs,
      paneInfo: { buffer: IDLE_TAIL, state: "running" },
    });
    assert.equal(idle.action, "escalate");
    assert.equal(idle.paneState, "idle_prompt");
    assert.equal(idle.deferExpired, false);

    // Pane ended overrides fresh disk writes -> never defer a dead pane.
    const ended = evaluateAgyStopEscalation({
      stoppedAt: now - 4 * 60_000,
      now,
      escalationMs,
      escalationMaxMs,
      paneInfo: { buffer: SHELL_PROMPT_TAIL, state: "running" },
      transcriptMtimeMs: now - 10_000,
    });
    assert.equal(ended.action, "escalate");
    assert.equal(ended.paneState, "ended");

    // Hard cap expired (16 min >= 15 min) even if pane still shows 1 task(s) -> must escalate so wait cannot hang forever.
    const expired = evaluateAgyStopEscalation({
      stoppedAt: now - 16 * 60_000,
      now,
      escalationMs,
      escalationMaxMs,
      paneInfo: { buffer: BG_TASK_TAIL, state: "running" },
    });
    assert.equal(expired.action, "escalate");
    assert.equal(expired.deferExpired, true);
    assert.equal(expired.deferReason, "pane:waiting_background");
    assert.equal(expired.paneState, "waiting_background");
  });
});

describe("leader-job wait end-to-end: false-alarm blocked vs real escalation preserved", () => {
  test("false alarm blocked (1 task(s) via AGY_PANE_SNAPSHOT_FILE): wait defers Stop > 3 min instead of escalating", () => {
    const w = world();
    const now = Date.now();
    const round = setupAgyRound(w, "k3b-bg-defer", "terminal-2377", {
      dispatchedAt: now - 10 * 60_000,
      stopAt: now - 4 * 60_000,
    });
    const snapFile = path.join(TEMP, "snap-bg-task.json");
    fs.writeFileSync(
      snapFile,
      JSON.stringify({ sessions: [{ id: "terminal-2377", state: "running", buffer: BG_TASK_TAIL }] }),
      "utf8",
    );

    const res = raw(
      w,
      ["wait", "--job", round.dir, "--escalation-min", "3", "--escalation-max-min", "15", "--dialog-check-sec", "0", "--poll-ms", "20", "--timeout-min", "0.004"],
      { AGY_PANE_SNAPSHOT_FILE: snapFile },
    );
    assert.equal(res.code, EXIT.TIMEOUT, `expected timeout (3) while deferred, got ${res.code}: ${res.stdout} ${res.stderr}`);
    assert.equal(round.job().rounds[0].escalationNoticeAt, undefined);
  });

  test("false alarm blocked (Working... spinner -> valid report): wait suppresses Stop escalation and settles exit 0", async () => {
    const w = world();
    const now = Date.now();
    const round = setupAgyRound(w, "k3b-working-settle", "terminal-2376", {
      dispatchedAt: now - 10 * 60_000,
      stopAt: now - 4 * 60_000,
    });

    let probes = 0;
    const res = await runWaitInProcess(
      w,
      round.dir,
      ["--escalation-min", "3", "--escalation-max-min", "15", "--dialog-check-sec", "0.02", "--poll-ms", "15", "--timeout-min", "0.05"],
      {
        paneProbe: async () => {
          probes += 1;
          if (probes >= 2) writeAdhocDoneReport(round);
          return { terminal: "terminal-2376", cwd: null, buffer: WORKING_SPINNER_TAIL, state: "running", lastSeq: 10 + probes };
        },
      },
    );
    assert.equal(res.code, EXIT.OK, `expected clean settle (0), got ${res.code}: ${JSON.stringify(res.lines)}`);
    assert.ok(res.lines.some((l) => l.event === "round-settled"));
    assert.equal(res.lines.some((l) => l.event === "escalation"), false);
    assert.equal(round.job().rounds[0].escalationNoticeAt, undefined);
  });

  test("false alarm blocked (scoped post-Stop background task log update, no pane bridge): wait defers instead of escalating", () => {
    const w = world();
    const now = Date.now();
    const convId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const round = setupAgyRound(w, "k3b-tasklog-defer", "terminal-2379", {
      dispatchedAt: now - 10 * 60_000,
      stopAt: now - 4 * 60_000,
      conversationId: convId,
    });
    const agyData = fs.mkdtempSync(path.join(TEMP, "agy-data-k3b-"));
    const tasksDir = path.join(agyData, "brain", convId, ".system_generated", "tasks");
    fs.mkdirSync(tasksDir, { recursive: true });
    const taskLog = path.join(tasksDir, "bg-test.log");
    fs.writeFileSync(taskLog, "running unit tests...\n", "utf8");
    setMtime(taskLog, now - 15_000);

    const res = raw(w, [
      "wait",
      "--job",
      round.dir,
      "--agy-data-dir",
      agyData,
      "--escalation-min",
      "3",
      "--escalation-max-min",
      "15",
      "--dialog-check-sec",
      "0",
      "--poll-ms",
      "20",
      "--timeout-min",
      "0.004",
    ]);
    assert.equal(res.code, EXIT.TIMEOUT, `expected timeout (3) while task log updates, got ${res.code}: ${res.stdout} ${res.stderr}`);
  });

  test("real escalation fires when deferred 1 task(s) finishes and pane becomes idle without report", async () => {
    const w = world();
    const now = Date.now();
    const round = setupAgyRound(w, "k3b-bg-to-idle", "terminal-2380", {
      dispatchedAt: now - 10 * 60_000,
      stopAt: now - 4 * 60_000,
    });

    let probes = 0;
    const res = await runWaitInProcess(
      w,
      round.dir,
      ["--escalation-min", "3", "--escalation-max-min", "15", "--dialog-check-sec", "0.02", "--poll-ms", "15", "--timeout-min", "0.05"],
      {
        paneProbe: async () => {
          probes += 1;
          return {
            terminal: "terminal-2380",
            cwd: null,
            buffer: probes === 1 ? BG_TASK_TAIL : IDLE_TAIL,
            state: "running",
            lastSeq: 100 + probes,
          };
        },
      },
    );
    assert.equal(res.code, EXIT.ESCALATION, `expected escalation (11), got ${res.code}: ${JSON.stringify(res.lines)}`);
    assert.equal(res.last.event, "escalation");
    assert.equal(res.last.reason, "stopped-without-report");
    assert.equal(res.last.paneState, "idle_prompt");
    assert.ok(probes >= 2, "first probe deferred, second probe detected idle_prompt and escalated");
  });

  test("real escalation fires immediately when pane is exited/shell-prompt even with Stop hook", () => {
    const w = world();
    const now = Date.now();
    const round = setupAgyRound(w, "k3b-pane-ended", "terminal-2381", {
      dispatchedAt: now - 10 * 60_000,
      stopAt: now - 4 * 60_000,
    });
    const snapFile = path.join(TEMP, "snap-ended.json");
    fs.writeFileSync(
      snapFile,
      JSON.stringify({ sessions: [{ id: "terminal-2381", state: "running", buffer: SHELL_PROMPT_TAIL }] }),
      "utf8",
    );

    const res = raw(
      w,
      ["wait", "--job", round.dir, "--escalation-min", "3", "--escalation-max-min", "15", "--dialog-check-sec", "0", "--poll-ms", "20", "--timeout-min", "0.05"],
      { AGY_PANE_SNAPSHOT_FILE: snapFile },
    );
    assert.equal(res.code, EXIT.ESCALATION, `expected escalation (11), got ${res.code}: ${res.stdout} ${res.stderr}`);
    assert.equal(res.last.event, "escalation");
    assert.equal(res.last.reason, "stopped-without-report");
    assert.equal(res.last.liveness, "exited");
    assert.equal(res.last.state, "ended");
    assert.equal(res.last.paneState, "ended");
  });

  test("hard deferral cap: stuck 1 task(s) past --escalation-max-min MUST escalate (never hangs forever)", () => {
    const w = world();
    const now = Date.now();
    const round = setupAgyRound(w, "k3b-cap-expired", "terminal-2382", {
      dispatchedAt: now - 25 * 60_000,
      stopAt: now - 16 * 60_000,
    });
    const snapFile = path.join(TEMP, "snap-stuck-bg.json");
    fs.writeFileSync(
      snapFile,
      JSON.stringify({ sessions: [{ id: "terminal-2382", state: "running", buffer: BG_TASK_TAIL }] }),
      "utf8",
    );

    const res = raw(
      w,
      ["wait", "--job", round.dir, "--escalation-min", "3", "--escalation-max-min", "15", "--dialog-check-sec", "0", "--poll-ms", "20", "--timeout-min", "0.05"],
      { AGY_PANE_SNAPSHOT_FILE: snapFile },
    );
    assert.equal(res.code, EXIT.ESCALATION, `expected escalation (11) after max cap, got ${res.code}: ${res.stdout} ${res.stderr}`);
    assert.equal(res.last.event, "escalation");
    assert.equal(res.last.reason, "stopped-without-report");
    assert.equal(res.last.deferExpired, true);
    assert.equal(res.last.deferReason, "pane:waiting_background");
    assert.equal(res.last.escalationMaxMin, 15);
  });

  test("wait-any passes --escalation-max-min through: defers active 1 task(s) and escalates once cap expires", () => {
    const w = world();
    const now = Date.now();
    const round = setupAgyRound(w, "k3b-wait-any", "terminal-2384", {
      dispatchedAt: now - 10 * 60_000,
      stopAt: now - 4 * 60_000,
    });
    const snapFile = path.join(TEMP, "snap-wait-any-bg.json");
    fs.writeFileSync(
      snapFile,
      JSON.stringify({ sessions: [{ id: "terminal-2384", state: "running", buffer: BG_TASK_TAIL }] }),
      "utf8",
    );

    // Within --escalation-max-min 15 -> wait-any times out cleanly (3), no false escalation.
    const deferred = raw(
      w,
      ["wait-any", "--leader", "terminal-1", "--escalation-min", "3", "--escalation-max-min", "15", "--dialog-check-sec", "0", "--poll-ms", "20", "--timeout-min", "0.004"],
      { AGY_PANE_SNAPSHOT_FILE: snapFile },
    );
    assert.equal(deferred.code, EXIT.TIMEOUT, `expected wait-any timeout (3), got ${deferred.code}: ${deferred.stdout} ${deferred.stderr}`);

    // With --escalation-max-min 0 (deferral disabled) -> wait-any escalates immediately (11).
    const disabled = raw(
      w,
      ["wait-any", "--leader", "terminal-1", "--escalation-min", "3", "--escalation-max-min", "0", "--dialog-check-sec", "0", "--poll-ms", "20", "--timeout-min", "0.05"],
      { AGY_PANE_SNAPSHOT_FILE: snapFile },
    );
    assert.equal(disabled.code, EXIT.ESCALATION, `expected wait-any escalation (11), got ${disabled.code}: ${disabled.stdout} ${disabled.stderr}`);
    assert.equal(disabled.last.event, "first");
    assert.equal(disabled.last.firstEvent, "escalation");
    assert.equal(disabled.last.reason, "stopped-without-report");
    assert.equal(round.job().state, "dispatched");
  });

  test("worker truly dead (removed from leader-terminals.json) still returns worker-dead (exit 6)", () => {
    const w = world();
    const now = Date.now();
    const round = setupAgyRound(w, "k3b-dead-gone", "terminal-2383", {
      dispatchedAt: now - 10 * 60_000,
      stopAt: now - 4 * 60_000,
    });
    writeRegistry(w.config, {}); // terminal removed

    const res = raw(w, ["wait", "--job", round.dir, "--escalation-min", "3", "--dialog-check-sec", "0", "--poll-ms", "20", "--timeout-min", "0.05"]);
    assert.equal(res.code, EXIT.WORKER_DEAD, `expected worker-dead (6), got ${res.code}: ${res.stdout} ${res.stderr}`);
    assert.equal(res.last.event, "worker-dead");
  });
});
