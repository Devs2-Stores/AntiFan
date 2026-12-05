#!/usr/bin/env node
// hrv-clean-login.mjs - sign in to Haravan through a CLEAN desktop Chrome (no CDP, no Electron) and hand the Zoho-delivered OTP
// to the clipboard, never to a screen.
//
// Why: accounts.haravan.com sits behind Cloudflare Turnstile, which reads an Electron WebContentsView or a CDP-driven tab as a bot.
// A real Chrome launched with no remote-debugging switch is what it expects. This script wires that Chrome to `hrv login --no-open`
// and to the otp-inbox helper, so a person only has to type the email, tick Turnstile if it shows and paste the code.
//
//   node hrv-clean-login.mjs --job <name> [--org <orgId>] [--chrome-path <chrome.exe>] [--timeout-sec <n, default 240>]
//                            [--no-chrome] [--dry-run] [--help]
//
// Flow (every step runs through scripts/leader/otp-fetch.mjs; this script never reads %USERPROFILE%/.antifan/otp-inbox*.env itself):
//   1. otp-fetch --lock --job <name>        machine-wide login lock (one Haravan login at a time)
//   2. otp-fetch --now                       t0, taken before the sign-in page can send a code
//   3. hrv login --no-open [--org <id>]      waits (CLI limit 300 s) for a browser on http://localhost:9999/login
//   4. clean Chrome, isolated --user-data-dir, never --remote-debugging-*  (skipped by --no-chrome)
//   5. otp-fetch --since t0 --job <name> --wait <timeout-sec>
//        code arrives  -> stdout {status:"OTP_COPIED_TO_CLIPBOARD", len, ageSec}; wait for `hrv login`; otp-fetch --clear
//        no code       -> stdout {status:"NEEDS_HUMAN_TURNSTILE", reason}; exit 4 (a held Turnstile sends no OTP: a person must clear it)
//   6. finally: otp-fetch --clear (when a code was copied), stop the `hrv login` child, otp-fetch --unlock --job <name>
//
// This script never clicks, solves, waits out or bypasses Turnstile or any CAPTCHA: it only starts the browser and waits for a person.
//
// stdout is JSON lines; the OTP, the read key, hrv's own output and any URL hrv prints are never printed.
// Exit: 0 signed in | 1 `hrv login` failed or timed out | 2 usage / no Chrome / helper not configured | 3 otp-fetch failed (Worker refused, clipboard, lock file)
//       | 4 NEEDS_HUMAN_TURNSTILE | 5 login lock held by another job (or lost).
//
// Env: OTP_FETCH_LOCK_FILE / OTP_FETCH_* pass through to otp-fetch untouched. Test seams: HRV_BIN (hrv executable; a .js/.mjs/.cjs path runs under
// node), HRV_CLEAN_LOGIN_OTP_FETCH (otp-fetch script path; default E:/Work/apps/AntiFan/scripts/leader/otp-fetch.mjs).

import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_OTP_FETCH = "E:/Work/apps/AntiFan/scripts/leader/otp-fetch.mjs";
const DEFAULT_TIMEOUT_S = 240;
const MIN_TIMEOUT_S = 1;
/** `hrv login` itself gives up after 300 s; waiting longer than that for a code is waiting for a dead listener. */
const MAX_TIMEOUT_S = 290;
const DEFAULT_LOGIN_URL = "http://localhost:9999/login";
const HRV_READY_WAIT_MS = 15_000;
/** Chrome switches that would turn the browser into the thing Turnstile looks for. */
const FORBIDDEN_CHROME_SWITCH = /^--(?:remote-debugging|enable-automation|headless|auto-open-devtools|disable-blink-features)/i;

const USAGE = `usage: node hrv-clean-login.mjs --job <name> [--org <orgId>] [--chrome-path <path>] [--timeout-sec <${MIN_TIMEOUT_S}-${MAX_TIMEOUT_S}, default ${DEFAULT_TIMEOUT_S}>] [--no-chrome] [--dry-run] [--help]`;

const emit = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
/** A timer that never keeps the process alive: it only bounds a race, the children own the event loop. */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms).unref());

