/**
 * R4 Action Engine verification:
 * - Multi-Action Sequence Engine (`setControl`, `waitCondition`, scoped/compact/diff `snapshot`)
 * - Tunable actionability auto-wait (`actionTimeoutMs`, clamped 200..10000, default 1500)
 * - Structured error recovery (`nextCall` + `occludedBy`) on REF_STALE / TARGET_OBSCURED / ELEMENT_NOT_ACTIONABLE
 * - Sequence fence parity & collector security invariant (no `.value` emitted by default)
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  buildIsolatedExecutorScript,
  buildIsolatedCollectorScript,
  clampActionTimeoutMs,
  buildActionErrorRecovery,
  DEFAULT_ACTION_TIMEOUT_MS,
  MIN_ACTION_TIMEOUT_MS,
  MAX_ACTION_TIMEOUT_MS,
} from '../../src/main/browser/semantic-ref-executor';
import { SemanticRefRegistry } from '../../src/main/browser/semantic-ref-registry';
import { EventEmitter } from 'node:events';
import { TabAutomationHost } from '../../src/main/browser/tab-automation-host';
import { TabDevToolsHost, type TabDevToolsContext } from '../../src/main/browser/tab-devtools-host';
import { BrowserControlPort, type BrowserHostPort } from '../../src/main/tools/browser-control-port';
import { SEQUENCE_STEP_TYPES, sequenceDependsOnPriorDocument } from '../../src/main/tools/sequence-fence';
import type { BrowserTarget } from '../../src/shared/control-plane-contracts';

const TEST_NONCE = '00000000-0000-4000-8000-000000000000';
const TEST_URL = 'https://shop.example/checkout';

interface MockHostOptions {
  initialUrl?: string;
  initialGen?: number;
  onIsolatedScript?: (script: string, callIndex: number) => unknown;
}

function createHostHarness(opts: MockHostOptions = {}) {
  let currentUrl = opts.initialUrl ?? TEST_URL;
  let currentGen = opts.initialGen ?? 1;
  const isolatedScripts: string[] = [];
  const registry = new SemanticRefRegistry();
  const wc = {
    id: 7,
    isDestroyed: () => false,
    isLoading: () => false,
    getURL: () => currentUrl,
    executeJavaScript: async () => undefined,
    debugger: { isAttached: () => true, attach: () => {} },
    mainFrame: {
      executeJavaScriptInIsolatedWorld: async (_world: number, scripts: Array<{ code: string }>) => {
        const code = scripts[0]?.code ?? '';
        const idx = isolatedScripts.length;
        isolatedScripts.push(code);
        if (opts.onIsolatedScript) {
          return await opts.onIsolatedScript(code, idx);
        }
        return { ok: true, executed: true };
      },
    },
  } as unknown as Electron.WebContents;

  const tabRecord = { state: { id: 'tab-1', url: currentUrl } };
  const host = new TabAutomationHost({
    getTabWebContents: () => wc,
    getTabRecord: () => tabRecord,
    getAutomationTabId: () => 'tab-1',
    getActiveTabId: () => 'tab-1',
    getBrowserEpoch: () => 1,
    getSemanticDocumentGeneration: () => currentGen,
    semanticRefRegistry: registry,
    runTargetOperation: async (_tab: unknown, _pane: unknown, op: () => Promise<unknown>) => op(),
    broadcastState: () => {},
    syncFrameBackdrop: () => {},
    getAllTabs: () => [][Symbol.iterator](),
    tabDevToolsHost: {
      sendCdpCommand: async () => ({}),
    },
  } as unknown as ConstructorParameters<typeof TabAutomationHost>[0]);

  return {
    host,
    registry,
    isolatedScripts,
    setUrl: (u: string) => {
      currentUrl = u;
      tabRecord.state.url = u;
    },
    setGen: (g: number) => {
      currentGen = g;
    },
  };
}

class FakeElement {
  nodeType = 1;
  isConnected = true;
  tagName: string;
  id: string;
  className: string;
  textContent: string;
  attrs: Record<string, string>;
  rect: { x: number; y: number; left: number; top: number; width: number; height: number };
  style: Record<string, string>;
  disabled = false;
  readOnly = false;
  value = '';
  checked = false;
  type = '';
  options: Array<{ value: string; textContent: string; selected: boolean }> = [];
  parentNode: FakeElement | null = null;
  parentElement: FakeElement | null = null;
  children: FakeElement[] = [];
  events: string[] = [];

  constructor(init: {
    tag: string;
    id?: string;
    className?: string;
    textContent?: string;
    attrs?: Record<string, string>;
    rect?: { x: number; y: number; width: number; height: number };
    style?: Record<string, string>;
    disabled?: boolean;
    readOnly?: boolean;
    value?: string;
    type?: string;
    options?: Array<{ value: string; textContent: string; selected?: boolean }>;
  }) {
    this.tagName = init.tag.toUpperCase();
    this.id = init.id ?? '';
    this.className = init.className ?? '';
    this.textContent = init.textContent ?? '';
    this.attrs = init.attrs ?? {};
    const r = init.rect ?? { x: 100, y: 100, width: 120, height: 40 };
    this.rect = { ...r, left: r.x, top: r.y };
    this.style = { display: 'block', visibility: 'visible', opacity: '1', pointerEvents: 'auto', ...(init.style ?? {}) };
    this.disabled = init.disabled ?? false;
    this.readOnly = init.readOnly ?? false;
    this.value = init.value ?? '';
    this.type = init.type ?? '';
    this.options = (init.options ?? []).map((o) => ({ value: o.value, textContent: o.textContent, selected: Boolean(o.selected) }));
  }

  getAttribute(name: string): string | null {
    if (name === 'class') return this.className || null;
    if (name === 'id') return this.id || null;
    if (name === 'type' && this.type) return this.type;
    return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name]! : null;
  }

  hasAttribute(name: string): boolean {
    return this.getAttribute(name) !== null;
  }

  getBoundingClientRect() {
    return this.rect;
  }

  scrollIntoView() {}
  focus() {}
  contains(node: unknown) {
    return node === this;
  }
  closest() {
    return null;
  }
  matches() {
    return false;
  }
  querySelector() {
    return null;
  }
  querySelectorAll() {
    return [];
  }
  getRootNode() {
    return null;
  }
  dispatchEvent(ev: { type?: string }) {
    this.events.push(String(ev?.type ?? 'unknown'));
    return true;
  }
}

async function runIsolatedScriptInMockDom(
  script: string,
  env: {
    url?: string;
    elementsBySelector?: Record<string, FakeElement | null>;
    elementsFromPoint?: FakeElement[];
    bodyText?: string;
  }
): Promise<Record<string, unknown>> {
  const url = env.url ?? TEST_URL;
  const map = env.elementsBySelector ?? {};
  const stack = env.elementsFromPoint ?? [];
  const doc = {
    documentElement: { clientWidth: 1280, clientHeight: 800, textContent: env.bodyText ?? '' },
    body: { innerText: env.bodyText ?? '', textContent: env.bodyText ?? '' },
    activeElement: null,
    querySelector: (sel: string) => map[sel] ?? null,
    querySelectorAll: (sel: string) => (map[sel] ? [map[sel]] : []),
    getElementById: (id: string) => map[`#${id}`] ?? null,
    elementsFromPoint: () => stack,
    elementFromPoint: () => stack[0] ?? null,
    dispatchEvent: () => true,
  };
  const win = {
    location: { href: url },
    innerWidth: 1280,
    innerHeight: 800,
    getComputedStyle: (el: FakeElement) => el.style,
    dispatchEvent: () => true,
  };
  const FakeEvent = class {
    type: string;
    constructor(type: string) {
      this.type = type;
    }
  };
  const fn = new Function('window', 'document', 'Element', 'Event', `return (${script});`);
  return (await fn(win, doc, FakeElement, FakeEvent)) as Record<string, unknown>;
}

describe('actionTimeoutMs clamping and propagation', () => {
  it('clamps actionTimeoutMs to 200..10000 with default 1500', () => {
    assert.equal(clampActionTimeoutMs(undefined), DEFAULT_ACTION_TIMEOUT_MS);
    assert.equal(clampActionTimeoutMs(Number.NaN), DEFAULT_ACTION_TIMEOUT_MS);
    assert.equal(clampActionTimeoutMs(Number.POSITIVE_INFINITY), DEFAULT_ACTION_TIMEOUT_MS);
    assert.equal(clampActionTimeoutMs('3000'), DEFAULT_ACTION_TIMEOUT_MS);
    assert.equal(clampActionTimeoutMs(10), MIN_ACTION_TIMEOUT_MS);
    assert.equal(clampActionTimeoutMs(200), 200);
    assert.equal(clampActionTimeoutMs(3456.9), 3456);
    assert.equal(clampActionTimeoutMs(50_000), MAX_ACTION_TIMEOUT_MS);
  });

  it('embeds clamped actionTimeoutMs into buildIsolatedExecutorScript and uses it instead of hardcoded 1500', () => {
    const script = buildIsolatedExecutorScript({
      action: 'click',
      selector: '#checkout',
      actionTimeoutMs: 4200,
      tabId: 'tab-42',
      nonce: TEST_NONCE,
      documentUrl: TEST_URL,
    });
    assert.ok(script.includes('"actionTimeoutMs":4200'));
    assert.ok(script.includes('"tabId":"tab-42"'));
    assert.ok(script.includes('}, actionTimeoutMs);'), 'auto-wait timer uses tunable actionTimeoutMs');
    assert.equal(script.includes('}, 1500);'), false, 'hardcoded 1500ms timer is gone');

    const clampedLow = buildIsolatedExecutorScript({
      action: 'click',
      selector: '#checkout',
      actionTimeoutMs: 10,
      nonce: TEST_NONCE,
      documentUrl: TEST_URL,
    });
    assert.ok(clampedLow.includes('"actionTimeoutMs":200'));

    const clampedHigh = buildIsolatedExecutorScript({
      action: 'click',
      selector: '#checkout',
      actionTimeoutMs: 99_999,
      nonce: TEST_NONCE,
      documentUrl: TEST_URL,
    });
    assert.ok(clampedHigh.includes('"actionTimeoutMs":10000'));
  });

  it('propagates actionTimeoutMs through TabAutomationHost.dispatchAgentAction and BrowserControlPort.setControl', async () => {
    const { host, isolatedScripts } = createHostHarness();
    await host.dispatchAgentAction('click', {
      selector: '#pay',
      trusted: false,
      actionTimeoutMs: 4800,
      tabId: 'tab-1',
    });
    assert.ok(isolatedScripts.some((s) => s.includes('"actionTimeoutMs":4800')), 'click forwards actionTimeoutMs');

    const forwardedSetControl: Array<Record<string, unknown>> = [];
    const portHost = {
      hasTab: (id: string) => id === 'tab-1',
      getTabList: () => [{ id: 'tab-1', url: TEST_URL }],
      isTabAllowed: () => true,
      getDocumentGeneration: () => 1,
      setControl: async (params: Record<string, unknown>) => {
        forwardedSetControl.push(params);
        return { success: true, data: { applied: true, changed: false, previous: { checked: true }, observed: { checked: true } } };
      },
    } as unknown as BrowserHostPort;
    const port = new BrowserControlPort(portHost);
    const target: BrowserTarget = {
      projectId: 'p1',
      workspaceId: 'w1',
      runtimeId: 'r1',
      tabId: 'tab-1',
      browserEpoch: 1,
      documentGeneration: 1,
    };
    await port.setControl({ selector: '#agree', state: true, actionTimeoutMs: 6500 }, target);
    assert.equal(forwardedSetControl.length, 1);
    assert.equal(forwardedSetControl[0]!.actionTimeoutMs, 6500);
  });
});

describe('structured nextCall and occludedBy error recovery', () => {
  it('buildActionErrorRecovery builds actionable nextCall for REF_STALE, occlusion, and non-actionable states', () => {
    const stale = buildActionErrorRecovery({ code: 'REF_STALE', tabId: 'tab-9', ref: '@e4' });
    assert.deepEqual(stale?.nextCall?.tool, 'anti.inspect.snapshot');
    assert.deepEqual(stale?.nextCall?.args, { tabId: 'tab-9', diff: true, compact: true });

    const modal = buildActionErrorRecovery({
      code: 'TARGET_OBSCURED',
      tabId: 'tab-9',
      obscuredBy: 'div#newsletter-modal.popup-overlay',
    });
    assert.equal(modal?.occludedBy?.isModalLike, true);
    assert.equal(modal?.nextCall?.tool, 'anti.agent.sequence');
    assert.deepEqual(modal?.nextCall?.args, { tabId: 'tab-9', actions: [{ type: 'dismissModals' }] });

    const sticky = buildActionErrorRecovery({
      code: 'TARGET_OBSCURED',
      tabId: 'tab-9',
      obscuredBy: 'header.sticky-nav',
    });
    assert.equal(sticky?.occludedBy?.isModalLike, false);
    assert.equal(sticky?.nextCall?.tool, 'anti.agent.cursor.scroll');
  });

  it('attaches structured nextCall on REF_STALE when SemanticRefRegistry generation drifts', async () => {
    const { host, registry, setGen } = createHostHarness({ initialGen: 1 });
    const session = registry.beginCollection({
      tabId: 'tab-1',
      paneId: 'desktop',
      browserEpoch: 1,
      documentGeneration: 1,
      documentUrl: TEST_URL,
    });
    registry.publishSnapshot({
      tabId: 'tab-1',
      paneId: 'desktop',
      browserEpoch: 1,
      documentGeneration: 1,
      documentUrl: TEST_URL,
      sequence: session.sequence,
      nonce: session.nonce,
      rawDescriptors: [
        {
          path: [{ kind: 'dom', index: 0, tag: 'button' }],
          fingerprint: { tag: 'button', id: 'buy-now' },
          rect: { x: 10, y: 10, width: 100, height: 40, centerX: 60, centerY: 30 },
          label: 'Buy Now',
          role: 'button',
          id: 'buy-now',
        },
      ],
    });
    // Advance document generation so @e1 becomes REF_STALE
    setGen(2);
    const res = await host.dispatchAgentAction('click', { ref: '@e1', tabId: 'tab-1' });
    assert.equal(res.success, false);
    const data = res.data as { code?: string; metadata?: { nextCall?: { tool?: string; args?: Record<string, unknown> } } };
    assert.equal(data.code, 'REF_STALE');
    assert.equal(data.metadata?.nextCall?.tool, 'anti.inspect.snapshot');
    assert.deepEqual(data.metadata?.nextCall?.args, { tabId: 'tab-1', diff: true, compact: true });
  });

  it('emits structured occludedBy and dismiss/scroll nextCall on TARGET_OBSCURED', async () => {
    const targetBtn = new FakeElement({ tag: 'button', id: 'submit-order', textContent: 'Place Order' });
    const modalCover = new FakeElement({
      tag: 'div',
      id: 'promo-modal',
      className: 'modal-backdrop active',
      textContent: 'Get 15% off today!',
      attrs: { role: 'dialog', 'aria-modal': 'true' },
    });
    const modalScript = buildIsolatedExecutorScript({
      action: 'focus',
      selector: '#submit-order',
      tabId: 'tab-9',
      noAutoDismiss: true,
      actionTimeoutMs: 200,
      nonce: TEST_NONCE,
      documentUrl: TEST_URL,
    });
    const modalRes = await runIsolatedScriptInMockDom(modalScript, {
      elementsBySelector: { '#submit-order': targetBtn },
      elementsFromPoint: [modalCover, targetBtn],
    });
    assert.equal(modalRes.ok, false);
    assert.equal(modalRes.code, 'TARGET_OBSCURED');
    const modalMeta = modalRes.metadata as Record<string, unknown>;
    const modalOccluded = modalMeta.occludedBy as Record<string, unknown>;
    assert.equal(modalOccluded.selector, 'div#promo-modal.modal-backdrop.active');
    assert.equal(modalOccluded.tag, 'div');
    assert.equal(modalOccluded.id, 'promo-modal');
    assert.equal(modalOccluded.role, 'dialog');
    assert.equal(modalOccluded.isModalLike, true);
    assert.deepEqual((modalMeta.nextCall as Record<string, unknown>).tool, 'anti.agent.sequence');
    assert.deepEqual((modalMeta.nextCall as Record<string, unknown>).args, {
      tabId: 'tab-9',
      actions: [{ type: 'dismissModals' }],
    });

    const stickyHeader = new FakeElement({
      tag: 'header',
      id: 'top-bar',
      className: 'sticky-nav',
      textContent: 'Store Navigation',
    });
    const stickyRes = await runIsolatedScriptInMockDom(modalScript, {
      elementsBySelector: { '#submit-order': targetBtn },
      elementsFromPoint: [stickyHeader, targetBtn],
    });
    assert.equal(stickyRes.ok, false);
    assert.equal(stickyRes.code, 'TARGET_OBSCURED');
    const stickyMeta = stickyRes.metadata as Record<string, unknown>;
    assert.equal((stickyMeta.occludedBy as Record<string, unknown>).isModalLike, false);
    assert.equal((stickyMeta.nextCall as Record<string, unknown>).tool, 'anti.agent.cursor.scroll');
    assert.deepEqual((stickyMeta.nextCall as Record<string, unknown>).args, { tabId: 'tab-9', deltaY: -240 });
  });

  it('emits structured nextCall on REF_NOT_FOUND and ELEMENT_NOT_ACTIONABLE (readonly)', async () => {
    const missingScript = buildIsolatedExecutorScript({
      action: 'click',
      selector: '#does-not-exist',
      tabId: 'tab-7',
      actionTimeoutMs: 200,
      nonce: TEST_NONCE,
      documentUrl: TEST_URL,
    });
    const missingRes = await runIsolatedScriptInMockDom(missingScript, { elementsBySelector: {} });
    assert.equal(missingRes.ok, false);
    assert.equal(missingRes.code, 'REF_NOT_FOUND');
    const missingMeta = missingRes.metadata as Record<string, unknown>;
    assert.equal(missingMeta.actionTimeoutMs, 200);
    assert.deepEqual((missingMeta.nextCall as Record<string, unknown>).tool, 'anti.inspect.snapshot');
    assert.deepEqual((missingMeta.nextCall as Record<string, unknown>).args, { tabId: 'tab-7', diff: true, compact: true });

    const readonlyInput = new FakeElement({ tag: 'input', id: 'order-code', type: 'text', readOnly: true });
    const readonlyScript = buildIsolatedExecutorScript({
      action: 'type',
      selector: '#order-code',
      text: 'ABC',
      tabId: 'tab-7',
      actionTimeoutMs: 200,
      nonce: TEST_NONCE,
      documentUrl: TEST_URL,
    });
    const roRes = await runIsolatedScriptInMockDom(readonlyScript, {
      elementsBySelector: { '#order-code': readonlyInput },
    });
    assert.equal(roRes.ok, false);
    assert.equal(roRes.code, 'ELEMENT_NOT_ACTIONABLE');
    const roMeta = roRes.metadata as Record<string, unknown>;
    assert.equal(roMeta.reason, 'readonly');
    assert.equal((roMeta.nextCall as Record<string, unknown>).tool, 'anti.inspect.snapshot');
  });
});

describe('executeActionSequence R4 upgrades (setControl, waitCondition, scoped snapshot)', () => {
  it('executes setControl for direct <select> value, <input> value, password redaction, and checkbox state', async () => {
    const shippingSelect = new FakeElement({
      tag: 'select',
      id: 'shipping-method',
      value: 'standard',
      options: [
        { value: 'standard', textContent: 'Standard Shipping', selected: true },
        { value: 'express', textContent: 'Express Delivery', selected: false },
      ],
    });
    const passwordInput = new FakeElement({
      tag: 'input',
      id: 'acct-pass',
      type: 'password',
      value: '',
    });
    let checkboxChecked = false;

    const { host } = createHostHarness({
      onIsolatedScript: async (script) => {
        if (script.includes('setControl target not found')) {
          return await runIsolatedScriptInMockDom(script, {
            elementsBySelector: {
              '#shipping-method': shippingSelect,
              '#acct-pass': passwordInput,
            },
          });
        }
        if (script.includes('"controlState":true')) {
          return {
            ok: true,
            executed: false,
            metadata: { controlState: { checked: checkboxChecked, kind: 'checkbox', source: 'checked', tag: 'input', disabled: false } },
          };
        }
        // Trusted click focus probe for checkbox
        checkboxChecked = true;
        return { ok: true, executed: true, rect: { x: 10, y: 10, width: 20, height: 20, centerX: 20, centerY: 20 } };
      },
    });

    const res = await host.executeActionSequence({
      tabId: 'tab-1',
      actions: [
        { type: 'setControl', selector: '#shipping-method', value: 'express', settleMs: 0 },
        { type: 'setControl', selector: '#acct-pass', value: 's3cr3t-pass!', settleMs: 0 },
        { type: 'setControl', selector: '#agree-terms', checked: 'on', trusted: false, settleMs: 0 },
      ],
    });
    assert.equal(res.success, true);
    assert.equal(res.completedSteps, 3);
    assert.equal(shippingSelect.value, 'express');
    assert.deepEqual(shippingSelect.events, ['input', 'change']);
    assert.equal(passwordInput.value, 's3cr3t-pass!');
    assert.equal(JSON.stringify(res).includes('s3cr3t-pass!'), false, 'password value must never leak in sequence result');
    assert.equal((res.results[1]!.data as Record<string, unknown>).redacted, true);
    assert.equal((res.results[2]!.data as Record<string, unknown>).applied, true);
  });

  it('executes waitCondition for selector, urlIncludes, textIncludes, and times out cleanly when unmet', async () => {
    let selectorPollCount = 0;
    const { host, setUrl, setGen } = createHostHarness({
      initialUrl: 'https://shop.example/cart',
      onIsolatedScript: async (script) => {
        if (script.includes('selectorOk')) {
          selectorPollCount += 1;
          const badge = selectorPollCount >= 2 ? new FakeElement({ tag: 'div', id: 'order-confirmed', textContent: 'Order Confirmed!' }) : null;
          return await runIsolatedScriptInMockDom(script, {
            elementsBySelector: { '#order-confirmed': badge },
            bodyText: selectorPollCount >= 2 ? 'Thank you — Order Confirmed!' : 'Loading...',
          });
        }
        return { ok: true, executed: true };
      },
    });

    // Simulate async URL update after 60ms so waitCondition({ urlIncludes }) catches it
    setTimeout(() => {
      setUrl('https://shop.example/thank-you');
      setGen(2);
    }, 60);

    const okRes = await host.executeActionSequence({
      tabId: 'tab-1',
      actions: [
        { type: 'waitCondition', urlIncludes: '/thank-you', selector: '#order-confirmed', textIncludes: 'Order Confirmed', timeoutMs: 2000 },
        // Subsequent click should NOT trigger navigatedEarly because waitCondition advanced sequence baseline
        { type: 'click', selector: '#download-receipt', trusted: false, settleMs: 0 },
      ],
    });
    assert.equal(okRes.success, true);
    assert.equal(okRes.navigatedEarly, undefined);
    assert.equal(okRes.completedSteps, 2);
    assert.equal((okRes.results[0]!.data as Record<string, unknown>).matched, true);

    // Timeout case (short 120ms budget)
    const timeoutHarness = createHostHarness({
      onIsolatedScript: async (script) => {
        if (script.includes('selectorOk')) {
          return { selectorOk: false, textOk: true };
        }
        return { ok: true, executed: true };
      },
    });
    const failRes = await timeoutHarness.host.executeActionSequence({
      tabId: 'tab-1',
      actions: [{ type: 'waitCondition', selector: '#never-appears', timeoutMs: 120 }],
    });
    assert.equal(failRes.success, false);
    assert.equal(failRes.failedStepIndex, 0);
    assert.equal((failRes.results[0]!.data as Record<string, unknown>).timedOut, true);
    assert.match(failRes.reason || '', /waitCondition timed out/);
  });

  it('supports compact, diff, maxItems, and viewportOnly options on sequence snapshot steps', async () => {
    let callCount = 0;
    const { host } = createHostHarness({
      onIsolatedScript: async (script) => {
        callCount += 1;
        // Extract nonce from collector script
        const nonceMatch = /nonce:\s*"([0-9a-f-]+)"/i.exec(script) || /"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/i.exec(script);
        const nonce = nonceMatch?.[1] ?? TEST_NONCE;
        const descriptors = Array.from({ length: 12 }, (_, idx) => ({
          path: [{ kind: 'dom', index: idx, tag: 'button' }],
          fingerprint: { tag: 'button', id: `card-btn-${idx}` },
          rect: { x: 10, y: 10 + idx * 40, width: 100, height: 32, centerX: 60, centerY: 26 + idx * 40 },
          label: 'Add to cart',
          role: 'button',
          id: `card-btn-${idx}`,
          metadata: { sectionId: 'product-grid' },
        }));
        if (callCount >= 2) {
          descriptors.push({
            path: [{ kind: 'dom', index: 12, tag: 'button' }],
            fingerprint: { tag: 'button', id: 'checkout-btn' },
            rect: { x: 10, y: 500, width: 120, height: 40, centerX: 70, centerY: 520 },
            label: 'Proceed to Checkout',
            role: 'button',
            id: 'checkout-btn',
            metadata: { sectionId: 'cart-footer' },
          });
        }
        return { ok: true, nonce, documentUrl: TEST_URL, descriptors };
      },
    });

    const compactRes = await host.executeActionSequence({
      tabId: 'tab-1',
      actions: [{ type: 'snapshot', compact: true, viewportOnly: true, maxItems: 6 }],
    });
    assert.equal(compactRes.success, true);
    assert.ok(compactRes.finalSnapshot && compactRes.finalSnapshot.includes('# section "product-grid"'), 'compact section header emitted');
    assert.equal((compactRes.results[0]!.data as Record<string, unknown>).compact, true);
    assert.equal((compactRes.results[0]!.data as Record<string, unknown>).viewportOnly, true);

    const diffRes = await host.executeActionSequence({
      tabId: 'tab-1',
      actions: [{ type: 'snapshot', diff: true, compact: true }],
    });
    assert.equal(diffRes.success, true);
    assert.ok(diffRes.finalSnapshot && diffRes.finalSnapshot.includes('[diff: +1 ~0 -0, =12 unchanged]'), 'diff snapshot emitted relative to previous');
    assert.ok(diffRes.finalSnapshot!.includes('Proceed to Checkout'), 'newly added button appears in diff');
  });
});

describe('sequence-fence parity and collector security invariant', () => {
  it('registers setControl and waitCondition in SEQUENCE_STEP_TYPES and fences only @eN refs', async () => {
    assert.ok(SEQUENCE_STEP_TYPES.includes('setControl'));
    assert.ok(SEQUENCE_STEP_TYPES.includes('waitCondition'));
    assert.equal(sequenceDependsOnPriorDocument([{ type: 'setControl', selector: '#agree', state: true }]), false);
    assert.equal(sequenceDependsOnPriorDocument([{ type: 'setControl', ref: '@e3', state: true }]), true);
    assert.equal(sequenceDependsOnPriorDocument([{ type: 'waitCondition', selector: '#done', urlIncludes: '/ok' }]), false);
    assert.equal(sequenceDependsOnPriorDocument([{ type: 'waitCondition', ref: '@e4' }]), true);

    const executed: Array<Record<string, unknown>> = [];
    const host = {
      hasTab: (id: string) => id === 'tab-1',
      getTabList: () => [{ id: 'tab-1', url: TEST_URL }],
      isTabAllowed: () => true,
      getDocumentGeneration: () => 1,
      executeActionSequence: async (params: Record<string, unknown>) => {
        executed.push(params);
        return { success: true };
      },
    } as unknown as BrowserHostPort;
    const port = new BrowserControlPort(host);
    const target: BrowserTarget = {
      projectId: 'p1',
      workspaceId: 'w1',
      runtimeId: 'r1',
      tabId: 'tab-1',
      browserEpoch: 1,
      documentGeneration: 1,
    };
    const res = await port.sequence(
      {
        actions: [
          { type: 'setControl', selector: '#shipping', value: 'express' },
          { type: 'waitCondition', urlIncludes: '/done', timeoutMs: 2500 },
          { type: 'snapshot', compact: true, diff: true },
        ],
      },
      target
    ) as Record<string, unknown>;
    assert.equal(res.success, true);
    assert.equal(executed.length, 1);
  });

  it('preserves default collector security invariant (no .value access emitted)', () => {
    const script = buildIsolatedCollectorScript(TEST_NONCE, TEST_URL, undefined, false);
    assert.doesNotMatch(script, /\.value\b/);
    assert.doesNotMatch(script, /\bvalueAsNumber\b|\.defaultValue\b/);
  });
});

describe('background interaction optimization — hidden fast path, CDP batching, and sequence surface hold', () => {
  it('hidden-surface synthetic type skips renderer setTimeout(16)/(50) clamp and still verifies readBack and catches microtask reverts', async () => {
    const input = new FakeElement({ tag: 'input', id: 'q', value: '' });
    const reverting = new FakeElement({ tag: 'input', id: 'rev', value: '' });
    const origDispatch = reverting.dispatchEvent.bind(reverting);
    reverting.dispatchEvent = (ev: { type?: string }) => {
      const ok = origDispatch(ev);
      if (ev?.type === 'input') {
        queueMicrotask(() => { reverting.value = 'reverted-bg'; });
      }
      return ok;
    };

    const runHidden = async (selector: string, el: FakeElement, text: string) => {
      const script = buildIsolatedExecutorScript({
        action: 'type',
        selector,
        text,
        clear: true,
        nonce: TEST_NONCE,
        documentUrl: TEST_URL,
      });
      const timerCalls: number[] = [];
      const doc = {
        visibilityState: 'hidden',
        documentElement: { clientWidth: 1280, clientHeight: 800, textContent: '' },
        body: { innerText: '', textContent: '' },
        activeElement: el,
        querySelector: (s: string) => (s === selector ? el : null),
        querySelectorAll: (s: string) => (s === selector ? [el] : []),
        getElementById: () => null,
        elementsFromPoint: () => [el],
        elementFromPoint: () => el,
        dispatchEvent: () => true,
      };
      const win = {
        location: { href: TEST_URL },
        innerWidth: 1280,
        innerHeight: 800,
        getComputedStyle: (node: FakeElement) => node.style,
        dispatchEvent: () => true,
      };
      const FakeEvent = class { type: string; constructor(type: string) { this.type = type; } };
      const trackingSetTimeout = (fn: () => void, ms?: number) => {
        timerCalls.push(Number(ms ?? 0));
        return setTimeout(fn, ms);
      };
      const fn = new Function('window', 'document', 'Element', 'Event', 'setTimeout', `return (${script});`);
      const res = (await fn(win, doc, FakeElement, FakeEvent, trackingSetTimeout)) as Record<string, unknown>;
      return { res, timerCalls };
    };

    const okRun = await runHidden('#q', input, 'hello-bg');
    assert.equal(okRun.res.ok, true);
    assert.equal(okRun.res.verified, true);
    assert.equal(okRun.res.readBack, 'hello-bg');
    assert.deepEqual(okRun.timerCalls, [], 'hidden-surface type must invoke 0 renderer setTimeout calls');

    const revRun = await runHidden('#rev', reverting, 'attempt');
    assert.equal(revRun.res.ok, true);
    assert.equal(revRun.res.verified, false);
    assert.equal(revRun.res.readBack, 'reverted-bg');
    assert.deepEqual(revRun.timerCalls, [], 'hidden-surface revert detection must invoke 0 renderer setTimeout calls');
  });

  it('pipelines mouseMoved + mousePressed via sendCdpCommandBatch and holds withPaintingSurface once for a background sequence', async () => {
    const batches: Array<Array<string>> = [];
    const surfaceCalls: Array<{ tabId: string; lingerMs?: number }> = [];
    const registry = new SemanticRefRegistry();
    const wc = {
      id: 99,
      isDestroyed: () => false,
      isLoading: () => false,
      getURL: () => TEST_URL,
      executeJavaScript: async () => undefined,
      debugger: { isAttached: () => true, attach: () => {} },
      mainFrame: {
        executeJavaScriptInIsolatedWorld: async (_world: number, scripts: Array<{ code: string }>) => {
          const code = scripts[0]?.code ?? '';
          if (code.includes('__antifanClickProbe')) return code.includes('addEventListener') ? true : 1;
          return { ok: true, executed: true, rect: { x: 10, y: 10, width: 100, height: 30, centerX: 60, centerY: 25 }, verified: true, readBack: 'ok' };
        },
      },
    } as unknown as Electron.WebContents;

    const tabRecord = { state: { id: 'tab-bg', url: TEST_URL } };
    const host = new TabAutomationHost({
      getTabWebContents: () => wc,
      getTabRecord: () => tabRecord,
      getAutomationTabId: () => 'tab-bg',
      getActiveTabId: () => 'tab-fg',
      getBrowserEpoch: () => 1,
      getSemanticDocumentGeneration: () => 1,
      semanticRefRegistry: registry,
      runTargetOperation: async (_tab: unknown, _pane: unknown, op: () => Promise<unknown>) => op(),
      withPaintingSurface: async (tabId: string, _pane: unknown, op: () => Promise<unknown>, opts?: { lingerMs?: number }) => {
        surfaceCalls.push({ tabId, lingerMs: opts?.lingerMs });
        return op();
      },
      broadcastState: () => {},
      syncFrameBackdrop: () => {},
      getAllTabs: () => [][Symbol.iterator](),
      tabDevToolsHost: {
        sendCdpCommand: async () => ({}),
        sendCdpCommandBatch: async (_wc: unknown, cmds: Array<{ method: string; params?: Record<string, unknown> }>) => {
          batches.push(cmds.map((c) => `${c.method}:${String(c.params?.type ?? '')}`));
          return cmds.map(() => ({}));
        },
      },
    } as unknown as ConstructorParameters<typeof TabAutomationHost>[0]);

    const seq = await host.executeActionSequence({
      tabId: 'tab-bg',
      actions: [
        { type: 'click', selector: '#btn', trusted: true, settleMs: 0 },
        { type: 'type', selector: '#q', text: 'ok', clear: true, settleMs: 0 },
      ],
    });
    assert.equal(seq.success, true);
    assert.equal(seq.completedSteps, 2);
    assert.deepEqual(batches, [['Input.dispatchMouseEvent:mouseMoved', 'Input.dispatchMouseEvent:mousePressed']]);
    assert.ok(surfaceCalls.every((c) => typeof c.lingerMs === 'number' && c.lingerMs > 0), 'background input surface holds pass lingerMs');
    // Outer sequence hold + inner click hold + inner type hold (all ref-counted on the same lingering surface)
    assert.equal(surfaceCalls.length, 3);
  });
});

describe('Trusted click CDP batch stage safety (no double-input / pre-press dialog guard)', () => {
  function createClickBatchHarness(
    sendCommandImpl: (
      method: string,
      params: Record<string, unknown>,
      helpers: { devTools: TabDevToolsHost; wcId: number }
    ) => Promise<unknown>,
    options: { wcId?: number; useOpaqueBatchMock?: (cmds: Array<{ method: string; params?: Record<string, unknown> }>) => Promise<unknown[]> } = {}
  ) {
    const wcId = options.wcId ?? 410;
    const sent: Array<{ method: string; params: Record<string, unknown> }> = [];
    let syntheticClickCalls = 0;
    const dbgEmitter = new EventEmitter();
    const wcEmitter = new EventEmitter();

    let devToolsRef!: TabDevToolsHost;
    const wc = Object.assign(wcEmitter, {
      id: wcId,
      isDestroyed: () => false,
      isLoading: () => false,
      getURL: () => TEST_URL,
      executeJavaScript: async () => undefined,
      debugger: Object.assign(dbgEmitter, {
        isAttached: () => true,
        attach: () => {},
        detach: () => {},
        sendCommand: (method: string, params: Record<string, unknown> = {}) => {
          sent.push({ method, params });
          return sendCommandImpl(method, params, { devTools: devToolsRef, wcId });
        },
      }),
      mainFrame: {
        executeJavaScriptInIsolatedWorld: async (_world: number, scripts: Array<{ code: string }>) => {
          const code = scripts[0]?.code ?? '';
          if (code.includes('__antifanClickProbe')) {
            return code.includes('addEventListener') ? true : 1;
          }
          if (code.includes('"action":"click"')) {
            syntheticClickCalls += 1;
            return { ok: true, executed: true, tier: 'isolated_synthetic' };
          }
          return {
            ok: true,
            executed: true,
            rect: { x: 20, y: 30, width: 100, height: 32, centerX: 70, centerY: 46 },
          };
        },
      },
    }) as unknown as Electron.WebContents;

    const tabRecord = { state: { id: 'tab-click-safe', url: TEST_URL } };
    const devTools = new TabDevToolsHost({
      getActiveTabId: () => 'tab-click-safe',
      getTabWebContents: () => wc,
      getTabRecord: () => tabRecord,
      getTabs: () => new Map([['tab-click-safe', tabRecord]]),
      getAllTabs: () => [][Symbol.iterator](),
      broadcastState: () => {},
      syncFrameBackdrop: () => {},
      cdpDrainSelfCleanMs: 5000,
    } as unknown as TabDevToolsContext);
    devToolsRef = devTools;

    const tabDevToolsHost = options.useOpaqueBatchMock
      ? {
          jsDialogs: devTools.jsDialogs,
          sendCdpCommand: (target: Electron.WebContents, method: string, params?: Record<string, unknown>, timeoutMs?: number) =>
            devTools.sendCdpCommand(target, method, params, timeoutMs),
          sendCdpCommandBatch: (_target: Electron.WebContents, cmds: Array<{ method: string; params?: Record<string, unknown> }>) =>
            options.useOpaqueBatchMock!(cmds),
        }
      : devTools;

    const host = new TabAutomationHost({
      getTabWebContents: () => wc,
      getTabRecord: () => tabRecord,
      getAutomationTabId: () => 'tab-click-safe',
      getActiveTabId: () => 'tab-click-safe',
      getBrowserEpoch: () => 1,
      getSemanticDocumentGeneration: () => 1,
      semanticRefRegistry: new SemanticRefRegistry(),
      runTargetOperation: async (_tab: unknown, _pane: unknown, op: () => Promise<unknown>) => op(),
      broadcastState: () => {},
      syncFrameBackdrop: () => {},
      getAllTabs: () => [][Symbol.iterator](),
      tabDevToolsHost,
    } as unknown as ConstructorParameters<typeof TabAutomationHost>[0]);

    const mouseTypes = () =>
      sent.filter((c) => c.method === 'Input.dispatchMouseEvent').map((c) => String(c.params.type ?? ''));

    return {
      host,
      devTools,
      wc,
      wcId,
      sent,
      mouseTypes,
      syntheticClicks: () => syntheticClickCalls,
      dispose: () => devTools.dispose(),
    };
  }

  it('never falls back to synthetic click or second press when mousePressed rejects asynchronously in a batch, and attempts bounded mouseReleased cleanup', async () => {
    const h = createClickBatchHarness((method, params) => {
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') {
        return Promise.reject(new Error('Target closed during mousePressed'));
      }
      return Promise.resolve({});
    });
    try {
      const res = await h.host.dispatchAgentAction('click', { selector: '#pay', trusted: true });
      assert.equal(res.success, false);
      assert.equal(h.syntheticClicks(), 0, 'must never fall back to synthetic click after mousePressed was enqueued');
      assert.deepEqual(h.mouseTypes(), ['mouseMoved', 'mousePressed', 'mouseReleased']);
      assert.match(res.reason ?? '', /mousePressed/);
    } finally {
      h.dispose();
    }
  });

  it('never falls back to synthetic click when mousePressed throws synchronously after mouseMoved (partially synchronous rejection)', async () => {
    const h = createClickBatchHarness((method, params) => {
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') {
        throw new Error('Sync debugger failure on mousePressed');
      }
      return Promise.resolve({});
    });
    try {
      const res = await h.host.dispatchAgentAction('click', { selector: '#pay', trusted: true });
      assert.equal(res.success, false);
      assert.equal(h.syntheticClicks(), 0, 'partially synchronous press rejection must never trigger synthetic fallback');
      assert.deepEqual(h.mouseTypes(), ['mouseMoved', 'mousePressed', 'mouseReleased']);
    } finally {
      h.dispose();
    }
  });

  it('never falls back to synthetic click when pipelined [mouseMoved, mousePressed] batch times out after enqueue', async () => {
    const h = createClickBatchHarness((method, params) => {
      if (method === 'Input.dispatchMouseEvent' && (params.type === 'mouseMoved' || params.type === 'mousePressed')) {
        return new Promise(() => {}); // stall until batch timeout
      }
      return Promise.resolve({});
    });
    const origBatch = h.devTools.sendCdpCommandBatch.bind(h.devTools);
    h.devTools.sendCdpCommandBatch = (wc, cmds, _timeoutMs, opts) => origBatch(wc, cmds, 30, opts);
    try {
      const res = await h.host.dispatchAgentAction('click', { selector: '#pay', trusted: true });
      assert.equal(res.success, false);
      assert.equal(h.syntheticClicks(), 0, 'timed-out batch after mousePressed enqueue must never double-click via synthetic fallback');
      assert.equal(h.mouseTypes().filter((t) => t === 'mousePressed').length, 1, 'exactly one mousePressed was attempted');
    } finally {
      h.dispose();
    }
  });

  it('distinguishes pre-enqueue failures (mouseMoved throws before mousePressed is ever sent): allows clean single synthetic fallback with zero stray mouseReleased', async () => {
    const h = createClickBatchHarness((method, params) => {
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseMoved') {
        throw new Error('Debugger error before mousePressed');
      }
      return Promise.resolve({});
    });
    try {
      const res = await h.host.dispatchAgentAction('click', { selector: '#pay', trusted: true });
      assert.equal(res.success, true, 'pre-press failure cleanly falls back to a single synthetic click');
      assert.equal(h.syntheticClicks(), 1);
      assert.deepEqual(h.mouseTypes(), ['mouseMoved']);
    } finally {
      h.dispose();
    }
  });

  it('does NOT claim successful press for a pre-enqueue JS dialog and sends no mousePressed or synthetic click', async () => {
    const h = createClickBatchHarness(() => Promise.resolve({}));
    h.devTools.jsDialogs.handleCdpMessage(h.wcId, 'Page.javascriptDialogOpening', {
      type: 'alert',
      message: 'Already open',
      url: TEST_URL,
    });
    try {
      const res = await h.host.dispatchAgentAction('click', { selector: '#pay', trusted: true });
      assert.equal(res.success, false, 'pre-press dialog must never report click success');
      assert.equal(h.syntheticClicks(), 0);
      assert.deepEqual(h.mouseTypes(), []);
      assert.ok((res.data as Record<string, unknown> | undefined)?.dialog, 'dialog metadata preserved');
    } finally {
      h.dispose();
    }
  });

  it('does NOT claim successful press when a JS dialog interrupts the batch while mouseMoved has not yet resolved', async () => {
    const h = createClickBatchHarness((method, params, { devTools, wcId }) => {
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseMoved') {
        queueMicrotask(() => {
          devTools.jsDialogs.handleCdpMessage(wcId, 'Page.javascriptDialogOpening', {
            type: 'alert',
            message: 'Opened on hover/move',
            url: TEST_URL,
          });
        });
        return new Promise(() => {}); // frozen by dialog before mouseMoved settles
      }
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') {
        return new Promise(() => {});
      }
      return Promise.resolve({});
    });
    try {
      const res = await h.host.dispatchAgentAction('click', { selector: '#pay', trusted: true });
      assert.equal(res.success, false, 'dialog opened before mouseMoved settled must not claim press success');
      assert.equal(h.syntheticClicks(), 0, 'must not fall back while dialog is open');
      assert.ok((res.data as Record<string, unknown> | undefined)?.dialog);
    } finally {
      h.dispose();
    }
  });

  it('preserves release-triggered JS dialog success (confirm() inside click handler)', async () => {
    const h = createClickBatchHarness((method, params, { devTools, wcId }) => {
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') {
        queueMicrotask(() => {
          devTools.jsDialogs.handleCdpMessage(wcId, 'Page.javascriptDialogOpening', {
            type: 'confirm',
            message: 'Confirm delete?',
            url: TEST_URL,
          });
        });
        return new Promise(() => {}); // frozen by confirm() on mouseReleased
      }
      return Promise.resolve({});
    });
    try {
      const res = await h.host.dispatchAgentAction('click', { selector: '#delete', trusted: true });
      assert.equal(res.success, true, 'release-triggered dialog must still succeed');
      assert.equal(h.syntheticClicks(), 0);
      assert.deepEqual(h.mouseTypes(), ['mouseMoved', 'mousePressed', 'mouseReleased']);
      assert.equal(((res.data as Record<string, unknown>)?.dialog as Record<string, unknown>)?.type, 'confirm');
    } finally {
      h.dispose();
    }
  });

  it('fails closed (no synthetic double-click + bounded mouseReleased cleanup) if an opaque sendCdpCommandBatch mock rejects without progress callbacks', async () => {
    const h = createClickBatchHarness(() => Promise.resolve({}), {
      useOpaqueBatchMock: async () => {
        throw new Error('Opaque batch transport failure');
      },
    });
    try {
      const res = await h.host.dispatchAgentAction('click', { selector: '#pay', trusted: true });
      assert.equal(res.success, false);
      assert.equal(h.syntheticClicks(), 0, 'opaque batch failure must never fall back to synthetic click');
      assert.deepEqual(h.mouseTypes(), ['mouseReleased']);
    } finally {
      h.dispose();
    }
  });

  it('distinguishes pre-enqueue queue-wait timeout (before mouseMoved/mousePressed are sent): zero mousePressed and zero stray mouseReleased', async () => {
    let releaseBlocker!: () => void;
    let blockerPromise: Promise<unknown> | undefined;
    const h = createClickBatchHarness((method) => {
      if (method === 'Runtime.evaluate') {
        return new Promise((resolve) => {
          releaseBlocker = () => resolve({});
        });
      }
      return Promise.resolve({});
    });
    const origBatch = h.devTools.sendCdpCommandBatch.bind(h.devTools);
    h.devTools.sendCdpCommandBatch = (wc, cmds, _timeoutMs, opts) => {
      // Hold the FIFO queue with a slow non-mouse command right before the batch enqueues,
      // so sendCdpCommandBatch times out while waiting in queue (before mouseMoved/mousePressed).
      blockerPromise = h.devTools.sendCdpCommand(wc, 'Runtime.evaluate', { expression: '1' }, 5000);
      return origBatch(wc, cmds, 30, opts);
    };
    try {
      const res = await h.host.dispatchAgentAction('click', { selector: '#pay', trusted: true });
      assert.equal(h.mouseTypes().length, 0, 'pre-enqueue queue timeout must send zero mouse events (no mousePressed, no stray mouseReleased)');
      assert.equal(res.success, true, 'clean pre-enqueue failure may fall back once to synthetic click without double-input');
      assert.equal(h.syntheticClicks(), 1);
    } finally {
      releaseBlocker?.();
      await blockerPromise?.catch(() => {});
      h.dispose();
    }
  });
});
