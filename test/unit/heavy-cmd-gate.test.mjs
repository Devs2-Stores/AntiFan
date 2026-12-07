// heavy-cmd-gate.test.mjs - unit, bundled ESM hook, stale-lock, and multi-process concurrency tests
// for src/omp-hooks/heavy-cmd-gate.ts wired through src/omp-hooks/spawn-ram-gate.ts.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const INSTALLER = path.join(REPO, "scripts", "install-omp-hooks.mjs");
const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), "heavy-cmd-gate-"));

after(() => {
  fs.rmSync(TEMP, { recursive: true, force: true });
});

async function loadBundledHook() {
  const agentDir = fs.mkdtempSync(path.join(TEMP, "agent-"));
  const run = spawnSync(process.execPath, [INSTALLER, "--install", "--hook", "spawn-ram-gate"], {
    encoding: "utf8",
    cwd: REPO,
    env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
  });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const installedPath = path.join(agentDir, "hooks", "pre", "antifan-spawn-ram-gate.js");
  assert.ok(fs.existsSync(installedPath), "bundled hook file must exist");
  const mod = await import(`${pathToFileURL(installedPath).href}?t=${Date.now()}-${Math.random()}`);
  return { mod, installedPath, agentDir };
}

function makeFakePi() {
  const handlers = new Map();
  const pi = {
    on(event, fn) {
      handlers.set(event, fn);
    },
  };
  return { pi, handlers };
}

function makeCtx(sessionId) {
  return {
    sessionManager: {
      getSessionId: () => sessionId,
    },
  };
}

