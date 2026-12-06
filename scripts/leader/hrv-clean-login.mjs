#!/usr/bin/env node
// hrv-clean-login.mjs - sign in to Haravan through a CLEAN desktop Chrome (no CDP, no Electron), auto-type the selected
// account email, fetch the Zoho-delivered OTP via otp-fetch.mjs, paste it into Chrome using OS-level SendInput/UIA with
// strict foreground HWND+PID+URL checks before every keystroke, and clear the clipboard immediately after pasting.
//
// Why: accounts.haravan.com sits behind Cloudflare Turnstile, which reads an Electron WebContentsView or a CDP-driven tab as a bot.
// A real Chrome launched with no remote-debugging switch is what it expects. This script never solves, clicks or bypasses Turnstile:
// if Turnstile presents an interactive challenge or holds the form, it stops immediately, cleans up and reports NEEDS_HUMAN_TURNSTILE.
//
//   node hrv-clean-login.mjs --job <name> [--account services|support] [--org <orgId>] [--chrome-path <chrome.exe>]
//                            [--timeout-sec <n, default 240>] [--turnstile-wait-sec <n, default 15>]
//                            [--no-chrome] [--dry-run] [--help]
//
// Exit: 0 signed in | 1 `hrv login` / auto-input failed or timed out | 2 usage / no Chrome / helper not configured
//       | 3 otp-fetch failed (Worker refused, clipboard, lock file) | 4 NEEDS_HUMAN_TURNSTILE
//       | 5 login lock held by another job (or lost) | 6 WRONG_FOREGROUND_WINDOW.
//
// Env: OTP_FETCH_LOCK_FILE / OTP_FETCH_* pass through to otp-fetch untouched. Test seams: HRV_BIN (hrv executable; a .js/.mjs/.cjs path runs under
// node), HRV_CLEAN_LOGIN_OTP_FETCH (otp-fetch script path), HRV_CLEAN_LOGIN_OS_DRIVER (module exporting createDriver),
// HRV_CLEAN_LOGIN_SKIP_CHROME_SPAWN=1 (test only with mock OS driver).

import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ACCOUNTS, DEFAULT_ACCOUNT, parseAccount } from "./otp-fetch.mjs";
import {
  WRONG_FOREGROUND_WINDOW,
  createWindowsChromeDriver,
  isHaravanAccountUrl,
  isHaravanOtpUrl,
  validateForegroundWindow,
} from "./win-chrome-input.mjs";

const DEFAULT_OTP_FETCH = path.join(path.dirname(fileURLToPath(import.meta.url)), "otp-fetch.mjs");
const DEFAULT_TIMEOUT_S = 240;
const MIN_TIMEOUT_S = 1;
/** `hrv login` itself gives up after 300 s; waiting longer than that for a code is waiting for a dead listener. */
const MAX_TIMEOUT_S = 290;
const DEFAULT_TURNSTILE_WAIT_S = 15;
const MIN_TURNSTILE_WAIT_S = 1;
const MAX_TURNSTILE_WAIT_S = 60;
const DEFAULT_LOGIN_URL = "http://localhost:9999/login";
const HRV_READY_WAIT_MS = 15_000;
const WINDOW_FIND_WAIT_MS = 20_000;
const LOGIN_RENDER_WAIT_MS = 15_000;
/** Chrome switches that would turn the browser into the thing Turnstile looks for. */
const FORBIDDEN_CHROME_SWITCH = /^--(?:remote-debugging|enable-automation|headless|auto-open-devtools|disable-blink-features)/i;

const USAGE = `usage: node hrv-clean-login.mjs --job <name> [--account services|support] [--org <orgId>] [--chrome-path <path>] [--timeout-sec <${MIN_TIMEOUT_S}-${MAX_TIMEOUT_S}, default ${DEFAULT_TIMEOUT_S}>] [--turnstile-wait-sec <${MIN_TURNSTILE_WAIT_S}-${MAX_TURNSTILE_WAIT_S}, default ${DEFAULT_TURNSTILE_WAIT_S}>] [--no-chrome] [--dry-run] [--help]`;

const emit = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
/** A timer that never keeps the process alive: it only bounds a race, the children own the event loop. */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms).unref());

function envWithoutElectronRunAsNode(baseEnv = process.env) {
  const clean = { ...baseEnv };
  delete clean.ELECTRON_RUN_AS_NODE;
  return clean;
}

