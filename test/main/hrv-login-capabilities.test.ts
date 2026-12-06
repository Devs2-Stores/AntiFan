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
  HRV_CLEAN_LOGIN_CANCELLATION_ACK_MS,
  HRV_CLEAN_LOGIN_CAPABILITY,
  HRV_CLEAN_LOGIN_POLICY_TIMEOUT_MS,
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
    const parsed = parseHrvCleanLoginParams({ job: 'job_1.ok-a', account: 'support', org: '200001226892', timeoutSec: 120, turnstileWaitSec: 10, dryRun: true });
    assert.deepEqual(parsed, { job: 'job_1.ok-a', account: 'support', org: '200001226892', timeoutSec: 120, turnstileWaitSec: 10, dryRun: true });
    assert.deepEqual(buildHrvCleanLoginArgs('/abs/hrv-clean-login.mjs', parsed), [
      '/abs/hrv-clean-login.mjs',
      '--job', 'job_1.ok-a',
      '--account', 'support',
      '--org', '200001226892',
      '--timeout-sec', '120',
      '--turnstile-wait-sec', '10',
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
      { job: 'j1', timeoutSec: 0 },
      { job: 'j1', timeoutSec: 291 },
      { job: 'j1', timeoutSec: 12.5 },
      { job: 'j1', turnstileWaitSec: 0 },
      { job: 'j1', turnstileWaitSec: 61 },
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
});
