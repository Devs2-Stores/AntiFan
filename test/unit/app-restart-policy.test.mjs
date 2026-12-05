// app-restart-policy.test.mjs - behavioral tests for AntiFan app restart/kill guard policy
//
// Verifies:
// 1. Corpus replay (test/fixtures/app-restart-policy/shapes.json) via planAppRestartToolCall
// 2. readProtectedAntifanPids reading bridge.json, bridge-dev.json, daemon.json, daemon-handshake.json (liveness-filtered, fail-open)
// 3. Integration at the edit-guard tool_call gate (both with and without ANTIFAN_* env) + audit log row
// 4. Integration at the leader-guard planLeaderToolCall + leaderGuardHook tool_call gate
// 5. Real esbuild bundle output via scripts/install-omp-hooks.mjs into an isolated temp PI_CODING_AGENT_DIR

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SRC = path.join(REPO, "src", "omp-hooks");
const INSTALLER = path.join(REPO, "scripts", "install-omp-hooks.mjs");
const CORPUS = JSON.parse(fs.readFileSync(path.join(REPO, "test", "fixtures", "app-restart-policy", "shapes.json"), "utf8"));

const UNIT = [
  "edit-mode",
  "theme-paths",
  "edit-guard-policy",
  "theme-push-policy",
  "theme-push-approval",
  "theme-draft-probe",
  "app-restart-policy",
  "run-state",
  "edit-guard",
  "leader-guard",
];
const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), "app-restart-policy-"));
const SPECIFIER_RE = new RegExp(`from "\\./(${UNIT.join("|")})"`, "g");
for (const name of UNIT) {
  const source = fs.readFileSync(path.join(SRC, `${name}.ts`), "utf8").replace(SPECIFIER_RE, 'from "./$1.mts"');
  fs.writeFileSync(path.join(TEMP, `${name}.mts`), source, "utf8");
}

const load = (name) => import(pathToFileURL(path.join(TEMP, `${name}.mts`)).href);
const restartPolicy = await load("app-restart-policy");
const { default: editGuardHook } = await load("edit-guard");
const { default: leaderGuardHook, planLeaderToolCall } = await load("leader-guard");