export function parseArgs(argv) {
  const flags = {
    job: null,
    account: DEFAULT_ACCOUNT,
    org: null,
    chromePath: null,
    timeoutSec: DEFAULT_TIMEOUT_S,
    turnstileWaitSec: DEFAULT_TURNSTILE_WAIT_S,
    noChrome: false,
    dryRun: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") flags.help = true;
    else if (a === "--dry-run") flags.dryRun = true;
    else if (a === "--no-chrome") flags.noChrome = true;
    else if (a === "--account") {
      const v = parseAccount(argv[++i]);
      if (!v) return { error: `--account must be one of: ${Object.keys(ACCOUNTS).join(", ")}` };
      flags.account = v;
    } else if (a === "--job") {
      const v = argv[++i];
      if (v === undefined || !/^[\w.-]{1,80}$/.test(v)) return { error: "--job needs the job name (letters, digits, . _ -)" };
      flags.job = v;
    } else if (a === "--org") {
      const v = argv[++i];
      if (v === undefined || !/^\d{1,20}$/.test(v)) return { error: "--org needs a numeric org id" };
      flags.org = v;
    } else if (a === "--chrome-path") {
      const v = argv[++i];
      if (v === undefined || v.trim() === "") return { error: "--chrome-path needs a path" };
      flags.chromePath = v;
    } else if (a === "--timeout-sec") {
      const v = argv[++i];
      if (v === undefined || !/^\d+$/.test(v) || Number(v) < MIN_TIMEOUT_S || Number(v) > MAX_TIMEOUT_S) {
        return { error: `--timeout-sec needs a whole number from ${MIN_TIMEOUT_S} to ${MAX_TIMEOUT_S}` };
      }
      flags.timeoutSec = Number(v);
    } else if (a === "--turnstile-wait-sec") {
      const v = argv[++i];
      if (v === undefined || !/^\d+$/.test(v) || Number(v) < MIN_TURNSTILE_WAIT_S || Number(v) > MAX_TURNSTILE_WAIT_S) {
        return { error: `--turnstile-wait-sec needs a whole number from ${MIN_TURNSTILE_WAIT_S} to ${MAX_TURNSTILE_WAIT_S}` };
      }
      flags.turnstileWaitSec = Number(v);
    } else return { error: `unknown argument ${a.startsWith("-") ? a : "(positional)"}` };
  }
  if (!flags.help && flags.job === null) return { error: "--job <name> is required: your job id; it names the login lock owner" };
  return { flags };
}

/** The Chrome to launch: the explicit path (must exist), else the usual Windows install locations. null when none is found. */
export function resolveChromePath(explicit, env = process.env, exists = fs.existsSync) {
  if (explicit) return exists(explicit) ? explicit : null;
  const roots = [env.ProgramFiles, env["ProgramFiles(x86)"], env.LOCALAPPDATA].filter(Boolean);
  for (const root of roots) {
    const candidate = path.win32.join(root, "Google", "Chrome", "Application", "chrome.exe");
    if (exists(candidate)) return candidate;
  }
  return null;
}

/** Chrome arguments for the clean sign-in window. Throws on any switch that would attach a debugger or flag automation. */
export function buildChromeArgs(userDataDir, url) {
  const args = [`--user-data-dir=${userDataDir}`, "--no-first-run", "--no-default-browser-check", "--new-window", url];
  const bad = args.find((a) => FORBIDDEN_CHROME_SWITCH.test(a));
  if (bad) throw new Error(`refusing Chrome switch ${bad.split("=")[0]}: the sign-in browser must stay a plain desktop Chrome`);
  return args;
}

function otpFetchPath(env) {
  return env.HRV_CLEAN_LOGIN_OTP_FETCH || DEFAULT_OTP_FETCH;
}

/** Last JSON object on a stdout capture, or {}. */
function lastJson(text) {
  const lines = String(text).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const v = JSON.parse(lines[i]);
      if (v && typeof v === "object") return v;
    } catch {}
  }
  return {};
}

/** One quick otp-fetch call (lock / now / clear / unlock). */
function otpSync(script, args, env) {
  const r = spawnSync(process.execPath, [script, ...args], { env, encoding: "utf8", windowsHide: true, shell: false });
  return { code: r.status ?? 3, json: lastJson(r.stdout ?? ""), spawnError: r.error ? String(r.error.code ?? "error") : undefined };
}

