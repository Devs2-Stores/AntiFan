// leader-k3-kaizen.test.mjs - Regression tests for Hestia K3 AntiFan Leader script kaizen (4 items):
//   1. Race close-worker -> leader-job close (debounced terminal-sessions.json flush)
//   2. False-positive WORKTREE_RECENT_EDIT on theme CLI state files & files edited at/before validated report
//   3. quick-dispatch --auto-create-worker structured JSON errors, pre-mint capacity check, and --queue + drain
//   4. NO_PROJECT_OWNER dispatch refusal message includes open project & quick-dispatch --auto-create-worker guidance

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, test } from "node:test";

import { scanWorktreeMtime } from "../../scripts/leader/agy-liveness.mjs";
import { closeWorkers } from "../../scripts/leader/close-worker.mjs";
import * as lj from "../../scripts/leader/leader-job.mjs";
import {
  checkWorkerCloseGuard,
  isThemeCliStateFile,
  validatedReportCutoffMs,
} from "../../scripts/leader/worker-protocol.mjs";
import { CLI, cleanup, cli, dispatch, initJob, world, writeReport } from "./leader-job-cli-helpers.mjs";

const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), "leader-k3-kaizen-"));

after(() => {
  cleanup();
  fs.rmSync(TEMP, { recursive: true, force: true });
});

function writeRegistry(configDir, workers, leaders = ["terminal-1"]) {
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, "leader-terminals.json"), JSON.stringify({ schema: 1, leaders, workers }, null, 2));
}

function writeSessionsFile(configDir, sessions) {
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, "terminal-sessions.json"), JSON.stringify({ sessions }, null, 2));
}

function withWorldEnv(w, extra, fn) {
  const merged = { ...w.env, ...extra };
  const saved = {};
  for (const k of Object.keys(merged)) {
    saved[k] = process.env[k];
    process.env[k] = merged[k];
  }
  const restore = () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  const out = fn();
  if (out && typeof out.finally === "function") return out.finally(restore);
  restore();
  return out;
}

