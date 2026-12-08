// orca-send-busy-gate.test.mjs - unit & integration tests for the busy-target gate
// on `orca orchestration send` across OMP, AGY, and theme-push-policy compatibility.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, beforeEach, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import * as agyHook from "../../src/agy-hooks/antifan-leader-guard-agy.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SRC = path.join(REPO, "src", "omp-hooks");
const AGY_HOOK_SCRIPT = path.join(REPO, "src", "agy-hooks", "antifan-leader-guard-agy.mjs");

// Copy OMP TypeScript modules into temp .mts files so Node 24 resolves extensionless relative imports.
const UNIT = ["orca-send-busy-policy", "orca-send-busy-gate", "theme-push-policy"];
const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), "orca-send-busy-gate-"));
const SPECIFIER_RE = new RegExp(`from "\\./(${UNIT.join("|")})"`, "g");
for (const name of UNIT) {
  const source = fs
    .readFileSync(path.join(SRC, `${name}.ts`), "utf8")
    .replace(SPECIFIER_RE, 'from "./$1.mts"');
  fs.writeFileSync(path.join(TEMP, `${name}.mts`), source, "utf8");
}

const ompPolicy = await import(pathToFileURL(path.join(TEMP, "orca-send-busy-policy.mts")).href);
const ompGateMod = await import(pathToFileURL(path.join(TEMP, "orca-send-busy-gate.mts")).href);
const themePolicy = await import(pathToFileURL(path.join(TEMP, "theme-push-policy.mts")).href);
const orcaSendBusyGateHook = ompGateMod.default;

const FIXED_NOW = Date.UTC(2026, 11, 8, 10, 30, 0);

let worldDir;
let logPath;

beforeEach(() => {
  worldDir = fs.mkdtempSync(path.join(TEMP, "world-"));
  logPath = path.join(worldDir, "runtime", "orca-send-busy-gate.jsonl");
});

after(() => {
  fs.rmSync(TEMP, { recursive: true, force: true });
});