/** The otp-fetch poll, async so it can race `hrv login`. `kill()` ends only this child. */
function otpWait(script, args, env) {
  const child = spawn(process.execPath, [script, ...args], { env, stdio: ["ignore", "pipe", "ignore"], windowsHide: true, shell: false });
  let out = "";
  let settled = false;
  child.stdout.on("data", (d) => (out += d));
  const done = new Promise((resolve) => {
    child.on("error", () => {
      settled = true;
      resolve({ code: 3, json: {} });
    });
    child.on("close", (code) => {
      settled = true;
      resolve({ code: code ?? 3, json: lastJson(out) });
    });
  });
  return {
    done,
    kill: () => {
      if (!settled) {
        try {
          child.kill();
        } catch {}
      }
      try {
        child.stdout?.destroy();
      } catch {}
    },
  };
}

/** Resolve `hrv` to its JS entry on Windows when installed under %APPDATA%\npm so we spawn node directly (clean stop, no cmd.exe orphan). */
export function resolveHrvEntry(bin = "hrv", env = process.env, exists = fs.existsSync) {
  if (/\.(?:mjs|cjs|js)$/i.test(bin)) return { mode: "node", target: bin };
  if (process.platform === "win32" && /^hrv(?:\.cmd)?$/i.test(path.basename(bin)) && env.APPDATA) {
    const npmEntry = path.win32.join(env.APPDATA, "npm", "node_modules", "@local", "haravan-theme-ops-cli", "dist", "index.js");
    if (exists(npmEntry)) return { mode: "node", target: npmEntry };
  }
  return { mode: "shell", target: bin };
}

/** `hrv login --no-open [--org id]`. Its output is read for readiness only and never printed. */
function startHrv(org, env) {
  const bin = env.HRV_BIN || "hrv";
  const resolved = resolveHrvEntry(bin, env);
  const args = ["login", "--no-open", ...(org ? ["--org", org] : [])];
  const child =
    resolved.mode === "node"
      ? spawn(process.execPath, [resolved.target, ...args], { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, shell: false })
      : // Every argument is fixed or validated above (numeric org), so a shell for the .cmd shim on Windows adds no injection surface.
        spawn(resolved.target, args, { env: envWithoutElectronRunAsNode(env), stdio: ["ignore", "pipe", "pipe"], windowsHide: true, shell: process.platform === "win32" });
  let seen = "";
  let ready;
  const readyPromise = new Promise((resolve) => (ready = resolve));
  const onData = (d) => {
    seen = (seen + d).slice(-4000);
    if (/localhost:\d+|\/login/i.test(seen)) ready(true);
  };
  child.stdout.on("data", onData);
  child.stderr.on("data", onData);
  const done = new Promise((resolve) => {
    child.on("error", () => {
      ready(false);
      resolve({ code: 127 });
    });
    child.on("close", (code) => {
      ready(false);
      resolve({ code: code ?? 1 });
    });
  });
  let exited = false;
  done.then(() => (exited = true));
  const stop = () => {
    if (exited) return;
    if (resolved.mode === "shell" && process.platform === "win32" && child.pid) {
      try {
        spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, shell: false });
      } catch {}
    }
    try {
      child.kill();
    } catch {}
    try {
      child.stdout?.destroy();
      child.stderr?.destroy();
    } catch {}
  };
  return { done, ready: readyPromise, stop };
}

function launchChrome(chromePath, url, env = process.env) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hrv-clean-login-chrome-"));
  if (env.HRV_CLEAN_LOGIN_SKIP_CHROME_SPAWN === "1") {
    return { userDataDir, pid: 0 };
  }
  const child = spawn(chromePath, buildChromeArgs(userDataDir, url), {
    env: envWithoutElectronRunAsNode(env),
    detached: true,
    stdio: "ignore",
    windowsHide: false,
    shell: false,
  });
  child.on("error", () => {});
  child.unref();
  return { userDataDir, pid: child.pid ?? 0 };
}

async function resolveDriverFactory(env, deps) {
  if (typeof deps?.createDriver === "function") return deps.createDriver;
  if (env.HRV_CLEAN_LOGIN_OS_DRIVER) {
    const mod = await import(pathToFileURL(path.resolve(env.HRV_CLEAN_LOGIN_OS_DRIVER)).href);
    if (typeof mod?.createDriver !== "function") throw new Error("HRV_CLEAN_LOGIN_OS_DRIVER must export createDriver");
    return mod.createDriver;
  }
  return createWindowsChromeDriver;
}

async function verifyTargetForeground(driver, hwnd, allowedPids, { includeDocProbe = true, requireUrl = false } = {}) {
  const ins = await driver.inspect(hwnd, { includeDocProbe });
  const pids = Array.isArray(ins.allowedPids) && ins.allowedPids.length > 0 ? ins.allowedPids : allowedPids;
  const verdict = validateForegroundWindow({
    expectedHwnd: hwnd,
    allowedPids: pids,
    foregroundHwnd: ins.foregroundHwnd,
    foregroundPid: ins.foregroundPid,
    title: ins.title,
    url: ins.url,
    requireUrl,
  });
  return { ins, pids, verdict };
}

