// antifan-leader-guard-agy.test.mjs - regression tests for bounded stdin,
// fail-open EPIPE/malformed-JSON handling, clean process exit, ENOENT fast-path,
// and bounded backward transcript scanning.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  appRestartDenial,
  registryRulesOutLeader,
  soloDevCliSafetyDenial,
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

// ---------------------------------------------------------------------------
// Solo Dev Local + 3 live-data safety belts, Agy side
// ---------------------------------------------------------------------------

const SOLO_ALLOWED = [
  "hrv whoiam",
  "hrv refresh-all",
  "hrv select 200001",
  "hrv login --no-open",
  "hrv login --no-open --org 200001",
  "haravan whoiam",
  "hrv theme info -j",
  "hrv theme list",
  "hrv theme fetch 1001507144 --only sections/a.liquid",
  "hrv theme fetch 999999",
  "hrv theme pull",
  "hrv theme push --only sections/a.liquid --nodelete",
  "hrv theme push sections/a.liquid,snippets/b.liquid --nodelete",
  "hrv theme push --nodelete --ignore config/settings_data.json",
  "hrv theme push --nodelete -x config/settings_data.json",
  "hrv theme push -nx config/settings_data.json",
  "hrv theme push --nodelete --only config/settings_data.json",
  "haravan theme push --only sections/a.liquid --nodelete",
  "hrv theme dev",
  "hrv theme publish 1001507144",
  "hrv theme push --help",
  "hrv theme push -h",
  "hrv api get /themes",
  "sapo whoiam",
  "sapo diff -j",
  "sapo backup -n snap",
  "sapo select seafoods",
  "sapo login --oauth -s seafoods",
  "sapo theme push --only assets/app.css --yes",
  "sapo theme push --only configs/settings_data.json",
  "sapo push --only assets/app.css",
  "shopify theme check",
  "shopify theme push --theme 123456789 --store demo-shop --only sections/a.liquid --nodelete",
  "shopify theme push --only config/settings_data.json",
  "shopify app dev --force",
  "cd E:/Work/customizes/Quybongsen; hrv theme push --only sections/a.liquid --nodelete",
  "Set-Location E:/Work/themes/devs2/Nova; hrv theme fetch 1",
  "cd sections && hrv theme info -j 2>&1 | head -20",
  "hrv theme info -j > out.json",
  "hrv whoiam | jq .",
  'powershell -Command "hrv theme push --only a.liquid --nodelete"',
  "& 'C:\\Users\\x\\AppData\\Roaming\\npm\\hrv.cmd' theme push --only a.liquid --nodelete",
  "cmd /c hrv whoiam",
  'orca orchestration send --body "hrv theme push without nodelete, hrv logout, shopify theme delete --force"',
  "orca orchestration check --json | jq .messages",
  "echo hrv theme push --force",
  "gh pr create --body 'run sapo logout and hrv theme delete'",
  `python -c "print('hrv logout')"`,
  `node -e "console.log('shopify theme delete --force')"`,
  'rg -n "hrv theme push" src',
  'git commit -m "document hrv theme push --force"',
  "cat > notes.md <<'EOF'\nhrv theme push\nhrv logout\nEOF",
  "cd E:\\Work\\themes\\devs2\\Shopify; echo ok",
  "pwsh -File scripts/antifan-restart.ps1 -DryRun",
  "npm test",
];

