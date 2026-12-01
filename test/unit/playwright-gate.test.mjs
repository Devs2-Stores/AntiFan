// playwright-gate.test.mjs - Playwright MCP is the fallback surface: refused until the session has
// seen AntiFan fail with a code AGENTS.md section 3.1 allows (or report itself not connected).

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), "playwright-gate-"));
const EMPTY_AGENT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "playwright-gate-agent-"));
const EMPTY_CWD = fs.mkdtempSync(path.join(os.tmpdir(), "playwright-gate-cwd-"));
const EMPTY_CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "playwright-gate-cfg-"));
const SCRATCH_DIRS = [TEMP, EMPTY_AGENT_DIR, EMPTY_CWD, EMPTY_CONFIG_DIR];

const EXTRA_DEPS = [
  {
    rel: path.join("src", "main", "config", "storage-locations.ts"),
    name: "storage-locations.mts",
    specifiers: ['from "../main/config/storage-locations"', "from '../main/config/storage-locations'"],
  },
  {
    rel: path.join("src", "main", "security", "windows-acl.ts"),
    name: "windows-acl.mts",
    specifiers: ['from "../security/windows-acl"', "from '../security/windows-acl'"],
  },
];

function stageTsSource(source) {
  let out = source;
  for (const dep of EXTRA_DEPS) {
    for (const spec of dep.specifiers) {
      out = out.split(spec).join(`from "./${dep.name}"`);
    }
  }
  return out;
}

for (const dep of EXTRA_DEPS) {
  const src = fs.readFileSync(path.join(REPO, dep.rel), "utf8");
  fs.writeFileSync(path.join(TEMP, dep.name), stageTsSource(src), "utf8");
}
fs.writeFileSync(
  path.join(TEMP, "playwright-gate.mts"),
  stageTsSource(fs.readFileSync(path.join(REPO, "src", "omp-hooks", "playwright-gate.ts"), "utf8")),
  "utf8"
);

const { default: playwrightGate, FALLBACK_CODES, PLAYWRIGHT_GATE_CODES } = await import(
  pathToFileURL(path.join(TEMP, "playwright-gate.mts")).href
);

let previousTerminal;
let previousAgentDir;
let previousConfigDir;
let previousDataRoot;
let previousAllowOrcaBrowser;

beforeEach(() => {
  previousTerminal = process.env.ANTIFAN_TERMINAL_SESSION_ID;
  previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  previousConfigDir = process.env.ANTIFAN_CONFIG_DIR;
  previousDataRoot = process.env.ANTIFAN_DATA_ROOT;
  previousAllowOrcaBrowser = process.env.ANTIFAN_ALLOW_ORCA_BROWSER;
  process.env.ANTIFAN_TERMINAL_SESSION_ID = "terminal-7";
  process.env.PI_CODING_AGENT_DIR = EMPTY_AGENT_DIR;
  process.env.ANTIFAN_CONFIG_DIR = EMPTY_CONFIG_DIR;
  delete process.env.ANTIFAN_DATA_ROOT;
  delete process.env.ANTIFAN_ALLOW_ORCA_BROWSER;
});

afterEach(() => {
  if (previousTerminal === undefined) delete process.env.ANTIFAN_TERMINAL_SESSION_ID;
  else process.env.ANTIFAN_TERMINAL_SESSION_ID = previousTerminal;
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  if (previousConfigDir === undefined) delete process.env.ANTIFAN_CONFIG_DIR;
  else process.env.ANTIFAN_CONFIG_DIR = previousConfigDir;
  if (previousDataRoot === undefined) delete process.env.ANTIFAN_DATA_ROOT;
  else process.env.ANTIFAN_DATA_ROOT = previousDataRoot;
  if (previousAllowOrcaBrowser === undefined) delete process.env.ANTIFAN_ALLOW_ORCA_BROWSER;
  else process.env.ANTIFAN_ALLOW_ORCA_BROWSER = previousAllowOrcaBrowser;
});

after(() => {
  for (const dir of SCRATCH_DIRS) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
});

function makeHook(cwd = EMPTY_CWD) {
  const handlers = new Map();
  playwrightGate({ on: (event, fn) => handlers.set(event, fn) });
  const ctx = (sessionId) => ({ cwd, sessionManager: { getSessionId: () => sessionId } });
  return {
    ctx,
    call: (toolName, input, sessionId = "s1") => handlers.get("tool_call")({ toolName, input }, ctx(sessionId)),
    rawResult: (event, sessionId = "s1") => handlers.get("tool_result")(event, ctx(sessionId)),
    result: (toolName, input, content, isError, sessionId = "s1") =>
      handlers.get("tool_result")({ toolName, input, content: [{ type: "text", text: content }], isError }, ctx(sessionId)),
    shutdown: (sessionId = "s1") => handlers.get("session_shutdown")({}, ctx(sessionId)),
  };
}

function writeJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data), "utf8");
}

const PLAYWRIGHT_CALLS = [
  ["a direct tool call", "mcp__playwright_browser_navigate", { url: "https://x.test" }],
  ["a write to the device path", "write", { path: "xd://mcp__playwright_browser_take_screenshot", content: "{}" }],
  ["an eval cell calling the tool", "eval", { language: "js", code: "await tool.mcp__playwright_browser_evaluate({function: '() => 1'})" }],
];

