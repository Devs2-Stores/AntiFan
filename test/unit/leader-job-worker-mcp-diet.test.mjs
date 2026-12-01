// leader-job-worker-mcp-diet.test.mjs - verifies per-session OMP MCP filtering via `--config` overlay
// without touching global ~/.omp/agent/** config files, while keeping agy and follow-up launches intact.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, test } from "node:test";

import {
  buildOmpLaunchCommand,
  collectExtraMcpServers,
  effectiveDisabledExtensions,
  isAllowedWorkerMcp,
  prepareWorkerMcpOverlay,
  readDisabledExtensions,
} from "../../scripts/leader/worker-mcp-diet.mjs";
import { cleanup, cli, dispatch, initJob, world, writeRun } from "./leader-job-cli-helpers.mjs";

const UNIT_TEMP = fs.mkdtempSync(path.join(os.tmpdir(), "worker-mcp-diet-"));
after(() => {
  cleanup();
  fs.rmSync(UNIT_TEMP, { recursive: true, force: true });
});

let seq = 0;
function makeCaseDir(prefix = "case") {
  const dir = path.join(UNIT_TEMP, `${prefix}-${++seq}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

describe("worker-mcp-diet unit helpers", () => {
  test("isAllowedWorkerMcp allows only antifan* servers", () => {
    assert.equal(isAllowedWorkerMcp("antifan-browser"), true);
    assert.equal(isAllowedWorkerMcp("antifan"), true);
    assert.equal(isAllowedWorkerMcp("AntiFan_Core"), true);
    assert.equal(isAllowedWorkerMcp("playwright"), false);
    assert.equal(isAllowedWorkerMcp("canva"), false);
    assert.equal(isAllowedWorkerMcp("chrome-devtools"), false);
  });

  test("readDisabledExtensions parses block sequences, flow arrays, quotes, comments, and missing files", () => {
    const dir = makeCaseDir("yaml");
    assert.equal(readDisabledExtensions(path.join(dir, "missing.yml")), null);

    const noKey = path.join(dir, "no-key.yml");
    fs.writeFileSync(noKey, "shellPath: bash\n");
    assert.equal(readDisabledExtensions(noKey), null);

    const emptyFlow = path.join(dir, "empty-flow.yml");
    fs.writeFileSync(emptyFlow, "disabledExtensions: [] # none\nother: true\n");
    assert.deepEqual(readDisabledExtensions(emptyFlow), []);

    const inlineFlow = path.join(dir, "inline-flow.yml");
    fs.writeFileSync(inlineFlow, `disabledExtensions: ["extension-module:superpowers", 'skill:foo#bar', mcp:canva] # trailing\n`);
    assert.deepEqual(readDisabledExtensions(inlineFlow), [
      "extension-module:superpowers",
      "skill:foo#bar",
      "mcp:canva",
    ]);

    const blockFile = path.join(dir, "block.yml");
    fs.writeFileSync(
      blockFile,
      [
        "theme:",
        "  dark: titanium",
        "disabledExtensions:",
        "  # keep this comment ignored",
        '  - "extension-module:superpowers" # inline comment',
        "  - 'hook:pre:bash:guard''1'",
        "  - mcp:legacy",
        "skills:",
        "  enabled: true",
      ].join("\n"),
    );
    assert.deepEqual(readDisabledExtensions(blockFile), [
      "extension-module:superpowers",
      "hook:pre:bash:guard'1",
      "mcp:legacy",
    ]);
  });

  test("collectExtraMcpServers filters enabled non-antifan servers across user and project configs", () => {
    const root = makeCaseDir("collect");
    const agentDir = path.join(root, "agent");
    const projectDir = path.join(root, "project");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.mkdirSync(path.join(projectDir, ".omp"), { recursive: true });

    const configFile = path.join(agentDir, "config.yml");
    fs.writeFileSync(configFile, "disabledExtensions:\n  - extension-module:superpowers\n");

    const userMcp = path.join(agentDir, "mcp.json");
    fs.writeFileSync(
      userMcp,
      JSON.stringify({
        mcpServers: {
          "antifan-browser": { type: "stdio", command: "node" },
          playwright: { type: "stdio", command: "cmd", args: ["/c", "npx", "@playwright/mcp@latest"] },
          canva: { type: "http", url: "https://mcp.canva.com/mcp" },
          figma: { type: "http", url: "https://mcp.figma.com/mcp" },
          "chrome-devtools": { type: "stdio", command: "npx" },
          "disabled-inline": { type: "stdio", command: "node", enabled: false },
          "forced-on": { type: "stdio", command: "node", enabled: false },
          "project-overridden": { type: "stdio", command: "node" },
        },
        disabledServers: ["figma", "chrome-devtools"],
        enabledServers: ["forced-on"],
      }),
    );

    // Project disables `project-overridden` (first definition wins) and adds `stitch`.
    fs.writeFileSync(
      path.join(projectDir, ".omp", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          "project-overridden": { type: "stdio", command: "node", enabled: false },
          stitch: { type: "http", url: "https://stitch.googleapis.com/mcp" },
        },
      }),
    );

    assert.deepEqual(collectExtraMcpServers({ configFile, cwd: projectDir }), [
      "canva",
      "forced-on",
      "playwright",
      "stitch",
    ]);

    // Fallback to sibling `.mcp.json` when `mcp.json` is absent.
    const dotDir = makeCaseDir("dotmcp");
    const dotConfig = path.join(dotDir, "config.yml");
    fs.writeFileSync(dotConfig, "");
    fs.writeFileSync(
      path.join(dotDir, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          "antifan-browser": { type: "stdio", command: "node" },
          playwright: { type: "stdio", command: "npx" },
        },
      }),
    );
    assert.deepEqual(collectExtraMcpServers({ configFile: dotConfig }), ["playwright"]);
  });

  test("effectiveDisabledExtensions honors project replacement semantics", () => {
    const root = makeCaseDir("eff");
    const agentDir = path.join(root, "agent");
    const projectDir = path.join(root, "project");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.mkdirSync(path.join(projectDir, ".omp"), { recursive: true });

    const configFile = path.join(agentDir, "config.yml");
    fs.writeFileSync(configFile, "disabledExtensions:\n  - extension-module:superpowers\n");
    assert.deepEqual(effectiveDisabledExtensions(configFile, projectDir), ["extension-module:superpowers"]);

    fs.writeFileSync(path.join(projectDir, ".omp", "config.yml"), "disabledExtensions:\n  - extension-module:custom\n");
    assert.deepEqual(effectiveDisabledExtensions(configFile, projectDir), ["extension-module:custom"]);
  });

  test("prepareWorkerMcpOverlay writes overlay preserving base entries or returns null when clean", () => {
    const root = makeCaseDir("overlay");
    const agentDir = path.join(root, "agent");
    const jobDir = path.join(root, "job dir");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.mkdirSync(jobDir, { recursive: true });

    const configFile = path.join(agentDir, "config.yml");
    fs.writeFileSync(configFile, "disabledExtensions:\n  - extension-module:superpowers\n");
    const mcpFile = path.join(agentDir, "mcp.json");
    fs.writeFileSync(
      mcpFile,
      JSON.stringify({
        mcpServers: {
          "antifan-browser": { type: "stdio", command: "node" },
        },
      }),
    );
    assert.equal(prepareWorkerMcpOverlay({ dir: jobDir, round: 1, configFile }), null);
    assert.equal(fs.existsSync(path.join(jobDir, "omp-mcp-r1.yml")), false);

    fs.writeFileSync(
      mcpFile,
      JSON.stringify({
        mcpServers: {
          "antifan-browser": { type: "stdio", command: "node" },
          playwright: { type: "stdio", command: "cmd" },
          canva: { type: "http", url: "https://mcp.canva.com/mcp" },
        },
      }),
    );
    const out = prepareWorkerMcpOverlay({ dir: jobDir, round: 1, configFile });
    assert.ok(out);
    assert.equal(out.configPath, path.join(jobDir, "omp-mcp-r1.yml").replace(/\\/g, "/"));
    assert.deepEqual(out.disabledMcpServers, ["canva", "playwright"]);
    assert.deepEqual(out.disabledExtensions, [
      "extension-module:superpowers",
      "mcp:canva",
      "mcp:playwright",
    ]);
    assert.deepEqual(readDisabledExtensions(out.configPath), out.disabledExtensions);

    const cmd = buildOmpLaunchCommand({
      model: "anthropic/claude-sonnet-5-5",
      effort: "medium",
      promptPath: "E:/Work/scratch/leader/job/job.prompt.md",
      configPath: out.configPath,
    });
    assert.equal(
      cmd,
      `omp --model anthropic/claude-sonnet-5-5 --thinking medium --config "${out.configPath}" "@E:/Work/scratch/leader/job/job.prompt.md"\r`,
    );
    assert.equal(
      buildOmpLaunchCommand({
        model: "anthropic/claude-sonnet-5-5",
        effort: "medium",
        promptPath: "E:/p.md",
      }),
      'omp --model anthropic/claude-sonnet-5-5 --thinking medium "@E:/p.md"\r',
    );
  });
});