describe("K3-1: race close-worker -> leader-job close with debounced terminal-sessions.json", () => {
  test("closeWorkers waits for registry removal and debounced terminal-sessions.json flush before reporting closed or already-gone", async () => {
    let clock = 0;
    const registry = { leaders: ["terminal-1"], workers: { "terminal-2371": { leaderId: "terminal-1", assignedAt: 10 } } };
    let closeCalls = 0;
    const deps = {
      registry: () => registry,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      closeCall: async () => {
        closeCalls += 1;
        return { closed: true };
      },
      isOpen: async () => false,
      runFileExists: () => false,
      registryHasWorker: () => clock < 500,
      sessionPersisted: () => clock < 2500,
      recordGone: () => {},
    };

    const res = await closeWorkers(["terminal-2371"], deps, { leader: "terminal-1", retries: 2, settleMs: 5000, pollMs: 500 });
    assert.equal(res.code, 0);
    assert.equal(res.results[0].result, "closed");
    assert.equal(res.results[0].sessionFileLingering, undefined);
    assert.equal(closeCalls, 1);
    assert.ok(clock >= 2500, `expected closeWorkers to wait until sessionPersisted cleared (clock=${clock})`);

    // Already-gone path (removed from registry before close-worker ran) also waits briefly for debounced terminal-sessions.json.
    let clock2 = 0;
    const resGone = await closeWorkers(
      ["terminal-2371"],
      {
        registry: () => ({ leaders: ["terminal-1"], workers: {} }),
        now: () => clock2,
        sleep: async (ms) => {
          clock2 += ms;
        },
        closeCall: async () => ({ closed: true }),
        isOpen: async () => false,
        sessionPersisted: () => clock2 < 1500,
      },
      { leader: "terminal-1", settleMs: 5000, pollMs: 500 },
    );
    assert.equal(resGone.code, 0);
    assert.equal(resGone.results[0].result, "already-gone");
    assert.equal(resGone.results[0].sessionFileLingering, undefined);
    assert.ok(clock2 >= 1500, `expected already-gone to wait for debounced session file (clock2=${clock2})`);
  });

  test("leader-job close settles when terminal is gone from leader-terminals.json and terminal-sessions.json flushes within --settle-ms", async () => {
    const w = world();
    writeRegistry(w.config, { "terminal-2371": { leaderId: "terminal-1", ownerKey: "project:demo", cli: "agy" } });
    const init = cli(w, ["init", "--kind", "adhoc", "--slug", "k3-race-close", "--title", "Race close test"]);
    assert.equal(init.code, 0, init.stderr);
    const dir = init.last.jobDir;
    const promptPath = init.last.promptPath;
    fs.writeFileSync(promptPath, fs.readFileSync(promptPath, "utf8").replace("{{TASK}}", "Verify close race."));
    const jobObj = () => JSON.parse(fs.readFileSync(path.join(dir, "job.json"), "utf8"));

    assert.equal(cli(w, ["dispatch", "--job", dir, "--worker", "terminal-2371", "--cli", "agy", "--tier", "mechanical", "--no-send"]).code, 0);
    writeReport({ dir, job: jobObj }, 1, { status: "DONE", files: [], evidence: ["ok"], notChecked: ["none"] });
    assert.equal(cli(w, ["validate-report", "--job", dir]).code, 0);
    assert.equal(cli(w, ["record", "--job", dir, "--round", "1", "--kind", "adhoc", "--status", "PASS"]).code, 0);

    // Simulate close-worker just closed terminal-2371: removed from leader-terminals.json, no OMP run file,
    // but debounced terminal-sessions.json still holds terminal-2371 (state: "running") for ~400 ms.
    writeRegistry(w.config, {});
    writeSessionsFile(w.config, [{ id: "terminal-2371", state: "running" }]);

    const child = spawn(process.execPath, [CLI, "close", "--job", dir, "--settle-ms", "4000"], { env: w.env });
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += d));
    setTimeout(() => writeSessionsFile(w.config, []), 400);
    const code = await new Promise((resolve) => child.on("close", resolve));

    assert.equal(code, 0, stderr);
    assert.equal(jobObj().state, "closed");
  });

  test("leader-job close stays fail-closed when worker stays open, and waits for debounced flush after auto-close reports closed", async () => {
    const w = world();
    writeRegistry(w.config, { "terminal-2372": { leaderId: "terminal-1", ownerKey: "project:demo", cli: "agy" } });
    const init = cli(w, ["init", "--kind", "adhoc", "--slug", "k3-still-open", "--title", "Still open test"]);
    assert.equal(init.code, 0, init.stderr);
    const dir = init.last.jobDir;
    fs.writeFileSync(init.last.promptPath, fs.readFileSync(init.last.promptPath, "utf8").replace("{{TASK}}", "Still open."));
    const jobObj = () => JSON.parse(fs.readFileSync(path.join(dir, "job.json"), "utf8"));

    assert.equal(cli(w, ["dispatch", "--job", dir, "--worker", "terminal-2372", "--cli", "agy", "--tier", "mechanical", "--no-send"]).code, 0);
    writeReport({ dir, job: jobObj }, 1, { status: "DONE", files: [], evidence: ["ok"], notChecked: ["none"] });
    assert.equal(cli(w, ["validate-report", "--job", dir]).code, 0);
    assert.equal(cli(w, ["record", "--job", dir, "--round", "1", "--kind", "adhoc", "--status", "PASS"]).code, 0);

    writeSessionsFile(w.config, [{ id: "terminal-2372", state: "running" }]);

    // 1. Closer refuses (still open) -> close must fail-closed (exit 4).
    const runInProc = async (args) =>
      withWorldEnv(w, {}, async () => {
        const out = [];
        const err = [];
        const realOut = process.stdout.write.bind(process.stdout);
        const realErr = process.stderr.write.bind(process.stderr);
        process.stdout.write = (s) => (out.push(String(s)), true);
        process.stderr.write = (s) => (err.push(String(s)), true);
        try {
          const code = await lj.main(args);
          return { code, stdout: out.join(""), stderr: err.join("") };
        } finally {
          process.stdout.write = realOut;
          process.stderr.write = realErr;
        }
      });

    try {
      lj.setWorkerCloserImpl((ids) => ({
        exit: 4,
        lines: ids.map((id) => ({ type: "close", terminal: id, result: "refused" })),
      }));
      const refused = await runInProc(["close", "--job", dir, "--settle-ms", "300"]);
      assert.equal(refused.code, 4, refused.stderr);
      assert.match(refused.stderr, /still open: terminal-2372/);
      assert.equal(jobObj().state, "verified");

      // 2. Closer reports closed while terminal-sessions.json clears on the next poll -> close waits and succeeds.
      let flushCalls = 0;
      lj.setWorkerCloserImpl((ids) => {
        writeRegistry(w.config, {});
        setTimeout(() => {
          flushCalls += 1;
          writeSessionsFile(w.config, []);
        }, 120);
        return {
          exit: 0,
          lines: ids.map((id) => ({ type: "close", terminal: id, result: "closed" })),
        };
      });
      const ok = await runInProc(["close", "--job", dir, "--settle-ms", "2000"]);
      assert.equal(ok.code, 0, ok.stderr);
      assert.equal(flushCalls, 1);
      assert.equal(jobObj().state, "closed");
    } finally {
      lj.setWorkerCloserImpl(null);
    }
  });
});