for (const [label, toolName, input] of PLAYWRIGHT_CALLS) {
  test(`${label} to Playwright is refused with a code and the AntiFan tool to use`, () => {
    const hook = makeHook();
    const refusal = hook.call(toolName, input);
    assert.equal(refusal?.block, true);
    assert.match(refusal.reason, /^REFUSED_PLAYWRIGHT_ANTIFAN_FIRST: /);
    assert.match(refusal.reason, /anti\./);
  });
}

test("the refusal names the AntiFan tool that matches the Playwright one", () => {
  const hook = makeHook();
  assert.match(hook.call("mcp__playwright_browser_navigate", {}).reason, /anti\.browser\.navigate/);
  assert.match(hook.call("mcp__playwright_browser_take_screenshot", {}).reason, /anti\.screenshot\.viewport/);
  assert.match(hook.call("mcp__playwright_browser_console_messages", {}).reason, /anti\.inspect\.console/);
});

test("AntiFan tools, other tools and a session outside an AntiFan terminal are not gated", () => {
  const hook = makeHook();
  assert.equal(hook.call("mcp__antifan_browser_anti_browser_navigate", { url: "https://x.test" }), undefined);
  assert.equal(hook.call("write", { path: "xd://mcp__antifan_browser_anti_browser_navigate", content: "{}" }), undefined);
  assert.equal(hook.call("bash", { command: "npx playwright --version" }), undefined);
  delete process.env.ANTIFAN_TERMINAL_SESSION_ID;
  assert.equal(hook.call("mcp__playwright_browser_navigate", {}), undefined);
});

for (const code of FALLBACK_CODES) {
  test(`an AntiFan call that fails with ${code} unlocks Playwright for that session only`, () => {
    const hook = makeHook();
    hook.result("write", { path: "xd://mcp__antifan_browser_anti_browser_navigate", content: "{}" }, `Error: {"code":"${code}","message":"x","retryable":true}`, true);
    assert.equal(hook.call("mcp__playwright_browser_navigate", {}, "s1"), undefined);
    assert.equal(hook.call("mcp__playwright_browser_navigate", {}, "subagent")?.block, true, "a subagent has not met an outage itself");
  });
}

test("a code inside an eval-embedded AntiFan error unlocks, flagged or not", () => {
  const hook = makeHook();
  hook.result("eval", { language: "js", code: "await tool.mcp__antifan_browser_anti_browser_evaluate({expression: '1'})" }, 'Error: {"code":"TARGET_STALE","message":"x"}', false);
  assert.equal(hook.call("mcp__playwright_browser_navigate", {}), undefined);
});

test("the AntiFan MCP reporting itself not connected unlocks Playwright", () => {
  const hook = makeHook();
  hook.result("write", { path: "xd://mcp__antifan_browser_anti_browser_tabs_list", content: "{}" }, "MCP failure server: antifan-browser tool: anti.browser.tabs.list transport: unknown stage: connect failure: connect retryable: yes message: MCP server not connected", true);
  assert.equal(hook.call("mcp__playwright_browser_navigate", {}), undefined);
});

test("an error result saying the AntiFan tool does not exist unlocks Playwright, but the same words in a successful result do not", () => {
  const missing = makeHook();
  missing.result("mcp__antifan_browser_anti_browser_navigate", {}, "Tool mcp__antifan_browser_anti_browser_navigate not found", true);
  assert.equal(missing.call("mcp__playwright_browser_navigate", {}), undefined);
  const page = makeHook();
  page.result("mcp__antifan_browser_anti_inspect_dom", {}, "Heading: tool not found", false);
  assert.equal(page.call("mcp__playwright_browser_navigate", {})?.block, true);
});

test("evidence that does not come from a failed AntiFan call does not unlock", () => {
  const hook = makeHook();
  // A code on a call that is not AntiFan's.
  hook.result("read", { path: "notes.md" }, "TARGET_STALE is listed in AGENTS.md", true);
  hook.result("bash", { command: "rg TARGET_STALE src" }, 'src/x.ts: "code":"TARGET_STALE"', false);
  // A code word in an AntiFan result that is neither an error nor an error's own code.
  hook.result("write", { path: "xd://mcp__antifan_browser_anti_inspect_dom", content: "{}" }, "page text mentions TARGET_STALE in a paragraph", false);
  // An AntiFan error with a code outside section 3.1.
  hook.result("write", { path: "xd://mcp__antifan_browser_anti_browser_navigate", content: "{}" }, 'Error: {"code":"NAVIGATION_TIMEOUT","message":"x"}', true);
  assert.equal(hook.call("mcp__playwright_browser_navigate", {})?.block, true);
  // An eval cell that merely greps/prints "Error: TARGET_STALE" with mcp__antifan_browser in a regex (isError:false, no statusEvents error) must not unlock.
  hook.result("eval", { language: "js", code: "const re = /mcp__antifan_browser/; console.log('Error: TARGET_STALE: sample');" }, "Error: TARGET_STALE: sample", false);
  assert.equal(hook.call("mcp__playwright_browser_navigate", {})?.block, true);
});

test("ending the session clears its unlock", () => {
  const hook = makeHook();
  hook.result("write", { path: "xd://mcp__antifan_browser_anti_browser_navigate", content: "{}" }, '{"code":"MCP_BRIDGE_OFFLINE"}', true);
  assert.equal(hook.call("mcp__playwright_browser_navigate", {}), undefined);
  hook.shutdown();
  assert.equal(hook.call("mcp__playwright_browser_navigate", {})?.block, true);
});

