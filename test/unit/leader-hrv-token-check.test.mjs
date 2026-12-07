import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  classifyOrgToken,
  parseRefreshAllOutput,
  readTokenStoreMetadata,
  resolveHrvEntry,
} from "../../scripts/leader/hrv-token-check.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPT = path.join(REPO, "scripts", "leader", "hrv-token-check.mjs");
const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), "hrv-token-check-"));
let seq = 0;

after(() => {
  fs.rmSync(TEMP, { recursive: true, force: true });
});

const DAY = 86_400_000;
const FAKE_JWT = ["eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9", "eyJzdWIiOiIyMDAwMDEyMjY4OTIifQ", "sig_secret_token_999"].join(".");
const FAKE_RT = ["rt_secret", "refresh_token", "abcdefghijklmnopqrstuvwxyz"].join("_");
const FAKE_ID_TOKEN = ["eyJhbGciOiJSUzI1NiJ9", "eyJlbWFpbCI6InNlcnZpY2VzQGYxZ2Vuei5jb20ifQ", "id_sig_secret_888"].join(".");
const FAKE_COOKIE = "sid=secret_session_cookie_value_123456";
const FAKE_OWNER_NAME = "Nguyen Van Secret Owner";

function writeFakeStore(entries) {
  const file = path.join(TEMP, `store-${++seq}.json`);
  fs.writeFileSync(file, JSON.stringify(entries, null, 2));
  return file;
}

function makeStubHrvOnPath({ refreshStdout = "", refreshCode = 0, whoiamStdout = "", mutateStore = null } = {}) {
  const id = ++seq;
  const dir = path.join(TEMP, `bin-${id}`);
  fs.mkdirSync(dir, { recursive: true });
  const logFile = path.join(TEMP, `hrv-calls-${id}.jsonl`);
  const jsPath = path.join(dir, "hrv-stub.cjs");
  const cmdPath = path.join(dir, process.platform === "win32" ? "hrv.cmd" : "hrv");
  fs.writeFileSync(
    jsPath,
    `const fs = require("node:fs");
const args = process.argv.slice(2);
const authFile = process.env["haravan-cli_config_auth"];
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ args, authFile }) + "\\n");
if (args[0] === "refresh-all") {
  ${mutateStore ? `(${mutateStore})(authFile, fs);` : ""}
  if (${JSON.stringify(refreshStdout)}) process.stdout.write(${JSON.stringify(refreshStdout)} + "\\n");
  process.exit(${refreshCode});
}
if (args[0] === "whoiam") {
  if (${JSON.stringify(whoiamStdout)}) process.stdout.write(${JSON.stringify(whoiamStdout)} + "\\n");
  process.exit(0);
}
process.exit(0);
`,
  );
  fs.writeFileSync(
    cmdPath,
    process.platform === "win32" ? `@echo off\r\nnode "${jsPath}" %*\r\n` : `#!/bin/sh\nexec node "${jsPath}" "$@"\n`,
    { mode: 0o755 },
  );
  return { dir, logFile };
}

