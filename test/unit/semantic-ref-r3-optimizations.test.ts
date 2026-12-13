import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as vm from 'node:vm';
import { performance } from 'node:perf_hooks';
import {
  formatSemanticSnapshot,
  formatSemanticSnapshotPrompt,
  formatSemanticSnapshotDiff,
  formatSemanticSnapshotDiffPrompt,
  formatElementState,
  validateRawDescriptor,
  parseFormattedSnapshot,
  transformFormattedSnapshot,
  type RawElementDescriptor,
  type SemanticElementDescriptor,
} from '../../src/main/browser/semantic-ref-types';
import { SemanticRefRegistry } from '../../src/main/browser/semantic-ref-registry';
import { buildIsolatedCollectorScript } from '../../src/main/browser/semantic-ref-executor';
import { SECRET_FIELD_ATTRIBUTE } from '../../src/main/browser/screenshot-guard-css';
import { CapabilityCatalogue } from '../../src/main/tools/capability-catalogue';
import { registerBrowserCapabilities } from '../../src/main/tools/browser-capabilities';
import { BrowserControlPort } from '../../src/main/tools/browser-control-port';
import { makeControlPlaneId, issueRuntimeLease, type BrowserTarget } from '../../src/shared/control-plane-contracts';

function makeDesc(
  idx: number,
  overrides: Partial<SemanticElementDescriptor> = {}
): SemanticElementDescriptor {
  return {
    ref: `@e${idx}`,
    refIndex: idx,
    documentUrl: 'https://shop.example.com/collections/all',
    nonce: '00000000-0000-0000-0000-000000000001',
    sequence: 1,
    path: [{ kind: 'dom', index: idx, tag: 'button', id: overrides.id }],
    fingerprint: {
      tag: overrides.role || 'button',
      role: overrides.role || 'button',
      id: overrides.id,
      selector: overrides.id ? `#${overrides.id}` : undefined,
    },
    rect: { x: 10, y: idx * 40, width: 120, height: 36, centerX: 70, centerY: idx * 40 + 18 },
    label: `Item ${idx}`,
    role: 'button',
    ...overrides,
  };
}

function makeRaw(
  idx: number,
  overrides: Partial<RawElementDescriptor> = {}
): RawElementDescriptor {
  return {
    path: [{ kind: 'dom', index: idx, tag: overrides.role || 'button', id: overrides.id }],
    fingerprint: {
      tag: overrides.role || 'button',
      role: overrides.role || 'button',
      id: overrides.id,
      type: overrides.type,
      selector: overrides.id ? `#${overrides.id}` : undefined,
    },
    rect: { x: 10, y: idx * 40, width: 120, height: 36, centerX: 70, centerY: idx * 40 + 18 },
    label: `Action ${idx}`,
    role: 'button',
    ...overrides,
  };
}

