import { describe, it, afterEach, after } from 'node:test';
import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { BrowserTarget, CapabilityError, issueRuntimeLease, makeControlPlaneId } from '../../src/shared/control-plane-contracts';
import {
  StorefrontUnlockState,
  STOREFRONT_UNLOCK_INSPECT_SCRIPT,
  UNLOCK_RATE_LIMIT_COOLDOWN_MS,
  UNLOCK_WRONG_PASSWORD_COOLDOWN_MS,
  detectStorefrontPlatform,
  resetStorefrontUnlockStateForTests,
  unlockStorefront,
  type StorefrontUnlockBrowser,
} from '../../src/main/tools/storefront-unlock';
import { CapabilityCatalogue } from '../../src/main/tools/capability-catalogue';
import { BrowserControlPort, BrowserHostPort } from '../../src/main/tools/browser-control-port';
import { registerBrowserCapabilities } from '../../src/main/tools/browser-capabilities';
import { CapabilityTransportAdapter } from '../../src/main/tools/capability-transport';
import { AttachmentRegistry } from '../../src/main/run/attachment-registry';
import { AntiFanMcpServer } from '../../src/main/mcp/mcp-server';
import { buildMcpToolList } from '../../src/main/mcp/mcp-tool-list';
import { STOREFRONT_PASSWORD_RECOVERY, isStorefrontPasswordUrl } from '../../src/main/qa/theme-qa-workflow';
import { NativeTabHost, isCdpQuietAuthUrl } from '../../src/main/browser/native-tab-host';
import { createShellDouble } from '../support/project-window-shell-double';

const REPO_ROOT = ((): string => {
  let dir = __dirname;
  for (let i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(dir, 'scripts', 'leader', 'hrv-clean-login.mjs'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return 'E:\\Work\\apps\\AntiFan';
})();

const TARGET: BrowserTarget = {
  projectId: 'project-1',
  workspaceId: 'workspace-1',
  runtimeId: 'runtime-1',
  tabId: 'tab-1',
  browserEpoch: 1,
  documentGeneration: 1,
};

const SECRET = 'S3cr3t-Pw!xyz-9142';

// ---------------------------------------------------------------------------
// A fake storefront. `eval` answers the two scripts the unlock module sends; the real submit script
// is a page-side fetch, so the fake reads the password from its trailing literal like the page would.
// ---------------------------------------------------------------------------
interface SiteOptions {
  host: string;
  password: string;
  /** Shown on /password until unlocked. */
  captcha?: boolean;
  shopifyMarkers?: boolean;
  haravanMarkers?: boolean;
  /** HTTP status the POST answers; default is the opaqueredirect a manual-redirect fetch reports. */
  postStatus?: number;
  startUnlocked?: boolean;
}

function makeSite(opts: SiteOptions) {
  const site = {
    opts,
    unlocked: Boolean(opts.startUnlocked),
    posts: [] as string[],
    scripts: [] as string[],
    navigations: [] as string[],
    gate: null as Promise<void> | null,
  };
  function openTab(initialPath?: string) {
    const tab = { path: initialPath ?? (site.unlocked ? '/' : '/password'), pendingUnlock: false };
    const state = () => {
      const wall = tab.path === '/password';
      return {
        href: `https://${opts.host}${tab.path}?themeid=1`,
        origin: `https://${opts.host}`,
        host: opts.host,
        protocol: 'https:',
        pathname: tab.path,
        wallForm: wall,
        captcha: wall && Boolean(opts.captcha),
        shopifyFormType: wall && Boolean(opts.shopifyMarkers),
        shopifyGlobal: Boolean(opts.shopifyMarkers),
        haravanGlobal: Boolean(opts.haravanMarkers),
        haravanAsset: false,
      };
    };
    const browser: StorefrontUnlockBrowser = {
      async eval(_target, expression) {
        site.scripts.push(expression);
        if (expression.includes('antifan:storefront-unlock:inspect')) return state();
        if (expression.includes('antifan:storefront-unlock:submit')) {
          if (site.gate) await site.gate;
          const literal = /\)\(("(?:[^"\\]|\\.)*")\)$/.exec(expression);
          assert.ok(literal && literal[1], 'the submit script must end with the password literal');
          const pw = JSON.parse(literal[1]) as string;
          site.posts.push(pw);
          if (opts.postStatus) return { status: opts.postStatus, type: 'basic' };
          if (pw === opts.password) site.unlocked = true;
          // A manual-redirect fetch cannot read the redirect: status 0 / opaqueredirect is the SUCCESS shape.
          return { status: 0, type: 'opaqueredirect' };
        }
        throw new Error('unexpected script');
      },
      async navigate(_target, url) {
        site.navigations.push(url);
        tab.path = site.unlocked ? '/' : '/password';
        return { committedUrl: `https://${opts.host}${tab.path}` };
      },
    };
    return { browser, tab };
  }
  return { site, openTab };
}

const consoleCalls: string[] = [];
const realConsole = { log: console.log, info: console.info, warn: console.warn, error: console.error, debug: console.debug };
function spyConsole(): void {
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    (console as unknown as Record<string, unknown>)[level] = (...args: unknown[]) => {
      consoleCalls.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    };
  }
}
function restoreConsole(): void {
  Object.assign(console, realConsole);
}

async function failure(promise: Promise<unknown>): Promise<CapabilityError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof CapabilityError, `expected CapabilityError, got ${String(error)}`);
    return error;
  }
  throw new Error('expected the call to be refused');
}

