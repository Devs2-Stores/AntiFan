// leader-p0-close-guard.test.mjs - unit & CLI tests for Leader P0/P1 features:
//   Req 0: default worker = agy (model picked per round: --tier/--model or refused), auto fallback to omp, --cli omp requires --reason
//   Req 1: 3-valued liveness (live|exited|unverifiable) + state + next from agy hook activity
//   Req 2: escalation (stopped-without-report) after Stop/PostInvocation > N min without valid report
//   Req 3: close-worker and leader-job close guard (active working/waiting_tool or worktree edited <= 5 min)
//   Req 4: worker note (<=500 chars, no wake) & worker done (lint-report + worker_done into inbox.jsonl) + agy template
//   Req 5: leader-job read (prefers agy transcript, fallback ANSI-stripped pane buffer, no tool/secret leaks)
//   Req 6: LEADER_MAX_LIVE_WORKERS capacity cap (exit 12 CAPACITY, override --allow-busy-host --reason)

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { closeWorkers, parseArgs as parseCloseArgs } from "../../scripts/leader/close-worker.mjs";
import { readInbox } from "../../scripts/leader/fleet-watch.mjs";
import { EXIT } from "../../scripts/leader/leader-job.mjs";
import { readInboxBatch } from "../../scripts/leader/leader-wake.mjs";
import { checkWorkerCloseGuard } from "../../scripts/leader/worker-protocol.mjs";
import { status } from "../../scripts/leader/worker-status.mjs";
import { CLI, cleanup, initJob, world, writeReport, writeRun } from "./leader-job-cli-helpers.mjs";
import { tierArgs } from "./leader-tier-args.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const CLOSE_WORKER = path.join(REPO, "scripts", "leader", "close-worker.mjs");
const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), "leader-p0-close-guard-"));

after(() => {
  cleanup();
  fs.rmSync(TEMP, { recursive: true, force: true });
});

/** The CLI; a work/followup dispatch naming no --tier/--model gets --tier standard unless `exact` (see leader-tier-args.mjs). */
function raw(w, args, envExtra = {}, { exact = false } = {}) {
  const r = spawnSync(process.execPath, [CLI, ...(exact ? args : tierArgs(args))], {
    encoding: "utf8",
    env: { ...w.env, ...envExtra },
  });
  const lines = r.stdout
    .split("\n")
    .filter((l) => l.startsWith("{"))
    .map((l) => JSON.parse(l));
  return { code: r.status, lines, last: lines.at(-1), stdout: r.stdout, stderr: r.stderr };
}

function makeFakeAgyBin(dir) {
  const bin = path.join(dir, process.platform === "win32" ? "agy.exe" : "agy");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(bin, "fake-agy");
  return bin;
}

function initAdhoc(w, slug = "p0-test", envExtra = {}) {
  const r = raw(w, ["init", "--kind", "adhoc", "--slug", slug, "--title", "P0 test"], envExtra);
  assert.equal(r.code, 0, r.stderr);
  const dir = r.last.jobDir;
  const p = r.last.promptPath;
  fs.writeFileSync(p, fs.readFileSync(p, "utf8").replace("{{TASK}}", "Do the task and report."));
  return {
    dir,
    promptPath: p,
    job: () => JSON.parse(fs.readFileSync(path.join(dir, "job.json"), "utf8")),
    patch: (fn) => {
      const f = path.join(dir, "job.json");
      const j = JSON.parse(fs.readFileSync(f, "utf8"));
      fn(j);
      fs.writeFileSync(f, JSON.stringify(j, null, 2));
    },
  };
}

function writeAgyHook(runsDir, terminal, payload) {
  fs.mkdirSync(runsDir, { recursive: true });
  fs.writeFileSync(
    path.join(runsDir, `${terminal}.agy.json`),
    JSON.stringify({
      schema: "antifan-agy-activity/1",
      terminalId: terminal,
      pid: process.pid,
      counts: { events: 1, tools: 0 },
      ...payload,
    }),
    "utf8",
  );
}

function writeRegistry(configDir, workers, leaders = ["terminal-1"]) {
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(
    path.join(configDir, "leader-terminals.json"),
    JSON.stringify({ schema: 1, leaders, workers }),
    "utf8",
  );
}