describe("leader-job dispatch OMP MCP diet integration", () => {
  test("fresh OMP dispatch emits --config overlay skipping playwright/canva without altering source files", () => {
    const ompDir = makeCaseDir("hermetic-omp");
    const configFile = path.join(ompDir, "config.yml");
    const mcpFile = path.join(ompDir, "mcp.json");
    const configRaw = "modelRoles:\n  default: anthropic/claude-sonnet-5-5\ndisabledExtensions:\n  - extension-module:superpowers\n";
    const mcpRaw = JSON.stringify(
      {
        mcpServers: {
          "antifan-browser": { type: "stdio", command: "node", args: ["antifan-agent.cjs", "mcp"] },
          playwright: { type: "stdio", command: "cmd", args: ["/c", "npx", "@playwright/mcp@latest"] },
          canva: { type: "http", url: "https://mcp.canva.com/mcp" },
          figma: { type: "http", url: "https://mcp.figma.com/mcp" },
        },
        disabledServers: ["figma"],
      },
      null,
      2,
    );
    fs.writeFileSync(configFile, configRaw);
    fs.writeFileSync(mcpFile, mcpRaw);

    const w = world({ OMP_CONFIG_FILE: configFile });
    const j = initJob(w, "diet-fresh");
    const r = dispatch(w, j, "terminal-7", "work", "", ["--tier", "standard"]);
    assert.equal(r.code, 0, r.stderr);
    const expectedCfg = path.join(j.dir, "omp-mcp-r1.yml").replace(/\\/g, "/");
    assert.equal(r.last.ompConfigPath, expectedCfg);
    assert.deepEqual(r.last.disabledMcpServers, ["canva", "playwright"]);
    assert.equal(
      r.last.input,
      `omp --model anthropic/claude-sonnet-5-5 --thinking medium --config "${expectedCfg}" "@${r.last.promptPath}"\r`,
    );
    assert.deepEqual(readDisabledExtensions(expectedCfg), [
      "extension-module:superpowers",
      "mcp:canva",
      "mcp:playwright",
    ]);
    assert.equal(fs.readFileSync(configFile, "utf8"), configRaw);
    assert.equal(fs.readFileSync(mcpFile, "utf8"), mcpRaw);

    // Follow-up round inside an already-running OMP pane must not re-launch with --config.
    writeRun(w, "terminal-7", { state: "idle", runSeq: 1, ompSessionId: "omp-live-1" });
    const f = dispatch(w, j, "terminal-7", "work", "", ["--tier", "standard"]);
    assert.equal(f.code, 0, f.stderr);
    assert.equal(f.last.mode, "followup");
    assert.equal(f.last.ompConfigPath, undefined);
    assert.equal(fs.existsSync(path.join(j.dir, "omp-mcp-r2.yml")), false);
  });

  test("fresh --cli agy dispatch keeps launch-r1.ps1 untouched and skips OMP overlay", () => {
    const ompDir = makeCaseDir("hermetic-agy");
    const configFile = path.join(ompDir, "config.yml");
    fs.writeFileSync(configFile, "disabledExtensions:\n  - extension-module:superpowers\n");
    fs.writeFileSync(
      path.join(ompDir, "mcp.json"),
      JSON.stringify({ mcpServers: { playwright: { type: "stdio", command: "cmd" } } }),
    );
    const w = world({ OMP_CONFIG_FILE: configFile });
    const j = initJob(w, "diet-agy");
    const r = cli(w, [
      "dispatch",
      "--job",
      j.dir,
      "--worker",
      "terminal-agy-1",
      "--prompt",
      path.join(j.dir, "diet-agy.prompt.md"),
      "--kind",
      "close",
      "--cli",
      "agy",
      "--tier",
      "mechanical",
    ]);
    // Close needs approval first; use a work prompt file instead.
    assert.equal(r.code, 4);

    const promptFile = path.join(w.root, "agy-work.md");
    fs.writeFileSync(promptFile, `issue ${j.job().subject.issueId} host Taiz shop s.example\nGhi report vào {{REPORT_PATH}}\n`);
    const agyRes = cli(w, [
      "dispatch",
      "--job",
      j.dir,
      "--worker",
      "terminal-agy-1",
      "--prompt",
      promptFile,
      "--kind",
      "work",
      "--cli",
      "agy",
      "--tier",
      "mechanical",
    ]);
    assert.equal(agyRes.code, 0, agyRes.stderr);
    assert.equal(agyRes.last.cli, "agy");
    assert.equal(agyRes.last.ompConfigPath, undefined);
    assert.ok(agyRes.last.launcherPath?.endsWith("/launch-r1.ps1"));
    assert.equal(fs.existsSync(path.join(j.dir, "omp-mcp-r1.yml")), false);
  });

  test("fresh OMP dispatch with only antifan-browser emits no --config overlay", () => {
    const ompDir = makeCaseDir("clean-omp");
    const configFile = path.join(ompDir, "config.yml");
    fs.writeFileSync(configFile, "disabledExtensions: []\n");
    fs.writeFileSync(
      path.join(ompDir, "mcp.json"),
      JSON.stringify({ mcpServers: { "antifan-browser": { type: "stdio", command: "node" } } }),
    );
    const w = world({ OMP_CONFIG_FILE: configFile });
    const j = initJob(w, "diet-clean");
    const r = dispatch(w, j, "terminal-7", "work", "", ["--tier", "mechanical"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.last.ompConfigPath, undefined);
    assert.equal(r.last.disabledMcpServers, undefined);
    assert.equal(
      r.last.input,
      `omp --model anthropic/claude-haiku-5-5 --thinking low "@${r.last.promptPath}"\r`,
    );
    assert.equal(fs.existsSync(path.join(j.dir, "omp-mcp-r1.yml")), false);
  });
});