const SOLO_BLOCKED = [
  ["hrv theme push --only a.liquid", "REFUSED_THEME_PUSH_NODELETE"],
  ["hrv theme push", "REFUSED_THEME_PUSH_NODELETE"],
  ["haravan theme push --only a.liquid", "REFUSED_THEME_PUSH_NODELETE"],
  ["hrv theme push -on a.liquid", "REFUSED_THEME_PUSH_NODELETE"],
  ["hrv theme push --only a.liquid --nodelete=false", "REFUSED_THEME_PUSH_NODELETE"],
  ["cd sections && hrv theme push --only a.liquid", "REFUSED_THEME_PUSH_NODELETE"],
  ['bash -c "hrv theme push --only a.liquid"', "REFUSED_THEME_PUSH_NODELETE"],
  ['powershell -Command "cd x; hrv theme push --only a.liquid"', "REFUSED_THEME_PUSH_NODELETE"],
  ["hrv whoiam; hrv theme push --only a.liquid", "REFUSED_THEME_PUSH_NODELETE"],
  ["hrv theme push --nodelete", "REFUSED_THEME_PUSH_SETTINGS_DATA"],
  ["hrv theme push --nodelete --only config/**", "REFUSED_THEME_PUSH_SETTINGS_DATA"],
  ["hrv theme push --nodelete --only '**'", "REFUSED_THEME_PUSH_SETTINGS_DATA"],
  ["hrv theme push --nodelete --only '*'", "REFUSED_THEME_PUSH_SETTINGS_DATA"],
  ["hrv theme push --nodelete --only config/*.json", "REFUSED_THEME_PUSH_SETTINGS_DATA"],
  ["hrv theme push --nodelete --ignore sections/a.liquid", "REFUSED_THEME_PUSH_SETTINGS_DATA"],
  ["hrv theme push --nodelete --only sections/a.liquid --only config/**", "REFUSED_THEME_PUSH_SETTINGS_DATA"],
  ["sapo theme push", "REFUSED_THEME_PUSH_SETTINGS_DATA"],
  ["sapo push --only configs/**", "REFUSED_THEME_PUSH_SETTINGS_DATA"],
  ["sapo theme push --only config/*.json", "REFUSED_THEME_PUSH_SETTINGS_DATA"],
  ["shopify theme push --theme 123 --store demo-shop", "REFUSED_THEME_PUSH_SETTINGS_DATA"],
  ["shopify theme push --only config/** -n", "REFUSED_THEME_PUSH_SETTINGS_DATA"],
  ["hrv theme delete 1001507144", "REFUSED_THEME_DESTRUCTIVE"],
  ["haravan theme rm 1001507144", "REFUSED_THEME_DESTRUCTIVE"],
  ["sapo theme delete 1035075", "REFUSED_THEME_DESTRUCTIVE"],
  ["shopify theme delete -t 123", "REFUSED_THEME_DESTRUCTIVE"],
  ["hrv theme push --only a.liquid --nodelete --force", "REFUSED_THEME_DESTRUCTIVE"],
  ["hrv theme push --only a.liquid --nodelete --force=true", "REFUSED_THEME_DESTRUCTIVE"],
  ["hrv theme push --only a.liquid --nodelete --prune", "REFUSED_THEME_DESTRUCTIVE"],
  ["hrv theme push -f --only a.liquid --nodelete", "REFUSED_THEME_DESTRUCTIVE"],
  ["hrv theme push -nf --only a.liquid", "REFUSED_THEME_DESTRUCTIVE"],
  ["hrv theme fetch --prune", "REFUSED_THEME_DESTRUCTIVE"],
  ["sapo theme push --only a.css --force", "REFUSED_THEME_DESTRUCTIVE"],
  ["shopify theme push --force --only a.liquid -n", "REFUSED_THEME_DESTRUCTIVE"],
  ["hrv refresh-all --force", "REFUSED_THEME_DESTRUCTIVE"],
  ["hrv logout", "REFUSED_THEME_DESTRUCTIVE"],
  ["haravan logout", "REFUSED_THEME_DESTRUCTIVE"],
  ["sapo logout", "REFUSED_THEME_DESTRUCTIVE"],
  ["cd x; hrv logout", "REFUSED_THEME_DESTRUCTIVE"],
];

const bash = (command) => ({ toolName: "bash", input: { command } });

