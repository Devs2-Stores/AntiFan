#!/usr/bin/env node
// hrv-clean-login.mjs - sign in to Haravan through a CLEAN desktop Chrome (no CDP, no Electron), auto-type the selected
// account email, fetch the Zoho-delivered OTP via otp-fetch.mjs, paste it into Chrome using OS-level SendInput/UIA with
// strict foreground HWND+PID+URL checks before every keystroke, and clear the clipboard immediately after pasting.
//
// Why: accounts.haravan.com sits behind Cloudflare Turnstile, which reads an Electron WebContentsView or a CDP-driven tab as a bot.
// A real Chrome launched with no remote-debugging switch is what it expects. This script never solves, clicks or bypasses Turnstile:
// if Turnstile presents an interactive challenge or holds the form, it stops immediately, cleans up and reports NEEDS_HUMAN_TURNSTILE.
//
//   node hrv-clean-login.mjs --job <name> [--account services|support] [--org <orgId>] [--cwd <dir>]
//                            [--chrome-path <chrome.exe>] [--timeout-sec <n, default 240>]
//                            [--turnstile-wait-sec <n, default 15>] [--wait-human] [--no-verify]
//                            [--no-chrome] [--dry-run] [--help]
//
// Exit: 0 signed in | 1 `hrv login` / auto-input failed or timed out | 2 usage / no Chrome / helper not configured / org mismatch
//       | 3 otp-fetch failed (Worker refused, clipboard, lock file) | 4 NEEDS_HUMAN_TURNSTILE
//       | 5 login lock held by another job (or lost) | 6 WRONG_FOREGROUND_WINDOW
//       | 7 post-login verify failed (hrv select / hrv theme info).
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
const INITIAL_ACTIVATE_MAX_ATTEMPTS = 3;
const INITIAL_ACTIVATE_RETRY_MS = 300;
/** Chrome switches that would turn the browser into the thing Turnstile looks for. */
const FORBIDDEN_CHROME_SWITCH = /^--(?:remote-debugging|enable-automation|headless|auto-open-devtools|disable-blink-features)/i;

const USAGE = `usage: node hrv-clean-login.mjs --job <name> [--account services|support] [--org <orgId>] [--cwd <dir>] [--chrome-path <path>] [--timeout-sec <${MIN_TIMEOUT_S}-${MAX_TIMEOUT_S}, default ${DEFAULT_TIMEOUT_S}>] [--turnstile-wait-sec <${MIN_TURNSTILE_WAIT_S}-${MAX_TURNSTILE_WAIT_S}, default ${DEFAULT_TURNSTILE_WAIT_S}>] [--wait-human] [--no-verify] [--no-chrome] [--dry-run] [--help]`;
const SAFE_BIN = /^[A-Za-z0-9._:\\/ -]+$/;
const SAFE_ARG = /^[A-Za-z0-9._:-]+$/;
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

export function stripAnsi(s) {
  return String(s ?? "").replace(ANSI_RE, "");
}

