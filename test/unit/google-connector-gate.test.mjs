// google-connector-gate.test.mjs - narrow unit & integration tests for the
// Google Connector first ("nhắc rồi cho qua") hook across OMP, AGY, and MCP descriptions.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { after, beforeEach, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import * as agyHook from "../../src/agy-hooks/antifan-leader-guard-agy.mjs";

const require = createRequire(import.meta.url);
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SRC = path.join(REPO, "src", "omp-hooks");
const AGY_HOOK_SCRIPT = path.join(REPO, "src", "agy-hooks", "antifan-leader-guard-agy.mjs");

// Copy OMP TypeScript modules into temp .mts files so Node 24 resolves extensionless relative imports.
const UNIT = ["google-connector-policy", "google-connector-gate"];
const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), "google-connector-gate-"));
const SPECIFIER_RE = new RegExp(`from "\\./(${UNIT.join("|")})"`, "g");
for (const name of UNIT) {
  const source = fs
    .readFileSync(path.join(SRC, `${name}.ts`), "utf8")
    .replace(SPECIFIER_RE, 'from "./$1.mts"');
  fs.writeFileSync(path.join(TEMP, `${name}.mts`), source, "utf8");
}

const ompPolicy = await import(pathToFileURL(path.join(TEMP, "google-connector-policy.mts")).href);
const ompGateMod = await import(pathToFileURL(path.join(TEMP, "google-connector-gate.mts")).href);
const googleConnectorGateHook = ompGateMod.default;

const ENV_KEYS = [
  "ANTIFAN_DATA_ROOT",
  "ANTIFAN_CONFIG_DIR",
  "ANTIFAN_GOOGLE_CONNECTOR_LOG_PATH",
  "ANTIFAN_GOOGLE_CONNECTOR_STATE_DIR",
  "ANTIFAN_TERMINAL_SESSION_ID",
  "ANTIFAN_OMP_SESSION_ID",
];
const SAVED_ENV = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

const createdDirs = [];
let activeWorld = null;

function makeWorld(prefix = "world-") {
  const root = fs.mkdtempSync(path.join(TEMP, prefix));
  const dataRoot = path.join(root, "data");
  const configDir = path.join(dataRoot, "config");
  const logPath = path.join(dataRoot, "runtime", "google-connector-fallback.jsonl");
  const stateDir = path.join(dataRoot, "runtime", "google-connector-state");
  fs.mkdirSync(configDir, { recursive: true });
  createdDirs.push(root);
  return { root, dataRoot, configDir, logPath, stateDir };
}

function restoreEnv() {
  for (const key of ENV_KEYS) {
    if (SAVED_ENV[key] === undefined) delete process.env[key];
    else process.env[key] = SAVED_ENV[key];
  }
}

beforeEach(() => {
  restoreEnv();
  activeWorld = makeWorld();
  process.env.ANTIFAN_DATA_ROOT = activeWorld.dataRoot;
  process.env.ANTIFAN_CONFIG_DIR = activeWorld.configDir;
});

after(() => {
  restoreEnv();
  fs.rmSync(TEMP, { recursive: true, force: true });
});

function makeOmpHook() {
  const handlers = new Map();
  googleConnectorGateHook({ on: (event, fn) => handlers.set(event, fn) });
  const branchBySession = new Map();
  const ctx = (sessionId) => ({
    cwd: REPO,
    sessionManager: {
      getSessionId: () => sessionId,
      getBranch: () => branchBySession.get(sessionId) ?? [],
    },
  });
  return {
    setBranch: (sessionId, entries) => branchBySession.set(sessionId, entries),
    beforeAgentStart: (prompt, sessionId = "s1") =>
      handlers.get("before_agent_start")({ prompt }, ctx(sessionId)),
    call: (toolName, input = {}, sessionId = "s1", extra = {}) =>
      handlers.get("tool_call")({ toolName, input, ...extra }, ctx(sessionId)),
    result: (toolName, input, content, { isError = false, exitCode, error, details, toolCallId } = {}, sessionId = "s1") =>
      handlers.get("tool_result")(
        {
          toolName,
          input,
          toolCallId,
          content: typeof content === "string" ? [{ type: "text", text: content }] : content,
          isError,
          exitCode,
          error,
          details,
        },
        ctx(sessionId),
      ),
    shutdown: (sessionId = "s1") => handlers.get("session_shutdown")({}, ctx(sessionId)),
  };
}

