// leader-agy-trust.test.mjs - verifies Agy workspace pre-trust concurrency/UTF-8 safety and
// fallback TUI dialog detection across leader-job wait/wait-any and worker-status.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { ensureAgyTrustedWorkspace } from "../../scripts/leader/agy-trust.mjs";
import { detectAgyDialog, isTrustDialogForRound } from "../../scripts/leader/agy-dialog.mjs";
import { status, statusAsync } from "../../scripts/leader/worker-status.mjs";
import { CLI, cleanup, initJob, world, writeReport } from "./leader-job-cli-helpers.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TRUST_CLI = path.resolve(HERE, "..", "..", "scripts", "leader", "agy-trust.mjs");
const STATUS_CLI = path.resolve(HERE, "..", "..", "scripts", "leader", "worker-status.mjs");
const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), "agy-trust-test-"));

after(() => {
  cleanup();
  fs.rmSync(TEMP, { recursive: true, force: true });
});

function raw(w, args, extraEnv = {}) {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env: { ...w.env, ...extraEnv } });
  const lines = r.stdout.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l));
  return { code: r.status, lines, last: lines.at(-1), stdout: r.stdout, stderr: r.stderr };
}

function makeTrustBuffer(workspace, cursorIndex = 0) {
  const opt0 = cursorIndex === 0 ? "\x1b[36m> Yes, I trust this folder\x1b[0m" : "  Yes, I trust this folder";
  const opt1 = cursorIndex === 1 ? "\x1b[36m> No, exit\x1b[0m" : "  No, exit";
  return [
    "\x1b[2J\x1b[H",
    `╭────────────────────────────────────────────────────────╮`,
    `│ Accessing workspace: ${workspace} │`,
    `│ Do you trust the contents of this project?             │`,
    `│ ${opt0}                                                │`,
    `│ ${opt1}                                                │`,
    `╰────────────────────────────────────────────────────────╯`,
    `Use arrow keys and Enter to confirm`,
  ].join("\r\n");
}

function makeChoiceBuffer() {
  return [
    "Reading repository...",
    "Allow creation of this file?",
    "  1. Yes, allow tool call",
    "> 2. Yes, always allow for this session",
    "  3. No, deny",
    "Press Enter to confirm, Esc to cancel",
  ].join("\n");
}

function isolatedWorld(tag) {
  return world({ AGY_SETTINGS_PATH: path.join(TEMP, `agy-settings-${tag}.json`) });
}

