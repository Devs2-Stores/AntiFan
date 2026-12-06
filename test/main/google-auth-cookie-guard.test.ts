import { describe, it, mock } from 'node:test';
import * as assert from 'node:assert';
import type { CookieSetDetails } from '../../src/main/browser/capsule-partition-migration';
import {
  armCookieJarPressureGuard,
  armGoogleAuthCookieGuard,
  COOKIE_JAR_CRITICAL_THRESHOLD,
  COOKIE_JAR_PRESSURE_MAX_PERIOD_MS,
  isCookieJarAdTechDomain,
  isCookieJarProtected,
  isGoogleAnalyticsCookieName,
  isGoogleRotatingTokenName,
  isGoogleSessionCookieName,
  type CookieJarPressureRecord,
  type CookieJarPressureTarget,
  type GoogleAuthCookieGuardRecord,
  type GoogleAuthCookieGuardTarget,
} from '../../src/main/browser/google-auth-cookie-guard';

const FUTURE = 4_000_000_000;

interface FakeCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  expirationDate?: number;
  sameSite?: string;
}

function cookie(overrides: Partial<FakeCookie> = {}): FakeCookie {
  return {
    name: 'SID',
    value: 'session-secret',
    domain: '.google.com',
    path: '/',
    secure: false,
    httpOnly: true,
    expirationDate: FUTURE,
    sameSite: 'lax',
    ...overrides,
  };
}

class FakeCookieStore implements GoogleAuthCookieGuardTarget {
  public sets: CookieSetDetails[] = [];
  public removed: { url: string; name: string }[] = [];
  public stored: FakeCookie[] = [];
  public failNextSet = false;
  private listener: ((...args: unknown[]) => void) | null = null;

  public cookies = {
    on: (_event: 'changed', listener: (...args: unknown[]) => void) => {
      this.listener = listener;
    },
    set: (details: CookieSetDetails): Promise<void> => {
      if (this.failNextSet) {
        this.failNextSet = false;
        return Promise.reject(new Error('set failed'));
      }
      this.sets.push(details);
      return Promise.resolve();
    },
    get: (filter: { domain?: string }): Promise<unknown[]> =>
      Promise.resolve(this.stored.filter((c) => c.domain.endsWith(filter.domain ?? ''))),
    remove: (url: string, name: string): Promise<void> => {
      this.removed.push({ url, name });
      return Promise.resolve();
    },
  };

  public change(c: FakeCookie, cause: string, removed: boolean): void {
    this.listener?.({}, c, cause, removed);
  }
}

function arm(store: FakeCookieStore, options: Record<string, unknown> = {}): GoogleAuthCookieGuardRecord[] {
  const records: GoogleAuthCookieGuardRecord[] = [];
  armGoogleAuthCookieGuard(store, 'persist:profile-x', (r) => records.push(r), options);
  return records;
}

function settle(): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setImmediate(resolve);
  return promise;
}

describe('cookie-name classifiers', () => {
  it('classifies session cookies', () => {
    for (const n of ['SID', 'HSID', 'SSID', 'APISID', 'SAPISID', 'LSID', 'SIDCC', 'SIDTS', 'LOGIN_INFO',
      '__Secure-1PSID', '__Secure-3PSID', '__Secure-1PAPISID', '__Secure-3PAPISID',
      '__Secure-1PSIDTS', '__Secure-3PSIDTS', '__Secure-1PSIDCC', '__Secure-3PSIDCC',
      '__Host-GAPS', '__Host-1PLSID', '__Host-3PLSID', 'ACCOUNT_CHOOSER',
      'OSID', '__Secure-OSID', '__Host-OSID', '__Host-MAIL_SSID', 'GMAIL_AT', 'COMPASS',
      '__Secure-1PSIDRTS', '__Secure-3PSIDRTS', 'SIDRTS']) {
      assert.equal(isGoogleSessionCookieName(n), true, n);
    }
    for (const n of ['_ga', '_gcl_au', '__utmz', 'NID', 'OTZ', 'FOO', 'AEC']) {
      assert.equal(isGoogleSessionCookieName(n), false, n);
    }
  });

  it('classifies analytics cookies without catching session names', () => {
    for (const n of ['_ga', '_ga_B7W0ZKZYDK', '_gcl_au', '_gcl_aw', '_gac_UA-1-1', '__utmz', '__utma', '_gat_gtag', '_gid', 'AMP_TOKEN']) {
      assert.equal(isGoogleAnalyticsCookieName(n), true, n);
    }
    // Device/integrity cookies Google ties to the session: pruning them signs the account out.
    for (const n of ['NID', 'OTZ', 'SOCS', 'AEC', 'DV', 'CONSENT', 'SID', 'SIDCC', '__Secure-1PSID', 'SEARCH_SAMESITE', 'storefront_digest', 'sessionid']) {
      assert.equal(isGoogleAnalyticsCookieName(n), false, n);
    }
  });

  it('identifies the rotating freshness tokens', () => {
    for (const n of ['SIDCC', 'SIDTS', 'SIDRTS', '__Secure-1PSIDCC', '__Secure-3PSIDCC', '__Secure-1PSIDTS', '__Secure-3PSIDTS', '__Secure-1PSIDRTS', '__Secure-3PSIDRTS']) {
      assert.equal(isGoogleRotatingTokenName(n), true, n);
    }
    for (const n of ['SID', 'HSID', 'SSID', 'APISID', 'SAPISID', 'LSID', 'LOGIN_INFO', 'OSID', '__Secure-1PSID', '__Secure-3PAPISID', '__Host-GAPS', '__Host-MAIL_SSID', 'GMAIL_AT', 'COMPASS']) {
      assert.equal(isGoogleRotatingTokenName(n), false, n);
    }
  });
});

