/**
 * Clean desktop Chrome Haravan OTP login capability (`anti.hrv.clean_login`).
 *
 * Runs inside the Electron main process on `WinSta0\Default` so backgrounded/isolated
 * agent shells (`agy` with `THREAD_DESKTOP=exebox-...`, where `GetForegroundWindow()`
 * is 0) can still invoke OS-level Chrome login safely without remote debugging or
 * browser-view injection. Never solves, clicks, waits out, or bypasses Turnstile.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import {
  CapabilityError,
  type CapabilityRequestContext,
} from '../../shared/control-plane-contracts';
import type { CapabilityCatalogue } from './capability-catalogue';
// Circular edge (browser-capabilities registers this module): resolved lazily inside registration.
import * as browserCaps from './browser-capabilities';

export const HRV_CLEAN_LOGIN_CAPABILITY = 'anti.hrv.clean_login';
export const HRV_CLEAN_LOGIN_POLICY_TIMEOUT_MS = 220_000;
export const HRV_CLEAN_LOGIN_CANCELLATION_ACK_MS = 10_000;
/** Leaves margin inside `executionDeadlineMs` (220s - 10s = 210s) so timeout returns a structured result first. */
export const HRV_CLEAN_LOGIN_MAX_CHILD_WAIT_MS = 205_000;

export type HrvAccount = 'services' | 'support';

const ALLOWED_ACCOUNTS: readonly HrvAccount[] = ['services', 'support'];
const ALLOWED_PARAM_KEYS = new Set(['job', 'account', 'org', 'cwd', 'timeoutSec', 'turnstileWaitSec', 'waitHuman', 'dryRun']);
const JOB_RE = /^[A-Za-z0-9._-]{1,80}$/;
const ORG_RE = /^\d{1,20}$/;
export const DEFAULT_TIMEOUT_SEC = 170;
export const MIN_TIMEOUT_SEC = 1;
export const MAX_TIMEOUT_SEC = 180;
const DEFAULT_TURNSTILE_WAIT_SEC = 15;
const MIN_TURNSTILE_WAIT_SEC = 1;
const MAX_TURNSTILE_WAIT_SEC = 60;
const MAX_STDOUT_BYTES = 128 * 1024;
const MAX_EVENTS = 50;
const MAX_STRING_LEN = 400;

export interface HrvCleanLoginParams {
  job: string;
  account: HrvAccount;
  org?: string;
  cwd?: string;
  timeoutSec: number;
  turnstileWaitSec: number;
  waitHuman: boolean;
  dryRun: boolean;
}

export interface HrvCleanLoginEvent {
  status?: string;
  step?: string;
  account?: string;
  email?: string;
  orgId?: string | null;
  job?: string;
  timeoutSec?: number;
  turnstileWaitSec?: number;
  url?: string;
  remoteDebugging?: boolean;
  otpUsed?: boolean;
  verified?: boolean;
  themeId?: string | null;
  role?: string | null;
  len?: number | null;
  ageSec?: number | null;
  clipboardCleared?: boolean;
  waitedSec?: number | null;
  code?: string | number;
  reason?: string;
  error?: string;
  holder?: { job?: string; pid?: number; at?: number };
  warning?: string;
  steps?: string[];
  chrome?: { launch?: boolean; path?: string | null; chromeArgs?: string[] | null };
}

export interface HrvCleanLoginResult {
  ok: boolean;
  exitCode: number;
  status: string;
  account: HrvAccount;
  orgId: string | null;
  job: string;
  dryRun: boolean;
  durationMs: number;
  step?: string;
  code?: string | number;
  reason?: string;
  error?: string;
  otpUsed?: boolean;
  verified?: boolean;
  themeId?: string | null;
  role?: string | null;
  clipboardCleared?: boolean;
  waitedSec?: number | null;
  remoteDebugging?: boolean;
  url?: string;
  holder?: { job?: string; pid?: number; at?: number };
  warning?: string;
  steps?: string[];
  chrome?: { launch?: boolean; path?: string | null; chromeArgs?: string[] | null };
  events: HrvCleanLoginEvent[];
}

export interface HrvCleanLoginDeps {
  resolveScript?: () => string;
  otpFetchPath?: string;
  env?: NodeJS.ProcessEnv;
  maxChildWaitMs?: number;
}

function invalid(message: string): CapabilityError {
  return new CapabilityError('INVALID_ARGUMENT', `${HRV_CLEAN_LOGIN_CAPABILITY}: ${message}`);
}

