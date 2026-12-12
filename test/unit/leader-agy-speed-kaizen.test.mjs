// leader-agy-speed-kaizen.test.mjs - verifies Agy speed kaizen features:
// 1. Auto pre-trust `trustedWorkspaces` via AGY_SETTINGS_PATH
// 2. Fresh launcher `.ps1` (UTF-8 BOM, Vietnamese & single-quote safe, PS 5.1 AST valid, single-line input)
// 3. `cli: "agy"` marking in leader-terminals.json
// 4. Model tier mapping for `--cli agy`
// 5. `antifan-leader-guard-agy.mjs` fast-path allow + preserved Leader guard & Stop hook

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, test } from "node:test";

import { ensureAgyTrustedWorkspace } from "../../scripts/leader/leader-job.mjs";
import { AGY_DEFAULT_CATALOG, resolveAgyChoice } from "../../scripts/leader/worker-catalog.mjs";
import { CLI, cleanup, initJob, world } from "./leader-job-cli-helpers.mjs";

const AGY_GUARD_HOOK = "C:/Users/Admin/.gemini/config/hooks/antifan-leader-guard-agy.mjs";
const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), "agy-speed-kaizen-"));

after(() => {
  cleanup();
  fs.rmSync(TEMP, { recursive: true, force: true });
});

function raw(w, args) {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env: w.env });
  const lines = r.stdout.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l));
  return { code: r.status, last: lines.at(-1), stdout: r.stdout, stderr: r.stderr };
}

describe("ensureAgyTrustedWorkspace & dispatch --cli agy", () => {
  test("adds normalized Windows cwd without duplicates and preserves existing settings fields", () => {
    const settingsPath = path.join(TEMP, "settings-1.json");
    const projectDir = path.join(TEMP, "shop-project", "Haravan");
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        agentMode: "accept-edits",
        model: "Orchestrator (Neon)",
        trustedWorkspaces: ["E:\\Work\\apps\\AntiFan", projectDir.replace(/\\/g, "/").toUpperCase() + "\\"],
      }, null, 2),
      "utf8",
    );

    const r1 = ensureAgyTrustedWorkspace(projectDir, { AGY_SETTINGS_PATH: settingsPath });
    assert.equal(r1.ok, true);
    assert.deepEqual(r1.added, [], "case/slash-insensitive duplicate must not be re-added");

    const projectDir2 = path.join(TEMP, "shop-project-2", "Tiếng Việt 'Test'");
    fs.mkdirSync(projectDir2, { recursive: true });
    const r2 = ensureAgyTrustedWorkspace(`${projectDir2.replace(/\\/g, "/")}/`, { AGY_SETTINGS_PATH: settingsPath });
    assert.equal(r2.ok, true);
    assert.equal(r2.added.length, 1);
    assert.equal(r2.added[0], path.win32.resolve(projectDir2));

    const saved = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
    assert.equal(saved.agentMode, "accept-edits");
    assert.equal(saved.model, "Orchestrator (Neon)");
    assert.equal(saved.trustedWorkspaces.length, 3);
    assert.equal(saved.trustedWorkspaces[0], "E:\\Work\\apps\\AntiFan");
    assert.equal(saved.trustedWorkspaces[2], path.win32.resolve(projectDir2));
  });

  test("does not overwrite malformed settings JSON", () => {
    const broken = path.join(TEMP, "broken-settings.json");
    fs.writeFileSync(broken, "{not valid json", "utf8");
    const res = ensureAgyTrustedWorkspace(TEMP, { AGY_SETTINGS_PATH: broken });
    assert.equal(res.ok, false);
    assert.match(res.error, /cannot read/);
    assert.equal(fs.readFileSync(broken, "utf8"), "{not valid json");
  });

  test("fresh --cli agy --cwd writes valid UTF-8 BOM .ps1 launcher, pre-trusts cwd, and marks cli:agy in registry", () => {
    const w = world();
    const projectDir = path.join(w.root, "Dự án 'Mẫu'");
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(
      path.join(w.config, "leader-terminals.json"),
      JSON.stringify({ schema: 1, leaders: ["terminal-1"], workers: { "terminal-agy-10": { leaderId: "terminal-1", title: "agy" } } }),
    );
    const j = initJob(w, "agy-launch");
    const promptFile = path.join(w.root, "prompt-vi.md");
    fs.writeFileSync(promptFile, `issue ${j.job().subject.issueId} host Taiz shop s.example\nGhi report vào {{REPORT_PATH}}\n`);

    const d = raw(w, [
      "dispatch",
      "--job", j.dir,
      "--worker", "terminal-agy-10",
      "--prompt", promptFile,
      "--cli", "agy",
      "--tier", "mechanical",
      "--cwd", projectDir,
    ]);
    assert.equal(d.code, 0, d.stderr);
    assert.ok(d.last.launcherPath.endsWith("/launch-r1.ps1"));
    assert.equal(d.last.input, `& "${d.last.launcherPath}"\r`);
    assert.ok(!d.last.input.slice(0, -1).includes("\n"), "input must be single-line");
    assert.ok(d.last.input.length < 200, "input must stay short");

    // Verify UTF-8 BOM and PowerShell 5.1 AST parse with zero syntax errors.
    const rawBytes = fs.readFileSync(d.last.launcherPath);
    assert.deepEqual([...rawBytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
    const psCheck = spawnSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-Command",
        `$e=$null; $t=$null; [void][System.Management.Automation.Language.Parser]::ParseFile('${d.last.launcherPath.replace(/'/g, "''")}', [ref]$t, [ref]$e); if ($e.Count -gt 0) { $e | ForEach-Object { Write-Error $_.Message }; exit 1 }`,
      ],
      { encoding: "utf8" },
    );
    assert.equal(psCheck.status, 0, psCheck.stderr);

    const agySettings = JSON.parse(fs.readFileSync(w.env.AGY_SETTINGS_PATH, "utf8"));
    assert.ok(agySettings.trustedWorkspaces.includes(path.win32.resolve(projectDir)));

    const reg = JSON.parse(fs.readFileSync(path.join(w.config, "leader-terminals.json"), "utf8"));
    assert.equal(reg.workers["terminal-agy-10"].cli, "agy");
  });
});