describe("K3-2: WORKTREE_RECENT_EDIT skips theme CLI state files & edits at/before validated report", () => {
  const touch = (file, when) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "data");
    fs.utimesSync(file, when, when);
  };

  test("ignores top-level Sapo/Haravan/Shopify CLI state files while keeping real edits and nested lookalikes blocked", () => {
    const now = Date.now();
    const oldDate = new Date(now - 20 * 60_000);
    const recentDate = new Date(now - 188_000);
    const w = world();

    const wtCliOnly = fs.mkdtempSync(path.join(TEMP, "wt-cli-state-"));
    touch(path.join(wtCliOnly, "sections", "header.liquid"), oldDate);
    touch(path.join(wtCliOnly, ".sapo-cli_remote.json"), recentDate);
    touch(path.join(wtCliOnly, ".sapo-cli_local.json"), recentDate);
    touch(path.join(wtCliOnly, ".haravan-cli_local.json"), recentDate);
    touch(path.join(wtCliOnly, ".haravan-cli_remote.json"), recentDate);
    touch(path.join(wtCliOnly, ".shopify-cli.yml"), recentDate);
    touch(path.join(wtCliOnly, ".shopify", "project.json"), recentDate);

    const scan = scanWorktreeMtime([wtCliOnly], { ignoreFile: (root, file) => isThemeCliStateFile(root, file) });
    assert.match(String(scan.latestFile), /sections\/header\.liquid$/);

    // K3f: hintFiles pre-pass MUST also obey ignoreFile (positive: CLI state hint ignored; negative: real hint kept).
    const scanWithIgnoredHint = scanWorktreeMtime([wtCliOnly], {
      hintFiles: [".sapo-cli_remote.json", ".shopify/project.json", "sections/header.liquid"],
      ignoreFile: (root, file) => isThemeCliStateFile(root, file),
    });
    assert.match(String(scanWithIgnoredHint.latestFile), /sections\/header\.liquid$/);

    const wtHintOnlyIgnored = fs.mkdtempSync(path.join(TEMP, "wt-hint-ignored-"));
    touch(path.join(wtHintOnlyIgnored, ".sapo-cli_remote.json"), recentDate);
    const scanOnlyIgnoredHint = scanWorktreeMtime([wtHintOnlyIgnored], {
      hintFiles: [".sapo-cli_remote.json", "../outside.txt"],
      ignoreFile: (root, file) => isThemeCliStateFile(root, file),
    });
    assert.equal(scanOnlyIgnoredHint.mtimeMs, null);
    assert.equal(scanOnlyIgnoredHint.latestFile, null);
    assert.equal(scanOnlyIgnoredHint.scannedFiles, 0);

    const scanRealHint = scanWorktreeMtime([wtCliOnly], {
      hintFiles: [".sapo-cli_remote.json", "sections/header.liquid"],
      maxDepth: 0,
      ignoreFile: (root, file) => isThemeCliStateFile(root, file),
    });
    assert.match(String(scanRealHint.latestFile), /sections\/header\.liquid$/);

    const guardAllowed = checkWorkerCloseGuard({
      terminal: "terminal-2370",
      runsDir: w.runs,
      jobsRoot: w.jobs,
      job: { job: "j-sapo", cwd: wtCliOnly },
      round: { n: 1, cwd: wtCliOnly },
      now,
    });
    assert.equal(guardAllowed.blocked, false, `expected CLI state files ignored, got ${JSON.stringify(guardAllowed)}`);

    // Real theme edit alongside .sapo-cli_remote.json MUST NOT be shadowed.
    touch(path.join(wtCliOnly, "sections", "hero.liquid"), new Date(now - 60_000));
    const guardRealEdit = checkWorkerCloseGuard({
      terminal: "terminal-2370",
      runsDir: w.runs,
      jobsRoot: w.jobs,
      job: { job: "j-sapo", cwd: wtCliOnly },
      round: { n: 1, cwd: wtCliOnly },
      now,
    });
    assert.equal(guardRealEdit.blocked, true);
    assert.equal(guardRealEdit.code, "WORKTREE_RECENT_EDIT");
    assert.match(guardRealEdit.worktreeRecent.latestFile, /sections\/hero\.liquid$/);

    // Pure classifier edge cases: nested or non-state files stay false.
    assert.equal(isThemeCliStateFile(wtCliOnly, path.join(wtCliOnly, ".sapo-cli_remote.json")), true);
    assert.equal(isThemeCliStateFile(wtCliOnly, path.join(wtCliOnly, ".haravan-cli_local.json")), true);
    assert.equal(isThemeCliStateFile(wtCliOnly, path.join(wtCliOnly, ".shopify", "project.json")), true);
    assert.equal(isThemeCliStateFile(wtCliOnly, path.join(wtCliOnly, "sub", ".sapo-cli_remote.json")), false);
    assert.equal(isThemeCliStateFile(wtCliOnly, path.join(wtCliOnly, ".shopifyignore")), false);
    assert.equal(isThemeCliStateFile(wtCliOnly, path.join(wtCliOnly, "assets", "theme.css")), false);
  });

  test("allows files edited at/before validated report timestamp, still blocks unvalidated rounds and post-validation edits", () => {
    const now = Date.now();
    const w = world();
    const wt = fs.mkdtempSync(path.join(TEMP, "wt-validated-"));
    const editAt = now - 60_000;
    const validatedAt = now - 30_000;
    touch(path.join(wt, "src", "app.js"), new Date(editAt));

    assert.equal(validatedReportCutoffMs({ report: { valid: false, checkedAt: validatedAt } }), null);
    assert.equal(validatedReportCutoffMs({ report: { valid: true, checkedAt: validatedAt } }), validatedAt);

    // Unvalidated round -> still blocked.
    const unvalidated = checkWorkerCloseGuard({
      terminal: "terminal-2370",
      runsDir: w.runs,
      jobsRoot: w.jobs,
      job: { job: "j-val", cwd: wt },
      round: { n: 1, cwd: wt, report: { valid: false, checkedAt: validatedAt } },
      now,
    });
    assert.equal(unvalidated.blocked, true);
    assert.equal(unvalidated.code, "WORKTREE_RECENT_EDIT");

    // Validated round whose report was checked AFTER the last edit -> allowed.
    const validatedBefore = checkWorkerCloseGuard({
      terminal: "terminal-2370",
      runsDir: w.runs,
      jobsRoot: w.jobs,
      job: { job: "j-val", cwd: wt },
      round: { n: 1, cwd: wt, settledAt: validatedAt - 1000, report: { valid: true, checkedAt: validatedAt } },
      now,
    });
    assert.equal(validatedBefore.blocked, false, `expected edit before validated report allowed, got ${JSON.stringify(validatedBefore)}`);

    // File edited AFTER validatedAt -> STILL blocked (fail-closed!).
    touch(path.join(wt, "src", "after-report.js"), new Date(validatedAt + 5_000));
    const editedAfter = checkWorkerCloseGuard({
      terminal: "terminal-2370",
      runsDir: w.runs,
      jobsRoot: w.jobs,
      job: { job: "j-val", cwd: wt },
      round: { n: 1, cwd: wt, settledAt: validatedAt - 1000, report: { valid: true, checkedAt: validatedAt } },
      now,
    });
    assert.equal(editedAfter.blocked, true);
    assert.equal(editedAfter.code, "WORKTREE_RECENT_EDIT");
    assert.match(editedAfter.worktreeRecent.latestFile, /after-report\.js$/);
  });
});

