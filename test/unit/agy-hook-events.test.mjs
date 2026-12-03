// agy-hook-events.test.mjs - unit tests for AntiFan agy lifecycle hook events,
// installer (on fake config dir), atomic writes, fail-open, no-secret-leak, and agy-activity reader/classifier.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  AGY_ACTIVITY_SCHEMA,
  agyActivityPath,
  buildAgyActivityRecord,
  extractSafeToolName,
  recordAgyActivity,
} from "../../src/agy-hooks/antifan-leader-guard-agy.mjs";
import {
  classifyAgyActivity,
  readAgyActivity,
  resolveRunsDir,
} from "../../scripts/leader/agy-activity.mjs";
import {
  AGY_HOOKS_BLOCK_KEY,
  buildAgyHooksBlock,
  checkAgyHooks,
  installAgyHooks,
  rollbackAgyHooks,
} from "../../scripts/install-agy-hooks.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const HOOK_SCRIPT = path.join(REPO, "src", "agy-hooks", "antifan-leader-guard-agy.mjs");
const INSTALL_SCRIPT = path.join(REPO, "scripts", "install-agy-hooks.mjs");
const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), "agy-hook-events-"));

after(() => {
  fs.rmSync(TEMP, { recursive: true, force: true });
});

function makeWorld(prefix = "w-") {
  const root = fs.mkdtempSync(path.join(TEMP, prefix));
  const dataRoot = path.join(root, "data");
  const configDir = path.join(dataRoot, "config");
  const runsDir = path.join(dataRoot, "runtime", "runs");
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });
  fs.writeFileSync(
    path.join(configDir, "leader-terminals.json"),
    JSON.stringify({ schema: 1, leaders: ["terminal-lead"], workers: { "terminal-worker": { cli: "agy" } } }),
    "utf8",
  );
  return { root, dataRoot, configDir, runsDir };
}

function runHook(payload, env) {
  const r = spawnSync(process.execPath, [HOOK_SCRIPT], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    env,
  });
  return {
    status: r.status,
    stdout: String(r.stdout ?? ""),
    stderr: String(r.stderr ?? ""),
    json: r.stdout ? JSON.parse(r.stdout.trim()) : null,
  };
}