test("a malformed event never throws and never blocks", () => {
  const hook = makeHook();
  assert.equal(hook.call(undefined, undefined), undefined);
  assert.doesNotThrow(() => hook.result(undefined, null, undefined, undefined));
  assert.equal(hook.call("eval", { code: 42 }), undefined);
});

test("NO_RENDER_SURFACE is in FALLBACK_CODES", () => {
  assert.ok(FALLBACK_CODES.includes("NO_RENDER_SURFACE"));
});

test("replaying real 02/11 JSONL toolResult rows (01a19a67 MCP not connected + TARGET_STALE, ReauditHuashu/ReauditImpeccable NO_RENDER_SURFACE via eval helpers and statusEvents) unlocks Playwright", () => {
  // 1. 01a19a67-4979 L32: write xd://mcp__antifan_browser_anti_browser_tabs_list -> MCP server not connected (raw JSONL toolResult has details.xdev.tool, no input.path)
  {
    const hook = makeHook();
    assert.equal(hook.call("mcp__playwright_browser_snapshot", {})?.block, true);
    hook.rawResult({
      role: "toolResult",
      toolCallId: "toolu_014YCLBeTSBdq9U3wBjFnLyV",
      toolName: "write",
      content: [
        {
          type: "text",
          text: "MCP failure\nserver: antifan-browser\ntool: anti.browser.tabs.list\ntransport: unknown\nstage: connect\nfailure: connect\nretryable: yes\nmessage: MCP server not connected: antifan-browser\nnext: Check that the MCP server is running and reachable, then retry.",
        },
      ],
      details: {
        xdev: {
          tool: "mcp__antifan_browser_anti_browser_tabs_list",
          mode: "execute",
          args: { all: true },
          tier: "write",
          inner: {
            serverName: "antifan-browser",
            mcpToolName: "anti.browser.tabs.list",
            isError: true,
            provider: "native",
            providerName: "OMP",
          },
        },
      },
      isError: true,
    });
    assert.equal(hook.call("mcp__playwright_browser_snapshot", {}), undefined);
  }

  // 2. 01a19a67-1bd5 L136: write xd://mcp__antifan_browser_anti_browser_evaluate -> TARGET_STALE (raw JSONL toolResult)
  {
    const hook = makeHook();
    hook.rawResult({
      role: "toolResult",
      toolCallId: "toolu_01Ni12JmpcHXLAe5Lomi8dhd",
      toolName: "write",
      content: [
        {
          type: "text",
          text: 'Error: {"code":"TARGET_STALE","message":"TARGET_STALE: Tab c33efa27-ce94-4105-9a4c-50a1ea294307 navigated to https://s2-corporate.myharavan.com/collections/all?themeid=1001523073&sort_by=price-ascending&page=2 while the script ran; its result belonged to the document that was replaced","retryable":true}',
        },
      ],
      details: {
        xdev: {
          tool: "mcp__antifan_browser_anti_browser_evaluate",
          mode: "execute",
          tier: "write",
        },
      },
      isError: true,
    });
    assert.equal(hook.call("mcp__playwright_browser_snapshot", {}), undefined);
  }

  // 3. ReauditHuashu L25: eval calling earlier-defined helper ev(...) -> cell code has no mcp__antifan_browser literal, details.statusEvents records the failed op, isError:false
  {
    const hook = makeHook();
    hook.rawResult({
      role: "toolResult",
      toolCallId: "toolu_01PyeLebHh9mTujVRy6xCdGH",
      toolName: "eval",
      input: {
        language: "js",
        code: 'await new Promise(r=>setTimeout(r,7000));\nconsole.log((await ev("JSON.stringify([innerWidth,innerHeight,devicePixelRatio,document.documentElement.scrollHeight,location.href])")).text);',
      },
      content: [
        {
          type: "text",
          text: 'Error: {"code":"NO_RENDER_SURFACE","message":"NO_RENDER_SURFACE: anti.browser.evaluate cannot run on tab \'a26172ff-c94b-463a-9ad6-f59465428e28\': the render surface could not be measured (Render-surface probe on tab \'a26172ff-c94b-463a-9ad6-f59465428e28\': CDP command Runtime.evaluate timed out after 3000ms)","retryable":true}',
        },
      ],
      details: {
        language: "js",
        statusEvents: [
          {
            op: "mcp__antifan_browser_anti_browser_evaluate",
            chars: 326,
            hasError: true,
            error:
              'Error: {"code":"NO_RENDER_SURFACE","message":"NO_RENDER_SURFACE: anti.browser.evaluate cannot run on tab \'a26172ff-c94b-463a-9ad6-f59465428e28\': the render surface could not be measured (Render-surface probe on tab \'a26172ff-c94b-463a-9ad6-f59465428e28\': CDP command Runtime.evaluate timed out after 3000ms)","retryable":true}',
          },
        ],
      },
      isError: false,
    });
    assert.equal(hook.call("mcp__playwright_browser_snapshot", {}), undefined);
  }

  // 4. ReauditHuashu L160 / ReauditImpeccable L45: eval where content only prints the final retry or plain "Error: NO_RENDER_SURFACE: ...", while details.statusEvents records the AntiFan failure
  {
    const hook = makeHook();
    hook.rawResult({
      role: "toolResult",
      toolCallId: "toolu_01JVHhDGSMdUbKEw5RvzoxZr",
      toolName: "eval",
      content: [
        {
          type: "text",
          text: '{\n  "_type": "PENDING_CLEANUP",\n  "code": "EXECUTION_TIMEOUT_PENDING_CLEANUP"\n}',
        },
      ],
      details: {
        language: "python",
        statusEvents: [
          {
            op: "mcp__antifan_browser_anti_browser_evaluate",
            chars: 326,
            hasError: true,
            error: "Error: NO_RENDER_SURFACE: Render-surface probe on tab 'a26172ff-c94b-463a-9ad6-f59465428e28' pane 'desktop' failed: No target available",
          },
        ],
      },
      isError: false,
    });
    assert.equal(hook.call("mcp__playwright_browser_snapshot", {}), undefined);
  }

  // 5. ReauditImpeccable L71: eval calling nav(...) where content only prints the later evr JSON, while details.statusEvents records TARGET_STALE
  {
    const hook = makeHook();
    hook.rawResult({
      role: "toolResult",
      toolCallId: "toolu_014LBqMg7Zo6GZm9HYQTcWMU",
      toolName: "eval",
      content: [{ type: "text", text: '{"ok":true,"value":"{\\"w\\":1440}","valueType":"string"}' }],
      details: {
        language: "python",
        statusEvents: [
          {
            op: "mcp__antifan_browser_anti_browser_navigate",
            chars: 165,
            hasError: true,
            error: 'Error: {"code":"TARGET_STALE","message":"TARGET_STALE: [TARGET_STALE] Navigation failed or timed out before a load-complete document was available","retryable":true}',
          },
        ],
      },
      isError: false,
    });
    assert.equal(hook.call("mcp__playwright_browser_snapshot", {}), undefined);
  }
});