export async function main(argv = process.argv.slice(2), env = process.env, deps = {}) {
  const parsed = parseArgs(argv);
  if (parsed.error) {
    emit({ status: "USAGE", error: parsed.error, usage: USAGE });
    return 2;
  }
  const { flags } = parsed;
  if (flags.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const otpScript = otpFetchPath(env);
  const chromePath = flags.noChrome ? null : resolveChromePath(flags.chromePath, env);
  const email = ACCOUNTS[flags.account];

  if (flags.dryRun) {
    emit({
      status: "DRY_RUN",
      job: flags.job,
      account: flags.account,
      email,
      orgId: flags.org,
      timeoutSec: flags.timeoutSec,
      turnstileWaitSec: flags.turnstileWaitSec,
      otpFetch: otpScript,
      lockFile: env.OTP_FETCH_LOCK_FILE ?? null,
      hrvCommand: `hrv login --no-open${flags.org ? ` --org ${flags.org}` : ""}`,
      chrome: flags.noChrome ? { launch: false } : { launch: true, path: chromePath, chromeArgs: chromePath ? buildChromeArgs("<temp user-data-dir>", DEFAULT_LOGIN_URL) : null },
      steps: [
        "otp-fetch --lock",
        "hrv login --no-open",
        flags.noChrome ? "(no browser launched)" : "launch clean Chrome",
        ...(flags.noChrome ? [] : ["verify foreground HWND+PID+URL", "otp-fetch --now", "OS SendInput email + Enter", "watch Turnstile / verify-otp"]),
        `otp-fetch --since t0 --account ${flags.account} --wait`,
        ...(flags.noChrome ? [] : ["verify foreground HWND+PID+URL", "OS SendInput Ctrl+V OTP", "otp-fetch --clear immediately"]),
        "otp-fetch --unlock",
      ],
      ...(!flags.noChrome && !chromePath ? { warning: flags.chromePath ? "chrome-path does not exist" : "no Chrome install found; pass --chrome-path or --no-chrome" } : {}),
    });
    return flags.noChrome || chromePath ? 0 : 2;
  }
  if (!flags.noChrome && !chromePath) {
    emit({ status: "NEEDS_CHROME", error: flags.chromePath ? "chrome-path does not exist" : "no Chrome install found; pass --chrome-path or --no-chrome" });
    return 2;
  }

  const lock = otpSync(otpScript, ["--lock", "--job", flags.job], env);
  if (lock.code !== 0) {
    emit({ status: lock.code === 4 ? "LOGIN_LOCK_HELD" : "OTP_HELPER_ERROR", step: "lock", code: lock.code, ...(lock.json.holder ? { holder: lock.json.holder } : {}), ...(lock.json.error ? { error: String(lock.json.error).slice(0, 200) } : {}) });
    return lock.code === 4 ? 5 : lock.code === 2 ? 2 : 3;
  }

  let clipboardTouched = false;
  let hrv = null;
  let pendingOtp = null;
  let driver = null;
  let targetHwnd = "0";
  let userDataDir = "";

  try {
    const deadline = Date.now() + flags.timeoutSec * 1000;
    const prewarmDriverPromise = !flags.noChrome
      ? resolveDriverFactory(env, deps).then((factory) => factory({ launchedPid: 0, userDataDir: "", account: flags.account, email }))
      : null;
    if (prewarmDriverPromise) prewarmDriverPromise.catch(() => {});

    hrv = startHrv(flags.org, env);
    const hrvReady = await Promise.race([hrv.ready, sleep(HRV_READY_WAIT_MS).then(() => null)]);
    if (hrvReady === false) {
      if (prewarmDriverPromise) driver = await prewarmDriverPromise.catch(() => null);
      const exit = await hrv.done;
      emit({ status: "HRV_LOGIN_FAILED", reason: "hrv login exited before a browser could use it", code: exit.code });
      return 1;
    }

    if (flags.noChrome) {
      const now = otpSync(otpScript, ["--now"], env);
      const t0 = Number(now.json.now);
      if (now.code !== 0 || !Number.isFinite(t0)) {
        emit({ status: "OTP_HELPER_ERROR", step: "now", code: now.code });
        return 3;
      }
      emit({ status: "LOGIN_URL_READY", account: flags.account, url: DEFAULT_LOGIN_URL, note: "open it in a clean desktop Chrome (no remote debugging); no browser was launched" });
      pendingOtp = otpWait(otpScript, ["--since", String(t0), "--account", flags.account, "--job", flags.job, "--wait", String(Math.max(1, Math.floor((deadline - Date.now()) / 1000)))], env);
      clipboardTouched = true;
      const first = await Promise.race([pendingOtp.done.then((r) => ({ kind: "otp", ...r })), hrv.done.then((r) => ({ kind: "hrv", ...r }))]);

      if (first.kind === "hrv") {
        pendingOtp.kill();
        if (first.code === 0) {
          emit({ status: "LOGIN_OK", account: flags.account, otpUsed: false });
          return 0;
        }
        emit({ status: "HRV_LOGIN_FAILED", code: first.code });
        return 1;
      }
      if (first.code === 0 && first.json.found === true) {
        clipboardTouched = true;
        emit({ status: "OTP_COPIED_TO_CLIPBOARD", account: flags.account, len: first.json.len ?? null, ageSec: first.json.ageSec ?? null });
        const outcome = await Promise.race([hrv.done.then((r) => ({ kind: "hrv", ...r })), sleep(Math.max(1000, deadline - Date.now())).then(() => ({ kind: "timeout" }))]);
        if (outcome.kind === "hrv" && outcome.code === 0) {
          emit({ status: "LOGIN_OK", account: flags.account, otpUsed: true });
          return 0;
        }
        emit(outcome.kind === "timeout" ? { status: "LOGIN_TIMEOUT", reason: "OTP was copied but hrv login did not finish in time" } : { status: "HRV_LOGIN_FAILED", code: outcome.code });
        return 1;
      }
      if (first.code === 1) {
        emit({
          status: "NEEDS_HUMAN_TURNSTILE",
          account: flags.account,
          reason: `no OTP arrived within ${flags.timeoutSec}s: the Haravan sign-in page is probably holding a Cloudflare Turnstile check (no code is sent until a person clears it). This script does not touch it.`,
          waitedSec: first.json.waitedSec ?? null,
        });
        return 4;
      }
      emit({ status: first.code === 4 ? "LOGIN_LOCK_HELD" : "OTP_HELPER_ERROR", step: "since", code: first.code, ...(first.json.error ? { error: String(first.json.error).slice(0, 200) } : {}) });
      return first.code === 4 ? 5 : first.code === 2 ? 2 : 3;
    }

    // ---- Clean desktop Chrome + OS-level SendInput / UIA flow ----
    const launched = launchChrome(chromePath, DEFAULT_LOGIN_URL, env);
    userDataDir = launched.userDataDir;
    emit({ status: "CHROME_LAUNCHED", account: flags.account, url: DEFAULT_LOGIN_URL, remoteDebugging: false });

    driver = await prewarmDriverPromise;
    driver.setTarget?.({ launchedPid: launched.pid, userDataDir });

    let allowedPids = launched.pid ? [launched.pid] : [];
    const findDeadline = Math.min(deadline, Date.now() + WINDOW_FIND_WAIT_MS);
    let hrvEarly = null;
    while (Date.now() < findDeadline) {
      const hit = await driver.findWindow();
      if (hit?.found && hit.hwnd) {
        targetHwnd = String(hit.hwnd);
        if (Array.isArray(hit.allowedPids) && hit.allowedPids.length) allowedPids = hit.allowedPids;
        else if (hit.pid) allowedPids = [Number(hit.pid)];
        break;
      }
      const race = await Promise.race([hrv.done.then((r) => ({ kind: "hrv", ...r })), sleep(250).then(() => null)]);
      if (race?.kind === "hrv") {
        hrvEarly = race;
        break;
      }
    }
    if (hrvEarly) {
      if (hrvEarly.code === 0) {
        emit({ status: "LOGIN_OK", account: flags.account, otpUsed: false });
        return 0;
      }
      emit({ status: "HRV_LOGIN_FAILED", code: hrvEarly.code });
      return 1;
    }
    if (!targetHwnd || targetHwnd === "0") {
      emit({ status: "AUTO_INPUT_FAILED", step: "find-window", reason: "launched Chrome window did not appear in time" });
      return 1;
    }

    await driver.activateWindow(targetHwnd);

    // Wait for redirect from localhost:9999/login -> accounts.haravan.com and login form readiness.
    const renderDeadline = Math.min(deadline, Date.now() + LOGIN_RENDER_WAIT_MS);
    let initialState = null;
    while (Date.now() < renderDeadline) {
      const race = await Promise.race([hrv.done.then((r) => ({ kind: "hrv", ...r })), sleep(1).then(() => null)]);
      if (race?.kind === "hrv") {
        if (race.code === 0) {
          emit({ status: "LOGIN_OK", account: flags.account, otpUsed: false });
          return 0;
        }
        emit({ status: "HRV_LOGIN_FAILED", code: race.code });
        return 1;
      }
      initialState = await verifyTargetForeground(driver, targetHwnd, allowedPids, { includeDocProbe: true });
      allowedPids = initialState.pids;
      if (initialState.ins.turnstileChallenge) {
        emit({ status: "NEEDS_HUMAN_TURNSTILE", account: flags.account, reason: "Cloudflare Turnstile interactive challenge detected before email entry; stopping without touching it." });
        return 4;
      }
      if (initialState.verdict.ok && (initialState.ins.hasEmailInput || isHaravanOtpUrl(initialState.ins.url) || initialState.ins.otpInputCount >= 4)) {
        break;
      }
      const sameWindow = String(initialState.ins.foregroundHwnd) === String(targetHwnd) && allowedPids.map(Number).includes(Number(initialState.ins.foregroundPid));
      const curUrl = String(initialState.ins.url || "").trim();
      const waitingRedirect = sameWindow && (!curUrl || /^(?:https?:\/\/)?(?:localhost|127\.0\.0\.1)(?::\d+)?\//i.test(curUrl) || isHaravanAccountUrl(curUrl));
      if (!waitingRedirect) {
        break;
      }
      await sleep(300);
    }

    if (!initialState || !initialState.verdict.ok) {
      emit({
        status: WRONG_FOREGROUND_WINDOW,
        step: "pre-email",
        reason: initialState?.verdict?.reason || "target Chrome window is not in foreground on accounts.haravan.com",
      });
      return 6;
    }

    const alreadyOnOtp = isHaravanOtpUrl(initialState.ins.url) || initialState.ins.otpInputCount >= 4;
    let t0;
    if (!alreadyOnOtp) {
      if (!initialState.ins.hasEmailInput) {
        emit({ status: "AUTO_INPUT_FAILED", step: "locate-email-input", reason: "email input field not detected on accounts.haravan.com" });
        return 1;
      }
      const focused = await driver.focusDocumentInput(targetHwnd, "email");
      if (!focused?.ok) {
        const recheck = await verifyTargetForeground(driver, targetHwnd, allowedPids, { includeDocProbe: false });
        if (!recheck.verdict.ok) {
          emit({ status: WRONG_FOREGROUND_WINDOW, step: "focus-email", reason: recheck.verdict.reason });
          return 6;
        }
        emit({ status: "AUTO_INPUT_FAILED", step: "focus-email", reason: "could not focus email input inside page document" });
        return 1;
      }

      const now = otpSync(otpScript, ["--now"], env);
      t0 = Number(now.json.now);
      if (now.code !== 0 || !Number.isFinite(t0)) {
        emit({ status: "OTP_HELPER_ERROR", step: "now", code: now.code });
        return 3;
      }

      const preType = await verifyTargetForeground(driver, targetHwnd, allowedPids, { includeDocProbe: true });
      allowedPids = preType.pids;
      if (!preType.verdict.ok) {
        emit({ status: WRONG_FOREGROUND_WINDOW, step: "before-type-email", reason: preType.verdict.reason });
        return 6;
      }
      if (preType.ins.turnstileChallenge) {
        emit({ status: "NEEDS_HUMAN_TURNSTILE", account: flags.account, reason: "Cloudflare Turnstile challenge detected before typing email; stopping without touching it." });
        return 4;
      }

      const typed = await driver.typeEmailAndSubmit({ hwnd: targetHwnd, allowedPids, email });
      if (!typed?.ok) {
        if (typed?.code === WRONG_FOREGROUND_WINDOW) {
          emit({ status: WRONG_FOREGROUND_WINDOW, step: "type-email", reason: typed.reason || "foreground window changed while typing email" });
          return 6;
        }
        emit({ status: "AUTO_INPUT_FAILED", step: "type-email", reason: typed?.code || typed?.reason || "SendInput failed while typing email" });
        return 1;
      }
      emit({ status: "EMAIL_SUBMITTED", account: flags.account });
    } else {
      const now = otpSync(otpScript, ["--now"], env);
      t0 = Number(now.json.now);
      if (now.code !== 0 || !Number.isFinite(t0)) {
        emit({ status: "OTP_HELPER_ERROR", step: "now", code: now.code });
        return 3;
      }
    }

    const otpWaitSec = Math.max(1, Math.floor((deadline - Date.now()) / 1000));
    pendingOtp = otpWait(otpScript, ["--since", String(t0), "--account", flags.account, "--job", flags.job, "--wait", String(otpWaitSec)], env);
    clipboardTouched = true;

    // Phase 1 after submit: verify Turnstile passed and page moved to OTP (or OTP already arrived / hrv finished).
    const turnstileDeadline = Math.min(deadline, Date.now() + flags.turnstileWaitSec * 1000);
    let otpResult = null;
    let passedToOtp = alreadyOnOtp;

    while (!passedToOtp && Date.now() < turnstileDeadline) {
      const race = await Promise.race([
        pendingOtp.done.then((r) => ({ kind: "otp", ...r })),
        hrv.done.then((r) => ({ kind: "hrv", ...r })),
        sleep(350).then(() => ({ kind: "tick" })),
      ]);
      if (race.kind === "hrv") {
        pendingOtp.kill();
        if (race.code === 0) {
          emit({ status: "LOGIN_OK", account: flags.account, otpUsed: false });
          return 0;
        }
        emit({ status: "HRV_LOGIN_FAILED", code: race.code });
        return 1;
      }
      if (race.kind === "otp") {
        otpResult = race;
        break;
      }
      const probe = await driver.inspect(targetHwnd, { includeDocProbe: true });
      if (probe.turnstileChallenge) {
        pendingOtp.kill();
        emit({ status: "NEEDS_HUMAN_TURNSTILE", account: flags.account, reason: "Cloudflare Turnstile challenge appeared after submitting email; stopping without touching it." });
        return 4;
      }
      if (isHaravanOtpUrl(probe.url) || probe.otpInputCount >= 4) {
        passedToOtp = true;
        break;
      }
    }

    if (!otpResult && !passedToOtp) {
      pendingOtp.kill();
      emit({
        status: "NEEDS_HUMAN_TURNSTILE",
        account: flags.account,
        reason: `login form did not advance to OTP within ${flags.turnstileWaitSec}s; Cloudflare Turnstile is likely holding the page. Stopping without touching it.`,
      });
      return 4;
    }

    // Phase 2: wait for OTP from otp-fetch (or hrv completing early).
    if (!otpResult) {
      const first = await Promise.race([
        pendingOtp.done.then((r) => ({ kind: "otp", ...r })),
        hrv.done.then((r) => ({ kind: "hrv", ...r })),
      ]);
      if (first.kind === "hrv") {
        pendingOtp.kill();
        if (first.code === 0) {
          emit({ status: "LOGIN_OK", account: flags.account, otpUsed: false });
          return 0;
        }
        emit({ status: "HRV_LOGIN_FAILED", code: first.code });
        return 1;
      }
      otpResult = first;
    }

    if (otpResult.code === 1) {
      if (passedToOtp) {
        emit({
          status: "OTP_TIMEOUT",
          account: flags.account,
          reason: `page reached OTP verification (Turnstile cleared) but no OTP arrived for ${flags.account} within ${flags.timeoutSec}s (check Zoho webhook for this account).`,
          waitedSec: otpResult.json.waitedSec ?? null,
        });
        return 1;
      }
      emit({
        status: "NEEDS_HUMAN_TURNSTILE",
        account: flags.account,
        reason: `no OTP arrived within ${flags.timeoutSec}s: the Haravan sign-in page may still be holding a Cloudflare Turnstile check. This script does not touch it.`,
        waitedSec: otpResult.json.waitedSec ?? null,
      });
      return 4;
    }
    if (otpResult.code !== 0 || otpResult.json.found !== true) {
      emit({
        status: otpResult.code === 4 ? "LOGIN_LOCK_HELD" : "OTP_HELPER_ERROR",
        step: "since",
        code: otpResult.code,
        ...(otpResult.json.error ? { error: String(otpResult.json.error).slice(0, 200) } : {}),
      });
      return otpResult.code === 4 ? 5 : otpResult.code === 2 ? 2 : 3;
    }

    // OTP is now in the clipboard -> track for guaranteed cleanup in finally.
    clipboardTouched = true;
    emit({ status: "OTP_COPIED_TO_CLIPBOARD", account: flags.account, len: otpResult.json.len ?? null, ageSec: otpResult.json.ageSec ?? null });

    const prePaste = await verifyTargetForeground(driver, targetHwnd, allowedPids, { includeDocProbe: true, requireUrl: true });
    allowedPids = prePaste.pids;
    if (!prePaste.verdict.ok) {
      otpSync(otpScript, ["--clear"], env);
      clipboardTouched = false;
      emit({ status: WRONG_FOREGROUND_WINDOW, step: "before-paste-otp", reason: prePaste.verdict.reason });
      return 6;
    }

    await driver.focusDocumentInput(targetHwnd, "otp");
    const preSendPaste = await verifyTargetForeground(driver, targetHwnd, allowedPids, { includeDocProbe: false, requireUrl: true });
    allowedPids = preSendPaste.pids;
    if (!preSendPaste.verdict.ok) {
      otpSync(otpScript, ["--clear"], env);
      clipboardTouched = false;
      emit({ status: WRONG_FOREGROUND_WINDOW, step: "pre-send-paste", reason: preSendPaste.verdict.reason });
      return 6;
    }

    const pasted = await driver.pasteOtp({ hwnd: targetHwnd, allowedPids });
    if (!pasted?.ok) {
      otpSync(otpScript, ["--clear"], env);
      clipboardTouched = false;
      if (pasted?.code === WRONG_FOREGROUND_WINDOW) {
        emit({ status: WRONG_FOREGROUND_WINDOW, step: "paste-otp", reason: pasted.reason || "foreground window changed before pasting OTP" });
        return 6;
      }
      emit({ status: "AUTO_INPUT_FAILED", step: "paste-otp", reason: pasted?.code || pasted?.reason || "SendInput paste failed" });
      return 1;
    }

    await sleep(150);
    const cleared = otpSync(otpScript, ["--clear"], env);
    if (cleared.code === 0 && cleared.json?.cleared === true) clipboardTouched = false;
    emit({ status: "OTP_PASTED", account: flags.account, len: otpResult.json.len ?? null, clipboardCleared: Boolean(cleared.json?.cleared) });

    // Wait for `hrv login` completion; gently assist Enter/Consent only if foreground stays strictly verified.
    let enterSent = false;
    let consentClicked = false;
    const pasteTime = Date.now();
    while (Date.now() < deadline) {
      const outcome = await Promise.race([
        hrv.done.then((r) => ({ kind: "hrv", ...r })),
        sleep(700).then(() => ({ kind: "tick" })),
      ]);
      if (outcome.kind === "hrv") {
        if (outcome.code === 0) {
          emit({ status: "LOGIN_OK", account: flags.account, otpUsed: true });
          return 0;
        }
        emit({ status: "HRV_LOGIN_FAILED", code: outcome.code });
        return 1;
      }
      let post = null;
      try {
        post = await verifyTargetForeground(driver, targetHwnd, allowedPids, { includeDocProbe: true });
      } catch {}
      if (post?.ins?.turnstileChallenge) {
        emit({ status: "NEEDS_HUMAN_TURNSTILE", account: flags.account, reason: "Cloudflare Turnstile challenge appeared after pasting OTP; stopping without touching it." });
        return 4;
      }
      if (post?.verdict?.ok) {
        if (!enterSent && Date.now() - pasteTime >= 2200 && isHaravanOtpUrl(post.ins.url)) {
          enterSent = true;
          await driver.pressEnter({ hwnd: targetHwnd, allowedPids }).catch(() => {});
        } else if (!consentClicked && post.ins.hasConsentButton && isHaravanAccountUrl(post.ins.url) && !isHaravanOtpUrl(post.ins.url)) {
          consentClicked = true;
          await driver.clickConsentIfPresent({ hwnd: targetHwnd }).catch(() => {});
        }
      }
    }

    emit({ status: "LOGIN_TIMEOUT", reason: "OTP was pasted and clipboard cleared, but hrv login did not finish in time" });
    return 1;
  } finally {
    if (pendingOtp) {
      pendingOtp.kill();
      await Promise.race([pendingOtp.done, sleep(500)]);
    }
    if (clipboardTouched) otpSync(otpScript, ["--clear"], env);
    if (driver) await driver.closeChromeAndQuit(targetHwnd || "0").catch(() => {});
    else if (userDataDir) {
      try {
        fs.rmSync(userDataDir, { recursive: true, force: true });
      } catch {}
    }
    if (hrv) hrv.stop();
    otpSync(otpScript, ["--unlock", "--job", flags.job], env);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  // exitCode, not process.exit(): exiting while a child pipe is closing aborts node on Windows.
  main().then((code) => {
    process.exitCode = code;
  });
}
