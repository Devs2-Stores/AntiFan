// antifan-leader-guard-agy.test.mjs - regression tests for bounded stdin,
// fail-open EPIPE/malformed-JSON handling, clean process exit, ENOENT fast-path,
// and bounded backward transcript scanning.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  appRestartDenial,
  registryRulesOutLeader,
  visitLinesFromEnd,
} from "../../src/agy-hooks/antifan-leader-guard-agy.mjs";
import { buildAgyHooksBlock } from "../../scripts/install-agy-hooks.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const HOOK_SCRIPT = path.join(REPO, "src", "agy-hooks", "antifan-leader-guard-agy.mjs");
const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), "agy-hook-hardening-"));

after(() => {
  fs.rmSync(TEMP, { recursive: true, force: true });
});

function spawnHookAsync(args, env, { writeStdin, closeStdin = true, closeStdoutEarly = false, timeoutMs = 4000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [HOOK_SCRIPT, ...args], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill("SIGKILL"); } catch {}
    }, timeoutMs);

    if (closeStdoutEarly) {
      child.stdout.destroy();
    } else {
      child.stdout.on("data", (chunk) => {
        stdout += chunk.toString("utf8");
      });
    }
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      try { child.stdin.destroy(); } catch {}
      resolve({ code, signal, stdout, stderr, timedOut });
    });

    if (typeof writeStdin === "string") {
      child.stdin.write(writeStdin);
    }
    if (closeStdin) {
      child.stdin.end();
    }
  });
}