function runAgyHook(payload, envOverrides = {}) {
  const env = {
    ...process.env,
    ANTIFAN_DATA_ROOT: activeWorld.dataRoot,
    ANTIFAN_CONFIG_DIR: activeWorld.configDir,
    ...envOverrides,
  };
  const r = spawnSync(process.execPath, [AGY_HOOK_SCRIPT, "--event", payload.hookEventName], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    env,
  });
  assert.equal(r.status, 0, `hook exited ${r.status}: ${r.stderr}`);
  return JSON.parse(r.stdout.trim());
}

function readJsonlLog(logPath = activeWorld.logPath) {
  if (!fs.existsSync(logPath)) return [];
  return fs
    .readFileSync(logPath, "utf8")
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function assertNudgeText(reason) {
  assert.equal(typeof reason, "string");
  assert.match(reason, /^GOOGLE_CONNECTOR_FIRST:/);
  assert.match(reason, /orca sheets read/);
  assert.match(reason, /orca sheets write/);
  assert.match(reason, /orca docs read/);
  assert.match(reason, /orca drive read/);
}

// ---------------------------------------------------------------------------
// Group 1: First-time nudge on OMP & AGY
// ---------------------------------------------------------------------------

describe("Group 1: first-time Google action via AntiFan triggers reminder", () => {
  const sheetCalls = [
    ["dot anti.sheet.write_cell", "anti.sheet.write_cell", { cell: "F12", value: "OK" }],
    ["safe anti_sheet_write_cell", "anti_sheet_write_cell", { cell: "F12", value: "OK" }],
    ["mcp prefixed anti_sheet_write_range", "mcp__antifan_browser_anti_sheet_write_range", { cell: "A2", values: [["1"]] }],
    ["anti.sheet.find_rows", "anti.sheet.find_rows", { query: "item-1" }],
    ["anti.sheet.extract", "anti.sheet.extract", { row: 5 }],
    ["write xd:// anti_sheet_write_cell", "write", { path: "xd://mcp__antifan_browser_anti_sheet_write_cell", content: '{"cell":"C3","value":"DONE"}' }],
    ["eval calling anti.sheet.extract", "eval", { language: "js", code: "await tool.mcp__antifan_browser_anti_sheet_extract({ row: 2 })" }],
    ["bash running antifan-agent with anti_sheet_find_rows", "bash", { command: 'node scripts/antifan-agent.cjs invoke anti_sheet_find_rows --args "{}"' }],
  ];

  for (const [label, toolName, input] of sheetCalls) {
    test(`OMP nudges on first call: ${label}`, () => {
      const hook = makeOmpHook();
      const res = hook.call(toolName, input, `omp-${label}`);
      assert.equal(res?.block, true);
      assertNudgeText(res.reason);
    });
  }

  const googleUrls = [
    ["Google Sheets", "https://docs.google.com/spreadsheets/d/abc123/edit#gid=0"],
    ["Google Docs", "https://docs.google.com/document/d/doc123/edit"],
    ["Google Slides", "https://docs.google.com/presentation/d/slide123/edit"],
    ["Google Drive", "https://drive.google.com/drive/folders/folder123"],
  ];

  for (const [label, url] of googleUrls) {
    test(`OMP nudges on AntiFan navigate / tabs.create / sequence to ${label}`, () => {
      const h1 = makeOmpHook();
      const r1 = h1.call("anti.browser.navigate", { url }, `omp-nav-${label}`);
      assert.equal(r1?.block, true);
      assertNudgeText(r1.reason);

      const h2 = makeOmpHook();
      const r2 = h2.call("mcp__antifan_browser_anti_browser_tabs_create", { url }, `omp-tab-${label}`);
      assert.equal(r2?.block, true);
      assertNudgeText(r2.reason);

      const h3 = makeOmpHook();
      const r3 = h3.call(
        "anti.agent.sequence",
        { actions: [{ type: "navigate", url }] },
        `omp-seq-${label}`,
      );
      assert.equal(r3?.block, true);
      assertNudgeText(r3.reason);
    });
  }

  test("AGY nudges on all 4 anti_sheet_* tools and Google URLs across ServerName variants", () => {
    for (const [idx, [server, tool, args]] of [
      ["antifan", "anti_sheet_write_cell", { cell: "F12", value: "DONE" }],
      ["antifan-browser", "anti_sheet_write_range", { cell: "A2", values: [["1"]] }],
      ["antifan", "anti_sheet_find_rows", { query: "test" }],
      ["antifan-browser", "anti_sheet_extract", { row: 3 }],
      ["antifan", "anti_browser_navigate", { url: "https://docs.google.com/spreadsheets/d/s1/edit" }],
      ["antifan", "anti_browser_tabs_create", { url: "https://docs.google.com/document/d/d1/edit" }],
      ["antifan", "anti_browser_navigate", { url: "https://docs.google.com/presentation/d/p1/edit" }],
      ["antifan", "anti_agent_sequence", { steps: [{ action: "navigate", url: "https://drive.google.com/file/d/f1/view" }] }],
    ].entries()) {
      const out = runAgyHook({
        hookEventName: "PreToolUse",
        conversationId: `agy-g1-${idx}`,
        toolCall: { name: "call_mcp_tool", args: { ServerName: server, ToolName: tool, Arguments: args } },
      });
      assert.equal(out.decision, "deny", `${server}:${tool}`);
      assertNudgeText(out.reason);
    }
    assert.equal(readJsonlLog().length, 0, "nudge must not emit bypass log");
  });
});

// ---------------------------------------------------------------------------
// Group 2: Connector failure unlocks session + logs JSONL (OMP & AGY)
// ---------------------------------------------------------------------------

describe("Group 2: failed orca sheets/docs/drive call unlocks session and writes JSONL log", () => {
  const failureCases = [
    ["No spreadsheet can see", "orca sheets read 1abc --range A1:B5", "Error: No spreadsheet '1abc' that connector can see", false, 0],
    ["403 permission", "orca docs read doc-id-1", "Error 403: insufficient permission to read doc", false, 0],
    ["404 not found", "orca drive read file-id-9", "404 Not Found: file-id-9", false, 0],
    ["non-zero exit code", "orca sheets write 1abc --cell B2 --value ok", "unexpected error", false, 1],
    ["isError true", "orca sheets read 1abc", "connector error", true, undefined],
  ];

  for (const [label, command, output, isError, exitCode] of failureCases) {
    test(`OMP unlocks after failed connector (${label}) and isolates sessions`, () => {
      const hook = makeOmpHook();
      hook.result("bash", { command }, output, { isError, exitCode }, "s-fail");

      // Session that failed -> allowed + logged
      assert.equal(
        hook.call("anti.sheet.write_cell", { cell: "B2", value: "OK" }, "s-fail"),
        undefined,
      );
      // Other session -> still nudged
      assert.equal(
        hook.call("anti.sheet.write_cell", { cell: "B2", value: "OK" }, "s-other")?.block,
        true,
      );

      const logs = readJsonlLog();
      assert.equal(logs.length, 1);
      assert.equal(logs[0].sessionId, "s-fail");
      assert.equal(logs[0].runtime, "omp");
      assert.equal(logs[0].tool, "anti.sheet.write_cell");
      assert.equal(logs[0].url, null);
      assert.equal(logs[0].allowKind, "connector_failed");
      assert.ok(logs[0].timestamp);
      assert.ok(logs[0].reason.length > 0);
    });
  }

  test("OMP allows pending bash command match via toolCallId when tool_result omits input", () => {
    const hook = makeOmpHook();
    assert.equal(
      hook.call("bash", { command: "orca sheets read sheet-xyz" }, "s-pending", { toolCallId: "tc-99" }),
      undefined,
    );
    hook.result("bash", {}, "No spreadsheet sheet-xyz can see", { isError: true, toolCallId: "tc-99" }, "s-pending");
    assert.equal(
      hook.call("anti.sheet.extract", { row: 1 }, "s-pending"),
      undefined,
    );
    const logs = readJsonlLog();
    assert.equal(logs.length, 1);
    assert.equal(logs[0].allowKind, "connector_failed");
  });

  test("successful orca sheets read does NOT unlock connector_failed", () => {
    const hook = makeOmpHook();
    hook.result(
      "bash",
      { command: "orca sheets read 1abc --range A1:B2" },
      '{"ok":true,"rows":[["A","B"]]}',
      { isError: false, exitCode: 0 },
      "s-ok",
    );
    const res = hook.call("anti.sheet.extract", { row: 1 }, "s-ok");
    assert.equal(res?.block, true);
    assertNudgeText(res.reason);
  });

  test("AGY PostToolUse failure (including input.error) unlocks PreToolUse and logs JSONL", () => {
    const convId = "agy-fail-conv";
    const post = runAgyHook({
      hookEventName: "PostToolUse",
      conversationId: convId,
      toolCall: { name: "run_command", args: { CommandLine: "orca sheets read sheet-private" } },
      output: "No spreadsheet sheet-private can see",
      error: "Command exited with code 1",
    });
    assert.deepEqual(post, {});

    const pre = runAgyHook({
      hookEventName: "PreToolUse",
      conversationId: convId,
      toolCall: {
        name: "call_mcp_tool",
        args: { ServerName: "antifan", ToolName: "anti_sheet_find_rows", Arguments: { query: "ABC" } },
      },
    });
    assert.deepEqual(pre, { decision: "allow" });

    const logs = readJsonlLog();
    assert.equal(logs.length, 1);
    assert.equal(logs[0].sessionId, convId);
    assert.equal(logs[0].runtime, "agy");
    assert.equal(logs[0].tool, "anti.sheet.find_rows");
    assert.equal(logs[0].allowKind, "connector_failed");
  });
});

// ---------------------------------------------------------------------------
// Group 3: Explicit fallback reasons, post_nudge, and secret/PII redaction
// ---------------------------------------------------------------------------

describe("Group 3: explicit fallback reason, post_nudge, and redaction", () => {
  const reasonSamples = [
    ["in-cell image", "Cần đọc ảnh trong ô trên Sheet riêng tư"],
    ["formatting/color", "Cần định dạng ô và tô màu nền theo trạng thái"],
    ["dropdown / row insert", "Thao tác dropdown và chèn dòng mới trong bảng"],
    ["Slides", "Cần sửa nội dung trên Google Slides mà Connector không hỗ trợ"],
    ["file size >570KB", "Upload file lớn >570KB lên Drive nên fallback qua AntiFan"],
    ["file size >2.9MB", "Download tài liệu >2.9MB vượt giới hạn Connector"],
    ["unshared file", "File chưa chia sẻ cho tài khoản Connector"],
    ["explicit marker", "Lý do fallback: cần thao tác merge cells trực tiếp trên UI"],
  ];

  for (const [label, prompt] of reasonSamples) {
    test(`OMP allows immediately when prompt states fallback reason (${label})`, () => {
      const hook = makeOmpHook();
      const sid = `omp-reason-${label}`;
      hook.beforeAgentStart(prompt, sid);
      assert.equal(hook.call("anti.sheet.write_cell", { cell: "B3", value: "OK" }, sid), undefined);
      const logs = readJsonlLog();
      assert.equal(logs.length, 1);
      assert.equal(logs[0].allowKind, "explicit_reason");
      assert.equal(logs[0].runtime, "omp");
    });
  }

  test("OMP detects explicit fallback reason from tool input, eval comment, and recent branch", () => {
    const h1 = makeOmpHook();
    assert.equal(
      h1.call("anti.sheet.write_cell", { cell: "D4", value: "X", fallbackReason: "Cần tô màu nền cho ô D4" }, "s-arg"),
      undefined,
    );

    const h2 = makeOmpHook();
    assert.equal(
      h2.call("eval", { code: "// Lý do fallback: ảnh trong ô không đọc qua orca sheets được\nawait tool.mcp__antifan_browser_anti_sheet_extract({row:2})" }, "s-eval"),
      undefined,
    );

    const h3 = makeOmpHook();
    h3.setBranch("s-branch", [
      { role: "user", content: "Sheet này chưa chia sẻ cho tài khoản Connector, mở bằng AntiFan giúp anh." },
    ]);
    assert.equal(
      h3.call("anti.browser.navigate", { url: "https://docs.google.com/spreadsheets/d/1xyz/edit" }, "s-branch"),
      undefined,
    );

    const logs = readJsonlLog();
    assert.equal(logs.length, 3);
    assert.ok(logs.every((e) => e.allowKind === "explicit_reason"));
  });

  test("AGY PreInvocation prompt reason and transcriptPath reason unlock PreToolUse with explicit_reason log", () => {
    const conv1 = "agy-prompt-reason";
    runAgyHook({
      hookEventName: "PreInvocation",
      conversationId: conv1,
      prompt: "Sheet riêng tư có ảnh trong ô, dùng AntiFan để kiểm tra.",
    });
    const out1 = runAgyHook({
      hookEventName: "PreToolUse",
      conversationId: conv1,
      toolCall: {
        name: "call_mcp_tool",
        args: { ServerName: "antifan", ToolName: "anti_sheet_extract", Arguments: { row: 2 } },
      },
    });
    assert.deepEqual(out1, { decision: "allow" });

    // Transcript fallback
    const conv2 = "agy-transcript-reason";
    const transcriptPath = path.join(activeWorld.root, "transcript.jsonl");
    fs.writeFileSync(
      transcriptPath,
      [
        JSON.stringify({ user_message: "Cần chỉnh dropdown và chèn dòng trên Sheet này" }),
        JSON.stringify({ type: "tool_result", output: "ignored" }),
      ].join("\n") + "\n",
      "utf8",
    );
    const out2 = runAgyHook({
      hookEventName: "PreToolUse",
      conversationId: conv2,
      transcriptPath,
      toolCall: {
        name: "call_mcp_tool",
        args: {
          ServerName: "antifan-browser",
          ToolName: "anti_browser_navigate",
          Arguments: { url: "https://docs.google.com/spreadsheets/d/s999/edit#gid=42" },
        },
      },
    });
    assert.deepEqual(out2, { decision: "allow" });

    const logs = readJsonlLog();
    assert.equal(logs.length, 2);
    assert.equal(logs[0].allowKind, "explicit_reason");
    assert.equal(logs[1].allowKind, "explicit_reason");
    assert.equal(logs[1].url, "https://docs.google.com/spreadsheets/d/s999/edit#gid=42");
  });

  test("post_nudge allows retry without permanently locking session and ignores GOOGLE_CONNECTOR_FIRST echo in transcript", () => {
    // OMP: nudge once -> retry allows with post_nudge even if branch contains nudge text
    const hook = makeOmpHook();
    const first = hook.call("anti.sheet.write_cell", { cell: "B5", value: "OK" }, "s-post");
    assert.equal(first?.block, true);
    hook.setBranch("s-post", [{ role: "assistant", content: first.reason }]);
    assert.equal(hook.call("anti.sheet.write_cell", { cell: "B5", value: "OK" }, "s-post"), undefined);

    // AGY: nudge once -> retry allows with post_nudge, and transcript echo does NOT turn it into explicit_reason
    const convId = "agy-post-nudge";
    const denyOut = runAgyHook({
      hookEventName: "PreToolUse",
      conversationId: convId,
      toolCall: { name: "call_mcp_tool", args: { ServerName: "antifan", ToolName: "anti_sheet_extract", Arguments: { row: 1 } } },
    });
    assert.equal(denyOut.decision, "deny");
    const transcriptPath = path.join(activeWorld.root, "echo-transcript.jsonl");
    fs.writeFileSync(transcriptPath, `${JSON.stringify({ assistant_message: denyOut.reason })}\n`, "utf8");
    const allowOut = runAgyHook({
      hookEventName: "PreToolUse",
      conversationId: convId,
      transcriptPath,
      toolCall: { name: "call_mcp_tool", args: { ServerName: "antifan", ToolName: "anti_sheet_extract", Arguments: { row: 1 } } },
    });
    assert.deepEqual(allowOut, { decision: "allow" });

    const logs = readJsonlLog();
    assert.equal(logs.length, 2);
    assert.equal(logs[0].allowKind, "post_nudge");
    assert.equal(logs[1].allowKind, "post_nudge");
  });

  test("URL query params, tokens, Bearer headers, emails, and VN phones are redacted in logs and state", () => {
    const hook = makeOmpHook();
    hook.beforeAgentStart(
      "Lý do fallback: user alice@example.com sđt 0912345678 token=super_secret_val Bearer mySecretToken123456 ANTIFAN_SECRET_KEY=abc ya29.a0AfH6SMBxSecretToken",
      "s-redact",
    );
    const sensitiveUrl =
      "https://docs.google.com/spreadsheets/d/sheet123/edit?access_token=ya29.a0Secret&key=AIzaSySecretKey123456789012345&authuser=0#gid=777";
    assert.equal(hook.call("anti.browser.navigate", { url: sensitiveUrl }, "s-redact"), undefined);

    const logs = readJsonlLog();
    assert.equal(logs.length, 1);
    assert.equal(logs[0].url, "https://docs.google.com/spreadsheets/d/sheet123/edit#gid=777");
    const rawLog = fs.readFileSync(activeWorld.logPath, "utf8");
    for (const leaked of ["access_token", "AIzaSySecretKey", "alice@example.com", "0912345678", "super_secret_val", "mySecretToken123456", "ANTIFAN_SECRET_KEY", "ya29."]) {
      assert.equal(rawLog.includes(leaked), false, `log must redact ${leaked}`);
    }
  });
});

// ---------------------------------------------------------------------------
// Group 4: Negative/Regression, Fail-open, Leader precedence, Parity & MCP
// ---------------------------------------------------------------------------

describe("Group 4: out-of-scope targets, fail-open, leader precedence, parity, and MCP descriptions", () => {
  const outOfScopeUrls = [
    "https://feedback.f1genz.dev/tickets/123",
    "https://trello.com/c/abc123/card-title",
    "https://studio.youtube.com/channel/UC123/videos",
    "https://tagmanager.google.com/#/container/accounts/1",
    "https://docs.google.com/forms/d/e/1FAIpQLSd/viewform",
    "https://myshop.myharavan.com/admin/themes",
    "https://myshop.mysapo.net/admin/themes",
    "https://example.com/?next=https://docs.google.com/spreadsheets/d/123/edit",
  ];

  test("OMP & AGY never block or log out-of-scope URLs, non-Google tools, or orca/search commands", () => {
    const hook = makeOmpHook();
    for (const url of outOfScopeUrls) {
      assert.equal(hook.call("anti.browser.navigate", { url }, "s-neg"), undefined, url);
      const agyOut = runAgyHook({
        hookEventName: "PreToolUse",
        conversationId: "agy-neg",
        toolCall: { name: "call_mcp_tool", args: { ServerName: "antifan", ToolName: "anti_browser_navigate", Arguments: { url } } },
      });
      assert.deepEqual(agyOut, { decision: "allow" }, url);
    }

    // Other MCP servers / non-Google tools / search / git commit / orca CLI
    for (const [toolName, input] of [
      ["anti.browser.tabs.list", { all: true }],
      ["anti.inspect.dom", { selector: "body" }],
      ["mcp__playwright_browser_navigate", { url: "https://docs.google.com/spreadsheets/d/1/edit" }],
      ["bash", { command: "orca sheets read 1abc --range A1:B5" }],
      ["bash", { command: "rg anti_sheet_extract src/" }],
      ["bash", { command: 'git commit -m "update anti_sheet_write_cell hook"' }],
      ["bash", { command: 'echo "anti_sheet_write_cell"' }],
    ]) {
      assert.equal(hook.call(toolName, input, "s-neg"), undefined, toolName);
    }

    const otherServerOut = runAgyHook({
      hookEventName: "PreToolUse",
      conversationId: "agy-neg",
      toolCall: {
        name: "call_mcp_tool",
        args: { ServerName: "feedback", ToolName: "anti_sheet_write_cell", Arguments: {} },
      },
    });
    assert.deepEqual(otherServerOut, { decision: "allow" });
    assert.equal(readJsonlLog().length, 0);
  });

  test("fail-open on corrupt state JSON, unwritable stateDir, unwritable logPath, and malformed events", () => {
    // 1. Corrupt state file -> recovers & nudges once, then unlocks on retry
    const corruptConv = "agy-corrupt-state";
    fs.mkdirSync(activeWorld.stateDir, { recursive: true });
    fs.writeFileSync(path.join(activeWorld.stateDir, `${corruptConv}.json`), "{broken json", "utf8");
    const c1 = runAgyHook({
      hookEventName: "PreToolUse",
      conversationId: corruptConv,
      toolCall: { name: "call_mcp_tool", args: { ServerName: "antifan", ToolName: "anti_sheet_extract", Arguments: {} } },
    });
    assert.equal(c1.decision, "deny");
    const c2 = runAgyHook({
      hookEventName: "PreToolUse",
      conversationId: corruptConv,
      toolCall: { name: "call_mcp_tool", args: { ServerName: "antifan", ToolName: "anti_sheet_extract", Arguments: {} } },
    });
    assert.deepEqual(c2, { decision: "allow" });

    // 2. Unwritable stateDir (blocked by a regular file) -> fail-open ALLOW immediately so session never loops
    const blockedStateDir = path.join(activeWorld.root, "state-is-file");
    fs.writeFileSync(blockedStateDir, "not a directory\n", "utf8");
    const blockedOut = runAgyHook(
      {
        hookEventName: "PreToolUse",
        conversationId: "agy-blocked-state",
        toolCall: { name: "call_mcp_tool", args: { ServerName: "antifan", ToolName: "anti_sheet_write_cell", Arguments: {} } },
      },
      { ANTIFAN_GOOGLE_CONNECTOR_STATE_DIR: blockedStateDir },
    );
    assert.deepEqual(blockedOut, { decision: "allow" });

    // 3. Unwritable logPath (parent is a regular file) -> allow still succeeds without throwing
    const blockedLogParent = path.join(activeWorld.root, "log-parent-file");
    fs.writeFileSync(blockedLogParent, "not a directory\n", "utf8");
    process.env.ANTIFAN_GOOGLE_CONNECTOR_LOG_PATH = path.join(blockedLogParent, "fallback.jsonl");
    const hook = makeOmpHook();
    hook.beforeAgentStart("ảnh trong ô cần đọc", "s-bad-log");
    assert.equal(hook.call("anti.sheet.extract", { row: 1 }, "s-bad-log"), undefined);

    // 4. Malformed events never throw
    assert.equal(hook.call(undefined, undefined, "s-malformed"), undefined);
    assert.doesNotThrow(() => hook.result(undefined, null, undefined, {}, "s-malformed"));
    assert.equal(agyHook.evaluateGoogleConnectorGateAgy(undefined), null);
  });

  test("Leader terminal calling anti_sheet_write_cell on AGY keeps REFUSED_LEADER_SHEET_WRITE precedence", () => {
    fs.writeFileSync(
      path.join(activeWorld.configDir, "leader-terminals.json"),
      JSON.stringify({ schema: 1, leaders: ["terminal-lead"], workers: {} }),
      "utf8",
    );
    const out = runAgyHook(
      {
        hookEventName: "PreToolUse",
        conversationId: "agy-leader-sheet",
        toolCall: {
          name: "call_mcp_tool",
          args: { ServerName: "antifan", ToolName: "anti_sheet_write_cell", Arguments: { cell: "B2", value: "X" } },
        },
      },
      { ANTIFAN_TERMINAL_SESSION_ID: "terminal-lead" },
    );
    assert.equal(out.decision, "deny");
    assert.match(out.reason, /REFUSED_LEADER_SHEET_WRITE/);
  });

  test("OMP and AGY target/command/reason classifiers agree across shared corpus", () => {
    const toolVectors = [
      { toolName: "anti.sheet.write_cell", input: { cell: "A2", value: "1" }, expect: true },
      { toolName: "anti_sheet_write_range", input: { cell: "A2", values: [["1"]] }, expect: true },
      { toolName: "anti_sheet_find_rows", input: { query: "x" }, expect: true },
      { toolName: "anti.sheet.extract", input: { row: 1 }, expect: true },
      { toolName: "anti.browser.navigate", input: { url: "https://docs.google.com/spreadsheets/d/1/edit" }, expect: true },
      { toolName: "anti.browser.tabs.create", input: { url: "https://docs.google.com/document/d/1/edit" }, expect: true },
      { toolName: "anti.browser.navigate", input: { url: "https://docs.google.com/presentation/d/1/edit" }, expect: true },
      { toolName: "anti.browser.navigate", input: { url: "https://drive.google.com/drive/my-drive" }, expect: true },
      { toolName: "anti.browser.navigate", input: { url: "https://feedback.f1genz.dev/" }, expect: false },
      { toolName: "anti.browser.navigate", input: { url: "https://trello.com/b/123" }, expect: false },
      { toolName: "anti.browser.navigate", input: { url: "https://studio.youtube.com/" }, expect: false },
      { toolName: "anti.browser.navigate", input: { url: "https://tagmanager.google.com/" }, expect: false },
      { toolName: "anti.browser.navigate", input: { url: "https://shop.myharavan.com/admin" }, expect: false },
    ];
    for (const v of toolVectors) {
      const a = Boolean(ompPolicy.detectGoogleConnectorTarget(v));
      const b = Boolean(agyHook.detectGoogleConnectorTarget(v));
      assert.equal(a, v.expect, `OMP target parity: ${v.toolName}`);
      assert.equal(b, v.expect, `AGY target parity: ${v.toolName}`);
    }
  });

  test("MCP proxy and main capabilities keep all 4 anti.sheet.* tools with concise fallback-only descriptions", async () => {
    const proxy = require(path.join(REPO, "scripts", "antifan-omp-mcp.cjs"));
    const { tools } = await proxy.listTools();
    for (const name of [
      "anti.sheet.extract",
      "anti.sheet.write_cell",
      "anti.sheet.write_range",
      "anti.sheet.find_rows",
    ]) {
      const found = tools.find((t) => t.name === name);
      assert.ok(found, `${name} must remain present in tools/list`);
      assert.match(found.description, /fallback-only/i, name);
      assert.match(found.description, /orca sheets\/docs\/drive/i, name);
    }

    const sheetCaps = fs.readFileSync(path.join(REPO, "src", "main", "tools", "sheet-capabilities.ts"), "utf8");
    const browserCaps = fs.readFileSync(path.join(REPO, "src", "main", "tools", "browser-capabilities.ts"), "utf8");
    assert.match(sheetCaps, /Fallback-only \(ưu tiên dùng orca sheets\/docs\/drive trước\)/);
    assert.match(browserCaps, /Fallback-only \(ưu tiên dùng orca sheets\/docs\/drive trước\)/);
  });
});