describe("agy-trust.mjs atomic & concurrent pre-trust", () => {
  test("creates settings.json when absent, preserves UTF-8 Vietnamese paths, and stays idempotent", () => {
    const settingsPath = path.join(TEMP, "fresh-dir", "settings.json");
    const viDir = path.join(TEMP, "Gác Studio", "Dự án 1");
    fs.mkdirSync(viDir, { recursive: true });

    const r1 = ensureAgyTrustedWorkspace(viDir, { AGY_SETTINGS_PATH: settingsPath });
    assert.equal(r1.ok, true);
    assert.equal(r1.added.length, 1);
    assert.equal(r1.added[0], path.win32.resolve(viDir));

    const r2 = ensureAgyTrustedWorkspace(`${viDir.replace(/\\/g, "/")}/`, { AGY_SETTINGS_PATH: settingsPath });
    assert.equal(r2.ok, true);
    assert.deepEqual(r2.added, []);

    const saved = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
    assert.deepEqual(saved.trustedWorkspaces, [path.win32.resolve(viDir)]);
  });

  test("serializes 6 concurrent agy-trust CLI writers without losing any workspace entry", async () => {
    const settingsPath = path.join(TEMP, "concurrent-settings.json");
    fs.writeFileSync(settingsPath, JSON.stringify({ agentMode: "accept-edits", trustedWorkspaces: ["E:\\Work\\Existing"] }, null, 2), "utf8");

    const dirs = Array.from({ length: 6 }, (_, i) => {
      const d = path.join(TEMP, `worker-concurrent-${i}`, "Dự án");
      fs.mkdirSync(d, { recursive: true });
      return d;
    });

    const runs = dirs.map(
      (d) =>
        new Promise((resolve, reject) => {
          const child = spawn(process.execPath, [TRUST_CLI, "--cwd", d], {
            env: { ...process.env, AGY_SETTINGS_PATH: settingsPath },
            stdio: ["ignore", "pipe", "pipe"],
          });
          let out = "";
          let err = "";
          child.stdout.on("data", (c) => (out += c));
          child.stderr.on("data", (c) => (err += c));
          child.on("error", reject);
          child.on("close", (code) => resolve({ code, out, err }));
        }),
    );

    const results = await Promise.all(runs);
    for (const r of results) {
      assert.equal(r.code, 0, `writer failed: ${r.out} ${r.err}`);
    }

    const saved = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
    assert.equal(saved.agentMode, "accept-edits");
    assert.equal(saved.trustedWorkspaces.length, 7);
    assert.equal(saved.trustedWorkspaces[0], "E:\\Work\\Existing");
    for (const d of dirs) {
      assert.ok(saved.trustedWorkspaces.includes(path.win32.resolve(d)), `missing concurrent entry: ${d}`);
    }
  });

  test("reclaims a stale lockfile older than 30s and succeeds", () => {
    const settingsPath = path.join(TEMP, "stale-lock-settings.json");
    const lockPath = `${settingsPath}.lock`;
    fs.writeFileSync(settingsPath, JSON.stringify({ trustedWorkspaces: [] }), "utf8");
    fs.writeFileSync(lockPath, "999999 0\n", "utf8");
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lockPath, old, old);

    const targetDir = path.join(TEMP, "stale-lock-cwd");
    fs.mkdirSync(targetDir, { recursive: true });
    const res = ensureAgyTrustedWorkspace(targetDir, { AGY_SETTINGS_PATH: settingsPath });
    assert.equal(res.ok, true, res.error);
    assert.equal(fs.existsSync(lockPath), false, "lockfile should be removed after write");
    const saved = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
    assert.ok(saved.trustedWorkspaces.includes(path.win32.resolve(targetDir)));
  });

  test("launcher launch-r1.ps1 invokes agy-trust.mjs for pane cwd even when dispatch had no --cwd", () => {
    const w = isolatedWorld("nocwd");
    const j = initJob(w, "agy-no-cwd");
    const promptFile = path.join(w.root, "p.md");
    fs.writeFileSync(promptFile, `issue ${j.job().subject.issueId} host Taiz shop s.example\nGhi report vào {{REPORT_PATH}}\n`);

    const d = raw(w, ["dispatch", "--job", j.dir, "--worker", "terminal-agy-nocwd", "--prompt", promptFile, "--cli", "agy", "--tier", "deep"]);
    assert.equal(d.code, 0, d.stderr);
    const psText = fs.readFileSync(d.last.launcherPath, "utf8");
    assert.match(psText, /agy-trust\.mjs/);
    assert.match(psText, /--cwd \(Get-Location\)\.Path/);
    assert.ok(psText.includes("& agy --model 'gemini-4-neon-high' --dangerously-skip-permissions -i "));
  });
});

