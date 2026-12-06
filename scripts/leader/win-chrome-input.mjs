// win-chrome-input.mjs - OS-level Chrome window verification and SendInput/UIA input driver on Windows.
//
// Why: accounts.haravan.com sits behind Cloudflare Turnstile, which rejects CDP/Electron automation. This driver launches zero
// debugger sessions and instead verifies the foreground HWND + PID + Chrome title/URL immediately before every keystroke/paste,
// stopping with WRONG_FOREGROUND_WINDOW if focus ever moves away from the clean Chrome window opened by this script.

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline";
import { fileURLToPath } from "node:url";

const PS_HELPER_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "win-chrome-input.ps1");

export const WRONG_FOREGROUND_WINDOW = "WRONG_FOREGROUND_WINDOW";

const TURNSTILE_PATTERNS = [
  /verify you are human/i,
  /xác minh bạn là con người/i,
  /checking if the site connection is secure/i,
  /just a moment/i,
  /cf-turnstile/i,
  /challenges\.cloudflare\.com/i,
  /thử thách bảo mật/i,
];

const CONSENT_BUTTON_RE = /^(đồng ý|cho phép|allow|approve|accept|tiếp tục đăng nhập)$/i;
const SAFE_HOST_PATH_RE = /^(?:https?:\/\/)?accounts\.haravan\.com(?:\/|\?|#|$)/i;

/** True when an address-bar or full URL points to accounts.haravan.com (Chrome omnibox often omits https://). */
export function isHaravanAccountUrl(url) {
  if (typeof url !== "string") return false;
  const trimmed = url.trim();
  if (!trimmed) return false;
  return SAFE_HOST_PATH_RE.test(trimmed);
}

/** True when URL is on accounts.haravan.com and appears to be the OTP verification step. */
export function isHaravanOtpUrl(url) {
  if (!isHaravanAccountUrl(url)) return false;
  return /verify[-_]?otp|\/otp(?:\/|\?|$)/i.test(url);
}

/** True when URL is on accounts.haravan.com and appears to be the initial login / email step. */
export function isHaravanLoginUrl(url) {
  if (!isHaravanAccountUrl(url)) return false;
  return /\/account\/login(?:\/|\?|$)|\/login(?:\/|\?|$)/i.test(url);
}

/** Detect interactive Cloudflare Turnstile wording from UIA accessibility names (never interacts with it). */
export function detectTurnstileChallengeText(texts) {
  if (!Array.isArray(texts)) return false;
  for (const t of texts) {
    if (typeof t !== "string") continue;
    if (TURNSTILE_PATTERNS.some((re) => re.test(t))) return true;
  }
  return false;
}

/**
 * Pure verifier run before every OS keystroke or paste.
 * Checks foreground HWND match, allowed PID membership, and URL/title belonging to accounts.haravan.com.
 * When `requireUrl` is true, an empty address-bar URL is rejected even if the window title mentions Haravan.
 */
export function validateForegroundWindow({ expectedHwnd, allowedPids, foregroundHwnd, foregroundPid, title, url, requireUrl = false }) {
  if (!expectedHwnd || String(expectedHwnd) === "0") {
    return { ok: false, code: WRONG_FOREGROUND_WINDOW, reason: "no target Chrome window handle" };
  }
  if (!foregroundHwnd || String(foregroundHwnd) === "0") {
    return { ok: false, code: WRONG_FOREGROUND_WINDOW, reason: "no active foreground window" };
  }
  if (String(foregroundHwnd) !== String(expectedHwnd)) {
    return { ok: false, code: WRONG_FOREGROUND_WINDOW, reason: "foreground HWND does not match the Chrome window launched by this script" };
  }
  const pidList = Array.isArray(allowedPids) ? allowedPids.map(Number) : [...(allowedPids || [])].map(Number);
  if (!pidList.includes(Number(foregroundPid))) {
    return { ok: false, code: WRONG_FOREGROUND_WINDOW, reason: "foreground PID is outside the launched Chrome instance" };
  }
  const cleanUrl = typeof url === "string" ? url.trim() : "";
  const cleanTitle = typeof title === "string" ? title.trim() : "";
  if (cleanUrl) {
    if (!isHaravanAccountUrl(cleanUrl)) {
      return { ok: false, code: WRONG_FOREGROUND_WINDOW, reason: "foreground Chrome URL is not accounts.haravan.com" };
    }
    return { ok: true };
  }
  if (requireUrl) {
    return { ok: false, code: WRONG_FOREGROUND_WINDOW, reason: "foreground Chrome URL is empty (accounts.haravan.com URL required)" };
  }
  // If Chrome omnibox temporarily returns empty text while loading/switching, require explicit Haravan title (never New Tab).
  if (cleanTitle && /haravan/i.test(cleanTitle) && !/^(new tab|tab mới|google chrome)$/i.test(cleanTitle)) {
    return { ok: true };
  }
  return { ok: false, code: WRONG_FOREGROUND_WINDOW, reason: "could not verify accounts.haravan.com URL or Haravan title on foreground window" };
}

function envWithoutElectronRunAsNode(baseEnv = process.env) {
  const clean = { ...baseEnv };
  delete clean.ELECTRON_RUN_AS_NODE;
  return clean;
}

export async function createWindowsChromeDriver({ launchedPid = 0, userDataDir = "" } = {}) {
  let targetLaunchedPid = launchedPid;
  let targetUserDataDir = userDataDir;
  const child = spawn(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-STA", "-ExecutionPolicy", "Bypass", "-File", PS_HELPER_PATH],
    {
      env: envWithoutElectronRunAsNode(process.env),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      shell: false,
    },
  );

  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  const waiters = [];
  let stderrTail = "";
  let closed = false;

  child.stderr.on("data", (chunk) => {
    stderrTail = (stderrTail + chunk.toString("utf8")).slice(-2000);
  });

  const failPending = (msg) => {
    closed = true;
    while (waiters.length) {
      const w = waiters.shift();
      w.reject(new Error(msg));
    }
  };

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    const w = waiters.shift();
    if (w) w.resolve(parsed);
  });

  child.on("close", (code) => {
    failPending(`win-chrome-input helper exited (${code})${stderrTail ? `: ${stderrTail}` : ""}`);
  });
  child.on("error", (err) => {
    failPending(`win-chrome-input helper failed: ${err.message}`);
  });

  const nextResponse = (timeoutMs = 15_000) =>
    new Promise((resolve, reject) => {
      if (closed) {
        reject(new Error("win-chrome-input helper is closed"));
        return;
      }
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(entry);
        if (idx >= 0) waiters.splice(idx, 1);
        reject(new Error("win-chrome-input helper timed out"));
      }, timeoutMs);
      timer.unref?.();
      const entry = {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      };
      waiters.push(entry);
    });

  const readyPromise = nextResponse(60_000);
  const ready = await readyPromise;
  if (!ready?.ready) throw new Error("win-chrome-input helper did not become ready");

  const rpc = async (payload, timeoutMs = 15_000) => {
    if (closed) throw new Error("win-chrome-input helper is closed");
    const p = nextResponse(timeoutMs);
    child.stdin.write(`${JSON.stringify(payload)}\n`);
    return p;
  };

  return {
    setTarget({ launchedPid: nextPid = 0, userDataDir: nextDir = "" } = {}) {
      targetLaunchedPid = nextPid;
      targetUserDataDir = nextDir;
    },
    async findWindow() {
      return rpc({ cmd: "findWindow", launchedPid: targetLaunchedPid, userDataDir: targetUserDataDir });
    },
    async activateWindow(hwnd) {
      return rpc({ cmd: "activateWindow", hwnd: String(hwnd) });
    },
    async inspect(hwnd, { includeDocProbe = false } = {}) {
      const ins = await rpc({ cmd: "inspect", hwnd: String(hwnd), launchedPid: targetLaunchedPid, userDataDir: targetUserDataDir, includeDocProbe });
      return {
        ...ins,
        turnstileChallenge: detectTurnstileChallengeText(ins.turnstileTexts),
      };
    },
    async focusDocumentInput(hwnd, _kind) {
      return rpc({ cmd: "focusDocumentInput", hwnd: String(hwnd) });
    },
    async typeEmailAndSubmit({ hwnd, allowedPids, email }) {
      const res = await rpc({ cmd: "typeEmailAndSubmit", hwnd: String(hwnd), allowedPids, email });
      if (!res.ok && String(res.code || "").startsWith(WRONG_FOREGROUND_WINDOW)) {
        return { ok: false, code: WRONG_FOREGROUND_WINDOW, reason: res.code };
      }
      return res;
    },
    async pasteOtp({ hwnd, allowedPids }) {
      const res = await rpc({ cmd: "pasteOtp", hwnd: String(hwnd), allowedPids });
      if (!res.ok && String(res.code || "").startsWith(WRONG_FOREGROUND_WINDOW)) {
        return { ok: false, code: WRONG_FOREGROUND_WINDOW, reason: res.code };
      }
      return res;
    },
    async pressEnter({ hwnd, allowedPids }) {
      const res = await rpc({ cmd: "pressEnter", hwnd: String(hwnd), allowedPids });
      if (!res.ok && String(res.code || "").startsWith(WRONG_FOREGROUND_WINDOW)) {
        return { ok: false, code: WRONG_FOREGROUND_WINDOW, reason: res.code };
      }
      return res;
    },
    async clickConsentIfPresent({ hwnd }) {
      return rpc({ cmd: "clickConsent", hwnd: String(hwnd) });
    },
    async closeChromeAndQuit(hwnd = "0") {
      try {
        if (!closed) {
          await rpc({ cmd: "closeChrome", hwnd: String(hwnd || "0"), launchedPid: targetLaunchedPid, userDataDir: targetUserDataDir }, 10_000).catch(() => {});
          await rpc({ cmd: "quit" }, 3000).catch(() => {});
        }
      } finally {
        try {
          rl.close();
        } catch {}
        try {
          child.kill();
        } catch {}
        if (targetUserDataDir) {
          try {
            fs.rmSync(targetUserDataDir, { recursive: true, force: true });
          } catch {}
        }
      }
    },
  };
}