export function parseHrvCleanLoginParams(raw: Record<string, unknown> | undefined): HrvCleanLoginParams {
  if (raw !== undefined && (raw === null || typeof raw !== 'object' || Array.isArray(raw))) {
    throw invalid('arguments must be an object');
  }
  const p = raw ?? {};
  for (const key of Object.keys(p)) {
    if (!ALLOWED_PARAM_KEYS.has(key)) {
      throw invalid(`unknown or disallowed argument '${key}'`);
    }
  }
  if (typeof p.job !== 'string' || !JOB_RE.test(p.job)) {
    throw invalid('job is required and must match /^[A-Za-z0-9._-]{1,80}$/');
  }

  let account: HrvAccount = 'services';
  if (p.account !== undefined) {
    if (typeof p.account !== 'string' || !(ALLOWED_ACCOUNTS as readonly string[]).includes(p.account)) {
      throw invalid('account must be "services" or "support"');
    }
    account = p.account as HrvAccount;
  }

  let org: string | undefined;
  if (p.org !== undefined) {
    if (typeof p.org !== 'string' || !ORG_RE.test(p.org)) {
      throw invalid('org must be a numeric string of 1 to 20 digits');
    }
    org = p.org;
  }

  let cwd: string | undefined;
  if (p.cwd !== undefined) {
    if (typeof p.cwd !== 'string' || !p.cwd.trim() || p.cwd.includes('\0')) {
      throw invalid('cwd must be a non-empty directory path');
    }
    const resolvedCwd = path.resolve(p.cwd.trim());
    let hasBinding = false;
    try {
      hasBinding = fs.statSync(resolvedCwd).isDirectory() && fs.existsSync(path.join(resolvedCwd, '.haravan-cli_local.json'));
    } catch {}
    if (!hasBinding) {
      throw invalid('cwd must be an existing bound theme directory containing .haravan-cli_local.json');
    }
    cwd = resolvedCwd;
  }

  let timeoutSec = DEFAULT_TIMEOUT_SEC;
  if (p.timeoutSec !== undefined) {
    if (typeof p.timeoutSec !== 'number' || !Number.isInteger(p.timeoutSec) || p.timeoutSec < MIN_TIMEOUT_SEC || p.timeoutSec > MAX_TIMEOUT_SEC) {
      throw invalid(`timeoutSec must be an integer between ${MIN_TIMEOUT_SEC} and ${MAX_TIMEOUT_SEC}`);
    }
    timeoutSec = p.timeoutSec;
  }

  let turnstileWaitSec = DEFAULT_TURNSTILE_WAIT_SEC;
  if (p.turnstileWaitSec !== undefined) {
    if (typeof p.turnstileWaitSec !== 'number' || !Number.isInteger(p.turnstileWaitSec) || p.turnstileWaitSec < MIN_TURNSTILE_WAIT_SEC || p.turnstileWaitSec > MAX_TURNSTILE_WAIT_SEC) {
      throw invalid(`turnstileWaitSec must be an integer between ${MIN_TURNSTILE_WAIT_SEC} and ${MAX_TURNSTILE_WAIT_SEC}`);
    }
    turnstileWaitSec = p.turnstileWaitSec;
  }

  let waitHuman = false;
  if (p.waitHuman !== undefined) {
    if (typeof p.waitHuman !== 'boolean') {
      throw invalid('waitHuman must be a boolean');
    }
    waitHuman = p.waitHuman;
  }

  let dryRun = false;
  if (p.dryRun !== undefined) {
    if (typeof p.dryRun !== 'boolean') {
      throw invalid('dryRun must be a boolean');
    }
    dryRun = p.dryRun;
  }

  return {
    job: p.job,
    account,
    ...(org !== undefined ? { org } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    timeoutSec,
    turnstileWaitSec,
    waitHuman,
    dryRun,
  };
}

/** Resolve `scripts/leader/hrv-clean-login.mjs` from `.compiled/` or repo root. */
export function resolveHrvCleanLoginScript(
  startDir: string = __dirname,
  exists: (p: string) => boolean = fs.existsSync,
): string {
  let dir = startDir;
  for (let i = 0; i < 8; i++) {
    const candidate = path.join(dir, 'scripts', 'leader', 'hrv-clean-login.mjs');
    if (exists(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new CapabilityError('FILE_NOT_FOUND', `${HRV_CLEAN_LOGIN_CAPABILITY}: scripts/leader/hrv-clean-login.mjs was not found next to the app`);
}

/** Whitelisted CLI arguments only — never `--chrome-path`, `--no-chrome`, or arbitrary flags. */
export function buildHrvCleanLoginArgs(scriptPath: string, params: HrvCleanLoginParams): string[] {
  const args = [
    scriptPath,
    '--job', params.job,
    '--account', params.account,
    ...(params.org ? ['--org', params.org] : []),
    ...(params.cwd ? ['--cwd', params.cwd] : []),
    '--timeout-sec', String(params.timeoutSec),
    '--turnstile-wait-sec', String(params.turnstileWaitSec),
    ...(params.waitHuman ? ['--wait-human'] : []),
    ...(params.dryRun ? ['--dry-run'] : []),
  ];
  return args;
}

function redactSensitiveText(value: unknown, maxLen = MAX_STRING_LEN): string {
  const raw = String(value ?? '');
  const sanitized = raw
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/ANTIFAN_SECRET_[A-Z0-9_]*(?:\s*[:=]\s*\S+)?/g, 'ANTIFAN_SECRET_[REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g, '[REDACTED_JWT]')
    .replace(
      /\b(otp|access_token|refresh_token|id_token|token|secret|password|cookie|set-cookie|authorization|read[_-]?key|webhook[_-]?key)\s*[:=]\s*["']?([^\s"',;}{\r\n]+)["']?/gi,
      '$1=[REDACTED]',
    );
  return sanitized.length > maxLen ? `${sanitized.slice(0, maxLen)}...` : sanitized;
}

function sanitizeUrlText(value: unknown): string {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  try {
    const parsed = new URL(raw);
    return redactSensitiveText(`${parsed.origin}${parsed.pathname}`, MAX_STRING_LEN);
  } catch {
    return redactSensitiveText(raw.split('?')[0] ?? raw, MAX_STRING_LEN);
  }
}

function sanitizeEvent(raw: unknown): HrvCleanLoginEvent | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const out: HrvCleanLoginEvent = {};

  if (typeof obj.status === 'string') out.status = redactSensitiveText(obj.status, 120);
  if (typeof obj.step === 'string') out.step = redactSensitiveText(obj.step, 120);
  if (typeof obj.account === 'string') out.account = redactSensitiveText(obj.account, 60);
  if (typeof obj.email === 'string') out.email = redactSensitiveText(obj.email, 120);
  if (obj.orgId === null || typeof obj.orgId === 'string') {
    out.orgId = obj.orgId === null ? null : redactSensitiveText(obj.orgId, 40);
  }
  if (typeof obj.job === 'string') out.job = redactSensitiveText(obj.job, 100);
  if (typeof obj.timeoutSec === 'number' && Number.isFinite(obj.timeoutSec)) out.timeoutSec = obj.timeoutSec;
  if (typeof obj.turnstileWaitSec === 'number' && Number.isFinite(obj.turnstileWaitSec)) out.turnstileWaitSec = obj.turnstileWaitSec;
  if (typeof obj.url === 'string') out.url = sanitizeUrlText(obj.url);
  if (typeof obj.remoteDebugging === 'boolean') out.remoteDebugging = obj.remoteDebugging;
  if (typeof obj.otpUsed === 'boolean') out.otpUsed = obj.otpUsed;
  if (typeof obj.verified === 'boolean') out.verified = obj.verified;
  if (obj.themeId === null || typeof obj.themeId === 'string') {
    out.themeId = obj.themeId === null ? null : redactSensitiveText(obj.themeId, 40);
  }
  if (obj.role === null || typeof obj.role === 'string') {
    out.role = obj.role === null ? null : redactSensitiveText(obj.role, 40);
  }
  if (obj.len === null || (typeof obj.len === 'number' && Number.isFinite(obj.len))) out.len = obj.len;
  if (obj.ageSec === null || (typeof obj.ageSec === 'number' && Number.isFinite(obj.ageSec))) out.ageSec = obj.ageSec;
  if (typeof obj.clipboardCleared === 'boolean') out.clipboardCleared = obj.clipboardCleared;
  if (obj.waitedSec === null || (typeof obj.waitedSec === 'number' && Number.isFinite(obj.waitedSec))) out.waitedSec = obj.waitedSec;
  if (typeof obj.code === 'number' && Number.isFinite(obj.code)) out.code = obj.code;
  else if (typeof obj.code === 'string') out.code = redactSensitiveText(obj.code, 120);
  if (typeof obj.reason === 'string') out.reason = redactSensitiveText(obj.reason, MAX_STRING_LEN);
  if (typeof obj.error === 'string') out.error = redactSensitiveText(obj.error, MAX_STRING_LEN);
  if (typeof obj.warning === 'string') out.warning = redactSensitiveText(obj.warning, MAX_STRING_LEN);

  if (obj.holder && typeof obj.holder === 'object' && !Array.isArray(obj.holder)) {
    const h = obj.holder as Record<string, unknown>;
    const cleanHolder: { job?: string; pid?: number; at?: number } = {};
    if (typeof h.job === 'string') cleanHolder.job = redactSensitiveText(h.job, 100);
    if (typeof h.pid === 'number' && Number.isFinite(h.pid)) cleanHolder.pid = h.pid;
    if (typeof h.at === 'number' && Number.isFinite(h.at)) cleanHolder.at = h.at;
    if (Object.keys(cleanHolder).length > 0) out.holder = cleanHolder;
  }

  if (Array.isArray(obj.steps)) {
    out.steps = obj.steps.slice(0, 20).map((s) => redactSensitiveText(s, 160));
  }

  if (obj.chrome && typeof obj.chrome === 'object' && !Array.isArray(obj.chrome)) {
    const c = obj.chrome as Record<string, unknown>;
    const cleanChrome: { launch?: boolean; path?: string | null; chromeArgs?: string[] | null } = {};
    if (typeof c.launch === 'boolean') cleanChrome.launch = c.launch;
    if (c.path === null || typeof c.path === 'string') {
      cleanChrome.path = c.path === null ? null : redactSensitiveText(c.path, 260);
    }
    if (c.chromeArgs === null) cleanChrome.chromeArgs = null;
    else if (Array.isArray(c.chromeArgs)) {
      cleanChrome.chromeArgs = c.chromeArgs.slice(0, 12).map((a) => redactSensitiveText(a, 160));
    }
    if (Object.keys(cleanChrome).length > 0) out.chrome = cleanChrome;
  }

  return Object.keys(out).length > 0 ? out : null;
}

export function sanitizeHrvCleanLoginOutput(
  stdout: string,
  exitCode: number,
  params: HrvCleanLoginParams,
  durationMs: number,
  extras: { timedOut?: boolean; aborted?: boolean } = {},
): HrvCleanLoginResult {
  const events: HrvCleanLoginEvent[] = [];
  for (const line of String(stdout).split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const clean = sanitizeEvent(parsed);
    if (clean) {
      events.push(clean);
      if (events.length >= MAX_EVENTS) break;
    }
  }

  const last = events.length > 0 ? events[events.length - 1] : undefined;
  const timedOut = extras.timedOut === true;
  const aborted = extras.aborted === true;
  const status = timedOut
    ? 'LOGIN_TIMEOUT'
    : aborted
    ? 'CANCELLED'
    : (last?.status || (exitCode === 0 ? 'LOGIN_OK' : 'HRV_LOGIN_FAILED'));

  return {
    ok: exitCode === 0 && !timedOut && !aborted,
    exitCode,
    status,
    account: params.account,
    orgId: params.org ?? last?.orgId ?? null,
    job: params.job,
    dryRun: params.dryRun,
    durationMs,
    ...(last?.step !== undefined ? { step: last.step } : {}),
    ...(last?.code !== undefined ? { code: last.code } : {}),
    ...(last?.reason !== undefined ? { reason: last.reason } : {}),
    ...(last?.error !== undefined ? { error: last.error } : {}),
    ...(last?.otpUsed !== undefined ? { otpUsed: last.otpUsed } : {}),
    ...(last?.verified !== undefined ? { verified: last.verified } : {}),
    ...(last?.themeId !== undefined ? { themeId: last.themeId } : {}),
    ...(last?.role !== undefined ? { role: last.role } : {}),
    ...(last?.clipboardCleared !== undefined ? { clipboardCleared: last.clipboardCleared } : {}),
    ...(last?.waitedSec !== undefined ? { waitedSec: last.waitedSec } : {}),
    ...(last?.remoteDebugging !== undefined ? { remoteDebugging: last.remoteDebugging } : {}),
    ...(last?.url !== undefined ? { url: last.url } : {}),
    ...(last?.holder !== undefined ? { holder: last.holder } : {}),
    ...(last?.warning !== undefined ? { warning: last.warning } : {}),
    ...(last?.steps !== undefined ? { steps: last.steps } : {}),
    ...(last?.chrome !== undefined ? { chrome: last.chrome } : {}),
    events,
  };
}

function killChildTree(child: ChildProcess): void {
  try {
    child.kill();
  } catch {}
  if (process.platform === 'win32' && child.pid) {
    try {
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, shell: false });
    } catch {}
  }
}

function resolveOtpFetchPath(scriptPath: string, overridePath?: string): string {
  return overridePath ?? path.join(path.dirname(scriptPath), 'otp-fetch.mjs');
}

/** Best-effort clipboard + lock cleanup when a child had to be aborted or forcibly timed out. */
function runDefensiveCleanup(otpFetchPath: string, job: string, childEnv: NodeJS.ProcessEnv): void {
  if (!otpFetchPath || !fs.existsSync(otpFetchPath)) return;
  try {
    spawnSync(process.execPath, [otpFetchPath, '--clear'], {
      env: childEnv,
      timeout: 5000,
      windowsHide: true,
      stdio: 'ignore',
      shell: false,
    });
  } catch {}
  try {
    spawnSync(process.execPath, [otpFetchPath, '--unlock', '--job', job], {
      env: childEnv,
      timeout: 5000,
      windowsHide: true,
      stdio: 'ignore',
      shell: false,
    });
  } catch {}
}

export async function runHrvCleanLogin(
  params: HrvCleanLoginParams,
  options: {
    scriptPath: string;
    otpFetchPath?: string;
    env?: NodeJS.ProcessEnv;
    signal?: AbortSignal;
    maxChildWaitMs?: number;
  },
): Promise<HrvCleanLoginResult> {
  const startedAt = Date.now();
  if (options.signal?.aborted) {
    return sanitizeHrvCleanLoginOutput('', 1, params, 0, { aborted: true });
  }

  const baseEnv = options.env ?? process.env;
  const childEnv: NodeJS.ProcessEnv = { ...baseEnv, ELECTRON_RUN_AS_NODE: '1' };
  const otpFetchPath = resolveOtpFetchPath(options.scriptPath, options.otpFetchPath);
  const maxWaitMs = options.maxChildWaitMs ?? HRV_CLEAN_LOGIN_MAX_CHILD_WAIT_MS;
  // Clamp child --timeout-sec so `hrv-clean-login.mjs` expires and runs its own `finally` >= 20s before `boundTimer`.
  const effectiveTimeoutSec =
    maxWaitMs > 20_000
      ? Math.min(params.timeoutSec, Math.max(1, Math.floor((maxWaitMs - 20_000) / 1000)))
      : params.timeoutSec;
  const args = buildHrvCleanLoginArgs(options.scriptPath, { ...params, timeoutSec: effectiveTimeoutSec });
  const requestedBoundMs = (effectiveTimeoutSec + 30) * 1000;
  const boundMs = Math.max(50, Math.min(requestedBoundMs, maxWaitMs));

  return new Promise<HrvCleanLoginResult>((resolve, reject) => {
    let stdout = '';
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let boundTimer: NodeJS.Timeout | undefined;
    let forceKillTimer: NodeJS.Timeout | undefined;
    let settleFallbackTimer: NodeJS.Timeout | undefined;

    let child: ChildProcess;
    try {
      child = spawn(process.execPath, args, {
        cwd: params.cwd ?? os.tmpdir(),
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false,
      });
    } catch (err) {
      reject(new CapabilityError('LAUNCH_ERROR', `${HRV_CLEAN_LOGIN_CAPABILITY}: failed to start hrv-clean-login (${err instanceof Error ? err.message : String(err)})`));
      return;
    }

    const cleanupTimers = () => {
      if (boundTimer) clearTimeout(boundTimer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      if (settleFallbackTimer) clearTimeout(settleFallbackTimer);
      options.signal?.removeEventListener('abort', onAbort);
    };

    const finishResolve = (exitCode: number) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      if (timedOut || aborted) {
        runDefensiveCleanup(otpFetchPath, params.job, childEnv);
      }
      resolve(sanitizeHrvCleanLoginOutput(stdout, exitCode, params, Date.now() - startedAt, { timedOut, aborted }));
    };

    const stopChild = () => {
      try {
        child.kill();
      } catch {}
      if (!forceKillTimer) {
        forceKillTimer = setTimeout(() => {
          killChildTree(child);
        }, 1200);
        forceKillTimer.unref?.();
      }
      if (!settleFallbackTimer) {
        settleFallbackTimer = setTimeout(() => {
          killChildTree(child);
          try {
            child.stdout?.destroy();
            child.stderr?.destroy();
          } catch {}
          finishResolve(1);
        }, 3500);
        settleFallbackTimer.unref?.();
      }
    };

    const onAbort = () => {
      aborted = true;
      stopChild();
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    boundTimer = setTimeout(() => {
      timedOut = true;
      stopChild();
    }, boundMs);
    boundTimer.unref?.();

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length >= MAX_STDOUT_BYTES) return;
      stdout += chunk.toString('utf8', 0, Math.min(chunk.length, MAX_STDOUT_BYTES - stdout.length));
    });
    // Drain stderr without retaining or returning it so secrets/tokens can never leak via child diagnostics.
    child.stderr?.resume();

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      reject(new CapabilityError('LAUNCH_ERROR', `${HRV_CLEAN_LOGIN_CAPABILITY}: hrv-clean-login spawn error (${err.message})`));
    });

    child.on('close', (code) => {
      finishResolve(typeof code === 'number' ? code : 1);
    });
  });
}

