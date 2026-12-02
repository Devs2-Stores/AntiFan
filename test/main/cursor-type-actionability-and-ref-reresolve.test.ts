import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
// @ts-ignore jsdom ships no type declarations (same as input-network-host.test.ts)
import { JSDOM } from 'jsdom';
import {
  buildIsolatedCollectorScript,
  buildIsolatedExecutorScript,
  type IsolatedExecutorRequest,
} from '../../src/main/browser/semantic-ref-executor';
import { SemanticRefRegistry } from '../../src/main/browser/semantic-ref-registry';
import { TabAutomationHost } from '../../src/main/browser/tab-automation-host';
import { BrowserControlPort, type BrowserHostPort } from '../../src/main/tools/browser-control-port';
import { CapabilityError, type BrowserTarget } from '../../src/shared/control-plane-contracts';
import type { RawElementDescriptor } from '../../src/main/browser/semantic-ref-types';

const PAGE_URL = 'https://shop.example.com/checkout';
const NONCE = 'a1b2c3d4-e5f6-7a8b-9c0d-1e2f3a4b5c6d';

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

function createDomPage(
  html: string,
  boxes: Record<string, Box> = {},
  options: { innerWidth?: number; innerHeight?: number; elementsAtPoint?: (x: number, y: number, doc: Document) => Element[] } = {}
) {
  const dom = new JSDOM(html, { url: PAGE_URL, runScripts: 'outside-only', pretendToBeVisual: true });
  const win = dom.window as any;
  const doc = win.document as Document;
  if (typeof options.innerWidth === 'number') {
    Object.defineProperty(win, 'innerWidth', { value: options.innerWidth, configurable: true });
  }
  if (typeof options.innerHeight === 'number') {
    Object.defineProperty(win, 'innerHeight', { value: options.innerHeight, configurable: true });
  }
  win.Element.prototype.getBoundingClientRect = function (this: Element) {
    const custom = (this as any).__box as Box | undefined;
    const box = custom || (this.id && boxes[this.id]) || { x: 0, y: 0, width: 0, height: 0 };
    return {
      ...box,
      left: box.x,
      top: box.y,
      right: box.x + box.width,
      bottom: box.y + box.height,
      toJSON() {
        return this;
      },
    };
  };
  win.Element.prototype.getClientRects = function (this: Element) {
    const rect = this.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 ? [rect] : [];
  };
  win.Element.prototype.scrollIntoView = function (this: Element) {
    (this as any).__scrolledIntoView = true;
    const custom = (this as any).__box as Box | undefined;
    const box = custom || (this.id && boxes[this.id]);
    if (box && box.y > (win.innerHeight || 768)) {
      const shifted = { ...box, y: 120 };
      if (custom) (this as any).__box = shifted;
      else if (this.id) boxes[this.id] = shifted;
    }
  };
  const defaultHitStack = (x: number, y: number) =>
    Array.from(doc.querySelectorAll('[id]'))
      .filter((el) => {
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 && x >= rect.x && x <= rect.x + rect.width && y >= rect.y && y <= rect.y + rect.height;
      })
      .reverse();
  (doc as any).elementsFromPoint = (x: number, y: number) =>
    options.elementsAtPoint ? options.elementsAtPoint(x, y, doc) : defaultHitStack(x, y);
  (doc as any).elementFromPoint = (x: number, y: number) => (doc as any).elementsFromPoint(x, y)[0] ?? null;
  return { dom, win, doc };
}

function runScript(win: any, script: string): Promise<any> {
  return win.eval(script);
}

function typeReq(extra: Partial<IsolatedExecutorRequest>): IsolatedExecutorRequest {
  return {
    action: 'type',
    nonce: NONCE,
    documentUrl: PAGE_URL,
    ...extra,
  } as IsolatedExecutorRequest;
}

