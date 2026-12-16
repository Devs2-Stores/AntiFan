// leader-job-r2-kaizen.test.mjs - Round 2 kaizen TDD suite:
// - Task 2 (Hạng 4): quick-dispatch, help/worker-status aliases, fill-task --replace-task, Agy followup auto-send
// - Task 3 (Hạng 9): worker done --files, lint-fail progress log, verify-adhoc skipped exit 0
// - Task 4 (Hạng 2): fast restart-death detection via instance-boots.jsonl + recovery hints

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, describe, test } from "node:test";

import { CLI, cleanup, cli, initJob, world, writeReport } from "./leader-job-cli-helpers.mjs";
import * as lj from "../../scripts/leader/leader-job.mjs";

after(cleanup);

function runCliRaw(w, args, envExtra = {}) {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env: { ...w.env, ...envExtra } });
  const lines = r.stdout
    .split("\n")
    .filter((l) => l.startsWith("{"))
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
  return { code: r.status, lines, last: lines.at(-1), stdout: r.stdout, stderr: r.stderr };
}

function registerWorkers(w, workers) {
  fs.writeFileSync(
    path.join(w.config, "leader-terminals.json"),
    JSON.stringify({ schema: 1, leaders: ["terminal-1"], workers }, null, 2),
  );
}