/** Mask tokens, OTPs, cookies, JWTs and opaque strings while keeping local file paths and URL origins readable. */
export function sanitizeText(value, maxLen = 300) {
  const raw = stripAnsi(value)
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/ANTIFAN_SECRET_[A-Z0-9_]*(?:\s*[:=]\s*\S+)?/g, "ANTIFAN_SECRET_[REDACTED]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g, "[REDACTED_JWT]")
    .replace(
      /\b(otp|access_token|refresh_token|id_token|token|secret|password|cookie|set-cookie|authorization|read[_-]?key|webhook[_-]?key)\s*[:=]\s*["']?([^\s"',;}{\r\n]+)["']?/gi,
      "$1=[REDACTED]",
    )
    .replace(
      /(https?:\/\/[A-Za-z0-9.-]+(?::\d+)?(?:\/[A-Za-z0-9._~/-]*)?|(?:[A-Za-z]:[\\/]|[.\\/]{1,2})[A-Za-z0-9_.\-\\/]+|[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+)|([A-Za-z0-9_+/=-]{32,})/g,
      (full, safePathOrUrl) => (safePathOrUrl ? full : "[REDACTED]"),
    )
    .replace(/\s+/g, " ")
    .trim();
  return raw.length > maxLen ? `${raw.slice(0, maxLen)}...` : raw;
}

const emit = (obj) => {
  if (obj && typeof obj === "object") {
    const out = { ...obj };
    if (typeof out.error === "string") out.error = sanitizeText(out.error);
    if (typeof out.reason === "string") out.reason = sanitizeText(out.reason);
    process.stdout.write(`${JSON.stringify(out)}\n`);
    return;
  }
  process.stdout.write(`${JSON.stringify(obj)}\n`);
};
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
    cwd: null,
    chromePath: null,
    timeoutSec: DEFAULT_TIMEOUT_S,
    turnstileWaitSec: DEFAULT_TURNSTILE_WAIT_S,
    waitHuman: false,
    noVerify: false,
    noChrome: false,
    dryRun: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") flags.help = true;
    else if (a === "--dry-run") flags.dryRun = true;
    else if (a === "--no-chrome") flags.noChrome = true;
    else if (a === "--wait-human") flags.waitHuman = true;
    else if (a === "--no-verify") flags.noVerify = true;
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
    } else if (a === "--cwd") {
      const v = argv[++i];
      if (v === undefined || v.trim() === "") return { error: "--cwd needs a directory path" };
      flags.cwd = v;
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

/** Resolve `hrv` to its JS entry on Windows when installed under %APPDATA%\npm, respecting PATH overrides first so offline stubs win. */
export function resolveHrvEntry(bin = "hrv", env = process.env, exists = fs.existsSync) {
  if (/\.(?:mjs|cjs|js)$/i.test(bin)) return { mode: "node", target: bin };
  if (process.platform === "win32" && /^hrv(?:\.(?:cmd|bat|exe))?$/i.test(bin)) {
    const npmDir = env.APPDATA ? path.win32.join(env.APPDATA, "npm") : "";
    const npmEntry = npmDir
      ? path.win32.join(npmDir, "node_modules", "@local", "haravan-theme-ops-cli", "dist", "index.js")
      : "";
    const pathVar = String(env.PATH ?? env.Path ?? "");
    if (pathVar.trim()) {
      const normDir = (d) => path.win32.normalize(d).replace(/[\\/]+$/, "").toLowerCase();
      const normNpmDir = npmDir ? normDir(npmDir) : "";
      const exts = /\.(?:cmd|bat|exe)$/i.test(bin) ? [""] : [".cmd", ".exe", ".bat"];
      for (const rawDir of pathVar.split(";")) {
        const dir = rawDir.trim().replace(/^"+|"+$/g, "");
        if (!dir) continue;
        for (const ext of exts) {
          const candidate = path.win32.join(dir, `${bin}${ext}`);
          if (!exists(candidate)) continue;
          if (normNpmDir && normDir(dir) === normNpmDir && npmEntry && exists(npmEntry)) {
            return { mode: "node", target: npmEntry };
          }
          return { mode: "shell", target: candidate };
        }
      }
    }
    if (npmEntry && exists(npmEntry)) return { mode: "node", target: npmEntry };
  }
  return { mode: "shell", target: bin };
}

/** Run an `hrv` subcommand synchronously (never accepts unvalidated args when routed via cmd.exe). */
export function runHrvSync(args, { cwd, env = process.env, timeoutMs = 25_000 } = {}) {
  const bin = env.HRV_BIN || "hrv";
  const resolved = resolveHrvEntry(bin, env);
  if (resolved.mode === "node") {
    const childEnv = { ...env, NO_COLOR: "1" };
    delete childEnv.FORCE_COLOR;
    const r = spawnSync(process.execPath, [resolved.target, ...args], {
      cwd,
      env: childEnv,
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
      shell: false,
    });
    return {
      code: r.status ?? (r.error ? 127 : 1),
      stdout: r.stdout ?? "",
      stderr: r.stderr ?? "",
      error: r.error ? String(r.error.code ?? r.error.message) : undefined,
    };
  }
  const childEnv = { ...envWithoutElectronRunAsNode(env), NO_COLOR: "1" };
  delete childEnv.FORCE_COLOR;
  const viaShell = process.platform === "win32";
  if (viaShell && (!SAFE_BIN.test(resolved.target) || !args.every((a) => SAFE_ARG.test(String(a))))) {
    return { code: 2, stdout: "", stderr: "", error: "unsafe hrv executable path or argument" };
  }
  const r = viaShell
    ? spawnSync(`"${resolved.target}" ${args.join(" ")}`, {
        cwd,
        env: childEnv,
        encoding: "utf8",
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
        shell: true,
      })
    : spawnSync(resolved.target, args, {
        cwd,
        env: childEnv,
        encoding: "utf8",
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
        shell: false,
      });
  return {
    code: r.status ?? (r.error ? 127 : 1),
    stdout: r.stdout ?? "",
    stderr: r.stderr ?? "",
    error: r.error ? String(r.error.code ?? r.error.message) : undefined,
  };
}

/** Read numeric org_id/theme_id metadata from `.haravan-cli_local.json` without exposing unrelated keys. */
export function readProjectBinding(dir) {
  if (!dir) return { exists: false, orgId: null, themeId: null };
  const file = path.join(dir, ".haravan-cli_local.json");
  if (!fs.existsSync(file)) return { exists: false, orgId: null, themeId: null };
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    const orgStr = String(raw?.org_id ?? "").trim();
    const themeStr = String(raw?.theme_id ?? "").trim();
    return {
      exists: true,
      orgId: /^\d{1,20}$/.test(orgStr) ? orgStr : null,
      themeId: /^\d{1,20}$/.test(themeStr) ? themeStr : null,
    };
  } catch {
    return { exists: true, orgId: null, themeId: null };
  }
}