describe('cursor.type actionability — ELEMENT_NOT_ACTIONABLE false positives', () => {
  it('types into boolean contenteditable="", contenteditable="plaintext-only", and nested span inside contenteditable', async () => {
    const html = `
      <div id="ce-empty" contenteditable></div>
      <div id="ce-plain" contenteditable="plaintext-only"></div>
      <div id="ce-wrap" contenteditable="true"><span id="ce-inner">old</span></div>
    `;
    const boxes: Record<string, Box> = {
      'ce-empty': { x: 10, y: 10, width: 200, height: 32 },
      'ce-plain': { x: 10, y: 60, width: 200, height: 32 },
      'ce-wrap': { x: 10, y: 110, width: 200, height: 32 },
      'ce-inner': { x: 12, y: 112, width: 80, height: 20 },
    };
    const { win, doc } = createDomPage(html, boxes);

    // 1. Point-addressed typing on <div contenteditable> (boolean attribute === '')
    const res1 = await runScript(win, buildIsolatedExecutorScript(typeReq({ x: 50, y: 20, text: 'Hello CE', clear: true })));
    assert.equal(res1.ok, true, `boolean contenteditable should be actionable: ${JSON.stringify(res1)}`);
    assert.equal(res1.verified, true);
    assert.equal(doc.getElementById('ce-empty')!.textContent, 'Hello CE');

    // 2. Point-addressed typing on contenteditable="plaintext-only"
    const res2 = await runScript(win, buildIsolatedExecutorScript(typeReq({ x: 50, y: 70, text: 'Plain text', clear: true })));
    assert.equal(res2.ok, true, `plaintext-only contenteditable should be actionable: ${JSON.stringify(res2)}`);
    assert.equal(res2.verified, true);
    assert.equal(doc.getElementById('ce-plain')!.textContent, 'Plain text');

    // 3. Point-addressed typing hitting nested <span> inside contenteditable="true"
    const res3 = await runScript(win, buildIsolatedExecutorScript(typeReq({ x: 30, y: 120, text: 'Updated', clear: true })));
    assert.equal(res3.ok, true, `nested node inside contenteditable should resolve to editable host: ${JSON.stringify(res3)}`);
    assert.equal(res3.verified, true);
  });

  it('types into an input inside an open Shadow DOM by point (x, y) and by host/inner selector', async () => {
    const html = `<div id="shadow-host"></div>`;
    const boxes: Record<string, Box> = {
      'shadow-host': { x: 20, y: 20, width: 240, height: 40 },
    };
    const { win, doc } = createDomPage(html, boxes);
    const host = doc.getElementById('shadow-host')!;
    const shadow = host.attachShadow({ mode: 'open' });
    const label = doc.createElement('label');
    label.setAttribute('for', 'shadow-email');
    label.textContent = 'Email';
    (label as any).__box = { x: 20, y: 20, width: 240, height: 40 };
    const input = doc.createElement('input');
    input.id = 'shadow-email';
    input.type = 'email';
    (input as any).__box = { x: 20, y: 20, width: 240, height: 40 };
    shadow.appendChild(input);
    shadow.appendChild(label);
    // Simulate real browser: document.elementsFromPoint stops at shadow host; shadowRoot.elementsFromPoint returns inner nodes
    (shadow as any).elementsFromPoint = () => [label, input];
    (shadow as any).elementFromPoint = () => label;

    // 1. Point-addressed typing into shadow DOM input covered by its own shadow <label>
    const pointRes = await runScript(win, buildIsolatedExecutorScript(typeReq({ x: 60, y: 35, text: 'user@shadow.test', clear: true })));
    assert.equal(pointRes.ok, true, `shadow DOM input by point should succeed: ${JSON.stringify(pointRes)}`);
    assert.equal(input.value, 'user@shadow.test');

    // 2. Trusted focus pre-flight (forTyping: true) on inner shadow input covered by shadow <label for="shadow-email">
    const focusRes = await runScript(
      win,
      buildIsolatedExecutorScript({
        action: 'focus',
        selector: '#shadow-email',
        forTyping: true,
        nonce: NONCE,
        documentUrl: PAGE_URL,
      })
    );
    assert.equal(focusRes.ok, true, `shadow input focus(forTyping) with shadow label should succeed: ${JSON.stringify(focusRes)}`);

    // 3. Selector targeting the shadow host itself delegates to its unique inner editable input
    const hostRes = await runScript(win, buildIsolatedExecutorScript(typeReq({ selector: '#shadow-host', text: 'via-host@test', clear: true })));
    assert.equal(hostRes.ok, true, `shadow host wrapper should delegate typing to inner input: ${JSON.stringify(hostRes)}`);
    assert.equal(input.value, 'via-host@test');
  });

  it('types into an input covered by a sibling <label for> or floating placeholder overlay (both point and trusted focus)', async () => {
    const html = `
      <div id="field-wrap" class="input-group">
        <input id="customer-email" type="email" />
        <label id="email-label" for="customer-email">Your Email</label>
      </div>
      <div id="field-wrap-2" class="input-group">
        <input id="promo-code" type="text" />
        <span id="promo-placeholder" class="floating-placeholder">Enter promo</span>
      </div>
    `;
    const boxes: Record<string, Box> = {
      'field-wrap': { x: 10, y: 10, width: 220, height: 40 },
      'customer-email': { x: 10, y: 10, width: 220, height: 40 },
      'email-label': { x: 10, y: 10, width: 220, height: 40 },
      'field-wrap-2': { x: 10, y: 70, width: 220, height: 40 },
      'promo-code': { x: 10, y: 70, width: 220, height: 40 },
      'promo-placeholder': { x: 10, y: 70, width: 220, height: 40 },
    };
    const { win, doc } = createDomPage(html, boxes);

    // 1. Point-addressed typing hitting <label for="customer-email">
    const resLabel = await runScript(win, buildIsolatedExecutorScript(typeReq({ x: 50, y: 25, text: 'a@b.com', clear: true })));
    assert.equal(resLabel.ok, true, `label covering input at (x,y) should delegate to input: ${JSON.stringify(resLabel)}`);
    assert.equal((doc.getElementById('customer-email') as HTMLInputElement).value, 'a@b.com');

    // 2. Point-addressed typing hitting sibling floating placeholder span over input
    const resPlaceholder = await runScript(win, buildIsolatedExecutorScript(typeReq({ x: 50, y: 85, text: 'SAVE20', clear: true })));
    assert.equal(resPlaceholder.ok, true, `floating placeholder covering input at (x,y) should resolve to input: ${JSON.stringify(resPlaceholder)}`);
    assert.equal((doc.getElementById('promo-code') as HTMLInputElement).value, 'SAVE20');

    // 3. Trusted typing pre-flight (action: 'focus', forTyping: true) when floating placeholder covers input
    const resTrustedFocus = await runScript(
      win,
      buildIsolatedExecutorScript({
        action: 'focus',
        selector: '#promo-code',
        forTyping: true,
        nonce: NONCE,
        documentUrl: PAGE_URL,
      })
    );
    assert.equal(resTrustedFocus.ok, true, `focus(forTyping) covered by floating placeholder should not fail with TARGET_OBSCURED: ${JSON.stringify(resTrustedFocus)}`);

    // 4. Selector targeting <label for="customer-email"> directly delegates typing to the bound input
    const resLabelSelector = await runScript(win, buildIsolatedExecutorScript(typeReq({ selector: '#email-label', text: 'label@test.com', clear: true })));
    assert.equal(resLabelSelector.ok, true, `typing into <label for> selector should delegate to bound input: ${JSON.stringify(resLabelSelector)}`);
    assert.equal((doc.getElementById('customer-email') as HTMLInputElement).value, 'label@test.com');
  });

  it('scrolls an offscreen input into view before evaluating viewport/actionability for typing', async () => {
    const html = `<input id="below-fold" type="text" />`;
    const boxes: Record<string, Box> = {
      'below-fold': { x: 20, y: 1800, width: 200, height: 36 },
    };
    const { win, doc } = createDomPage(html, boxes, { innerWidth: 1024, innerHeight: 768 });
    const res = await runScript(
      win,
      buildIsolatedExecutorScript({
        action: 'focus',
        selector: '#below-fold',
        forTyping: true,
        nonce: NONCE,
        documentUrl: PAGE_URL,
      })
    );
    assert.equal(res.ok, true, `offscreen input should be scrolled into view and succeed: ${JSON.stringify(res)}`);
    assert.equal((doc.getElementById('below-fold') as any).__scrolledIntoView, true);
  });
});