describe("agy-dialog.mjs buffer detection & round matching", () => {
  test("detects Agy trust dialog with ANSI codes, workspace path, and answerKeys", () => {
    const ws = "E:\\Work\\apps\\F1GENZ_Review\\worker-api";
    const dlg = detectAgyDialog(makeTrustBuffer(ws, 0));
    assert.ok(dlg);
    assert.equal(dlg.kind, "trust_workspace");
    assert.equal(dlg.isTrustDialog, true);
    assert.equal(dlg.workspace, ws);
    assert.equal(dlg.selectedIndex, 0);
    assert.equal(dlg.trustOptionIndex, 0);
    assert.deepEqual(dlg.answerKeys, [["enter"], ["down", "enter"]]);

    assert.equal(isTrustDialogForRound(dlg, { roundCwd: "E:/Work/apps/F1GENZ_Review/worker-api/" }).match, true);
    assert.equal(isTrustDialogForRound(dlg, { roundCwd: "E:/Work/apps/Other" }).match, false);
  });

  test("refuses auto-Enter when cursor is on No, exit instead of Yes, I trust this folder", () => {
    const ws = "E:\\Work\\apps\\F1GENZ MultiLanguage\\worker";
    const dlg = detectAgyDialog(makeTrustBuffer(ws, 1));
    assert.ok(dlg);
    assert.equal(dlg.selectedIndex, 1);
    assert.equal(dlg.trustOptionIndex, 0);
    assert.deepEqual(dlg.answerKeys, [["up", "enter"], ["enter"]]);
    assert.equal(isTrustDialogForRound(dlg, { roundCwd: ws }).match, false);
  });

  test("detects generic Agy interactive choice prompt with answerKeys", () => {
    const dlg = detectAgyDialog(makeChoiceBuffer());
    assert.ok(dlg);
    assert.equal(dlg.kind, "choice");
    assert.equal(dlg.isTrustDialog, false);
    assert.equal(dlg.selectedIndex, 1);
    assert.equal(dlg.options.length, 3);
    assert.deepEqual(dlg.answerKeys, [["up", "enter"], ["enter"], ["down", "enter"]]);
  });

  test("does not false-positive on normal shell prompt or tool output", () => {
    assert.equal(detectAgyDialog("PS E:\\Work\\apps\\AntiFan> "), null);
    assert.equal(detectAgyDialog("Running unit tests...\n> note: all 42 checks passed\nDone.\n"), null);
  });
});