describe("event -> state mapping, counts, and atomic writes", () => {
  test("maps PreInvocation, PreToolUse, PostToolUse (any tool), PostInvocation, and Stop accurately", () => {
    const w = makeWorld("map-");
    const env = {
      ...process.env,
      ANTIFAN_DATA_ROOT: w.dataRoot,
      ANTIFAN_CONFIG_DIR: w.configDir,
      LEADER_RUNS_DIR: w.runsDir,
      ANTIFAN_TERMINAL_SESSION_ID: "terminal-worker",
    };

    // 1. PreInvocation -> thinking
    const preInv = runHook(
      {
        hookEventName: "PreInvocation",
        conversationId: "conv-100",
        prompt: "TOP_SECRET_PROMPT_DO_NOT_LOG",
      },
      env,
    );
    assert.equal(preInv.status, 0, preInv.stderr);
    assert.deepEqual(preInv.json, {});

    const a1 = readAgyActivity("terminal-worker", { runsDir: w.runsDir });
    assert.ok(a1);
    assert.equal(a1.schema, AGY_ACTIVITY_SCHEMA);
    assert.equal(a1.terminalId, "terminal-worker");
    assert.equal(Number.isInteger(a1.pid) && a1.pid > 0, true);
    assert.equal(a1.conversationId, "conv-100");
    assert.equal(a1.lastEvent, "PreInvocation");
    assert.equal(a1.state, "thinking");
    assert.equal(a1.invocationStartedAt, a1.lastEventAt);
    assert.equal(a1.tool, undefined);
    assert.equal(a1.toolStartedAt, undefined);
    assert.equal(a1.stopAt, undefined);
    assert.deepEqual(a1.counts, { events: 1, tools: 0 });

    // 2. PreToolUse (non-MCP tool: run_command) -> tool
    const preTool = runHook(
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-100",
        toolCall: {
          name: "run_command",
          args: { CommandLine: "echo SUPER_SECRET_TOKEN_12345" },
        },
      },
      env,
    );
    assert.equal(preTool.status, 0, preTool.stderr);
    assert.deepEqual(preTool.json, { decision: "allow" });

    const a2 = readAgyActivity("terminal-worker", { runsDir: w.runsDir });
    assert.equal(a2.lastEvent, "PreToolUse");
    assert.equal(a2.state, "tool");
    assert.equal(a2.tool, "run_command");
    assert.equal(a2.toolStartedAt, a2.lastEventAt);
    assert.equal(a2.invocationStartedAt, a1.invocationStartedAt);
    assert.deepEqual(a2.counts, { events: 2, tools: 1 });

    // 3. PostToolUse (non-MCP tool: run_command, NOT only call_mcp_tool) -> thinking
    const postTool = runHook(
      {
        hookEventName: "PostToolUse",
        conversationId: "conv-100",
        toolCall: {
          name: "run_command",
          args: { CommandLine: "echo SUPER_SECRET_TOKEN_12345" },
        },
        output: "SECRET_STDOUT_VALUE",
      },
      env,
    );
    assert.equal(postTool.status, 0, postTool.stderr);
    assert.deepEqual(postTool.json, {});

    const a3 = readAgyActivity("terminal-worker", { runsDir: w.runsDir });
    assert.equal(a3.lastEvent, "PostToolUse");
    assert.equal(a3.state, "thinking");
    assert.equal(a3.tool, "run_command");
    assert.equal(a3.toolStartedAt, undefined);
    assert.deepEqual(a3.counts, { events: 3, tools: 1 });

    // 4. PreToolUse + PostToolUse for MCP tool records tool name without arguments
    const preMcp = runHook(
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-100",
        toolCall: {
          name: "call_mcp_tool",
          args: {
            ServerName: "antifan",
            ToolName: "anti_browser_tabs_list",
            Arguments: { apiKey: "SECRET_MCP_ARG" },
          },
        },
      },
      env,
    );
    assert.equal(preMcp.status, 0);
    assert.deepEqual(preMcp.json, { decision: "allow" });

    const a4 = readAgyActivity("terminal-worker", { runsDir: w.runsDir });
    assert.equal(a4.state, "tool");
    assert.equal(a4.tool, "anti.browser.tabs_list");
    assert.deepEqual(a4.counts, { events: 4, tools: 2 });

    // 5. PostInvocation -> idle (no stopAt)
    const postInv = runHook(
      {
        hookEventName: "PostInvocation",
        conversationId: "conv-100",
      },
      env,
    );
    assert.equal(postInv.status, 0);
    assert.deepEqual(postInv.json, {});

    const a5 = readAgyActivity("terminal-worker", { runsDir: w.runsDir });
    assert.equal(a5.lastEvent, "PostInvocation");
    assert.equal(a5.state, "idle");
    assert.equal(a5.toolStartedAt, undefined);
    assert.equal(a5.stopAt, undefined);
    assert.deepEqual(a5.counts, { events: 5, tools: 2 });

    // 6. Stop -> idle + stopAt set
    const stopEv = runHook(
      {
        hookEventName: "Stop",
        conversationId: "conv-100",
      },
      env,
    );
    assert.equal(stopEv.status, 0);
    assert.deepEqual(stopEv.json, {});

    const a6 = readAgyActivity("terminal-worker", { runsDir: w.runsDir });
    assert.equal(a6.lastEvent, "Stop");
    assert.equal(a6.state, "idle");
    assert.equal(a6.stopAt, a6.lastEventAt);
    assert.deepEqual(a6.counts, { events: 6, tools: 2 });

    // Atomic write check: no leftover .tmp files in runsDir
    const leftover = fs.readdirSync(w.runsDir).filter((name) => name.includes(".tmp-"));
    assert.deepEqual(leftover, []);
  });

  test("never writes prompt, tool argument contents, output, or secrets into .agy.json", () => {
    const w = makeWorld("nosecret-");
    const env = {
      ...process.env,
      LEADER_RUNS_DIR: w.runsDir,
      ANTIFAN_DATA_ROOT: w.dataRoot,
      ANTIFAN_CONFIG_DIR: w.configDir,
      ANTIFAN_TERMINAL_SESSION_ID: "terminal-secret-check",
    };

    const secrets = [
      "SECRET_PROMPT_ALPHA",
      "SECRET_CMD_BETA",
      "SECRET_CONTENT_GAMMA",
      "SECRET_MCP_DELTA",
      "SECRET_TRANSCRIPT_PATH",
    ];

    runHook(
      {
        hookEventName: "PreInvocation",
        conversationId: "conv-sec",
        prompt: secrets[0],
        transcriptPath: `C:/private/${secrets[4]}.jsonl`,
      },
      env,
    );
    runHook(
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-sec",
        toolCall: {
          name: "write_file",
          args: { Path: "E:/secret.txt", Content: secrets[2], CommandLine: secrets[1] },
        },
      },
      env,
    );
    const rawWriteTool = fs.readFileSync(path.join(w.runsDir, "terminal-secret-check.agy.json"), "utf8");
    for (const s of secrets) {
      assert.equal(rawWriteTool.includes(s), false, `secret ${s} must never appear in activity file`);
    }

    runHook(
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-sec",
        toolCall: {
          name: "call_mcp_tool",
          args: {
            ServerName: "antifan",
            ToolName: "anti_sheet_write_cell",
            Arguments: { value: secrets[3], token: "Bearer xyz" },
          },
        },
      },
      env,
    );
    const rawMcpTool = fs.readFileSync(path.join(w.runsDir, "terminal-secret-check.agy.json"), "utf8");
    for (const s of secrets) {
      assert.equal(rawMcpTool.includes(s), false, `secret ${s} must never appear after MCP tool`);
    }
    assert.equal(rawMcpTool.includes("Bearer xyz"), false);
    assert.equal(extractSafeToolName({ name: "run_command", args: { CommandLine: "rm -rf /" } }), "run_command");
  });

  test("does not write activity when ANTIFAN_TERMINAL_SESSION_ID is absent", () => {
    const w = makeWorld("noterm-");
    const env = { ...process.env, LEADER_RUNS_DIR: w.runsDir, ANTIFAN_DATA_ROOT: w.dataRoot };
    delete env.ANTIFAN_TERMINAL_SESSION_ID;

    const r = runHook({ hookEventName: "PreInvocation", conversationId: "conv-x" }, env);
    assert.equal(r.status, 0);
    assert.deepEqual(r.json, {});
    assert.deepEqual(fs.readdirSync(w.runsDir), []);
  });

  test("resets counts on a new conversationId on the same terminal", () => {
    const t1 = "2026-12-02T09:00:00.000Z";
    const t2 = "2026-12-02T09:01:00.000Z";
    const r1 = buildAgyActivityRecord({
      prev: null,
      terminalId: "term-1",
      eventName: "PreToolUse",
      input: { conversationId: "conv-A", toolCall: { name: "read_file" } },
      now: t1,
      pid: 4242,
    });
    assert.deepEqual(r1.counts, { events: 1, tools: 1 });

    const r2 = buildAgyActivityRecord({
      prev: r1,
      terminalId: "term-1",
      eventName: "PreInvocation",
      input: { conversationId: "conv-B" },
      now: t2,
      pid: 4242,
    });
    assert.equal(r2.conversationId, "conv-B");
    assert.deepEqual(r2.counts, { events: 1, tools: 0 });
    assert.equal(r2.tool, undefined);
    assert.equal(r2.toolStartedAt, undefined);
  });
});