describe('cursor.type actionability — specific reasons & next-step hints when truly non-actionable', () => {
  it('explains disabled with selector and next-step hint on point-addressed disabled input', async () => {
    const html = `<input id="locked-field" type="text" disabled />`;
    const boxes: Record<string, Box> = {
      'locked-field': { x: 20, y: 20, width: 200, height: 36 },
    };
    const { win } = createDomPage(html, boxes);
    const res = await runScript(win, buildIsolatedExecutorScript(typeReq({ x: 50, y: 30, text: 'nope' })));
    assert.equal(res.ok, false);
    assert.equal(res.code, 'ELEMENT_NOT_ACTIONABLE');
    assert.match(res.error, /disabled/i);
    assert.match(res.error, /input#locked-field/);
    assert.ok(res.metadata?.recovery, 'must include next-step recovery hint');
  });

  it('explains covered-by <selector> and next-step hint when a foreign modal blocks a point-addressed input', async () => {
    const html = `
      <input id="email" type="email" />
      <div id="paywall-modal" class="modal-backdrop" role="dialog" aria-modal="true">Please subscribe</div>
    `;
    const boxes: Record<string, Box> = {
      email: { x: 20, y: 20, width: 240, height: 40 },
      'paywall-modal': { x: 0, y: 0, width: 800, height: 600 },
    };
    const { win, doc } = createDomPage(html, boxes);
    const res = await runScript(win, buildIsolatedExecutorScript(typeReq({ x: 60, y: 35, text: 'should-not-type' })));
    assert.equal(res.ok, false, 'must refuse typing behind a foreign modal at (x, y)');
    assert.equal(res.code, 'ELEMENT_NOT_ACTIONABLE');
    assert.match(res.error, /covered-by\s+div#paywall-modal/i);
    assert.equal((doc.getElementById('email') as HTMLInputElement).value, '');
    assert.ok(res.metadata?.recovery, 'must include next-step recovery hint');
  });

  it('explains hidden/disabled reason when element becomes non-actionable during stabilization wait', async () => {
    const html = `<input id="vanishing-input" type="text" />`;
    const boxes: Record<string, Box> = {
      'vanishing-input': { x: 20, y: 20, width: 200, height: 36 },
    };
    const { win, doc } = createDomPage(html, boxes);
    const input = doc.getElementById('vanishing-input') as HTMLInputElement;
    // Trigger hiding right after the first rAF check so it fails the post-settle !isActionable gate
    let rafCount = 0;
    const origRaf = win.requestAnimationFrame.bind(win);
    win.requestAnimationFrame = (cb: Function) => {
      rafCount++;
      if (rafCount === 1) {
        input.style.display = 'none';
      }
      return origRaf(cb);
    };
    const res = await runScript(win, buildIsolatedExecutorScript(typeReq({ selector: '#vanishing-input', text: 'abc' })));
    assert.equal(res.ok, false);
    assert.equal(res.code, 'ELEMENT_NOT_ACTIONABLE');
    assert.match(res.error, /hidden/i);
    assert.match(res.error, /input#vanishing-input/);
    assert.ok(res.metadata?.recovery, 'must include next-step recovery hint');
  });

  it('explains readonly with selector and next-step hint when typing into a readonly input', async () => {
    const html = `<input id="order-code" type="text" readonly value="ORD-1" />`;
    const boxes: Record<string, Box> = {
      'order-code': { x: 20, y: 20, width: 200, height: 36 },
    };
    const { win } = createDomPage(html, boxes);
    const res = await runScript(win, buildIsolatedExecutorScript(typeReq({ selector: '#order-code', text: 'ORD-2' })));
    assert.equal(res.ok, false);
    assert.equal(res.code, 'ELEMENT_NOT_ACTIONABLE');
    assert.match(res.error, /readonly/i);
    assert.match(res.error, /input#order-code/);
    assert.ok(res.metadata?.recovery, 'must include next-step recovery hint');
  });
});

describe('cursor.type REF_NOT_FOUND — one-time fingerprint re-resolve & anti.inspect.snapshot hint', () => {
  it('re-resolves an old @eN ref once via fingerprint (name/role/id/label) when DOM shifted and classHint mutated', async () => {
    const html = `
      <form id="checkout-form">
        <div id="promo-banner" class="alert">Promo applied!</div>
        <input id="search-input" name="q" type="search" class="field is-focused" placeholder="Search products" />
      </form>
    `;
    const boxes: Record<string, Box> = {
      'checkout-form': { x: 0, y: 0, width: 400, height: 200 },
      'promo-banner': { x: 0, y: 0, width: 400, height: 40 },
      'search-input': { x: 10, y: 50, width: 300, height: 36 },
    };
    const { win, doc } = createDomPage(html, boxes);

    // Stale descriptor from before #promo-banner was inserted (old path pointed to index 0, old classHint was "field is-empty")
    const staleDescriptor: RawElementDescriptor = {
      path: [
        { kind: 'dom', index: 0, tag: 'html' },
        { kind: 'dom', index: 1, tag: 'body' },
        { kind: 'dom', index: 0, tag: 'form', id: 'checkout-form' },
        { kind: 'dom', index: 0, tag: 'input', id: 'search-input' },
      ],
      fingerprint: {
        tag: 'input',
        type: 'search',
        id: 'search-input',
        name: 'q',
        classHint: 'field is-empty',
      },
      rect: { x: 10, y: 10, width: 300, height: 36, centerX: 160, centerY: 28 },
      label: 'Search products',
      role: 'searchbox',
      type: 'search',
      id: 'search-input',
    };

    const res = await runScript(
      win,
      buildIsolatedExecutorScript(typeReq({ ref: '@e4', descriptor: staleDescriptor, text: 'sneakers', clear: true }))
    );
    assert.equal(res.ok, true, `stale ref with mutated classHint and shifted path should re-resolve once: ${JSON.stringify(res)}`);
    assert.equal((doc.getElementById('search-input') as HTMLInputElement).value, 'sneakers');
  });

  it('re-resolves via fingerprint (role + label / selector) even on a large page with >600 DOM nodes', async () => {
    const filler = Array.from({ length: 650 }, (_, i) => `<div class="spacer-${i}"><span>item ${i}</span></div>`).join('');
    const html = `
      <main>
        ${filler}
        <section id="late-form">
          <div class="inserted-notice">Notice</div>
          <input data-testid="coupon-field" type="text" aria-label="Coupon code" class="coupon-v2 active" />
        </section>
      </main>
    `;
    const { win, doc } = createDomPage(html);
    const coupon = doc.querySelector('input[data-testid="coupon-field"]') as HTMLInputElement;
    (coupon as any).__box = { x: 20, y: 20, width: 220, height: 36 };

    const staleDescriptor: RawElementDescriptor = {
      path: [
        { kind: 'dom', index: 0, tag: 'html' },
        { kind: 'dom', index: 1, tag: 'body' },
        { kind: 'dom', index: 0, tag: 'main' },
        { kind: 'dom', index: 999, tag: 'input' },
      ],
      fingerprint: {
        tag: 'input',
        type: 'text',
        classHint: 'coupon-v1',
        selector: 'input[data-testid="coupon-field"]',
      } as any,
      rect: { x: 20, y: 20, width: 220, height: 36, centerX: 130, centerY: 38 },
      label: 'Coupon code',
      role: 'textbox',
      type: 'text',
    };

    const res = await runScript(
      win,
      buildIsolatedExecutorScript(typeReq({ ref: '@e12', descriptor: staleDescriptor, text: 'VIP50', clear: true }))
    );
    assert.equal(res.ok, true, `stale ref past 600 DOM nodes should re-resolve via selector/role+label: ${JSON.stringify(res)}`);
    assert.equal(coupon.value, 'VIP50');
  });

  it('re-resolves via role + label alone (no id/name/selector) and fails closed with REF_AMBIGUOUS when multiple match', async () => {
    const html = `
      <form>
        <div class="notice">Updated</div>
        <input type="email" aria-label="Billing email" class="v2" />
      </form>
    `;
    const { win, doc } = createDomPage(html);
    const billing = doc.querySelector('input[aria-label="Billing email"]') as HTMLInputElement;
    (billing as any).__box = { x: 10, y: 10, width: 200, height: 32 };

    const roleLabelDesc: RawElementDescriptor = {
      path: [
        { kind: 'dom', index: 0, tag: 'html' },
        { kind: 'dom', index: 1, tag: 'body' },
        { kind: 'dom', index: 0, tag: 'form' },
        { kind: 'dom', index: 0, tag: 'input' },
      ],
      fingerprint: { tag: 'input', type: 'email', classHint: 'v1' },
      rect: { x: 10, y: 10, width: 200, height: 32, centerX: 110, centerY: 26 },
      label: 'Billing email',
      role: 'textbox',
      type: 'email',
    };

    const okRes = await runScript(
      win,
      buildIsolatedExecutorScript(typeReq({ ref: '@e21', descriptor: roleLabelDesc, text: 'bill@shop.test', clear: true }))
    );
    assert.equal(okRes.ok, true, `role+label re-resolve should succeed: ${JSON.stringify(okRes)}`);
    assert.equal(billing.value, 'bill@shop.test');

    // Now add a second identical Billing email input -> re-resolve must fail closed with REF_AMBIGUOUS
    const dup = doc.createElement('input');
    dup.type = 'email';
    dup.setAttribute('aria-label', 'Billing email');
    dup.className = 'v2';
    doc.querySelector('form')!.appendChild(dup);

    const ambRes = await runScript(
      win,
      buildIsolatedExecutorScript(typeReq({ ref: '@e21', descriptor: roleLabelDesc, text: 'ambiguous' }))
    );
    assert.equal(ambRes.ok, false);
    assert.equal(ambRes.code, 'REF_AMBIGUOUS');
    assert.match(ambRes.error, /anti\.inspect\.snapshot/);
  });

  it('collector records stable selector hints and collects contenteditable elements', async () => {
    const html = `
      <form>
        <input id="note-box" data-testid="note-input" name="note" type="text" placeholder="Order note" />
        <div id="rich-editor" contenteditable>Type message</div>
      </form>
    `;
    const boxes: Record<string, Box> = {
      'note-box': { x: 10, y: 10, width: 200, height: 30 },
      'rich-editor': { x: 10, y: 60, width: 200, height: 60 },
    };
    const { win } = createDomPage(html, boxes);
    const collected = await runScript(win, buildIsolatedCollectorScript(NONCE, PAGE_URL));
    assert.equal(collected.ok, true, JSON.stringify(collected));
    const noteDesc = collected.descriptors.find((d: any) => d.id === 'note-box');
    assert.ok(noteDesc, 'input must be collected');
    assert.ok(noteDesc.fingerprint.selector, 'collector should record a stable selector hint in fingerprint');
    const ceDesc = collected.descriptors.find((d: any) => d.id === 'rich-editor');
    assert.ok(ceDesc, 'boolean contenteditable div must be collected by snapshot');
  });

  it('returns REF_NOT_FOUND with anti.inspect.snapshot hint when removed element cannot be re-resolved', async () => {
    const html = `<form id="checkout-form"><button id="pay">Pay</button></form>`;
    const { win } = createDomPage(html);
    const goneDescriptor: RawElementDescriptor = {
      path: [
        { kind: 'dom', index: 0, tag: 'html' },
        { kind: 'dom', index: 1, tag: 'body' },
        { kind: 'dom', index: 0, tag: 'form', id: 'checkout-form' },
        { kind: 'dom', index: 1, tag: 'input', id: 'deleted-field' },
      ],
      fingerprint: {
        tag: 'input',
        type: 'text',
        id: 'deleted-field',
        name: 'deletedField',
      },
      rect: { x: 10, y: 10, width: 200, height: 36, centerX: 110, centerY: 28 },
      label: 'Deleted field',
      role: 'textbox',
      type: 'text',
      id: 'deleted-field',
    };

    const res = await runScript(
      win,
      buildIsolatedExecutorScript(typeReq({ ref: '@e7', descriptor: goneDescriptor, text: 'hello' }))
    );
    assert.equal(res.ok, false);
    assert.equal(res.code, 'REF_NOT_FOUND');
    assert.match(res.error, /@e7/);
    assert.match(res.error, /anti\.inspect\.snapshot/);
    assert.match(String(res.metadata?.recovery || ''), /anti\.inspect\.snapshot/);
  });

  it('SemanticRefRegistry and BrowserControlPort REF_NOT_FOUND errors suggest calling anti.inspect.snapshot', async () => {
    const registry = new SemanticRefRegistry();
    const target = {
      tabId: 'tab-1',
      paneId: 'desktop',
      browserEpoch: 1,
      documentGeneration: 1,
      documentUrl: PAGE_URL,
    };

    assert.throws(
      () => registry.resolveRef(target, '@e404'),
      (err: unknown) => {
        assert.ok(err instanceof CapabilityError);
        assert.equal(err.code, 'REF_NOT_FOUND');
        assert.match(err.message, /anti\.inspect\.snapshot/);
        assert.match(String(err.details?.recovery || ''), /anti\.inspect\.snapshot/);
        return true;
      }
    );

    // End-to-end through TabAutomationHost + BrowserControlPort
    const wc: any = {
      isDestroyed: () => false,
      getURL: () => PAGE_URL,
      executeJavaScript: async () => undefined,
      mainFrame: { executeJavaScriptInIsolatedWorld: async () => ({ ok: true, executed: true }) },
    };
    const automationHost = new TabAutomationHost({
      getTabWebContents: () => wc,
      getTabRecord: () => ({ state: { id: 'tab-1', url: PAGE_URL }, focusedPane: 'desktop' }),
      getAutomationTabId: () => 'tab-1',
      getActiveTabId: () => 'tab-1',
      getBrowserEpoch: () => 1,
      getSemanticDocumentGeneration: () => 1,
      semanticRefRegistry: registry,
      runTargetOperation: async (_t: unknown, _p: unknown, op: () => Promise<unknown>) => op(),
      broadcastState: () => {},
      syncFrameBackdrop: () => {},
      getAllTabs: () => [][Symbol.iterator](),
    } as any);

    const portHost = {
      hasTab: (id: string) => id === 'tab-1',
      getTabList: () => [{ id: 'tab-1', url: PAGE_URL }],
      getDocumentGeneration: () => 1,
      dispatchAgentAction: (action: any, params: any) => automationHost.dispatchAgentAction(action, params),
    } as unknown as BrowserHostPort;
    const port = new BrowserControlPort(portHost);
    const browserTarget: BrowserTarget = {
      projectId: 'p1',
      workspaceId: 'w1',
      runtimeId: 'r1',
      tabId: 'tab-1',
      browserEpoch: 1,
      documentGeneration: 1,
    };

    await assert.rejects(
      () => port.agentType({ ref: '@e404', text: 'hello' }, browserTarget),
      (err: unknown) => {
        assert.ok(err instanceof CapabilityError);
        assert.equal(err.code, 'REF_NOT_FOUND');
        assert.match(err.message, /anti\.inspect\.snapshot/);
        assert.match(String(err.details?.recovery || ''), /anti\.inspect\.snapshot/);
        return true;
      }
    );
  });
});
