// app-restart-approval.test.mjs — the one-shot owner approval channel of app-restart-policy.
//
// The owner writes <dataRoot>/approvals/app-restart.json quoting his own words with a short expiry and an explicit
// pid/dir scope; the policy consumes it on the first action it covers, and everything else keeps the old refusal.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SRC = path.join(REPO, "src", "omp-hooks");
const UNIT = ["app-restart-policy"];
const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), "app-restart-approval-"));
for (const name of UNIT) {
  fs.copyFileSync(path.join(SRC, `${name}.ts`), path.join(TEMP, `${name}.mts`));
}
const policy = await import(pathToFileURL(path.join(TEMP, "app-restart-policy.mts")).href);
after(() => fs.rmSync(TEMP, { recursive: true, force: true }));

const LABEL = "OWNER_APPROVAL_APPLIED";
const QUOTE = "Duyệt restart --force tự do nhé. full quyền muốn làm gì thì làm";
const MAIN_PID = 7228;
const APP_DIR = "E:\\Work\\apps\\AntiFan";

/** A temp data root with (or without) an approval file. */
function world(overrides = {}) {
  const dir = fs.mkdtempSync(path.join(TEMP, "root-"));
  const env = { ANTIFAN_DATA_ROOT: dir };
  const file = path.join(dir, "approvals", "app-restart.json");
  const now = Date.now();
  const base = {
    kind: "antifan-app-restart-approval",
    ownerQuote: QUOTE,
    grantedAt: new Date(now - 60_000).toISOString(),
    expiresAt: new Date(now + 15 * 60_000).toISOString(),
    scope: { actions: ["kill", "restart", "quit", "launch"], mainPids: [MAIN_PID], daemonPids: [], appDir: APP_DIR },
    ...overrides,
  };
  if (overrides.omit !== true) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(base), "utf8");
  }
  return { dir, env, file, now };
}

const pids = { mainPids: [MAIN_PID], daemonPids: [] };
const plan = (cmd, approval) => policy.planAppRestartBash(cmd, pids, 0, approval);

describe("approval file validation", () => {
  test("a missing file is no approval, never an error", () => {
    const { env } = world({ omit: true });
    const check = policy.resolveAppRestartApproval(env);
    assert.equal(check.approval, null);
    assert.match(check.reason, /không có file duyệt/);
  });

  test("the owner's quote, a live expiry and an explicit scope resolve", () => {
    const { env } = world();
    const check = policy.resolveAppRestartApproval(env);
    assert.ok(check.approval, check.reason);
    assert.equal(check.approval.ownerQuote, QUOTE);
    assert.deepEqual([...check.approval.actions].sort(), ["kill", "launch", "quit", "restart"]);
    assert.equal(check.approval.pids.has(MAIN_PID), true);
  });

  test("expired, consumed, over-long, short-quote, pidless-kill and dirless-launch files are refused", () => {
    const cases = [
      [{ expiresAt: new Date(Date.now() - 1000).toISOString() }, /hết hạn/],
      [{ consumedAt: new Date().toISOString() }, /đã được dùng/],
      [
        {
          grantedAt: new Date(Date.now() - 120 * 60_000).toISOString(),
          expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
        },
        /tối đa 60 phút/,
      ],
      [{ ownerQuote: "ok" }, /ownerQuote quá ngắn/],
      [{ scope: { actions: ["kill"], mainPids: [] } }, /nêu mainPids\/daemonPids/],
      [{ scope: { actions: ["launch"] } }, /phải nêu appDir/],
      [{ kind: "something-else" }, /kind phải là/],
    ];
    for (const [overrides, expected] of cases) {
      const { env } = world(overrides);
      const check = policy.resolveAppRestartApproval(env);
      assert.equal(check.approval, null, JSON.stringify(overrides));
      assert.match(check.reason, expected);
    }
  });
});