describe("antifan-leader-guard-agy resilience & bounded I/O", () => {
  test("malformed JSON on an open stdin pipe recovers hookEventName via regex without --event and fails open", async () => {
    const res = await spawnHookAsync(
      [],
      { ...process.env, ANTIFAN_AGY_HOOK_STDIN_TIMEOUT_MS: "250", ANTIFAN_TERMINAL_SESSION_ID: "" },
      {
        writeStdin: '{"hookEventName":"PreToolUse", "broken": ',
        closeStdin: false,
        timeoutMs: 8000,
      },
    );
    assert.equal(res.timedOut, false, "hook must not hang on open stdin pipe");
    assert.equal(res.code, 0, `expected exit 0, got ${res.code}; stderr=${res.stderr}`);
    assert.equal(res.stdout.trim(), '{"decision":"allow"}');
  });

  test("stdin split across two chunks beyond the idle timeout is still evaluated", async () => {
    const payload = JSON.stringify({ hookEventName: "PreToolUse", toolCall: { name: "read_file" } });
    const cut = Math.floor(payload.length / 2);
    const env = { ...process.env, ANTIFAN_AGY_HOOK_STDIN_TIMEOUT_MS: "1500", ANTIFAN_TERMINAL_SESSION_ID: "" };
    const child = spawn(process.execPath, [HOOK_SCRIPT], { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stdin.write(payload.slice(0, cut));
    // Idle gap shorter than the timeout but total elapsed longer than a fixed-from-start timer.
    await new Promise((r) => setTimeout(r, 1000));
    child.stdin.write(payload.slice(cut, cut + 3));
    await new Promise((r) => setTimeout(r, 1000));
    child.stdin.end(payload.slice(cut + 3));
    const code = await new Promise((r) => child.on("close", r));
    assert.equal(code, 0);
    assert.equal(stdout.trim(), '{"decision":"allow"}');
  });

  test("unclosed silent stdin pipe hits internal deadline and exits 0 promptly", async () => {
    const res = await spawnHookAsync(
      [],
      { ...process.env, ANTIFAN_AGY_HOOK_STDIN_TIMEOUT_MS: "250", ANTIFAN_TERMINAL_SESSION_ID: "" },
      {
        closeStdin: false,
        timeoutMs: 8000,
      },
    );
    assert.equal(res.timedOut, false, "hook must hit internal stdin timeout rather than hanging");
    assert.equal(res.code, 0, `expected exit 0, got ${res.code}; stderr=${res.stderr}`);
    assert.equal(res.stdout.trim(), "{}");
  });

  test("closed stdout pipe (EPIPE) exits 0 instead of crashing with exit 1", async () => {
    const res = await spawnHookAsync(
      [],
      { ...process.env, ANTIFAN_TERMINAL_SESSION_ID: "" },
      {
        writeStdin: JSON.stringify({ hookEventName: "PreToolUse", toolCall: { name: "read_file" } }),
        closeStdin: true,
        closeStdoutEarly: true,
        timeoutMs: 8000,
      },
    );
    assert.equal(res.timedOut, false);
    assert.equal(res.code, 0, `expected exit 0 on EPIPE, got ${res.code}; stderr=${res.stderr}`);
  });

  test("missing leader-terminals.json (ENOENT) rules out leader on fast path without loading OMP guard", () => {
    const emptyConfig = fs.mkdtempSync(path.join(TEMP, "no-registry-"));
    const result = registryRulesOutLeader("terminal-worker", { ANTIFAN_CONFIG_DIR: emptyConfig });
    assert.equal(result, false);
  });

  test("visitLinesFromEnd respects maxBytes cap on multi-MB transcripts", () => {
    const bigFile = path.join(TEMP, "big-transcript.jsonl");
    const line = JSON.stringify({ type: "tool_result", payload: "x".repeat(900) }) + "\n";
    const fd = fs.openSync(bigFile, "w");
    try {
      const block = line.repeat(256); // ~240 KB per block
      for (let i = 0; i < 25; i += 1) fs.writeSync(fd, block); // ~6 MB
    } finally {
      fs.closeSync(fd);
    }
    let visitedBytes = 0;
    visitLinesFromEnd(
      bigFile,
      (text) => {
        visitedBytes += text.length + 1;
        return false;
      },
      256 * 1024,
      512 * 1024,
    );
    assert.ok(visitedBytes >= 256 * 1024, `expected at least one chunk scanned (>= 256 KB), scanned ${visitedBytes} bytes`);
    assert.ok(visitedBytes <= 768 * 1024, `expected bounded scan (<= 768 KB), scanned ${visitedBytes} bytes`);
  });

  test("install-agy-hooks passes --event <EventName> and empty-stdin --event PreToolUse fails open with decision allow", async () => {
    const block = buildAgyHooksBlock("C:/fake/antifan-leader-guard-agy.mjs", "node");
    assert.match(block.PreInvocation[0].command, /--event PreInvocation$/);
    assert.match(block.PostInvocation[0].command, /--event PostInvocation$/);
    assert.match(block.PreToolUse[0].hooks[0].command, /--event PreToolUse$/);
    assert.match(block.PostToolUse[0].hooks[0].command, /--event PostToolUse$/);
    assert.match(block.Stop[0].command, /--event Stop$/);

    const res = await spawnHookAsync(
      ["--event", "PreToolUse"],
      { ...process.env, ANTIFAN_AGY_HOOK_STDIN_TIMEOUT_MS: "250", ANTIFAN_TERMINAL_SESSION_ID: "" },
      { closeStdin: false, timeoutMs: 8000 },
    );
    assert.equal(res.timedOut, false);
    assert.equal(res.code, 0);
    assert.deepEqual(JSON.parse(res.stdout.trim()), { decision: "allow" });
  });
});

describe("antifan-leader-guard-agy app-restart gate", () => {
  const home = path.join(TEMP, "home");
  const guardPath = path.join(home, ".omp", "agent", "hooks", "pre", "antifan-leader-guard.js");
  const dataRoot = path.join(TEMP, "data");
  const configDir = path.join(dataRoot, "config");
  const kill = { toolName: "bash", input: { command: "taskkill /F /IM electron.exe" } };

  test("setup: bundle the OMP leader-guard the way install-omp-hooks does", async () => {
    const esbuild = await import("esbuild");
    fs.mkdirSync(path.dirname(guardPath), { recursive: true });
    fs.mkdirSync(configDir, { recursive: true });
    await esbuild.build({
      entryPoints: [path.join(REPO, "src", "omp-hooks", "leader-guard.ts")],
      bundle: true,
      format: "esm",
      platform: "node",
      target: "node20",
      logLevel: "silent",
      outfile: guardPath,
    });
  });

  test("a non-leader Agy terminal is refused killing electron, and allowed an ordinary command", async () => {
    const env = {
      ...process.env,
      USERPROFILE: home,
      HOME: home,
      ANTIFAN_TERMINAL_SESSION_ID: "agy-worker-1",
      ANTIFAN_DATA_ROOT: dataRoot,
      ANTIFAN_CONFIG_DIR: configDir,
      LEADER_RUNS_DIR: path.join(dataRoot, "runs"),
    };
    const call = (CommandLine) =>
      spawnHookAsync(["--event", "PreToolUse"], env, {
        writeStdin: JSON.stringify({ hookEventName: "PreToolUse", toolCall: { name: "run_command", args: { CommandLine } } }),
        timeoutMs: 15000,
      });

    const denied = await call("taskkill /F /IM electron.exe");
    assert.equal(denied.code, 0, denied.stderr);
    const deniedOut = JSON.parse(denied.stdout.trim());
    assert.equal(deniedOut.decision, "deny");
    assert.match(deniedOut.reason, /REFUSED_APP_RESTART/);

    const allowed = await call("npm test");
    assert.deepEqual(JSON.parse(allowed.stdout.trim()), { decision: "allow" });
  });

  test("outside an AntiFan terminal the same kill is still refused", async () => {
    const res = await spawnHookAsync(
      ["--event", "PreToolUse"],
      { ...process.env, USERPROFILE: home, HOME: home, ANTIFAN_TERMINAL_SESSION_ID: "", ANTIFAN_DATA_ROOT: dataRoot },
      {
        writeStdin: JSON.stringify({ hookEventName: "PreToolUse", toolCall: { name: "run_command", args: { CommandLine: "Stop-Process -Name electron -Force" } } }),
        timeoutMs: 15000,
      },
    );
    assert.equal(JSON.parse(res.stdout.trim()).decision, "deny");
  });

  test("quote-obfuscated kill passes the pre-check, and a missing OMP bundle fails open", async () => {
    const env = { ANTIFAN_DATA_ROOT: dataRoot };
    const obfuscated = { toolName: "bash", input: { command: 'task"kill" /F /IM electron.exe' } };
    assert.match(await appRestartDenial(obfuscated, { guardPath, env }), /REFUSED_APP_RESTART/);
    assert.equal(await appRestartDenial(kill, { guardPath: path.join(TEMP, "absent.js"), env }), null);
    assert.equal(await appRestartDenial({ toolName: "read", input: { path: "kill.txt" } }, { guardPath, env }), null);
  });
});