function readLogRows(file = logPath) {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function makeRunner(handler) {
  const calls = [];
  const runOrca = (args, opts) => {
    calls.push(args);
    return handler(args, opts);
  };
  return { runOrca, calls };
}

function okJson(obj) {
  return { ok: true, stdout: JSON.stringify(obj), stderr: "", exitCode: 0 };
}

function failCli(error = "ETIMEDOUT", stderr = "command timed out") {
  return { ok: false, stdout: "", stderr, exitCode: null, error };
}

function evalBoth({ command, env = {}, now = FIXED_NOW, windowMs, runOrca, onWarn }) {
  const ompLog = path.join(worldDir, "omp.jsonl");
  const agyLog = path.join(worldDir, "agy.jsonl");
  const ompEnv = { ANTIFAN_SEND_BUSY_LOG_PATH: ompLog, ...env };
  const agyEnv = { ANTIFAN_SEND_BUSY_LOG_PATH: agyLog, ...env };

  const ompRes = ompPolicy.evaluateOrcaSendBusyGate({
    command,
    runtime: "omp",
    env: ompEnv,
    now,
    windowMs,
    runOrca,
    onWarn,
  });
  const agyReason = agyHook.evaluateOrcaSendBusyGateAgy(
    { toolName: "bash", input: { command } },
    { env: agyEnv, now, windowMs, runOrca, onWarn },
  );

  return {
    omp: ompRes,
    agyReason,
    ompLogs: readLogRows(ompLog),
    agyLogs: readLogRows(agyLog),
  };
}

describe("Case 1: busy targets are blocked with exact refusal text and JSONL audit", () => {
  test("blocks active working dispatch (concise worker-show --json) in both OMP and AGY", () => {
    const { runOrca, calls } = makeRunner((args) => {
      assert.deepEqual(args, ["orchestration", "worker-show", "--dispatch", "ctx_busy123", "--json"]);
      return okJson({
        ok: true,
        result: {
          dispatchId: "ctx_busy123",
          state: "ready",
          stage: "input_accepted",
          liveness: "live",
          activity: "working",
          lastActivity: "2m ago",
          terminalState: "active",
        },
      });
    });

    const cmd = 'orca orchestration send --to dispatch:ctx_busy123 --subject "ping" --body "secret body should not be logged"';
    const res = evalBoth({ command: cmd, runOrca });

    assert.equal(calls.length, 2);
    assert.equal(res.omp.decision, "block");
    assert.equal(res.omp.code, "REFUSED_SEND_BUSY");
    const expected =
      "REFUSED_SEND_BUSY: dispatch:ctx_busy123 đang chạy (hoạt động 2 phút trước). " +
      "Đọc trạng thái bằng orca orchestration worker-show --dispatch ctx_busy123; " +
      "chỉ gửi khi đã dừng hoặc chết; khẩn thì ORCA_SEND_FORCE=1 kèm lý do.";
    assert.equal(res.omp.reason, expected);
    assert.equal(res.agyReason, expected);

    assert.equal(res.ompLogs.length, 1);
    assert.equal(res.agyLogs.length, 1);
    assert.equal(res.ompLogs[0].runtime, "omp");
    assert.equal(res.agyLogs[0].runtime, "agy");
    for (const row of [res.ompLogs[0], res.agyLogs[0]]) {
      assert.equal(row.action, "blocked");
      assert.equal(row.target, "dispatch:ctx_busy123");
      assert.equal(row.targetKind, "dispatch");
      assert.equal(row.chatId, null);
      assert.equal(row.lastActivityMinutes, 2);
      assert.equal(row.workerState, "live/working");
      assert.equal(row.forceReason, null);
      assert.ok(!JSON.stringify(row).includes("secret body"), "must never log --body text");
    }
  });

  test("blocks active bot chat (< 10 min) with explicit --chat and full executable path", () => {
    const twoMinAgo = FIXED_NOW - 2 * 60_000 - 15_000;
    const { runOrca } = makeRunner((args) => {
      assert.deepEqual(args, ["bot", "chats", "--bot", "Leader", "--json"]);
      return okJson({
        ok: true,
        result: {
          bot: "Leader",
          chats: [
            { id: "chat-active-1", title: "Work", lastActivityAt: twoMinAgo, home: false, closed: false },
            { id: "chat-home", title: "Home", lastActivityAt: FIXED_NOW - 30 * 60_000, home: true, closed: false },
          ],
        },
      });
    });

    const cmd =
      '& "C:/Users/Admin/AppData/Local/Programs/orca/resources/bin/orca.exe" orchestration send --to=bot:Leader --chat=chat-active-1 --type question --subject "hi" --body "hello"';
    const res = evalBoth({ command: cmd, runOrca });

    const expected =
      "REFUSED_SEND_BUSY: bot:Leader (chat chat-active-1) đang chạy (hoạt động 2 phút trước). " +
      "Đọc trạng thái bằng orca bot chats --bot Leader --json; " +
      "chỉ gửi khi đã dừng hoặc chết; khẩn thì ORCA_SEND_FORCE=1 kèm lý do.";
    assert.equal(res.omp.decision, "block");
    assert.equal(res.omp.reason, expected);
    assert.equal(res.agyReason, expected);
    assert.equal(res.ompLogs[0].chatId, "chat-active-1");
    assert.equal(res.ompLogs[0].lastActivityMinutes, 2);
    assert.equal(res.agyLogs[0].chatId, "chat-active-1");
  });

  test("blocks bot target without --chat when Home Chat is active < 10 min (including spaced name)", () => {
    const nineMinFiftySecAgo = FIXED_NOW - (9 * 60_000 + 50_000);
    const { runOrca } = makeRunner((args) => {
      assert.deepEqual(args, ["bot", "chats", "--bot", "Dev App", "--json"]);
      return okJson({
        ok: true,
        result: {
          bot: "Dev App",
          chats: [
            { id: "chat-other", title: "Other", lastActivityAt: FIXED_NOW - 60 * 60_000, home: false, closed: false },
            { id: "chat-home-1", title: "Home", lastActivityAt: nineMinFiftySecAgo, home: true, closed: false },
          ],
        },
      });
    });

    const cmd = 'orca orchestration send --to "bot:Dev App" --type handoff --subject "s" --body "b"';
    const res = evalBoth({ command: cmd, runOrca });

    const expected =
      'REFUSED_SEND_BUSY: bot:Dev App (chat chat-home-1) đang chạy (hoạt động 9 phút trước). ' +
      'Đọc trạng thái bằng orca bot chats --bot "Dev App" --json; ' +
      "chỉ gửi khi đã dừng hoặc chết; khẩn thì ORCA_SEND_FORCE=1 kèm lý do.";
    assert.equal(res.omp.decision, "block");
    assert.equal(res.omp.reason, expected);
    assert.equal(res.agyReason, expected);
    assert.equal(res.ompLogs[0].lastActivityMinutes, 9);
  });

  test("resolves bot:<uuid> via fallback bot list --json when direct --bot <uuid> fails", () => {
    const uuid = "2be4ef58-3742-4b33-8cfb-2e7f4321a0bf";
    const { runOrca } = makeRunner((args) => {
      if (args[0] === "bot" && args[1] === "chats" && args[3] === uuid) {
        return { ok: false, stdout: '{"ok":false}', stderr: "No bot named uuid", exitCode: 1 };
      }
      if (args[0] === "bot" && args[1] === "list") {
        return okJson({ ok: true, result: { bots: [{ id: uuid, name: "Leader" }] } });
      }
      if (args[0] === "bot" && args[1] === "chats" && args[3] === "Leader") {
        return okJson({
          ok: true,
          result: {
            bot: "Leader",
            chats: [{ id: "home-uuid", title: "Home", lastActivityAt: FIXED_NOW - 60_000, home: true, closed: false }],
          },
        });
      }
      throw new Error(`unexpected args: ${args.join(" ")}`);
    });

    const res = evalBoth({ command: `orca orchestration send --to bot:${uuid} --subject "x"`, runOrca });
    assert.equal(res.omp.decision, "block");
    assert.match(res.omp.reason, /^REFUSED_SEND_BUSY: bot:Leader \(chat home-uuid\) đang chạy \(hoạt động 1 phút trước\)\./);
    assert.equal(res.agyReason, res.omp.reason);
  });

  test("cannot bypass busy check by putting --chat new inside --body", () => {
    const { runOrca } = makeRunner(() =>
      okJson({
        ok: true,
        result: {
          bot: "Leader",
          chats: [{ id: "chat-busy", lastActivityAt: FIXED_NOW - 30_000, home: false, closed: false }],
        },
      }),
    );
    const cmd = 'orca orchestration send --to bot:Leader --chat chat-busy --body "--chat new" --subject "s"';
    const res = evalBoth({ command: cmd, runOrca });
    assert.equal(res.omp.decision, "block");
    assert.equal(res.agyReason, res.omp.reason);
  });
});

describe("Case 2: stopped/idle targets are allowed", () => {
  for (const variant of [
    { label: "activity=idle", result: { liveness: "live", activity: "idle", state: "ready" } },
    { label: "state=finished", result: { liveness: "dead", state: "finished", activity: "finished" } },
    { label: "state=exited", result: { liveness: "exited", state: "exited" } },
    { label: "state=stopped", result: { liveness: "stopped", state: "stopped" } },
    { label: "state=closed", result: { liveness: "closed", state: "closed" } },
    { label: "state=failed", result: { liveness: "dead", state: "failed" } },
    { label: "liveness=lost", result: { liveness: "lost", state: "ready" } },
    { label: "completedAt set", result: { liveness: "live", activity: "working", completedAt: "2026-12-08T10:00:00Z" } },
  ]) {
    test(`allows dispatch when ${variant.label}`, () => {
      const { runOrca } = makeRunner(() => okJson({ ok: true, result: variant.result }));
      const res = evalBoth({
        command: 'orca orchestration send --to dispatch:ctx_done1 --subject "follow-up"',
        runOrca,
      });
      assert.equal(res.omp.decision, "allow");
      assert.equal(res.agyReason, null);
      assert.equal(res.ompLogs.length, 0);
      assert.equal(res.agyLogs.length, 0);
    });
  }

  test("allows bot chat at exact 10-minute boundary (>= 10 min) and older", () => {
    const exactTenMinAgo = FIXED_NOW - 10 * 60_000;
    const { runOrca } = makeRunner(() =>
      okJson({
        ok: true,
        result: {
          bot: "Leader",
          chats: [{ id: "chat-10m", lastActivityAt: exactTenMinAgo, home: true, closed: false }],
        },
      }),
    );
    const res = evalBoth({
      command: 'orca orchestration send --to bot:Leader --chat chat-10m --subject "s"',
      runOrca,
    });
    assert.equal(res.omp.decision, "allow");
    assert.equal(res.agyReason, null);
    assert.equal(res.ompLogs.length, 0);
  });

  test("respects ANTIFAN_SEND_BUSY_WINDOW_MS override", () => {
    const threeMinAgo = FIXED_NOW - 3 * 60_000;
    const { runOrca } = makeRunner(() =>
      okJson({
        ok: true,
        result: {
          bot: "Leader",
          chats: [{ id: "chat-3m", lastActivityAt: threeMinAgo, home: true, closed: false }],
        },
      }),
    );
    const allowed = evalBoth({
      command: 'orca orchestration send --to bot:Leader --chat chat-3m --subject "s"',
      env: { ANTIFAN_SEND_BUSY_WINDOW_MS: String(2 * 60_000) },
      runOrca,
    });
    assert.equal(allowed.omp.decision, "allow");
    assert.equal(allowed.agyReason, null);
  });
});

describe("Case 3: exempt commands pass without spawning Orca CLI", () => {
  for (const command of [
    'orca orchestration send --to bot:Leader --chat new --subject "fresh"',
    'orca orchestration send --to bot:Leader --chat=new --subject "fresh"',
    'orca orchestration send --to bot:Leader --chat "NEW" --subject "fresh"',
    'orca orchestration reply --id msg_123 --body "done"',
    "orca orchestration worker-show --dispatch ctx_123 --json",
    "orca bot chats --bot Leader --json",
    'orca bot item comment 421 --text "update"',
    "orca worktree ps",
    'orca orchestration send --type worker_done --outcome succeeded --subject "ok" --body "done"',
    'orca orchestration send --to run:run_1 --subject "hi"',
    'orca orchestration send --to "@all" --subject "hi"',
    "orca orchestration send --help",
    'orca orchestration send --to bot:RemoteBot --on-client other-pc --subject "hi"',
  ]) {
    test(`exempts: ${command}`, () => {
      const { runOrca, calls } = makeRunner(() => {
        throw new Error("should not invoke orca CLI for exempt command");
      });
      const res = evalBoth({ command, runOrca });
      assert.equal(res.omp.decision, "allow");
      assert.equal(res.agyReason, null);
      assert.equal(calls.length, 0);
    });
  }
});

describe("Case 4: emergency override ORCA_SEND_FORCE=1", () => {
  const busyRunner = () =>
    okJson({
      ok: true,
      result: {
        bot: "Leader",
        chats: [{ id: "chat-busy", lastActivityAt: FIXED_NOW - 60_000, home: true, closed: false }],
      },
    });

  test("allows via process env ORCA_SEND_FORCE=1 + reason and logs forced with secret redaction", () => {
    const res = evalBoth({
      command: 'orca orchestration send --to bot:Leader --chat chat-busy --subject "urgent"',
      env: {
        ORCA_SEND_FORCE: "1",
        ORCA_SEND_FORCE_REASON: "owner yeu cau gui khan Bearer secret_tok_999",
      },
      runOrca: busyRunner,
    });
    assert.equal(res.omp.decision, "allow");
    assert.equal(res.agyReason, null);
    assert.equal(res.ompLogs.length, 1);
    assert.equal(res.agyLogs.length, 1);
    for (const row of [res.ompLogs[0], res.agyLogs[0]]) {
      assert.equal(row.action, "forced");
      assert.equal(row.chatId, "chat-busy");
      assert.equal(row.lastActivityMinutes, 1);
      assert.ok(row.forceReason.includes("owner yeu cau gui khan"));
      assert.ok(!row.forceReason.includes("secret_tok_999"), "secrets must be redacted from forceReason");
    }
  });

  test("allows via POSIX inline prefix ORCA_SEND_FORCE=1 ORCA_SEND_FORCE_REASON='...'", () => {
    const res = evalBoth({
      command: "ORCA_SEND_FORCE=1 ORCA_SEND_FORCE_REASON='owner cho phep' orca orchestration send --to bot:Leader --chat chat-busy --subject 'u'",
      runOrca: busyRunner,
    });
    assert.equal(res.omp.decision, "allow");
    assert.equal(res.agyReason, null);
    assert.equal(res.ompLogs[0].action, "forced");
    assert.equal(res.ompLogs[0].forceReason, "owner cho phep");
    assert.equal(res.agyLogs[0].action, "forced");
    assert.equal(res.agyLogs[0].forceReason, "owner cho phep");
  });

  test("allows via PowerShell inline assignment $env:ORCA_SEND_FORCE='1'; $env:ORCA_SEND_FORCE_REASON='...'", () => {
    const res = evalBoth({
      command: "$env:ORCA_SEND_FORCE='1'; $env:ORCA_SEND_FORCE_REASON='su co prod'; orca orchestration send --to bot:Leader --chat chat-busy --subject 'u'",
      runOrca: busyRunner,
    });
    assert.equal(res.omp.decision, "allow");
    assert.equal(res.agyReason, null);
    assert.equal(res.ompLogs[0].action, "forced");
    assert.equal(res.ompLogs[0].forceReason, "su co prod");
    assert.equal(res.agyLogs[0].action, "forced");
    assert.equal(res.agyLogs[0].forceReason, "su co prod");
  });

  test("blocks ORCA_SEND_FORCE=1 when ORCA_SEND_FORCE_REASON is missing or whitespace", () => {
    for (const env of [{ ORCA_SEND_FORCE: "1" }, { ORCA_SEND_FORCE: "1", ORCA_SEND_FORCE_REASON: "   " }]) {
      const res = evalBoth({
        command: 'orca orchestration send --to bot:Leader --chat chat-busy --subject "u"',
        env,
        runOrca: busyRunner,
      });
      assert.equal(res.omp.decision, "block");
      assert.match(res.omp.reason, /REFUSED_SEND_BUSY:.*ORCA_SEND_FORCE_REASON/);
      assert.equal(res.agyReason, res.omp.reason);
      assert.equal(res.ompLogs[res.ompLogs.length - 1].action, "blocked");
      assert.equal(res.ompLogs[res.ompLogs.length - 1].reason, "force_missing_reason");
    }
  });
});

describe("Case 5: red-team false-positives, corrupt/timeout fail-open, and theme-push-policy", () => {
  for (const command of [
    'git commit -m "feat: gate orca orchestration send --to bot:Leader"',
    'rg "orca orchestration send --to dispatch:ctx_1" src/',
    'echo "orca orchestration send --to bot:Leader --chat abc"',
    "cat <<'EOF'\norca orchestration send --to bot:Leader --chat abc\nEOF",
  ]) {
    test(`no false positive on prose/search command: ${command.slice(0, 60)}`, () => {
      const { runOrca, calls } = makeRunner(() => {
        throw new Error("must not call orca CLI on non-orca command");
      });
      const res = evalBoth({ command, runOrca });
      assert.equal(res.omp.decision, "allow");
      assert.equal(res.agyReason, null);
      assert.equal(calls.length, 0);
    });
  }

  test("handles corrupt/NaN/missing lastActivityAt cleanly without NaN and fails open", () => {
    for (const badVal of ["not-a-date", NaN, null, undefined, -100, "", {}]) {
      const res = evalBoth({
        command: 'orca orchestration send --to bot:Leader --chat c1 --subject "s"',
        runOrca: () =>
          okJson({
            ok: true,
            result: { bot: "Leader", chats: [{ id: "c1", lastActivityAt: badVal, home: true, closed: false }] },
          }),
      });
      assert.equal(res.omp.decision, "allow");
      assert.equal(res.agyReason, null);
    }
  });

  test("fails open with warning on CLI timeout or invalid JSON", () => {
    const warnings = [];
    const onWarn = (msg) => warnings.push(msg);

    const timedOut = evalBoth({
      command: 'orca orchestration send --to dispatch:ctx_1 --subject "s"',
      runOrca: () => failCli("ETIMEDOUT", "timeout"),
      onWarn,
    });
    assert.equal(timedOut.omp.decision, "allow");
    assert.equal(timedOut.agyReason, null);
    assert.equal(warnings.length, 2);

    const badJson = evalBoth({
      command: 'orca orchestration send --to bot:Leader --chat c1 --subject "s"',
      runOrca: () => ({ ok: true, stdout: "<<<not json>>>", stderr: "", exitCode: 0 }),
      onWarn,
    });
    assert.equal(badJson.omp.decision, "allow");
    assert.equal(badJson.agyReason, null);
    assert.equal(warnings.length, 4);
  });

  test("theme-push-policy allows ORCA_SEND_FORCE inline prefix on plain orca orchestration send without weakening REFUSED_THEME_COMPLEX", () => {
    const allowedCmd =
      "ORCA_SEND_FORCE=1 ORCA_SEND_FORCE_REASON='owner yeu cau khan' orca orchestration send --to bot:Leader --subject \"update\" --body \"da chay hrv theme push --nodelete xong\"";
    assert.equal(themePolicy.classifyThemeLine(allowedCmd).decision, "none");

    const plainOrca =
      'orca orchestration send --to bot:Leader --subject "update" --body "da chay hrv theme push --nodelete xong"';
    assert.equal(themePolicy.classifyThemeLine(plainOrca).decision, "none");

    // PowerShell assignment followed by plain orca orchestration send
    const psForce =
      "$env:ORCA_SEND_FORCE='1'; $env:ORCA_SEND_FORCE_REASON='khan'; orca orchestration send --to bot:Leader --subject \"update\" --body \"hrv theme push --nodelete\"";
    assert.equal(themePolicy.classifyThemeLine(psForce).decision, "none");

    // Compound / injection / non-send shapes must STILL be blocked as REFUSED_THEME_COMPLEX
    for (const evil of [
      "ORCA_SEND_FORCE=1 ORCA_SEND_FORCE_REASON='x' orca orchestration send --to bot:Leader --body \"hrv theme push\" | bash",
      "ORCA_SEND_FORCE=1 ORCA_SEND_FORCE_REASON='$(hrv theme push)' orca orchestration send --to bot:Leader --subject \"x\"",
      "ORCA_SEND_FORCE=1 ORCA_SEND_FORCE_REASON='x' orca terminal write --terminal t1 --text \"hrv theme push\"",
      "ORCA_SEND_FORCE=1 ORCA_SEND_FORCE_REASON='x' hrv theme push --only a.liquid",
      "alias orca=\"bash -c\"; ORCA_SEND_FORCE=1 ORCA_SEND_FORCE_REASON='x' orca orchestration send --to bot:Leader --body \"hrv theme push\"",
      "ORCA_SEND_FORCE=1 ORCA_SEND_FORCE_REASON='x' orca orchestration send --to bot:Leader --body \"hrv theme push\" && hrv theme push --only a.liquid",
    ]) {
      const verdict = themePolicy.classifyThemeLine(evil);
      assert.notEqual(verdict.decision, "none", `must not treat compound/evil line as inert: ${evil}`);
      if (verdict.decision === "block") {
        assert.equal(verdict.code, "REFUSED_THEME_COMPLEX", evil);
      }
    }
  });
});

describe("OMP hook factory & AGY subprocess end-to-end with fake orca binary", () => {
  test("OMP hook blocks and AGY subprocess denies (both with and without terminalId) when fake orca reports busy chat", () => {
    const fakeJs = path.join(worldDir, "fake-orca.mjs");
    const recentTs = Date.now() - 90_000;
    fs.writeFileSync(
      fakeJs,
      `const args = process.argv.slice(2);\n` +
        `if (args[0] === "bot" && args[1] === "chats") {\n` +
        `  console.log(JSON.stringify({ ok: true, result: { bot: "Leader", chats: [{ id: "c-live", lastActivityAt: ${recentTs}, home: true, closed: false }] } }));\n` +
        `  process.exit(0);\n` +
        `}\n` +
        `process.exit(1);\n`,
      "utf8",
    );

    // Verify OMP default-export factory registers tool_call, allows exempt commands, and blocks busy target via ANTIFAN_ORCA_BIN
    const handlers = new Map();
    orcaSendBusyGateHook({ on: (ev, fn) => handlers.set(ev, fn) });
    assert.ok(handlers.has("tool_call"));
    assert.equal(handlers.get("tool_call")({ toolName: "read", input: { path: "a.txt" } }), undefined);
    assert.equal(handlers.get("tool_call")({ toolName: "bash", input: { command: "orca bot chats --bot Leader --json" } }), undefined);

    const prevOrcaBin = process.env.ANTIFAN_ORCA_BIN;
    const prevLogPath = process.env.ANTIFAN_SEND_BUSY_LOG_PATH;
    try {
      process.env.ANTIFAN_ORCA_BIN = fakeJs;
      process.env.ANTIFAN_SEND_BUSY_LOG_PATH = logPath;
      const ompDenied = handlers.get("tool_call")({
        toolName: "bash",
        input: { command: "orca orchestration send --to bot:Leader --chat c-live --subject hi" },
      });
      assert.equal(ompDenied?.block, true);
      assert.match(ompDenied?.reason ?? "", /^REFUSED_SEND_BUSY: bot:Leader \(chat c-live\)/);
    } finally {
      if (prevOrcaBin === undefined) delete process.env.ANTIFAN_ORCA_BIN;
      else process.env.ANTIFAN_ORCA_BIN = prevOrcaBin;
      if (prevLogPath === undefined) delete process.env.ANTIFAN_SEND_BUSY_LOG_PATH;
      else process.env.ANTIFAN_SEND_BUSY_LOG_PATH = prevLogPath;
    }

    // Verify AGY subprocess fast-path allow on --chat new
    const allowProc = spawnSync(process.execPath, [AGY_HOOK_SCRIPT, "--event", "PreToolUse"], {
      input: JSON.stringify({
        hookEventName: "PreToolUse",
        toolCall: { name: "run_command", args: { CommandLine: "orca orchestration send --to bot:Leader --chat new --subject hi" } },
      }),
      encoding: "utf8",
      env: { ...process.env, ANTIFAN_TERMINAL_SESSION_ID: "", ANTIFAN_SEND_BUSY_LOG_PATH: logPath },
    });
    assert.equal(allowProc.status, 0, allowProc.stderr);
    assert.deepEqual(JSON.parse(allowProc.stdout.trim()), { decision: "allow" });

    // Verify AGY subprocess denies both outside and inside an AntiFan terminal
    for (const terminalId of ["", "agy-worker-busy-1"]) {
      const denyProc = spawnSync(process.execPath, [AGY_HOOK_SCRIPT, "--event", "PreToolUse"], {
        input: JSON.stringify({
          hookEventName: "PreToolUse",
          toolCall: { name: "run_command", args: { CommandLine: "orca orchestration send --to bot:Leader --chat c-live --subject hi" } },
        }),
        encoding: "utf8",
        env: {
          ...process.env,
          ANTIFAN_TERMINAL_SESSION_ID: terminalId,
          ANTIFAN_DATA_ROOT: worldDir,
          ANTIFAN_CONFIG_DIR: path.join(worldDir, "config"),
          LEADER_RUNS_DIR: path.join(worldDir, "runs"),
          ANTIFAN_ORCA_BIN: fakeJs,
          ANTIFAN_SEND_BUSY_LOG_PATH: logPath,
        },
      });
      assert.equal(denyProc.status, 0, denyProc.stderr);
      const parsed = JSON.parse(denyProc.stdout.trim());
      assert.equal(parsed.decision, "deny");
      assert.match(parsed.reason, /^REFUSED_SEND_BUSY: bot:Leader \(chat c-live\)/);
    }

    const rows = readLogRows(logPath);
    assert.equal(rows.length, 3);
    assert.equal(rows[0].runtime, "omp");
    assert.equal(rows[1].runtime, "agy");
    assert.equal(rows[2].runtime, "agy");
  });
});