function runCheck(args, extraEnv = {}) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...extraEnv },
    windowsHide: true,
  });
  return { code: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

describe("hrv-token-check unit parsers and classifier", () => {
  test("readTokenStoreMetadata strips all tokens, cookies and personal names", () => {
    const now = Date.now();
    const storeFile = writeFakeStore({
      "200001226892": {
        orgid: "200001226892",
        orgname: "Purity Store",
        name: FAKE_OWNER_NAME,
        access_token: FAKE_JWT,
        refresh_token: FAKE_RT,
        id_token: FAKE_ID_TOKEN,
        cookie: FAKE_COOKIE,
        access_token_expires_at: now + 3600_000,
        iat: Math.floor((now - 5 * DAY) / 1000),
        revoked_at: now - 1000,
        revoked_reason: `invalid_grant: access_token=${FAKE_JWT} cookie=${FAKE_COOKIE}`,
      },
    });
    const meta = readTokenStoreMetadata(storeFile);
    assert.equal(meta.exists, true);
    assert.equal(meta.error, undefined);
    const entry = meta.entries.get("200001226892");
    assert.ok(entry);
    assert.equal(entry.orgName, "Purity Store");
    assert.equal(entry.hasAccessToken, true);
    assert.equal(entry.hasRefreshToken, true);
    assert.ok(entry.refreshTokenIssuedAt > 0);
    const serialized = JSON.stringify(entry);
    for (const secret of [FAKE_JWT, FAKE_RT, FAKE_ID_TOKEN, FAKE_COOKIE, FAKE_OWNER_NAME]) {
      assert.equal(serialized.includes(secret), false, `metadata must not retain ${secret}`);
    }
  });

  test("parseRefreshAllOutput parses all Haravan refresh-all status shapes", () => {
    const raw = [
      "Xoay lại access token cho các Org đã hết hạn…",
      "- XOAY 1000000001 (Alpha Shop)",
      "- CÒN HẠN 1000000002 (Beta Shop)",
      "- REVOKED 1000000003 (Gamma Shop): Haravan từ chối refresh_token",
      "- BỎ QUA 1000000004 (Delta Shop): refresh_token đã bị từ chối",
      "- BỎ QUA 1000000005 (Lock Shop): tiến trình khác đang giữ lock refresh",
      "- LỖI MẠNG 1000000006 (Net Shop): fetch failed",
      "- THIẾU RT 1000000007 (NoRT Shop): cần 'hrv login'",
      "- OFFLINE 1000000008 (Off Shop): không kết nối được Haravan OpenID",
    ].join("\n");
    const parsed = parseRefreshAllOutput(raw);
    assert.equal(parsed.byOrg.get("1000000001").kind, "refreshed");
    assert.equal(parsed.byOrg.get("1000000002").kind, "fresh");
    assert.equal(parsed.byOrg.get("1000000003").kind, "revoked");
    assert.equal(parsed.byOrg.get("1000000004").kind, "revoked");
    assert.equal(parsed.byOrg.get("1000000005").kind, "locked");
    assert.equal(parsed.byOrg.get("1000000006").kind, "network");
    assert.equal(parsed.byOrg.get("1000000007").kind, "no_refresh_token");
    assert.equal(parsed.byOrg.get("1000000008").kind, "offline");
  });

  test("classifyOrgToken distinguishes ok, expiring (warn-days / offline / stale no-refresh), and invalid_grant", () => {
    const now = Date.now();
    const base = {
      orgId: "200001",
      orgName: "Demo",
      fromStore: true,
      hasAccessToken: true,
      hasRefreshToken: true,
      accessTokenExpiresAt: now + 12 * 3600_000,
      refreshTokenIssuedAt: now - 3 * DAY,
      revokedAt: null,
      revokedReason: null,
    };

    assert.equal(classifyOrgToken(base, { kind: "fresh" }, { now }).status, "ok");
    const exp = classifyOrgToken({ ...base, refreshTokenIssuedAt: now - 27 * DAY }, { kind: "refreshed" }, { now, warnDays: 25 });
    assert.equal(exp.status, "expiring");
    assert.equal(exp.action, "login_soon");
    assert.equal(exp.grantDaysLeft, 3);

    const net = classifyOrgToken(base, { kind: "network", message: "fetch failed" }, { now });
    assert.equal(net.status, "expiring");

    const staleNoRefresh = classifyOrgToken({ ...base, accessTokenExpiresAt: now + 10 * 60_000 }, null, { now, refreshed: false, accessWarnMin: 30 });
    assert.equal(staleNoRefresh.status, "expiring");

    const rev = classifyOrgToken({ ...base, revokedAt: now - 5000, revokedReason: "invalid_grant" }, { kind: "revoked" }, { now });
    assert.equal(rev.status, "invalid_grant");
    assert.equal(rev.action, "login_required");

    const noRt = classifyOrgToken({ ...base, hasRefreshToken: false }, null, { now });
    assert.equal(noRt.status, "invalid_grant");
  });
});

describe("hrv-token-check CLI offline integration", () => {
  test("lists mixed ok, expiring, and invalid_grant orgs via PATH stub hrv refresh-all, exits 1, and leaks zero secrets", () => {
    const now = Date.now();
    const storeFile = writeFakeStore({
      "200001111111": {
        orgid: "200001111111",
        orgname: "Healthy Shop",
        name: FAKE_OWNER_NAME,
        access_token: FAKE_JWT,
        refresh_token: FAKE_RT,
        id_token: FAKE_ID_TOKEN,
        cookie: FAKE_COOKIE,
        access_token_expires_at: now - 60_000,
        refresh_token_issued_at: now - 4 * DAY,
      },
      "200001222222": {
        orgid: "200001222222",
        orgname: "Expiring Soon Shop",
        name: FAKE_OWNER_NAME,
        access_token: FAKE_JWT,
        refresh_token: FAKE_RT,
        access_token_expires_at: now + 8 * 3600_000,
        refresh_token_issued_at: now - 27 * DAY,
      },
      "200001226892": {
        orgid: "200001226892",
        orgname: "Purity",
        name: FAKE_OWNER_NAME,
        access_token: FAKE_JWT,
        refresh_token: FAKE_RT,
        access_token_expires_at: now - 10_000,
        refresh_token_issued_at: now - 15 * DAY,
        revoked_at: now - 5000,
        revoked_reason: `invalid_grant Bearer ${FAKE_RT}`,
      },
    });

    const { dir, logFile } = makeStubHrvOnPath({
      refreshStdout: [
        `- XOAY 200001111111 (Healthy Shop) access_token=${FAKE_JWT}`,
        "- CÒN HẠN 200001222222 (Expiring Soon Shop)",
        "- REVOKED 200001226892 (Purity): Haravan từ chối refresh_token",
      ].join("\n"),
      mutateStore: (file, fsMod) => {
        const d = JSON.parse(fsMod.readFileSync(file, "utf8"));
        d["200001111111"].access_token_expires_at = Date.now() + 86_400_000;
        fsMod.writeFileSync(file, JSON.stringify(d));
      },
    });

    const r = runCheck(["--auth-file", storeFile], {
      PATH: `${dir}${path.delimiter}${process.env.PATH || ""}`,
    });
    assert.equal(r.code, 1, r.stdout + r.stderr);
    const calls = fs.readFileSync(logFile, "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.deepEqual(calls.map((c) => c.args), [["refresh-all"]]);

    const report = JSON.parse(r.stdout.trim());
    assert.deepEqual(report.summary, { total: 3, ok: 1, expiring: 1, invalid_grant: 1 });
    assert.equal(report.orgs.find((o) => o.orgId === "200001111111").status, "ok");
    assert.equal(report.orgs.find((o) => o.orgId === "200001222222").status, "expiring");
    assert.equal(report.orgs.find((o) => o.orgId === "200001226892").status, "invalid_grant");

    for (const secret of [FAKE_JWT, FAKE_RT, FAKE_ID_TOKEN, FAKE_COOKIE, FAKE_OWNER_NAME]) {
      assert.equal(r.stdout.includes(secret), false, `JSON output must not leak ${secret}`);
      assert.equal(r.stderr.includes(secret), false, `stderr must not leak ${secret}`);
    }

    const tableRes = runCheck(["--auth-file", storeFile, "--table"], {
      PATH: `${dir}${path.delimiter}${process.env.PATH || ""}`,
    });
    assert.equal(tableRes.code, 1);
    assert.match(tableRes.stdout, /ORG_ID/);
    assert.match(tableRes.stdout, /200001226892/);
    assert.match(tableRes.stdout, /invalid_grant/);
    for (const secret of [FAKE_JWT, FAKE_RT, FAKE_ID_TOKEN, FAKE_COOKIE, FAKE_OWNER_NAME]) {
      assert.equal(tableRes.stdout.includes(secret), false, `table output must not leak ${secret}`);
    }
  });

  test("exit 3 when only expiring (no invalid_grant) and exit 0 when all ok; --no-refresh skips hrv CLI", () => {
    const now = Date.now();
    const expStore = writeFakeStore({
      "200001": {
        orgid: "200001",
        orgname: "Ok Shop",
        access_token: FAKE_JWT,
        refresh_token: FAKE_RT,
        access_token_expires_at: now + 8 * 3600_000,
        refresh_token_issued_at: now - 3 * DAY,
      },
      "200002": {
        orgid: "200002",
        orgname: "Warn Shop",
        access_token: FAKE_JWT,
        refresh_token: FAKE_RT,
        access_token_expires_at: now + 8 * 3600_000,
        refresh_token_issued_at: now - 26 * DAY,
      },
    });

    const { dir, logFile } = makeStubHrvOnPath({
      refreshStdout: "- CÒN HẠN 200001 (Ok Shop)\n- CÒN HẠN 200002 (Warn Shop)",
    });
    const env = { PATH: `${dir}${path.delimiter}${process.env.PATH || ""}` };

    const rExp = runCheck(["--auth-file", expStore], env);
    assert.equal(rExp.code, 3);
    assert.deepEqual(JSON.parse(rExp.stdout).summary, { total: 2, ok: 1, expiring: 1, invalid_grant: 0 });

    const rOk = runCheck(["--auth-file", expStore, "--org", "200001", "--no-refresh"], env);
    assert.equal(rOk.code, 0);
    assert.deepEqual(JSON.parse(rOk.stdout).summary, { total: 1, ok: 1, expiring: 0, invalid_grant: 0 });
    const calls = fs.readFileSync(logFile, "utf8").trim().split(/\r?\n/);
    assert.equal(calls.length, 1, "--no-refresh must not call stub hrv");

    const rMissing = runCheck(["--auth-file", expStore, "--org", "999999", "--no-refresh"], env);
    assert.equal(rMissing.code, 1);
    assert.equal(JSON.parse(rMissing.stdout).orgs[0].status, "invalid_grant");
  });

  test("resolveHrvEntry resolves Windows npm hrv entry to node directly and honors PATH stub first", () => {
    if (process.platform !== "win32") return;
    const fakeEntry = path.win32.join("C:\\FakeAppData", "npm", "node_modules", "@local", "haravan-theme-ops-cli", "dist", "index.js");
    const direct = resolveHrvEntry("hrv", { APPDATA: "C:\\FakeAppData" }, (p) => p === fakeEntry);
    assert.deepEqual(direct, { mode: "node", target: fakeEntry });

    const stubDir = "C:\\StubBin";
    const npmDir = "C:\\FakeAppData\\npm";
    const stubCmd = path.win32.join(stubDir, "hrv.cmd");
    const npmCmd = path.win32.join(npmDir, "hrv.cmd");
    const exists = (p) => p === stubCmd || p === npmCmd || p === fakeEntry;

    assert.deepEqual(resolveHrvEntry("hrv", { APPDATA: "C:\\FakeAppData", PATH: `${stubDir};${npmDir}` }, exists), {
      mode: "shell",
      target: stubCmd,
    });
    assert.deepEqual(resolveHrvEntry("hrv", { APPDATA: "C:\\FakeAppData", PATH: `${npmDir};${stubDir}` }, exists), {
      mode: "node",
      target: fakeEntry,
    });
  });
});