describe("leader-job wait / wait-any fallback dialog handling", () => {
  async function runWaitInProcess(w, j, { paneProbe, nudge, extraArgs = [] }) {
    const env = { ...w.env };
    const saved = {};
    for (const k of Object.keys(env)) {
      saved[k] = process.env[k];
      process.env[k] = env[k];
    }
    const mod = await import("../../scripts/leader/leader-job.mjs");
    mod.setPaneProbeImpl(paneProbe);
    mod.setNudgeImpl(nudge);
    const out = [];
    const orig = process.stdout.write.bind(process.stdout);
    process.stdout.write = (s, ...rest) => (String(s).startsWith('{"cmd"') ? (out.push(String(s)), true) : orig(s, ...rest));
    let code;
    try {
      code = await mod.main(["wait", "--job", j.dir, "--poll-ms", "20", "--dialog-check-sec", "0.02", "--timeout-min", "0.2", ...extraArgs]);
    } finally {
      process.stdout.write = orig;
      for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    return { code, lines: out.join("").split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l)) };
  }

  function setupAgyJob(w, slug, workerId, cwd) {
    const j = initJob(w, slug);
    fs.writeFileSync(
      path.join(w.config, "leader-terminals.json"),
      JSON.stringify({ schema: 1, leaders: ["terminal-1"], workers: { [workerId]: { leaderId: "terminal-1", title: slug, cli: "agy", assignedAt: Date.now() - 120_000 } } }),
    );
    const promptFile = path.join(w.root, `${slug}-prompt.md`);
    fs.writeFileSync(promptFile, `issue ${j.job().subject.issueId} host Taiz shop s.example\nGhi report vào {{REPORT_PATH}}\n`);
    const d = raw(w, ["dispatch", "--job", j.dir, "--worker", workerId, "--prompt", promptFile, "--cli", "agy", "--tier", "deep", ...(cwd ? ["--cwd", cwd] : [])]);
    assert.equal(d.code, 0, d.stderr);
    j.patch((job) => {
      job.rounds[0].dispatchedAt = Date.now() - 90_000;
    });
    return { j, d };
  }

  test("auto-sends Enter once on matching round cwd trust dialog, records trustAutoAccept, and settles once report arrives", async () => {
    const w = isolatedWorld("auto-trust");
    const projectDir = path.join(w.root, "trust-match-repo");
    fs.mkdirSync(projectDir, { recursive: true });
    const { j } = setupAgyJob(w, "agy-auto-trust", "terminal-agy-t1", projectDir);
    // Clear pre-trusted entry to confirm fallback re-trusts settings.json too.
    fs.writeFileSync(w.env.AGY_SETTINGS_PATH, JSON.stringify({ trustedWorkspaces: [] }), "utf8");

    let nudges = 0;
    let cleared = false;
    const res = await runWaitInProcess(w, j, {
      paneProbe: async () => ({ terminal: "terminal-agy-t1", cwd: projectDir, buffer: cleared ? "Working..." : makeTrustBuffer(path.win32.resolve(projectDir), 0) }),
      nudge: async () => {
        nudges++;
        cleared = true;
        writeReport(j, 1);
        return { sent: true };
      },
    });

    assert.equal(nudges, 1);
    assert.equal(res.code, 0);
    assert.ok(res.lines.some((l) => l.event === "agy-trust-accepted" && l.round === 1));
    assert.ok(res.lines.some((l) => l.event === "all-settled"));
    const savedRound = j.job().rounds[0];
    assert.equal(savedRound.trustAutoAccept?.sent, true);
    assert.equal(savedRound.trustAutoAccept?.workspace, path.win32.resolve(projectDir));
    const settings = JSON.parse(fs.readFileSync(w.env.AGY_SETTINGS_PATH, "utf8"));
    assert.ok(settings.trustedWorkspaces.includes(path.win32.resolve(projectDir)));
  });

  test("does not retry Enter a second time when trust dialog stays open; emits waiting_user with answerKeys (exit 5)", async () => {
    const w = isolatedWorld("stuck-trust");
    const projectDir = path.join(w.root, "trust-stuck-repo");
    fs.mkdirSync(projectDir, { recursive: true });
    const { j } = setupAgyJob(w, "agy-stuck-trust", "terminal-agy-t2", projectDir);

    let nudges = 0;
    const res = await runWaitInProcess(w, j, {
      paneProbe: async () => ({ terminal: "terminal-agy-t2", cwd: projectDir, buffer: makeTrustBuffer(path.win32.resolve(projectDir), 0) }),
      nudge: async () => {
        nudges++;
        return { sent: true };
      },
    });

    assert.equal(nudges, 1, "must only press Enter once per round");
    assert.equal(res.code, 5);
    const waitEv = res.lines.find((l) => l.event === "waiting_user");
    assert.ok(waitEv);
    assert.equal(waitEv.dialogKind, "trust_workspace");
    assert.deepEqual(waitEv.answerKeys, [["enter"], ["down", "enter"]]);
    assert.equal(waitEv.trustAutoAccept?.sent, true);
  });

  test("emits waiting_user immediately without auto-Enter for non-trust choice dialogs and wait-any surfaces exit 5", async () => {
    const w = isolatedWorld("choice-wait");
    const projectDir = path.join(w.root, "choice-repo");
    fs.mkdirSync(projectDir, { recursive: true });
    const { j } = setupAgyJob(w, "agy-choice-wait", "terminal-agy-t3", projectDir);

    let nudges = 0;
    const res = await runWaitInProcess(w, j, {
      paneProbe: async () => ({ terminal: "terminal-agy-t3", cwd: projectDir, buffer: makeChoiceBuffer() }),
      nudge: async () => {
        nudges++;
        return { sent: true };
      },
    });

    assert.equal(nudges, 0, "must never auto-Enter a generic choice prompt");
    assert.equal(res.code, 5);
    const waitEv = res.lines.find((l) => l.event === "waiting_user");
    assert.ok(waitEv);
    assert.equal(waitEv.dialogKind, "choice");
    assert.deepEqual(waitEv.answerKeys, [["up", "enter"], ["enter"], ["down", "enter"]]);

    // Also verify wait-any CLI passthrough via LEADER_PANE_SNAPSHOT_DIR.
    const snapDir = fs.mkdtempSync(path.join(TEMP, "snaps-"));
    fs.writeFileSync(path.join(snapDir, "terminal-agy-t3.json"), JSON.stringify({ cwd: projectDir, buffer: makeChoiceBuffer() }), "utf8");
    const waitAny = raw(w, ["wait-any", "--leader", "terminal-1", "--poll-ms", "20", "--dialog-check-sec", "0.02", "--timeout-min", "0.1"], {
      LEADER_PANE_SNAPSHOT_DIR: snapDir,
    });
    assert.equal(waitAny.code, 5, waitAny.stderr);
    assert.equal(waitAny.last.cmd, "wait-any");
    assert.equal(waitAny.last.exit, 5);
  });
});