describe("fail-open & guard preservation", () => {
  test("fails open when runsDir is not writable (blocked by a regular file) without affecting stdout, exit code, or Leader guard decisions", () => {
    const w = makeWorld("failopen-");
    // Place a regular file where runsDir points so mkdirSync/writeFileSync fails with EEXIST/ENOTDIR.
    const blockedRuns = path.join(w.root, "runs-is-a-file");
    fs.writeFileSync(blockedRuns, "cannot create files under this path\n", "utf8");

    const workerEnv = {
      ...process.env,
      ANTIFAN_DATA_ROOT: w.dataRoot,
      ANTIFAN_CONFIG_DIR: w.configDir,
      LEADER_RUNS_DIR: blockedRuns,
      ANTIFAN_TERMINAL_SESSION_ID: "terminal-worker",
    };

    // Direct call returns false and completes well within 20 ms
    const t0 = performance.now();
    const ok = recordAgyActivity({
      terminalId: "terminal-worker",
      eventName: "PreToolUse",
      input: { conversationId: "conv-fo", toolCall: { name: "run_command" } },
      env: workerEnv,
    });
    const elapsedMs = performance.now() - t0;
    assert.equal(ok, false);
    assert.ok(elapsedMs < 20, `fail-open write took ${elapsedMs.toFixed(2)} ms (expected < 20 ms)`);

    // Subprocess PreInvocation still exits 0 with clean {} stdout and empty stderr
    const preInv = runHook({ hookEventName: "PreInvocation", conversationId: "conv-fo" }, workerEnv);
    assert.equal(preInv.status, 0);
    assert.equal(preInv.stdout, "{}");
    assert.equal(preInv.stderr, "");

    // Subprocess PreToolUse allow still returns clean JSON decision
    const allowRes = runHook(
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-fo",
        toolCall: { name: "read_file", args: { Path: "E:/Work/apps/AntiFan/README.md" } },
      },
      workerEnv,
    );
    assert.equal(allowRes.status, 0);
    assert.equal(allowRes.stdout, '{"decision":"allow"}');
    assert.equal(allowRes.stderr, "");

    // Leader guard deny decision is completely preserved even when runsDir write fails
    const leaderEnv = {
      ...workerEnv,
      ANTIFAN_TERMINAL_SESSION_ID: "terminal-lead",
    };
    const denyRes = runHook(
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-lead-fo",
        toolCall: {
          name: "call_mcp_tool",
          args: { ServerName: "antifan", ToolName: "anti_sheet_write_cell", Arguments: {} },
        },
      },
      leaderEnv,
    );
    assert.equal(denyRes.status, 0, denyRes.stderr);
    assert.equal(denyRes.json.decision, "deny");
    assert.match(denyRes.json.reason, /REFUSED_LEADER_SHEET_WRITE/);
    assert.equal(denyRes.stderr, "");
  });

  test("normal atomic activity write stays well under 20 ms", () => {
    const w = makeWorld("perf-");
    const env = { ...process.env, LEADER_RUNS_DIR: w.runsDir };
    // Warm up dir creation once
    assert.equal(
      recordAgyActivity({ terminalId: "term-perf", eventName: "PreInvocation", input: { conversationId: "c1" }, env }),
      true,
    );
    const t0 = performance.now();
    const ok = recordAgyActivity({
      terminalId: "term-perf",
      eventName: "PreToolUse",
      input: { conversationId: "c1", toolCall: { name: "run_command" } },
      env,
    });
    const elapsedMs = performance.now() - t0;
    assert.equal(ok, true);
    assert.ok(elapsedMs < 20, `recordAgyActivity took ${elapsedMs.toFixed(2)} ms (expected < 20 ms)`);
  });
});