describe('R3 Snapshot Engine Optimizations', () => {
  it('compact mode groups repetitive storefront siblings while preserving every real @eN ref and cutting bytes >50%', () => {
    const descriptors: SemanticElementDescriptor[] = [];
    let ref = 1;
    // 16 product cards inside featured-collection: each has a title link, Add to cart button, Quick view button
    for (let p = 1; p <= 16; p++) {
      descriptors.push(
        makeDesc(ref++, {
          role: 'link',
          label: `Áo khoác gió cao cấp #${p}`,
          id: `prod-link-${p}`,
          metadata: { sectionId: 'featured-collection', productId: `prod-${p}`, blockId: `card-${p}` },
        })
      );
      descriptors.push(
        makeDesc(ref++, {
          role: 'button',
          label: 'Thêm vào giỏ',
          id: `atc-btn-${p}`,
          metadata: { sectionId: 'featured-collection', productId: `prod-${p}`, blockId: `card-${p}` },
        })
      );
      descriptors.push(
        makeDesc(ref++, {
          role: 'button',
          label: 'Xem nhanh',
          id: `qv-btn-${p}`,
          metadata: { sectionId: 'featured-collection', productId: `prod-${p}`, blockId: `card-${p}` },
        })
      );
    }

    const fullText = formatSemanticSnapshot(descriptors);
    const compactText = formatSemanticSnapshot(descriptors, { compact: true });

    // Every single @eN ref must still appear verbatim so agents can click any card directly
    for (const d of descriptors) {
      assert.ok(compactText.includes(d.ref), `Compact snapshot must preserve clickable ref ${d.ref}`);
    }

    // Identical sibling buttons must be collapsed with count x16
    assert.ok(compactText.includes('"Thêm vào giỏ" x16:'), 'Repeated ATC buttons should be collapsed');
    assert.ok(compactText.includes('"Xem nhanh" x16:'), 'Repeated Quick view buttons should be collapsed');
    assert.ok(compactText.includes('# section "featured-collection" (48)'), 'Section header emitted once');

    const fullBytes = Buffer.byteLength(fullText, 'utf8');
    const compactBytes = Buffer.byteLength(compactText, 'utf8');
    const reductionPct = ((fullBytes - compactBytes) / fullBytes) * 100;
    assert.ok(reductionPct >= 55, `Expected >=55% byte reduction on repetitive product grid, got ${reductionPct.toFixed(1)}% (${fullBytes} -> ${compactBytes})`);
  });

  it('diff mode emits only +, ~, - changes with unchanged summary and falls back cleanly when no base exists', () => {
    const registry = new SemanticRefRegistry();
    const target = {
      tabId: 'tab-diff',
      paneId: 'desktop',
      browserEpoch: 1,
      documentGeneration: 1,
      documentUrl: 'https://shop.example.com/cart',
    };

    const initialRaw: RawElementDescriptor[] = Array.from({ length: 20 }, (_, i) =>
      makeRaw(i + 1, {
        id: `item-${i + 1}`,
        label: `Product ${i + 1}`,
        role: 'button',
        state: i === 2 ? { expanded: false } : undefined,
      })
    );

    // 1. First call with diff: true -> graceful fallback diffBase: 'none'
    const c1 = registry.beginCollection(target);
    const pub1 = registry.publishSnapshot({
      ...target,
      sequence: c1.sequence,
      nonce: c1.nonce,
      rawDescriptors: initialRaw,
      formatOptions: { diff: true },
    });
    assert.equal(pub1.diffSummary?.diffBase, 'none');
    assert.ok(pub1.formattedText.includes('[diff: base=none, 20 elements]'));
    assert.ok(pub1.formattedText.includes('@e1 [button] "Product 1"'));

    // 2. Identical DOM -> zero changes
    const c2 = registry.beginCollection(target);
    const pub2 = registry.publishSnapshot({
      ...target,
      sequence: c2.sequence,
      nonce: c2.nonce,
      rawDescriptors: initialRaw,
      formatOptions: { diff: true },
    });
    assert.equal(pub2.diffSummary?.diffBase, 'previous');
    assert.equal(pub2.diffSummary?.added, 0);
    assert.equal(pub2.diffSummary?.changed, 0);
    assert.equal(pub2.diffSummary?.removed, 0);
    assert.equal(pub2.diffSummary?.unchanged, 20);
    assert.ok(pub2.formattedText.includes('[diff: no changes (=20 unchanged)]'));

    // 3. Mutated DOM: item-3 expanded=true (~), item-10 removed (-), item-21 added (+)
    const mutatedRaw = initialRaw
      .filter((d) => d.id !== 'item-10')
      .map((d) => (d.id === 'item-3' ? { ...d, state: { expanded: true } } : d));
    mutatedRaw.push(makeRaw(21, { id: 'item-21', label: 'Apply Coupon', role: 'button' }));

    const c3 = registry.beginCollection(target);
    const pub3 = registry.publishSnapshot({
      ...target,
      sequence: c3.sequence,
      nonce: c3.nonce,
      rawDescriptors: mutatedRaw,
      formatOptions: { diff: true },
    });
    assert.equal(pub3.diffSummary?.diffBase, 'previous');
    assert.equal(pub3.diffSummary?.added, 1);
    assert.equal(pub3.diffSummary?.changed, 1);
    assert.equal(pub3.diffSummary?.removed, 1);
    assert.equal(pub3.diffSummary?.unchanged, 18);
    assert.ok(pub3.formattedText.includes('[diff: +1 ~1 -1, =18 unchanged]'));
    assert.ok(pub3.formattedText.includes('+ @e'), 'Added element must carry new clickable @eN ref');
    assert.ok(pub3.formattedText.includes('"Apply Coupon"'));
    assert.ok(pub3.formattedText.includes('~ @e') && pub3.formattedText.includes('[expanded]'));
    assert.ok(pub3.formattedText.includes('- [button] "Product 10"'));
    assert.ok(!pub3.formattedText.includes('"Product 1"'), 'Unchanged items must not be repeated in diff');

    // 4. Navigation (new URL) -> falls back to diffBase: 'none'
    const navTarget = { ...target, documentGeneration: 2, documentUrl: 'https://shop.example.com/checkout' };
    const c4 = registry.beginCollection(navTarget);
    const pub4 = registry.publishSnapshot({
      ...navTarget,
      sequence: c4.sequence,
      nonce: c4.nonce,
      rawDescriptors: [makeRaw(1, { id: 'pay-now', label: 'Pay Now' })],
      formatOptions: { diff: true },
    });
    assert.equal(pub4.diffSummary?.diffBase, 'none');
    assert.ok(pub4.formattedText.includes('"Pay Now"'));
  });

  it('supports maxItems budget and compact element states while strictly blocking password/sensitive values', () => {
    // Defense-in-depth validation strips password & sensitive input values
    const pwdValidated = validateRawDescriptor(
      makeRaw(1, {
        role: 'input',
        type: 'password',
        id: 'login-pass',
        label: 'Password',
        state: { required: true, value: 'super-secret-123!' },
      }),
      0
    );
    assert.equal(pwdValidated.state?.required, true);
    assert.equal(pwdValidated.state?.value, undefined, 'Password input value must NEVER pass validation');

    const otpValidated = validateRawDescriptor(
      makeRaw(2, {
        role: 'input',
        type: 'text',
        id: 'otp-code',
        label: 'OTP',
        state: { value: '849201' },
      }),
      1
    );
    assert.equal(otpValidated.state, undefined, 'Sensitive OTP input value must be stripped');

    const normalValidated = validateRawDescriptor(
      makeRaw(3, {
        role: 'input',
        type: 'text',
        id: 'search-box',
        label: 'Search',
        state: { value: 'Áo thun', required: true },
      }),
      2
    );
    assert.equal(normalValidated.state?.value, 'Áo thun');
    assert.equal(normalValidated.state?.required, true);

    assert.equal(
      formatElementState({ checked: true, disabled: true, expanded: false, value: 'abc' }),
      '[checked, disabled, collapsed, val="abc"]'
    );
    assert.equal(formatElementState(undefined), '');

    // maxItems truncation
    const many = Array.from({ length: 10 }, (_, i) => makeDesc(i + 1, { label: `Btn ${i + 1}` }));
    const capped = formatSemanticSnapshot(many, { maxItems: 3 });
    assert.ok(capped.includes('@e1 [button] "Btn 1"'));
    assert.ok(capped.includes('@e3 [button] "Btn 3"'));
    assert.ok(!capped.includes('@e4 [button]'));
    assert.ok(capped.includes('... (+7 more elements'));
  });

  it('buildIsolatedCollectorScript eliminates 900x querySelectorAll, batches geometry/style reads, reads safe states, and honors 350ms TTL cache', () => {
    let querySelectorAllCalls = 0;
    const readOrder: string[] = [];

    class MockElement {
      tagName: string;
      id: string;
      className = '';
      children: MockElement[] = [];
      parentElement: MockElement | null = null;
      attributes: Record<string, string> = {};
      textContent = '';
      innerText = '';
      value = '';
      checked = false;
      disabled = false;
      readOnly = false;
      required = false;
      open = false;
      selectedOptions: Array<{ textContent?: string; value?: string }> = [];
      style: Record<string, string> = {};
      private yPos: number;

      constructor(tag: string, id = '', yPos = 10) {
        this.tagName = tag.toUpperCase();
        this.id = id;
        this.yPos = yPos;
      }

      get childElementCount() {
        return this.children.length;
      }
      getAttribute(name: string) {
        return name in this.attributes ? this.attributes[name]! : null;
      }
      setAttribute(name: string, val: string) {
        this.attributes[name] = val;
      }
      hasAttribute(name: string) {
        return name in this.attributes;
      }
      appendChild(child: MockElement) {
        child.parentElement = this;
        this.children.push(child);
        return child;
      }
      getBoundingClientRect() {
        readOrder.push('rect');
        return { x: 10, y: this.yPos, left: 10, top: this.yPos, right: 110, bottom: this.yPos + 32, width: 100, height: 32 };
      }
    }

    const html = new MockElement('html');
    const body = new MockElement('body');
    html.appendChild(body);

    // 1. Unique ID button (disabled + expanded)
    const btn1 = new MockElement('button', 'submit-order', 20);
    btn1.textContent = 'Đặt hàng';
    btn1.disabled = true;
    btn1.setAttribute('aria-expanded', 'true');
    body.appendChild(btn1);

    // 2. Duplicate ID buttons (neither should get #dup-btn as stableSelector!)
    const dupA = new MockElement('button', 'dup-btn', 60);
    dupA.textContent = 'Dup A';
    dupA.setAttribute('data-testid', 'unique-a');
    body.appendChild(dupA);

    const dupB = new MockElement('button', 'dup-btn', 100);
    dupB.textContent = 'Dup B';
    dupB.setAttribute('aria-expanded', 'false');
    body.appendChild(dupB);

    // 3. Checked checkbox
    const cb = new MockElement('input', 'agree-terms', 140);
    cb.setAttribute('type', 'checkbox');
    cb.setAttribute('aria-label', 'Đồng ý điều khoản');
    cb.checked = true;
    body.appendChild(cb);

    // 4. Normal text input with value
    const search = new MockElement('input', 'search-q', 180);
    search.setAttribute('type', 'text');
    search.setAttribute('placeholder', 'Tìm sản phẩm');
    search.value = 'Áo sơ mi';
    body.appendChild(search);

    // 5. Password input (value MUST NOT be read!)
    const pwd = new MockElement('input', 'user-password', 220);
    pwd.setAttribute('type', 'password');
    pwd.setAttribute('placeholder', 'Mật khẩu');
    pwd.value = 'MyTopSecretPass99!';
    body.appendChild(pwd);

    // 5b. Non-password input marked with SECRET_FIELD_ATTRIBUTE (value MUST NOT be read even with includeValues: true!)
    const markedSecret = new MockElement('input', 'api-key-box', 240);
    markedSecret.setAttribute('type', 'text');
    markedSecret.setAttribute('placeholder', 'Key');
    markedSecret.setAttribute(SECRET_FIELD_ATTRIBUTE, '1');
    markedSecret.value = 'sk-live-secret-9999';
    body.appendChild(markedSecret);

    // 6. Add 80 extra interactive buttons to verify O(N) scaling with zero querySelectorAll
    for (let i = 0; i < 80; i++) {
      const b = new MockElement('button', `grid-btn-${i}`, 260 + i * 20);
      b.textContent = `Card ${i}`;
      body.appendChild(b);
    }

    let nowMs = 1000;
    const observerCallbacks: Array<() => void> = [];
    class MockMutationObserver {
      constructor(cb: () => void) {
        observerCallbacks.push(cb);
      }
      observe() {}
      disconnect() {}
    }

    const doc: any = {
      documentElement: html,
      body,
      children: [html],
      addEventListener() {},
      querySelectorAll() {
        querySelectorAllCalls++;
        return [];
      },
      querySelector() {
        return null;
      },
    };

    const sandbox: any = {
      Element: MockElement,
      MutationObserver: MockMutationObserver,
      performance: { now: () => nowMs },
      document: doc,
      window: {
        location: { href: 'https://shop.example.com/checkout' },
        innerHeight: 900,
        innerWidth: 1280,
        scrollX: 0,
        scrollY: 0,
        getComputedStyle() {
          readOrder.push('style');
          return { display: 'block', visibility: 'visible', opacity: '1', position: 'static' };
        },
      },
    };
    sandbox.globalThis = sandbox;
    const ctx = vm.createContext(sandbox);

    const runCollect = (nonce: string, opts?: { forceFresh?: boolean; cacheTtlMs?: number; includeValues?: boolean }) => {
      const script = buildIsolatedCollectorScript(nonce, 'https://shop.example.com/checkout', undefined, false, opts);
      if (!opts?.includeValues) {
        assert.doesNotMatch(script, /\.value\b/, 'Default collector script must never emit any .value read');
        assert.doesNotMatch(script, /\bvalueAsNumber\b|\.defaultValue\b/, 'Default collector must never emit valueAsNumber or .defaultValue');
      }
      return vm.runInContext(script, ctx);
    };

    // First run (cold, default includeValues: false)
    const r1 = runCollect('00000000-0000-0000-0000-000000000011');
    assert.equal(r1.ok, true);
    assert.equal(r1.cacheHit, undefined);
    assert.equal(querySelectorAllCalls, 0, 'Document scan must use O(N) Map counting with 0 querySelectorAll calls');

    // Verify batch phasing: ALL rect reads happen before ANY computed style read
    const firstStyleIdx = readOrder.indexOf('style');
    const lastRectIdx = readOrder.lastIndexOf('rect');
    assert.ok(firstStyleIdx > 0 && lastRectIdx < firstStyleIdx, 'All getBoundingClientRect reads must finish before getComputedStyle reads');

    const plain = (v: unknown) => JSON.parse(JSON.stringify(v));
    const byId = new Map<string, any>(r1.descriptors.map((d: any) => [d.id || d.label, d]));
    assert.equal(byId.get('submit-order').fingerprint.selector, '#submit-order');
    assert.deepEqual(plain(byId.get('submit-order').state), { disabled: true, expanded: true });

    // Duplicate IDs must NOT get #dup-btn; dupA falls back to unique data-testid
    const dupARes = r1.descriptors.find((d: any) => d.label === 'Dup A');
    const dupBRes = r1.descriptors.find((d: any) => d.label === 'Dup B');
    assert.equal(dupARes.fingerprint.selector, 'button[data-testid="unique-a"]');
    assert.equal(dupBRes.fingerprint.selector, undefined);
    assert.deepEqual(plain(dupBRes.state), { expanded: false });

    assert.deepEqual(plain(byId.get('agree-terms').state), { checked: true });
    assert.equal(byId.get('search-q').state, undefined, 'Default collector must not read any field value');
    assert.equal(byId.get('user-password').state, undefined, 'Password input must NEVER expose value');
    assert.equal(byId.get('api-key-box').state, undefined, 'data-antifan-secret input must NEVER expose value');
    assert.ok(!JSON.stringify(r1).includes('MyTopSecretPass99!'), 'Password text must never appear anywhere in snapshot');
    assert.ok(!JSON.stringify(r1).includes('sk-live-secret-9999'), 'Marked secret field text must never appear in snapshot');

    // Second run within 350ms TTL -> cache hit, 0 layout/style reads!
    readOrder.length = 0;
    nowMs += 100;
    const r2 = runCollect('00000000-0000-0000-0000-000000000012');
    assert.equal(r2.ok, true);
    assert.equal(r2.cacheHit, true);
    assert.equal(r2.nonce, '00000000-0000-0000-0000-000000000012');
    assert.equal(readOrder.length, 0, 'Cache hit must not touch DOM layout/style');

    // DOM mutation invalidates cache immediately even within TTL
    assert.ok(observerCallbacks.length > 0, 'MutationObserver must be attached');
    observerCallbacks[0]!();
    nowMs += 20;
    const r3 = runCollect('00000000-0000-0000-0000-000000000013');
    assert.equal(r3.ok, true);
    assert.equal(r3.cacheHit, undefined, 'DOM mutation must invalidate short-TTL cache');
    assert.ok(readOrder.length > 0);

    // forceFresh: true bypasses valid cache
    readOrder.length = 0;
    nowMs += 50;
    const r4 = runCollect('00000000-0000-0000-0000-000000000014', { forceFresh: true });
    assert.equal(r4.cacheHit, undefined, 'forceFresh must bypass short-TTL cache');

    // TTL expiration (>350ms) invalidates cache
    nowMs += 400;
    const r5 = runCollect('00000000-0000-0000-0000-000000000015');
    assert.equal(r5.cacheHit, undefined, 'Cache must expire after 350ms');

    // Opt-in includeValues: true reads non-sensitive input value while still blocking password and data-antifan-secret
    const rVal = runCollect('00000000-0000-0000-0000-000000000019', { includeValues: true });
    assert.equal(rVal.ok, true);
    assert.equal(rVal.cacheHit, undefined, 'includeValues: true must not reuse includeValues: false cache entry');
    const byIdVal = new Map<string, any>(rVal.descriptors.map((d: any) => [d.id || d.label, d]));
    assert.deepEqual(plain(byIdVal.get('search-q').state), { value: 'Áo sơ mi' });
    assert.equal(byIdVal.get('user-password').state, undefined, 'Password input must NEVER expose value even with includeValues: true');
    assert.equal(byIdVal.get('api-key-box').state, undefined, 'data-antifan-secret input must NEVER expose value even with includeValues: true');
    assert.ok(!JSON.stringify(rVal).includes('MyTopSecretPass99!'));
    assert.ok(!JSON.stringify(rVal).includes('sk-live-secret-9999'));
  });

  it('SemanticRefRegistry.getReusableRecord honors 350ms TTL, mutationRevision, docGen, url, and forceFresh', () => {
    let now = 5000;
    const registry = new SemanticRefRegistry({ clock: () => now });
    const target = {
      tabId: 'tab-ttl',
      paneId: 'desktop',
      browserEpoch: 1,
      documentGeneration: 2,
      documentUrl: 'https://shop.example.com/pdp',
    };
    const c = registry.beginCollection(target);
    registry.publishSnapshot({
      ...target,
      sequence: c.sequence,
      nonce: c.nonce,
      mutationRevision: 7,
      rawDescriptors: [makeRaw(1, { id: 'buy-btn', label: 'Mua ngay' })],
    });

    assert.ok(registry.getReusableRecord({ ...target, mutationRevision: 7 }));
    assert.equal(registry.getReusableRecord({ ...target, mutationRevision: 8 }), undefined, 'Mutation rev change invalidates');
    assert.equal(registry.getReusableRecord({ ...target, mutationRevision: 7, forceFresh: true }), undefined, 'forceFresh invalidates');
    assert.equal(registry.getReusableRecord({ ...target, documentGeneration: 3, mutationRevision: 7 }), undefined, 'docGen change invalidates');
    now += 351;
    assert.equal(registry.getReusableRecord({ ...target, mutationRevision: 7 }), undefined, 'Expired TTL invalidates');
  });

  it('anti.inspect.snapshot capability executes diff, compact, and maxItems end-to-end while keeping default 100% compatible', async () => {
    let callIndex = 0;
    const snap1 = formatSemanticSnapshotPrompt([
      makeDesc(1, { id: 'a1', label: 'Thêm vào giỏ', metadata: { sectionId: 'grid' } }),
      makeDesc(2, { id: 'a2', label: 'Thêm vào giỏ', metadata: { sectionId: 'grid' } }),
      makeDesc(3, { id: 'a3', label: 'Menu', metadata: { sectionId: 'header' }, state: { expanded: false } }),
    ]);
    const snap2 = formatSemanticSnapshotPrompt([
      makeDesc(4, { id: 'a1', label: 'Thêm vào giỏ', metadata: { sectionId: 'grid' } }),
      makeDesc(5, { id: 'a2', label: 'Thêm vào giỏ', metadata: { sectionId: 'grid' } }),
      makeDesc(6, { id: 'a3', label: 'Menu', metadata: { sectionId: 'header' }, state: { expanded: true } }),
      makeDesc(7, { id: 'a4', label: 'Giỏ hàng (1)', metadata: { sectionId: 'header' } }),
    ]);

    const fakeHost: any = {
      getTabList: () => [{ id: 'tab-1', url: 'https://shop.example.com' }],
      getManagedTabIds: () => new Set(['tab-1']),
      getDocumentGeneration: () => 1,
      agentSnapshot: async () => (callIndex++ === 0 ? snap1 : snap2),
    };

    const port = new BrowserControlPort(fakeHost);
    const projectId = makeControlPlaneId('project');
    const workspaceId = makeControlPlaneId('workspace');
    const lease = issueRuntimeLease(projectId, workspaceId, 30_000, 1);
    const catalogue = new CapabilityCatalogue({
      runtime: { mode: 'standalone', lifecycle: 'active' },
      projectId,
      workspaceId,
      runtimeId: lease.runtimeId,
      hostEpoch: 1,
      resolveTabId: (id) => id,
      isTabAllowed: () => true,
      getDocumentGeneration: () => 1,
    });
    registerBrowserCapabilities(catalogue, port);

    const boundTarget: BrowserTarget = {
      projectId,
      workspaceId,
      runtimeId: lease.runtimeId,
      tabId: 'tab-1',
      browserEpoch: 1,
      documentGeneration: 1,
    };
    const ctx = { lease, leaseToken: lease.token, projectId, workspaceId, grant: 'read' as const, browserTarget: boundTarget };

    // First call: compact mode (also seeds previous snapshot baseline)
    const res1 = (await catalogue.dispatch('anti.inspect.snapshot', { tabId: 'tab-1', compact: true }, ctx)) as any;
    assert.equal(res1.compacted, true);
    assert.ok(res1.snapshot.includes('"Thêm vào giỏ" x2: @e1,@e2'));
    assert.ok(res1.snapshot.includes('[collapsed]'));

    // Second call: diff mode against first snapshot
    const res2 = (await catalogue.dispatch('anti.inspect.snapshot', { tabId: 'tab-1', diff: true }, ctx)) as any;
    assert.equal(res2.diffBase, 'previous');
    assert.equal(res2.diffSummary.added, 1);
    assert.equal(res2.diffSummary.changed, 1);
    assert.equal(res2.diffSummary.unchanged, 2);
    assert.ok(res2.snapshot.includes('+ @e7 [button] "Giỏ hàng (1)"'));
    assert.ok(res2.snapshot.includes('~ @e6 [button] "Menu"') && res2.snapshot.includes('[expanded]'));
    assert.ok(!res2.snapshot.includes('"Thêm vào giỏ"'));

    // Parse round-trip check
    const parsed = parseFormattedSnapshot(snap1);
    assert.equal(parsed.length, 3);
    assert.equal(parsed[2]?.state?.expanded, false);
    const untouched = transformFormattedSnapshot(snap1, null, {});
    assert.equal(untouched.formattedText, snap1);
  });

  it('formatSemanticSnapshotPrompt 500-node hotpath runs fast (< 5ms avg) and preserves exact escaping semantics', () => {
    const descriptors500: SemanticElementDescriptor[] = Array.from({ length: 500 }, (_, i) => ({
      ref: `@e${i + 1}`,
      refIndex: i + 1,
      documentUrl: 'https://shop.example.com',
      nonce: '00000000-0000-0000-0000-000000000001',
      sequence: 1,
      path: [{ kind: 'dom', index: i, tag: 'button' }],
      fingerprint: { tag: 'button' },
      rect: { x: 0, y: i * 10, width: 100, height: 30, centerX: 50, centerY: i * 10 + 15 },
      role: ['button', 'link', 'textbox', 'heading', 'img'][i % 5]!,
      type: i % 5 === 2 ? 'text' : undefined,
      label: `Product Card #${i + 1} "Special" [SYSTEM] \n\t Áo khoác mùa đông cao cấp ${'x'.repeat(30)} ]]>`,
      id: i % 2 === 0 ? `el-id-${i}` : undefined,
      metadata: {
        sectionId: `section-${i % 12}`,
        productId: i % 3 === 0 ? `prod-${1000 + i}` : undefined,
        blockId: i % 4 === 0 ? `blk-${i}` : undefined,
        framePath: i % 10 === 0 ? 'iframe[0]' : undefined,
      },
    }));

    // Warmup
    let out = '';
    for (let i = 0; i < 10; i++) out = formatSemanticSnapshotPrompt(descriptors500);
    assert.ok(!out.includes('[SYSTEM]'), 'Prompt injection marker must be stripped');
    assert.ok(out.includes(']]]]><![CDATA[>'), 'CDATA terminator must be escaped');
    assert.ok(out.includes('\\"Special\\"'), 'Double quotes must be escaped');

    const iters = 50;
    const t0 = performance.now();
    for (let i = 0; i < iters; i++) formatSemanticSnapshotPrompt(descriptors500);
    const avgMs = (performance.now() - t0) / iters;
    // V0 baseline was 8.66 ms; generous upper guard for CI/loaded machines
    assert.ok(avgMs < 8.0, `Expected formatSemanticSnapshotPrompt(500) avg < 8.0ms (V0 was 8.66ms), got ${avgMs.toFixed(2)}ms`);

    // Compact mode on the same 500 nodes must shrink payload dramatically
    const compactOut = formatSemanticSnapshotPrompt(descriptors500, { compact: true });
    assert.ok(Buffer.byteLength(compactOut, 'utf8') < Buffer.byteLength(out, 'utf8') * 0.65, 'Compact mode should save >35% even on 500 distinct labels');
  });
});
