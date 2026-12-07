import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { resolveHrvEntry } from "../../scripts/leader/hrv-clean-login.mjs";
import {
  WRONG_FOREGROUND_WINDOW,
  detectTurnstileChallengeText,
  isHaravanAccountUrl,
  isHaravanLoginUrl,
  isHaravanOtpUrl,
  validateForegroundWindow,
} from "../../scripts/leader/win-chrome-input.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPT = path.join(REPO, "scripts", "leader", "hrv-clean-login.mjs");
const OTP_FETCH = path.join(REPO, "scripts", "leader", "otp-fetch.mjs");
const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), "hrv-clean-auto-"));
const servers = new Set();

after(() => {
  for (const s of servers) {
    s.closeAllConnections?.();
    s.close();
  }
  fs.rmSync(TEMP, { recursive: true, force: true });
});

let seq = 0;
// A mock OTP must outlast the child's own start-up: under load the script reads its t0 seconds after the test queued
// the code, and the Worker only answers codes newer than t0.
const newerThanAnySince = () => Date.now() + 10 * 60_000;
const READ_KEY = "r".repeat(40);

async function multiAccountWorker(buckets) {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(req.url);
    const u = new URL(req.url, "http://127.0.0.1");
    const acc = u.searchParams.get("account") || "services";
    const list = buckets[acc] || [];
    const since = Number(u.searchParams.get("since") || "0");
    const idx = list.findIndex((item) => item.receivedAt > since && (!item.when || item.when()));
    res.writeHead(200, { "content-type": "application/json" });
    if (idx < 0) {
      res.end(JSON.stringify({ found: false, serverNow: Date.now() }));
      return;
    }
    const [hit] = list.splice(idx, 1);
    res.end(JSON.stringify({ found: true, otp: hit.otp, receivedAt: hit.receivedAt, serverNow: Date.now() }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  servers.add(server);
  return { url: `http://127.0.0.1:${server.address().port}`, seen, close: () => server.close() };
}

function makeFakeHrv({ finishOnPaste = false, clipFile = null, lifetimeMs = 30_000, exitCode = 0 } = {}) {
  const id = ++seq;
  const bin = path.join(TEMP, `fake-hrv-${id}.js`);
  const marker = path.join(TEMP, `hrv-marker-${id}.txt`);
  fs.writeFileSync(
    bin,
    `const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(marker)}, process.argv.slice(2).join(' '));
console.log('Listening on http://localhost:9999/login');
${
  finishOnPaste && clipFile
    ? `const clipPath = ${JSON.stringify(clipFile)};
const timer = setInterval(() => {
  if (fs.existsSync(clipPath) && fs.readFileSync(clipPath, 'utf8') === '') {
    clearInterval(timer);
    setTimeout(() => process.exit(0), 50);
  }
}, 40);`
    : ""
}
setTimeout(() => process.exit(${exitCode}), ${lifetimeMs});
`,
  );
  return { bin, marker };
}

function writeMockDriver(scenario, traceFile, clipFile) {
  const id = ++seq;
  const driverPath = path.join(TEMP, `mock-driver-${id}.mjs`);
  fs.writeFileSync(
    driverPath,
    `import * as fs from "node:fs";
const scenario = ${JSON.stringify(scenario)};
const traceFile = ${JSON.stringify(traceFile)};
const clipFile = ${JSON.stringify(clipFile)};
const trace = { created: null, calls: [], step: "login", typedEmail: null, pasted: false, clipAtPaste: null, closed: false };
const flush = () => fs.writeFileSync(traceFile, JSON.stringify(trace));

export async function createDriver(ctx) {
  trace.created = { account: ctx.account, email: ctx.email, userDataDir: ctx.userDataDir };
  let step = scenario.initialStep || "login";
  let turnstilePolls = 0;
  let findCalls = 0;
  let activateCalls = 0;
  let activeHwnd = "1001";
  let isActivated = true;
  flush();
  return {
    async findWindow() {
      findCalls += 1;
      if (Array.isArray(scenario.findWindowHwnds) && scenario.findWindowHwnds.length > 0) {
        activeHwnd = String(scenario.findWindowHwnds[Math.min(findCalls - 1, scenario.findWindowHwnds.length - 1)]);
      }
      trace.calls.push("findWindow");
      trace.step = step;
      flush();
      return { found: true, hwnd: activeHwnd, pid: 4242, allowedPids: [4242], title: "Đăng nhập - Haravan", url: "https://accounts.haravan.com/Account/Login" };
    },
    async activateWindow(hwnd) {
      activateCalls += 1;
      trace.calls.push("activateWindow:" + hwnd);
      trace.step = step;
      if (typeof scenario.activateSucceedsOnAttempt === "number") {
        const ok = activateCalls >= scenario.activateSucceedsOnAttempt;
        isActivated = ok;
        flush();
        return {
          ok: true,
          activated: ok,
          foregroundHwnd: ok ? String(hwnd) : "9999",
          foregroundPid: ok ? 4242 : 8888,
          title: ok ? "Đăng nhập - Haravan" : "",
          url: ok ? "https://accounts.haravan.com/Account/Login" : "",
        };
      }
      if (scenario.activateNeverSucceeds) {
        isActivated = false;
        flush();
        return {
          ok: true,
          activated: false,
          foregroundHwnd: "9999",
          foregroundPid: 8888,
          title: "",
          url: "",
        };
      }
      flush();
      return { ok: true };
    },
    async inspect(hwnd, { includeDocProbe = false } = {}) {
      trace.calls.push("inspect:" + step + ":" + includeDocProbe);
      let fgHwnd = activeHwnd;
      let fgPid = 4242;
      let url = step === "otp" ? "https://accounts.haravan.com/account/verify-otp" : "https://accounts.haravan.com/Account/Login";
      let title = "Đăng nhập - Haravan";
      let turnstileChallenge = false;
      if (!isActivated && step === "login") {
        fgHwnd = "9999";
        fgPid = 8888;
      }
      if (scenario.wrongBeforeEmail === "hwnd" && step === "login") fgHwnd = "9999";
      if (scenario.wrongBeforeEmail === "pid" && step === "login") fgPid = 7777;
      if (scenario.wrongBeforeEmail === "url" && step === "login") {
        url = "https://example.com/phishing";
        title = "Example";
      }
      if (scenario.wrongBeforePaste === "hwnd" && step === "otp") fgHwnd = "9999";
      if (scenario.wrongBeforePaste === "url" && step === "otp") {
        url = "https://other-site.example";
        title = "Other";
      }
      if (scenario.wrongBeforePaste === "empty-url-haravan-title" && step === "otp") {
        url = "";
        title = "Đăng nhập - Haravan";
      }
      if (scenario.turnstileOn === "initial" && step === "login") turnstileChallenge = true;
      if (scenario.turnstileOn === "after-submit" && step === "submitted") turnstileChallenge = true;
      if (scenario.turnstileOn === "after-paste" && step === "post-paste") {
        url = "https://accounts.haravan.com/account/verify-otp";
        turnstileChallenge = true;
      }
      if (scenario.turnstileClearsAfterPolls && step === scenario.turnstileClearsAfterPolls.fromStep) {
        turnstilePolls += 1;
        if (turnstilePolls <= scenario.turnstileClearsAfterPolls.polls) {
          turnstileChallenge = true;
        } else {
          step = scenario.turnstileClearsAfterPolls.nextStep;
          url = step === "otp" ? "https://accounts.haravan.com/account/verify-otp" : "https://accounts.haravan.com/Account/Login";
        }
      }
      trace.step = step;
      flush();
      return {
        ok: true,
        allowedPids: [4242],
        foregroundHwnd: fgHwnd,
        foregroundPid: fgPid,
        title,
        url,
        hasEmailInput: step === "login",
        otpInputCount: step === "otp" ? 6 : 1,
        focusedInDocument: true,
        hasConsentButton: false,
        turnstileChallenge,
      };
    },
    async focusDocumentInput(hwnd, kind) {
      trace.calls.push("focus:" + kind);
      trace.step = step;
      flush();
      return { ok: true };
    },
    async typeEmailAndSubmit({ hwnd, allowedPids, email }) {
      trace.calls.push("typeEmailAndSubmit:" + email);
      trace.typedEmail = email;
      if (scenario.turnstileClearsAfterPolls?.fromStep === "submitted") step = "submitted";
      else step = scenario.stayOnLoginAfterSubmit || scenario.turnstileOn === "after-submit" ? "submitted" : "otp";
      trace.step = step;
      flush();
      return { ok: true, code: "OK" };
    },
    async pasteOtp({ hwnd, allowedPids }) {
      trace.calls.push("pasteOtp");
      trace.pasted = true;
      trace.clipAtPaste = fs.existsSync(clipFile) ? fs.readFileSync(clipFile, "utf8") : null;
      if (scenario.turnstileOn === "after-paste") step = "post-paste";
      trace.step = step;
      flush();
      return { ok: true, code: "OK" };
    },
    async pressEnter() {
      trace.calls.push("pressEnter");
      trace.step = step;
      flush();
      return { ok: true, code: "OK" };
    },
    async clickConsentIfPresent() {
      trace.calls.push("clickConsent");
      trace.step = step;
      flush();
      return { ok: true };
    },
    async closeChromeAndQuit() {
      trace.calls.push("closeChromeAndQuit");
      trace.closed = true;
      flush();
    },
  };
}
`,
  );
  return driverPath;
}

function runCleanLogin(args, extraEnv = {}) {
  const id = ++seq;
  const clipFile = extraEnv.OTP_FETCH_CLIPBOARD_FILE ?? path.join(TEMP, `clip-${id}.txt`);
  const lockFile = extraEnv.OTP_FETCH_LOCK_FILE ?? path.join(TEMP, `lock-${id}.lock`);
  const envFile = extraEnv.OTP_FETCH_ENV_FILE ?? path.join(TEMP, `absent-${id}.env`);
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], {
      cwd: TEMP,
      env: {
        ...process.env,
        ANTIFAN_SECRET_OTP_INBOX_URL: "",
        ANTIFAN_SECRET_OTP_INBOX_KEY: "",
        OTP_FETCH_ENV_FILE: envFile,
        OTP_FETCH_CLIPBOARD_FILE: clipFile,
        OTP_FETCH_POLL_MS: "50",
        OTP_FETCH_LOCK_FILE: lockFile,
        HRV_CLEAN_LOGIN_OTP_FETCH: OTP_FETCH,
        HRV_CLEAN_LOGIN_SKIP_CHROME_SPAWN: "1",
        ...extraEnv,
      },
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => {
      const events = stdout
        .split(/\r?\n/)
        .filter(Boolean)
        .map((l) => {
          try {
            return JSON.parse(l);
          } catch {
            return { raw: l };
          }
        });
      resolve({
        code,
        stdout,
        stderr,
        events,
        clip: fs.existsSync(clipFile) ? fs.readFileSync(clipFile, "utf8") : null,
        clipFile,
        lockFile,
      });
    });
  });
}

