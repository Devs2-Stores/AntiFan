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
  "LEADER_RUNS_DIR",
  "PI_CODING_AGENT_DIR",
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
    ["HTTP 404 without exitCode", "orca drive read file-id-9", "HTTP 404 Not Found: file-id-9", false, undefined],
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

  test("successful orca sheets read does NOT unlock connector_failed even if sheet rows contain 404/403/not found text (OMP & AGY)", () => {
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

    // M2: Sheet cell text containing 404 / 403 / 401 / not found / permission with exitCode: 0 must NOT unlock
    const feedbackRowsOutput = "Row 2 | Sửa trang 404 bị lệch mobile | 403 | 401 | not found | permission | Feedback";
    hook.result(
      "bash",
      { command: "orca sheets read feedback-sheet-id --range A1:E50" },
      feedbackRowsOutput,
      { isError: false, exitCode: 0 },
      "s-feedback-ok",
    );
    const afterReadOmp = hook.call("anti.sheet.write_cell", { cell: "D2", value: "OK" }, "s-feedback-ok");
    assert.equal(afterReadOmp?.block, true);
    assertNudgeText(afterReadOmp.reason);

    // Undefined exitCode with bare 404/403 tokens in sheet row text must NOT trigger connectorFailed
    hook.result(
      "bash",
      { command: "orca sheets read feedback-sheet-id --range A1:E50" },
      "Row 2 | Sửa trang 404 bị lệch mobile | 403",
      { isError: false, exitCode: undefined },
      "s-feedback-undef",
    );
    const afterUndefOmp = hook.call("anti.sheet.write_cell", { cell: "D2", value: "OK" }, "s-feedback-undef");
    assert.equal(afterUndefOmp?.block, true);
    assertNudgeText(afterUndefOmp.reason);

    // AGY PostToolUse with exitCode: 0 and 404/403/not found row text must NOT unlock
    const agyOkConv = "agy-m2-feedback-ok";
    const post = runAgyHook({
      hookEventName: "PostToolUse",
      conversationId: agyOkConv,
      exitCode: 0,
      isError: false,
      toolCall: { name: "run_command", args: { CommandLine: "orca sheets read feedback-sheet-id --range A1:E50" } },
      output: feedbackRowsOutput,
    });
    assert.deepEqual(post, {});
    const pre = runAgyHook({
      hookEventName: "PreToolUse",
      conversationId: agyOkConv,
      toolCall: {
        name: "call_mcp_tool",
        args: { ServerName: "antifan", ToolName: "anti_sheet_write_cell", Arguments: { cell: "D2", value: "OK" } },
      },
    });
    assert.equal(pre.decision, "deny");
    assertNudgeText(pre.reason);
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
    ["dropdown / row insert", "Thao tác dropdown và chèn dòng mới trong Google Sheet"],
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

  test("S1: commentLinesOnly ignores // inside https:// URLs and parses bash inline # outside quotes", () => {
    const urlOnly = "https://docs.google.com/spreadsheets/d/my-dropdown-sheet/edit";

    // eval without comment -> nudged (must not treat https:// as // comment)
    const hEval = makeOmpHook();
    const rEval = hEval.call(
      "eval",
      { code: `await tool.anti_browser_navigate({ url: "${urlOnly}" })` },
      "s-s1-eval",
    );
    assert.equal(rEval?.block, true);
    assertNudgeText(rEval.reason);

    // bash without comment -> nudged
    const hBash = makeOmpHook();
    const rBash = hBash.call(
      "bash",
      { command: `node scripts/antifan-agent.cjs invoke anti_browser_navigate --url ${urlOnly}` },
      "s-s1-bash",
    );
    assert.equal(rBash?.block, true);
    assertNudgeText(rBash.reason);

    // AGY run_command without comment -> denied with GOOGLE_CONNECTOR_FIRST
    const agyUrl = runAgyHook({
      hookEventName: "PreToolUse",
      conversationId: "agy-s1-url",
      toolCall: {
        name: "run_command",
        args: { CommandLine: `node scripts/antifan-agent.cjs invoke anti_browser_navigate --url ${urlOnly}` },
      },
    });
    assert.equal(agyUrl.decision, "deny");
    assertNudgeText(agyUrl.reason);

    // bash with # inside quotes -> still nudged
    const hQuotedHash = makeOmpHook();
    const rQuotedHash = hQuotedHash.call(
      "bash",
      { command: `node scripts/antifan-agent.cjs invoke anti_sheet_extract --args '{"note":"# ly do fallback: can anh trong o"}'` },
      "s-s1-quoted",
    );
    assert.equal(rQuotedHash?.block, true);
    assertNudgeText(rQuotedHash.reason);

    // bash with real inline # comment outside quotes -> allowed with explicit_reason (OMP + AGY)
    const hInline = makeOmpHook();
    assert.equal(
      hInline.call(
        "bash",
        { command: "node scripts/antifan-agent.cjs invoke anti_sheet_extract --args '{}' # ly do fallback: can anh trong o" },
        "s-s1-inline",
      ),
      undefined,
    );
    const agyInline = runAgyHook({
      hookEventName: "PreToolUse",
      conversationId: "agy-s1-inline",
      toolCall: {
        name: "run_command",
        args: { CommandLine: "node scripts/antifan-agent.cjs invoke anti_sheet_extract --args '{}' # ly do fallback: can anh trong o" },
      },
    });
    assert.deepEqual(agyInline, { decision: "allow" });

    const logs = readJsonlLog();
    assert.equal(logs.length, 2);
    assert.equal(logs[0].allowKind, "explicit_reason");
    assert.equal(logs[1].allowKind, "explicit_reason");
  });

  test("S2: 7 theme prompts never false-unlock, sheet-context positive unlocks, and Turn 2 resets Turn 1 explicitReason", () => {
    const negativeThemePrompts = [
      "Sua dropdown",
      "Sua form",
      "Sua slide",
      "mau nen",
      "Them dong",
      "background color",
      "Xoa cot",
    ];
    for (const [idx, prompt] of negativeThemePrompts.entries()) {
      const hook = makeOmpHook();
      hook.beforeAgentStart(prompt, `s2-neg-${idx}`);
      const res = hook.call("anti.sheet.extract", { row: 1 }, `s2-neg-${idx}`);
      assert.equal(res?.block, true, `OMP must still nudge for theme prompt: ${prompt}`);
      assertNudgeText(res.reason);

      runAgyHook({ hookEventName: "PreInvocation", conversationId: `agy-s2-neg-${idx}`, prompt });
      const agyOut = runAgyHook({
        hookEventName: "PreToolUse",
        conversationId: `agy-s2-neg-${idx}`,
        toolCall: { name: "call_mcp_tool", args: { ServerName: "antifan", ToolName: "anti_sheet_extract", Arguments: { row: 1 } } },
      });
      assert.equal(agyOut.decision, "deny", `AGY must still deny for theme prompt: ${prompt}`);
      assertNudgeText(agyOut.reason);
    }

    // Positive sheet-contextual prompt -> allows explicit_reason on both OMP and AGY
    const posHook = makeOmpHook();
    posHook.beforeAgentStart("Cần chỉnh dropdown data validation trong ô của Google Sheet", "s2-pos");
    assert.equal(posHook.call("anti.sheet.extract", { row: 1 }, "s2-pos"), undefined);

    runAgyHook({
      hookEventName: "PreInvocation",
      conversationId: "agy-s2-pos",
      prompt: "Cần chỉnh dropdown data validation trong ô của Google Sheet",
    });
    const agyPos = runAgyHook({
      hookEventName: "PreToolUse",
      conversationId: "agy-s2-pos",
      toolCall: { name: "call_mcp_tool", args: { ServerName: "antifan", ToolName: "anti_sheet_extract", Arguments: { row: 1 } } },
    });
    assert.deepEqual(agyPos, { decision: "allow" });

    // OMP Turn 1 with reason -> Turn 2 plain prompt must reset explicitReason and NOT leak Turn 1 branch
    const turnHook = makeOmpHook();
    turnHook.beforeAgentStart("Cần đọc ảnh trong ô trên Google Sheet", "s2-turns");
    turnHook.setBranch("s2-turns", [
      { role: "user", content: "Cần đọc ảnh trong ô trên Google Sheet" },
      { role: "assistant", content: "Đã xong" },
    ]);
    assert.equal(turnHook.call("anti.sheet.extract", { row: 1 }, "s2-turns"), undefined);

    turnHook.beforeAgentStart("Đọc Google Sheet doanh thu dòng 12", "s2-turns");
    turnHook.setBranch("s2-turns", [
      { role: "user", content: "Cần đọc ảnh trong ô trên Google Sheet" },
      { role: "assistant", content: "Đã xong" },
      { role: "user", content: "Đọc Google Sheet doanh thu dòng 12" },
    ]);
    const ompTurn2 = turnHook.call("anti.sheet.extract", { row: 12 }, "s2-turns");
    assert.equal(ompTurn2?.block, true);
    assertNudgeText(ompTurn2.reason);

    // AGY Turn 1 (PreInvocation) -> Turn 2 (UserPromptSubmit & PreInvocation) must reset explicitReason & stop at Turn 2 user transcript line
    const agyTurnConv = "agy-s2-turns";
    const transcriptPath = path.join(activeWorld.root, "turns-transcript.jsonl");
    runAgyHook({
      hookEventName: "PreInvocation",
      conversationId: agyTurnConv,
      prompt: "Sửa nội dung trên Google Slides giúp anh",
    });
    assert.deepEqual(
      runAgyHook({
        hookEventName: "PreToolUse",
        conversationId: agyTurnConv,
        toolCall: { name: "call_mcp_tool", args: { ServerName: "antifan", ToolName: "anti_sheet_extract", Arguments: { row: 1 } } },
      }),
      { decision: "allow" },
    );

    fs.writeFileSync(
      transcriptPath,
      [
        JSON.stringify({ user_message: "Sửa nội dung trên Google Slides giúp anh" }),
        JSON.stringify({ assistant_message: "Đã xong" }),
        JSON.stringify({ user_message: "Đọc Google Sheet doanh thu dòng 12" }),
      ].join("\n") + "\n",
      "utf8",
    );
    const submitRes = runAgyHook({
      hookEventName: "UserPromptSubmit",
      conversationId: agyTurnConv,
      prompt: "Đọc Google Sheet doanh thu dòng 12",
    });
    assert.deepEqual(submitRes, {});
    const agyTurn2 = runAgyHook({
      hookEventName: "PreToolUse",
      conversationId: agyTurnConv,
      transcriptPath,
      toolCall: { name: "call_mcp_tool", args: { ServerName: "antifan", ToolName: "anti_sheet_extract", Arguments: { row: 12 } } },
    });
    assert.equal(agyTurn2.decision, "deny");
    assertNudgeText(agyTurn2.reason);

    const logs = readJsonlLog();
    assert.equal(logs.length, 4);
    assert.ok(logs.every((e) => e.allowKind === "explicit_reason"));
  });

  test("S3: after first nudge, agent stating fallback reason records allowKind explicit_reason (not post_nudge)", () => {
    // OMP: call 1 nudged -> agent explains in branch -> call 2 logs explicit_reason
    const hook = makeOmpHook();
    const sid = "omp-s3-after-nudge";
    const first = hook.call("anti.sheet.extract", { row: 1 }, sid);
    assert.equal(first?.block, true);
    assertNudgeText(first.reason);

    hook.setBranch(sid, [
      { role: "assistant", content: first.reason },
      { role: "assistant", content: "Cần đọc ảnh trong ô của Sheet riêng tư" },
    ]);
    assert.equal(hook.call("anti.sheet.extract", { row: 1 }, sid), undefined);

    // AGY: call 1 denied -> agent explains in transcript -> call 2 logs explicit_reason
    const convId = "agy-s3-after-nudge";
    const denyOut = runAgyHook({
      hookEventName: "PreToolUse",
      conversationId: convId,
      toolCall: { name: "call_mcp_tool", args: { ServerName: "antifan", ToolName: "anti_sheet_extract", Arguments: { row: 1 } } },
    });
    assert.equal(denyOut.decision, "deny");

    const transcriptPath = path.join(activeWorld.root, "s3-transcript.jsonl");
    fs.writeFileSync(
      transcriptPath,
      [
        JSON.stringify({ assistant_message: denyOut.reason }),
        JSON.stringify({ assistant_message: "Cần đọc ảnh trong ô của Sheet riêng tư" }),
      ].join("\n") + "\n",
      "utf8",
    );
    const allowOut = runAgyHook({
      hookEventName: "PreToolUse",
      conversationId: convId,
      transcriptPath,
      toolCall: { name: "call_mcp_tool", args: { ServerName: "antifan", ToolName: "anti_sheet_extract", Arguments: { row: 1 } } },
    });
    assert.deepEqual(allowOut, { decision: "allow" });

    const logs = readJsonlLog();
    assert.equal(logs.length, 2);
    assert.equal(logs[0].runtime, "omp");
    assert.equal(logs[0].allowKind, "explicit_reason");
    assert.equal(logs[1].runtime, "agy");
    assert.equal(logs[1].allowKind, "explicit_reason");
  });

  test("N1: multi-pair Cookie / Set-Cookie headers and session_id are completely redacted in OMP & AGY", () => {
    const cookieHeader = "Lý do fallback: cookie: a=1; session_id=SECRET_COOKIE_VAL; theme=dark";
    const setCookieHeader = "Lý do fallback: set-cookie: sid=SECRET_SET_COOKIE; Path=/; HttpOnly";
    const standaloneSid = "Lý do fallback: session_id=SECRET_SID_999";

    for (const [label, fn] of [
      ["OMP sanitizeTextForLog", ompPolicy.sanitizeTextForLog],
      ["AGY sanitizeTextForLog", agyHook.sanitizeTextForLog],
    ]) {
      const redactedCookie = fn(cookieHeader, 200);
      assert.equal(redactedCookie.includes("SECRET_COOKIE_VAL"), false, `${label} cookie`);
      assert.equal(redactedCookie.includes("theme=dark"), false, `${label} trailing cookie pair`);

      const redactedSetCookie = fn(setCookieHeader, 200);
      assert.equal(redactedSetCookie.includes("SECRET_SET_COOKIE"), false, `${label} set-cookie`);

      const redactedSid = fn(standaloneSid, 200);
      assert.equal(redactedSid.includes("SECRET_SID_999"), false, `${label} session_id`);
    }

    // End-to-end log verification on both OMP and AGY
    const hook = makeOmpHook();
    hook.beforeAgentStart(cookieHeader, "s-n1-cookie");
    assert.equal(hook.call("anti.sheet.extract", { row: 1 }, "s-n1-cookie"), undefined);

    runAgyHook({
      hookEventName: "PreInvocation",
      conversationId: "agy-n1-cookie",
      prompt: cookieHeader,
    });
    assert.deepEqual(
      runAgyHook({
        hookEventName: "PreToolUse",
        conversationId: "agy-n1-cookie",
        toolCall: { name: "call_mcp_tool", args: { ServerName: "antifan", ToolName: "anti_sheet_extract", Arguments: { row: 1 } } },
      }),
      { decision: "allow" },
    );

    const rawLog = fs.readFileSync(activeWorld.logPath, "utf8");
    assert.equal(rawLog.includes("SECRET_COOKIE_VAL"), false);
    assert.equal(rawLog.includes("theme=dark"), false);
  });

  test("N2: log rotation fallback uses <logPath>.1 when custom log path has no .jsonl extension (OMP & AGY)", () => {
    const bigPayload = "x".repeat(5 * 1024 * 1024 + 128) + "\n";

    // OMP direct appendGoogleConnectorLog
    const customOmpLog = path.join(activeWorld.root, "custom-omp-fallback.log");
    fs.writeFileSync(customOmpLog, bigPayload, "utf8");
    const ok = ompPolicy.appendGoogleConnectorLog(
      {
        timestamp: "2026-12-07T00:00:00.000Z",
        sessionId: "s-n2-omp",
        runtime: "omp",
        tool: "anti.sheet.extract",
        url: null,
        allowKind: "explicit_reason",
        reason: "Cần đọc ảnh trong ô",
      },
      { ...process.env, ANTIFAN_GOOGLE_CONNECTOR_LOG_PATH: customOmpLog },
    );
    assert.equal(ok, true);
    assert.ok(fs.existsSync(`${customOmpLog}.1`), "OMP must rotate custom non-.jsonl path to <logPath>.1");
    assert.ok(fs.statSync(`${customOmpLog}.1`).size > 5 * 1024 * 1024);
    const ompCurrentLines = fs.readFileSync(customOmpLog, "utf8").trim().split(/\r?\n/);
    assert.equal(ompCurrentLines.length, 1);
    assert.equal(JSON.parse(ompCurrentLines[0]).sessionId, "s-n2-omp");

    // AGY hook subprocess rotation
    const customAgyLog = path.join(activeWorld.root, "custom-agy-fallback.txt");
    fs.writeFileSync(customAgyLog, bigPayload, "utf8");
    const agyRes = runAgyHook(
      {
        hookEventName: "PreToolUse",
        conversationId: "agy-n2-rot",
        fallbackReason: "Cần đọc ảnh trong ô",
        toolCall: { name: "call_mcp_tool", args: { ServerName: "antifan", ToolName: "anti_sheet_extract", Arguments: { row: 1 } } },
      },
      { ANTIFAN_GOOGLE_CONNECTOR_LOG_PATH: customAgyLog },
    );
    assert.deepEqual(agyRes, { decision: "allow" });
    assert.ok(fs.existsSync(`${customAgyLog}.1`), "AGY must rotate custom non-.jsonl path to <logPath>.1");
    assert.ok(fs.statSync(`${customAgyLog}.1`).size > 5 * 1024 * 1024);
    const agyCurrentLines = fs.readFileSync(customAgyLog, "utf8").trim().split(/\r?\n/);
    assert.equal(agyCurrentLines.length, 1);
    assert.equal(JSON.parse(agyCurrentLines[0]).sessionId, "agy-n2-rot");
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

  test("M1 (unit): Leader terminal skips google-connector-gate on sheet writers but still nudges on sheet extract", () => {
    fs.writeFileSync(
      path.join(activeWorld.configDir, "leader-terminals.json"),
      JSON.stringify({ schema: 1, leaders: ["terminal-lead"], workers: {} }),
      "utf8",
    );
    process.env.ANTIFAN_TERMINAL_SESSION_ID = "terminal-lead";
    const hook = makeOmpHook();
    assert.equal(hook.call("anti.sheet.write_cell", { cell: "B2", value: "X" }, "s-lead-unit"), undefined);
    assert.equal(hook.call("anti.sheet.write_range", { cell: "A1", values: [["1"]] }, "s-lead-unit"), undefined);
    assert.equal(
      hook.call("eval", { code: "await tool.anti_sheet_write_cell({ cell: 'B2', value: 'X' })" }, "s-lead-unit"),
      undefined,
    );
    // Read-only extract still gets nudged even on Leader terminal
    const extractRes = hook.call("anti.sheet.extract", { row: 1 }, "s-lead-unit");
    assert.equal(extractRes?.block, true);
    assertNudgeText(extractRes.reason);
    assert.equal(readJsonlLog().length, 0);
  });

  test("M1 (OMP integration): alphabetical hooks/pre/*.js chain keeps REFUSED_LEADER_SHEET_WRITE on calls 1 & 2 with 0 junk logs", async () => {
    const agentDir = fs.mkdtempSync(path.join(TEMP, "omp-chain-"));
    const installScript = path.join(REPO, "scripts", "install-omp-hooks.mjs");
    const installed = spawnSync(process.execPath, [installScript, "--install"], {
      encoding: "utf8",
      env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
    });
    assert.equal(installed.status, 0, installed.stderr);

    const preDir = path.join(agentDir, "hooks", "pre");
    const preFiles = fs.readdirSync(preDir).filter((name) => name.endsWith(".js")).sort();
    assert.ok(
      preFiles.indexOf("antifan-leader-guard.js") < preFiles.indexOf("antifan-z-google-connector-gate.js"),
      `Expected leader-guard before google-connector-gate in ${preFiles.join(", ")}`,
    );

    const runsDir = path.join(activeWorld.dataRoot, "runtime", "runs");
    fs.mkdirSync(runsDir, { recursive: true });
    fs.writeFileSync(
      path.join(activeWorld.configDir, "leader-terminals.json"),
      JSON.stringify({ schema: 1, leaders: ["terminal-lead"], workers: {} }),
      "utf8",
    );
    process.env.ANTIFAN_TERMINAL_SESSION_ID = "terminal-lead";
    process.env.LEADER_RUNS_DIR = runsDir;

    const handlersByEvent = new Map();
    const fakePi = {
      on(eventName, handler) {
        if (!handlersByEvent.has(eventName)) handlersByEvent.set(eventName, []);
        handlersByEvent.get(eventName).push(handler);
      },
      logger: { info() {}, warn() {} },
    };

    for (const file of preFiles) {
      const mod = await import(`${pathToFileURL(path.join(preDir, file)).href}?t=${Date.now()}`);
      const factory = typeof mod === "function" ? mod : mod.default;
      assert.equal(typeof factory, "function", `${file} must export factory`);
      factory(fakePi);
    }

    const ctx = {
      cwd: REPO,
      hasUI: true,
      sessionManager: {
        getSessionId: () => "omp-chain-leader-1",
        getBranch: () => [],
      },
    };

    const runToolCallChain = async (toolName, input) => {
      for (const handler of handlersByEvent.get("tool_call") ?? []) {
        const out = await handler({ toolName, input }, ctx);
        if (out?.block === true) return out;
      }
      return undefined;
    };

    try {
      const first = await runToolCallChain("anti.sheet.write_cell", { cell: "B2", value: "X" });
      assert.equal(first?.block, true);
      assert.match(first.reason, /REFUSED_LEADER_SHEET_WRITE/);
      assert.equal(first.reason.includes("GOOGLE_CONNECTOR_FIRST"), false);

      const second = await runToolCallChain("anti.sheet.write_cell", { cell: "B2", value: "X" });
      assert.equal(second?.block, true);
      assert.match(second.reason, /REFUSED_LEADER_SHEET_WRITE/);
      assert.equal(second.reason.includes("GOOGLE_CONNECTOR_FIRST"), false);

      assert.equal(readJsonlLog().length, 0, "Leader sheet write must never write post_nudge junk log");
    } finally {
      for (const handler of handlersByEvent.get("session_shutdown") ?? []) {
        await handler({}, ctx);
      }
    }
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