export function parseArgs(argv) {
  const flags = { job: null, org: null, chromePath: null, timeoutSec: DEFAULT_TIMEOUT_S, noChrome: false, dryRun: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") flags.help = true;
    else if (a === "--dry-run") flags.dryRun = true;
    else if (a === "--no-chrome") flags.noChrome = true;
    else if (a === "--job") {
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
      if (v === undefined || !/^\d+$/.test(v) || Number(v) < MIN_TIMEOUT_S || Number(v) > MAX_TIMEOUT_S) return { error: `--timeout-sec needs a whole number from ${MIN_TIMEOUT_S} to ${MAX_TIMEOUT_S}` };
      flags.timeoutSec = Number(v);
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
  child.stdout.on("data", (d) => (out += d));
  const done = new Promise((resolve) => {
    child.on("error", () => resolve({ code: 3, json: {} }));
    child.on("close", (code) => resolve({ code: code ?? 3, json: lastJson(out) }));
  });
  return { done, kill: () => child.kill() };
}

/** `hrv login --no-open [--org id]`. Its output is read for readiness only and never printed. */
function startHrv(org, env) {
  const bin = env.HRV_BIN || "hrv";
  const args = ["login", "--no-open", ...(org ? ["--org", org] : [])];
  const isScript = /\.(?:mjs|cjs|js)$/i.test(bin);
  const child = isScript
    ? spawn(process.execPath, [bin, ...args], { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, shell: false })
    : // Every argument is fixed or validated above (numeric org), so a shell for the .cmd shim on Windows adds no injection surface.
      spawn(bin, args, { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, shell: process.platform === "win32" });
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
  return { done, ready: readyPromise, stop: () => (exited ? undefined : child.kill()) };
}

function launchChrome(chromePath, url) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hrv-clean-login-chrome-"));
  const child = spawn(chromePath, buildChromeArgs(userDataDir, url), { detached: true, stdio: "ignore", windowsHide: false, shell: false });
  child.on("error", () => {});
  child.unref();
  return { userDataDir };
}

export async function main(argv = process.argv.slice(2), env = process.env) {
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

  if (flags.dryRun) {
    emit({
      status: "DRY_RUN",
      job: flags.job,
      orgId: flags.org,
      timeoutSec: flags.timeoutSec,
      otpFetch: otpScript,
      lockFile: env.OTP_FETCH_LOCK_FILE ?? null,
      hrvCommand: `hrv login --no-open${flags.org ? ` --org ${flags.org}` : ""}`,
      chrome: flags.noChrome ? { launch: false } : { launch: true, path: chromePath, chromeArgs: chromePath ? buildChromeArgs("<temp user-data-dir>", DEFAULT_LOGIN_URL) : null },
      steps: ["otp-fetch --lock", "otp-fetch --now", "hrv login --no-open", flags.noChrome ? "(no browser launched)" : "launch clean Chrome", "otp-fetch --since t0 --wait", "otp-fetch --clear", "otp-fetch --unlock"],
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
  try {
    const now = otpSync(otpScript, ["--now"], env);
    const t0 = Number(now.json.now);
    if (now.code !== 0 || !Number.isFinite(t0)) {
      emit({ status: "OTP_HELPER_ERROR", step: "now", code: now.code });
      return 3;
    }
    const deadline = Date.now() + flags.timeoutSec * 1000;
    hrv = startHrv(flags.org, env);
    const hrvReady = await Promise.race([hrv.ready, sleep(HRV_READY_WAIT_MS).then(() => null)]);
    if (hrvReady === false) {
      const exit = await hrv.done;
      emit({ status: "HRV_LOGIN_FAILED", reason: "hrv login exited before a browser could use it", code: exit.code });
      return 1;
    }
    if (flags.noChrome) {
      emit({ status: "LOGIN_URL_READY", url: DEFAULT_LOGIN_URL, note: "open it in a clean desktop Chrome (no remote debugging); no browser was launched" });
    } else {
      launchChrome(chromePath, DEFAULT_LOGIN_URL);
      emit({ status: "CHROME_LAUNCHED", url: DEFAULT_LOGIN_URL, remoteDebugging: false });
    }

    pendingOtp = otpWait(otpScript, ["--since", String(t0), "--job", flags.job, "--wait", String(Math.max(1, Math.floor((deadline - Date.now()) / 1000)))], env);
    const first = await Promise.race([pendingOtp.done.then((r) => ({ kind: "otp", ...r })), hrv.done.then((r) => ({ kind: "hrv", ...r }))]);

    if (first.kind === "hrv") {
      pendingOtp.kill();
      if (first.code === 0) {
        emit({ status: "LOGIN_OK", otpUsed: false });
        return 0;
      }
      emit({ status: "HRV_LOGIN_FAILED", code: first.code });
      return 1;
    }
    if (first.code === 0 && first.json.found === true) {
      clipboardTouched = true;
      emit({ status: "OTP_COPIED_TO_CLIPBOARD", len: first.json.len ?? null, ageSec: first.json.ageSec ?? null });
      const outcome = await Promise.race([hrv.done.then((r) => ({ kind: "hrv", ...r })), sleep(Math.max(1000, deadline - Date.now())).then(() => ({ kind: "timeout" }))]);
      if (outcome.kind === "hrv" && outcome.code === 0) {
        emit({ status: "LOGIN_OK", otpUsed: true });
        return 0;
      }
      emit(outcome.kind === "timeout" ? { status: "LOGIN_TIMEOUT", reason: "OTP was copied but hrv login did not finish in time" } : { status: "HRV_LOGIN_FAILED", code: outcome.code });
      return 1;
    }
    if (first.code === 1) {
      emit({
        status: "NEEDS_HUMAN_TURNSTILE",
        reason: `no OTP arrived within ${flags.timeoutSec}s: the Haravan sign-in page is probably holding a Cloudflare Turnstile check (no code is sent until a person clears it). This script does not touch it.`,
        waitedSec: first.json.waitedSec ?? null,
      });
      return 4;
    }
    emit({ status: first.code === 4 ? "LOGIN_LOCK_HELD" : "OTP_HELPER_ERROR", step: "since", code: first.code, ...(first.json.error ? { error: String(first.json.error).slice(0, 200) } : {}) });
    return first.code === 4 ? 5 : first.code === 2 ? 2 : 3;
  } finally {
    if (pendingOtp) pendingOtp.kill();
    if (clipboardTouched) otpSync(otpScript, ["--clear"], env);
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