describe("win-chrome-input pure verifiers", () => {
  test("URL matchers accept only accounts.haravan.com and detect OTP/login paths", () => {
    assert.equal(isHaravanAccountUrl("https://accounts.haravan.com/Account/Login?ReturnUrl=/x"), true);
    assert.equal(isHaravanAccountUrl("accounts.haravan.com/account/verify-otp"), true);
    assert.equal(isHaravanOtpUrl("accounts.haravan.com/account/verify-otp"), true);
    assert.equal(isHaravanLoginUrl("https://accounts.haravan.com/Account/Login"), true);

    assert.equal(isHaravanAccountUrl("https://accounts.haravan.com.evil.io/Account/Login"), false);
    assert.equal(isHaravanAccountUrl("https://evil.io/accounts.haravan.com"), false);
    assert.equal(isHaravanAccountUrl(""), false);
  });

  test("validateForegroundWindow enforces HWND, PID and URL/title", () => {
    const base = {
      expectedHwnd: "1001",
      allowedPids: [4242],
      foregroundHwnd: "1001",
      foregroundPid: 4242,
      title: "Đăng nhập - Haravan",
      url: "accounts.haravan.com/Account/Login",
    };
    assert.deepEqual(validateForegroundWindow(base), { ok: true });
    assert.equal(validateForegroundWindow({ ...base, foregroundHwnd: "2002" }).code, WRONG_FOREGROUND_WINDOW);
    assert.equal(validateForegroundWindow({ ...base, foregroundPid: 9999 }).code, WRONG_FOREGROUND_WINDOW);
    assert.equal(validateForegroundWindow({ ...base, url: "https://google.com" }).code, WRONG_FOREGROUND_WINDOW);
    assert.equal(validateForegroundWindow({ ...base, url: "", title: "New Tab" }).code, WRONG_FOREGROUND_WINDOW);
    assert.deepEqual(validateForegroundWindow({ ...base, url: "", title: "Đăng nhập - Haravan" }), { ok: true });
    assert.equal(
      validateForegroundWindow({ ...base, url: "", title: "Đăng nhập - Haravan", requireUrl: true }).code,
      WRONG_FOREGROUND_WINDOW,
      "C2: requireUrl rejects empty omnibox URL even when title mentions Haravan",
    );
  });

  test("detectTurnstileChallengeText identifies interactive challenge cues", () => {
    assert.equal(detectTurnstileChallengeText(["Verify you are human"]), true);
    assert.equal(detectTurnstileChallengeText(["Xác minh bạn là con người"]), true);
    assert.equal(detectTurnstileChallengeText(["Đăng nhập bằng email"]), false);
  });
});