describe('armGoogleAuthCookieGuard session restore', () => {
  it('restores an evicted static session cookie but never replays a rotating SIDCC', async () => {
    const store = new FakeCookieStore();
    const records = arm(store);
    store.change(cookie({ name: 'SID' }), 'evicted', true);
    store.change(cookie({ name: 'SIDCC' }), 'evicted', true);
    await settle();
    assert.equal(store.sets.length, 1, 'only the static SID is written back');
    assert.equal(store.sets[0]!.name, 'SID');
    assert.equal(store.sets[0]!.value, 'session-secret');
    assert.equal(store.sets[0]!.domain, '.google.com');
    assert.equal(records.some((r) => r.action === 'session-restored' && r.name === 'SID'), true);
    assert.equal(records.some((r) => r.action === 'session-restored' && r.name === 'SIDCC'), false);
    const skipped = records.find((r) => r.action === 'session-restore-skipped' && r.name === 'SIDCC');
    assert.equal(skipped?.reason, 'rotating-token');
    assert.ok(!JSON.stringify(records).includes('session-secret'), 'a cookie value reached the sink');
  });

  it('restores every static Gmail and sign-in cookie it knows', async () => {
    const names = ['SID', 'HSID', 'SSID', 'APISID', 'SAPISID', 'LSID', 'LOGIN_INFO', 'ACCOUNT_CHOOSER', 'OSID', '__Secure-OSID',
      '__Host-OSID', '__Host-GAPS', '__Host-1PLSID', '__Host-3PLSID', '__Host-MAIL_SSID', 'GMAIL_AT', 'COMPASS',
      '__Secure-1PSID', '__Secure-3PSID', '__Secure-1PAPISID', '__Secure-3PAPISID'];
    const store = new FakeCookieStore();
    arm(store);
    for (const name of names) store.change(cookie({ name, domain: '.google.com' }), 'evicted', true);
    await settle();
    assert.deepEqual(store.sets.map((s) => s.name).sort(), [...names].sort());
  });

  it('skips every rotating token without a write', async () => {
    const store = new FakeCookieStore();
    const records = arm(store);
    const names = ['SIDCC', 'SIDTS', '__Secure-1PSIDCC', '__Secure-3PSIDCC', '__Secure-1PSIDTS', '__Secure-3PSIDTS', '__Secure-1PSIDRTS', '__Secure-3PSIDRTS'];
    for (const name of names) store.change(cookie({ name }), 'evicted', true);
    await settle();
    assert.equal(store.sets.length, 0);
    assert.deepEqual(
      records.filter((r) => r.action === 'session-restore-skipped' && r.reason === 'rotating-token').map((r) => r.name).sort(),
      [...names].sort(),
    );
  });

  it('does not restore on Google-decided causes', async () => {
    const store = new FakeCookieStore();
    const records = arm(store);
    for (const cause of ['overwrite', 'expired', 'explicit', 'expired-overwrite']) {
      store.change(cookie({ name: 'SID' }), cause, true);
    }
    await settle();
    assert.equal(store.sets.length, 0);
    assert.equal(records.length, 0);
  });

  it('does not restore an already-expired cookie', async () => {
    const store = new FakeCookieStore();
    const records = arm(store, { now: () => 2_000_000_000_000 });
    store.change(cookie({ name: 'SID', expirationDate: 1_000_000 }), 'evicted', true);
    await settle();
    assert.equal(store.sets.length, 0);
    assert.equal(records.some((r) => r.action === 'session-restore-skipped' && r.reason === 'expired'), true);
  });

  it('ignores non-Google domains and non-session names', async () => {
    const store = new FakeCookieStore();
    arm(store);
    store.change(cookie({ name: 'SID', domain: '.myharavan.com' }), 'evicted', true);
    store.change(cookie({ name: 'storefront_digest', domain: '.google.com' }), 'evicted', true);
    await settle();
    assert.equal(store.sets.length, 0);
  });

  it('rate-limits restores of the same cookie', async () => {
    let at = 1_000_000;
    const store = new FakeCookieStore();
    arm(store, { now: () => at, cooldownMs: 3000 });
    store.change(cookie({ name: 'SID' }), 'evicted', true);
    store.change(cookie({ name: 'SID' }), 'evicted', true);
    await settle();
    assert.equal(store.sets.length, 1);
    at += 4000;
    store.change(cookie({ name: 'SID' }), 'evicted', true);
    await settle();
    assert.equal(store.sets.length, 2);
  });

  it('reports set failures', async () => {
    const store = new FakeCookieStore();
    const records = arm(store);
    store.failNextSet = true;
    store.change(cookie({ name: 'SID' }), 'evicted', true);
    await settle();
    assert.equal(records.some((r) => r.action === 'session-restore-failed'), true);
  });
});