// ---------------------------------------------------------------------------
// the refusal names the AntiFan call for the target the Playwright call addresses
// ---------------------------------------------------------------------------

const WORKSPACE_ENVS = ["THEME_WORKSPACE_ROOT", "ANTIFAN_WORKSPACE_ROOT", "WORKSPACE_ROOT"];
const WORKSPACE_AT_LOAD = Object.fromEntries(WORKSPACE_ENVS.map((name) => [name, process.env[name]]));
afterEach(() => {
  for (const name of WORKSPACE_ENVS) {
    if (WORKSPACE_AT_LOAD[name] === undefined) delete process.env[name];
    else process.env[name] = WORKSPACE_AT_LOAD[name];
  }
});

test("a refused file: target names anti.browser.navigate inside the workspace and an HTTP server outside it", () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "playwright-ws-"));
  const insideFile = path.join(workspace, "comp", "index.html");
  const outsideFile = path.join(os.tmpdir(), "playwright-outside", "index.html");
  fs.mkdirSync(path.dirname(insideFile), { recursive: true });
  fs.writeFileSync(insideFile, "<html></html>");
  const insideUrl = pathToFileURL(insideFile).href;
  const outsideUrl = pathToFileURL(outsideFile).href;
  const hook = makeHook();

  process.env.ANTIFAN_WORKSPACE_ROOT = workspace;
  for (const [toolName, input] of [
    ["mcp__playwright_browser_navigate", { url: insideUrl }],
    ["write", { path: "xd://mcp__playwright_browser_navigate", content: JSON.stringify({ url: insideUrl }) }],
  ]) {
    const refusal = hook.call(toolName, input);
    assert.equal(refusal?.block, true, "a file: target is still refused");
    assert.match(refusal.reason, /^REFUSED_PLAYWRIGHT_ANTIFAN_FIRST: /);
    assert.ok(refusal.reason.includes(insideUrl), `the same file: URL is named: ${refusal.reason}`);
    assert.match(refusal.reason, /anti\.browser\.navigate \{url: "file:/);
    assert.ok(!refusal.reason.includes("http://127.0.0.1:"), "a file in the workspace needs no server");
  }

  delete process.env.ANTIFAN_WORKSPACE_ROOT;
  const outside = hook.call("mcp__playwright_browser_navigate", { url: outsideUrl });
  assert.equal(outside?.block, true, "a file: target outside the workspace is still refused");
  assert.ok(outside.reason.includes(outsideUrl));
  assert.match(outside.reason, /http:\/\/127\.0\.0\.1:<port>/, "it says to serve the folder over HTTP");
  assert.ok(outside.reason.includes("no workspace root is set"), "it says why the file cannot be opened directly");
  assert.match(outside.reason, /with anti\.browser\.navigate\. /, "the served URL goes through the AntiFan call");
});

test("a refused loopback target names anti.browser.navigate with that URL, and stays refused", () => {
  const hook = makeHook();
  for (const url of ["http://127.0.0.1:8791/", "http://localhost:8765/preview.html", "http://[::1]:9000/"]) {
    const refusal = hook.call("mcp__playwright_browser_navigate", { url });
    assert.equal(refusal?.block, true, `${url} is still refused`);
    assert.ok(refusal.reason.includes(`anti.browser.navigate {url: "${url}"}`), `names the call for ${url}: ${refusal.reason}`);
    assert.match(refusal.reason, /loopback/);
  }
  // The real-world spelling: the URL travels inside the `write xd://` content.
  const viaDevice = hook.call("write", { path: "xd://mcp__playwright_browser_navigate", content: '{"url":"http://127.0.0.1:8810/"}' });
  assert.equal(viaDevice?.block, true);
  assert.ok(viaDevice.reason.includes('anti.browser.navigate {url: "http://127.0.0.1:8810/"}'));
  // A refactor loop over a public page names no loopback route and keeps the plain text.
  const publicPage = hook.call("mcp__playwright_browser_navigate", { url: "https://shop.example/?themeid=1" });
  assert.equal(publicPage?.block, true);
  assert.ok(!publicPage.reason.includes("loopback"));
  assert.ok(!publicPage.reason.includes("The target"));
});