describe("agy-activity reader & classifier", () => {
  test("readAgyActivity returns parsed object or null on missing/corrupt/bad-schema/unsafe-id", () => {
    const w = makeWorld("reader-");
    assert.equal(readAgyActivity("non-existent", { runsDir: w.runsDir }), null);
    assert.equal(readAgyActivity("../escape", { runsDir: w.runsDir }), null);
    assert.equal(readAgyActivity("bad/slash", { runsDir: w.runsDir }), null);
    assert.equal(agyActivityPath("..", { LEADER_RUNS_DIR: w.runsDir }), null);

    // Corrupt JSON -> null
    fs.writeFileSync(path.join(w.runsDir, "corrupt.agy.json"), "{broken json", "utf8");
    assert.equal(readAgyActivity("corrupt", { runsDir: w.runsDir }), null);

    // Wrong schema -> null
    fs.writeFileSync(
      path.join(w.runsDir, "wrong-schema.agy.json"),
      JSON.stringify({ schema: "other/1", state: "thinking" }),
      "utf8",
    );
    assert.equal(readAgyActivity("wrong-schema", { runsDir: w.runsDir }), null);

    // Valid file via ANTIFAN_DATA_ROOT precedence
    assert.equal(
      resolveRunsDir({ env: { ANTIFAN_DATA_ROOT: w.dataRoot } }),
      path.resolve(w.runsDir),
    );
    assert.equal(
      recordAgyActivity({
        terminalId: "term-ok",
        eventName: "PreInvocation",
        input: { conversationId: "conv-read" },
        env: { ANTIFAN_DATA_ROOT: w.dataRoot },
      }),
      true,
    );
    const loaded = readAgyActivity("term-ok", { env: { ANTIFAN_DATA_ROOT: w.dataRoot } });
    assert.ok(loaded);
    assert.equal(loaded.terminalId, "term-ok");
    assert.equal(loaded.state, "thinking");
  });

  test("classifyAgyActivity returns working, waiting_tool, idle_prompt, stopped, unknown", () => {
    const base = Date.parse("2026-12-02T10:00:00.000Z");
    const iso = (offsetMs) => new Date(base + offsetMs).toISOString();

    // unknown cases
    assert.equal(classifyAgyActivity(null, base), "unknown");
    assert.equal(classifyAgyActivity(undefined, base), "unknown");
    assert.equal(classifyAgyActivity({ schema: "wrong/1", state: "thinking" }, base), "unknown");
    assert.equal(classifyAgyActivity({ schema: AGY_ACTIVITY_SCHEMA, state: "bogus" }, base), "unknown");

    // PreInvocation / PostToolUse -> working
    assert.equal(
      classifyAgyActivity(
        { schema: AGY_ACTIVITY_SCHEMA, state: "thinking", lastEvent: "PreInvocation", lastEventAt: iso(0) },
        base + 5_000,
      ),
      "working",
    );
    assert.equal(
      classifyAgyActivity(
        { schema: AGY_ACTIVITY_SCHEMA, state: "thinking", lastEvent: "PostToolUse", lastEventAt: iso(0) },
        base + 60_000,
      ),
      "working",
    );

    // PreToolUse without PostToolUse -> waiting_tool, even after a very long silence (Orca rule)
    const longToolObj = {
      schema: AGY_ACTIVITY_SCHEMA,
      state: "tool",
      lastEvent: "PreToolUse",
      tool: "run_command",
      toolStartedAt: iso(0),
      lastEventAt: iso(0),
    };
    assert.equal(classifyAgyActivity(longToolObj, base + 2_000), "waiting_tool");
    assert.equal(classifyAgyActivity(longToolObj, base + 45 * 60_000), "waiting_tool");

    // PostInvocation -> idle_prompt
    assert.equal(
      classifyAgyActivity(
        { schema: AGY_ACTIVITY_SCHEMA, state: "idle", lastEvent: "PostInvocation", lastEventAt: iso(0) },
        base + 10_000,
      ),
      "idle_prompt",
    );

    // Stop (state: "idle" + stopAt, or explicit state: "stopped") -> stopped
    assert.equal(
      classifyAgyActivity(
        { schema: AGY_ACTIVITY_SCHEMA, state: "idle", lastEvent: "Stop", lastEventAt: iso(0), stopAt: iso(0) },
        base + 1_000,
      ),
      "stopped",
    );
    assert.equal(
      classifyAgyActivity(
        { schema: AGY_ACTIVITY_SCHEMA, state: "stopped", lastEvent: "Stop", lastEventAt: iso(0), stopAt: iso(0) },
        base + 1_000,
      ),
      "stopped",
    );
  });
});