describe("OMP pre-hook: heavy-cmd-gate beside spawn-ram-gate", () => {
  test("classifier detects heavy tsc and test commands while ignoring light diagnostics and text searches", async () => {
    const { mod } = await loadBundledHook();

    const heavyCases = [
      ["tsc -p ./", "tsc"],
      ["npx tsc -p ./ --noEmit", "tsc"],
      ["./node_modules/.bin/tsc --noEmit", "tsc"],
      ["node scripts/tsc-gate.mjs -p ./", "tsc"],
      ["node scripts/leader/tsc-slot.mjs --slots 2 -- tsc -p ./", "tsc"],
      ["npm run typecheck", "tsc"],
      ["npm run compile", "tsc"],
      ["npm test", "test"],
      ["npm run verify", "test"],
      ["npm run test:fast", "test"],
      ["node --test test/unit/heavy-cmd-gate.test.mjs", "test"],
      ["node scripts/run-test-pipeline.mjs test:fast", "test"],
      ["node scripts/verify-changed.mjs", "test"],
      ["npx vitest run", "test"],
      ["npx playwright test", "test"],
      ["pytest", "test"],
      ["cd sub && npx tsc -p ./", "tsc"],
      ['cd "E:\\Work\\apps\\AntiFan\\" && npx tsc -p ./', "tsc"],
      ["cd E:\\Work\\apps\\AntiFan\\; npx tsc -p ./", "tsc"],
      ["npm --prefix packages/super-core test", "test"],
      ["pnpm -C packages/foo test", "test"],
      ['powershell -Command "npx tsc -p ./"', "tsc"],
      ["powershell -File scripts/verify-in-worktree.ps1 -Ref HEAD", "test"],
    ];

    for (const [cmd, expectedKind] of heavyCases) {
      const hit = mod.classifyHeavyCommand(cmd);
      assert.ok(hit, `expected heavy match for: ${cmd}`);
      assert.equal(hit.kind, expectedKind, `expected kind=${expectedKind} for: ${cmd}`);
    }

    const lightCases = [
      "tsc --version",
      "tsc -v",
      "tsc --help",
      "npx tsc --version",
      "tsc --showConfig",
      "echo tsc",
      'echo "npx tsc -p ./"',
      "rg tsc src/",
      'rg "npm test" .',
      "grep -n tsc package.json",
      "Select-String -Pattern tsc package.json",
      'git commit -m "fix tsc and npm test"',
      "git log --grep=tsc",
      "cat scripts/tsc-gate.mjs",
      "node -e \"console.log('tsc -p ./')\"",
      "node scripts/verify-changed.mjs --plan",
      "node scripts/leader/tsc-slot.mjs --status",
      "npm run hooks:check",
      "npm --prefix packages/super-core run hooks:check",
      "pnpm -C packages/foo test --help",
      'echo "quoted \\"npx tsc -p ./\\" text"',
      'find . -name "*.ts" -exec echo tsc \\;',
      "npm run audit",
      "powershell -File scripts/verify-in-worktree.ps1 -Cleanup",
    ];

    for (const cmd of lightCases) {
      const hit = mod.classifyHeavyCommand(cmd);
      assert.equal(hit, null, `expected light command (null) for: ${cmd}`);
    }

    assert.ok(mod.classifyHeavyEval("js", 'require("child_process").execSync("npx tsc -p ./")'));
    assert.equal(mod.classifyHeavyEval("js", 'console.log("npx tsc -p ./")'), null);
  });

  test("hook enforces <=2 heavy slots, keeps spawn-ram-gate intact, passes light commands, and releases on tool_result/session_shutdown", async () => {
    const { mod } = await loadBundledHook();
    const { pi, handlers } = makeFakePi();
    mod.default(pi);

    assert.equal(typeof handlers.get("tool_call"), "function");
    assert.equal(typeof handlers.get("tool_result"), "function");
    assert.equal(typeof handlers.get("before_agent_start"), "function");
    assert.equal(typeof handlers.get("turn_end"), "function");
    assert.equal(typeof handlers.get("agent_end"), "function");
    assert.equal(typeof handlers.get("session_shutdown"), "function");

    const slotDir = fs.mkdtempSync(path.join(TEMP, "hook-slots-"));
    const dataRoot = fs.mkdtempSync(path.join(TEMP, "hook-data-"));
    const prevEnv = {
      ANTIFAN_HEAVY_CMD_DIR: process.env.ANTIFAN_HEAVY_CMD_DIR,
      ANTIFAN_HEAVY_CMD_SLOTS: process.env.ANTIFAN_HEAVY_CMD_SLOTS,
      ANTIFAN_HEAVY_CMD_WAIT_MS: process.env.ANTIFAN_HEAVY_CMD_WAIT_MS,
      ANTIFAN_DATA_ROOT: process.env.ANTIFAN_DATA_ROOT,
      ANTIFAN_SPAWN_PROBE_TEST_OVERRIDE: process.env.ANTIFAN_SPAWN_PROBE_TEST_OVERRIDE,
    };

    process.env.ANTIFAN_HEAVY_CMD_DIR = slotDir;
    process.env.ANTIFAN_HEAVY_CMD_SLOTS = "2";
    process.env.ANTIFAN_HEAVY_CMD_WAIT_MS = "0";
    process.env.ANTIFAN_DATA_ROOT = dataRoot;
    process.env.ANTIFAN_SPAWN_PROBE_TEST_OVERRIDE = JSON.stringify({ freeMb: 1200, totalMb: 16384, cpuPct: 10, lagMs: 1 });

    const onToolCall = handlers.get("tool_call");
    const onToolResult = handlers.get("tool_result");
    const onShutdown = handlers.get("session_shutdown");

    try {
      // spawn-ram-gate still runs first for subagent spawns.
      const subagentBlocked = await onToolCall({ toolName: "task" }, makeCtx("sess-sub"));
      assert.ok(subagentBlocked && subagentBlocked.block === true);
      assert.match(subagentBlocked.reason, /REFUSED_SPAWN_RAM_PRESSURE/);

      // 2 heavy commands occupy slot-0 and slot-1.
      const r1 = await onToolCall(
        { toolName: "bash", toolCallId: "call-1", input: { command: "npx tsc -p ./" } },
        makeCtx("sess-1"),
      );
      assert.equal(r1, undefined);

      const r2 = await onToolCall(
        { toolName: "bash", toolCallId: "call-2", input: { command: "npm test" } },
        makeCtx("sess-2"),
      );
      assert.equal(r2, undefined);
      assert.deepEqual(fs.readdirSync(slotDir).sort(), ["slot-0.lock", "slot-1.lock"]);

      // 3rd heavy command is blocked while 2 slots are busy.
      const r3 = await onToolCall(
        { toolName: "bash", toolCallId: "call-3", input: { command: "node --test test/unit/a.test.mjs" } },
        makeCtx("sess-3"),
      );
      assert.ok(r3 && r3.block === true);
      assert.match(r3.reason, /REFUSED_HEAVY_CMD_CONCURRENCY/);

      // Light commands pass even while 2/2 heavy slots are occupied.
      for (const lightCmd of ["tsc --version", "echo tsc", "rg tsc src/"]) {
        const rl = await onToolCall(
          { toolName: "bash", toolCallId: `light-${lightCmd}`, input: { command: lightCmd } },
          makeCtx("sess-light"),
        );
        assert.equal(rl, undefined, `light command must pass: ${lightCmd}`);
      }

      // Release slot-0 via tool_result -> 3rd heavy command now succeeds.
      onToolResult({ toolName: "bash", toolCallId: "call-1" }, makeCtx("sess-1"));
      const r3Retry = await onToolCall(
        { toolName: "bash", toolCallId: "call-3", input: { command: "node --test test/unit/a.test.mjs" } },
        makeCtx("sess-3"),
      );
      assert.equal(r3Retry, undefined);

      // Shutdown releases remaining slots for sess-2 and sess-3.
      onShutdown({}, makeCtx("sess-2"));
      onShutdown({}, makeCtx("sess-3"));
      assert.deepEqual(fs.readdirSync(slotDir), []);
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  test("turn_end and agent_end release leaked slots of the finished session without touching other sessions", async () => {
    const { mod } = await loadBundledHook();
    const { pi, handlers } = makeFakePi();
    mod.default(pi);

    const slotDir = fs.mkdtempSync(path.join(TEMP, "turn-end-slots-"));
    const prevDir = process.env.ANTIFAN_HEAVY_CMD_DIR;
    const prevSlots = process.env.ANTIFAN_HEAVY_CMD_SLOTS;
    const prevWait = process.env.ANTIFAN_HEAVY_CMD_WAIT_MS;
    process.env.ANTIFAN_HEAVY_CMD_DIR = slotDir;
    process.env.ANTIFAN_HEAVY_CMD_SLOTS = "2";
    process.env.ANTIFAN_HEAVY_CMD_WAIT_MS = "0";

    const onToolCall = handlers.get("tool_call");
    const onTurnEnd = handlers.get("turn_end");
    const onAgentEnd = handlers.get("agent_end");
    const onShutdown = handlers.get("session_shutdown");

    try {
      // sess-leaked acquires slot-0 via tool_call, then never emits tool_result (e.g. blocked by OMP tool policy).
      assert.equal(await onToolCall({ toolName: "bash", toolCallId: "leaked-1", input: { command: "npm test" } }, makeCtx("sess-leaked")), undefined);
      // sess-other holds slot-1 concurrently.
      assert.equal(await onToolCall({ toolName: "bash", toolCallId: "other-1", input: { command: "npx tsc -p ./" } }, makeCtx("sess-other")), undefined);
      assert.deepEqual(fs.readdirSync(slotDir).sort(), ["slot-0.lock", "slot-1.lock"]);

      // turn_end on sess-leaked frees slot-0 while keeping sess-other's slot-1 intact.
      onTurnEnd({}, makeCtx("sess-leaked"));
      assert.deepEqual(fs.readdirSync(slotDir).sort(), ["slot-1.lock"]);

      // A new heavy call now acquires the freed slot-0 immediately.
      assert.equal(await onToolCall({ toolName: "bash", toolCallId: "fresh-1", input: { command: "pytest" } }, makeCtx("sess-fresh")), undefined);
      assert.deepEqual(fs.readdirSync(slotDir).sort(), ["slot-0.lock", "slot-1.lock"]);

      // agent_end on sess-fresh frees slot-0 without disturbing sess-other's slot-1.
      onAgentEnd({}, makeCtx("sess-fresh"));
      assert.deepEqual(fs.readdirSync(slotDir).sort(), ["slot-1.lock"]);

      onShutdown({}, makeCtx("sess-other"));
      assert.deepEqual(fs.readdirSync(slotDir), []);
    } finally {
      if (prevDir === undefined) delete process.env.ANTIFAN_HEAVY_CMD_DIR;
      else process.env.ANTIFAN_HEAVY_CMD_DIR = prevDir;
      if (prevSlots === undefined) delete process.env.ANTIFAN_HEAVY_CMD_SLOTS;
      else process.env.ANTIFAN_HEAVY_CMD_SLOTS = prevSlots;
      if (prevWait === undefined) delete process.env.ANTIFAN_HEAVY_CMD_WAIT_MS;
      else process.env.ANTIFAN_HEAVY_CMD_WAIT_MS = prevWait;
    }
  });

  test("reclaims dead-pid and TTL-expired stale locks, and never unlinks a re-acquired token", async () => {
    const { mod } = await loadBundledHook();
    const slotDir = fs.mkdtempSync(path.join(TEMP, "stale-slots-"));
    fs.writeFileSync(
      path.join(slotDir, "slot-0.lock"),
      JSON.stringify({ pid: 2 ** 22 + 99999, startedAt: new Date().toISOString(), startedAtMs: Date.now(), token: "dead-1" }),
    );
    fs.writeFileSync(
      path.join(slotDir, "slot-1.lock"),
      JSON.stringify({ pid: process.pid, startedAt: new Date(Date.now() - 120_000).toISOString(), startedAtMs: Date.now() - 120_000, token: "expired-2" }),
    );
    const oldTime = new Date(Date.now() - 120_000);
    fs.utimesSync(path.join(slotDir, "slot-1.lock"), oldTime, oldTime);

    const l0 = mod.tryAcquireHeavySlot({ slotDir, maxSlots: 2, staleTtlMs: 30_000, cmd: "tsc -p ./", kind: "tsc" });
    const l1 = mod.tryAcquireHeavySlot({ slotDir, maxSlots: 2, staleTtlMs: 30_000, cmd: "npm test", kind: "test" });
    assert.ok(l0 && l0.slotIndex === 0);
    assert.ok(l1 && l1.slotIndex === 1);

    // A stale lease with a different token cannot unlink l0's live lock file.
    const wrongRelease = mod.releaseHeavySlot({ ...l0, token: "wrong-token" });
    assert.equal(wrongRelease, false);
    assert.equal(fs.existsSync(l0.file), true);

    // A 0-byte mid-write lock file created after reclaim must never be unlinked by an old lease.
    const zeroByteFile = path.join(slotDir, "slot-0-zero.lock");
    fs.writeFileSync(zeroByteFile, "");
    const zeroRelease = mod.releaseHeavySlot({ ...l0, file: zeroByteFile });
    assert.equal(zeroRelease, false);
    assert.equal(fs.existsSync(zeroByteFile), true);
    fs.unlinkSync(zeroByteFile);

    assert.equal(mod.releaseHeavySlot(l0), true);
    assert.equal(mod.releaseHeavySlot(l1), true);
    assert.deepEqual(fs.readdirSync(slotDir), []);
  });

  test("5 real concurrent processes: fail-fast admits exactly 2 and gates 3", async () => {
    const { installedPath } = await loadBundledHook();
    const slotDir = fs.mkdtempSync(path.join(TEMP, "mp-failfast-"));
    const workerScript = path.join(TEMP, "mp-failfast-worker.mjs");
    fs.writeFileSync(
      workerScript,
      [
        `import { pathToFileURL } from "node:url";`,
        `const mod = await import(pathToFileURL(process.env.BUNDLE_PATH).href);`,
        `const registry = mod.createHeavySlotRegistry();`,
        `const ctx = { sessionManager: { getSessionId: () => "mp-" + process.env.IDX } };`,
        `const res = await mod.evaluateHeavyCommandGate({ toolName: "bash", toolCallId: "c1", input: { command: "npx tsc -p ./" } }, { ctx, registry, slotDir: process.env.SLOT_DIR, maxSlots: 2, waitMs: 0 });`,
        `if (res && res.block) { process.stdout.write("BLOCKED " + process.env.IDX + "\\n"); process.exit(2); }`,
        `process.stdout.write("ALLOWED " + process.env.IDX + "\\n");`,
        `await new Promise((r) => setTimeout(r, 700));`,
        `mod.releaseHeavyCommandForEvent({ toolName: "bash", toolCallId: "c1" }, ctx, registry);`,
      ].join("\n"),
    );

    const children = Array.from({ length: 5 }, (_, idx) =>
      new Promise((resolve) => {
        const c = spawn(process.execPath, [workerScript], {
          env: { ...process.env, BUNDLE_PATH: installedPath, SLOT_DIR: slotDir, IDX: String(idx) },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        c.stdout.on("data", (d) => { stdout += d; });
        c.stderr.on("data", (d) => { stderr += d; });
        c.on("close", (code) => resolve({ idx, code, stdout: stdout.trim(), stderr: stderr.trim() }));
      }),
    );

    const results = await Promise.all(children);
    const allowed = results.filter((r) => r.code === 0);
    const blocked = results.filter((r) => r.code === 2);
    assert.equal(allowed.length, 2, JSON.stringify(results));
    assert.equal(blocked.length, 3, JSON.stringify(results));
    assert.deepEqual(fs.readdirSync(slotDir), []);

    // After the 2 holders exit, a fresh invocation acquires immediately.
    const { mod } = await loadBundledHook();
    const afterLease = mod.tryAcquireHeavySlot({ slotDir, maxSlots: 2, cmd: "tsc -p ./", kind: "tsc" });
    assert.ok(afterLease);
    assert.equal(mod.releaseHeavySlot(afterLease), true);
  });

  test("5 real concurrent processes with bounded wait never exceed 2 active at once (peakConcurrent === 2)", async () => {
    const { installedPath } = await loadBundledHook();
    const slotDir = fs.mkdtempSync(path.join(TEMP, "mp-wait-"));
    const traceFile = path.join(TEMP, "mp-wait-trace.log");
    const workerScript = path.join(TEMP, "mp-wait-worker.mjs");
    fs.writeFileSync(
      workerScript,
      [
        `import * as fs from "node:fs";`,
        `import { pathToFileURL } from "node:url";`,
        `const mod = await import(pathToFileURL(process.env.BUNDLE_PATH).href);`,
        `const registry = mod.createHeavySlotRegistry();`,
        `const ctx = { sessionManager: { getSessionId: () => "mpw-" + process.env.IDX } };`,
        `const res = await mod.evaluateHeavyCommandGate({ toolName: "bash", toolCallId: "c1", input: { command: "npx tsc -p ./" } }, { ctx, registry, slotDir: process.env.SLOT_DIR, maxSlots: 2, waitMs: 20000, pollMs: 50 });`,
        `if (res && res.block) { process.stderr.write(res.reason + "\\n"); process.exit(2); }`,
        `fs.appendFileSync(process.env.TRACE_FILE, "S " + process.env.IDX + " " + Date.now() + "\\n");`,
        `await new Promise((r) => setTimeout(r, 350));`,
        `fs.appendFileSync(process.env.TRACE_FILE, "E " + process.env.IDX + " " + Date.now() + "\\n");`,
        `mod.releaseHeavyCommandForEvent({ toolName: "bash", toolCallId: "c1" }, ctx, registry);`,
      ].join("\n"),
    );

    const children = Array.from({ length: 5 }, (_, idx) =>
      new Promise((resolve) => {
        const c = spawn(process.execPath, [workerScript], {
          env: {
            ...process.env,
            BUNDLE_PATH: installedPath,
            SLOT_DIR: slotDir,
            TRACE_FILE: traceFile,
            IDX: String(idx),
          },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stderr = "";
        c.stderr.on("data", (d) => { stderr += d; });
        c.on("close", (code) => resolve({ idx, code, stderr }));
      }),
    );

    const results = await Promise.all(children);
    for (const r of results) {
      assert.equal(r.code, 0, `worker ${r.idx} failed: ${r.stderr}`);
    }

    const lines = fs.readFileSync(traceFile, "utf8").trim().split(/\r?\n/);
    assert.equal(lines.length, 10);
    let active = 0;
    let peak = 0;
    for (const line of lines) {
      const kind = line.split(" ")[0];
      if (kind === "S") {
        active += 1;
        if (active > peak) peak = active;
      } else if (kind === "E") {
        active -= 1;
      }
      assert.ok(active >= 0 && active <= 2, `active concurrency out of bounds: ${active}`);
    }
    assert.equal(active, 0);
    assert.equal(peak, 2);
    assert.deepEqual(fs.readdirSync(slotDir), []);
  });
});