describe("worker-status.mjs Agy dialog detection", () => {
  test("worker-status reports waiting_user + answerKeys when Agy pane shows trust dialog, and running otherwise (not NO_RUN_FILE)", async () => {
    const configDir = fs.mkdtempSync(path.join(TEMP, "ws-cfg-"));
    const runsDir = fs.mkdtempSync(path.join(TEMP, "ws-runs-"));
    const sessionsDir = fs.mkdtempSync(path.join(TEMP, "ws-sess-"));
    const ws = "E:\\Work\\apps\\F1GENZ_Review\\worker-api";
    const assignedAt = Date.now() - 5 * 60_000; // past 90s STARTING_WINDOW_MS
    fs.writeFileSync(
      path.join(configDir, "leader-terminals.json"),
      JSON.stringify({ schema: 1, leaders: ["terminal-1"], workers: { "terminal-agy-s1": { leaderId: "terminal-1", title: "agy", cli: "agy", assignedAt } } }),
    );

    const waiting = status({ terminal: "terminal-agy-s1", runsDir, sessionsDir, configDir, tools: 5, paneSnapshot: { cwd: ws, buffer: makeTrustBuffer(ws, 0) } });
    assert.equal(waiting.code, 0);
    assert.equal(waiting.out.cli, "agy");
    assert.equal(waiting.out.state, "waiting_user");
    assert.equal(waiting.out.dialogKind, "trust_workspace");
    assert.deepEqual(waiting.out.answerKeys, [["enter"], ["down", "enter"]]);

    const running = await statusAsync(
      { terminal: "terminal-agy-s1", runsDir, sessionsDir, configDir, tools: 5 },
      Date.now(),
      { readPaneSnapshot: async () => ({ terminal: "terminal-agy-s1", cwd: ws, buffer: "Working on edits..." }) },
    );
    assert.equal(running.code, 0);
    assert.equal(running.out.cli, "agy");
    assert.equal(running.out.state, "running");

    // CLI subprocess with LEADER_PANE_SNAPSHOT_DIR
    const snapDir = fs.mkdtempSync(path.join(TEMP, "ws-snap-"));
    fs.writeFileSync(path.join(snapDir, "terminal-agy-s1.json"), JSON.stringify({ cwd: ws, buffer: makeTrustBuffer(ws, 0) }), "utf8");
    const cliRes = spawnSync(process.execPath, [STATUS_CLI, "--terminal", "terminal-agy-s1", "--runs-dir", runsDir, "--config-dir", configDir], {
      encoding: "utf8",
      env: { ...process.env, LEADER_PANE_SNAPSHOT_DIR: snapDir },
    });
    assert.equal(cliRes.status, 0, cliRes.stderr);
    const parsed = JSON.parse(cliRes.stdout.trim());
    assert.equal(parsed.state, "waiting_user");
    assert.deepEqual(parsed.answerKeys, [["enter"], ["down", "enter"]]);
  });
});
