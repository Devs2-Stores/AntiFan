import { after, describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  CapabilityError,
  type CapabilityRequestContext,
  type RuntimeLease,
} from '../../src/shared/control-plane-contracts';
import { CapabilityCatalogue } from '../../src/main/tools/capability-catalogue';
import { BrowserControlPort, type BrowserHostPort } from '../../src/main/tools/browser-control-port';
import { registerBrowserCapabilities } from '../../src/main/tools/browser-capabilities';
import {
  DEFAULT_TIMEOUT_SEC,
  HRV_CLEAN_LOGIN_CANCELLATION_ACK_MS,
  HRV_CLEAN_LOGIN_CAPABILITY,
  HRV_CLEAN_LOGIN_MAX_CHILD_WAIT_MS,
  HRV_CLEAN_LOGIN_POLICY_TIMEOUT_MS,
  MAX_TIMEOUT_SEC,
  buildHrvCleanLoginArgs,
  parseHrvCleanLoginParams,
  registerHrvLoginCapabilities,
  resolveHrvCleanLoginScript,
} from '../../src/main/tools/hrv-login-capabilities';

const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hrv-login-cap-test-'));
after(() => {
  fs.rmSync(TEMP, { recursive: true, force: true });
});

describe('anti.hrv.clean_login capability', () => {
  const projectId = 'proj-hrv-login-test';
  const workspaceId = 'ws-hrv-login-test';
  const runtimeId = 'rt-hrv-login-test';

  const makeContext = (grant: 'read' | 'write', signal?: AbortSignal): CapabilityRequestContext => {
    const lease: RuntimeLease = {
      token: 'lease-tok',
      expiresAt: Date.now() + 60_000,
      runtimeId,
      projectId,
      workspaceId,
      protocolVersion: 1,
      hostEpoch: 1,
      ownerPid: process.pid,
      issuedAt: Date.now(),
    };
    return {
      lease,
      leaseToken: 'lease-tok',
      projectId,
      workspaceId,
      runId: 'run-1',
      attemptId: 'att-1',
      grant,
      ...(signal ? { signal } : {}),
    };
  };

  const makeCatalogue = () =>
    new CapabilityCatalogue({
      runtime: { mode: 'standalone', lifecycle: 'active' },
      projectId,
      workspaceId,
      runtimeId,
      hostEpoch: 1,
    });

  const makeStubBrowser = (): BrowserControlPort => {
    const host: BrowserHostPort = {
      getTabList: () => [],
      navigate: async () => true,
      reload: async () => true,
      getDom: async () => '<html></html>',
      captureScreenshot: async () => 'img',
      evalJs: async () => null,
    };
    return new BrowserControlPort(host);
  };

  it('registers via registerBrowserCapabilities into a real CapabilityCatalogue with valid write policy and unbounded lane', () => {
    const catalogue = makeCatalogue();
    registerBrowserCapabilities(catalogue, makeStubBrowser());

    assert.equal(catalogue.has(HRV_CLEAN_LOGIN_CAPABILITY), true);
    assert.equal(
      catalogue.list({ grant: 'read' }).some((t) => t.name === HRV_CLEAN_LOGIN_CAPABILITY),
      false,
      'read grant must not expose clean_login',
    );
    assert.equal(
      catalogue.list({ grant: 'write' }).some((t) => t.name === HRV_CLEAN_LOGIN_CAPABILITY),
      true,
      'write grant must expose clean_login',
    );

    const def = catalogue.get(HRV_CLEAN_LOGIN_CAPABILITY);
    assert.ok(def);
    assert.equal(def.risk, 'write');
    assert.equal(Boolean(def.requiresBrowserTarget), false);
    assert.equal(def.policy.effect, 'interactive-effect');
    assert.equal(def.policy.schedulerLane, 'unbounded');
    assert.equal(def.policy.duplicateMode, 'reject-concurrent');
    assert.equal(def.policy.timeoutMs, HRV_CLEAN_LOGIN_POLICY_TIMEOUT_MS);
    assert.equal(def.policy.cancellationAckTimeoutMs, HRV_CLEAN_LOGIN_CANCELLATION_ACK_MS);
  });

  it('resolves scripts/leader/hrv-clean-login.mjs for both repo root and .compiled layouts', () => {
    const resolved = resolveHrvCleanLoginScript();
    assert.equal(fs.existsSync(resolved), true, `expected script to exist at ${resolved}`);

    const fakeRepo = path.join(TEMP, 'layout-repo');
    const fakeCompiledTools = path.join(fakeRepo, '.compiled', 'src', 'main', 'tools');
    const fakeRepoTools = path.join(fakeRepo, 'src', 'main', 'tools');
    const compiledScript = path.join(fakeRepo, '.compiled', 'scripts', 'leader', 'hrv-clean-login.mjs');
    const repoScript = path.join(fakeRepo, 'scripts', 'leader', 'hrv-clean-login.mjs');
    assert.equal(resolveHrvCleanLoginScript(fakeCompiledTools, (p) => p === compiledScript), compiledScript);
    assert.equal(resolveHrvCleanLoginScript(fakeRepoTools, (p) => p === repoScript), repoScript);
    assert.throws(() => resolveHrvCleanLoginScript(fakeRepoTools, () => false), /not found/);
  });

  it('builds only whitelisted CLI flags and rejects arbitrary paths, flags, or malformed inputs', async () => {
    const boundDir = path.join(TEMP, 'bound-theme-dir');
    fs.mkdirSync(boundDir, { recursive: true });
    fs.writeFileSync(path.join(boundDir, '.haravan-cli_local.json'), JSON.stringify({ org_id: '200001226892', theme_id: '1001525013' }));
    const unboundDir = path.join(TEMP, 'unbound-dir');
    fs.mkdirSync(unboundDir, { recursive: true });

    const parsed = parseHrvCleanLoginParams({ job: 'job_1.ok-a', account: 'support', org: '200001226892', cwd: boundDir, timeoutSec: 120, turnstileWaitSec: 10, waitHuman: true, dryRun: true });
    assert.deepEqual(parsed, { job: 'job_1.ok-a', account: 'support', org: '200001226892', cwd: boundDir, timeoutSec: 120, turnstileWaitSec: 10, waitHuman: true, dryRun: true });
    assert.deepEqual(buildHrvCleanLoginArgs('/abs/hrv-clean-login.mjs', parsed), [
      '/abs/hrv-clean-login.mjs',
      '--job', 'job_1.ok-a',
      '--account', 'support',
      '--org', '200001226892',
      '--cwd', boundDir,
      '--timeout-sec', '120',
      '--turnstile-wait-sec', '10',
      '--wait-human',
      '--dry-run',
    ]);

    const catalogue = makeCatalogue();
    registerHrvLoginCapabilities(catalogue);

    // Read grant is denied by policy.
    await assert.rejects(
      () => catalogue.dispatch(HRV_CLEAN_LOGIN_CAPABILITY, { job: 'j1', dryRun: true }, makeContext('read')),
      (err: unknown) => err instanceof CapabilityError && err.code === 'POLICY_DENIED',
    );

    const badPayloads: Array<Record<string, unknown>> = [
      {},
      { job: '' },
      { job: '../bad;rm -rf' },
      { job: 'a'.repeat(81) },
      { job: 'j1', account: 'admin' },
      { job: 'j1', org: 'abc' },
      { job: 'j1', org: '1'.repeat(21) },
      { job: 'j1', cwd: '' },
      { job: 'j1', cwd: path.join(TEMP, 'does-not-exist') },
      { job: 'j1', cwd: unboundDir },
      { job: 'j1', timeoutSec: 0 },
      { job: 'j1', timeoutSec: 181 },
      { job: 'j1', timeoutSec: 291 },
      { job: 'j1', timeoutSec: 12.5 },
      { job: 'j1', turnstileWaitSec: 0 },
      { job: 'j1', turnstileWaitSec: 61 },
      { job: 'j1', waitHuman: 'yes' },
      { job: 'j1', dryRun: 'yes' },
      { job: 'j1', chromePath: 'C:\\evil\\chrome.exe' },
      { job: 'j1', noChrome: true },
      { job: 'j1', cmd: 'calc.exe' },
    ];
    for (const payload of badPayloads) {
      await assert.rejects(
        () => catalogue.dispatch(HRV_CLEAN_LOGIN_CAPABILITY, payload, makeContext('write')),
        (err: unknown) => err instanceof CapabilityError && err.code === 'INVALID_ARGUMENT',
        `expected INVALID_ARGUMENT for ${JSON.stringify(payload)}`,
      );
    }
  });

  it('executes real hrv-clean-login.mjs --dry-run via ELECTRON_RUN_AS_NODE=1 cleanly', async () => {
    const catalogue = makeCatalogue();
    registerHrvLoginCapabilities(catalogue);

    const result = (await catalogue.dispatch(
      HRV_CLEAN_LOGIN_CAPABILITY,
      {
        job: 'cap-dryrun-test',
        account: 'support',
        org: '200001226892',
        timeoutSec: 120,
        turnstileWaitSec: 10,
        dryRun: true,
      },
      makeContext('write'),
    )) as Record<string, unknown>;

    assert.equal(result.ok, true);
    assert.equal(result.exitCode, 0);
    assert.equal(result.status, 'DRY_RUN');
    assert.equal(result.account, 'support');
    assert.equal(result.orgId, '200001226892');
    assert.equal(result.dryRun, true);
    assert.ok(Array.isArray(result.events) && result.events.length >= 1);
  });

  it('preserves honest status codes and never leaks OTP, keys, secrets, or raw stderr', async () => {
    const stubScript = path.join(TEMP, 'stub-turnstile-leak.mjs');
    fs.writeFileSync(
      stubScript,
      `
if (process.env.ELECTRON_RUN_AS_NODE !== '1') {
  console.log(JSON.stringify({ status: 'MISSING_ELECTRON_RUN_AS_NODE' }));
  process.exit(1);
}
process.stderr.write('RAW_STDERR_SECRET=topsecret999\\n');
process.stdout.write('non-json raw secret line with hidden_raw_stdout_secret\\n');
console.log(JSON.stringify({
  status: 'NEEDS_HUMAN_TURNSTILE',
  account: 'services',
  otp: '987654',
  token: 'tok_super_secret',
  secret: 'sec_xyz',
  env: { ANTIFAN_SECRET_OTP_INBOX_KEY: 'realkey_123' },
  reason: 'Challenge appeared with Bearer hidden_bearer_123 ANTIFAN_SECRET_OTP_INBOX_KEY=inline_secret otp=987654'
}));
process.exitCode = 4;
`,
      'utf8',
    );

    const catalogue = makeCatalogue();
    registerHrvLoginCapabilities(catalogue, { resolveScript: () => stubScript });

    const result = (await catalogue.dispatch(
      HRV_CLEAN_LOGIN_CAPABILITY,
      { job: 'leak-check', account: 'services', dryRun: false },
      makeContext('write'),
    )) as Record<string, unknown>;

    assert.equal(result.ok, false);
    assert.equal(result.exitCode, 4);
    assert.equal(result.status, 'NEEDS_HUMAN_TURNSTILE');

    const serialized = JSON.stringify(result);
    for (const secretText of [
      '987654',
      'tok_super_secret',
      'sec_xyz',
      'realkey_123',
      'hidden_bearer_123',
      'inline_secret',
      'topsecret999',
      'hidden_raw_stdout_secret',
    ]) {
      assert.equal(serialized.includes(secretText), false, `result must not leak '${secretText}'`);
    }
    assert.match(String(result.reason), /Bearer \[REDACTED\]/);
  });

  it('forwards verified/themeId/role and scrubs JWT, access_token, refresh_token and cookies', async () => {
    const fakeJwt = ['eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9', 'eyJzdWIiOiIxMjMifQ', 'sig_secret_val'].join('.');
    const stubScript = path.join(TEMP, 'stub-verified-and-jwt.mjs');
    fs.writeFileSync(
      stubScript,
      `
console.log(JSON.stringify({
  status: 'LOGIN_OK',
  account: 'services',
  orgId: '200001226892',
  otpUsed: true,
  verified: true,
  themeId: '1001525013',
  role: 'main',
  reason: 'ok with ${fakeJwt} access_token=at_123 refresh_token=rt_456 set-cookie=sid_789'
}));
`,
      'utf8',
    );

    const catalogue = makeCatalogue();
    registerHrvLoginCapabilities(catalogue, { resolveScript: () => stubScript });
    const res = (await catalogue.dispatch(
      HRV_CLEAN_LOGIN_CAPABILITY,
      { job: 'verified-fields' },
      makeContext('write'),
    )) as Record<string, unknown>;

    assert.equal(res.ok, true);
    assert.equal(res.orgId, '200001226892');
    assert.equal(res.verified, true);
    assert.equal(res.themeId, '1001525013');
    assert.equal(res.role, 'main');
    const serialized = JSON.stringify(res);
    for (const secret of [fakeJwt, 'at_123', 'rt_456', 'sid_789']) {
      assert.equal(serialized.includes(secret), false, `must redact ${secret}`);
    }
  });

  it('enforces bounded execution timeout and AbortSignal cancellation', async () => {
    const hangScript = path.join(TEMP, 'stub-hang.mjs');
    fs.writeFileSync(
      hangScript,
      `console.log(JSON.stringify({ status: 'CHROME_LAUNCHED', remoteDebugging: false }));\nsetTimeout(() => {}, 30000);\n`,
      'utf8',
    );

    const catalogue = makeCatalogue();
    registerHrvLoginCapabilities(catalogue, { resolveScript: () => hangScript, maxChildWaitMs: 250 });

    const t0 = Date.now();
    const timedOutResult = (await catalogue.dispatch(
      HRV_CLEAN_LOGIN_CAPABILITY,
      { job: 'timeout-check', timeoutSec: 120 },
      makeContext('write'),
    )) as Record<string, unknown>;
    assert.ok(Date.now() - t0 < 5000, 'bounded timeout should terminate child promptly');
    assert.equal(timedOutResult.ok, false);
    assert.equal(timedOutResult.status, 'LOGIN_TIMEOUT');

    const ac = new AbortController();
    setTimeout(() => ac.abort('user cancelled'), 150);
    const t1 = Date.now();
    const cancelledResult = (await catalogue.dispatch(
      HRV_CLEAN_LOGIN_CAPABILITY,
      { job: 'abort-check', timeoutSec: 120 },
      makeContext('write', ac.signal),
    )) as Record<string, unknown>;
    assert.ok(Date.now() - t1 < 5000, 'abort signal should terminate child promptly');
    assert.equal(cancelledResult.ok, false);
    assert.equal(cancelledResult.status, 'CANCELLED');
  });

  it('prevents timeout inversion (B1): DEFAULT_TIMEOUT_SEC=170, MAX_TIMEOUT_SEC=180, and clamps child --timeout-sec below maxChildWaitMs', async () => {
    assert.equal(DEFAULT_TIMEOUT_SEC, 170);
    assert.equal(MAX_TIMEOUT_SEC, 180);
    assert.ok(
      DEFAULT_TIMEOUT_SEC * 1000 <= HRV_CLEAN_LOGIN_MAX_CHILD_WAIT_MS - 20_000,
      'DEFAULT_TIMEOUT_SEC must leave >= 20s headroom below maxChildWaitMs',
    );
    assert.ok(
      MAX_TIMEOUT_SEC * 1000 <= HRV_CLEAN_LOGIN_MAX_CHILD_WAIT_MS - 20_000,
      'MAX_TIMEOUT_SEC must leave >= 20s headroom below maxChildWaitMs',
    );
    assert.equal(parseHrvCleanLoginParams({ job: 'j-def' }).timeoutSec, 170);
    assert.throws(
      () => parseHrvCleanLoginParams({ job: 'j-over', timeoutSec: 181 }),
      (err: unknown) => err instanceof CapabilityError && err.code === 'INVALID_ARGUMENT',
    );

    const argsCaptureFile = path.join(TEMP, 'captured-argv.json');
    const argvStub = path.join(TEMP, 'stub-capture-argv.mjs');
    fs.writeFileSync(
      argvStub,
      `import * as fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(argsCaptureFile)}, JSON.stringify(process.argv.slice(2)));
console.log(JSON.stringify({ status: 'LOGIN_OK', otpUsed: false }));
`,
      'utf8',
    );

    const catalogue = makeCatalogue();
    registerHrvLoginCapabilities(catalogue, { resolveScript: () => argvStub, maxChildWaitMs: 60_000 });
    const res = (await catalogue.dispatch(
      HRV_CLEAN_LOGIN_CAPABILITY,
      { job: 'clamp-check', timeoutSec: 180 },
      makeContext('write'),
    )) as Record<string, unknown>;
    assert.equal(res.ok, true);
    const argv = JSON.parse(fs.readFileSync(argsCaptureFile, 'utf8')) as string[];
    const idx = argv.indexOf('--timeout-sec');
    assert.notEqual(idx, -1);
    assert.equal(argv[idx + 1], '40', 'timeoutSec must be clamped to floor((60000 - 20000) / 1000) = 40');
  });

  it('defensively clears clipboard and releases .hrv-login.lock on forced timeout and AbortSignal cancellation (B1)', async () => {
    const otpFetchPath = path.join(path.dirname(resolveHrvCleanLoginScript()), 'otp-fetch.mjs');
    assert.equal(fs.existsSync(otpFetchPath), true, `expected otp-fetch.mjs at ${otpFetchPath}`);

    const lockHangStub = path.join(TEMP, 'stub-lock-clip-hang.mjs');
    fs.writeFileSync(
      lockHangStub,
      `import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
const argv = process.argv.slice(2);
const job = argv[argv.indexOf('--job') + 1];
const lock = spawnSync(process.execPath, [${JSON.stringify(otpFetchPath)}, '--lock', '--job', job], { env: process.env });
if (lock.status !== 0) process.exit(99);
fs.writeFileSync(process.env.OTP_FETCH_CLIPBOARD_FILE, '778899');
console.log(JSON.stringify({ status: 'CHROME_LAUNCHED', remoteDebugging: false }));
setTimeout(() => {}, 30000);
`,
      'utf8',
    );

    // 1) Forced timeout scenario
    const lockTimeout = path.join(TEMP, 'b1-timeout.lock');
    const clipTimeout = path.join(TEMP, 'b1-timeout-clip.txt');
    const catTimeout = makeCatalogue();
    registerHrvLoginCapabilities(catTimeout, {
      resolveScript: () => lockHangStub,
      otpFetchPath,
      maxChildWaitMs: 1200,
      env: { ...process.env, OTP_FETCH_LOCK_FILE: lockTimeout, OTP_FETCH_CLIPBOARD_FILE: clipTimeout },
    });
    const timedOut = (await catTimeout.dispatch(
      HRV_CLEAN_LOGIN_CAPABILITY,
      { job: 'b1-timeout-job', timeoutSec: 120 },
      makeContext('write'),
    )) as Record<string, unknown>;
    assert.equal(timedOut.ok, false);
    assert.equal(timedOut.status, 'LOGIN_TIMEOUT');
    assert.ok(
      Array.isArray(timedOut.events) && (timedOut.events as Array<{ status?: string }>).some((e) => e.status === 'CHROME_LAUNCHED'),
      'stub should have acquired lock and populated clipboard before boundTimer fired',
    );
    assert.equal(fs.existsSync(lockTimeout), false, 'timeout must defensively unlock .hrv-login.lock');
    assert.equal(fs.readFileSync(clipTimeout, 'utf8'), '', 'timeout must defensively clear clipboard');

    // 2) AbortSignal cancellation scenario
    const lockAbort = path.join(TEMP, 'b1-abort.lock');
    const clipAbort = path.join(TEMP, 'b1-abort-clip.txt');
    const ac = new AbortController();
    const catAbort = makeCatalogue();
    registerHrvLoginCapabilities(catAbort, {
      resolveScript: () => lockHangStub,
      otpFetchPath,
      maxChildWaitMs: 20_000,
      env: { ...process.env, OTP_FETCH_LOCK_FILE: lockAbort, OTP_FETCH_CLIPBOARD_FILE: clipAbort },
    });
    const pending = catAbort.dispatch(
      HRV_CLEAN_LOGIN_CAPABILITY,
      { job: 'b1-abort-job', timeoutSec: 120 },
      makeContext('write', ac.signal),
    ) as Promise<Record<string, unknown>>;

    const waitDeadline = Date.now() + 5000;
    while (Date.now() < waitDeadline) {
      if (fs.existsSync(lockAbort) && fs.existsSync(clipAbort)) break;
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(fs.existsSync(lockAbort), true, 'stub must hold lock before abort');
    assert.equal(fs.readFileSync(clipAbort, 'utf8'), '778899', 'stub must hold clipboard OTP before abort');
    ac.abort('user cancelled');

    const cancelled = await pending;
    assert.equal(cancelled.ok, false);
    assert.equal(cancelled.status, 'CANCELLED');
    assert.equal(fs.existsSync(lockAbort), false, 'abort must defensively unlock .hrv-login.lock');
    assert.equal(fs.readFileSync(clipAbort, 'utf8'), '', 'abort must defensively clear clipboard');
  });
});