describe("antifan-leader-guard-agy solo dev safety belts", () => {
  test("every valid hrv / sapo / shopify / orca / echo shape is allowed, fast and without a subprocess", () => {
    const started = process.hrtime.bigint();
    for (const line of SOLO_ALLOWED) {
      assert.equal(soloDevCliSafetyDenial(bash(line), "E:/Work/x"), null, line);
    }
    const perCallMs = Number(process.hrtime.bigint() - started) / 1e6 / SOLO_ALLOWED.length;
    assert.ok(perCallMs < 10, `a call takes ${perCallMs}ms`);
  });

  test("the three belts refuse with their code and a remediation", () => {
    for (const [line, code] of SOLO_BLOCKED) {
      const reason = soloDevCliSafetyDenial(bash(line), "E:/Work/x");
      assert.ok(typeof reason === "string" && reason.startsWith(`${code}:`), `${line}: ${reason}`);
    }
    assert.match(soloDevCliSafetyDenial(bash("hrv theme push --only a.liquid")), /Add --nodelete\./);
  });

  test("secret reads, whole-environment dumps and raw kills of AntiFan are refused; look-alikes pass", () => {
    for (const command of [
      "cat ~/.antifan/otp-inbox.env",
      "type %USERPROFILE%\\.antifan\\otp-inbox.env",
      "echo $ANTIFAN_SECRET_OTP_KEY",
      "echo %ANTIFAN_SECRET_OTP_KEY%",
      "printenv",
      "env",
      "set",
      "Get-ChildItem env:",
      "gci env:ANTIFAN*",
    ]) {
      assert.match(soloDevCliSafetyDenial(bash(command)) ?? "", /^REFUSED_SECRET_EXPOSURE:/, command);
    }
    assert.match(soloDevCliSafetyDenial({ toolName: "read", input: { path: "C:/Users/Admin/.antifan/otp-inbox.env" } }) ?? "", /^REFUSED_SECRET_EXPOSURE:/);
    for (const command of ["taskkill /F /IM electron.exe", "Stop-Process -Name orca -Force", "taskkill /F /IM daemon-host.exe", "pkill electron"]) {
      assert.match(soloDevCliSafetyDenial(bash(command)) ?? "", /^REFUSED_APP_RESTART:/, command);
    }
    for (const command of ["printenv PATH", "git commit -m \"mention otp-inbox.env\"", "Get-ChildItem env:PATH", "taskkill /F /IM notepad.exe", "pwsh scripts/antifan-restart.ps1 -DryRun", "echo taskkill electron"]) {
      assert.equal(soloDevCliSafetyDenial(bash(command)), null, command);
    }
  });

  test("malformed calls and non-shell tools fail open", () => {
    for (const mapped of [null, undefined, "bash", 42, {}, { toolName: "bash" }, { toolName: "bash", input: { command: 7 } }, { toolName: "bash", input: null }, { toolName: "web_search", input: { query: "hrv logout" } }]) {
      assert.equal(soloDevCliSafetyDenial(mapped), null);
    }
  });

  test("the twin of the OMP planner: both hooks give the same verdict for every corpus line", async () => {
    const esbuild = await import("esbuild");
    const outfile = path.join(TEMP, "theme-push-policy.bundle.mjs");
    await esbuild.build({
      entryPoints: [path.join(REPO, "src", "omp-hooks", "theme-push-policy.ts")],
      bundle: true,
      format: "esm",
      platform: "node",
      target: "node20",
      logLevel: "silent",
      outfile,
    });
    const policy = await import(pathToFileURL(outfile).href);
    for (const line of SOLO_ALLOWED) {
      assert.notEqual(policy.planSoloDevThemeLine(line).decision, "block", `OMP planner on: ${line}`);
    }
    for (const [line, code] of SOLO_BLOCKED) {
      const plan = policy.planSoloDevThemeLine(line);
      assert.equal(plan.decision, "block", line);
      assert.equal(plan.code, code, line);
      assert.equal(soloDevCliSafetyDenial(bash(line)), plan.reason, `AGY and OMP reasons differ for: ${line}`);
    }
  });

  test("a PreToolUse call in a normal Orca Agy session (no terminal id) is allowed or denied by the belts", async () => {
    const env = { ...process.env, ANTIFAN_TERMINAL_SESSION_ID: "", ANTIFAN_DATA_ROOT: path.join(TEMP, "solo-data"), USERPROFILE: path.join(TEMP, "solo-home"), HOME: path.join(TEMP, "solo-home") };
    const call = (CommandLine) =>
      spawnHookAsync(["--event", "PreToolUse"], env, {
        writeStdin: JSON.stringify({ hookEventName: "PreToolUse", cwd: TEMP, toolCall: { name: "run_command", args: { CommandLine } } }),
        timeoutMs: 15000,
      });
    for (const line of ["hrv login --no-open", "hrv whoiam", "hrv select 200001", "hrv theme fetch 1001507144", "cd E:/Work/x; hrv theme push --only sections/a.liquid --nodelete", "orca orchestration check | jq ."]) {
      const res = await call(line);
      assert.equal(res.code, 0, res.stderr);
      assert.deepEqual(JSON.parse(res.stdout.trim()), { decision: "allow" }, line);
    }
    for (const [line, code] of [
      ["hrv theme push --only a.liquid", "REFUSED_THEME_PUSH_NODELETE"],
      ["hrv theme push --nodelete", "REFUSED_THEME_PUSH_SETTINGS_DATA"],
      ["hrv theme delete 1", "REFUSED_THEME_DESTRUCTIVE"],
      ["cat ~/.antifan/otp-inbox.env", "REFUSED_SECRET_EXPOSURE"],
    ]) {
      const res = await call(line);
      const out = JSON.parse(res.stdout.trim());
      assert.equal(out.decision, "deny", line);
      assert.ok(out.reason.startsWith(`${code}:`), out.reason);
    }
  });

  test("the belts also hold in an AntiFan terminal that is not a Leader", async () => {
    const env = {
      ...process.env,
      ANTIFAN_TERMINAL_SESSION_ID: "agy-solo-worker",
      ANTIFAN_DATA_ROOT: path.join(TEMP, "solo-data"),
      ANTIFAN_CONFIG_DIR: path.join(TEMP, "solo-data", "config"),
      LEADER_RUNS_DIR: path.join(TEMP, "solo-data", "runs"),
      USERPROFILE: path.join(TEMP, "solo-home"),
      HOME: path.join(TEMP, "solo-home"),
    };
    const call = (CommandLine) =>
      spawnHookAsync(["--event", "PreToolUse"], env, {
        writeStdin: JSON.stringify({ hookEventName: "PreToolUse", toolCall: { name: "run_command", args: { CommandLine } } }),
        timeoutMs: 15000,
      });
    const denied = JSON.parse((await call("hrv logout")).stdout.trim());
    assert.equal(denied.decision, "deny");
    assert.match(denied.reason, /^REFUSED_THEME_DESTRUCTIVE:/);
    assert.deepEqual(JSON.parse((await call("hrv theme push --only sections/a.liquid --nodelete")).stdout.trim()), { decision: "allow" });
  });
});