test("user mcp.json with antifan-browser enables gate without terminal env and unlocks after AntiFan error", () => {
  delete process.env.ANTIFAN_TERMINAL_SESSION_ID;
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pg-user-mcp-"));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pg-user-cwd-"));
  try {
    writeJson(path.join(agentDir, "mcp.json"), {
      mcpServers: {
        "antifan-browser": {
          type: "stdio",
          command: "node",
          args: ["E:/Work/apps/AntiFan/scripts/antifan-agent.cjs", "mcp"],
        },
        playwright: { type: "stdio", command: "npx", args: ["@playwright/mcp@latest"] },
      },
    });
    process.env.PI_CODING_AGENT_DIR = agentDir;
    const hook = makeHook(cwd);

    for (const [, toolName, input] of PLAYWRIGHT_CALLS) {
      const refusal = hook.call(toolName, input, "s1");
      assert.equal(refusal?.block, true);
      assert.match(refusal.reason, /^REFUSED_PLAYWRIGHT_ANTIFAN_FIRST: /);
    }

    hook.result(
      "write",
      { path: "xd://mcp__antifan_browser_anti_browser_tabs_list", content: "{}" },
      "MCP failure server: antifan-browser message: MCP server not connected",
      true,
      "s1"
    );
    assert.equal(hook.call("mcp__playwright_browser_navigate", { url: "https://x.test" }, "s1"), undefined);
    assert.equal(hook.call("mcp__playwright_browser_navigate", { url: "https://x.test" }, "subagent")?.block, true);

    hook.shutdown("s1");
    assert.equal(hook.call("mcp__playwright_browser_navigate", { url: "https://x.test" }, "s1")?.block, true);

    hook.result(
      "mcp__antifan_browser_anti_browser_navigate",
      { url: "https://x.test" },
      'Error: {"code":"MCP_BRIDGE_OFFLINE","message":"offline"}',
      true,
      "s2"
    );
    assert.equal(hook.call("mcp__playwright_browser_navigate", { url: "https://x.test" }, "s2"), undefined);
  } finally {
    fs.rmSync(agentDir, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("project-level MCP config enables gate without terminal env and unlocks after matching AntiFan error", () => {
  delete process.env.ANTIFAN_TERMINAL_SESSION_ID;
  process.env.PI_CODING_AGENT_DIR = EMPTY_AGENT_DIR;

  const projectOmp = fs.mkdtempSync(path.join(os.tmpdir(), "pg-proj-omp-"));
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pg-proj-root-"));
  try {
    writeJson(path.join(projectOmp, ".omp", "mcp.json"), {
      mcpServers: {
        "antifan-browser": {
          type: "stdio",
          command: "node",
          args: ["scripts/antifan-omp-mcp.cjs"],
        },
      },
    });
    const hookOmp = makeHook(projectOmp);
    const refusalOmp = hookOmp.call("mcp__playwright_browser_snapshot", {});
    assert.equal(refusalOmp?.block, true);
    assert.match(refusalOmp.reason, /^REFUSED_PLAYWRIGHT_ANTIFAN_FIRST: /);
    hookOmp.result("mcp__antifan_browser_anti_inspect_snapshot", {}, "MCP server not connected", true);
    assert.equal(hookOmp.call("mcp__playwright_browser_snapshot", {}), undefined);

    writeJson(path.join(projectRoot, ".mcp.json"), {
      mcpServers: {
        antifan: {
          command: "node",
          args: ["E:/Work/apps/AntiFan/scripts/antifan-agent.cjs", "mcp"],
        },
      },
    });
    const hookRoot = makeHook(projectRoot);
    const refusalRoot = hookRoot.call("mcp__playwright_browser_navigate", { url: "https://x.test" });
    assert.equal(refusalRoot?.block, true);
    assert.match(refusalRoot.reason, /^REFUSED_PLAYWRIGHT_ANTIFAN_FIRST: /);
    hookRoot.result("mcp__antifan_anti_browser_navigate", {}, "MCP server not connected", true);
    assert.equal(hookRoot.call("mcp__playwright_browser_navigate", { url: "https://x.test" }), undefined);
  } finally {
    fs.rmSync(projectOmp, { recursive: true, force: true });
    fs.rmSync(projectRoot, { recursive: true, force: true });
  }
});

test("no AntiFan MCP configured and no terminal env allows Playwright", () => {
  delete process.env.ANTIFAN_TERMINAL_SESSION_ID;

  const emptyHook = makeHook(EMPTY_CWD);
  assert.equal(emptyHook.call("mcp__playwright_browser_navigate", {}), undefined);

  const dirs = [];
  const makeTemp = (prefix) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  };
  try {
    const otherAgent = makeTemp("pg-other-");
    const otherCwd = makeTemp("pg-other-cwd-");
    writeJson(path.join(otherAgent, "mcp.json"), {
      mcpServers: {
        playwright: { type: "stdio", command: "npx", args: ["@playwright/mcp@latest"] },
        figma: { type: "http", url: "https://mcp.figma.com/mcp" },
      },
    });
    process.env.PI_CODING_AGENT_DIR = otherAgent;
    assert.equal(makeHook(otherCwd).call("mcp__playwright_browser_navigate", {}), undefined);

    const disabledListAgent = makeTemp("pg-dislist-");
    const disabledListCwd = makeTemp("pg-dislist-cwd-");
    writeJson(path.join(disabledListAgent, "mcp.json"), {
      mcpServers: {
        "antifan-browser": { type: "stdio", command: "node", args: ["scripts/antifan-omp-mcp.cjs"] },
      },
      disabledServers: ["antifan-browser"],
    });
    process.env.PI_CODING_AGENT_DIR = disabledListAgent;
    assert.equal(makeHook(disabledListCwd).call("mcp__playwright_browser_navigate", {}), undefined);

    const disabledFlagAgent = makeTemp("pg-disflag-");
    const disabledFlagCwd = makeTemp("pg-disflag-cwd-");
    writeJson(path.join(disabledFlagAgent, "mcp.json"), {
      mcpServers: {
        "antifan-browser": { enabled: false, type: "stdio", command: "node", args: ["scripts/antifan-omp-mcp.cjs"] },
      },
    });
    process.env.PI_CODING_AGENT_DIR = disabledFlagAgent;
    assert.equal(makeHook(disabledFlagCwd).call("mcp__playwright_browser_navigate", {}), undefined);

    const overrideAgent = makeTemp("pg-ovr-agent-");
    const overrideCwd = makeTemp("pg-ovr-cwd-");
    writeJson(path.join(overrideAgent, "mcp.json"), {
      mcpServers: {
        "antifan-browser": { type: "stdio", command: "node", args: ["scripts/antifan-omp-mcp.cjs"] },
      },
    });
    writeJson(path.join(overrideCwd, ".omp", "mcp.json"), {
      mcpServers: {
        "antifan-browser": { enabled: false },
      },
    });
    process.env.PI_CODING_AGENT_DIR = overrideAgent;
    assert.equal(makeHook(overrideCwd).call("mcp__playwright_browser_navigate", {}), undefined);
  } finally {
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("unreadable or invalid mcp.json without terminal env allows Playwright without throwing", () => {
  delete process.env.ANTIFAN_TERMINAL_SESSION_ID;
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pg-badjson-"));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pg-badjson-cwd-"));
  try {
    fs.writeFileSync(path.join(agentDir, "mcp.json"), "{invalid json", "utf8");
    process.env.PI_CODING_AGENT_DIR = agentDir;
    const hook = makeHook(cwd);
    assert.equal(hook.call("mcp__playwright_browser_navigate", {}), undefined);
  } finally {
    fs.rmSync(agentDir, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("MCP config lookup is cached per agentDir and cwd in process", () => {
  delete process.env.ANTIFAN_TERMINAL_SESSION_ID;
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pg-cache-"));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pg-cache-cwd-"));
  const mcpPath = path.join(agentDir, "mcp.json");
  try {
    writeJson(mcpPath, {
      mcpServers: {
        "antifan-browser": { type: "stdio", command: "node", args: ["scripts/antifan-omp-mcp.cjs"] },
      },
    });
    process.env.PI_CODING_AGENT_DIR = agentDir;
    const hook = makeHook(cwd);
    assert.equal(hook.call("mcp__playwright_browser_navigate", {})?.block, true);
    fs.rmSync(mcpPath, { force: true });
    assert.equal(hook.call("mcp__playwright_browser_snapshot", {})?.block, true);
  } finally {
    fs.rmSync(agentDir, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("terminal env without MCP config keeps existing gate and unlock behavior", () => {
  process.env.PI_CODING_AGENT_DIR = EMPTY_AGENT_DIR;
  process.env.ANTIFAN_TERMINAL_SESSION_ID = "terminal-7";
  const hook = makeHook(EMPTY_CWD);
  const refusal = hook.call("mcp__playwright_browser_navigate", { url: "https://x.test" });
  assert.equal(refusal?.block, true);
  assert.match(refusal.reason, /^REFUSED_PLAYWRIGHT_ANTIFAN_FIRST: /);
  hook.result("mcp__antifan_browser_anti_browser_navigate", {}, '{"code":"TARGET_STALE"}', true);
  assert.equal(hook.call("mcp__playwright_browser_navigate", { url: "https://x.test" }), undefined);
});

// ---------------------------------------------------------------------------
// Orca built-in browser gate (AntiFan Web Hub first when bridge is alive)
// ---------------------------------------------------------------------------

function makeBridgeConfig(fileName, payload) {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "pg-bridge-"));
  writeJson(path.join(configDir, fileName), payload);
  return configDir;
}

function getDeadPid() {
  const res = spawnSync(process.execPath, ["-e", ""], { windowsHide: true });
  const pid = res.pid;
  if (typeof pid === "number" && pid > 0) {
    try {
      process.kill(pid, 0);
    } catch (err) {
      if (err && typeof err === "object" && err.code === "ESRCH") return pid;
    }
  }
  for (const candidate of [99999999, 88888888, 77777777]) {
    try {
      process.kill(candidate, 0);
    } catch (err) {
      if (err && typeof err === "object" && err.code === "ESRCH") return candidate;
    }
  }
  throw new Error("could not locate a dead PID for test");
}

test("Orca built-in browser commands are blocked when bridge-dev.json has a live PID and valid port", () => {
  const configDir = makeBridgeConfig("bridge-dev.json", { port: 19412, pid: process.pid });
  try {
    process.env.ANTIFAN_CONFIG_DIR = configDir;
    const hook = makeHook(EMPTY_CWD);
    assert.equal(PLAYWRIGHT_GATE_CODES.ORCA_BROWSER_ANTIFAN_FIRST, "REFUSED_ORCA_BROWSER_ANTIFAN_FIRST");

    const blockedCommands = [
      "orca goto https://example.com",
      "orca snapshot",
      "orca tab create --url https://example.com",
      "orca set device --name mobile",
      '"C:/Users/Admin/AppData/Local/Programs/orca/resources/bin/orca.exe" screenshot',
      '& "C:\\Users\\Admin\\AppData\\Local\\Programs\\orca\\resources\\bin\\orca.exe" click --element e1',
      "orca --environment local goto --url https://example.com",
      "cd /tmp && orca tab switch --index 1",
      "orca tab profile clone --page p1 --profile work",
      "orca full-screenshot",
      'orca eval --expression "document.title"',
      'orca exec --expression "1+1"',
      'orca fill --element e1 --value "hi"',
      "orca tab list --json",
      "orca tab close --index 0",
      "orca tab current --json",
      "orca tab show --page p1",
    ];

    for (const command of blockedCommands) {
      const refusal = hook.call("bash", { command });
      assert.equal(refusal?.block, true, `expected block for: ${command}`);
      assert.match(refusal.reason, /^REFUSED_ORCA_BROWSER_ANTIFAN_FIRST: /);
      assert.match(refusal.reason, /anti_browser_/);
      assert.match(refusal.reason, /theme_qa_validate/);
      assert.match(refusal.reason, /ANTIFAN_ALLOW_ORCA_BROWSER=1/);
    }
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test("bridge.json via ANTIFAN_DATA_ROOT and mcp.json activation enforce Orca browser gate; inactive gate allows", () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pg-dataroot-"));
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pg-orca-mcp-"));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pg-orca-cwd-"));
  try {
    writeJson(path.join(dataRoot, "config", "bridge.json"), { port: 19413, pid: process.pid, health: "listening" });
    delete process.env.ANTIFAN_CONFIG_DIR;
    process.env.ANTIFAN_DATA_ROOT = dataRoot;

    // Neither terminal env nor MCP config -> gate inactive -> allows Orca browser
    delete process.env.ANTIFAN_TERMINAL_SESSION_ID;
    process.env.PI_CODING_AGENT_DIR = EMPTY_AGENT_DIR;
    assert.equal(makeHook(cwd).call("bash", { command: "orca goto https://example.com" }), undefined);

    // Activate via mcp.json (Orca OMP session without ANTIFAN_TERMINAL_SESSION_ID)
    writeJson(path.join(agentDir, "mcp.json"), {
      mcpServers: {
        "antifan-browser": { type: "stdio", command: "node", args: ["scripts/antifan-omp-mcp.cjs"] },
      },
    });
    process.env.PI_CODING_AGENT_DIR = agentDir;
    const refusal = makeHook(cwd).call("bash", { command: "orca snapshot" });
    assert.equal(refusal?.block, true);
    assert.match(refusal.reason, /^REFUSED_ORCA_BROWSER_ANTIFAN_FIRST: /);
  } finally {
    fs.rmSync(dataRoot, { recursive: true, force: true });
    fs.rmSync(agentDir, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("Orca browser gate fails open when bridge file is missing, dead PID, invalid port, corrupt JSON, or down", () => {
  const hook = makeHook(EMPTY_CWD);
  // Missing bridge file (EMPTY_CONFIG_DIR)
  assert.equal(hook.call("bash", { command: "orca goto https://example.com" }), undefined);

  const deadPid = getDeadPid();
  const deadDir = makeBridgeConfig("bridge.json", { port: 19412, pid: deadPid });
  const zeroPortDir = makeBridgeConfig("bridge.json", { port: 0, pid: process.pid });
  const missingPortDir = makeBridgeConfig("bridge.json", { pid: process.pid });
  const downDir = makeBridgeConfig("bridge.json", { port: 19412, pid: process.pid, health: "down" });
  const corruptDir = fs.mkdtempSync(path.join(os.tmpdir(), "pg-corrupt-"));
  fs.writeFileSync(path.join(corruptDir, "bridge-dev.json"), "{broken json", "utf8");

  try {
    for (const dir of [deadDir, zeroPortDir, missingPortDir, downDir, corruptDir]) {
      process.env.ANTIFAN_CONFIG_DIR = dir;
      assert.equal(hook.call("bash", { command: "orca goto https://example.com" }), undefined);
      assert.equal(hook.call("bash", { command: "orca snapshot" }), undefined);
    }
  } finally {
    for (const dir of [deadDir, zeroPortDir, missingPortDir, downDir, corruptDir]) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("ANTIFAN_ALLOW_ORCA_BROWSER=1 (env or inline) allows Orca browser commands; =0 still blocks", () => {
  const configDir = makeBridgeConfig("bridge-dev.json", { port: 19412, pid: process.pid });
  try {
    process.env.ANTIFAN_CONFIG_DIR = configDir;
    const hook = makeHook(EMPTY_CWD);

    assert.equal(hook.call("bash", { command: "ANTIFAN_ALLOW_ORCA_BROWSER=1 orca goto https://example.com" }), undefined);
    assert.equal(hook.call("bash", { command: '$env:ANTIFAN_ALLOW_ORCA_BROWSER="1"; orca snapshot' }), undefined);
    assert.equal(hook.call("bash", { command: '$env:ANTIFAN_ALLOW_ORCA_BROWSER = "1"; orca click --element e1' }), undefined);
    assert.equal(hook.call("bash", { command: "export ANTIFAN_ALLOW_ORCA_BROWSER=1 && orca screenshot" }), undefined);
    assert.equal(hook.call("bash", { command: "ANTIFAN_ALLOW_ORCA_BROWSER=0 orca goto https://example.com" })?.block, true);

    process.env.ANTIFAN_ALLOW_ORCA_BROWSER = "1";
    assert.equal(hook.call("bash", { command: "orca goto https://example.com" }), undefined);
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test("AntiFan MCP fallback errors unlock Orca browser for the same session only until shutdown", () => {
  const configDir = makeBridgeConfig("bridge-dev.json", { port: 19412, pid: process.pid });
  try {
    process.env.ANTIFAN_CONFIG_DIR = configDir;
    const hook = makeHook(EMPTY_CWD);

    assert.equal(hook.call("bash", { command: "orca goto https://example.com" }, "s1")?.block, true);
    hook.result("mcp__antifan_browser_anti_browser_navigate", {}, '{"code":"MCP_BRIDGE_OFFLINE"}', true, "s1");

    assert.equal(hook.call("bash", { command: "orca goto https://example.com" }, "s1"), undefined);
    assert.equal(hook.call("bash", { command: "orca goto https://example.com" }, "subagent")?.block, true);

    hook.shutdown("s1");
    assert.equal(hook.call("bash", { command: "orca goto https://example.com" }, "s1")?.block, true);

    hook.result("mcp__antifan_browser_anti_browser_tabs_list", {}, "MCP server not connected", true, "s2");
    assert.equal(hook.call("bash", { command: "orca snapshot" }, "s2"), undefined);
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test("non-browser Orca CLI commands, help flags, comments, and quoted mentions are never blocked while bridge is alive", () => {
  const configDir = makeBridgeConfig("bridge-dev.json", { port: 19412, pid: process.pid });
  try {
    process.env.ANTIFAN_CONFIG_DIR = configDir;
    const hook = makeHook(EMPTY_CWD);

    const allowedCommands = [
      "orca worktree ps --limit 10",
      'orca worktree set --worktree active --comment "ok"',
      'orca repo add --path "E:/Work/customizes/Toda" --kind folder --json',
      'orca orchestration send --to s1 --subject hi --body "orca goto"',
      "orca plugin validate packages/orca-theme-guard --json",
      "orca plugin check packages/orca-theme-guard",
      "orca bot list",
      "orca sheets read 1AbC --json",
      "orca drive search --limit 5",
      "orca docs read doc_123",
      'orca gmail search "in:anywhere"',
      "orca terminal list --json",
      "orca terminal wait --terminal t1 --for exit",
      'orca search "orca snapshot"',
      "orca status --json",
      "orca skills list",
      "orca automations list",
      "orca google status --check --json",
      "orca ports list",
      "orca reference list",
      "orca agent launch --agent codex",
      "orca account list",
      "orca host list",
      "orca environment list",
      "orca vm env doctor",
      "orca diagnostics memory --json",
      "orca --help",
      "orca goto --help",
      "orca tab create -h",
      'echo "orca goto https://x.test"',
      'printf "%s" "orca snapshot"',
      'rg -n "orca snapshot" src/',
      'grep -n "orca tab create" README.md',
      'git commit -m "fix orca snapshot"',
      'git commit -m "fix: orca goto && orca screenshot"',
      "# orca goto https://x.test",
    ];

    for (const command of allowedCommands) {
      assert.equal(hook.call("bash", { command }), undefined, `false positive block on: ${command}`);
    }
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test("hyphenated antifan-web-hub MCP tool names unlock gate and overflow PIDs fail open cleanly", () => {
  // M1: mcp__antifan-web-hub__* failure unlocks both Playwright and Orca built-in browser
  const configDir = makeBridgeConfig("bridge-dev.json", { port: 19412, pid: process.pid });
  try {
    process.env.ANTIFAN_CONFIG_DIR = configDir;
    const hook = makeHook(EMPTY_CWD);
    assert.equal(hook.call("mcp__playwright_browser_navigate", { url: "https://x.test" }, "s-hub")?.block, true);
    assert.equal(hook.call("bash", { command: "orca goto https://x.test" }, "s-hub")?.block, true);

    hook.result("mcp__antifan-web-hub__anti_browser_navigate", {}, '{"code":"MCP_BRIDGE_OFFLINE"}', true, "s-hub");
    assert.equal(hook.call("mcp__playwright_browser_navigate", { url: "https://x.test" }, "s-hub"), undefined);
    assert.equal(hook.call("bash", { command: "orca goto https://x.test" }, "s-hub"), undefined);
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }

  // L1: PID causing ERR_OUT_OF_RANGE / EINVAL (not ESRCH) must not be treated as alive
  for (const invalidPid of [2147483648, 9007199254740991]) {
    const overflowDir = makeBridgeConfig("bridge.json", { port: 19412, pid: invalidPid });
    try {
      process.env.ANTIFAN_CONFIG_DIR = overflowDir;
      const hook = makeHook(EMPTY_CWD);
      assert.equal(
        hook.call("bash", { command: "orca goto https://x.test" }, "s-overflow"),
        undefined,
        `expected fail-open for non-ESRCH invalid PID ${invalidPid}`,
      );
    } finally {
      fs.rmSync(overflowDir, { recursive: true, force: true });
    }
  }
});