describe('armGoogleAuthCookieGuard analytics pruning', () => {
  it('prunes analytics cookies after a debounce on Google-domain writes', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
    try {
      const store = new FakeCookieStore();
      store.stored = [
        cookie({ name: '_ga', value: 'a' }),
        cookie({ name: '_gcl_au', value: 'b', domain: '.google.com', secure: true }),
        cookie({ name: 'SID', value: 'keep' }),
        cookie({ name: '_ga', value: 'c', domain: '.youtube.com' }),
      ];
      const records = arm(store, { pruneDebounceMs: 1 });
      store.change(cookie({ name: '_ga_XYZ', value: 'x' }), 'inserted', false);
      mock.timers.tick(5);
      await settle();
      const names = store.removed.map((r) => `${r.url}::${r.name}`).sort();
      assert.deepEqual(names, [
        'http://google.com/::_ga',
        'http://youtube.com/::_ga',
        'https://google.com/::_gcl_au',
      ]);
      assert.equal(records.some((r) => r.action === 'analytics-pruned' && r.count === 3), true);
      assert.equal(store.removed.some((r) => r.name === 'SID'), false);
    } finally {
      mock.timers.reset();
    }
  });

  it('honours the prune period between sweeps', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
    try {
      const store = new FakeCookieStore();
      store.stored = [cookie({ name: '_ga' })];
      arm(store, { pruneDebounceMs: 1, prunePeriodMs: 60_000 });
      store.change(cookie({ name: '_ga', value: 'x' }), 'inserted', false);
      mock.timers.tick(5);
      await settle();
      assert.equal(store.removed.length, 1);
      store.change(cookie({ name: '_ga2', value: 'y' }), 'inserted', false);
      mock.timers.tick(5);
      await settle();
      assert.equal(store.removed.length, 1, 'second sweep inside the period must not run');
      mock.timers.tick(61_000);
      store.change(cookie({ name: '_ga3', value: 'z' }), 'inserted', false);
      mock.timers.tick(5);
      await settle();
      assert.equal(store.removed.length, 2);
    } finally {
      mock.timers.reset();
    }
  });

  it('arms exactly once per store', () => {
    const store = new FakeCookieStore();
    assert.equal(armGoogleAuthCookieGuard(store, 'p', () => {}), true);
    assert.equal(armGoogleAuthCookieGuard(store, 'p', () => {}), false);
  });
});

class FakePressureStore implements CookieJarPressureTarget {
  public removed: { url: string; name: string }[] = [];
  public getCalls = 0;
  public failRemove = false;
  private listener: ((...args: unknown[]) => void) | null = null;

  constructor(public stored: FakeCookie[]) {}

  public cookies = {
    on: (_event: 'changed', listener: (...args: unknown[]) => void) => {
      this.listener = listener;
    },
    get: (): Promise<unknown[]> => {
      this.getCalls += 1;
      return Promise.resolve(this.stored);
    },
    remove: (url: string, name: string): Promise<void> => {
      if (this.failRemove) return Promise.reject(new Error('remove failed'));
      this.removed.push({ url, name });
      return Promise.resolve();
    },
  };

  public change(c: FakeCookie, cause: string, removed: boolean): void {
    this.listener?.({}, c, cause, removed);
  }
}

function filler(count: number, domain: string, namePrefix = 'f'): FakeCookie[] {
  return Array.from({ length: count }, (_, i) => cookie({ name: `${namePrefix}${i}`, domain, value: 'v' }));
}

function armPressure(store: FakePressureStore, options: Record<string, unknown> = {}): CookieJarPressureRecord[] {
  const records: CookieJarPressureRecord[] = [];
  armCookieJarPressureGuard(store, 'persist:profile-x', (r) => records.push(r), { debounceMs: 1, periodMs: 60_000, ...options });
  return records;
}