describe("approval decisions", () => {
  test("without an approval the old refusal stands", () => {
    const result = plan(`Stop-Process -Id ${MAIN_PID} -Force`, null);
    assert.equal(result.decision, "block");
    assert.equal(result.code, "REFUSED_APP_RESTART");
  });

  test("a scoped kill is allowed once and the file is consumed", () => {
    const { env, file } = world();
    const approval = policy.resolveAppRestartApproval(env).approval;
    const first = plan(`Stop-Process -Id ${MAIN_PID} -Force`, approval);
    assert.equal(first.decision, "allow", first.reason);
    assert.equal(first.code, LABEL);
    assert.match(first.reason, /Duyệt restart --force/);

    const consumed = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.ok(consumed.consumedAt, "the file records its single use");
    assert.match(consumed.usedFor, new RegExp(`kill: .*${MAIN_PID}`));

    // A twin gate evaluating the same tool call reads the spent file, matches the signature and stands down too.
    const reread = policy.resolveAppRestartApproval(env).approval;
    assert.ok(reread, "a used file still resolves for the command it was spent on");
    assert.match(reread.usedFor, new RegExp(`kill: .*${MAIN_PID}`));
    const same = plan(`Stop-Process -Id ${MAIN_PID} -Force`, reread);
    assert.equal(same.decision, "allow", "the same command re-evaluated by a second gate stays allowed");

    // Anything else is a second use and stays refused.
    const other = plan(`Stop-Process -Id ${MAIN_PID} -Force; Get-Date`, approval);
    assert.equal(other.decision, "block", "a different command cannot reuse the approval");
  });

  test("a kill of a pid outside the scope stays refused", () => {
    const { env } = world();
    const approval = policy.resolveAppRestartApproval(env).approval;
    // The daemon is protected too, and this approval names only the main pid.
    const guarded = { mainPids: [MAIN_PID], daemonPids: [14644] };
    const result = policy.planAppRestartBash("Stop-Process -Id 14644 -Force", guarded, 0, approval);
    assert.equal(result.decision, "block");
    assert.equal(policy.resolveAppRestartApproval(env).approval !== null, true, "an unused approval survives");
  });

  test("launch is allowed only for the directory the approval names", () => {
    // Approval scoped to another tree: launching the protected repo root must stay refused.
    const other = world({ scope: { actions: ["launch"], appDir: "E:\\Work\\apps\\AntiFan-WebHub" } });
    const wrongScope = policy.resolveAppRestartApproval(other.env).approval;
    const wrongDir = plan(`Start-Process "${APP_DIR}\\node_modules\\electron\\dist\\electron.exe" "${APP_DIR}"`, wrongScope);
    assert.equal(wrongDir.decision, "block", "the approval names another directory");

    const right = world({ scope: { actions: ["launch"], appDir: APP_DIR } });
    const scoped = policy.resolveAppRestartApproval(right.env).approval;
    const allowed = plan(`Start-Process "${APP_DIR}\\node_modules\\electron\\dist\\electron.exe" "${APP_DIR}"`, scoped);
    assert.equal(allowed.decision, "allow", allowed.reason);
    assert.equal(allowed.code, LABEL);
  });

  test("a launch that names no directory stays refused even under a launch approval", () => {
    // run-antifan.vbs carries no tree to match against scope.appDir, and a name-only target cannot prove which tree
    // launches, so the policy keeps the refusal instead of guessing. The electron binary inside the approved tree
    // does match: its own path is that tree.
    const { env } = world({ scope: { actions: ["launch"], appDir: APP_DIR } });
    const approval = policy.resolveAppRestartApproval(env).approval;
    assert.equal(plan("Start-Process wscript.exe run-antifan.vbs", approval).decision, "block");
    const inTree = plan(`Start-Process -FilePath "${APP_DIR}\\node_modules\\electron\\dist\\electron.exe"`, approval);
    assert.equal(inTree.decision, "allow", "the binary's own path proves the approved tree");
    assert.equal(inTree.code, LABEL);
  });

  test("restart and quit actions come from the same scope list", () => {
    const restartOnly = world({ scope: { actions: ["restart"], mainPids: [MAIN_PID] } });
    const a = policy.resolveAppRestartApproval(restartOnly.env).approval;
    assert.equal(plan("powershell -File scripts/antifan-restart.ps1", a).decision, "allow");
    const quitOnly = world({ scope: { actions: ["quit"], mainPids: [MAIN_PID] } });
    const b = policy.resolveAppRestartApproval(quitOnly.env).approval;
    assert.equal(
      plan(`"${APP_DIR}\\node_modules\\electron\\dist\\electron.exe" "${APP_DIR}" --antifan-quit-request`, b).decision,
      "allow",
    );
  });

  test("the tool_call path honours the approval for bash", () => {
    const { env } = world();
    const approval = policy.resolveAppRestartApproval(env).approval;
    const result = policy.planAppRestartToolCall("bash", { command: `Stop-Process -Id ${MAIN_PID} -Force` }, pids, approval);
    assert.equal(result.decision, "allow");
    assert.equal(result.code, LABEL);
  });
});