describe("Req 0: default worker = agy (model picked per round), OMP fallback and --cli omp --reason", () => {
  test("dispatch without --cli runs agy, refuses a work round that names no model choice, and injects worker note/done instructions", () => {
    const w = world();
    const fakeBin = makeFakeAgyBin(path.join(w.root, "bin"));
    const j = initAdhoc(w, "def-agy");
    const bare = raw(w, ["dispatch", "--job", j.dir, "--worker", "terminal-a1"], { LEADER_AGY_BIN: fakeBin }, { exact: true });
    assert.equal(bare.code, EXIT.USAGE, bare.stderr);
    assert.match(bare.stderr, /pick the Agy worker's model for this round/);
    assert.match(bare.stderr, /leader-job\.mjs assess --job /, "the refusal names the assess command");
    assert.equal(j.job().rounds.length, 0);
    const d = raw(w, ["dispatch", "--job", j.dir, "--worker", "terminal-a1", "--tier", "deep"], { LEADER_AGY_BIN: fakeBin }, { exact: true });
    assert.equal(d.code, 0, d.stderr);
    assert.equal(d.last.cli, "agy");
    assert.equal(d.last.tier, "deep");
    assert.equal(d.last.tierSource, "flag");
    assert.equal(d.last.model, "gemini-4-neon-high");
    assert.equal(d.last.cliFallback, undefined);
    const promptText = fs.readFileSync(d.last.promptPath, "utf8");
    assert.match(promptText, /leader-job\.mjs worker note --job /);
    assert.match(promptText, /leader-job\.mjs worker done --job /);
  });

  test("dispatch --cli omp without --reason is refused (exit 2); with --reason it succeeds", () => {
    const w = world();
    const j = initAdhoc(w, "omp-reason");
    const bad = raw(w, ["dispatch", "--job", j.dir, "--worker", "terminal-o1", "--cli", "omp", "--tier", "standard"]);
    assert.equal(bad.code, 2, bad.stderr);
    assert.match(bad.stderr, /--cli omp requires --reason/);

    const ok = raw(w, ["dispatch", "--job", j.dir, "--worker", "terminal-o1", "--cli", "omp", "--tier", "standard", "--reason", "need OMP-specific tool"]);
    assert.equal(ok.code, 0, ok.stderr);
    assert.equal(ok.last.model, "anthropic/claude-sonnet-5-5");
    assert.match(ok.last.input, /^omp --model /);
  });

  test("dispatch automatically falls back to omp with cliFallback + stderr warning when agy binary is missing", () => {
    const w = world();
    const j = initAdhoc(w, "agy-fallback");
    const d = raw(w, ["dispatch", "--job", j.dir, "--worker", "terminal-fb1"], { LEADER_AGY_BIN: "" });
    assert.equal(d.code, 0, d.stderr);
    assert.equal(d.last.cli, "omp");
    assert.equal(d.last.cliFallback?.from, "agy");
    assert.match(d.last.cliFallback?.reason, /LEADER_AGY_BIN|not found/i);
    assert.match(d.stderr, /warning: falling back from agy to omp/);
    assert.match(d.last.input, /^omp --model /);
    assert.equal(j.job().rounds[0].worker.cliFallback?.from, "agy");
  });
});

describe("Req 1 & Req 2: 3-valued hook liveness and stopped-without-report escalation", () => {
  test("worker-status prioritizes hook activity (working, waiting_tool, idle_prompt, stopped) and never turns silence into exited", () => {
    const w = world();
    const now = Date.now();
    writeRegistry(w.config, { "terminal-h1": { leaderId: "terminal-1", cli: "agy", assignedAt: now - 3 * 3600_000 } });

    // 1. PreToolUse 2 hours ago -> still live + waiting_tool (silence NEVER proves exit).
    writeAgyHook(w.runs, "terminal-h1", {
      lastEvent: "PreToolUse",
      lastEventAt: new Date(now - 2 * 3600_000).toISOString(),
      state: "tool",
      tool: "run_command",
    });
    const rTool = status({ terminal: "terminal-h1", runsDir: w.runs, configDir: w.config, jobsRoot: w.jobs, sessionsDir: w.root, tools: 5, env: w.env }, now);
    assert.equal(rTool.code, 0);
    assert.equal(rTool.out.liveness, "live");
    assert.equal(rTool.out.state, "waiting_tool");
    assert.equal(rTool.out.source, "hook");
    assert.equal(rTool.out.lastTool, "run_command");
    assert.match(rTool.out.next, /wait/i);

    // 2. PreInvocation -> live + working
    writeAgyHook(w.runs, "terminal-h1", {
      lastEvent: "PreInvocation",
      lastEventAt: new Date(now - 10_000).toISOString(),
      state: "thinking",
    });
    const rWork = status({ terminal: "terminal-h1", runsDir: w.runs, configDir: w.config, jobsRoot: w.jobs, sessionsDir: w.root, tools: 5, env: w.env }, now);
    assert.equal(rWork.out.liveness, "live");
    assert.equal(rWork.out.state, "working");

    // 3. Stop -> live + stopped + actionable next
    writeAgyHook(w.runs, "terminal-h1", {
      lastEvent: "Stop",
      lastEventAt: new Date(now - 60_000).toISOString(),
      stopAt: new Date(now - 60_000).toISOString(),
      state: "idle",
    });
    const rStop = status({ terminal: "terminal-h1", runsDir: w.runs, configDir: w.config, jobsRoot: w.jobs, sessionsDir: w.root, tools: 5, env: w.env }, now);
    assert.equal(rStop.out.liveness, "live");
    assert.equal(rStop.out.state, "stopped");
    assert.match(rStop.out.next, /read|nudge|recycle/i);

    // 4. No hook file, silent for 3 hours -> unverifiable (NEVER exited)
    fs.rmSync(path.join(w.runs, "terminal-h1.agy.json"), { force: true });
    const rSilent = status({ terminal: "terminal-h1", runsDir: w.runs, configDir: w.config, jobsRoot: w.jobs, sessionsDir: w.root, tools: 5, env: w.env }, now);
    assert.equal(rSilent.out.liveness, "unverifiable");
    assert.notEqual(rSilent.out.liveness, "exited");
    assert.match(rSilent.out.next, /silence never proves exit/i);

    // 5. Removed from registry -> positive exit proof -> exited
    writeRegistry(w.config, {});
    const rGone = status({ terminal: "terminal-h1", cli: "agy", runsDir: w.runs, configDir: w.config, jobsRoot: w.jobs, sessionsDir: w.root, tools: 5, env: w.env }, now);
    assert.equal(rGone.out.liveness, "exited");
    assert.equal(rGone.out.state, "ended");
  });

  test("wait emits escalation {reason: stopped-without-report} after Stop/PostInvocation > 3 min without waiting for --stall-min", () => {
    const w = world();
    const fakeBin = makeFakeAgyBin(path.join(w.root, "bin"));
    writeRegistry(w.config, { "terminal-esc": { leaderId: "terminal-1", cli: "agy" } });
    const j = initAdhoc(w, "esc-job");
    const d = raw(w, ["dispatch", "--job", j.dir, "--worker", "terminal-esc"], { LEADER_AGY_BIN: fakeBin });
    assert.equal(d.code, 0, d.stderr);

    const dispatchedAt = Date.now() - 10 * 60_000;
    const stopAt = Date.now() - 4 * 60_000;
    j.patch((job) => {
      job.rounds[0].dispatchedAt = dispatchedAt;
    });
    writeAgyHook(w.runs, "terminal-esc", {
      lastEvent: "Stop",
      lastEventAt: new Date(stopAt).toISOString(),
      stopAt: new Date(stopAt).toISOString(),
      state: "idle",
    });

    // stall-min is 15, only 4 min elapsed since Stop -> escalates immediately (exit 11), does NOT wait for 15 min stall!
    const wEsc = raw(w, ["wait", "--job", j.dir, "--stall-min", "15", "--escalation-min", "3", "--poll-ms", "20", "--timeout-min", "0.02"]);
    assert.equal(wEsc.code, EXIT.ESCALATION, wEsc.stderr);
    assert.equal(wEsc.last.event, "escalation");
    assert.equal(wEsc.last.reason, "stopped-without-report");
    assert.equal(wEsc.last.liveness, "live");
    assert.equal(wEsc.last.state, "stopped");
    assert.equal(j.job().state, "dispatched"); // stays open, never auto-killed

    // wait-any also surfaces escalation immediately for PostInvocation > 3 min.
    const j2 = initAdhoc(w, "esc-job-2");
    writeRegistry(w.config, {
      "terminal-esc": { leaderId: "terminal-1", cli: "agy" },
      "terminal-esc2": { leaderId: "terminal-1", cli: "agy" },
    });
    const d2 = raw(w, ["dispatch", "--job", j2.dir, "--worker", "terminal-esc2"], { LEADER_AGY_BIN: fakeBin });
    assert.equal(d2.code, 0, d2.stderr);
    j2.patch((job) => {
      job.rounds[0].dispatchedAt = dispatchedAt;
    });
    writeAgyHook(w.runs, "terminal-esc2", {
      lastEvent: "PostInvocation",
      lastEventAt: new Date(stopAt).toISOString(),
      state: "idle",
    });
    const wa = raw(w, ["wait-any", "--leader", "terminal-1", "--stall-min", "15", "--escalation-min", "3", "--poll-ms", "20", "--timeout-min", "0.05"]);
    assert.equal(wa.code, EXIT.ESCALATION, wa.stderr);
    assert.equal(wa.last.event, "first");
    assert.equal(wa.last.firstEvent, "escalation");
    assert.equal(wa.last.reason, "stopped-without-report");
  });

  test("wait does NOT stall an agy worker whose hook state is waiting_tool even past --stall-min", () => {
    const w = world();
    const fakeBin = makeFakeAgyBin(path.join(w.root, "bin"));
    writeRegistry(w.config, { "terminal-wt": { leaderId: "terminal-1", cli: "agy" } });
    const j = initAdhoc(w, "wt-job");
    assert.equal(raw(w, ["dispatch", "--job", j.dir, "--worker", "terminal-wt"], { LEADER_AGY_BIN: fakeBin }).code, 0);
    const oldAt = Date.now() - 30 * 60_000;
    j.patch((job) => {
      job.rounds[0].dispatchedAt = oldAt;
    });
    writeAgyHook(w.runs, "terminal-wt", {
      lastEvent: "PreToolUse",
      lastEventAt: new Date(oldAt + 1000).toISOString(),
      toolStartedAt: new Date(oldAt + 1000).toISOString(),
      state: "tool",
      tool: "run_command",
    });
    // Should time out cleanly (3), NOT stall (9) and NOT die (6).
    const res = raw(w, ["wait", "--job", j.dir, "--stall-min", "15", "--poll-ms", "20", "--timeout-min", "0.002"]);
    assert.equal(res.code, EXIT.TIMEOUT, `expected timeout (3), got ${res.code}: ${res.stderr}`);
  });
});

describe("Req 3: close-worker and leader-job close refuse live working/waiting_tool or recent worktree edits", () => {
  test("closeWorkers refuses live working/waiting_tool pane and recently edited worktree; allows with --force --reason and logs to ledger", async () => {
    const w = world();
    const wt = fs.mkdtempSync(path.join(TEMP, "close-wt-"));
    fs.writeFileSync(path.join(wt, "edited.js"), "export const x = 1;\n");

    const j = initAdhoc(w, "close-guard-job");
    const fakeBin = makeFakeAgyBin(path.join(w.root, "bin"));
    writeRegistry(w.config, {
      "terminal-busy": { leaderId: "terminal-1", assignedAt: 1000 },
      "terminal-wt": { leaderId: "terminal-1", assignedAt: 2000 },
    });
    assert.equal(raw(w, ["dispatch", "--job", j.dir, "--worker", "terminal-wt", "--cwd", wt], { LEADER_AGY_BIN: fakeBin }).code, 0);

    writeAgyHook(w.runs, "terminal-busy", {
      lastEvent: "PreToolUse",
      lastEventAt: new Date().toISOString(),
      state: "tool",
      tool: "edit_file",
    });

    let closeCalls = 0;
    const ledger = [];
    const deps = {
      registry: () => JSON.parse(fs.readFileSync(path.join(w.config, "leader-terminals.json"), "utf8")),
      now: Date.now,
      sleep: async () => {},
      closeCall: async () => {
        closeCalls += 1;
        return { closed: true };
      },
      isOpen: async () => false,
      runFileExists: () => false,
      checkGuard: (id) => checkWorkerCloseGuard({ terminal: id, runsDir: w.runs, jobsRoot: w.jobs, env: w.env }),
      recordGone: (id, inc, meta) => ledger.push({ id, inc, meta }),
    };

    // Without --force: both refused, 0 close calls.
    const refused = await closeWorkers(["terminal-busy", "terminal-wt"], deps, { leader: "terminal-1" });
    assert.equal(refused.code, 4);
    assert.equal(closeCalls, 0);
    assert.equal(refused.results[0].result, "refused");
    assert.equal(refused.results[0].code, "WORKER_ACTIVE");
    assert.equal(refused.results[1].result, "refused");
    assert.equal(refused.results[1].code, "WORKTREE_RECENT_EDIT");

    // CLI parseArgs rejects --force without --reason.
    assert.throws(() => parseCloseArgs(["terminal-busy", "--leader", "terminal-1", "--force"], w.env), /--force requires --reason/);

    // With --force --reason: closes both and records reason in ledger.
    const forced = await closeWorkers(["terminal-busy", "terminal-wt"], deps, {
      leader: "terminal-1",
      force: true,
      reason: "owner requested abort",
    });
    assert.equal(forced.code, 0);
    assert.equal(closeCalls, 2);
    assert.equal(forced.results[0].result, "closed");
    assert.equal(forced.results[0].forced, true);
    assert.equal(forced.results[0].reason, "owner requested abort");
    assert.equal(ledger.length, 2);
    assert.equal(ledger[0].meta.forced, true);
    assert.equal(ledger[0].meta.reason, "owner requested abort");
  });

  test("leader-job close refuses closing job with active agy worker unless --force --reason is provided", () => {
    const w = world();
    const fakeBin = makeFakeAgyBin(path.join(w.root, "bin"));
    const j = initAdhoc(w, "close-job-guard");
    assert.equal(raw(w, ["dispatch", "--job", j.dir, "--worker", "terminal-cg"], { LEADER_AGY_BIN: fakeBin }).code, 0);
    writeAgyHook(w.runs, "terminal-cg", {
      lastEvent: "PreInvocation",
      lastEventAt: new Date().toISOString(),
      state: "thinking",
    });

    // Even with --force alone (missing --reason), active worker guard refuses close.
    const ref = raw(w, ["close", "--job", j.dir, "--force"]);
    assert.equal(ref.code, EXIT.REFUSED, ref.stderr);
    assert.match(ref.stderr, /refused closing job with active worker/);

    // With --force --reason: succeeds and persists closeForceOverride in job.json.
    const ok = raw(w, ["close", "--job", j.dir, "--force", "--reason", "job superseded"]);
    assert.equal(ok.code, 0, ok.stderr);
    assert.equal(j.job().state, "closed");
    assert.equal(j.job().closeForceOverride?.reason, "job superseded");
  });
});

describe("Req 4: worker note & worker done protocol", () => {
  test("worker note appends to progress.log (<=500 chars) without touching inbox.jsonl, and worker done lints report + emits worker_done", () => {
    const w = world();
    const fakeBin = makeFakeAgyBin(path.join(w.root, "bin"));
    const j = initAdhoc(w, "proto-job");
    const d = raw(w, ["dispatch", "--job", j.dir, "--worker", "terminal-p1"], { LEADER_AGY_BIN: fakeBin });
    assert.equal(d.code, 0, d.stderr);

    const inboxFile = path.join(w.root, "leader", "terminal-1", "inbox.jsonl");
    const cursorFile = path.join(w.root, "leader", "terminal-1", "inbox.cursor");

    // 1. worker note > 500 chars refused
    const tooLong = raw(w, ["worker", "note", "--job", j.dir, "--round", "1", "--text", "x".repeat(501)]);
    assert.equal(tooLong.code, EXIT.USAGE);

    // 2. worker note <= 500 chars appends to progress.log and does NOT touch inbox
    const note = raw(w, ["worker", "note", "--job", j.dir, "--round", "1", "--text", "scout finished, editing 2 files"]);
    assert.equal(note.code, 0, note.stderr);
    assert.equal(note.last.wake, false);
    assert.equal(fs.existsSync(inboxFile), false, "worker note must NOT wake or create inbox.jsonl");
    const logText = fs.readFileSync(note.last.progressLog, "utf8");
    assert.match(logText, /r1 note scout finished, editing 2 files/);

    // 3. worker done with invalid report is refused (exit 1) and does not emit inbox event
    const badReport = path.join(j.dir, "bad.report.md");
    fs.writeFileSync(badReport, "not a valid report\n");
    const badDone = raw(w, ["worker", "done", "--job", j.dir, "--round", "1", "--outcome", "succeeded", "--report", badReport, "--inbox-file", inboxFile]);
    assert.equal(badDone.code, EXIT.CHECK_FAILED);
    assert.equal(fs.existsSync(inboxFile), false);

    // 4. worker done with valid report passes lint-report and appends worker_done wake event to inbox.jsonl
    const goodReport = d.last.reportPath;
    fs.writeFileSync(
      goodReport,
      `STATUS: DONE\n\nsummary ok\n\n\`\`\`json\n${JSON.stringify({
        schema: "leader-report/1",
        status: "DONE",
        job: j.job().job,
        key: j.job().slug,
        round: 1,
        summary: "done",
        files: ["a.js"],
        evidence: ["test pass"],
        notChecked: [],
      }, null, 2)}\n\`\`\`\n`,
    );
    const notify = (file, outcome = "succeeded") => raw(w, [
      "worker", "done", "--job", j.dir, "--round", "1", "--outcome", outcome, "--report", file, "--inbox-file", inboxFile,
    ]);
    fs.copyFileSync(goodReport, badReport);
    assert.equal(notify(badReport).code, EXIT.CHECK_FAILED, "a valid draft outside reportPath must not wake the Leader");
    assert.equal(notify(goodReport, "failed").code, EXIT.CHECK_FAILED, "DONE is not a failed round");
    const old = new Date(j.job().rounds[0].dispatchedAt - 10_000);
    fs.utimesSync(goodReport, old, old);
    assert.equal(notify(goodReport).code, EXIT.CHECK_FAILED, "a stale report is not a new handoff");
    assert.equal(fs.existsSync(inboxFile), false);
    fs.utimesSync(goodReport, new Date(), new Date());
    const okDone = notify(goodReport);
    assert.equal(okDone.code, 0, okDone.stderr);
    assert.equal(okDone.last.outcome, "succeeded");
    assert.equal(okDone.last.wake, true);

    const events = readInbox(inboxFile);
    assert.equal(events.length, 1);
    assert.equal(events[0].kind, "worker_done");
    assert.equal(events[0].wake, true);
    assert.equal(events[0].outcome, "succeeded");
    assert.equal(events[0].round, 1);

    // Readable by leader-wake inbox batch
    const batch = readInboxBatch({ inboxFile, cursorFile, leader: "terminal-1", peek: true, wakeOnly: true });
    assert.equal(batch.count, 1);
    assert.equal(batch.events[0].kind, "worker_done");
  });
});

describe("Req 5: leader-job read prioritizes agy transcript and falls back to ANSI-stripped pane buffer", () => {
  test("read uses agy transcript when found (no tool args/secrets leaked) and falls back to ANSI-stripped pane buffer", () => {
    const w = world();
    const fakeBin = makeFakeAgyBin(path.join(w.root, "bin"));
    const j = initAdhoc(w, "read-job");
    const d = raw(w, ["dispatch", "--job", j.dir, "--worker", "terminal-r1"], { LEADER_AGY_BIN: fakeBin });
    assert.equal(d.code, 0, d.stderr);

    // 1. Transcript path resolved via agyDataDir + hook conversationId
    const agyData = path.join(w.root, "agy-data");
    const convId = "conv-read-1";
    const tFile = path.join(agyData, "brain", convId, ".system_generated", "logs", "transcript.jsonl");
    fs.mkdirSync(path.dirname(tFile), { recursive: true });
    fs.writeFileSync(
      tFile,
      [
        JSON.stringify({ prompt: d.last.promptPath }),
        JSON.stringify({ toolCall: { name: "run_command", args: { CommandLine: "echo SUPER_SECRET_TOOL_ARG" } } }),
        JSON.stringify({ planner_response: { response: "Step 1 done with key sk-live-secret1234567890" } }),
        JSON.stringify({ assistant_message: "Step 2 tests passed" }),
      ].join("\n") + "\n",
    );
    writeAgyHook(w.runs, "terminal-r1", {
      conversationId: convId,
      lastEvent: "PostToolUse",
      lastEventAt: new Date().toISOString(),
      state: "thinking",
    });

    const r1 = raw(w, ["read", "--job", j.dir, "--round", "1", "--limit", "5", "--agy-data-dir", agyData]);
    assert.equal(r1.code, 0, r1.stderr);
    assert.equal(r1.last.source, "transcript");
    assert.equal(r1.last.sessionId, convId);
    const joined = r1.last.lines.join("\n");
    assert.match(joined, /\[tool\] run_command/);
    assert.match(joined, /Step 2 tests passed/);
    assert.ok(!joined.includes("SUPER_SECRET_TOOL_ARG"), "tool args must never leak");
    assert.ok(!joined.includes("sk-live-secret1234567890"), "secrets must be redacted");
    assert.match(joined, /\[REDACTED\]/);

    // 2. Fallback to ANSI-stripped pane buffer when no transcript exists
    fs.rmSync(agyData, { recursive: true, force: true });
    const snapFile = path.join(w.root, "pane-snap.json");
    fs.writeFileSync(
      snapFile,
      JSON.stringify({
        sessions: [
          {
            id: "terminal-r1",
            state: "running",
            buffer: "\x1b[32mLine 1 ok\x1b[0m\r\n\x1b[31mBearer superSecretTokenValue12345\x1b[0m\r\nLine 3 final\r\n",
          },
        ],
      }),
    );
    const r2 = raw(w, ["read", "--job", j.dir, "--round", "1", "--limit", "2", "--agy-data-dir", agyData], {
      AGY_PANE_SNAPSHOT_FILE: snapFile,
    });
    assert.equal(r2.code, 0, r2.stderr);
    assert.equal(r2.last.source, "pane");
    assert.equal(r2.last.lines.length, 2);
    assert.ok(!r2.last.lines.join("\n").includes("\x1b["), "ANSI escape codes must be stripped");
    assert.ok(!r2.last.lines.join("\n").includes("superSecretTokenValue12345"), "secrets in pane must be redacted");
    assert.equal(r2.last.lines[1], "Line 3 final");
  });
});

describe("Req 6: LEADER_MAX_LIVE_WORKERS capacity cap on fresh dispatch", () => {
  test("refuses new pane with exit 12 (CAPACITY) at cap, allows override with --allow-busy-host --reason", () => {
    const w = world();
    const fakeBin = makeFakeAgyBin(path.join(w.root, "bin"));
    const env = { LEADER_AGY_BIN: fakeBin, LEADER_MAX_LIVE_WORKERS: "2" };
    writeRegistry(w.config, {
      "terminal-c1": { leaderId: "terminal-1", cli: "agy" },
      "terminal-c2": { leaderId: "terminal-1", cli: "agy" },
      "terminal-c3": { leaderId: "terminal-1", cli: "agy" },
    });

    const j1 = initAdhoc(w, "cap-1", env);
    const j2 = initAdhoc(w, "cap-2", env);
    const j3 = initAdhoc(w, "cap-3", env);

    assert.equal(raw(w, ["dispatch", "--job", j1.dir, "--worker", "terminal-c1"], env).code, 0);
    assert.equal(raw(w, ["dispatch", "--job", j2.dir, "--worker", "terminal-c2"], env).code, 0);

    // 3rd live worker hits cap (2) -> exit 12 CAPACITY
    const blocked = raw(w, ["dispatch", "--job", j3.dir, "--worker", "terminal-c3"], env);
    assert.equal(blocked.code, EXIT.CAPACITY, blocked.stderr);
    assert.equal(blocked.last.errorCode, "CAPACITY");
    assert.equal(blocked.last.liveCount, 2);
    assert.equal(blocked.last.maxLiveWorkers, 2);

    // --allow-busy-host without --reason -> exit 2 USAGE
    const noReason = raw(w, ["dispatch", "--job", j3.dir, "--worker", "terminal-c3", "--allow-busy-host"], env);
    assert.equal(noReason.code, EXIT.USAGE);

    // --allow-busy-host --reason -> succeeds and stores override on round
    const allowed = raw(w, ["dispatch", "--job", j3.dir, "--worker", "terminal-c3", "--allow-busy-host", "--reason", "urgent hotfix"], env);
    assert.equal(allowed.code, 0, allowed.stderr);
    assert.equal(allowed.last.allowBusyHost?.reason, "urgent hotfix");
    assert.equal(j3.job().rounds[0].allowBusyHost?.reason, "urgent hotfix");
  });
});