const createdDirs = [TEMP];
after(() => {
  for (const dir of createdDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  createdDirs.push(dir);
  return dir;
}

function makeFakePi() {
  const handlers = new Map();
  const warnings = [];
  const pi = {
    on: (event, fn) => {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(fn);
    },
    appendEntry: () => {},
    logger: {
      info: () => {},
      warn: (msg) => warnings.push(msg),
    },
  };
  const emit = async (event, payload, ctx) => {
    const out = [];
    for (const handler of handlers.get(event) ?? []) {
      out.push(await handler({ type: event, ...payload }, ctx));
    }
    return out.filter((item) => item !== undefined);
  };
  return { pi, warnings, emit };
}

function makeFakeWorld(pids = CORPUS.protectedPids) {
  const root = makeTempDir("app-restart-world-");
  const workspace = path.join(root, "workspace");
  const dataRoot = path.join(root, "data");
  const configDir = path.join(dataRoot, "config");
  const daemonDir = path.join(dataRoot, "daemon-host");
  const jobsRoot = path.join(root, "jobs");
  fs.mkdirSync(path.join(workspace, ".antifan"), { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(daemonDir, { recursive: true });
  fs.mkdirSync(jobsRoot, { recursive: true });

  // Use a real alive PID in integration tests when testing live file discovery;
  // for corpus replay we also support overriding PIDs to match process.pid or fixtures.
  if (pids.mainPids.length > 0) {
    fs.writeFileSync(path.join(configDir, "bridge-dev.json"), JSON.stringify({ pid: pids.mainPids[0], port: 20130 }));
  }
  if (pids.daemonPids.length > 0) {
    fs.writeFileSync(path.join(daemonDir, "daemon.json"), JSON.stringify({ pid: pids.daemonPids[0], port: 49782 }));
  }
  fs.writeFileSync(path.join(configDir, "leader-terminals.json"), JSON.stringify({ schema: 1, leaders: ["terminal-lead"] }));
  return { root, workspace, dataRoot, configDir, daemonDir, jobsRoot };
}

async function withEnv(overrides, fn) {
  const prev = new Map();
  for (const [k, v] of Object.entries(overrides)) {
    prev.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of prev.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test("corpus has unique ids and substantial coverage on both block and pass sides", () => {
  const ids = CORPUS.entries.map((entry) => entry.id);
  assert.equal(new Set(ids).size, ids.length, "fixture ids must be unique");
  assert.ok(CORPUS.entries.filter((e) => e.expect === "block").length >= 30, "expected >= 30 block cases");
  assert.ok(CORPUS.entries.filter((e) => e.expect === "pass").length >= 20, "expected >= 20 pass cases");
});

for (const entry of CORPUS.entries) {
  test(`corpus (${entry.expect}): ${entry.id} — ${entry.note}`, () => {
    const plan = restartPolicy.planAppRestartToolCall(entry.tool, entry.input, CORPUS.protectedPids);
    const got = plan.decision === "block" ? "block" : "pass";
    assert.equal(got, entry.expect, `entry ${entry.id} returned ${got}: ${plan.reason}`);
    if (entry.expect === "block") {
      assert.equal(plan.code, "REFUSED_APP_RESTART");
      assert.ok(plan.reason.startsWith("REFUSED_APP_RESTART:"), plan.reason);
      assert.match(plan.reason, /NEEDS_INPUT/);
      assert.match(plan.reason, /chủ/);
    }
  });
}

test("readProtectedAntifanPids reads live main & daemon PIDs, skips dead/corrupt/missing files, never throws", () => {
  const w = makeTempDir("pids-read-");
  const dataRoot = path.join(w, "data");
  const configDir = path.join(dataRoot, "config");
  const daemonDir = path.join(dataRoot, "daemon-host");
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(daemonDir, { recursive: true });

  fs.writeFileSync(path.join(configDir, "bridge.json"), JSON.stringify({ pid: 101, token: "SECRET_SHOULD_NOT_MATTER" }));
  fs.writeFileSync(path.join(configDir, "bridge-dev.json"), JSON.stringify({ pid: 202 }));
  fs.writeFileSync(path.join(daemonDir, "daemon.json"), JSON.stringify({ pid: 303 }));
  fs.writeFileSync(path.join(daemonDir, "daemon-handshake.json"), JSON.stringify({ pid: 303 })); // duplicate PID

  const aliveSet = new Set([101, 303]);
  const res = restartPolicy.readProtectedAntifanPids(
    { ANTIFAN_DATA_ROOT: dataRoot, ANTIFAN_CONFIG_DIR: configDir },
    { checkAlive: (pid) => aliveSet.has(pid) },
  );
  assert.deepEqual(res, { mainPids: [101], daemonPids: [303] });

  // Corrupt / missing files fail open without throwing
  fs.writeFileSync(path.join(configDir, "bridge.json"), "{broken");
  fs.rmSync(path.join(configDir, "bridge-dev.json"), { force: true });
  fs.writeFileSync(path.join(daemonDir, "daemon.json"), JSON.stringify({ pid: -5 }));
  fs.writeFileSync(path.join(daemonDir, "daemon-handshake.json"), JSON.stringify({ pid: "not-a-num" }));
  const broken = restartPolicy.readProtectedAntifanPids(
    { ANTIFAN_DATA_ROOT: dataRoot, ANTIFAN_CONFIG_DIR: configDir },
    { checkAlive: () => true },
  );
  assert.deepEqual(broken, { mainPids: [], daemonPids: [] });
});

test("edit-guard tool_call blocks app restart/kill in every mode (including unset and missing ANTIFAN_* env) and writes audit row", async () => {
  // Spawn a real dummy sleep child just so its PID is guaranteed alive for `readProtectedAntifanPids` default checkAlive,
  // or use process.pid itself as the recorded PID (we never actually execute kill in this test).
  const liveFakeMainPid = process.pid;
  const world = makeFakeWorld({ mainPids: [liveFakeMainPid], daemonPids: [] });

  await withEnv(
    {
      ANTIFAN_DATA_ROOT: world.dataRoot,
      ANTIFAN_CONFIG_DIR: world.configDir,
      ANTIFAN_TERMINAL_SESSION_ID: undefined,
      ANTIFAN_EDIT_MODE: undefined,
    },
    async () => {
      const hook = makeFakePi();
      editGuardHook(hook.pi);
      const ctx = {
        cwd: world.workspace,
        sessionManager: { getSessionId: () => "sess-restart-eg", getBranch: () => [] },
      };
      await hook.emit("session_start", {}, ctx);
      await hook.emit("before_agent_start", { prompt: "check build" }, ctx);

      // Blocked cases at edit-guard tool_call door
      for (const [toolName, input] of [
        ["bash", { command: "electron.exe . --antifan-quit-request" }],
        ["bash", { command: "taskkill /F /IM electron.exe" }],
        ["bash", { command: `Stop-Process -Id ${liveFakeMainPid} -Force` }],
        ["eval", { language: "js", code: `process.kill(${liveFakeMainPid}, "SIGTERM")` }],
      ]) {
        const res = await hook.emit("tool_call", { toolName, input }, ctx);
        assert.equal(res[0]?.block, true, `${toolName} ${JSON.stringify(input)} must block`);
        assert.ok(res[0].reason.startsWith("REFUSED_APP_RESTART:"), res[0].reason);
      }

      // Allowed cases pass through cleanly
      for (const [toolName, input] of [
        ["bash", { command: "scripts/antifan-restart.ps1" }],
        ["bash", { command: "powershell -File scripts/antifan-restart.ps1 -DryRun" }],
        ["bash", { command: "scripts/antifan-restart.ps1 -ReportInFlightOnly" }],
        ["bash", { command: "Get-Process electron" }],
        ["bash", { command: `kill -0 ${liveFakeMainPid}` }],
        ["eval", { language: "js", code: `process.kill(${liveFakeMainPid}, 0)` }],
      ]) {
        const res = await hook.emit("tool_call", { toolName, input }, ctx);
        assert.deepEqual(res, [], `${toolName} ${JSON.stringify(input)} must pass`);
      }

      const logFile = path.join(world.workspace, ".antifan", "edit-guard", "sess-restart-eg.jsonl");
      assert.ok(fs.existsSync(logFile), "edit-guard audit log must exist");
      const rows = fs
        .readFileSync(logFile, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      const blockedRows = rows.filter((r) => r.decision === "block" && r.code === "REFUSED_APP_RESTART");
      assert.equal(blockedRows.length, 4, "all 4 blocked calls recorded in edit-guard audit log");
    },
  );
});

test("leader-guard planLeaderToolCall and leaderGuardHook refuse app restart/kill on Leader terminal", async () => {
  const liveFakeMainPid = process.pid;
  const world = makeFakeWorld({ mainPids: [liveFakeMainPid], daemonPids: [] });
  const env = {
    ANTIFAN_DATA_ROOT: world.dataRoot,
    ANTIFAN_CONFIG_DIR: world.configDir,
    ANTIFAN_TERMINAL_SESSION_ID: "terminal-lead",
    LEADER_JOBS_ROOT: world.jobsRoot,
  };

  // Pure planLeaderToolCall checks: controlled restart script passes, while direct quit/kill still blocks
  assert.equal(
    planLeaderToolCall({ toolName: "bash", input: { command: "scripts/antifan-restart.ps1 -Force" }, cwd: world.workspace }, env),
    null,
  );

  const b2 = planLeaderToolCall({ toolName: "bash", input: { command: `Stop-Process ${liveFakeMainPid}` }, cwd: world.workspace }, env);
  assert.equal(b2?.code, "REFUSED_APP_RESTART");

  const b3 = planLeaderToolCall({ toolName: "eval", input: { code: "Bun.spawnSync(['electron.exe', '.', '--antifan-force-quit-request'])" }, cwd: world.workspace }, env);
  assert.equal(b3?.code, "REFUSED_APP_RESTART");

  assert.equal(
    planLeaderToolCall({ toolName: "bash", input: { command: "scripts/antifan-restart.ps1 -DryRun" }, cwd: world.workspace }, env),
    null,
  );
  assert.equal(
    planLeaderToolCall({ toolName: "bash", input: { command: "Get-Process electron" }, cwd: world.workspace }, env),
    null,
  );

  // Full hook wiring check
  await withEnv(env, async () => {
    const hook = makeFakePi();
    leaderGuardHook(hook.pi);
    const ctx = { cwd: world.workspace, hasUI: true };
    const refused = await hook.emit("tool_call", { toolName: "bash", input: { command: "taskkill /F /IM electron.exe" } }, ctx);
    assert.equal(refused[0]?.block, true);
    assert.ok(refused[0].reason.startsWith("REFUSED_APP_RESTART:"));

    const allowed = await hook.emit("tool_call", { toolName: "bash", input: { command: "Get-Process electron" } }, ctx);
    assert.deepEqual(allowed, []);
  });
});

test("install-omp-hooks bundles app-restart-policy into antifan-edit-guard.js and antifan-leader-guard.js", () => {
  const agentDir = makeTempDir("omp-agent-restart-");
  fs.mkdirSync(path.join(agentDir, "hooks", "pre"), { recursive: true });
  fs.mkdirSync(path.join(agentDir, "hooks", "post"), { recursive: true });

  const installRes = spawnSync(process.execPath, [INSTALLER, "--install"], {
    encoding: "utf8",
    env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
  });
  assert.equal(installRes.status, 0, installRes.stderr);

  for (const fileName of ["antifan-edit-guard.js", "antifan-leader-guard.js"]) {
    const installedPath = path.join(agentDir, "hooks", "pre", fileName);
    assert.ok(fs.existsSync(installedPath), `${fileName} must exist`);
    const body = fs.readFileSync(installedPath, "utf8");
    assert.ok(body.includes("REFUSED_APP_RESTART"), `${fileName} bundle must include REFUSED_APP_RESTART`);
    assert.ok(/export\s*\{[^}]*as default/.test(body), `${fileName} must stay a valid ESM default export`);
  }

  const manifest = JSON.parse(fs.readFileSync(path.join(agentDir, "hooks", ".antifan-hooks.json"), "utf8"));
  const editRow = manifest.hooks.find((h) => h.id === "edit-guard");
  const leaderRow = manifest.hooks.find((h) => h.id === "leader-guard");
  assert.ok(editRow?.inputs?.includes("src/omp-hooks/app-restart-policy.ts"), "edit-guard manifest tracks app-restart-policy.ts");
  assert.ok(leaderRow?.inputs?.includes("src/omp-hooks/app-restart-policy.ts"), "leader-guard manifest tracks app-restart-policy.ts");
});