describe("hrv-clean-login auto-input & multi-account scenarios", () => {
  test("(a) account selection defaults to services, accepts support, and rejects unknown values", async () => {
    const defDry = await runCleanLogin(["--job", "acc-def", "--chrome-path", process.execPath, "--dry-run"]);
    assert.equal(defDry.code, 0);
    assert.equal(defDry.events[0].account, "services");
    assert.equal(defDry.events[0].email, "services@f1genz.com");

    const supDry = await runCleanLogin(["--job", "acc-sup", "--account", "support", "--chrome-path", process.execPath, "--dry-run"]);
    assert.equal(supDry.code, 0);
    assert.equal(supDry.events[0].account, "support");
    assert.equal(supDry.events[0].email, "support@f1genz.com");

    const bad = await runCleanLogin(["--job", "acc-bad", "--account", "other"]);
    assert.equal(bad.code, 2);
    assert.equal(bad.events[0].status, "USAGE");
  });

  test("(b, c, d) types selected account email, reads isolated OTP for that account only, pastes via OS driver, and clears clipboard immediately", async () => {
    const SUPPORT_OTP = "948271";
    const SERVICES_OTP = "112233";
    const nowFuture = newerThanAnySince();
    const w = await multiAccountWorker({
      services: [{ otp: SERVICES_OTP, receivedAt: nowFuture }],
      support: [{ otp: SUPPORT_OTP, receivedAt: nowFuture }],
    });
    const id = ++seq;
    const clipFile = path.join(TEMP, `clip-ok-${id}.txt`);
    const traceFile = path.join(TEMP, `trace-ok-${id}.json`);
    const driverPath = writeMockDriver({}, traceFile, clipFile);
    const { bin, marker } = makeFakeHrv({ finishOnPaste: true, clipFile });

    const r = await runCleanLogin(
      ["--job", "full-support", "--account", "support", "--org", "200001226892", "--chrome-path", process.execPath, "--timeout-sec", "15", "--turnstile-wait-sec", "5"],
      {
        ANTIFAN_SECRET_OTP_INBOX_URL: w.url,
        ANTIFAN_SECRET_OTP_INBOX_KEY: READ_KEY,
        HRV_BIN: bin,
        HRV_CLEAN_LOGIN_OS_DRIVER: driverPath,
        OTP_FETCH_CLIPBOARD_FILE: clipFile,
      },
    );
    w.close();

    assert.equal(r.code, 0, r.stdout + r.stderr);
    const trace = JSON.parse(fs.readFileSync(traceFile, "utf8"));
    assert.equal(trace.typedEmail, "support@f1genz.com");
    assert.equal(trace.pasted, true);
    assert.equal(trace.clipAtPaste, SUPPORT_OTP, "support OTP was in clipboard during OS paste");
    assert.equal(trace.closed, true, "launched Chrome was closed cleanly");
    assert.equal(r.clip, "", "clipboard must be cleared right after paste");
    assert.equal(fs.existsSync(r.lockFile), false, "lock must be released");
    assert.equal(fs.readFileSync(marker, "utf8"), "login --no-open --org 200001226892");

    assert.ok(w.seen.every((u) => u.includes("account=support")), `must only query support: ${JSON.stringify(w.seen)}`);
    assert.ok(!r.stdout.includes(SUPPORT_OTP) && !r.stderr.includes(SUPPORT_OTP), "OTP must never appear in stdout/stderr");
    assert.ok(!r.stdout.includes(READ_KEY) && !r.stderr.includes(READ_KEY), "read key must never appear in stdout/stderr");

    const statuses = r.events.map((e) => e.status);
    assert.ok(statuses.includes("EMAIL_SUBMITTED"));
    assert.ok(statuses.includes("OTP_COPIED_TO_CLIPBOARD"));
    assert.ok(statuses.includes("OTP_PASTED"));
    assert.equal(statuses[statuses.length - 1], "LOGIN_OK");
  });

  test("(e1) wrong HWND/PID before typing email stops immediately with WRONG_FOREGROUND_WINDOW (exit 6) and sends zero keys", async () => {
    for (const badKind of ["hwnd", "pid", "url"]) {
      const id = ++seq;
      const clipFile = path.join(TEMP, `clip-wrong-${id}.txt`);
      const traceFile = path.join(TEMP, `trace-wrong-${id}.json`);
      const driverPath = writeMockDriver({ wrongBeforeEmail: badKind }, traceFile, clipFile);
      const { bin } = makeFakeHrv();

      const r = await runCleanLogin(
        ["--job", `wrong-${badKind}`, "--chrome-path", process.execPath, "--timeout-sec", "10", "--turnstile-wait-sec", "2"],
        {
          ANTIFAN_SECRET_OTP_INBOX_URL: "http://127.0.0.1:9",
          ANTIFAN_SECRET_OTP_INBOX_KEY: READ_KEY,
          HRV_BIN: bin,
          HRV_CLEAN_LOGIN_OS_DRIVER: driverPath,
          OTP_FETCH_CLIPBOARD_FILE: clipFile,
        },
      );

      assert.equal(r.code, 6, `${badKind}: ${r.stdout}`);
      const trace = JSON.parse(fs.readFileSync(traceFile, "utf8"));
      assert.equal(trace.typedEmail, null, "must send zero keystrokes on wrong window");
      assert.equal(trace.pasted, false);
      assert.equal(trace.closed, true);
      assert.equal(fs.existsSync(r.lockFile), false);
      assert.equal(r.events[r.events.length - 1].status, WRONG_FOREGROUND_WINDOW);
    }
  });

  test("(e2) focus/URL mismatch right before pasting OTP clears clipboard immediately, does not paste, and exits 6", async () => {
    const OTP = "773311";
    const w = await multiAccountWorker({ services: [{ otp: OTP, receivedAt: newerThanAnySince() }] });
    const id = ++seq;
    const clipFile = path.join(TEMP, `clip-paste-wrong-${id}.txt`);
    const traceFile = path.join(TEMP, `trace-paste-wrong-${id}.json`);
    const driverPath = writeMockDriver({ wrongBeforePaste: "hwnd" }, traceFile, clipFile);
    const { bin } = makeFakeHrv();

    const r = await runCleanLogin(
      ["--job", "wrong-paste", "--chrome-path", process.execPath, "--timeout-sec", "15", "--turnstile-wait-sec", "5"],
      {
        ANTIFAN_SECRET_OTP_INBOX_URL: w.url,
        ANTIFAN_SECRET_OTP_INBOX_KEY: READ_KEY,
        HRV_BIN: bin,
        HRV_CLEAN_LOGIN_OS_DRIVER: driverPath,
        OTP_FETCH_CLIPBOARD_FILE: clipFile,
      },
    );
    w.close();

    assert.equal(r.code, 6, r.stdout + r.stderr);
    const trace = JSON.parse(fs.readFileSync(traceFile, "utf8"));
    assert.equal(trace.typedEmail, "services@f1genz.com");
    assert.equal(trace.pasted, false, "must NOT paste OTP when foreground window changed");
    assert.equal(trace.calls.filter((c) => c.startsWith("activateWindow:")).length, 1, "must NOT re-steal focus before pasting OTP");
    assert.equal(trace.closed, true);
    assert.equal(r.clip, "", "clipboard must still be cleared immediately");
    assert.equal(fs.existsSync(r.lockFile), false);
    assert.equal(r.events[r.events.length - 1].status, WRONG_FOREGROUND_WINDOW);
    assert.ok(!r.stdout.includes(OTP));
  });

  test("(f) Turnstile challenge stops immediately, cleans up everything, and prints NEEDS_HUMAN_TURNSTILE (exit 4)", async () => {
    for (const mode of ["initial", "after-submit", "timeout-held"]) {
      const w = await multiAccountWorker({ services: [] });
      const id = ++seq;
      const clipFile = path.join(TEMP, `clip-ts-${id}.txt`);
      const traceFile = path.join(TEMP, `trace-ts-${id}.json`);
      const scenario =
        mode === "timeout-held"
          ? { stayOnLoginAfterSubmit: true }
          : { turnstileOn: mode };
      const driverPath = writeMockDriver(scenario, traceFile, clipFile);
      const { bin } = makeFakeHrv({ lifetimeMs: 60_000 });
      const started = Date.now();

      const r = await runCleanLogin(
        ["--job", `ts-${mode}`, "--chrome-path", process.execPath, "--timeout-sec", "20", "--turnstile-wait-sec", "1"],
        {
          ANTIFAN_SECRET_OTP_INBOX_URL: w.url,
          ANTIFAN_SECRET_OTP_INBOX_KEY: READ_KEY,
          HRV_BIN: bin,
          HRV_CLEAN_LOGIN_OS_DRIVER: driverPath,
          OTP_FETCH_CLIPBOARD_FILE: clipFile,
        },
      );
      w.close();

      assert.equal(r.code, 4, `${mode}: ${r.stdout}`);
      assert.ok(Date.now() - started < 10_000, `${mode} should stop promptly without waiting full timeout`);
      const trace = JSON.parse(fs.readFileSync(traceFile, "utf8"));
      assert.equal(trace.pasted, false);
      assert.equal(trace.closed, true);
      assert.equal(
        r.clip,
        mode === "initial" ? null : "",
        mode === "initial" ? "nothing written to clipboard" : "clipboard cleared on early exit after pendingOtp started (C4)",
      );
      assert.equal(fs.existsSync(r.lockFile), false, "lock released");
      const last = r.events[r.events.length - 1];
      assert.equal(last.status, "NEEDS_HUMAN_TURNSTILE");
    }
  });

  test("(C2) empty Chrome omnibox URL before OTP paste rejects despite Haravan title, clears clipboard, and exits 6", async () => {
    const OTP = "661188";
    const w = await multiAccountWorker({ services: [{ otp: OTP, receivedAt: newerThanAnySince() }] });
    const id = ++seq;
    const clipFile = path.join(TEMP, `clip-c2-${id}.txt`);
    const traceFile = path.join(TEMP, `trace-c2-${id}.json`);
    const driverPath = writeMockDriver({ wrongBeforePaste: "empty-url-haravan-title" }, traceFile, clipFile);
    const { bin } = makeFakeHrv();

    const r = await runCleanLogin(
      ["--job", "c2-empty-url", "--chrome-path", process.execPath, "--timeout-sec", "15", "--turnstile-wait-sec", "5"],
      {
        ANTIFAN_SECRET_OTP_INBOX_URL: w.url,
        ANTIFAN_SECRET_OTP_INBOX_KEY: READ_KEY,
        HRV_BIN: bin,
        HRV_CLEAN_LOGIN_OS_DRIVER: driverPath,
        OTP_FETCH_CLIPBOARD_FILE: clipFile,
      },
    );
    w.close();

    assert.equal(r.code, 6, r.stdout + r.stderr);
    const trace = JSON.parse(fs.readFileSync(traceFile, "utf8"));
    assert.equal(trace.pasted, false, "must NOT paste OTP when address bar URL is empty even with Haravan title");
    assert.equal(trace.closed, true);
    assert.equal(r.clip, "");
    assert.equal(fs.existsSync(r.lockFile), false);
    assert.equal(r.events[r.events.length - 1].status, WRONG_FOREGROUND_WINDOW);
  });

  test("(C3) Turnstile appearing in post-paste wait loop stops immediately, cleans up, and exits 4 (NEEDS_HUMAN_TURNSTILE)", async () => {
    const OTP = "332299";
    const w = await multiAccountWorker({ services: [{ otp: OTP, receivedAt: newerThanAnySince() }] });
    const id = ++seq;
    const clipFile = path.join(TEMP, `clip-c3-${id}.txt`);
    const traceFile = path.join(TEMP, `trace-c3-${id}.json`);
    const driverPath = writeMockDriver({ turnstileOn: "after-paste" }, traceFile, clipFile);
    const { bin } = makeFakeHrv({ lifetimeMs: 60_000 });
    const started = Date.now();

    const r = await runCleanLogin(
      ["--job", "c3-post-paste-ts", "--chrome-path", process.execPath, "--timeout-sec", "25", "--turnstile-wait-sec", "5"],
      {
        ANTIFAN_SECRET_OTP_INBOX_URL: w.url,
        ANTIFAN_SECRET_OTP_INBOX_KEY: READ_KEY,
        HRV_BIN: bin,
        HRV_CLEAN_LOGIN_OS_DRIVER: driverPath,
        OTP_FETCH_CLIPBOARD_FILE: clipFile,
      },
    );
    w.close();

    assert.equal(r.code, 4, r.stdout + r.stderr);
    assert.ok(Date.now() - started < 10_000, "must abort immediately when Turnstile appears after paste");
    const trace = JSON.parse(fs.readFileSync(traceFile, "utf8"));
    assert.equal(trace.pasted, true);
    assert.equal(trace.closed, true);
    assert.equal(r.clip, "");
    assert.equal(fs.existsSync(r.lockFile), false);
    assert.equal(r.events[r.events.length - 1].status, "NEEDS_HUMAN_TURNSTILE");
  });

  test("(C4) killing pendingOtp on early exit clears clipboard even if child wrote OTP right before termination", async () => {
    const id = ++seq;
    const clipFile = path.join(TEMP, `clip-c4-${id}.txt`);
    const traceFile = path.join(TEMP, `trace-c4-${id}.json`);
    const raceOtpFetch = path.join(TEMP, `race-otp-fetch-${id}.mjs`);
    fs.writeFileSync(
      raceOtpFetch,
      `import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--since")) {
  if (process.env.OTP_FETCH_CLIPBOARD_FILE) fs.writeFileSync(process.env.OTP_FETCH_CLIPBOARD_FILE, "554433");
  setTimeout(() => {}, 30000);
} else {
  const r = spawnSync(process.execPath, [${JSON.stringify(OTP_FETCH)}, ...args], { env: process.env, stdio: "inherit" });
  process.exitCode = r.status ?? 3;
}
`,
    );
    const driverPath = writeMockDriver({ turnstileOn: "after-submit" }, traceFile, clipFile);
    const { bin } = makeFakeHrv({ lifetimeMs: 60_000 });

    const r = await runCleanLogin(
      ["--job", "c4-race-clear", "--chrome-path", process.execPath, "--timeout-sec", "15", "--turnstile-wait-sec", "2"],
      {
        HRV_BIN: bin,
        HRV_CLEAN_LOGIN_OTP_FETCH: raceOtpFetch,
        HRV_CLEAN_LOGIN_OS_DRIVER: driverPath,
        OTP_FETCH_CLIPBOARD_FILE: clipFile,
      },
    );

    assert.equal(r.code, 4, r.stdout + r.stderr);
    assert.equal(r.clip, "", "clipboard must be cleared after pendingOtp.kill() on early exit");
    assert.equal(fs.existsSync(r.lockFile), false);
    assert.equal(r.events[r.events.length - 1].status, "NEEDS_HUMAN_TURNSTILE");
  });

  test("(f2) when page advances to OTP (Turnstile passed) but otp-inbox has no code, exits 1 with OTP_TIMEOUT", async () => {
    const w = await multiAccountWorker({ support: [] });
    const id = ++seq;
    const clipFile = path.join(TEMP, `clip-otptimeout-${id}.txt`);
    const traceFile = path.join(TEMP, `trace-otptimeout-${id}.json`);
    const driverPath = writeMockDriver({}, traceFile, clipFile);
    const { bin } = makeFakeHrv({ lifetimeMs: 60_000 });

    const r = await runCleanLogin(
      ["--job", "otp-timeout", "--account", "support", "--chrome-path", process.execPath, "--timeout-sec", "1", "--turnstile-wait-sec", "1"],
      {
        ANTIFAN_SECRET_OTP_INBOX_URL: w.url,
        ANTIFAN_SECRET_OTP_INBOX_KEY: READ_KEY,
        HRV_BIN: bin,
        HRV_CLEAN_LOGIN_OS_DRIVER: driverPath,
        OTP_FETCH_CLIPBOARD_FILE: clipFile,
      },
    );
    w.close();

    assert.equal(r.code, 1, r.stdout + r.stderr);
    const last = r.events[r.events.length - 1];
    assert.equal(last.status, "OTP_TIMEOUT");
    assert.equal(last.account, "support");
    assert.equal(fs.existsSync(r.lockFile), false);
  });

  test("resolveHrvEntry resolves Windows npm hrv entry to node directly and clean exit does not wait for long-lived hrv child", async () => {
    const fakeEntry = path.win32.join("C:\\FakeAppData", "npm", "node_modules", "@local", "haravan-theme-ops-cli", "dist", "index.js");
    const r = resolveHrvEntry("hrv", { APPDATA: "C:\\FakeAppData" }, (p) => p === fakeEntry);
    if (process.platform === "win32") {
      assert.deepEqual(r, { mode: "node", target: fakeEntry });
    }
    const id = ++seq;
    const clipFile = path.join(TEMP, `clip-fastexit-${id}.txt`);
    const traceFile = path.join(TEMP, `trace-fastexit-${id}.json`);
    const driverPath = writeMockDriver({ wrongBeforeEmail: "hwnd" }, traceFile, clipFile);
    const { bin } = makeFakeHrv({ lifetimeMs: 60_000 });
    const tStart = Date.now();
    const res = await runCleanLogin(
      ["--job", "fast-stop", "--chrome-path", process.execPath, "--timeout-sec", "15", "--turnstile-wait-sec", "5"],
      {
        HRV_BIN: bin,
        HRV_CLEAN_LOGIN_OS_DRIVER: driverPath,
        OTP_FETCH_CLIPBOARD_FILE: clipFile,
      },
    );
    assert.equal(res.code, 6);
    assert.ok(Date.now() - tStart < 5000, "stopping hrv child must exit immediately without hanging");
  });

  function makeStubHrvOnPath({
    clipFile = null,
    selectCode = 0,
    selectStdout = "",
    infoCode = 0,
    infoStdout = null,
    infoStderr = "",
    loginLeakText = "",
  } = {}) {
    const id = ++seq;
    const binDir = path.join(TEMP, `stub-path-${id}`);
    fs.mkdirSync(binDir, { recursive: true });
    const logFile = path.join(TEMP, `stub-hrv-log-${id}.jsonl`);
    const jsPath = path.join(binDir, "stub-hrv-impl.cjs");
    const cmdPath = path.join(binDir, process.platform === "win32" ? "hrv.cmd" : "hrv");
    fs.writeFileSync(
      jsPath,
      `const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ cwd: process.cwd(), args }) + "\\n");
if (args[0] === "login") {
  console.log("Listening on http://localhost:9999/login");
  ${loginLeakText ? `console.error(${JSON.stringify(loginLeakText)});` : ""}
  const clipPath = ${JSON.stringify(clipFile)};
  if (clipPath) {
    const t = setInterval(() => {
      if (fs.existsSync(clipPath) && fs.readFileSync(clipPath, "utf8") === "") {
        clearInterval(t);
        setTimeout(() => process.exit(0), 40);
      }
    }, 35);
  } else {
    setTimeout(() => process.exit(0), 200);
  }
} else if (args[0] === "select") {
  const out = ${JSON.stringify(selectStdout)};
  if (out) process.stdout.write(out + "\\n");
  process.exit(${selectCode});
} else if (args[0] === "theme" && args[1] === "info") {
  const err = ${JSON.stringify(infoStderr)};
  if (err) process.stderr.write(err + "\\n");
  const out = ${JSON.stringify(infoStdout)};
  if (out !== null) {
    process.stdout.write(out + "\\n");
  } else {
    const binding = JSON.parse(fs.readFileSync(path.join(process.cwd(), ".haravan-cli_local.json"), "utf8"));
    process.stdout.write(JSON.stringify({ theme_id: Number(binding.theme_id), name: "Purity", role: "main", org_id: binding.org_id }) + "\\n");
  }
  process.exit(${infoCode});
} else {
  process.exit(0);
}
`,
    );
    fs.writeFileSync(
      cmdPath,
      process.platform === "win32" ? `@echo off\r\nnode "${jsPath}" %*\r\n` : `#!/bin/sh\nexec node "${jsPath}" "$@"\n`,
      { mode: 0o755 },
    );
    return { binDir, cmdPath, logFile };
  }

  test("resolveHrvEntry honors stub hrv.cmd ahead of %APPDATA%\\npm on PATH", () => {
    if (process.platform !== "win32") return;
    const stubDir = "C:\\StubBin";
    const npmDir = "C:\\FakeAppData\\npm";
    const stubCmd = path.win32.join(stubDir, "hrv.cmd");
    const npmCmd = path.win32.join(npmDir, "hrv.cmd");
    const npmEntry = path.win32.join(npmDir, "node_modules", "@local", "haravan-theme-ops-cli", "dist", "index.js");
    const exists = (p) => p === stubCmd || p === npmCmd || p === npmEntry;

    const rStub = resolveHrvEntry("hrv", { APPDATA: "C:\\FakeAppData", PATH: `${stubDir};${npmDir}` }, exists);
    assert.deepEqual(rStub, { mode: "shell", target: stubCmd });

    const rNpm = resolveHrvEntry("hrv", { APPDATA: "C:\\FakeAppData", PATH: `${npmDir};${stubDir}` }, exists);
    assert.deepEqual(rNpm, { mode: "node", target: npmEntry });
  });

  test("post-login verification runs hrv select + hrv theme info via PATH stub and emits POST_LOGIN_VERIFIED + verified LOGIN_OK", async () => {
    const OTP = "445566";
    const w = await multiAccountWorker({ services: [{ otp: OTP, receivedAt: newerThanAnySince() }] });
    const id = ++seq;
    const clipFile = path.join(TEMP, `clip-postverify-${id}.txt`);
    const traceFile = path.join(TEMP, `trace-postverify-${id}.json`);
    const projectDir = path.join(TEMP, `theme-proj-${id}`);
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(path.join(projectDir, ".haravan-cli_local.json"), JSON.stringify({ org_id: "200001226892", theme_id: "1001525013" }));

    const driverPath = writeMockDriver({}, traceFile, clipFile);
    const { binDir, logFile } = makeStubHrvOnPath({ clipFile });

    const r = await runCleanLogin(
      ["--job", "post-verify-ok", "--cwd", projectDir, "--chrome-path", process.execPath, "--timeout-sec", "15", "--turnstile-wait-sec", "5"],
      {
        ANTIFAN_SECRET_OTP_INBOX_URL: w.url,
        ANTIFAN_SECRET_OTP_INBOX_KEY: READ_KEY,
        PATH: `${binDir}${path.delimiter}${process.env.PATH || ""}`,
        HRV_CLEAN_LOGIN_OS_DRIVER: driverPath,
        OTP_FETCH_CLIPBOARD_FILE: clipFile,
      },
    );
    w.close();

    assert.equal(r.code, 0, r.stdout + r.stderr);
    const cmds = fs.readFileSync(logFile, "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.deepEqual(cmds.map((c) => c.args), [
      ["login", "--no-open", "--org", "200001226892"],
      ["select", "200001226892"],
      ["theme", "info", "--json"],
    ]);
    assert.equal(path.resolve(cmds[1].cwd), path.resolve(projectDir));
    assert.equal(path.resolve(cmds[2].cwd), path.resolve(projectDir));
    const verifiedEvt = r.events.find((e) => e.status === "POST_LOGIN_VERIFIED");
    assert.ok(verifiedEvt);
    assert.equal(verifiedEvt.themeId, "1001525013");
    assert.equal(verifiedEvt.role, "main");
    const last = r.events[r.events.length - 1];
    assert.equal(last.status, "LOGIN_OK");
    assert.equal(last.verified, true);
    assert.equal(last.orgId, "200001226892");
    assert.equal(last.themeId, "1001525013");
    assert.equal(last.role, "main");
    assert.ok(!r.stdout.includes(OTP) && !r.stdout.includes(READ_KEY));
  });

  test("post-login verification fails honestly (exit 7 VERIFY_FAILED) on select error or exit-0 theme info failure, and scrubs leaked tokens", async () => {
    const fakeJwt = ["eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9", "eyJzdWIiOiIxMjM0NTYifQ", "sig_part_secret"].join(".");
    const fakeOpaque = "tok_opaque_secret_value_1234567890abcdef";
    for (const mode of ["select-fail", "theme-info-silent-exit0"]) {
      const OTP = "778899";
      const w = await multiAccountWorker({ services: [{ otp: OTP, receivedAt: newerThanAnySince() }] });
      const id = ++seq;
      const clipFile = path.join(TEMP, `clip-vfail-${id}.txt`);
      const traceFile = path.join(TEMP, `trace-vfail-${id}.json`);
      const projectDir = path.join(TEMP, `theme-vfail-${id}`);
      fs.mkdirSync(projectDir, { recursive: true });
      fs.writeFileSync(path.join(projectDir, ".haravan-cli_local.json"), JSON.stringify({ org_id: "200001226892", theme_id: "1001525013" }));

      const driverPath = writeMockDriver({}, traceFile, clipFile);
      const { binDir } = makeStubHrvOnPath(
        mode === "select-fail"
          ? {
              clipFile,
              selectCode: 1,
              selectStdout: `Lỗi khi đọc auth file: access_token=${fakeJwt} Set-Cookie: sid=secret_cookie ${fakeOpaque}`,
            }
          : {
              clipFile,
              infoCode: 0,
              infoStdout: `Không lấy được thông tin theme. Bearer ${fakeOpaque} cookie=ck_secret_123 ${fakeJwt}`,
            },
      );

      const r = await runCleanLogin(
        ["--job", `vfail-${mode}`, "--cwd", projectDir, "--chrome-path", process.execPath, "--timeout-sec", "15", "--turnstile-wait-sec", "5"],
        {
          ANTIFAN_SECRET_OTP_INBOX_URL: w.url,
          ANTIFAN_SECRET_OTP_INBOX_KEY: READ_KEY,
          PATH: `${binDir}${path.delimiter}${process.env.PATH || ""}`,
          HRV_CLEAN_LOGIN_OS_DRIVER: driverPath,
          OTP_FETCH_CLIPBOARD_FILE: clipFile,
        },
      );
      w.close();

      assert.equal(r.code, 7, `${mode}: ${r.stdout}`);
      const last = r.events[r.events.length - 1];
      assert.equal(last.status, "VERIFY_FAILED");
      assert.equal(last.step, mode === "select-fail" ? "select" : "theme-info");
      for (const secret of [OTP, READ_KEY, fakeJwt, fakeOpaque, "secret_cookie", "ck_secret_123"]) {
        assert.equal(r.stdout.includes(secret), false, `${mode} must redact ${secret}`);
        assert.equal(r.stderr.includes(secret), false, `${mode} stderr must redact ${secret}`);
      }
    }
  });

  test("ORG_MISMATCH rejects mismatched --org and .haravan-cli_local.json org_id before locking or launching", async () => {
    const id = ++seq;
    const projectDir = path.join(TEMP, `theme-mismatch-${id}`);
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(path.join(projectDir, ".haravan-cli_local.json"), JSON.stringify({ org_id: "200001226892", theme_id: "1001525013" }));

    const r = await runCleanLogin(["--job", "org-mismatch", "--org", "999999", "--cwd", projectDir, "--chrome-path", process.execPath]);
    assert.equal(r.code, 2);
    assert.equal(r.events[0].status, "ORG_MISMATCH");
    assert.equal(r.events[0].bindingOrgId, "200001226892");
    assert.equal(fs.existsSync(r.lockFile), false);
  });

  test("--wait-human passively waits for owner to clear Turnstile (never touching Turnstile), then completes OTP + post-login verify", async () => {
    for (const phase of ["initial", "submitted"]) {
      const OTP = "246810";
      const id = ++seq;
      const clipFile = path.join(TEMP, `clip-wh-${id}.txt`);
      const traceFile = path.join(TEMP, `trace-wh-${id}.json`);
      const projectDir = path.join(TEMP, `theme-wh-${id}`);
      fs.mkdirSync(projectDir, { recursive: true });
      fs.writeFileSync(path.join(projectDir, ".haravan-cli_local.json"), JSON.stringify({ org_id: "200001226892", theme_id: "1001525013" }));

      const w = await multiAccountWorker({
        services: [
          {
            otp: OTP,
            receivedAt: newerThanAnySince(),
            when: () => {
              if (!fs.existsSync(traceFile)) return false;
              const t = JSON.parse(fs.readFileSync(traceFile, "utf8"));
              if (phase === "initial") return Boolean(t.typedEmail);
              return t.step === "otp";
            },
          },
        ],
      });

      const driverPath = writeMockDriver(
        {
          turnstileClearsAfterPolls:
            phase === "initial"
              ? { fromStep: "login", polls: 2, nextStep: "login" }
              : { fromStep: "submitted", polls: 2, nextStep: "otp" },
        },
        traceFile,
        clipFile,
      );
      const { binDir } = makeStubHrvOnPath({ clipFile });

      const r = await runCleanLogin(
        ["--job", `wh-${phase}`, "--cwd", projectDir, "--wait-human", "--chrome-path", process.execPath, "--timeout-sec", "20", "--turnstile-wait-sec", "2"],
        {
          ANTIFAN_SECRET_OTP_INBOX_URL: w.url,
          ANTIFAN_SECRET_OTP_INBOX_KEY: READ_KEY,
          PATH: `${binDir}${path.delimiter}${process.env.PATH || ""}`,
          HRV_CLEAN_LOGIN_OS_DRIVER: driverPath,
          OTP_FETCH_CLIPBOARD_FILE: clipFile,
        },
      );
      w.close();

      assert.equal(r.code, 0, `${phase}: ${r.stdout + r.stderr}`);
      const statuses = r.events.map((e) => e.status);
      assert.ok(statuses.includes("WAITING_HUMAN_TURNSTILE"), `${phase} should emit WAITING_HUMAN_TURNSTILE`);
      assert.ok(statuses.includes("POST_LOGIN_VERIFIED"));
      assert.equal(statuses[statuses.length - 1], "LOGIN_OK");
      assert.equal(r.events[r.events.length - 1].verified, true);
      assert.equal(r.clip, "");
      assert.equal(fs.existsSync(r.lockFile), false);

      const trace = JSON.parse(fs.readFileSync(traceFile, "utf8"));
      assert.equal(trace.typedEmail, "services@f1genz.com");
      assert.equal(trace.pasted, true);
      assert.equal(trace.clipAtPaste, OTP);
      assert.ok(!r.stdout.includes(OTP) && !r.stdout.includes(READ_KEY));
    }
  });

  test("activateWindow retries on initial activation, updates targetHwnd from findWindow, and succeeds on attempt 2", async () => {
    const OTP = "515253";
    const w = await multiAccountWorker({ services: [{ otp: OTP, receivedAt: Date.now() + 5000 }] });
    const id = ++seq;
    const clipFile = path.join(TEMP, `clip-act-retry-${id}.txt`);
    const traceFile = path.join(TEMP, `trace-act-retry-${id}.json`);
    const driverPath = writeMockDriver(
      { activateSucceedsOnAttempt: 2, findWindowHwnds: ["1001", "2002"] },
      traceFile,
      clipFile,
    );
    const { bin } = makeFakeHrv({ finishOnPaste: true, clipFile });

    const r = await runCleanLogin(
      ["--job", "act-retry-ok", "--chrome-path", process.execPath, "--timeout-sec", "15", "--turnstile-wait-sec", "5"],
      {
        ANTIFAN_SECRET_OTP_INBOX_URL: w.url,
        ANTIFAN_SECRET_OTP_INBOX_KEY: READ_KEY,
        HRV_BIN: bin,
        HRV_CLEAN_LOGIN_OS_DRIVER: driverPath,
        OTP_FETCH_CLIPBOARD_FILE: clipFile,
      },
    );
    w.close();

    assert.equal(r.code, 0, r.stdout + r.stderr);
    const trace = JSON.parse(fs.readFileSync(traceFile, "utf8"));
    const actCalls = trace.calls.filter((c) => c.startsWith("activateWindow:"));
    assert.deepEqual(actCalls, ["activateWindow:1001", "activateWindow:2002"]);
    assert.equal(trace.typedEmail, "services@f1genz.com");
    assert.equal(trace.pasted, true);
    assert.equal(trace.clipAtPaste, OTP);
    assert.equal(trace.closed, true);
    assert.equal(r.clip, "");
    assert.equal(fs.existsSync(r.lockFile), false);
    assert.equal(r.events[r.events.length - 1].status, "LOGIN_OK");
    assert.ok(!r.stdout.includes(OTP) && !r.stdout.includes(READ_KEY));
  });

  test("activateWindow failing all 3 initial attempts stops with WRONG_FOREGROUND_WINDOW (exit 6) and sends zero keys", async () => {
    const id = ++seq;
    const clipFile = path.join(TEMP, `clip-act-fail-${id}.txt`);
    const traceFile = path.join(TEMP, `trace-act-fail-${id}.json`);
    const driverPath = writeMockDriver({ activateNeverSucceeds: true }, traceFile, clipFile);
    const { bin } = makeFakeHrv();

    const r = await runCleanLogin(
      ["--job", "act-retry-fail", "--chrome-path", process.execPath, "--timeout-sec", "15", "--turnstile-wait-sec", "2"],
      {
        ANTIFAN_SECRET_OTP_INBOX_URL: "http://127.0.0.1:9",
        ANTIFAN_SECRET_OTP_INBOX_KEY: READ_KEY,
        HRV_BIN: bin,
        HRV_CLEAN_LOGIN_OS_DRIVER: driverPath,
        OTP_FETCH_CLIPBOARD_FILE: clipFile,
      },
    );

    assert.equal(r.code, 6, r.stdout + r.stderr);
    const trace = JSON.parse(fs.readFileSync(traceFile, "utf8"));
    const actCalls = trace.calls.filter((c) => c.startsWith("activateWindow:"));
    assert.deepEqual(actCalls, ["activateWindow:1001", "activateWindow:1001", "activateWindow:1001"]);
    assert.equal(trace.typedEmail, null, "must send zero keystrokes when initial activation fails");
    assert.equal(trace.pasted, false);
    assert.equal(trace.closed, true);
    assert.equal(fs.existsSync(r.lockFile), false);
    const last = r.events[r.events.length - 1];
    assert.equal(last.status, WRONG_FOREGROUND_WINDOW);
    assert.equal(last.step, "pre-email");
  });
});