/** Confirm post-login usability via `hrv select <orgId>` followed by `hrv theme info --json`. */
export function verifyPostLogin({ orgId, cwd, expectedThemeId = null, env = process.env }) {
  const selectRes = runHrvSync(["select", orgId], { cwd, env });
  const selectOut = stripAnsi(`${selectRes.stdout}\n${selectRes.stderr}`).trim();
  if (
    selectRes.error ||
    selectRes.code !== 0 ||
    /Lỗi khi đọc auth file|must be number|Chưa đăng nhập shop nào/i.test(selectOut)
  ) {
    return {
      ok: false,
      step: "select",
      code: selectRes.code,
      reason: sanitizeText(selectRes.error || selectOut || `hrv select ${orgId} failed with code ${selectRes.code}`),
    };
  }

  const infoRes = runHrvSync(["theme", "info", "--json"], { cwd, env });
  const infoOut = stripAnsi(infoRes.stdout);
  const infoErr = stripAnsi(infoRes.stderr);
  const info = lastJson(infoOut);
  const hasPayload = info && typeof info === "object" && Object.keys(info).length > 0;
  const infoError = typeof info?.error === "string" && info.error.trim() ? info.error.trim() : null;
  const themeId = /^\d{1,20}$/.test(String(info?.theme_id ?? "")) ? String(info.theme_id) : null;
  const returnedOrgId =
    info?.org_id !== undefined && info?.org_id !== null && String(info.org_id).trim() !== ""
      ? String(info.org_id).trim()
      : null;

  if (infoRes.error || infoRes.code !== 0 || !hasPayload || infoError || !themeId) {
    const firstLine = `${infoOut}\n${infoErr}`.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
    return {
      ok: false,
      step: "theme-info",
      code: infoRes.code,
      reason: sanitizeText(infoRes.error || infoError || firstLine || `hrv theme info --json failed with code ${infoRes.code}`),
    };
  }
  if (expectedThemeId && themeId !== String(expectedThemeId)) {
    return {
      ok: false,
      step: "theme-info",
      code: 1,
      reason: sanitizeText(`bound theme_id mismatch (expected ${expectedThemeId}, got ${themeId})`),
    };
  }
  if (returnedOrgId && returnedOrgId !== String(orgId)) {
    return {
      ok: false,
      step: "theme-info",
      code: 1,
      reason: sanitizeText(`active org_id mismatch (expected ${orgId}, got ${returnedOrgId})`),
    };
  }
  return {
    ok: true,
    orgId: returnedOrgId ?? String(orgId),
    themeId,
    role: typeof info.role === "string" && info.role.trim() ? info.role.trim() : null,
  };
}