describe('armCookieJarPressureGuard', () => {
  it('protects auth, Google and storefront_digest cookies from every pass', () => {
    for (const [name, domain] of [
      ['storefront_digest', '.shop.myharavan.com'], ['_ga', '.google.com'], ['NID', 'accounts.google.com'], ['x', '.youtube.com'],
      ['x', 'mail.gmail.com'], ['SID', '.example.com'], ['idsrv', '.accounts.haravan.com'], ['.AspNetCore.Cookies', 'a.haravan.com'],
      ['_secure_admin_session_id', 'x.myshopify.com'], ['sapo_admin_session', 'a.mysapo.net'], ['c_user', '.facebook.com'],
      ['xs', '.facebook.com'], ['datr', '.facebook.com'], ['sb', '.facebook.com'], ['_haravan_session', 'a.haravan.com'],
      ['access_token', 'a.example.com'], ['oauth', 'a.example.com'], ['_hjSession_1', '.example.com'],
    ] as const) {
      assert.equal(isCookieJarProtected({ name, domain }), true, `${name}@${domain}`);
    }
    for (const [name, domain] of [['_fbp', '.example.com'], ['_ga', '.example.com'], ['cart_currency', 'a.myshopify.com']] as const) {
      assert.equal(isCookieJarProtected({ name, domain }), false, `${name}@${domain}`);
    }
  });

  it('stays silent and prunes nothing below the thresholds', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
    try {
      const store = new FakePressureStore([...filler(100, '.shop.myharavan.com'), cookie({ name: '_ga', domain: '.example.com' })]);
      const records = armPressure(store);
      store.change(cookie({ name: 'x' }), 'inserted', false);
      mock.timers.tick(5);
      await settle();
      assert.equal(store.getCalls, 1);
      assert.equal(store.removed.length, 0);
      assert.deepEqual(records, []);
    } finally {
      mock.timers.reset();
    }
  });

  it('reports pressure past 2400 with domain counts only, and prunes tracking garbage past 2000', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
    try {
      const stored = [
        ...filler(1700, '.big.example.com'),
        ...filler(400, '.shop.myharavan.com'),
        ...filler(300, '.google.com'),
        cookie({ name: '_ga', domain: '.google.com', value: 'keep-google' }),
        cookie({ name: 'storefront_digest', domain: '.shop.myharavan.com', value: 'keep-digest' }),
        cookie({ name: '_fbp', domain: '.shop.myharavan.com', value: 'drop' }),
        cookie({ name: '_hjid', domain: '.big.example.com', value: 'drop' }),
        cookie({ name: '_shopify_y', domain: '.shop.myshopify.com', value: 'drop', secure: true }),
        cookie({ name: 'old', domain: '.big.example.com', value: 'dead', expirationDate: 1 }),
        cookie({ name: 'SID', domain: '.example.com', value: 'keep-auth', expirationDate: 1 }),
        cookie({ name: 'plain', domain: '.big.example.com', value: 'keep' }),
      ];
      const store = new FakePressureStore(stored);
      const records = armPressure(store, { now: () => 1_000_000 });
      store.change(cookie({ name: 'x' }), 'inserted', false);
      mock.timers.tick(5);
      await settle();
      await settle();

      const pressure = records.find((r) => r.action === 'pressure');
      assert.equal(pressure?.totalCookies, stored.length);
      assert.deepEqual(pressure?.topDomains?.slice(0, 3), [
        { domain: 'big.example.com', count: 1703 },
        { domain: 'shop.myharavan.com', count: 402 },
        { domain: 'google.com', count: 301 },
      ]);
      assert.ok(!JSON.stringify(records).includes('keep'), 'no cookie value may reach the pressure record');
      assert.ok(!JSON.stringify(records).includes('drop'), 'no cookie name or value may reach the pressure record');

      assert.deepEqual(store.removed.map((r) => `${r.url}::${r.name}`).sort(), [
        'http://big.example.com/::_hjid',
        'http://big.example.com/::old',
        'http://shop.myharavan.com/::_fbp',
        'https://shop.myshopify.com/::_shopify_y',
      ]);
      assert.equal(records.some((r) => r.action === 'garbage-pruned' && r.count === 4), true);
      assert.equal(store.removed.some((r) => r.name === 'storefront_digest' || r.name === 'SID' || r.url.includes('google.com')), false);
    } finally {
      mock.timers.reset();
    }
  });

  it('falls through to storefront UI cookies only while still over 2000, never touching auth or Google', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
    try {
      const stored = [
        ...filler(1996, '.big.example.com'),
        cookie({ name: 'cart_currency', domain: 'a.myshopify.com', value: 'v', expirationDate: FUTURE }),
        cookie({ name: 'localization', domain: 'a.myshopify.com', value: 'v', expirationDate: FUTURE + 10 }),
        cookie({ name: 'popup_seen', domain: 'a.myharavan.com', value: 'v', expirationDate: FUTURE + 20 }),
        cookie({ name: 'storefront_digest', domain: 'a.myharavan.com', value: 'v' }),
        cookie({ name: 'idsrv', domain: 'accounts.haravan.com', value: 'v' }),
        cookie({ name: 'popup_seen', domain: '.google.com', value: 'v' }),
        cookie({ name: 'popup_seen', domain: '.not-a-storefront.com', value: 'v' }),
      ];
      const store = new FakePressureStore(stored);
      const records = armPressure(store, { now: () => 1_000_000 });
      store.change(cookie({ name: 'x' }), 'inserted', false);
      mock.timers.tick(5);
      await settle();
      await settle();
      // 2003 cookies, 3 over the threshold: exactly the 3 soonest-expiring storefront UI cookies go.
      assert.deepEqual(store.removed.map((r) => r.name).sort(), ['cart_currency', 'localization', 'popup_seen']);
      assert.equal(store.removed.every((r) => /myshopify|myharavan/.test(r.url)), true);
      assert.equal(records.some((r) => r.action === 'storefront-ui-pruned' && r.count === 3), true);
      assert.equal(records.some((r) => r.action === 'garbage-pruned'), false);
    } finally {
      mock.timers.reset();
    }
  });

  it('checks the jar at most once per period and ignores removal-only changes', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
    try {
      const store = new FakePressureStore([]);
      armPressure(store);
      store.change(cookie({ name: 'x' }), 'explicit', true);
      mock.timers.tick(5);
      await settle();
      assert.equal(store.getCalls, 0, 'a plain deletion does not raise the count');
      store.change(cookie({ name: 'x' }), 'inserted', false);
      mock.timers.tick(5);
      await settle();
      assert.equal(store.getCalls, 1);
      store.change(cookie({ name: 'y' }), 'inserted', false);
      mock.timers.tick(5);
      await settle();
      assert.equal(store.getCalls, 1, 'a second check inside the period must not run');
      mock.timers.tick(61_000);
      store.change(cookie({ name: 'z' }), 'evicted', true);
      mock.timers.tick(5);
      await settle();
      assert.equal(store.getCalls, 2);
    } finally {
      mock.timers.reset();
    }
  });

  it('reports nothing pruned when every delete fails, and arms a store once', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
    try {
      const store = new FakePressureStore([...filler(2100, '.big.example.com'), cookie({ name: '_fbp', domain: '.big.example.com' })]);
      store.failRemove = true;
      const records = armPressure(store, { now: () => 1_000_000 });
      assert.equal(armCookieJarPressureGuard(store, 'p', () => {}), false);
      store.change(cookie({ name: 'x' }), 'inserted', false);
      mock.timers.tick(5);
      await settle();
      await settle();
      assert.equal(records.some((r) => r.action === 'garbage-pruned'), false);
      assert.equal(armCookieJarPressureGuard(null, 'p', () => {}), false);
      assert.equal(armCookieJarPressureGuard({ cookies: { on: () => undefined } } as unknown as CookieJarPressureTarget, 'p', () => {}), false);
    } finally {
      mock.timers.reset();
    }
  });

  it('throttles steady-state pressure and small prune logs while continuing to prune and flushing on window/delta/burst', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
    try {
      let at = 1_000_000;
      const store = new FakePressureStore([
        ...filler(2500, '.big.example.com'),
        cookie({ name: '_fbp', domain: '.shop.myharavan.com', value: 'g1' }),
      ]);
      const records = armPressure(store, { logWindowMs: 10 * 60_000, now: () => at });

      // Sweep 1 (first): emits pressure and garbage-pruned immediately.
      store.change(cookie({ name: 'x' }), 'inserted', false);
      mock.timers.tick(5);
      await settle();
      await settle();
      assert.equal(records.filter((r) => r.action === 'pressure').length, 1);
      assert.equal(records.filter((r) => r.action === 'garbage-pruned').length, 1);

      // Sweeps 2 & 3 (within 10m, steady total ~2501, small prune = 2): still prunes store, logs throttled.
      at += 61_000;
      mock.timers.tick(61_000);
      store.stored.push(cookie({ name: '_ga', domain: '.big.example.com', value: 'g2' }), cookie({ name: '_gid', domain: '.big.example.com', value: 'g3' }));
      store.change(cookie({ name: 'y' }), 'inserted', false);
      mock.timers.tick(5);
      await settle();
      await settle();
      assert.equal(records.filter((r) => r.action === 'pressure').length, 1);
      assert.equal(records.filter((r) => r.action === 'garbage-pruned').length, 1);
      assert.ok(store.removed.some((r) => r.name === '_gid'), 'throttling log must not skip pruning');

      // Sweep 4: delta >= 100 triggers early pressure summary; burst >= 25 triggers early prune summary.
      at += 61_000;
      mock.timers.tick(61_000);
      store.stored.push(...filler(120, '.spike.example.com'), ...Array.from({ length: 25 }, (_, i) => cookie({ name: `_ga`, domain: `.g${i}.example.com`, value: 'b' })));
      store.change(cookie({ name: 'z' }), 'inserted', false);
      mock.timers.tick(5);
      await settle();
      await settle();

      const pressures = records.filter((r) => r.action === 'pressure');
      const prunes = records.filter((r) => r.action === 'garbage-pruned');
      assert.equal(pressures.length, 2);
      assert.equal(pressures[1]!.suppressedEvents, 1);
      assert.equal(prunes.length, 2);
      assert.equal(prunes[1]!.suppressedEvents, 1);
      assert.ok((prunes[1]!.suppressedCount ?? 0) >= 1);
    } finally {
      mock.timers.reset();
    }
  });

  it('applies hysteresis around pressureThreshold so borderline oscillation does not re-emit', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
    try {
      let at = 1_000_000;
      const store = new FakePressureStore(filler(2405, '.big.example.com'));
      const records = armPressure(store, { logWindowMs: 10 * 60_000, maxPeriodMs: 60_000, now: () => at });

      store.change(cookie({ name: 'a' }), 'inserted', false);
      mock.timers.tick(5);
      await settle();
      assert.equal(records.filter((r) => r.action === 'pressure').length, 1);

      // Dip slightly below 2400 (2395 > 2300 hysteresis floor) then bounce back to 2405.
      store.stored.splice(0, 10);
      at += 61_000;
      mock.timers.tick(61_000);
      store.change(cookie({ name: 'b' }), 'inserted', false);
      mock.timers.tick(5);
      await settle();

      store.stored.push(...filler(10, '.big.example.com'));
      at += 61_000;
      mock.timers.tick(61_000);
      store.change(cookie({ name: 'c' }), 'inserted', false);
      mock.timers.tick(5);
      await settle();
      assert.equal(records.filter((r) => r.action === 'pressure').length, 1, 'oscillation inside hysteresis band must stay latched');

      // Drop below 2300 (hysteresis floor), then cross 2400 again -> re-emits pressure.
      store.stored.splice(0, 150);
      at += 61_000;
      mock.timers.tick(61_000);
      store.change(cookie({ name: 'd' }), 'inserted', false);
      mock.timers.tick(5);
      await settle();

      store.stored.push(...filler(160, '.big.example.com'));
      at += 61_000;
      mock.timers.tick(61_000);
      store.change(cookie({ name: 'e' }), 'inserted', false);
      mock.timers.tick(5);
      await settle();
      assert.equal(records.filter((r) => r.action === 'pressure').length, 2);
    } finally {
      mock.timers.reset();
    }
  });

  it('backs off sweep cadence on repeated steady low-yield jars and resets on growth', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
    try {
      let at = 1_000_000;
      const store = new FakePressureStore(filler(2500, '.big.example.com'));
      armPressure(store, { periodMs: 60_000, maxPeriodMs: 300_000, now: () => at });

      // Sweeps 1, 2, 3 at +61s intervals -> 3 steady low-yield sweeps raise effectivePeriodMs to 120s.
      for (let i = 0; i < 3; i++) {
        if (i > 0) {
          at += 61_000;
          mock.timers.tick(61_000);
        }
        store.change(cookie({ name: `k${i}` }), 'inserted', false);
        mock.timers.tick(5);
        await settle();
      }
      assert.equal(store.getCalls, 3);

      // +61s (< 120s backed-off period) should be skipped, saving full-jar scans.
      at += 61_000;
      mock.timers.tick(61_000);
      store.change(cookie({ name: 'skipped' }), 'inserted', false);
      mock.timers.tick(5);
      await settle();
      assert.equal(store.getCalls, 3, 'steady low-yield backoff skips scan inside 2x period');

      // Advance past 120s since Sweep 3 -> Sweep 4 runs, then spikes +150 cookies resetting cadence back to 60s.
      at += 65_000;
      mock.timers.tick(65_000);
      store.stored.push(...filler(150, '.spike.example.com'));
      store.change(cookie({ name: 'spike' }), 'inserted', false);
      mock.timers.tick(5);
      await settle();
      assert.equal(store.getCalls, 4);

      at += 61_000;
      mock.timers.tick(61_000);
      store.change(cookie({ name: 'after-reset' }), 'inserted', false);
      mock.timers.tick(5);
      await settle();
      assert.equal(store.getCalls, 5, 'significant growth resets period back to base 60s');
    } finally {
      mock.timers.reset();
    }
  });

  it('prunes extended tracking cookies while never removing protected Google or auth cookies', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
    try {
      const stored = [
        ...filler(2100, '.big.example.com'),
        cookie({ name: '_uetsid', domain: '.shop.example.com', value: 'v1' }),
        cookie({ name: 'ttclid', domain: '.shop.example.com', value: 'v2' }),
        cookie({ name: 'fbclid', domain: '.shop.example.com', value: 'v3' }),
        cookie({ name: 'hubspotutk', domain: '.shop.example.com', value: 'v4' }),
        cookie({ name: '_ym_uid', domain: '.shop.example.com', value: 'v5' }),
        cookie({ name: '_uetsid', domain: '.google.com', value: 'keep-google' }),
        cookie({ name: 'storefront_digest', domain: '.shop.example.com', value: 'keep-auth' }),
      ];
      const store = new FakePressureStore(stored);
      armPressure(store, { now: () => 1_000_000 });
      store.change(cookie({ name: 'x' }), 'inserted', false);
      mock.timers.tick(5);
      await settle();
      await settle();

      assert.deepEqual(store.removed.map((r) => r.name).sort(), ['_uetsid', '_ym_uid', 'fbclid', 'hubspotutk', 'ttclid']);
      assert.equal(store.removed.some((r) => r.url.includes('google.com') || r.name === 'storefront_digest'), false);
    } finally {
      mock.timers.reset();
    }
  });

  it('protects 100% of Haravan, Cloudflare, Google, Facebook, TikTok, Upwork, Shopify, and Sapo auth cookies above 2600 cookies', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
    try {
      const authCookies: FakeCookie[] = [
        cookie({ name: 'storefront_digest', domain: '.hangquoctai.myharavan.com', value: 'keep' }),
        cookie({ name: 'idsrv.session', domain: '.accounts.haravan.com', value: 'keep' }),
        cookie({ name: 'idsv.device', domain: '.accounts.haravan.com', value: 'keep' }),
        cookie({ name: 'hrv_session', domain: '.hangquoctai.myharavan.com', value: 'keep' }),
        cookie({ name: 'cf_clearance', domain: '.dash.cloudflare.com', value: 'keep' }),
        cookie({ name: '__cf_bm', domain: '.dash.cloudflare.com', value: 'keep' }),
        cookie({ name: 'SID', domain: '.google.com', value: 'keep' }),
        cookie({ name: 'SAPISID', domain: '.youtube.com', value: 'keep' }),
        cookie({ name: 'c_user', domain: '.facebook.com', value: 'keep' }),
        cookie({ name: 'xs', domain: '.facebook.com', value: 'keep' }),
        cookie({ name: 'fr', domain: '.facebook.com', value: 'keep' }),
        cookie({ name: 'sessionid', domain: '.tiktok.com', value: 'keep' }),
        cookie({ name: 'sid_tt', domain: '.tiktok.com', value: 'keep' }),
        cookie({ name: 'ttwid', domain: '.tiktok.com', value: 'keep' }),
        cookie({ name: 'master_access_token', domain: '.upwork.com', value: 'keep' }),
        cookie({ name: '_shopify_essential', domain: '.shop.myshopify.com', value: 'keep' }),
        cookie({ name: 'secure_customer_sig', domain: '.shop.myshopify.com', value: 'keep' }),
        cookie({ name: 'sapo_admin_session', domain: '.shop.mysapo.net', value: 'keep' }),
      ];
      const store = new FakePressureStore([
        ...filler(2610, '.misc.example.com'),
        ...authCookies,
        cookie({ name: '_fbp', domain: '.hangquoctai.myharavan.com', value: 'drop' }),
      ]);
      armPressure(store, { now: () => 1_000_000 });
      store.change(cookie({ name: 'x' }), 'inserted', false);
      mock.timers.tick(5);
      await settle();
      await settle();

      assert.deepEqual(store.removed.map((r) => r.name), ['_fbp']);
      for (const protectedCookie of authCookies) {
        assert.equal(isCookieJarProtected(protectedCookie), true, protectedCookie.name);
        assert.equal(
          store.removed.some((r) => r.name === protectedCookie.name),
          false,
          `protected cookie ${protectedCookie.name} must never be removed`
        );
      }
    } finally {
      mock.timers.reset();
    }
  });

  it('prunes pure ad-tech SSP/DSP domain cookies while preserving first-party/SaaS cookies', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
    try {
      assert.equal(isCookieJarAdTechDomain('.pubmatic.com'), true);
      assert.equal(isCookieJarAdTechDomain('pixel.rubiconproject.com'), true);
      assert.equal(isCookieJarAdTechDomain('.criteo.com'), true);
      assert.equal(isCookieJarAdTechDomain('.google.com'), false);
      assert.equal(isCookieJarAdTechDomain('.upwork.com'), false);
      assert.equal(isCookieJarAdTechDomain('.dash.cloudflare.com'), false);
      assert.equal(isCookieJarAdTechDomain('.capcut.com'), false);
      assert.equal(isCookieJarAdTechDomain('.hangquoctai.myharavan.com'), false);

      const store = new FakePressureStore([
        ...filler(2450, '.firstparty.example.com'),
        ...filler(32, '.pubmatic.com', 'pm_'),
        ...filler(28, '.rubiconproject.com', 'rp_'),
        ...filler(15, 'rtb.criteo.com', 'cr_'),
        cookie({ name: 'ui_pref', domain: '.upwork.com', value: 'keep' }),
        cookie({ name: 'cf_pref', domain: '.dash.cloudflare.com', value: 'keep' }),
        cookie({ name: 'editor_mode', domain: '.capcut.com', value: 'keep' }),
        cookie({ name: 'theme_pref', domain: '.hangquoctai.myharavan.com', value: 'keep' }),
      ]);
      const records = armPressure(store, { now: () => 1_000_000 });
      store.change(cookie({ name: 'x' }), 'inserted', false);
      mock.timers.tick(5);
      await settle();
      await settle();

      assert.equal(store.removed.length, 75, 'all 75 pure ad-tech cookies should be pruned in garbage pass');
      assert.equal(
        store.removed.every((r) => /pubmatic|rubiconproject|criteo/.test(r.url)),
        true
      );
      assert.equal(records.some((r) => r.action === 'garbage-pruned' && r.count === 75), true);
    } finally {
      mock.timers.reset();
    }
  });

  it('cuts full-jar scans and steady-state pressure logs across a 4h soak at 2639 cookies, while reacting immediately on eviction or >=3000', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
    try {
      let at = 1_000_000;
      const store = new FakePressureStore(filler(2639, '.steady.example.com'));
      const baseRemove = store.cookies.remove;
      store.cookies.remove = async (url: string, name: string) => {
        await baseRemove(url, name);
        const host = new URL(url).hostname;
        store.stored = store.stored.filter((c) => !(c.name === name && c.domain.replace(/^\./, '') === host));
      };
      const records = armPressure(store, { now: () => at });
      assert.equal(COOKIE_JAR_PRESSURE_MAX_PERIOD_MS, 30 * 60_000);
      assert.equal(COOKIE_JAR_CRITICAL_THRESHOLD, 3000);

      // Simulate 4 hours (240 minutes) of steady-state browsing at 2,639 cookies where the same tracking
      // cookies (_ga, _fbp on a handful of active domains) are rewritten every minute and pruned when scanned.
      for (let minute = 0; minute < 240; minute += 1) {
        if (minute > 0) {
          at += 60_000;
          mock.timers.tick(60_000);
        }
        const host = `.active${minute % 2}.example.com`;
        for (const name of ['_ga', '_fbp']) {
          if (!store.stored.some((c) => c.domain === host && c.name === name)) {
            store.stored.push(cookie({ name, domain: host, value: `t-${minute}` }));
          }
        }
        store.change(cookie({ name: '_ga', domain: host }), 'inserted', false);
        mock.timers.tick(5);
        await settle();
        await settle();
      }

      const steadyGets = store.getCalls;
      const steadyPressureLogs = records.filter((r) => r.action === 'pressure').length;
      assert.ok(steadyGets <= 18, `expected <= 18 full-jar scans in 4h (was 240), got ${steadyGets}`);
      assert.ok(steadyPressureLogs <= 6, `expected <= 6 steady-state pressure logs in 4h, got ${steadyPressureLogs}`);

      // Crossing COOKIE_JAR_CRITICAL_THRESHOLD (3000) after the 30m backoff window expires must reset cadence back to 60s.
      store.stored.push(...filler(400, '.surge.example.com'));
      at += 31 * 60_000;
      mock.timers.tick(31 * 60_000);
      store.change(cookie({ name: 'surge1' }), 'inserted', false);
      mock.timers.tick(5);
      await settle();
      await settle();
      assert.equal(store.getCalls, steadyGets + 1, 'sweep after backoff interval observes >=3000 surge');

      at += 65_000;
      mock.timers.tick(65_000);
      store.change(cookie({ name: 'surge2' }), 'inserted', false);
      mock.timers.tick(5);
      await settle();
      await settle();
      assert.equal(store.getCalls, steadyGets + 2, 'crossing >=3000 cookies must reset cadence back to 60s');

      // Also verify an eviction during slow backoff bypasses 30m period and scans at base 60s.
      store.stored = filler(2639, '.steady.example.com');
      for (let i = 0; i < 6; i += 1) {
        at += 31 * 60_000;
        mock.timers.tick(31 * 60_000);
        store.change(cookie({ name: `idle${i}` }), 'inserted', false);
        mock.timers.tick(5);
        await settle();
      }
      const beforeEvictionGets = store.getCalls;
      at += 65_000;
      mock.timers.tick(65_000);
      store.change(cookie({ name: 'evicted_item', domain: '.steady.example.com' }), 'evicted', true);
      mock.timers.tick(5);
      await settle();
      assert.equal(store.getCalls, beforeEvictionGets + 1, 'eviction must bypass slow steady-state backoff');
    } finally {
      mock.timers.reset();
    }
  });
});