describe("install-agy-hooks installer (isolated fake config dir)", () => {
  test("installs hook script, registers PreInvocation/PostInvocation/PreToolUse(*)/PostToolUse(*)/Stop in hooks.json, preserves sibling blocks, checks, and rolls back", () => {
    const fakeHome = fs.mkdtempSync(path.join(TEMP, "fake-home-"));
    const fakeConfigDir = path.join(fakeHome, ".gemini", "config");
    fs.mkdirSync(path.join(fakeConfigDir, "hooks"), { recursive: true });

    // Pre-existing hooks.json with sibling blocks and old PostToolUse(call_mcp_tool)
    const existingHooksJson = {
      "superpowers-bootstrap": {
        SessionStart: [{ type: "command", command: "node C:/fake/superpowers-bootstrap.mjs", timeout: 5 }],
      },
      "antifan-leader-guard": {
        PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "bun old.mjs", timeout: 10 }] }],
        PostToolUse: [{ matcher: "call_mcp_tool", hooks: [{ type: "command", command: "bun old.mjs", timeout: 5 }] }],
        Stop: [{ type: "command", command: "bun old.mjs", timeout: 10 }],
      },
      "orca-status": {
        PreInvocation: [{ type: "command", command: "C:/fake/orca-pre.cmd", timeout: 10 }],
      },
    };
    const hooksJsonPath = path.join(fakeConfigDir, "hooks.json");
    fs.writeFileSync(hooksJsonPath, `${JSON.stringify(existingHooksJson, null, 2)}\n`, "utf8");
    const installedScriptPath = path.join(fakeConfigDir, "hooks", "antifan-leader-guard-agy.mjs");
    fs.writeFileSync(installedScriptPath, "// previous hook version\n", "utf8");

    // 1. --check before install reports STALE (exit 1)
    const preCheck = spawnSync(process.execPath, [INSTALL_SCRIPT, "--check", "--config-dir", fakeConfigDir], {
      encoding: "utf8",
    });
    assert.equal(preCheck.status, 1, preCheck.stdout + preCheck.stderr);
    assert.match(preCheck.stdout, /STALE/);

    // 2. --install via CLI updates script + hooks.json + manifest
    const installed = spawnSync(process.execPath, [INSTALL_SCRIPT, "--install", "--config-dir", fakeConfigDir], {
      encoding: "utf8",
    });
    assert.equal(installed.status, 0, installed.stderr);
    assert.match(installed.stdout, /INSTALLED/);

    const updatedJson = JSON.parse(fs.readFileSync(hooksJsonPath, "utf8"));
    // Sibling blocks preserved verbatim
    assert.deepEqual(updatedJson["superpowers-bootstrap"], existingHooksJson["superpowers-bootstrap"]);
    assert.deepEqual(updatedJson["orca-status"], existingHooksJson["orca-status"]);

    // antifan-leader-guard block matches expected 5 events with wildcard PostToolUse
    const block = updatedJson[AGY_HOOKS_BLOCK_KEY];
    assert.deepEqual(block, buildAgyHooksBlock(installedScriptPath, "bun"));
    assert.ok(Array.isArray(block.PreInvocation) && block.PreInvocation.length === 1);
    assert.ok(Array.isArray(block.PostInvocation) && block.PostInvocation.length === 1);
    assert.equal(block.PreToolUse[0].matcher, "*");
    assert.equal(block.PostToolUse[0].matcher, "*");
    assert.ok(Array.isArray(block.Stop) && block.Stop.length === 1);

    // Installed script equals repo source
    assert.equal(fs.readFileSync(installedScriptPath, "utf8"), fs.readFileSync(HOOK_SCRIPT, "utf8"));

    // 3. --check after install is IN_SYNC (exit 0)
    const postCheck = checkAgyHooks({ configDir: fakeConfigDir });
    assert.equal(postCheck.ok, true);
    assert.equal(postCheck.code, 0);
    assert.equal(postCheck.scriptState, "IN_SYNC");
    assert.equal(postCheck.hooksJsonState, "IN_SYNC");

    // 4. Hand edit causes --check to detect STALE
    fs.appendFileSync(installedScriptPath, "\n// hand edit\n");
    const drifted = checkAgyHooks({ configDir: fakeConfigDir });
    assert.equal(drifted.ok, false);
    assert.equal(drifted.scriptState, "STALE");

    // 5. --rollback restores previous script and previous hooks.json
    const rolled = rollbackAgyHooks({ configDir: fakeConfigDir });
    assert.equal(rolled.code, 0);
    assert.equal(rolled.scriptAction, "RESTORED");
    assert.equal(rolled.hooksJsonAction, "RESTORED");
    assert.equal(fs.readFileSync(installedScriptPath, "utf8"), "// previous hook version\n");
    assert.deepEqual(JSON.parse(fs.readFileSync(hooksJsonPath, "utf8")), existingHooksJson);
  });

  test("refuses to overwrite malformed hooks.json", () => {
    const brokenDir = fs.mkdtempSync(path.join(TEMP, "broken-hooks-"));
    const hooksJsonPath = path.join(brokenDir, "hooks.json");
    fs.writeFileSync(hooksJsonPath, "{ malformed json", "utf8");

    assert.throws(() => installAgyHooks({ configDir: brokenDir }), /cannot parse/);
    assert.equal(fs.readFileSync(hooksJsonPath, "utf8"), "{ malformed json");
  });

  test("installs cleanly from scratch into an empty fake AGY_CONFIG_DIR and respects fake HOME/USERPROFILE", () => {
    const freshDir = fs.mkdtempSync(path.join(TEMP, "fresh-agy-"));
    const res = spawnSync(process.execPath, [INSTALL_SCRIPT, "--install"], {
      encoding: "utf8",
      env: { ...process.env, AGY_CONFIG_DIR: freshDir },
    });
    assert.equal(res.status, 0, res.stderr);
    const check = spawnSync(process.execPath, [INSTALL_SCRIPT, "--check"], {
      encoding: "utf8",
      env: { ...process.env, AGY_CONFIG_DIR: freshDir },
    });
    assert.equal(check.status, 0, check.stdout + check.stderr);

    // Fake HOME/USERPROFILE with AGY_CONFIG_DIR unset -> installs under <fakeHome>/.gemini/config
    const fakeHome = fs.mkdtempSync(path.join(TEMP, "fake-userprofile-"));
    const homeEnv = { ...process.env, USERPROFILE: fakeHome, HOME: fakeHome };
    delete homeEnv.AGY_CONFIG_DIR;
    const homeInstall = spawnSync(process.execPath, [INSTALL_SCRIPT, "--install"], {
      encoding: "utf8",
      env: homeEnv,
    });
    assert.equal(homeInstall.status, 0, homeInstall.stderr);
    const expectedHook = path.join(fakeHome, ".gemini", "config", "hooks", "antifan-leader-guard-agy.mjs");
    const expectedHooksJson = path.join(fakeHome, ".gemini", "config", "hooks.json");
    assert.ok(fs.existsSync(expectedHook), "hook installed under fake HOME/.gemini/config/hooks");
    assert.ok(fs.existsSync(expectedHooksJson), "hooks.json written under fake HOME/.gemini/config");
    const parsed = JSON.parse(fs.readFileSync(expectedHooksJson, "utf8"));
    assert.ok(parsed[AGY_HOOKS_BLOCK_KEY]?.PreInvocation);
    assert.ok(parsed[AGY_HOOKS_BLOCK_KEY]?.PostInvocation);

    // UTF-8 Vietnamese integrity check on repo hook source
    const hookText = fs.readFileSync(HOOK_SCRIPT, "utf8");
    assert.equal(hookText.includes("Ä‘Ã£"), false, "no mojibake allowed in hook source");
    assert.equal(hookText.includes("Leader đã dùng hết"), true, "clean UTF-8 Vietnamese preserved");
  });
});

describe("agy hook JSON output encoding", () => {
  test("asciiJson keeps Vietnamese text intact for any JSON parser and emits ASCII only", async () => {
    const { asciiJson } = await import("../../src/agy-hooks/antifan-leader-guard-agy.mjs");
    const reason = "REFUSED_LEADER_INVESTIGATE: Leader đã dùng hết 4 lượt điều tra";
    const out = asciiJson(JSON.stringify({ decision: "deny", reason }));
    assert.match(out, /^[\x00-\x7F]+$/);
    assert.deepEqual(JSON.parse(out), { decision: "deny", reason });
    assert.equal(asciiJson('{"decision":"allow"}'), '{"decision":"allow"}');
  });
});