/** `hrv login --no-open [--org id]`. Its output is read for readiness only and never printed. */
function startHrv(org, env) {
  const bin = env.HRV_BIN || "hrv";
  const resolved = resolveHrvEntry(bin, env);
  const args = ["login", "--no-open", ...(org ? ["--org", org] : [])];
  if (resolved.mode === "shell" && process.platform === "win32" && !SAFE_BIN.test(resolved.target)) {
    return {
      done: Promise.resolve({ code: 2 }),
      ready: Promise.resolve(false),
      stop: () => {},
    };
  }
  const child =
    resolved.mode === "node"
      ? spawn(process.execPath, [resolved.target, ...args], { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, shell: false })
      : process.platform === "win32"
        ? // Every argument is fixed or validated above (numeric org), and resolved.target passed SAFE_BIN.
          spawn(`"${resolved.target}" ${args.join(" ")}`, { env: envWithoutElectronRunAsNode(env), stdio: ["ignore", "pipe", "pipe"], windowsHide: true, shell: true })
        : spawn(resolved.target, args, { env: envWithoutElectronRunAsNode(env), stdio: ["ignore", "pipe", "pipe"], windowsHide: true, shell: false });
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

  let verifyDir = null;
  if (flags.cwd !== null) {
    const resolvedCwd = path.resolve(flags.cwd);
    let isDir = false;
    try {
      isDir = fs.statSync(resolvedCwd).isDirectory();
    } catch {}
    if (!isDir) {
      emit({ status: "USAGE", error: "--cwd must be an existing directory" });
      return 2;
    }
    verifyDir = resolvedCwd;
  } else {
    const cwdBinding = readProjectBinding(process.cwd());
    if (cwdBinding.exists && cwdBinding.themeId) {
      verifyDir = process.cwd();
    }
  }

  const binding = verifyDir ? readProjectBinding(verifyDir) : { exists: false, orgId: null, themeId: null };
  if (flags.org && binding.orgId && flags.org !== binding.orgId) {
    emit({
      status: "ORG_MISMATCH",
      error: "requested --org does not match .haravan-cli_local.json org_id in target directory",
      orgId: flags.org,
      bindingOrgId: binding.orgId,
    });
    return 2;
  }
  const effectiveOrg = flags.org ?? binding.orgId ?? null;
  const shouldVerify = !flags.noVerify && Boolean(verifyDir) && Boolean(effectiveOrg);

  if (flags.dryRun) {
    emit({
      status: "DRY_RUN",
      job: flags.job,
      account: flags.account,
      email,
      orgId: effectiveOrg,
      cwd: verifyDir,
      shouldVerify,
      waitHuman: flags.waitHuman,
      timeoutSec: flags.timeoutSec,
      turnstileWaitSec: flags.turnstileWaitSec,
      otpFetch: otpScript,
      lockFile: env.OTP_FETCH_LOCK_FILE ?? null,
      hrvCommand: `hrv login --no-open${effectiveOrg ? ` --org ${effectiveOrg}` : ""}`,
      chrome: flags.noChrome ? { launch: false } : { launch: true, path: chromePath, chromeArgs: chromePath ? buildChromeArgs("<temp user-data-dir>", DEFAULT_LOGIN_URL) : null },
      steps: [
        "otp-fetch --lock",
        "hrv login --no-open",
        flags.noChrome ? "(no browser launched)" : "launch clean Chrome",
        ...(flags.noChrome ? [] : ["verify foreground HWND+PID+URL", "otp-fetch --now", "OS SendInput email + Enter", flags.waitHuman ? "watch Turnstile (wait passively if challenged) / verify-otp" : "watch Turnstile / verify-otp"]),
        `otp-fetch --since t0 --account ${flags.account} --wait`,
        ...(flags.noChrome ? [] : ["verify foreground HWND+PID+URL", "OS SendInput Ctrl+V OTP", "otp-fetch --clear immediately"]),
        ...(shouldVerify ? [`hrv select ${effectiveOrg}`, "hrv theme info --json"] : []),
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

  const completeLogin = async (otpUsed) => {
    if (!shouldVerify) {
      emit({ status: "LOGIN_OK", account: flags.account, orgId: effectiveOrg, otpUsed, verified: false });
      return 0;
    }
    const v = verifyPostLogin({ orgId: effectiveOrg, cwd: verifyDir, expectedThemeId: binding.themeId, env });
    if (!v.ok) {
      emit({
        status: "VERIFY_FAILED",
        account: flags.account,
        orgId: effectiveOrg,
        otpUsed,
        step: v.step,
        reason: v.reason,
      });
      return 7;
    }
    emit({
      status: "POST_LOGIN_VERIFIED",
      account: flags.account,
      orgId: v.orgId,
      themeId: v.themeId,
      role: v.role,
    });
    emit({
      status: "LOGIN_OK",
      account: flags.account,
      orgId: v.orgId,
      otpUsed,
      verified: true,
      themeId: v.themeId,
      role: v.role,
    });
    return 0;
  };

  try {
    const deadline = Date.now() + flags.timeoutSec * 1000;
    const prewarmDriverPromise = !flags.noChrome
      ? resolveDriverFactory(env, deps).then((factory) => factory({ launchedPid: 0, userDataDir: "", account: flags.account, email }))
      : null;
    if (prewarmDriverPromise) prewarmDriverPromise.catch(() => {});

    hrv = startHrv(effectiveOrg, env);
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
        if (first.code === 0) return await completeLogin(false);
        emit({ status: "HRV_LOGIN_FAILED", code: first.code });
        return 1;
      }
      if (first.code === 0 && first.json.found === true) {
        clipboardTouched = true;
        emit({ status: "OTP_COPIED_TO_CLIPBOARD", account: flags.account, len: first.json.len ?? null, ageSec: first.json.ageSec ?? null });
        const outcome = await Promise.race([hrv.done.then((r) => ({ kind: "hrv", ...r })), sleep(Math.max(1000, deadline - Date.now())).then(() => ({ kind: "timeout" }))]);
        if (outcome.kind === "hrv" && outcome.code === 0) return await completeLogin(true);
        emit(outcome.kind === "timeout" ? { status: "LOGIN_TIMEOUT", reason: "OTP was copied but hrv login did not finish in time" } : { status: "HRV_LOGIN_FAILED", code: outcome.code });
        return 1;
      }
      // pendingOtp exited on its own without finding a code, so it did not touch the clipboard.
      clipboardTouched = false;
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
      if (hrvEarly.code === 0) return await completeLogin(false);
      emit({ status: "HRV_LOGIN_FAILED", code: hrvEarly.code });
      return 1;
    }
    if (!targetHwnd || targetHwnd === "0") {
      emit({ status: "AUTO_INPUT_FAILED", step: "find-window", reason: "launched Chrome window did not appear in time" });
      return 1;
    }

    for (let attempt = 1; attempt <= INITIAL_ACTIVATE_MAX_ATTEMPTS; attempt++) {
      if (attempt > 1) {
        const hit = await driver.findWindow();
        if (hit?.found && hit.hwnd && String(hit.hwnd) !== "0") {
          targetHwnd = String(hit.hwnd);
          if (Array.isArray(hit.allowedPids) && hit.allowedPids.length) allowedPids = hit.allowedPids;
          else if (hit.pid) allowedPids = [Number(hit.pid)];
        }
      }
      const act = await driver.activateWindow(targetHwnd);
      const hasFgInfo =
        act &&
        typeof act === "object" &&
        ((act.foregroundHwnd !== undefined && act.foregroundHwnd !== null) || typeof act.activated === "boolean");
      if (!hasFgInfo) break;
      const fgMatches =
        act.foregroundHwnd !== undefined && act.foregroundHwnd !== null
          ? String(act.foregroundHwnd) === String(targetHwnd) && act.activated !== false
          : act.activated === true;
      if (fgMatches) break;
      if (attempt < INITIAL_ACTIVATE_MAX_ATTEMPTS) {
        if (Date.now() >= deadline) break;
        const race = await Promise.race([
          hrv.done.then((r) => ({ kind: "hrv", ...r })),
          sleep(INITIAL_ACTIVATE_RETRY_MS).then(() => null),
        ]);
        if (race?.kind === "hrv") {
          if (race.code === 0) return await completeLogin(false);
          emit({ status: "HRV_LOGIN_FAILED", code: race.code });
          return 1;
        }
      }
    }

    // Wait for redirect from localhost:9999/login -> accounts.haravan.com and login form readiness.
    const renderDeadline = Math.min(deadline, Date.now() + LOGIN_RENDER_WAIT_MS);
    let initialState = null;
    while (Date.now() < renderDeadline) {
      const race = await Promise.race([hrv.done.then((r) => ({ kind: "hrv", ...r })), sleep(1).then(() => null)]);
      if (race?.kind === "hrv") {
        if (race.code === 0) return await completeLogin(false);
        emit({ status: "HRV_LOGIN_FAILED", code: race.code });
        return 1;
      }
      initialState = await verifyTargetForeground(driver, targetHwnd, allowedPids, { includeDocProbe: true });
      allowedPids = initialState.pids;
      if (initialState.ins.turnstileChallenge) {
        if (!flags.waitHuman) {
          emit({ status: "NEEDS_HUMAN_TURNSTILE", account: flags.account, reason: "Cloudflare Turnstile interactive challenge detected before email entry; stopping without touching it." });
          return 4;
        }
        break;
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

    if (!initialState?.ins?.turnstileChallenge && (!initialState || !initialState.verdict.ok)) {
      emit({
        status: WRONG_FOREGROUND_WINDOW,
        step: "pre-email",
        reason: initialState?.verdict?.reason || "target Chrome window is not in foreground on accounts.haravan.com",
      });
      return 6;
    }

    let t0;
    let otpResult = null;
    const ensurePendingOtp = () => {
      if (t0 === undefined) {
        const now = otpSync(otpScript, ["--now"], env);
        t0 = Number(now.json.now);
        if (now.code !== 0 || !Number.isFinite(t0)) {
          emit({ status: "OTP_HELPER_ERROR", step: "now", code: now.code });
          return 3;
        }
      }
      if (!pendingOtp) {
        const otpWaitSec = Math.max(1, Math.floor((deadline - Date.now()) / 1000));
        pendingOtp = otpWait(otpScript, ["--since", String(t0), "--account", flags.account, "--job", flags.job, "--wait", String(otpWaitSec)], env);
        clipboardTouched = true;
      }
      return 0;
    };

    /** Passively wait for owner to solve Turnstile in clean Chrome; never clicks or modifies Turnstile. */
    const waitThroughTurnstile = async ({ emailSubmitted: startSubmitted }) => {
      otpSync(otpScript, ["--renew", "--job", flags.job], env);
      const rc = ensurePendingOtp();
      if (rc !== 0) return { terminalCode: rc };
      emit({
        status: "WAITING_HUMAN_TURNSTILE",
        account: flags.account,
        orgId: effectiveOrg,
        url: DEFAULT_LOGIN_URL,
        reason: "Cloudflare Turnstile challenge detected; waiting passively for owner to complete Turnstile in clean Chrome (script never touches Turnstile).",
      });
      let submitted = startSubmitted;
      while (Date.now() < deadline) {
        const race = await Promise.race([
          hrv.done.then((r) => ({ kind: "hrv", ...r })),
          pendingOtp.done.then((r) => ({ kind: "otp", ...r })),
          sleep(500).then(() => ({ kind: "tick" })),
        ]);
        if (race.kind === "hrv") {
          pendingOtp.kill();
          if (race.code === 0) return { terminalCode: await completeLogin(false) };
          emit({ status: "HRV_LOGIN_FAILED", code: race.code });
          return { terminalCode: 1 };
        }
        if (race.kind === "otp") {
          return { otpResult: race, passedToOtp: true, emailSubmitted: submitted };
        }
        let probe = null;
        try {
          probe = await driver.inspect(targetHwnd, { includeDocProbe: true });
        } catch {}
        if (!probe || probe.turnstileChallenge) continue;
        if (isHaravanOtpUrl(probe.url) || probe.otpInputCount >= 4) {
          return { otpResult: null, passedToOtp: true, emailSubmitted: submitted };
        }
        if (!submitted && probe.hasEmailInput && isHaravanAccountUrl(probe.url)) {
          const fg = await verifyTargetForeground(driver, targetHwnd, allowedPids, { includeDocProbe: true });
          allowedPids = fg.pids;
          if (fg.verdict.ok && !fg.ins.turnstileChallenge && fg.ins.hasEmailInput) {
            const focused = await driver.focusDocumentInput(targetHwnd, "email");
            if (focused?.ok) {
              const recheck = await verifyTargetForeground(driver, targetHwnd, allowedPids, { includeDocProbe: true });
              allowedPids = recheck.pids;
              if (recheck.verdict.ok && !recheck.ins.turnstileChallenge) {
                const typed = await driver.typeEmailAndSubmit({ hwnd: targetHwnd, allowedPids, email });
                if (typed?.ok) {
                  submitted = true;
                  emit({ status: "EMAIL_SUBMITTED", account: flags.account });
                }
              }
            }
          }
        }
      }
      pendingOtp.kill();
      emit({
        status: "NEEDS_HUMAN_TURNSTILE",
        account: flags.account,
        reason: `Turnstile challenge was not cleared within ${flags.timeoutSec}s. Stopping without touching it.`,
      });
      return { terminalCode: 4 };
    };

    const alreadyOnOtp = !initialState?.ins?.turnstileChallenge && (isHaravanOtpUrl(initialState.ins.url) || initialState.ins.otpInputCount >= 4);
    let emailSubmitted = alreadyOnOtp;
    let passedToOtp = alreadyOnOtp;

    if (initialState?.ins?.turnstileChallenge) {
      const waitRes = await waitThroughTurnstile({ emailSubmitted: false });
      if (waitRes.terminalCode !== undefined) return waitRes.terminalCode;
      emailSubmitted = waitRes.emailSubmitted;
      passedToOtp = waitRes.passedToOtp;
      otpResult = waitRes.otpResult;
    } else if (!alreadyOnOtp) {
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
        if (!flags.waitHuman) {
          emit({ status: "NEEDS_HUMAN_TURNSTILE", account: flags.account, reason: "Cloudflare Turnstile challenge detected before typing email; stopping without touching it." });
          return 4;
        }
        const waitRes = await waitThroughTurnstile({ emailSubmitted: false });
        if (waitRes.terminalCode !== undefined) return waitRes.terminalCode;
        emailSubmitted = waitRes.emailSubmitted;
        passedToOtp = waitRes.passedToOtp;
        otpResult = waitRes.otpResult;
      }

      if (!emailSubmitted && !passedToOtp && !otpResult) {
        const typed = await driver.typeEmailAndSubmit({ hwnd: targetHwnd, allowedPids, email });
        if (!typed?.ok) {
          if (typed?.code === WRONG_FOREGROUND_WINDOW) {
            emit({ status: WRONG_FOREGROUND_WINDOW, step: "type-email", reason: typed.reason || "foreground window changed while typing email" });
            return 6;
          }
          emit({ status: "AUTO_INPUT_FAILED", step: "type-email", reason: typed?.code || typed?.reason || "SendInput failed while typing email" });
          return 1;
        }
        emailSubmitted = true;
        emit({ status: "EMAIL_SUBMITTED", account: flags.account });
      }
    }

    if (!otpResult) {
      const rc = ensurePendingOtp();
      if (rc !== 0) return rc;
    }

    // Phase 1 after submit: verify Turnstile passed and page moved to OTP (or OTP already arrived / hrv finished).
    const turnstileDeadline = Math.min(deadline, Date.now() + flags.turnstileWaitSec * 1000);

    // Probe at least once: a slow start must not read as "Turnstile is holding the page" when the page was never looked at.
    for (let firstProbe = true; !otpResult && !passedToOtp && (firstProbe || Date.now() < turnstileDeadline); firstProbe = false) {
      const race = await Promise.race([
        pendingOtp.done.then((r) => ({ kind: "otp", ...r })),
        hrv.done.then((r) => ({ kind: "hrv", ...r })),
        sleep(350).then(() => ({ kind: "tick" })),
      ]);
      if (race.kind === "hrv") {
        pendingOtp.kill();
        if (race.code === 0) return await completeLogin(false);
        emit({ status: "HRV_LOGIN_FAILED", code: race.code });
        return 1;
      }
      if (race.kind === "otp") {
        otpResult = race;
        break;
      }
      const probe = await driver.inspect(targetHwnd, { includeDocProbe: true });
      if (probe.turnstileChallenge) {
        if (!flags.waitHuman) {
          pendingOtp.kill();
          emit({ status: "NEEDS_HUMAN_TURNSTILE", account: flags.account, reason: "Cloudflare Turnstile challenge appeared after submitting email; stopping without touching it." });
          return 4;
        }
        const waitRes = await waitThroughTurnstile({ emailSubmitted: true });
        if (waitRes.terminalCode !== undefined) return waitRes.terminalCode;
        passedToOtp = waitRes.passedToOtp;
        otpResult = waitRes.otpResult;
        break;
      }
      if (isHaravanOtpUrl(probe.url) || probe.otpInputCount >= 4) {
        passedToOtp = true;
        break;
      }
    }

    if (!otpResult && !passedToOtp) {
      if (!flags.waitHuman) {
        pendingOtp.kill();
        emit({
          status: "NEEDS_HUMAN_TURNSTILE",
          account: flags.account,
          reason: `login form did not advance to OTP within ${flags.turnstileWaitSec}s; Cloudflare Turnstile is likely holding the page. Stopping without touching it.`,
        });
        return 4;
      }
      const waitRes = await waitThroughTurnstile({ emailSubmitted: true });
      if (waitRes.terminalCode !== undefined) return waitRes.terminalCode;
      passedToOtp = waitRes.passedToOtp;
      otpResult = waitRes.otpResult;
    }

    // Phase 2: wait for OTP from otp-fetch (or hrv completing early).
    if (!otpResult) {
      const first = await Promise.race([
        pendingOtp.done.then((r) => ({ kind: "otp", ...r })),
        hrv.done.then((r) => ({ kind: "hrv", ...r })),
      ]);
      if (first.kind === "hrv") {
        pendingOtp.kill();
        if (first.code === 0) return await completeLogin(false);
        emit({ status: "HRV_LOGIN_FAILED", code: first.code });
        return 1;
      }
      otpResult = first;
    }

    if (otpResult.code === 1) {
      clipboardTouched = false;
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
      clipboardTouched = false;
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

    let otpPasted = false;
    const prePaste = await verifyTargetForeground(driver, targetHwnd, allowedPids, { includeDocProbe: true, requireUrl: true });
    allowedPids = prePaste.pids;
    if (!prePaste.verdict.ok) {
      if (!flags.waitHuman) {
        otpSync(otpScript, ["--clear"], env);
        clipboardTouched = false;
        emit({ status: WRONG_FOREGROUND_WINDOW, step: "before-paste-otp", reason: prePaste.verdict.reason });
        return 6;
      }
      emit({
        status: "WAITING_HUMAN_PASTE",
        account: flags.account,
        orgId: effectiveOrg,
        reason: "OTP is on clipboard; waiting passively for owner/Chrome OTP completion without blind keystrokes.",
      });
    } else {
      await driver.focusDocumentInput(targetHwnd, "otp");
      const preSendPaste = await verifyTargetForeground(driver, targetHwnd, allowedPids, { includeDocProbe: false, requireUrl: true });
      allowedPids = preSendPaste.pids;
      if (!preSendPaste.verdict.ok) {
        if (!flags.waitHuman) {
          otpSync(otpScript, ["--clear"], env);
          clipboardTouched = false;
          emit({ status: WRONG_FOREGROUND_WINDOW, step: "pre-send-paste", reason: preSendPaste.verdict.reason });
          return 6;
        }
        emit({
          status: "WAITING_HUMAN_PASTE",
          account: flags.account,
          orgId: effectiveOrg,
          reason: "OTP is on clipboard; waiting passively for owner/Chrome OTP completion without blind keystrokes.",
        });
      } else {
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
        otpPasted = true;
        emit({ status: "OTP_PASTED", account: flags.account, len: otpResult.json.len ?? null, clipboardCleared: Boolean(cleared.json?.cleared) });
      }
    }

    // Wait for `hrv login` completion; gently assist Enter/Consent only if foreground stays strictly verified.
    let enterSent = false;
    let consentClicked = false;
    let waitedPostPasteTurnstile = false;
    const pasteTime = Date.now();
    while (Date.now() < deadline) {
      const outcome = await Promise.race([
        hrv.done.then((r) => ({ kind: "hrv", ...r })),
        sleep(700).then(() => ({ kind: "tick" })),
      ]);
      if (outcome.kind === "hrv") {
        if (outcome.code === 0) return await completeLogin(true);
        emit({ status: "HRV_LOGIN_FAILED", code: outcome.code });
        return 1;
      }
      let post = null;
      try {
        post = await verifyTargetForeground(driver, targetHwnd, allowedPids, { includeDocProbe: true });
      } catch {}
      if (post?.ins?.turnstileChallenge) {
        if (!flags.waitHuman) {
          emit({ status: "NEEDS_HUMAN_TURNSTILE", account: flags.account, reason: "Cloudflare Turnstile challenge appeared after pasting OTP; stopping without touching it." });
          return 4;
        }
        if (!waitedPostPasteTurnstile) {
          waitedPostPasteTurnstile = true;
          otpSync(otpScript, ["--renew", "--job", flags.job], env);
          emit({
            status: "WAITING_HUMAN_TURNSTILE",
            account: flags.account,
            orgId: effectiveOrg,
            url: DEFAULT_LOGIN_URL,
            reason: "Cloudflare Turnstile challenge appeared after OTP; waiting passively for owner in clean Chrome.",
          });
        }
        continue;
      }
      if (otpPasted && post?.verdict?.ok) {
        if (!enterSent && Date.now() - pasteTime >= 2200 && isHaravanOtpUrl(post.ins.url)) {
          enterSent = true;
          await driver.pressEnter({ hwnd: targetHwnd, allowedPids }).catch(() => {});
        } else if (!consentClicked && post.ins.hasConsentButton && isHaravanAccountUrl(post.ins.url) && !isHaravanOtpUrl(post.ins.url)) {
          consentClicked = true;
          await driver.clickConsentIfPresent({ hwnd: targetHwnd }).catch(() => {});
        }
      }
    }

    if (waitedPostPasteTurnstile) {
      emit({
        status: "NEEDS_HUMAN_TURNSTILE",
        account: flags.account,
        reason: `Turnstile challenge was not cleared within ${flags.timeoutSec}s. Stopping without touching it.`,
      });
      return 4;
    }
    emit({ status: "LOGIN_TIMEOUT", reason: otpPasted ? "OTP was pasted and clipboard cleared, but hrv login did not finish in time" : "OTP was on clipboard, but hrv login did not finish in time" });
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