describe("K3-3: quick-dispatch --auto-create-worker explicit errors, capacity guard, and --queue + drain", () => {
  test("refuses at LEADER_MAX_LIVE_WORKERS before minting a pane (exit 12 + structured JSON), and queues cleanly with --queue + drains", async () => {
    const w = world();
    writeRegistry(w.config, {
      "terminal-live-1": { leaderId: "terminal-1", ownerKey: "project:demo", cli: "agy" },
    });
    // Seed 1 live dispatched job to hit LEADER_MAX_LIVE_WORKERS=1.
    const j1 = cli(w, ["init", "--kind", "adhoc", "--slug", "cap-seed", "--title", "Seed"]);
    assert.equal(j1.code, 0, j1.stderr);
    fs.writeFileSync(j1.last.promptPath, fs.readFileSync(j1.last.promptPath, "utf8").replace("{{TASK}}", "Seed job."));
    assert.equal(cli(w, ["dispatch", "--job", j1.last.jobDir, "--worker", "terminal-live-1", "--cli", "agy", "--tier", "mechanical", "--no-send"]).code, 0);

    await withWorldEnv(w, { LEADER_MAX_LIVE_WORKERS: "1" }, async () => {
      let mintCalls = 0;
      // 1. Without --queue -> throws EXIT.CAPACITY (12) with structured extra, 0 pane mints.
      await assert.rejects(
        () =>
          lj.cmdQuickDispatch(
            new Map([
              ["slug", ["qd-cap-refuse"]],
              ["task", ["Task hitting capacity cap."]],
              ["auto-create-worker", [true]],
              ["cwd", [w.root]],
              ["cli", ["agy"]],
              ["tier", ["mechanical"]],
              ["no-send", [true]],
            ]),
            {
              suppressEmit: true,
              createWorker: async () => {
                mintCalls += 1;
                return { sessionId: "terminal-should-not-exist" };
              },
            },
          ),
        (err) => {
          assert.equal(err.code, lj.EXIT.CAPACITY);
          assert.equal(err.extra?.errorCode, "CAPACITY");
          assert.equal(err.extra?.canQueue, true);
          assert.ok(err.extra?.jobDir, "must include created jobDir");
          assert.match(err.extra?.next ?? "", /--queue|wait-any/);
          return true;
        },
      );
      assert.equal(mintCalls, 0, "must NOT mint an orphan pane when capacity cap is already reached");

      // 2. With --queue -> enqueues durable FIFO ticket (worker:null, autoCreateWorker:true), 0 pane mints.
      let queuedOut = null;
      const qCode = await lj.cmdQuickDispatch(
        new Map([
          ["slug", ["qd-cap-queue"]],
          ["task", ["Task queued at capacity cap."]],
          ["auto-create-worker", [true]],
          ["queue", [true]],
          ["cwd", [w.root]],
          ["cli", ["agy"]],
          ["tier", ["mechanical"]],
          ["no-send", [true]],
        ]),
        {
          suppressEmit: true,
          onEmit: (o) => {
            queuedOut = o;
          },
          createWorker: async () => {
            mintCalls += 1;
            return { sessionId: "terminal-should-not-exist" };
          },
        },
      );
      assert.equal(qCode, 0);
      assert.equal(mintCalls, 0);
      assert.equal(queuedOut?.cmd, "quick-dispatch");
      assert.equal(queuedOut?.ok, true);
      assert.equal(queuedOut?.queued, true);
      assert.equal(queuedOut?.autoCreateWorker, true);
      assert.ok(queuedOut?.ticketId);

      // 3. Free capacity and drain -> creates worker pane on drain and dispatches the queued job!
      process.env.LEADER_MAX_LIVE_WORKERS = "4";
      let drainCreated = 0;
      const drainRes = await lj.drainLeaderDispatchQueue(new Map(), {
        silent: true,
        createWorker: async (args) => {
          drainCreated += 1;
          writeRegistry(w.config, {
            "terminal-live-1": { leaderId: "terminal-1", ownerKey: "project:demo", cli: "agy" },
            "terminal-drained-88": { leaderId: "terminal-1", ownerKey: "project:demo", cli: "agy", title: args.name },
          });
          return { sessionId: "terminal-drained-88", cwd: args.cwd, workerOf: "terminal-1" };
        },
      });
      assert.equal(drainCreated, 1, `expected drain to auto-create worker pane, drainRes=${JSON.stringify(drainRes)}`);
      const drainedJob = JSON.parse(fs.readFileSync(path.join(queuedOut.jobDir, "job.json"), "utf8"));
      assert.equal(drainedJob.state, "dispatched");
      assert.equal(drainedJob.rounds[0].worker.terminal, "terminal-drained-88");
    });
  });

  test("surfaces structured JSON error on TERMINAL_LIMIT (MINT_BURST) and auto-queues when --queue is passed", async () => {
    const w = world();
    await withWorldEnv(w, {}, async () => {
      const burstError = () =>
        Object.assign(
          new Error(
            JSON.stringify({
              error: {
                code: "TERMINAL_LIMIT",
                message: "TERMINAL_LIMIT: burst cap 3/20s reached",
                details: { reason: "MINT_BURST", reasons: ["burst cap 3/20s reached"], canQueue: true, retryAfterMs: 12000 },
              },
            }),
          ),
          { code: "TERMINAL_LIMIT" },
        );

      // Without --queue -> throws EXIT.STALLED (9) with structured fields + jobDir + actionable next.
      await assert.rejects(
        () =>
          lj.cmdQuickDispatch(
            new Map([
              ["slug", ["qd-burst-err"]],
              ["task", ["Burst test error."]],
              ["auto-create-worker", [true]],
              ["cwd", [w.root]],
              ["cli", ["agy"]],
              ["tier", ["mechanical"]],
              ["no-send", [true]],
            ]),
            {
              suppressEmit: true,
              createWorker: async () => {
                throw burstError();
              },
            },
          ),
        (err) => {
          assert.equal(err.code, lj.EXIT.STALLED);
          assert.equal(err.extra?.errorCode, "TERMINAL_LIMIT");
          assert.equal(err.extra?.reason, "MINT_BURST");
          assert.equal(err.extra?.canQueue, true);
          assert.equal(err.extra?.retryAfterMs, 12000);
          assert.equal(err.extra?.stage, "auto-create-worker");
          assert.ok(err.extra?.jobDir);
          assert.match(err.extra?.next ?? "", /--queue/);
          return true;
        },
      );

      // With --queue -> enqueues durable FIFO ticket instead of failing.
      let emitted = null;
      const code = await lj.cmdQuickDispatch(
        new Map([
          ["slug", ["qd-burst-queue"]],
          ["task", ["Burst test queue."]],
          ["auto-create-worker", [true]],
          ["queue", [true]],
          ["cwd", [w.root]],
          ["cli", ["agy"]],
          ["tier", ["mechanical"]],
          ["no-send", [true]],
        ]),
        {
          suppressEmit: true,
          onEmit: (o) => {
            emitted = o;
          },
          createWorker: async () => {
            throw burstError();
          },
        },
      );
      assert.equal(code, 0);
      assert.equal(emitted?.queued, true);
      assert.equal(emitted?.autoCreateWorker, true);
      assert.ok(emitted?.ticketId);
      assert.ok(emitted?.reasons?.some((r) => /burst cap/i.test(r)));
    });

    // CLI subprocess: when --auto-create-worker fails (no MCP bridge in isolated world), exit != 0 and stdout has full JSON error (never silent).
    const cliRes = spawnSync(
      process.execPath,
      [CLI, "quick-dispatch", "--slug", "qd-cli-err", "--task", "Check non-silent JSON error.", "--auto-create-worker", "--cwd", w.root, "--cli", "agy", "--tier", "mechanical", "--no-send"],
      { encoding: "utf8", env: { ...w.env, ANTIFAN_CONFIG_DIR: path.join(w.root, "empty-cfg"), ANTIFAN_DATA_ROOT: path.join(w.root, "empty-data") } },
    );
    assert.notEqual(cliRes.status, 0, "failed quick-dispatch must exit non-zero");
    const jsonLines = cliRes.stdout.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l));
    assert.equal(jsonLines.length, 1, `expected 1 JSON error line on stdout, got stdout=${cliRes.stdout}`);
    assert.equal(jsonLines[0].cmd, "quick-dispatch");
    assert.equal(jsonLines[0].ok, false);
    assert.equal(jsonLines[0].errorCode, "BRIDGE_UNAVAILABLE");
    assert.equal(jsonLines[0].stage, "auto-create-worker");
    assert.ok(jsonLines[0].jobDir, "JSON error must report created jobDir");
    assert.match(jsonLines[0].next, /dispatch --job /);
  });
});

describe("K3-4: NO_PROJECT_OWNER refusal message guides user to open project or use quick-dispatch --auto-create-worker", () => {
  test("dispatch refusal for unassigned worker names opening project and quick-dispatch --auto-create-worker", () => {
    const w = world();
    const j = initJob(w, "no-owner-guidance");
    writeRegistry(w.config, { "terminal-7": { leaderId: "terminal-1", assignedAt: 1, ownerKey: "unassigned" } });
    const r = dispatch(w, j, "terminal-7", "work");
    assert.equal(r.code, 4);
    assert.match(r.stderr, /open the folder as an AntiFan project/i);
    assert.match(r.stderr, /quick-dispatch --auto-create-worker/);
    assert.match(r.last?.next ?? "", /quick-dispatch --auto-create-worker/);
  });
});