describe('theme.unlock_storefront', () => {
  afterEach(() => {
    restoreConsole();
    consoleCalls.length = 0;
  });

  it('Haravan: omitted password tries the default once, verifies on / and is not fooled by opaqueredirect or an HttpOnly cookie', async () => {
    const { site, openTab } = makeSite({ host: 'shop.myharavan.com', password: 'haravan' });
    const { browser } = openTab();
    const state = new StorefrontUnlockState();

    const result = await unlockStorefront(browser, TARGET, {}, state);

    assert.strictEqual(result.unlocked, true);
    assert.strictEqual(result.alreadyUnlocked, false);
    assert.strictEqual(result.platform, 'haravan');
    assert.strictEqual(result.usedDefaultPassword, true);
    assert.strictEqual(result.host, 'shop.myharavan.com');
    assert.strictEqual(result.finalUrl, 'https://shop.myharavan.com/', 'the final URL drops the query and fragment');
    assert.deepStrictEqual(site.posts, ['haravan'], 'exactly one POST');
    assert.deepStrictEqual(site.navigations, ['https://shop.myharavan.com/'], 'success is read from GET /');
    for (const script of site.scripts) {
      assert.ok(!script.includes('document.cookie'), 'HttpOnly cookies are invisible: the proof is the loaded document');
      assert.ok(!script.includes('storefront_digest'));
    }
  });

  it('Haravan: a rejected default is tried once, then refused, and the next call needs the explicit password', async () => {
    let now = 1_000_000;
    const state = new StorefrontUnlockState(() => now);
    const { site, openTab } = makeSite({ host: 'shop.myharavan.com', password: 'owner-chosen' });
    const { browser } = openTab();

    const first = await failure(unlockStorefront(browser, TARGET, {}, state));
    assert.strictEqual(first.code, 'AUTHENTICATION_DENIED');
    assert.strictEqual(first.details?.cause, 'UNLOCK_FAILED');
    assert.match(first.message, /UNLOCK_FAILED/);
    assert.strictEqual(first.details?.defaultPasswordTried, true);
    assert.deepStrictEqual(site.posts, ['haravan']);

    // Inside the cooldown nothing is posted, whatever the caller supplies.
    const cooling = await failure(unlockStorefront(browser, TARGET, { password: 'owner-chosen' }, state));
    assert.strictEqual(cooling.code, 'POLICY_DENIED');
    assert.strictEqual(cooling.details?.cause, 'unlock-cooldown');
    assert.deepStrictEqual(site.posts, ['haravan'], 'no blind retry inside the cooldown window');

    now += UNLOCK_WRONG_PASSWORD_COOLDOWN_MS + 1;
    const exhausted = await failure(unlockStorefront(browser, TARGET, {}, state));
    assert.strictEqual(exhausted.code, 'INVALID_ARGUMENT');
    assert.strictEqual(exhausted.details?.cause, 'default-password-exhausted');
    assert.deepStrictEqual(site.posts, ['haravan'], 'the default is never tried twice');

    const ok = await unlockStorefront(browser, TARGET, { password: 'owner-chosen' }, state);
    assert.strictEqual(ok.unlocked, true);
    assert.strictEqual(ok.usedDefaultPassword, false);
    assert.deepStrictEqual(site.posts, ['haravan', 'owner-chosen']);
  });

  it('Shopify: a missing password is refused with INVALID_ARGUMENT and "haravan" is never guessed', async () => {
    const { site, openTab } = makeSite({ host: 'store.myshopify.com', password: 'haravan', shopifyMarkers: true });
    const { browser } = openTab();

    const error = await failure(unlockStorefront(browser, TARGET, {}, new StorefrontUnlockState()));

    assert.strictEqual(error.code, 'INVALID_ARGUMENT');
    assert.strictEqual(error.details?.cause, 'password-required');
    assert.deepStrictEqual(site.posts, [], 'no POST was made');
    assert.ok(!site.scripts.some((s) => s.includes('antifan:storefront-unlock:submit')), 'the submit script was never sent');
    assert.strictEqual(site.unlocked, false);

    // An explicit platform override cannot turn a Shopify store into a guessing target either.
    const forced = await failure(unlockStorefront(browser, TARGET, { platform: 'shopify' }, new StorefrontUnlockState()));
    assert.strictEqual(forced.code, 'INVALID_ARGUMENT');
    assert.deepStrictEqual(site.posts, []);
  });

  it('Shopify: an explicit password unlocks', async () => {
    const { site, openTab } = makeSite({ host: 'store.myshopify.com', password: SECRET, shopifyMarkers: true });
    const { browser } = openTab();
    const result = await unlockStorefront(browser, TARGET, { password: SECRET }, new StorefrontUnlockState());
    assert.strictEqual(result.platform, 'shopify');
    assert.strictEqual(result.unlocked, true);
    assert.strictEqual(result.usedDefaultPassword, false);
    assert.deepStrictEqual(site.posts, [SECRET]);
  });

  it('Shopify: serializes concurrent callers per host (nollie-demo) with one POST', async () => {
    const { site, openTab } = makeSite({ host: 'nollie-demo.myshopify.com', password: SECRET, shopifyMarkers: true });
    const a = openTab();
    const b = openTab();
    const state = new StorefrontUnlockState();
    let release!: () => void;
    site.gate = new Promise<void>((resolve) => { release = resolve; });

    const first = unlockStorefront(a.browser, TARGET, { password: SECRET }, state);
    await new Promise((r) => setImmediate(r));
    const second = unlockStorefront(b.browser, { ...TARGET, tabId: 'tab-2' }, { password: SECRET }, state);
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(state.inFlight.size, 1);
    release();
    const [one, two] = await Promise.all([first, second]);

    assert.deepStrictEqual(site.posts, [SECRET]);
    assert.strictEqual(one.alreadyUnlocked, false);
    assert.strictEqual(two.alreadyUnlocked, true);
    assert.strictEqual(two.joinedInFlight, true);
  });

  it('Shopify: fails fast without retry on wrong password or HTTP 429 even with concurrent waiters', async () => {
    const rateLimited = makeSite({ host: 'nollie-demo.myshopify.com', password: SECRET, shopifyMarkers: true, postStatus: 429 });
    const a = rateLimited.openTab();
    const b = rateLimited.openTab();
    const state = new StorefrontUnlockState();
    let release!: () => void;
    rateLimited.site.gate = new Promise<void>((resolve) => { release = resolve; });

    const first429 = failure(unlockStorefront(a.browser, TARGET, { password: SECRET }, state));
    await new Promise((r) => setImmediate(r));
    const second429 = failure(unlockStorefront(b.browser, { ...TARGET, tabId: 'tab-2' }, { password: SECRET }, state));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    release();
    const [r1, r2] = await Promise.all([first429, second429]);

    assert.strictEqual(r1.code, 'POLICY_DENIED');
    assert.strictEqual(r1.details?.cause, 'unlock-rate-limited');
    assert.strictEqual(r2.code, 'POLICY_DENIED');
    assert.strictEqual(r2.details?.cause, 'unlock-rate-limited');
    assert.strictEqual(rateLimited.site.posts.length, 1);

    const wrongSite = makeSite({ host: 'wrong-nollie.myshopify.com', password: SECRET, shopifyMarkers: true });
    const wrongTab = wrongSite.openTab();
    const wrongState = new StorefrontUnlockState();
    const wrongErr = await failure(unlockStorefront(wrongTab.browser, TARGET, { password: 'bad' }, wrongState));
    assert.strictEqual(wrongErr.code, 'AUTHENTICATION_DENIED');
    assert.strictEqual(wrongErr.details?.cause, 'UNLOCK_FAILED');
    assert.match(wrongErr.message, /UNLOCK_FAILED/);
    const blockedRetry = await failure(unlockStorefront(wrongTab.browser, TARGET, { password: SECRET }, wrongState));
    assert.strictEqual(blockedRetry.code, 'POLICY_DENIED');
    assert.deepStrictEqual(wrongSite.site.posts, ['bad']);
  });

  it('is a no-op when the storefront is already open', async () => {
    const { site, openTab } = makeSite({ host: 'shop.myharavan.com', password: 'haravan', startUnlocked: true });
    const { browser } = openTab();
    const result = await unlockStorefront(browser, TARGET, {}, new StorefrontUnlockState());
    assert.strictEqual(result.alreadyUnlocked, true);
    assert.deepStrictEqual(site.posts, []);
  });

  it('serializes concurrent callers per host: one POST, the second caller joins and finds the store open', async () => {
    const { site, openTab } = makeSite({ host: 'shop.myharavan.com', password: 'haravan' });
    const a = openTab();
    const b = openTab();
    const state = new StorefrontUnlockState();
    let release!: () => void;
    site.gate = new Promise<void>((resolve) => { release = resolve; });

    const first = unlockStorefront(a.browser, TARGET, {}, state);
    await new Promise((r) => setImmediate(r));
    const second = unlockStorefront(b.browser, { ...TARGET, tabId: 'tab-2' }, {}, state);
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(state.inFlight.size, 1, 'one attempt in flight for the host');
    release();
    const [one, two] = await Promise.all([first, second]);

    assert.deepStrictEqual(site.posts, ['haravan'], 'a second worker never fires a duplicate /password POST');
    assert.strictEqual(one.alreadyUnlocked, false);
    assert.strictEqual(two.alreadyUnlocked, true);
    assert.strictEqual(two.joinedInFlight, true);
    assert.strictEqual(state.inFlight.size, 0, 'the lock is released');
  });

  it('a waiter behind a FAILED attempt is refused by the cooldown instead of posting again', async () => {
    const { site, openTab } = makeSite({ host: 'shop.myharavan.com', password: 'not-the-default' });
    const a = openTab();
    const b = openTab();
    const state = new StorefrontUnlockState();
    let release!: () => void;
    site.gate = new Promise<void>((resolve) => { release = resolve; });

    const first = failure(unlockStorefront(a.browser, TARGET, {}, state));
    await new Promise((r) => setImmediate(r));
    const second = failure(unlockStorefront(b.browser, { ...TARGET, tabId: 'tab-2' }, {}, state));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    release();
    const [one, two] = await Promise.all([first, second]);

    assert.strictEqual(one.code, 'AUTHENTICATION_DENIED');
    assert.strictEqual(two.code, 'POLICY_DENIED');
    assert.deepStrictEqual(site.posts, ['haravan'], 'one POST in total');
  });

  it('different hosts do not block each other', async () => {
    const one = makeSite({ host: 'a.myharavan.com', password: 'haravan' });
    const two = makeSite({ host: 'b.myharavan.com', password: 'haravan' });
    const state = new StorefrontUnlockState();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    one.site.gate = gate;
    two.site.gate = gate;
    const pending = Promise.all([
      unlockStorefront(one.openTab().browser, TARGET, {}, state),
      unlockStorefront(two.openTab().browser, TARGET, {}, state),
    ]);
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(state.inFlight.size, 2);
    release();
    await pending;
    assert.strictEqual(one.site.posts.length + two.site.posts.length, 2);
  });

  it('HTTP 429 starts a long cooldown and the host is not hit again', async () => {
    let now = 5_000;
    const state = new StorefrontUnlockState(() => now);
    const { site, openTab } = makeSite({ host: 'store.myshopify.com', password: SECRET, shopifyMarkers: true, postStatus: 429 });
    const { browser } = openTab();

    const limited = await failure(unlockStorefront(browser, TARGET, { password: SECRET }, state));
    assert.strictEqual(limited.code, 'POLICY_DENIED');
    assert.strictEqual(limited.details?.cause, 'unlock-rate-limited');

    now += UNLOCK_WRONG_PASSWORD_COOLDOWN_MS + 1;
    const again = await failure(unlockStorefront(browser, TARGET, { password: SECRET }, state));
    assert.strictEqual(again.details?.cause, 'unlock-rate-limited', 'the 429 window outlasts the wrong-password window');
    assert.strictEqual(site.posts.length, 1);

    now += UNLOCK_RATE_LIMIT_COOLDOWN_MS;
    const reached = await failure(unlockStorefront(browser, TARGET, { password: SECRET }, state));
    assert.strictEqual(reached.details?.cause, 'unlock-rate-limited', 'the fake store still answers 429');
    assert.strictEqual(site.posts.length, 2, 'once the window has passed a new attempt reaches the store');
  });

  it('refuses a wall that carries a CAPTCHA widget and submits nothing', async () => {
    const { site, openTab } = makeSite({ host: 'store.myshopify.com', password: SECRET, shopifyMarkers: true, captcha: true });
    const { browser } = openTab();
    const error = await failure(unlockStorefront(browser, TARGET, { password: SECRET }, new StorefrontUnlockState()));
    assert.strictEqual(error.code, 'ANTI_BOT_CHALLENGE');
    assert.deepStrictEqual(site.posts, []);
    for (const script of site.scripts) {
      assert.ok(!/\.click\(|turnstile.*(?:solve|bypass)/i.test(script), 'no widget interaction');
    }
  });

  it('never leaks the password into a result, an error, a detail, the inspect script or a log line', async () => {
    spyConsole();
    const wrong = makeSite({ host: 'store.myshopify.com', password: 'something-else', shopifyMarkers: true });
    const state = new StorefrontUnlockState();
    const denied = await failure(unlockStorefront(wrong.openTab().browser, TARGET, { password: SECRET }, state));
    const okSite = makeSite({ host: 'other.myshopify.com', password: SECRET, shopifyMarkers: true });
    const ok = await unlockStorefront(okSite.openTab().browser, TARGET, { password: SECRET }, state);

    // A page error that happens to echo the script text (a timeout preview, a thrown string) must be scrubbed.
    const leaky: StorefrontUnlockBrowser = {
      async eval(_t, expression) {
        if (expression.includes('antifan:storefront-unlock:inspect')) {
          return { href: 'https://leak.myshopify.com/password', origin: 'https://leak.myshopify.com', host: 'leak.myshopify.com', protocol: 'https:', pathname: '/password', wallForm: true, captcha: false, shopifyFormType: true, shopifyGlobal: true, haravanGlobal: false, haravanAsset: false };
        }
        throw new CapabilityError('TARGET_STALE', `Evaluation timed out [${expression.slice(-60)}]`, { cause: 'navigated-away', expression });
      },
      async navigate() { return {}; },
    };
    const leakError = await failure(unlockStorefront(leaky, TARGET, { password: SECRET }, state));

    const everything = [
      JSON.stringify(ok),
      denied.message, JSON.stringify(denied.details ?? {}),
      leakError.message, JSON.stringify(leakError.details ?? {}),
      STOREFRONT_UNLOCK_INSPECT_SCRIPT,
      ...consoleCalls,
      ...wrong.site.scripts.filter((s) => s.includes('antifan:storefront-unlock:inspect')),
    ].join('\n');
    assert.ok(!everything.includes(SECRET), 'the password never appears outside the submit script');
    assert.strictEqual(leakError.code, 'TARGET_STALE', 'the code survives the scrub');
    assert.ok(leakError.message.includes('[redacted]'));
    // The only carrier is the submit expression handed to the tab, and the 80-char eval preview cannot reach it.
    const submit = wrong.site.scripts.find((s) => s.includes('antifan:storefront-unlock:submit')) as string;
    assert.ok(submit.indexOf(JSON.stringify(SECRET)) > 80);
  });

  it('rejects malformed parameters before touching the page', async () => {
    const { site, openTab } = makeSite({ host: 'shop.myharavan.com', password: 'haravan' });
    const { browser } = openTab();
    for (const params of [{ platform: 'sapo' }, { password: '' }, { password: 42 }, { tabId: '' }]) {
      const error = await failure(unlockStorefront(browser, TARGET, params, new StorefrontUnlockState()));
      assert.strictEqual(error.code, 'INVALID_ARGUMENT');
    }
    assert.deepStrictEqual(site.scripts, []);
  });

  it('detects the platform from the host and the page, never from a password', () => {
    const page = { host: 'x.example.com', shopifyFormType: false, shopifyGlobal: false, haravanGlobal: false, haravanAsset: false };
    assert.strictEqual(detectStorefrontPlatform({ ...page, host: 'a.myharavan.com' }), 'haravan');
    assert.strictEqual(detectStorefrontPlatform({ ...page, host: 'a.myshopify.com' }), 'shopify');
    assert.strictEqual(detectStorefrontPlatform({ ...page, haravanGlobal: true }), 'haravan');
    assert.strictEqual(detectStorefrontPlatform({ ...page, haravanGlobal: true, shopifyFormType: true }), 'shopify');
    assert.strictEqual(detectStorefrontPlatform({ ...page, shopifyGlobal: true }), 'shopify');
    assert.strictEqual(detectStorefrontPlatform(page), 'unknown');
    assert.strictEqual(detectStorefrontPlatform(page, 'haravan'), 'haravan');
  });
});

describe('theme.unlock_storefront MCP surface', () => {
  function makeCatalogue(onEval: (expression: string) => unknown, tabUrl: () => string, onNavigate: (url: string) => void) {
    const host: BrowserHostPort = {
      getTabList: () => [{ id: 'tab-1', url: tabUrl() }],
      getActiveTabId: () => 'tab-1',
      getAutomationTabId: () => 'tab-1',
      getDom: async () => '<html></html>',
      captureScreenshot: async () => Buffer.from('png').toString('base64'),
      evalJs: async (expression: string) => onEval(expression),
      navigate: async (_tabId: string, url: string) => { onNavigate(url); return true; },
      reload: async () => true,
    } as unknown as BrowserHostPort;
    const projectId = makeControlPlaneId('project');
    const workspaceId = makeControlPlaneId('workspace');
    const lease = issueRuntimeLease(projectId, workspaceId, 30_000, 1);
    const catalogue = new CapabilityCatalogue({
      runtime: { mode: 'standalone', lifecycle: 'active' },
      projectId,
      workspaceId,
      runtimeId: lease.runtimeId,
      hostEpoch: 1,
      allowEval: true,
      getActiveLease: () => lease,
    });
    registerBrowserCapabilities(catalogue, new BrowserControlPort(host));
    const target: BrowserTarget = { projectId, workspaceId, runtimeId: lease.runtimeId, tabId: 'tab-1', browserEpoch: 1, documentGeneration: 1 };
    const ctx = { grant: 'write' as const, browserTarget: target, projectId, workspaceId, lease, leaseToken: lease.token };
    return { catalogue, ctx };
  }

  it('registers theme.unlock_storefront and its anti.* alias as browser-targeted writes with the 45 s viewport-gate policy', () => {
    const { catalogue } = makeCatalogue(() => null, () => 'https://x.myharavan.com/password', () => {});
    for (const name of ['theme.unlock_storefront', 'anti.theme.unlock_storefront']) {
      const def = catalogue.get(name);
      assert.ok(def, `${name} must be registered`);
      assert.strictEqual(def!.risk, 'write');
      assert.strictEqual(def!.requiresBrowserTarget, true);
      assert.strictEqual(def!.policy.timeoutMs, 45_000);
      assert.strictEqual(def!.policy.schedulerLane, 'viewport-gate');
      const schema = def!.inputSchema as { properties: Record<string, { enum?: string[] }> };
      assert.deepStrictEqual(Object.keys(schema.properties).sort(), ['password', 'platform', 'tabId']);
      assert.deepStrictEqual(schema.properties.platform?.enum, ['haravan', 'shopify']);
    }
  });

  it('hides deprecated anti.theme.unlock_storefront from the MCP tool list while advertising theme.unlock_storefront', () => {
    const { catalogue } = makeCatalogue(() => null, () => 'https://x.myharavan.com/password', () => {});
    const names = buildMcpToolList({ list: ({ grant }: { grant: string }) => catalogue.list({ grant: grant as 'read' | 'write' | 'eval' }) } as never).map((t) => t.name);
    assert.ok(names.includes('theme.unlock_storefront'));
    assert.ok(!names.includes('anti.theme.unlock_storefront'));
    assert.strictEqual(new Set(names).size, names.length, 'no duplicate advertised names');
  });

  it('dispatches through the catalogue: Haravan default, one POST, verified on /', async () => {
    let unlocked = false;
    let current = 'https://shop.myharavan.com/password';
    const posts: string[] = [];
    const { catalogue, ctx } = makeCatalogue(
      (expression) => {
        const path = new URL(current).pathname;
        if (expression.includes('antifan:storefront-unlock:inspect')) {
          return { href: current, origin: 'https://shop.myharavan.com', host: 'shop.myharavan.com', protocol: 'https:', pathname: path, wallForm: path === '/password', captcha: false, shopifyFormType: false, shopifyGlobal: false, haravanGlobal: true, haravanAsset: false };
        }
        if (expression.includes('antifan:storefront-unlock:submit')) {
          posts.push(String(/\)\(("(?:[^"\\]|\\.)*")\)$/.exec(expression)?.[1]));
          unlocked = true;
          return { status: 0, type: 'opaqueredirect' };
        }
        return null;
      },
      () => current,
      () => { current = unlocked ? 'https://shop.myharavan.com/' : 'https://shop.myharavan.com/password'; }
    );
    resetStorefrontUnlockStateForTests();

    const result = (await catalogue.dispatch('anti.theme.unlock_storefront', {}, ctx)) as { unlocked: boolean; platform: string; alreadyUnlocked: boolean };

    assert.strictEqual(result.unlocked, true);
    assert.strictEqual(result.platform, 'haravan');
    assert.strictEqual(result.alreadyUnlocked, false);
    assert.deepStrictEqual(posts, ['"haravan"']);
    resetStorefrontUnlockStateForTests();
  });

  it('AntiFanMcpServer hides anti.theme.unlock_storefront from listTools while dispatching both canonical and deprecated alias', async () => {
    let unlocked = false;
    let current = 'https://shop.myharavan.com/password';
    const host: BrowserHostPort = {
      getTabList: () => [{ id: 'tab-1', url: current }],
      getActiveTabId: () => 'tab-1',
      getAutomationTabId: () => 'tab-1',
      getDom: async () => '<html></html>',
      captureScreenshot: async () => Buffer.from('png').toString('base64'),
      evalJs: async (expression: string) => {
        const pathname = new URL(current).pathname;
        if (expression.includes('antifan:storefront-unlock:inspect')) {
          return { href: current, origin: 'https://shop.myharavan.com', host: 'shop.myharavan.com', protocol: 'https:', pathname, wallForm: pathname === '/password', captcha: false, shopifyFormType: false, shopifyGlobal: false, haravanGlobal: true, haravanAsset: false };
        }
        if (expression.includes('antifan:storefront-unlock:submit')) {
          unlocked = true;
          return { status: 0, type: 'opaqueredirect' };
        }
        return null;
      },
      navigate: async () => {
        current = unlocked ? 'https://shop.myharavan.com/' : 'https://shop.myharavan.com/password';
        return true;
      },
      reload: async () => true,
    } as unknown as BrowserHostPort;

    const projectId = makeControlPlaneId('project');
    const workspaceId = makeControlPlaneId('workspace');
    const lease = issueRuntimeLease(projectId, workspaceId, 30_000, 1);
    const catalogue = new CapabilityCatalogue({
      runtime: { mode: 'standalone', lifecycle: 'active' },
      projectId,
      workspaceId,
      runtimeId: lease.runtimeId,
      hostEpoch: 1,
      allowEval: true,
      getActiveLease: () => lease,
    });
    registerBrowserCapabilities(catalogue, new BrowserControlPort(host));
    const registry = new AttachmentRegistry();
    const transport = new CapabilityTransportAdapter(catalogue, registry);
    const mcpServer = new AntiFanMcpServer({} as any, false, transport);

    const listedNames = (await mcpServer.listTools()).tools.map((t) => t.name);
    assert.ok(listedNames.includes('theme.unlock_storefront'));
    assert.ok(!listedNames.includes('anti.theme.unlock_storefront'));

    const { launch } = await registry.issueAttachment(
      makeControlPlaneId('run'),
      makeControlPlaneId('attempt'),
      projectId,
      workspaceId,
      { lease, leaseToken: lease.token, hostEpoch: 1, grant: 'write', tabId: 'tab-1', backendId: 'codex' }
    );
    mcpServer.setBoundSession({
      attachmentId: launch.attachmentId,
      attachmentSecret: launch.secret,
      authorityRevision: launch.authorityRevision,
    });

    resetStorefrontUnlockStateForTests();
    try {
      const aliasReply = await mcpServer.callTool('anti.theme.unlock_storefront', { tabId: 'tab-1' });
      assert.ok(!aliasReply.isError, aliasReply.content[0]?.text);
      const aliasBody = JSON.parse(aliasReply.content[0]?.text ?? '{}') as { ok?: boolean; data?: { unlocked?: boolean; alreadyUnlocked?: boolean } };
      assert.strictEqual(aliasBody.ok, true);
      assert.strictEqual(aliasBody.data?.unlocked, true);
      assert.strictEqual(aliasBody.data?.alreadyUnlocked, false);

      const canonicalReply = await mcpServer.callTool('theme.unlock_storefront', { tabId: 'tab-1' });
      assert.ok(!canonicalReply.isError, canonicalReply.content[0]?.text);
      const canonicalBody = JSON.parse(canonicalReply.content[0]?.text ?? '{}') as { ok?: boolean; data?: { unlocked?: boolean; alreadyUnlocked?: boolean } };
      assert.strictEqual(canonicalBody.ok, true);
      assert.strictEqual(canonicalBody.data?.unlocked, true);
      assert.strictEqual(canonicalBody.data?.alreadyUnlocked, true);
    } finally {
      resetStorefrontUnlockStateForTests();
    }
  });

  it('QA keeps blocking on /password and names the unlock tool in its recovery text', () => {
    assert.ok(isStorefrontPasswordUrl('https://shop.myharavan.com/password'));
    assert.ok(isStorefrontPasswordUrl('https://shop.myharavan.com/password?x=1'));
    assert.ok(!isStorefrontPasswordUrl('https://shop.myharavan.com/pages/password-tips'));
    assert.ok(!isStorefrontPasswordUrl('https://shop.myharavan.com/account/login'));
    assert.ok(STOREFRONT_PASSWORD_RECOVERY.includes('theme.unlock_storefront'));
    assert.ok(!STOREFRONT_PASSWORD_RECOVERY.includes('anti.theme.unlock_storefront'));
    assert.ok(/blocked/i.test(STOREFRONT_PASSWORD_RECOVERY), 'recovery text must not promise a PASS');
  });
});

describe('NativeTabHost CDP attach guard on sign-in origins', () => {
  function makeHost(url: string, attached: boolean) {
    const host = Object.create(NativeTabHost.prototype) as any;
    const attachCalls: string[] = [];
    const cdp: string[] = [];
    let isAttached = attached;
    const wc = {
      id: 77,
      isDestroyed: () => false,
      getURL: () => url,
      debugger: {
        isAttached: () => isAttached,
        attach: () => { attachCalls.push('attach'); isAttached = true; },
        once: () => {},
        on: () => {},
        sendCommand: async (method: string) => { cdp.push(method); },
      },
    };
    host.shell = createShellDouble({ window: { isDestroyed: () => false, getBounds: () => ({ x: 0, y: 0, width: 1440, height: 900 }), getContentBounds: () => ({ x: 0, y: 0, width: 1440, height: 900 }), contentView: { children: [], addChildView: () => {}, removeChildView: () => {} }, on: () => {}, removeListener: () => {} }, isSidebarOpen: false });
    host.appliedClipRadius = new Map();
    host.touchEmulationStates = new Map();
    host.pendingEmulationDeferrals = new Map();
    host.tabs = new Map();
    host.defaultUserAgent = 'default-ua';
    host.broadcastState = () => {};
    return { host, wc, attachCalls, cdp };
  }

  it('classifies sign-in and anti-bot hosts exactly (host or subdomain, nothing that merely contains the name)', () => {
    assert.ok(isCdpQuietAuthUrl('https://accounts.haravan.com/login'));
    assert.ok(isCdpQuietAuthUrl('https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b'));
    assert.ok(isCdpQuietAuthUrl('https://accounts.google.com/v3/signin'));
    assert.ok(isCdpQuietAuthUrl('https://eu.accounts.google.com/x'));
    assert.ok(!isCdpQuietAuthUrl('https://shop.myharavan.com/'));
    assert.ok(!isCdpQuietAuthUrl('https://notaccounts.haravan.com.evil.test/'));
    assert.ok(!isCdpQuietAuthUrl('https://evil-accounts.google.com.example/'));
    assert.ok(!isCdpQuietAuthUrl('not a url'));
    assert.ok(!isCdpQuietAuthUrl(undefined));
  });

  it('a desktop reset on accounts.haravan.com opens no debugger session', async () => {
    const { host, wc, attachCalls, cdp } = makeHost('https://accounts.haravan.com/login', false);
    const applied = await host.applyCdpDeviceEmulationStateNow(wc, null);
    assert.strictEqual(applied, true);
    assert.deepStrictEqual(attachCalls, []);
    assert.deepStrictEqual(cdp, []);
  });

  it('a desktop reset on an ordinary storefront still clears through CDP', async () => {
    const { host, wc, attachCalls, cdp } = makeHost('https://shop.myharavan.com/', false);
    const applied = await host.applyCdpDeviceEmulationStateNow(wc, null);
    assert.strictEqual(applied, true);
    assert.deepStrictEqual(attachCalls, ['attach']);
    assert.ok(cdp.includes('Emulation.clearDeviceMetricsOverride'));
  });

  it('a session another consumer already holds is left to clear normally, even on a sign-in origin', async () => {
    const { host, wc, attachCalls, cdp } = makeHost('https://accounts.haravan.com/login', true);
    await host.applyCdpDeviceEmulationStateNow(wc, null);
    assert.deepStrictEqual(attachCalls, []);
    assert.ok(cdp.includes('Emulation.clearDeviceMetricsOverride'));
  });

  it('an explicit mobile preset still gets its CDP session on a sign-in origin', async () => {
    const { host, wc, attachCalls, cdp } = makeHost('https://accounts.haravan.com/login', false);
    await host.applyCdpDeviceEmulationStateNow(wc, { id: 'p', width: 390, height: 844, mobile: true, category: 'mobile', deviceScaleFactor: 3 });
    assert.deepStrictEqual(attachCalls, ['attach']);
    assert.ok(cdp.includes('Emulation.setDeviceMetricsOverride'));
  });
});

// ---------------------------------------------------------------------------
// scripts/leader/hrv-clean-login.mjs
// ---------------------------------------------------------------------------
describe('scripts/leader/hrv-clean-login.mjs', () => {
  const SCRIPT = path.join(REPO_ROOT, 'scripts', 'leader', 'hrv-clean-login.mjs');
  const OTP_FETCH = path.join(REPO_ROOT, 'scripts', 'leader', 'otp-fetch.mjs');
  const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hrv-clean-login-test-'));
  const servers = new Set<http.Server>();
  let seq = 0;
  const OTP = 'A7Q93Z';

  after(() => {
    for (const server of servers) {
      server.closeAllConnections?.();
      server.close();
    }
    fs.rmSync(TEMP, { recursive: true, force: true });
  });

  async function fakeWorker(answer: () => Record<string, unknown>): Promise<string> {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ serverNow: Date.now(), ...answer() }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.add(server);
    return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  }

  function fakeHrv(lifetimeMs: number, exitCode: number): { bin: string; startedMarker: string } {
    const id = ++seq;
    const bin = path.join(TEMP, `fake-hrv-${id}.js`);
    const startedMarker = path.join(TEMP, `hrv-started-${id}.txt`);
    fs.writeFileSync(
      bin,
      `require('node:fs').writeFileSync(${JSON.stringify(startedMarker)}, process.argv.slice(2).join(' '));\nconsole.log('Listening for the browser on http://localhost:9999/login');\nsetTimeout(() => process.exit(${exitCode}), ${lifetimeMs});\n`
    );
    return { bin, startedMarker };
  }

  function run(args: string[], extraEnv: Record<string, string> = {}): Promise<{ code: number | null; stdout: string; stderr: string; clip: string | null; lockFile: string }> {
    const id = ++seq;
    const clipFile = path.join(TEMP, `clip-${id}.txt`);
    const lockFile = extraEnv.OTP_FETCH_LOCK_FILE ?? path.join(TEMP, `lock-${id}.lock`);
    return new Promise((resolve) => {
      const child = spawn(process.execPath, [SCRIPT, ...args], {
        env: {
          ...process.env,
          OTP_FETCH_ENV_FILE: path.join(TEMP, `absent-${id}.env`),
          ANTIFAN_SECRET_OTP_INBOX_URL: '',
          ANTIFAN_SECRET_OTP_INBOX_KEY: '',
          OTP_FETCH_CLIPBOARD_FILE: clipFile,
          OTP_FETCH_POLL_MS: '50',
          OTP_FETCH_LOCK_FILE: lockFile,
          HRV_CLEAN_LOGIN_OTP_FETCH: OTP_FETCH,
          ...extraEnv,
        },
        windowsHide: true,
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => (stdout += d));
      child.stderr.on('data', (d) => (stderr += d));
      child.on('close', (code) => resolve({ code, stdout, stderr, clip: fs.existsSync(clipFile) ? fs.readFileSync(clipFile, 'utf8') : null, lockFile }));
    });
  }

  const statuses = (stdout: string): string[] => stdout.split(/\r?\n/).filter(Boolean).map((l) => (JSON.parse(l) as { status?: string }).status ?? '');

  it('--help prints usage and exits 0', async () => {
    const r = await run(['--help']);
    assert.strictEqual(r.code, 0);
    assert.ok(r.stdout.includes('--job <name>'));
    assert.ok(r.stdout.includes('--dry-run'));
  });

  it('requires --job and validates arguments (exit 2)', async () => {
    for (const args of [[], ['--job', 'bad name'], ['--job', 'j', '--org', 'abc'], ['--job', 'j', '--timeout-sec', '9999'], ['--job', 'j', '--wat']]) {
      const r = await run(args);
      assert.strictEqual(r.code, 2, `args ${JSON.stringify(args)}`);
      assert.strictEqual(statuses(r.stdout)[0], 'USAGE');
    }
  });

  it('--dry-run reports the plan, takes no lock, starts no hrv and passes no remote-debugging switch', async () => {
    const lockFile = path.join(TEMP, 'dry-run.lock');
    const r = await run(['--job', 'dry', '--org', '1000123', '--chrome-path', process.execPath, '--timeout-sec', '30', '--dry-run'], { OTP_FETCH_LOCK_FILE: lockFile });
    assert.strictEqual(r.code, 0);
    const plan = JSON.parse(r.stdout.trim()) as { status: string; job: string; orgId: string; timeoutSec: number; hrvCommand: string; lockFile: string; chrome: { launch: boolean; chromeArgs: string[] } };
    assert.strictEqual(plan.status, 'DRY_RUN');
    assert.strictEqual(plan.job, 'dry');
    assert.strictEqual(plan.orgId, '1000123');
    assert.strictEqual(plan.timeoutSec, 30);
    assert.strictEqual(plan.hrvCommand, 'hrv login --no-open --org 1000123');
    assert.strictEqual(plan.lockFile, lockFile, 'OTP_FETCH_LOCK_FILE is passed through to otp-fetch');
    assert.ok(plan.chrome.launch);
    assert.ok(plan.chrome.chromeArgs.some((a) => a.startsWith('--user-data-dir=')), 'isolated profile');
    assert.ok(!plan.chrome.chromeArgs.some((a) => /remote-debugging|enable-automation|headless/i.test(a)), 'Chrome stays a plain desktop browser');
    assert.strictEqual(fs.existsSync(lockFile), false, 'a dry run takes no login lock');
  });

  it('OTP arrives: announces the copy without printing the code, finishes the login, clears the clipboard and releases the lock', async () => {
    const url = await fakeWorker(() => ({ found: true, otp: OTP, receivedAt: Date.now() + 5000 }));
    const envFile = path.join(TEMP, `inbox-${++seq}.env`);
    fs.writeFileSync(envFile, `ANTIFAN_SECRET_OTP_INBOX_URL=${url}\nANTIFAN_SECRET_OTP_INBOX_KEY=${'k'.repeat(40)}\n`);
    const { bin, startedMarker } = fakeHrv(1500, 0);

    const r = await run(['--job', 'otp-ok', '--org', '1000123', '--no-chrome', '--timeout-sec', '20'], { OTP_FETCH_ENV_FILE: envFile, HRV_BIN: bin });

    assert.strictEqual(r.code, 0, r.stdout + r.stderr);
    const seen = statuses(r.stdout);
    assert.ok(seen.includes('OTP_COPIED_TO_CLIPBOARD'));
    assert.strictEqual(seen[seen.length - 1], 'LOGIN_OK');
    const copied = r.stdout.split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l) as { status: string; len?: number }).find((e) => e.status === 'OTP_COPIED_TO_CLIPBOARD');
    assert.strictEqual(copied?.len, OTP.length);
    assert.ok(!r.stdout.includes(OTP) && !r.stderr.includes(OTP), 'the code is never printed');
    assert.strictEqual(r.clip, '', 'the clipboard is overwritten with an empty string after the login');
    assert.strictEqual(fs.existsSync(r.lockFile), false, 'the login lock is released');
    assert.strictEqual(fs.readFileSync(startedMarker, 'utf8'), 'login --no-open --org 1000123');
  });

  it('no OTP (held Turnstile): NEEDS_HUMAN_TURNSTILE, exit 4 within the timeout, hrv stopped, lock released', async () => {
    const url = await fakeWorker(() => ({ found: false }));
    const envFile = path.join(TEMP, `inbox-${++seq}.env`);
    fs.writeFileSync(envFile, `ANTIFAN_SECRET_OTP_INBOX_URL=${url}\nANTIFAN_SECRET_OTP_INBOX_KEY=${'k'.repeat(40)}\n`);
    const { bin } = fakeHrv(60_000, 0);
    const started = Date.now();

    const r = await run(['--job', 'turnstile', '--no-chrome', '--timeout-sec', '2'], { OTP_FETCH_ENV_FILE: envFile, HRV_BIN: bin });

    assert.strictEqual(r.code, 4, r.stdout + r.stderr);
    assert.ok(Date.now() - started < 20_000, 'does not hang for the 300 s hrv limit');
    const final = JSON.parse(r.stdout.trim().split(/\r?\n/).pop() as string) as { status: string; reason: string };
    assert.strictEqual(final.status, 'NEEDS_HUMAN_TURNSTILE');
    assert.ok(/turnstile/i.test(final.reason));
    assert.strictEqual(r.clip, null, 'nothing was ever copied');
    assert.strictEqual(fs.existsSync(r.lockFile), false, 'the lock is released on every exit path');
  });

  it('a login lock held by another job stops before hrv or Chrome start (exit 5) and is left alone', async () => {
    const lockFile = path.join(TEMP, 'held.lock');
    fs.writeFileSync(lockFile, JSON.stringify({ job: 'someone-else', pid: 1, at: Date.now() }));
    const { bin, startedMarker } = fakeHrv(1000, 0);

    const r = await run(['--job', 'late', '--no-chrome'], { OTP_FETCH_LOCK_FILE: lockFile, HRV_BIN: bin });

    assert.strictEqual(r.code, 5);
    assert.strictEqual(statuses(r.stdout)[0], 'LOGIN_LOCK_HELD');
    assert.strictEqual(fs.existsSync(startedMarker), false, 'hrv login never started');
    assert.strictEqual(JSON.parse(fs.readFileSync(lockFile, 'utf8')).job, 'someone-else', "another job's lock is never released");
  });
});