describe("Round 2 Task 2 (Hạng 4): quick-dispatch, aliases, fill-task --replace-task, Agy followup auto-send", () => {
  test("help and worker-status aliases work through leader-job.mjs", () => {
    const w = world();
    const h = runCliRaw(w, ["help"]);
    assert.equal(h.code, 0, h.stderr);
    assert.match(h.stdout, /leader-job\.mjs/i);
    assert.match(h.stdout, /quick-dispatch/i);

    const ws = runCliRaw(w, ["worker-status", "--terminal", "terminal-nonexistent-99", "--runs-dir", w.runs]);
    assert.notEqual(ws.stderr.includes("unknown command"), true, `worker-status should forward, got: ${ws.stderr}`);
    assert.ok(ws.stdout.includes("terminal-nonexistent-99") || ws.stdout.includes("NO_RUN_FILE"), `unexpected worker-status stdout: ${ws.stdout}`);
  });

  test("fill-task --replace-task updates # Việc after {{TASK}} was already filled while keeping default refusal", () => {
    const w = world();
    const j = initJob(w, "replace-task-job");
    const task1 = path.join(w.root, "t1.md");
    const task2 = path.join(w.root, "t2.md");
    fs.writeFileSync(task1, "Nhiem vu cu 1.\n");
    fs.writeFileSync(task2, "Nhiem vu moi 2 sau khi bo sung.\n");

    assert.equal(cli(w, ["fill-task", "--job", j.dir, "--task-file", task1]).code, 0);
    // Without --replace-task -> still refused (exit 4).
    const refused = cli(w, ["fill-task", "--job", j.dir, "--task-file", task2]);
    assert.equal(refused.code, 4);

    // With --replace-task -> succeeds and replaces # Việc body cleanly.
    const replaced = cli(w, ["fill-task", "--job", j.dir, "--task-file", task2, "--replace-task"]);
    assert.equal(replaced.code, 0, replaced.stderr);
    assert.equal(replaced.last.replaced, true);
    const promptText = fs.readFileSync(path.join(j.dir, `${j.job().slug}.prompt.md`), "utf8");
    assert.ok(promptText.includes("Nhiem vu moi 2 sau khi bo sung."), "new task text must appear");
    assert.ok(!promptText.includes("Nhiem vu cu 1."), "old task text must be replaced");

    // Inline --task with --replace-task also works.
    const inlineRep = cli(w, ["fill-task", "--job", j.dir, "--task", "Nhiem vu inline thu 3.", "--replace-task"]);
    assert.equal(inlineRep.code, 0, inlineRep.stderr);
    const promptText2 = fs.readFileSync(path.join(j.dir, `${j.job().slug}.prompt.md`), "utf8");
    assert.ok(promptText2.includes("Nhiem vu inline thu 3."));
    assert.ok(!promptText2.includes("Nhiem vu moi 2 sau khi bo sung."));
  });

  test("quick-dispatch performs init + fill-task + dispatch in one atomic CLI command and preserves RAM/CPU gates", () => {
    const w = world();
    registerWorkers(w, {
      "terminal-qd-1": { leaderId: "terminal-1", ownerKey: "project:demo", title: "qd-1" },
    });
    const r = runCliRaw(w, [
      "quick-dispatch",
      "--slug",
      "qd-smoke",
      "--title",
      "Quick dispatch smoke test",
      "--task",
      "Kiem tra cau hinh va ghi bao cao gon.",
      "--worker",
      "terminal-qd-1",
      "--cli",
      "agy",
      "--tier",
      "mechanical",
      "--no-send",
    ]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.last.cmd, "quick-dispatch");
    assert.equal(r.last.ok, true);
    assert.equal(r.last.worker, "terminal-qd-1");
    assert.equal(r.last.round, 1);
    assert.ok(fs.existsSync(path.join(r.last.jobDir, "job.json")));
    const promptBody = fs.readFileSync(r.last.promptPath, "utf8");
    assert.ok(promptBody.includes("Kiem tra cau hinh va ghi bao cao gon."));
    assert.ok(!promptBody.includes("{{TASK}}"));
    const job = JSON.parse(fs.readFileSync(path.join(r.last.jobDir, "job.json"), "utf8"));
    assert.equal(job.state, "dispatched");
    assert.equal(job.rounds.length, 1);

    // RAM/CPU gate must STILL be enforced on quick-dispatch (low free RAM -> queued or refused, never bypassed).
    registerWorkers(w, {
      "terminal-qd-1": { leaderId: "terminal-1", ownerKey: "project:demo", title: "qd-1" },
      "terminal-qd-2": { leaderId: "terminal-1", ownerKey: "project:demo", title: "qd-2" },
    });
    const busy = runCliRaw(
      w,
      [
        "quick-dispatch",
        "--slug",
        "qd-busy",
        "--task",
        "Kiem tra RAM gate.",
        "--worker",
        "terminal-qd-2",
        "--cli",
        "agy",
        "--tier",
        "mechanical",
        "--no-queue",
        "--no-send",
      ],
      {
        ANTIFAN_SPAWN_PROBE_TEST_OVERRIDE: JSON.stringify({ freeMb: 200, totalMb: 16384, cpuPct: 95, lagMs: 20 }),
        ANTIFAN_LEADER_MAX_CPU: "80",
      },
    );
    assert.equal(busy.code, 9, `expected load-refused (exit 9) under RAM/CPU gate, got code=${busy.code} out=${busy.stdout} err=${busy.stderr}`);
    assert.equal(busy.last.event, "load-refused");
    assert.ok(busy.last.jobDir, "refusal must report created jobDir");

    // Without --no-queue under busy host -> enters FIFO spawn queue cleanly (queued: true).
    const queued = runCliRaw(
      w,
      [
        "quick-dispatch",
        "--slug",
        "qd-queued",
        "--task",
        "Kiem tra auto-queue khi may ban.",
        "--worker",
        "terminal-qd-2",
        "--cli",
        "agy",
        "--tier",
        "mechanical",
        "--no-send",
      ],
      {
        ANTIFAN_SPAWN_PROBE_TEST_OVERRIDE: JSON.stringify({ freeMb: 200, totalMb: 16384, cpuPct: 95, lagMs: 20 }),
        ANTIFAN_LEADER_MAX_CPU: "80",
      },
    );
    assert.equal(queued.code, 0, queued.stderr);
    assert.equal(queued.last.cmd, "quick-dispatch");
    assert.equal(queued.last.queued, true);
    assert.ok(queued.last.ticketId, "queued quick-dispatch must return ticketId");
  });

  test("quick-dispatch --auto-create-worker creates worker pane, dispatches and sends in 1 call (in-process seam)", async () => {
    const w = world();
    const saved = {};
    for (const k of Object.keys(w.env)) {
      saved[k] = process.env[k];
      process.env[k] = w.env[k];
    }
    const createdCalls = [];
    const sentCalls = [];
    let emitted = null;
    try {
      const flags = new Map([
        ["slug", ["qd-auto"]],
        ["title", ["Auto create worker test"]],
        ["task", ["Chay task tu dong tao worker."]],
        ["auto-create-worker", [true]],
        ["cwd", [w.root]],
        ["cli", ["agy"]],
        ["tier", ["mechanical"]],
      ]);
      const code = await lj.cmdQuickDispatch(flags, {
        suppressEmit: true,
        onEmit: (obj) => {
          emitted = obj;
        },
        createWorker: async (args) => {
          createdCalls.push(args);
          registerWorkers(w, {
            "terminal-auto-77": { leaderId: "terminal-1", ownerKey: "project:demo", title: args.title },
          });
          return { sessionId: "terminal-auto-77", cwd: args.cwd, workerOf: "terminal-1" };
        },
        paneProbe: async () => ({ ok: true, buffer: "PS E:\\Work> " }),
        sendInput: async (payload) => {
          sentCalls.push(payload);
          return { written: true, writtenAt: Date.now() };
        },
      });
      assert.equal(code, 0);
      assert.equal(createdCalls.length, 1);
      assert.equal(emitted?.cmd, "quick-dispatch");
      assert.equal(emitted?.ok, true);
      assert.equal(emitted?.worker, "terminal-auto-77");
      assert.equal(emitted?.workerCreated, true);
      assert.equal(emitted?.sent, true);
      assert.equal(sentCalls.length, 1);
      assert.equal(sentCalls[0].sessionId, "terminal-auto-77");
      assert.match(sentCalls[0].input, /launch-r1\.ps1"\r$/);
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  test("dispatch --kind followup on Agy pane auto-sends {input} and honors --no-send", async () => {
    const w = world();
    registerWorkers(w, {
      "terminal-agy-fu": { leaderId: "terminal-1", ownerKey: "project:demo", title: "fu" },
    });
    const j = initJob(w, "agy-fu-auto");
    const p1 = path.join(w.root, "p1.md");
    const p2 = path.join(w.root, "p2.md");
    fs.writeFileSync(p1, "Vong 1. issue 1 host Taiz shop s.example.\nGhi report vao {{REPORT_PATH}}\n");
    fs.writeFileSync(p2, "Vong 2 followup. issue 1 host Taiz shop s.example.\nGhi report vao {{REPORT_PATH}}\n");
    assert.equal(
      runCliRaw(w, ["dispatch", "--job", j.dir, "--worker", "terminal-agy-fu", "--prompt", p1, "--kind", "work", "--cli", "agy", "--tier", "mechanical", "--no-send"]).code,
      0,
    );
    writeReport(j, 1);
    assert.equal(runCliRaw(w, ["validate-report", "--job", j.dir, "--round", "1"]).code, 0);

    const saved = {};
    for (const k of Object.keys(w.env)) {
      saved[k] = process.env[k];
      process.env[k] = w.env[k];
    }
    const sentCalls = [];
    let emitted = null;
    try {
      const flags = new Map([
        ["job", [j.dir]],
        ["worker", ["terminal-agy-fu"]],
        ["prompt", [p2]],
        ["kind", ["followup"]],
        ["cli", ["agy"]],
        ["tier", ["mechanical"]],
      ]);
      const code = await lj.cmdDispatch(flags, {
        suppressEmit: true,
        onEmit: (obj) => {
          emitted = obj;
        },
        sendInput: async (payload) => {
          sentCalls.push(payload);
          return { written: true, writtenAt: 1700000123456 };
        },
      });
      assert.equal(code, 0);
      assert.equal(emitted?.mode, "followup");
      assert.equal(emitted?.sent, true);
      assert.equal(emitted?.writtenAt, 1700000123456);
      assert.equal(sentCalls.length, 1);
      assert.equal(sentCalls[0].sessionId, "terminal-agy-fu");
      assert.ok(sentCalls[0].input.endsWith("\r"), "Agy followup input must end with CR");
      assert.match(sentCalls[0].input, /\.r2\.report\.md/);
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});

describe("Round 2 Task 3 (Hạng 9): worker done --files, lint-fail progress log, verify-adhoc skipped exit 0", () => {
  function setupAdhocAgy(w, slug, worker = "terminal-h9-1") {
    registerWorkers(w, {
      [worker]: { leaderId: "terminal-1", ownerKey: "project:demo", title: slug },
    });
    const r = runCliRaw(w, [
      "quick-dispatch",
      "--slug",
      slug,
      "--title",
      `Adhoc ${slug}`,
      "--task",
      "Sua nho va bao cao gon.",
      "--worker",
      worker,
      "--cli",
      "agy",
      "--tier",
      "mechanical",
      "--no-send",
    ]);
    assert.equal(r.code, 0, r.stderr);
    return r.last;
  }

  test("worker done inline accepts repeatable and comma-separated --files, rejects combining --no-files and --files", () => {
    const w = world();
    const s = setupAdhocAgy(w, "inline-files", "terminal-h9-f1");
    const inboxFile = path.join(w.root, "leader", "terminal-1", "inbox.jsonl");

    // Combining --no-files and --files must be rejected (exit 2) without writing report.
    const conflict = runCliRaw(w, [
      "worker", "done",
      "--job", s.jobDir,
      "--round", "1",
      "--outcome", "succeeded",
      "--report", s.reportPath,
      "--no-files",
      "--files", "scripts/leader/leader-job.mjs",
      "--summary", "Xung dot co.",
      "--evidence", "node --test -> pass",
      "--not-checked", "none",
      "--inbox-file", inboxFile,
    ]);
    assert.equal(conflict.code, 2, conflict.stderr);
    assert.equal(fs.existsSync(s.reportPath), false);

    // Valid repeatable + comma-separated --files creates valid leader-report/1 in 1 call.
    const ok = runCliRaw(w, [
      "worker", "done",
      "--job", s.jobDir,
      "--round", "1",
      "--outcome", "succeeded",
      "--report", s.reportPath,
      "--files", "scripts/leader/leader-job.mjs,scripts/leader/worker-protocol.mjs",
      "--files", "test/unit/leader-job-r2-kaizen.test.mjs",
      "--summary", "Da sua xong 3 file theo yeu cau.",
      "--evidence", "node --test -> 5/5 pass",
      "--not-checked", "chua restart app",
      "--inbox-file", inboxFile,
    ]);
    assert.equal(ok.code, 0, ok.stderr);
    assert.equal(ok.last.inlineReport, true);
    const body = fs.readFileSync(s.reportPath, "utf8");
    const m = body.match(/```json\s*([\s\S]*?)\s*```/);
    assert.ok(m, "report must contain json block");
    const payload = JSON.parse(m[1]);
    assert.deepEqual(payload.files, [
      "scripts/leader/leader-job.mjs",
      "scripts/leader/worker-protocol.mjs",
      "test/unit/leader-job-r2-kaizen.test.mjs",
    ]);
    assert.equal(runCliRaw(w, ["validate-report", "--job", s.jobDir, "--round", "1"]).code, 0);
  });

  test("worker done logs lint-fail line to <slug>.progress.log on draft or inline lint errors", () => {
    const w = world();
    const s = setupAdhocAgy(w, "lint-fail-log", "terminal-h9-l1");
    const inboxFile = path.join(w.root, "leader", "terminal-1", "inbox.jsonl");
    const draft = path.join(s.jobDir, "lint-fail-log.report.md.draft.md");
    // Missing notChecked -> triggers lint failure.
    fs.writeFileSync(
      draft,
      `STATUS: DONE\n\`\`\`json\n${JSON.stringify({
        schema: "leader-report/1",
        status: "DONE",
        job: s.job,
        round: 1,
        summary: "Thieu notChecked",
        files: [],
        evidence: ["cmd -> ok"],
      })}\n\`\`\`\n`,
    );
    const bad = runCliRaw(w, [
      "worker", "done",
      "--job", s.jobDir,
      "--round", "1",
      "--outcome", "succeeded",
      "--report", s.reportPath,
      "--from", draft,
      "--inbox-file", inboxFile,
    ]);
    assert.equal(bad.code, 1, `expected CHECK_FAILED (1), got ${bad.code}: ${bad.stderr}`);
    assert.equal(fs.existsSync(s.reportPath), false, "failed lint must not publish report");
    const progressPath = path.join(s.jobDir, "lint-fail-log.progress.log");
    assert.equal(fs.existsSync(progressPath), true, "lint failure must append progress log");
    const logText = fs.readFileSync(progressPath, "utf8");
    assert.match(logText, /r1 lint-fail/i);
    assert.match(logText, /notChecked/i);
  });

  test("verify-adhoc returns exit 0 with skipped:true when report has no verify array, and fails exit 2 only with --require-verify", () => {
    const w = world();
    const s = setupAdhocAgy(w, "verify-no-arr", "terminal-h9-v1");
    const inboxFile = path.join(w.root, "leader", "terminal-1", "inbox.jsonl");
    const wd = runCliRaw(w, [
      "worker", "done",
      "--job", s.jobDir,
      "--round", "1",
      "--outcome", "succeeded",
      "--report", s.reportPath,
      "--no-files",
      "--summary", "Chi doc xong, khong co verify array.",
      "--evidence", "rg -> 0 matches",
      "--not-checked", "khong co",
      "--inbox-file", inboxFile,
    ]);
    assert.equal(wd.code, 0, wd.stderr);

    const va = runCliRaw(w, ["verify-adhoc", "--job", s.jobDir, "--round", "1"]);
    assert.equal(va.code, 0, va.stderr);
    assert.equal(va.last.cmd, "verify-adhoc");
    assert.equal(va.last.ok, true);
    assert.equal(va.last.skipped, true);
    assert.equal(va.last.reason, "no_verify_entries");
    assert.deepEqual(va.last.results, []);

    const vaStrict = runCliRaw(w, ["verify-adhoc", "--job", s.jobDir, "--round", "1", "--require-verify"]);
    assert.equal(vaStrict.code, 2, vaStrict.stderr);
  });
});

describe("Round 2 Task 4 (Hạng 2): fast restart-death detection & recovery hint (<=5s)", () => {
  function writeBootJournal(dataRoot, entries) {
    const file = path.join(dataRoot, "runtime", "instance-boots.jsonl");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, entries.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
    return file;
  }

  function writePaneSnap(snapDir, terminal, obj) {
    fs.mkdirSync(snapDir, { recursive: true });
    fs.writeFileSync(path.join(snapDir, `${terminal}.json`), JSON.stringify(obj), "utf8");
  }

  test("repro 21:44:32 restart: gotLock:true boot + restored/bare-shell/generation-changed pane wakes worker-dead in <2s with recovery hint (bypassing 60s dialogCheck & 15m stall)", () => {
    const scenarios = [
      { name: "restored-banner", buffer: "─────── Session restored ───────\nPS E:\\Work> ", roundGen: null, paneGen: null },
      { name: "bare-shell-only", buffer: "Windows PowerShell\nPS E:\\Work\\apps\\AntiFan> ", roundGen: null, paneGen: null },
      { name: "generation-bumped", buffer: "Running step...", roundGen: 1, paneGen: 2 },
    ];

    for (const sc of scenarios) {
      const w = world();
      const snapDir = path.join(w.root, "snaps");
      const worker = `terminal-rst-${sc.name}`;
      registerWorkers(w, {
        [worker]: { leaderId: "terminal-1", ownerKey: "project:demo", title: sc.name },
      });
      const r = runCliRaw(w, [
        "quick-dispatch",
        "--slug",
        `rst-${sc.name.slice(0, 12)}`,
        "--title",
        `Restart ${sc.name}`,
        "--task",
        "Kiem tra restart.",
        "--worker",
        worker,
        "--cli",
        "agy",
        "--tier",
        "mechanical",
        "--no-send",
      ]);
      assert.equal(r.code, 0, r.stderr);
      const jobDir = r.last.jobDir;
      const jobFile = path.join(jobDir, "job.json");
      const jobObj = JSON.parse(fs.readFileSync(jobFile, "utf8"));
      const dispatchedAt = Date.now() - 5_000;
      jobObj.rounds[0].dispatchedAt = dispatchedAt;
      jobObj.rounds[0].dispatchedBootAt = dispatchedAt - 10_000;
      if (sc.roundGen !== null) jobObj.rounds[0].sessionGeneration = sc.roundGen;
      fs.writeFileSync(jobFile, JSON.stringify(jobObj, null, 2));

      // Worker had written a progress note before restart.
      const progPath = path.join(jobDir, `${jobObj.slug}.progress.log`);
      fs.writeFileSync(progPath, `${new Date(dispatchedAt + 500).toISOString()} r1 note scout: found 3 files\n`, "utf8");
      const oldTime = new Date(dispatchedAt + 500);
      fs.utimesSync(progPath, oldTime, oldTime);

      // AntiFan main booted AFTER dispatchedAt with gotLock: true.
      const bootIso = new Date(dispatchedAt + 2_000).toISOString();
      writeBootJournal(w.root, [
        { iso: new Date(dispatchedAt - 10_000).toISOString(), pid: 1001, gotLock: true },
        { iso: bootIso, pid: 8156, gotLock: null },
        { iso: bootIso, pid: 8156, gotLock: true },
      ]);
      writePaneSnap(snapDir, worker, {
        cwd: w.root,
        buffer: sc.buffer,
        ...(sc.paneGen !== null ? { sessionGeneration: sc.paneGen } : {}),
      });

      const t0 = Date.now();
      const res = runCliRaw(
        w,
        [
          "wait",
          "--job",
          jobDir,
          "--poll-ms",
          "20",
          "--dialog-check-sec",
          "60",
          "--stall-min",
          "15",
          "--timeout-min",
          "0.05",
        ],
        { LEADER_PANE_SNAPSHOT_DIR: snapDir },
      );
      const elapsedMs = Date.now() - t0;
      assert.equal(res.code, 6, `${sc.name}: expected EXIT.WORKER_DEAD (6), got ${res.code} in ${elapsedMs}ms out=${res.stdout} err=${res.stderr}`);
      assert.ok(elapsedMs < 3000, `${sc.name}: restart detection took ${elapsedMs}ms (must be <3000ms)`);
      const ev = res.lines.find((e) => e.event === "worker-dead");
      assert.ok(ev, `${sc.name}: must emit worker-dead`);
      assert.equal(ev.restarted, true);
      assert.ok(ev.recovery?.progressLog?.endsWith(`${jobObj.slug}.progress.log`));
      assert.match(ev.recovery?.lastProgressLine ?? "", /found 3 files/);
      assert.match(ev.recovery?.retryCommand ?? "", /--retry-of 1/);
      const savedJob = JSON.parse(fs.readFileSync(jobFile, "utf8"));
      assert.equal(savedJob.state, "worker_dead");
      assert.equal(savedJob.rounds[0].restarted, true);
    }
  });

  test("negative: gotLock:false boot or live surviving Agy pane after restart is NOT falsely marked dead", () => {
    const w = world();
    const snapDir = path.join(w.root, "snaps");
    const worker = "terminal-rst-alive";
    registerWorkers(w, {
      [worker]: { leaderId: "terminal-1", ownerKey: "project:demo", title: "alive" },
    });
    const r = runCliRaw(w, [
      "quick-dispatch",
      "--slug",
      "rst-alive",
      "--title",
      "Restart alive test",
      "--task",
      "Song sot sau restart.",
      "--worker",
      worker,
      "--cli",
      "agy",
      "--tier",
      "mechanical",
      "--no-send",
    ]);
    assert.equal(r.code, 0, r.stderr);
    const jobDir = r.last.jobDir;
    const jobFile = path.join(jobDir, "job.json");
    const jobObj = JSON.parse(fs.readFileSync(jobFile, "utf8"));
    const dispatchedAt = Date.now() - 5_000;
    jobObj.rounds[0].dispatchedAt = dispatchedAt;
    jobObj.rounds[0].dispatchedBootAt = dispatchedAt - 10_000;
    fs.writeFileSync(jobFile, JSON.stringify(jobObj, null, 2));

    // Case 1: gotLock: false (quit probe / secondary instance) + bare shell snap -> must NOT mark dead.
    writeBootJournal(w.root, [
      { iso: new Date(dispatchedAt + 1_000).toISOString(), pid: 9999, gotLock: false },
    ]);
    writePaneSnap(snapDir, worker, { cwd: w.root, buffer: "PS E:\\Work> " });
    const res1 = runCliRaw(
      w,
      [
        "wait",
        "--job",
        jobDir,
        "--poll-ms",
        "20",
        "--dialog-check-sec",
        "60",
        "--stall-min",
        "15",
        "--timeout-min",
        "0.003",
      ],
      { LEADER_PANE_SNAPSHOT_DIR: snapDir },
    );
    assert.equal(res1.code, 3, `gotLock:false must not trigger worker-dead, got ${res1.code} ${res1.stdout}`);
    assert.equal(JSON.parse(fs.readFileSync(jobFile, "utf8")).state, "dispatched");

    // Case 2: real gotLock: true restart, but Agy TUI survived in daemon-host -> NOT marked dead.
    writeBootJournal(w.root, [
      { iso: new Date(dispatchedAt + 2_000).toISOString(), pid: 8156, gotLock: true },
    ]);
    writePaneSnap(snapDir, worker, { cwd: w.root, buffer: "⠋ Working on step 2 (esc to interrupt)\n> " });
    const res2 = runCliRaw(
      w,
      [
        "wait",
        "--job",
        jobDir,
        "--poll-ms",
        "20",
        "--dialog-check-sec",
        "60",
        "--stall-min",
        "15",
        "--timeout-min",
        "0.003",
      ],
      { LEADER_PANE_SNAPSHOT_DIR: snapDir },
    );
    assert.equal(res2.code, 3, `surviving Agy pane after restart must stay dispatched, got ${res2.code} ${res2.stdout}`);
    assert.equal(JSON.parse(fs.readFileSync(jobFile, "utf8")).state, "dispatched");
  });
});

describe("Round 3 fixes: quick-dispatch, cmdAnswer safety, cmdWait restart probe, fresh-pane prompt wait & verify", () => {
  test("R3-3: quick-dispatch --auto-create-worker passes name (not title), runs after init/fill-task, and cancels orphan ticket on queued:true", async () => {
    const w = world();
    const saved = {};
    for (const k of Object.keys(w.env)) {
      saved[k] = process.env[k];
      process.env[k] = w.env[k];
    }
    try {
      // 1. Missing --task-file fails BEFORE createWorker is ever invoked (no orphan pane).
      let createdOnBadTask = 0;
      await assert.rejects(
        () =>
          lj.cmdQuickDispatch(
            new Map([
              ["slug", ["qd-bad-task"]],
              ["task-file", [path.join(w.root, "does-not-exist.md")]],
              ["auto-create-worker", [true]],
              ["cwd", [w.root]],
            ]),
            {
              suppressEmit: true,
              createWorker: async () => {
                createdOnBadTask += 1;
                return { sessionId: "terminal-should-not-mint" };
              },
            },
          ),
        /task-file|ENOENT|not found|does not exist/i,
      );
      assert.equal(createdOnBadTask, 0, "must not create worker pane when init/fill-task fails");

      // 2. Passes `name` (not `title`) and `queue: false` to createWorker.
      const seenCreateArgs = [];
      const flagsOk = new Map([
        ["slug", ["qd-name-check"]],
        ["worker-title", ["my-worker-name"]],
        ["task", ["Kiem tra truyen name."]],
        ["auto-create-worker", [true]],
        ["cwd", [w.root]],
        ["cli", ["agy"]],
        ["tier", ["mechanical"]],
        ["no-send", [true]],
      ]);
      const codeOk = await lj.cmdQuickDispatch(flagsOk, {
        suppressEmit: true,
        createWorker: async (args) => {
          seenCreateArgs.push(args);
          registerWorkers(w, {
            "terminal-r3-name": { leaderId: "terminal-1", ownerKey: "project:demo", title: args.name },
          });
          return { sessionId: "terminal-r3-name", cwd: args.cwd, workerOf: "terminal-1" };
        },
        paneProbe: async () => ({ ok: true, buffer: "PS E:\\Work> ", lastSeq: 10 }),
      });
      assert.equal(codeOk, 0);
      assert.equal(seenCreateArgs.length, 1);
      assert.equal(seenCreateArgs[0].name, "my-worker-name", "must pass `name` field for terminal.create dedupe");
      assert.equal(seenCreateArgs[0].queue, false, "must pass queue:false to avoid orphan tickets");

      // 3. If createWorker still returns queued:true with a ticketId, cancels the ticket cleanly (no orphan) and throws clearly.
      const cancelledTickets = [];
      await assert.rejects(
        () =>
          lj.cmdQuickDispatch(
            new Map([
              ["slug", ["qd-queued-cancel"]],
              ["task", ["Kiem tra huy ve mo coi."]],
              ["auto-create-worker", [true]],
              ["cwd", [w.root]],
              ["cli", ["agy"]],
            ]),
            {
              suppressEmit: true,
              createWorker: async () => ({
                queued: true,
                ticketId: "sq-orphan-1234",
                reasons: ["RAM free 1200MB < 2048MB"],
              }),
              cancelTicket: async (ticketId) => {
                cancelledTickets.push(ticketId);
                return { cancelled: true };
              },
            },
          ),
        (err) => {
          assert.match(err.message, /sq-orphan-1234|queued/i);
          return true;
        },
      );
      assert.deepEqual(cancelledTickets, ["sq-orphan-1234"], "must cancel orphan queued ticket instead of abandoning it");
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  test("R3-4: cmdAnswer refuses wrong leader, peer-reused pane, or bare-shell/restored Agy pane; delivery failure keeps state=needs_input", async () => {
    const w = world();
    const now = Date.now();
    const saved = {};
    for (const k of Object.keys(w.env)) {
      saved[k] = process.env[k];
      process.env[k] = w.env[k];
    }
    const makeNeedsInputJob = (slug, terminal, leaderId = "terminal-1") => {
      const j = initJob(w, slug);
      const reportPath = path.join(j.dir, `${slug}.report.md`).replace(/\\/g, "/");
      j.patch((job) => {
        job.leader = { terminal: leaderId };
        job.state = "needs_input";
        job.rounds = [
          {
            n: 1,
            kind: "work",
            mode: "fresh",
            worker: { terminal, cli: "agy", model: "gemini-4-neon-high" },
            promptPath: path.join(j.dir, `${slug}.prompt.md`).replace(/\\/g, "/"),
            reportPath,
            dispatchedAt: now - 60_000,
            settledAt: now - 10_000,
            report: {
              status: "NEEDS_INPUT",
              valid: true,
              errors: [],
              checkedAt: now - 10_000,
              required: [],
              needsInput: { question: "Chon A hay B?", options: ["A", "B"] },
            },
            verification: {},
          },
        ];
      });
      return j;
    };

    try {
      registerWorkers(w, {
        "terminal-ans-1": { leaderId: "terminal-1", ownerKey: "project:demo", title: "a1" },
        "terminal-ans-2": { leaderId: "terminal-1", ownerKey: "project:demo", title: "a2" },
        "terminal-ans-3": { leaderId: "terminal-1", ownerKey: "project:demo", title: "a3" },
        "terminal-ans-4": { leaderId: "terminal-1", ownerKey: "project:demo", title: "a4" },
      });

      // (a) Wrong leader calling answer -> REFUSED
      const jLeader = makeNeedsInputJob("ans-wrong-leader", "terminal-ans-1", "terminal-99");
      await assert.rejects(
        () =>
          lj.cmdAnswer(
            new Map([
              ["job", [jLeader.dir]],
              ["text", ["Chon A"]],
              ["leader", ["terminal-1"]],
            ]),
            { suppressEmit: true, deliver: async () => [{ ok: true }] },
          ),
        /leader|terminal-99/i,
      );
      assert.equal(jLeader.job().state, "needs_input");

      // (b) Pane reused by another active peer job -> REFUSED
      const jOld = makeNeedsInputJob("ans-reused-old", "terminal-ans-2", "terminal-1");
      const jPeer = initJob(w, "ans-reused-peer");
      jPeer.patch((job) => {
        job.leader = { terminal: "terminal-1" };
        job.state = "dispatched";
        job.rounds = [
          {
            n: 1,
            kind: "work",
            worker: { terminal: "terminal-ans-2", cli: "agy" },
            dispatchedAt: now - 5_000,
            settledAt: null,
            report: null,
            verification: {},
          },
        ];
      });
      await assert.rejects(
        () =>
          lj.cmdAnswer(
            new Map([
              ["job", [jOld.dir]],
              ["text", ["Chon A"]],
            ]),
            { suppressEmit: true, deliver: async () => [{ ok: true }] },
          ),
        /reused|peer/i,
      );
      assert.equal(jOld.job().state, "needs_input");

      // (c) Pane dropped back to bare shell (Agy no longer running) -> REFUSED before deliver
      const jShell = makeNeedsInputJob("ans-bare-shell", "terminal-ans-3", "terminal-1");
      let deliveredToShell = 0;
      await assert.rejects(
        () =>
          lj.cmdAnswer(
            new Map([
              ["job", [jShell.dir]],
              ["text", ["Chon A"]],
            ]),
            {
              suppressEmit: true,
              paneProbe: async () => ({ ok: true, buffer: "Windows PowerShell\r\nPS E:\\Work\\apps\\AntiFan> ", state: "running" }),
              deliver: async () => {
                deliveredToShell += 1;
                return [{ ok: true }];
              },
            },
          ),
        /bare shell|not running|agy/i,
      );
      assert.equal(deliveredToShell, 0, "must not type answer into bare shell");
      assert.equal(jShell.job().state, "needs_input");

      // (d) Delivery failure keeps job.state === "needs_input" and preserves round.report
      const jFail = makeNeedsInputJob("ans-deliver-fail", "terminal-ans-4", "terminal-1");
      let emittedFail = null;
      const codeFail = await lj.cmdAnswer(
        new Map([
          ["job", [jFail.dir]],
          ["choice", ["A"]],
          ["text", ["Tiep tuc"]],
        ]),
        {
          suppressEmit: true,
          paneProbe: async () => ({ ok: true, buffer: "│ > Type your message...\r\n? for shortcuts\r\n", state: "running" }),
          deliver: async () => [{ ok: false, error: "TERMINAL_BUSY: busy" }],
          onEmit: (o) => {
            emittedFail = o;
          },
        },
      );
      assert.equal(codeFail, lj.EXIT.CHECK_FAILED, "failed answer delivery must return CHECK_FAILED");
      assert.equal(emittedFail?.ok, false);
      assert.equal(emittedFail?.sent, false);
      assert.equal(emittedFail?.state, "needs_input");
      assert.equal(jFail.job().state, "needs_input", "failed delivery must NOT flip job.state to dispatched");
      assert.equal(jFail.job().rounds[0].report?.status, "NEEDS_INPUT", "failed delivery must preserve NEEDS_INPUT report");
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  test("R3-5: cmdWait retries restart probe when bridge initially returns null, recognizes exited/closed, and spares live agy.exe", async () => {
    const w = world();
    const saved = {};
    for (const k of Object.keys(w.env)) {
      saved[k] = process.env[k];
      process.env[k] = w.env[k];
    }
    const writeBootJournal = (entries) => {
      const file = path.join(w.root, "runtime", "instance-boots.jsonl");
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, entries.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
    };
    const makeDispatched = (slug, worker) => {
      registerWorkers(w, { [worker]: { leaderId: "terminal-1", ownerKey: "project:demo", title: slug } });
      const j = initJob(w, slug);
      const dispatchedAt = Date.now() - 5_000;
      j.patch((job) => {
        job.state = "dispatched";
        job.rounds = [
          {
            n: 1,
            kind: "work",
            mode: "fresh",
            worker: { terminal: worker, cli: "agy", model: "gemini-4-neon-high" },
            promptPath: path.join(j.dir, `${slug}.prompt.md`).replace(/\\/g, "/"),
            reportPath: path.join(j.dir, `${slug}.report.md`).replace(/\\/g, "/"),
            dispatchedAt,
            dispatchedBootAt: dispatchedAt - 10_000,
            sessionGeneration: 1,
            settledAt: null,
            report: null,
            verification: {},
          },
        ];
      });
      writeBootJournal([
        { iso: new Date(dispatchedAt - 10_000).toISOString(), pid: 1001, gotLock: true },
        { iso: new Date(dispatchedAt + 2_000).toISOString(), pid: 8156, gotLock: true },
      ]);
      return j;
    };

    try {
      // (a) Bridge returns null first, then returns state:"exited" on retry -> must detect worker-dead!
      const jRetry = makeDispatched("r3-wait-retry", "terminal-w5-1");
      let probeCalls = 0;
      lj.setPaneProbeImpl(async () => {
        probeCalls += 1;
        if (probeCalls === 1) return null; // bridge still booting
        return { terminal: "terminal-w5-1", state: "exited", present: true, buffer: "" };
      });
      const code1 = await lj.main(["wait", "--job", jRetry.dir, "--poll-ms", "20", "--dialog-check-sec", "60", "--stall-min", "15", "--timeout-min", "0.02"]);
      assert.equal(code1, lj.EXIT.WORKER_DEAD, `expected WORKER_DEAD after null->exited probe, got ${code1} (probeCalls=${probeCalls})`);
      assert.ok(probeCalls >= 2, `must retry probe when first probe returned null, got ${probeCalls}`);

      // (b) state:"closed" also recognized as worker-dead.
      const jClosed = makeDispatched("r3-wait-closed", "terminal-w5-2");
      lj.setPaneProbeImpl(async () => ({ terminal: "terminal-w5-2", state: "closed", present: true, buffer: "" }));
      const code2 = await lj.main(["wait", "--job", jClosed.dir, "--poll-ms", "20", "--dialog-check-sec", "60", "--stall-min", "15", "--timeout-min", "0.02"]);
      assert.equal(code2, lj.EXIT.WORKER_DEAD);

      // (c) agy.exe of the job is still alive -> must NOT report worker-dead even if buffer looks bare/gen changed.
      const jAlive = makeDispatched("r3-wait-agy-alive", "terminal-w5-3");
      lj.setPaneProbeImpl(async () => ({
        terminal: "terminal-w5-3",
        state: "running",
        present: true,
        sessionGeneration: 2,
        buffer: "PS E:\\Work\\apps\\AntiFan> ",
        agyAlive: true,
      }));
      const code3 = await lj.main(["wait", "--job", jAlive.dir, "--poll-ms", "20", "--dialog-check-sec", "60", "--stall-min", "15", "--timeout-min", "0.004"]);
      assert.equal(code3, lj.EXIT.TIMEOUT, "must NOT report worker-dead while agy.exe is still alive");
      assert.equal(jAlive.job().state, "dispatched");
    } finally {
      lj.setPaneProbeImpl(null);
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  test("R3-8: quick-dispatch --auto-create-worker waits bounded for new shell prompt, sends with CR, and verifies execution (retries Enter or errors clearly)", async () => {
    const w = world();
    const saved = {};
    for (const k of Object.keys(w.env)) {
      saved[k] = process.env[k];
      process.env[k] = w.env[k];
    }
    try {
      // Case A: new pane starts empty -> PowerShell banner -> PS prompt; dispatch waits bounded, sends CR, verifies seq advance.
      let probeStep = 0;
      const sentCalls = [];
      let emitted = null;
      const code = await lj.cmdQuickDispatch(
        new Map([
          ["slug", ["qd-boot-wait"]],
          ["task", ["Kiem tra cho prompt pane moi."]],
          ["auto-create-worker", [true]],
          ["cwd", [w.root]],
          ["cli", ["agy"]],
          ["tier", ["mechanical"]],
        ]),
        {
          suppressEmit: true,
          freshPaneWaitMs: 2000,
          freshPanePollMs: 15,
          onEmit: (o) => {
            emitted = o;
          },
          createWorker: async (args) => {
            registerWorkers(w, {
              "terminal-r3-boot": { leaderId: "terminal-1", ownerKey: "project:demo", title: args.name },
            });
            return { sessionId: "terminal-r3-boot", cwd: args.cwd, workerOf: "terminal-1" };
          },
          paneProbe: async () => {
            probeStep += 1;
            if (probeStep === 1) return { ok: true, buffer: "", lastSeq: 0 };
            if (probeStep === 2) return { ok: true, buffer: "Windows PowerShell\r\nCopyright (C) Microsoft Corporation.\r\n", lastSeq: 2 };
            if (sentCalls.length === 0) return { ok: true, buffer: "Windows PowerShell\r\nPS E:\\Work\\apps\\AntiFan> ", lastSeq: 5 };
            return { ok: true, buffer: "PS E:\\Work\\apps\\AntiFan> & \".../launch-r1.ps1\"\r\nAntigravity CLI starting...\r\n", lastSeq: 12 };
          },
          sendInput: async (payload) => {
            sentCalls.push(payload);
            return { written: true, writtenAt: Date.now() };
          },
        },
      );
      assert.equal(code, 0, `expected quick-dispatch to wait for prompt and send, got code=${code} out=${JSON.stringify(emitted)}`);
      assert.equal(emitted?.ok, true);
      assert.equal(emitted?.sent, true);
      assert.equal(emitted?.verified, true);
      assert.ok(probeStep >= 3, `expected bounded wait across empty/banner->prompt, got probeStep=${probeStep}`);
      assert.equal(sentCalls.length, 1);
      assert.ok(sentCalls[0].input.endsWith("\r"), "launch input must end with CR (\\r), not LF (\\n)");

      // Case B: after write, lastSeq does NOT advance until fallback {key:"enter"} -> auto-sends Enter and verifies!
      let postWriteSeq = 20;
      const sentB = [];
      let emittedB = null;
      const codeB = await lj.cmdQuickDispatch(
        new Map([
          ["slug", ["qd-enter-retry"]],
          ["task", ["Kiem tra retry enter khi chu nam yen."]],
          ["auto-create-worker", [true]],
          ["cwd", [w.root]],
          ["cli", ["agy"]],
          ["tier", ["mechanical"]],
        ]),
        {
          suppressEmit: true,
          freshPaneWaitMs: 1000,
          freshPanePollMs: 15,
          verifyAfterWriteMs: 150,
          onEmit: (o) => {
            emittedB = o;
          },
          createWorker: async (args) => {
            registerWorkers(w, {
              "terminal-r3-enter": { leaderId: "terminal-1", ownerKey: "project:demo", title: args.name },
            });
            return { sessionId: "terminal-r3-enter", cwd: args.cwd, workerOf: "terminal-1" };
          },
          paneProbe: async () => ({
            ok: true,
            buffer: sentB.some((s) => s.key === "enter") ? "PS E:\\Work> & launch\r\nAntigravity\r\n" : "PS E:\\Work> ",
            lastSeq: postWriteSeq,
          }),
          sendInput: async (payload) => {
            sentB.push(payload);
            if (payload.key === "enter") postWriteSeq = 35;
            return { written: true, writtenAt: Date.now() };
          },
        },
      );
      assert.equal(codeB, 0);
      assert.equal(emittedB?.sent, true);
      assert.equal(emittedB?.verified, true);
      assert.ok(sentB.some((s) => s.key === "enter"), `expected fallback Enter when command did not execute, got ${JSON.stringify(sentB)}`);

      // Case C: shell never becomes ready within bounded timeout -> quick-dispatch returns explicit error (NOT silent ok:true, sent:false)!
      let emittedC = null;
      const codeC = await lj.cmdQuickDispatch(
        new Map([
          ["slug", ["qd-never-ready"]],
          ["task", ["Kiem tra loi ro khi pane rong."]],
          ["auto-create-worker", [true]],
          ["cwd", [w.root]],
          ["cli", ["agy"]],
          ["tier", ["mechanical"]],
        ]),
        {
          suppressEmit: true,
          freshPaneWaitMs: 80,
          freshPanePollMs: 15,
          onEmit: (o) => {
            emittedC = o;
          },
          createWorker: async (args) => {
            registerWorkers(w, {
              "terminal-r3-empty": { leaderId: "terminal-1", ownerKey: "project:demo", title: args.name },
            });
            return { sessionId: "terminal-r3-empty", cwd: args.cwd, workerOf: "terminal-1" };
          },
          paneProbe: async () => ({ ok: true, buffer: "", lastSeq: 0 }),
          sendInput: async () => ({ written: true, writtenAt: Date.now() }),
        },
      );
      assert.notEqual(codeC, 0, "quick-dispatch --auto-create-worker must fail clearly instead of silent ok:true, sent:false");
      assert.equal(emittedC?.ok, false);
      assert.equal(emittedC?.sent, false);
      assert.ok(emittedC?.sendError || emittedC?.error, "must report explicit sendError/error");
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});