describe("Agy tier mapping and catalog", () => {
  test("maps mechanical/standard/deep to the fast hydrogen and deep neon families and preserves explicit orchestrator model", () => {
    assert.equal(AGY_DEFAULT_CATALOG.tiers.mechanical.model, "gemini-4-hydrogen-medium");
    assert.equal(AGY_DEFAULT_CATALOG.tiers.standard.model, "gemini-4-hydrogen-high");
    assert.equal(AGY_DEFAULT_CATALOG.tiers.deep.model, "gemini-4-neon-high");
    assert.equal(resolveAgyChoice({ kind: "work", model: "gemini-pro-orchestrator-neon" }).choice.cost, "included");
  });
});

describe("antifan-leader-guard-agy fast-path", () => {
  function runGuard(payload, env) {
    const r = spawnSync(process.execPath, [AGY_GUARD_HOOK], { input: JSON.stringify(payload), encoding: "utf8", env });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout.trim());
  }

  test("allows unguarded MCP tools for Leader and still blocks Leader theme edits", () => {
    const dataRoot = path.join(TEMP, "guard-data");
    const configDir = path.join(dataRoot, "config");
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, "leader-terminals.json"), JSON.stringify({ schema: 1, leaders: ["terminal-lead"], workers: {} }));
    const env = { ...process.env, ANTIFAN_DATA_ROOT: dataRoot, ANTIFAN_CONFIG_DIR: configDir, ANTIFAN_TERMINAL_SESSION_ID: "terminal-lead" };

    const mcpAllow = runGuard({
      hookEventName: "PreToolUse",
      conversationId: "conv-fast-1",
      toolCall: { name: "call_mcp_tool", args: { ServerName: "antifan", ToolName: "anti_browser_tabs_list", Arguments: {} } },
    }, env);
    assert.deepEqual(mcpAllow, { decision: "allow" });

    const sheetDeny = runGuard({
      hookEventName: "PreToolUse",
      conversationId: "conv-fast-1",
      toolCall: { name: "call_mcp_tool", args: { ServerName: "antifan", ToolName: "anti_sheet_write_cell", Arguments: {} } },
    }, env);
    assert.equal(sheetDeny.decision, "deny");
    assert.match(sheetDeny.reason, /REFUSED_LEADER_SHEET_WRITE/);
  });
});