export function registerHrvLoginCapabilities(
  catalogue: CapabilityCatalogue,
  deps: HrvCleanLoginDeps = {},
): void {
  const resolveScript = deps.resolveScript ?? (() => resolveHrvCleanLoginScript());

  catalogue.register({
    name: HRV_CLEAN_LOGIN_CAPABILITY,
    description:
      'Sign in to Haravan on Windows desktop (WinSta0\\Default) by launching clean desktop Chrome without remote debugging, ' +
      'entering the selected Zoho mailbox email, fetching the OTP via otp-fetch.mjs into Chrome, and clearing the clipboard immediately. ' +
      'Reports NEEDS_HUMAN_TURNSTILE or WRONG_FOREGROUND_WINDOW honestly and never bypasses CAPTCHA/Turnstile.',
    risk: 'write',
    requiresBrowserTarget: false,
    policy: browserCaps.makeBrowserPolicy({
      effect: 'interactive-effect',
      risk: 'write',
      requiresBrowserTarget: false,
      lane: 'unbounded',
      timeoutMs: HRV_CLEAN_LOGIN_POLICY_TIMEOUT_MS,
      cancellationAckTimeoutMs: HRV_CLEAN_LOGIN_CANCELLATION_ACK_MS,
      duplicateMode: 'reject-concurrent',
      ownerCancellationBehavior: 'abort-immediate',
      subscriberDisconnectBehavior: 'abort-when-unobserved',
    }),
    inputSchema: {
      type: 'object',
      properties: {
        job: { type: 'string', pattern: '^[A-Za-z0-9._-]{1,80}$', description: 'Lock owner job id' },
        account: { type: 'string', enum: ['services', 'support'], description: 'Default services' },
        org: { type: 'string', pattern: '^\\d{1,20}$', description: 'Optional numeric org id' },
        cwd: { type: 'string', description: 'Optional bound theme folder containing .haravan-cli_local.json' },
        timeoutSec: { type: 'integer', minimum: MIN_TIMEOUT_SEC, maximum: MAX_TIMEOUT_SEC, description: '1-180, default 170' },
        turnstileWaitSec: { type: 'integer', minimum: MIN_TURNSTILE_WAIT_SEC, maximum: MAX_TURNSTILE_WAIT_SEC, description: '1-60, default 15' },
        waitHuman: { type: 'boolean', description: 'Wait passively for owner on Turnstile (default false)' },
        dryRun: { type: 'boolean', description: 'Plan only (default false)' },
      },
      required: ['job'],
    },
    execute: async (rawParams: Record<string, unknown>, context: CapabilityRequestContext): Promise<HrvCleanLoginResult> => {
      const params = parseHrvCleanLoginParams(rawParams);
      const scriptPath = resolveScript();
      return runHrvCleanLogin(params, {
        scriptPath,
        ...(deps.otpFetchPath ? { otpFetchPath: deps.otpFetchPath } : {}),
        ...(deps.env ? { env: deps.env } : {}),
        ...(deps.maxChildWaitMs !== undefined ? { maxChildWaitMs: deps.maxChildWaitMs } : {}),
        signal: context.signal,
      });
    },
  });
}
