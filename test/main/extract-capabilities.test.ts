import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as vm from 'node:vm';
import {
  BrowserTarget,
  CapabilityError,
  makeControlPlaneId,
  type CapabilityRequestContext,
} from '../../src/shared/control-plane-contracts';
import { CapabilityCatalogue } from '../../src/main/tools/capability-catalogue';
import { BrowserControlPort } from '../../src/main/tools/browser-control-port';
import { annotationsFromPolicy, needsExecuteTier } from '../../src/main/tools/capability-annotations';
import { assertRequiredArgs, checkRequiredArgs } from '../../src/main/tools/required-args';
import {
  buildExtractScript,
  EXTRACT_DEFAULT_MAX_BYTES,
  parseExtractParams,
  registerExtractCapabilities,
  truncateExtractResult,
  type ExtractResult,
} from '../../src/main/tools/extract-capabilities';

/**
 * Minimal deterministic DOM stub supporting nested trees, CSS selectors used by tests
 * (tag, .class, #id, [attr], [attr="val"], compound selectors, comma lists, descendant spaces),
 * innerText/textContent/innerHTML/value/href/src/getAttribute, and SyntaxError on invalid CSS.
 */
interface StubNodeInit {
  tag: string;
  id?: string;
  classes?: string[];
  attrs?: Record<string, string>;
  text?: string;
  innerText?: string;
  innerHTML?: string;
  value?: string;
  href?: string;
  src?: string;
  children?: StubElement[];
}

class StubElement {
  readonly tagName: string;
  readonly id: string;
  readonly classes: string[];
  readonly attrs: Record<string, string>;
  readonly textContent: string;
  readonly innerText?: string;
  readonly innerHTML: string;
  readonly value?: string;
  readonly href?: string;
  readonly src?: string;
  readonly children: StubElement[];

  constructor(init: StubNodeInit) {
    this.tagName = init.tag.toUpperCase();
    this.id = init.id ?? '';
    this.classes = init.classes ?? [];
    this.attrs = { ...(init.attrs ?? {}) };
    if (this.id && !('id' in this.attrs)) this.attrs.id = this.id;
    if (this.classes.length > 0 && !('class' in this.attrs)) this.attrs.class = this.classes.join(' ');
    this.children = init.children ?? [];
    this.textContent = init.text ?? this.children.map((c) => c.textContent).join(' ');
    if (init.innerText !== undefined) this.innerText = init.innerText;
    this.innerHTML = init.innerHTML ?? this.textContent;
    if (init.value !== undefined) this.value = init.value;
    if (init.href !== undefined) this.href = init.href;
    if (init.src !== undefined) this.src = init.src;
  }

  getAttribute(name: string): string | null {
    return Object.prototype.hasOwnProperty.call(this.attrs, name) ? (this.attrs[name] ?? null) : null;
  }

  matchesSimple(part: string): boolean {
    let rest = part.trim();
    if (!rest) return false;
    if (rest === '*') return true;
    const tagMatch = /^([a-zA-Z][a-zA-Z0-9-]*)/.exec(rest);
    if (tagMatch && tagMatch[1]) {
      if (this.tagName !== tagMatch[1].toUpperCase()) return false;
      rest = rest.slice(tagMatch[0].length);
    }
    while (rest.length > 0) {
      if (rest.startsWith('#')) {
        const m = /^#([a-zA-Z0-9_-]+)/.exec(rest);
        if (!m || !m[1]) throw new SyntaxError(`Invalid selector part: ${part}`);
        if (this.id !== m[1]) return false;
        rest = rest.slice(m[0].length);
      } else if (rest.startsWith('.')) {
        const m = /^\.([a-zA-Z0-9_-]+)/.exec(rest);
        if (!m || !m[1]) throw new SyntaxError(`Invalid selector part: ${part}`);
        if (!this.classes.includes(m[1])) return false;
        rest = rest.slice(m[0].length);
      } else if (rest.startsWith('[')) {
        const m = /^\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/.exec(rest);
        if (!m || !m[1]) throw new SyntaxError(`Invalid selector part: ${part}`);
        const got = this.getAttribute(m[1]);
        if (got === null) return false;
        if (m[2] !== undefined && got !== m[2]) return false;
        rest = rest.slice(m[0].length);
      } else {
        throw new SyntaxError(`Unsupported/invalid CSS selector token: ${part}`);
      }
    }
    return true;
  }

  querySelectorAll(selector: string): StubElement[] {
    if (!selector || !selector.trim() || /[\[\]]/.test(selector) && !/\[[^\]]+\]/.test(selector) || /\s*,\s*$/.test(selector) || /^\s*,/.test(selector) || />>|:::\w|\[=/.test(selector)) {
      throw new SyntaxError(`Failed to execute 'querySelectorAll' on 'Element': '${selector}' is not a valid selector.`);
    }
    const groups = selector.split(',').map((s) => s.trim()).filter(Boolean);
    if (groups.length === 0) {
      throw new SyntaxError(`Empty selector: ${selector}`);
    }
    const results: StubElement[] = [];
    const seen = new Set<StubElement>();

    const walk = (node: StubElement, ancestors: StubElement[], tokens: string[]) => {
      const last = tokens[tokens.length - 1];
      if (!last) return;
      for (const child of node.children) {
        if (child.matchesSimple(last)) {
          let ancestorIdx = ancestors.length - 1;
          let tokenIdx = tokens.length - 2;
          while (tokenIdx >= 0 && ancestorIdx >= 0) {
            const anc = ancestors[ancestorIdx];
            const tok = tokens[tokenIdx];
            if (anc && tok && anc.matchesSimple(tok)) {
              tokenIdx--;
            }
            ancestorIdx--;
          }
          if (tokenIdx < 0 && !seen.has(child)) {
            seen.add(child);
            results.push(child);
          }
        }
        walk(child, [...ancestors, child], tokens);
      }
    };

    for (const group of groups) {
      const tokens = group.split(/\s+/).filter(Boolean);
      walk(this, [], tokens);
    }
    return results;
  }

  querySelector(selector: string): StubElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

function el(tag: string, opts: Omit<StubNodeInit, 'tag'> = {}, children: StubElement[] = []): StubElement {
  return new StubElement({ tag, ...opts, children });
}

function buildFixtureDocument(): StubElement {
  return el('document', {}, [
    el('header', {}, [
      el('h1', { classes: ['site-name'], text: 'Header Brand' }),
    ]),
    el('main', { id: 'content' }, [
      el('h1', { classes: ['product-title'], innerText: '  Áo Khoác Linen  ', text: 'Áo Khoác Linen' }),
      el('div', { classes: ['price-box'], innerHTML: '<span>450.000đ</span>', text: '450.000đ' }),
      el('input', { id: 'qty', value: '3', attrs: { value: '1', name: 'quantity' } }),
      el('a', { classes: ['cta-link'], href: 'https://shop.example.com/checkout', attrs: { href: '/checkout', 'data-track': 'buy' }, text: 'Mua ngay' }),
      el('a', { classes: ['bare-anchor'], text: 'No href' }),
      el('img', { classes: ['hero-img'], src: 'https://cdn.example.com/a.jpg', attrs: { src: '//cdn.example.com/a.jpg', alt: 'Hero' } }),
      el('ul', { classes: ['tags'] }, [
        el('li', { classes: ['tag'], text: 'Mới' }),
        el('li', { classes: ['tag'], text: 'Linen' }),
        el('li', { classes: ['tag'], text: 'Sale' }),
      ]),
      el('section', { classes: ['catalog'] }, [
        el('article', { classes: ['card'], attrs: { 'data-id': 'p1' } }, [
          el('h2', { classes: ['name'], text: 'Áo sơ mi' }),
          el('span', { classes: ['price'], text: '320.000đ' }),
          el('span', { classes: ['badge'], text: '-20%' }),
          el('a', { classes: ['link'], href: 'https://shop.example.com/products/ao-so-mi', attrs: { href: '/products/ao-so-mi' }, text: 'Xem' }),
        ]),
        el('article', { classes: ['card'], attrs: { 'data-id': 'p2' } }, [
          el('h2', { classes: ['name'], text: 'Quần tây' }),
          el('span', { classes: ['price'], text: '490.000đ' }),
          el('a', { classes: ['link'], href: 'https://shop.example.com/products/quan-tay', attrs: { href: '/products/quan-tay' }, text: 'Xem' }),
        ]),
        el('article', { classes: ['card'], attrs: { 'data-id': 'p3' } }, [
          el('h2', { classes: ['name'], text: 'Váy midi' }),
          el('span', { classes: ['price'], text: '580.000đ' }),
          el('a', { classes: ['link'], href: 'https://shop.example.com/products/vay-midi', attrs: { href: '/products/vay-midi' }, text: 'Xem' }),
        ]),
      ]),
      el('table', { id: 'orders' }, [
        el('thead', {}, [
          el('tr', {}, [
            el('th', { text: 'Mã đơn' }),
            el('th', { text: 'Giá' }),
            el('th', { text: 'Giá' }),
            el('th', { text: '' }),
            el('th', { text: '__proto__' }),
          ]),
        ]),
        el('tbody', {}, [
          el('tr', {}, [
            el('td', { text: '#1001' }),
            el('td', { text: '320k' }),
            el('td', { text: '300k' }),
            el('td', { text: 'Paid' }),
            el('td', { text: 'safe' }),
          ]),
          el('tr', {}, [
            el('td', { text: '#1002' }),
            el('td', { text: '490k' }),
            el('td', { text: '490k' }),
            el('td', { text: 'Pending' }),
            el('td', { text: 'ok' }),
          ]),
        ]),
      ]),
      el('table', { id: 'simple-table' }, [
        el('tr', {}, [
          el('th', { text: 'SKU' }),
          el('th', { text: 'Stock' }),
        ]),
        el('tr', {}, [
          el('td', { text: 'LIN-01' }),
          el('td', { text: '14' }),
        ]),
      ]),
    ]),
  ]);
}

function makeCatalogueAndHarness(options: {
  pageUrl?: string;
  document?: StubElement;
  fetchImpl?: (url: string, init?: RequestInit) => Promise<unknown>;
  evalJsOverride?: (expression: string, tabId: string, paneId?: 'desktop' | 'mobile', bypass?: boolean, budgetMs?: number) => Promise<unknown>;
} = {}) {
  const pageUrl = options.pageUrl ?? 'https://shop.example.com/collections/all';
  const parsedUrl = new URL(pageUrl);
  const doc = options.document ?? buildFixtureDocument();
  const evalCalls: Array<{ tabId: string; paneId?: string; budgetMs?: number }> = [];

  const evalJs = options.evalJsOverride ?? (async (expression: string, tabId: string, paneId?: 'desktop' | 'mobile', _bypass?: boolean, budgetMs?: number) => {
    evalCalls.push({ tabId, paneId, budgetMs });
    const sandbox = {
      document: doc,
      window: {
        location: {
          href: pageUrl,
          origin: parsedUrl.origin,
          pathname: parsedUrl.pathname,
        },
      },
      URL,
      TextEncoder,
      TextDecoder,
      AbortController,
      setTimeout,
      clearTimeout,
      fetch: options.fetchImpl ?? (async () => {
        throw new Error('fetch should not have been called in this test');
      }),
    };
    const raw = await vm.runInNewContext(expression, sandbox);
    return raw === undefined ? undefined : structuredClone(raw);
  });

  const host = {
    getTabList: () => [{ id: 'tab-1', url: pageUrl, title: 'Shop' }],
    getManagedTabIds: () => new Set(['tab-1']),
    evalJs,
  };
  const browser = new BrowserControlPort(host as unknown as ConstructorParameters<typeof BrowserControlPort>[0]);
  const projectId = makeControlPlaneId('project');
  const workspaceId = makeControlPlaneId('workspace');
  const runtimeId = 'runtime-extract-test';
  const catalogue = new CapabilityCatalogue({
    runtime: { mode: 'standalone', lifecycle: 'active' },
    projectId,
    workspaceId,
    runtimeId,
    hostEpoch: 1,
    isTabAllowed: () => true,
    resolveTabId: (id) => id,
    getDocumentGeneration: () => 1,
  });
  registerExtractCapabilities(catalogue, browser);

  const target: BrowserTarget = {
    projectId,
    workspaceId,
    runtimeId,
    tabId: 'tab-1',
    url: pageUrl,
    browserEpoch: 1,
    documentGeneration: 1,
  };
  const context = {
    browserTarget: target,
    runId: 'run-extract',
    attemptId: 'attempt-1',
  } as unknown as CapabilityRequestContext;

  const invoke = async (params: Record<string, unknown>): Promise<ExtractResult> => {
    const def = catalogue.get('anti.browser.extract')!;
    assertRequiredArgs('anti.browser.extract', def.inputSchema, params);
    return (await def.execute(params, context)) as ExtractResult;
  };

  return { catalogue, browser, invoke, evalCalls, target, context };
}

describe('anti.browser.extract — registration, policy, annotations and required-args', () => {
  it('registers with read-only short-passive policy and readOnlyHint annotation without execute tier', () => {
    const { catalogue } = makeCatalogueAndHarness();
    const def = catalogue.get('anti.browser.extract');
    assert.ok(def, 'anti.browser.extract must be registered');
    assert.equal(def.risk, 'read');
    assert.equal(def.requiresBrowserTarget, true);
    const policy = catalogue.getPolicy('anti.browser.extract');
    assert.ok(policy);
    assert.equal(policy.effect, 'read');
    assert.equal(policy.risk, 'read');
    assert.equal(policy.schedulerLane, 'short-passive');
    assert.equal(policy.requiresBrowserTarget, true);
    assert.deepEqual(annotationsFromPolicy('anti.browser.extract', policy), { readOnlyHint: true });
    assert.equal(needsExecuteTier('anti.browser.extract'), false);
  });

  it('enforces anyOf required-args contract (refuses empty call, accepts any single or combined mode)', () => {
    const { catalogue } = makeCatalogueAndHarness();
    const schema = catalogue.get('anti.browser.extract')!.inputSchema;
    const refusal = checkRequiredArgs('anti.browser.extract', schema, {});
    assert.ok(refusal);
    assert.deepEqual(refusal.unsatisfiedAlternatives, [['fields'], ['list'], ['table'], ['fetchJson']]);
    assert.equal(checkRequiredArgs('anti.browser.extract', schema, { fields: { title: 'h1' } }), undefined);
    assert.equal(checkRequiredArgs('anti.browser.extract', schema, { table: '#orders' }), undefined);
    assert.equal(checkRequiredArgs('anti.browser.extract', schema, { list: { itemSelector: '.card', fields: { name: '.name' } } }), undefined);
    assert.equal(checkRequiredArgs('anti.browser.extract', schema, { fetchJson: { url: '/cart.js' } }), undefined);
    assert.equal(checkRequiredArgs('anti.browser.extract', schema, { fields: { title: 'h1' }, table: '#orders' }), undefined);
  });
});

describe('anti.browser.extract — parameter validation', () => {
  it('refuses non-GET fetchJson methods, dangerous URL schemes, forbidden headers and prototype keys', () => {
    assert.throws(
      () => parseExtractParams({ fetchJson: { url: '/api/a', method: 'POST' } }),
      (err: unknown) => err instanceof CapabilityError && err.code === 'INVALID_ARGUMENT' && /only supports GET/i.test(err.message),
    );
    assert.throws(
      () => parseExtractParams({ fetchJson: { url: 'javascript:alert(1)' } }),
      (err: unknown) => err instanceof CapabilityError && err.code === 'INVALID_ARGUMENT' && /scheme/i.test(err.message),
    );
    assert.throws(
      () => parseExtractParams({ fetchJson: { url: '/api', headers: { Cookie: 'a=1' } } }),
      (err: unknown) => err instanceof CapabilityError && err.code === 'INVALID_ARGUMENT' && /Cookie/.test(err.message),
    );
    assert.throws(
      () => parseExtractParams({ fields: { ['__proto__']: 'h1' } }),
      (err: unknown) => err instanceof CapabilityError && err.code === 'INVALID_ARGUMENT',
    );
    assert.throws(
      () => parseExtractParams({ fields: { constructor: 'h1' } }),
      (err: unknown) => err instanceof CapabilityError && err.code === 'INVALID_ARGUMENT',
    );
    assert.throws(
      () => parseExtractParams({ fields: {} }),
      (err: unknown) => err instanceof CapabilityError && err.code === 'INVALID_ARGUMENT',
    );
    assert.throws(
      () => parseExtractParams({ fields: { t: 'h1' }, maxBytes: 100 }),
      (err: unknown) => err instanceof CapabilityError && err.code === 'INVALID_ARGUMENT',
    );
  });

  it('normalizes shorthand fields, table string and defaults cleanly', () => {
    const parsed = parseExtractParams({
      fields: { title: 'h1', sku: { selector: '.sku', attr: 'data-sku', required: true } },
      table: '#orders',
    });
    assert.equal(parsed.maxBytes, EXTRACT_DEFAULT_MAX_BYTES);
    assert.equal(parsed.fields?.title?.attr, 'text');
    assert.equal(parsed.fields?.title?.all, false);
    assert.equal(parsed.fields?.sku?.attr, 'data-sku');
    assert.equal(parsed.fields?.sku?.required, true);
    assert.equal(parsed.table?.selector, '#orders');
  });
});

describe('anti.browser.extract — DOM fields, list and table extraction', () => {
  it('extracts fields across attr modes (text, html, value, href, src, custom attr), all arrays and within scope', async () => {
    const { invoke } = makeCatalogueAndHarness();
    const res = await invoke({
      fields: {
        title: { selector: 'h1', within: '#content' },
        headerTitle: { selector: 'h1', within: 'header' },
        priceHtml: { selector: '.price-box', attr: 'html' },
        qty: { selector: '#qty', attr: 'value' },
        ctaHref: { selector: '.cta-link', attr: 'href' },
        ctaTrack: { selector: '.cta-link', attr: 'data-track' },
        bareHref: { selector: '.bare-anchor', attr: 'href' },
        heroSrc: { selector: '.hero-img', attr: 'src' },
        heroAlt: { selector: '.hero-img', attr: 'alt' },
        tags: { selector: '.tag', all: true },
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.truncated, false);
    assert.equal(res.missingSelectors, undefined);
    assert.deepEqual(res.fields, {
      title: 'Áo Khoác Linen',
      headerTitle: 'Header Brand',
      priceHtml: '<span>450.000đ</span>',
      qty: '3',
      ctaHref: 'https://shop.example.com/checkout',
      ctaTrack: 'buy',
      bareHref: null,
      heroSrc: 'https://cdn.example.com/a.jpg',
      heroAlt: 'Hero',
      tags: ['Mới', 'Linen', 'Sale'],
    });
  });

  it('reports zero-match selectors loudly: throws when all fields miss, strict fails, or required misses; reports missingSelectors on partial match', async () => {
    const { invoke } = makeCatalogueAndHarness();

    await assert.rejects(
      invoke({ fields: { missing: '.does-not-exist' } }),
      (err: unknown) => err instanceof CapabilityError && err.code === 'SELECTOR_NOT_FOUND' && /does-not-exist/.test(err.message),
    );

    const partial = await invoke({
      fields: {
        title: { selector: 'h1', within: '#content' },
        ghost: { selector: '.not-here' },
      },
    });
    assert.equal(partial.fields?.title, 'Áo Khoác Linen');
    assert.equal(partial.fields?.ghost, null);
    assert.equal(partial.missingSelectors?.length, 1);
    assert.equal(partial.missingSelectors?.[0]?.target, 'fields.ghost');
    assert.equal(partial.missingSelectors?.[0]?.selector, '.not-here');

    await assert.rejects(
      invoke({
        strict: true,
        fields: {
          title: { selector: 'h1', within: '#content' },
          ghost: { selector: '.not-here' },
        },
      }),
      (err: unknown) => err instanceof CapabilityError && err.code === 'SELECTOR_NOT_FOUND' && /strict/i.test(err.message),
    );

    await assert.rejects(
      invoke({
        fields: {
          title: { selector: 'h1', within: '#content' },
          ghost: { selector: '.not-here', required: true },
        },
      }),
      (err: unknown) => err instanceof CapabilityError && err.code === 'SELECTOR_NOT_FOUND' && /required/i.test(err.message),
    );

    await assert.rejects(
      invoke({ fields: { bad: '[broken' } }),
      (err: unknown) => err instanceof CapabilityError && err.code === 'INVALID_SELECTOR',
    );
  });

  it('extracts repeating list items with limit truncation and throws SELECTOR_NOT_FOUND when itemSelector matches 0', async () => {
    const { invoke } = makeCatalogueAndHarness();
    const res = await invoke({
      list: {
        within: '.catalog',
        itemSelector: '.card',
        limit: 2,
        fields: {
          name: '.name',
          price: '.price',
          badge: '.badge',
          link: { selector: '.link', attr: 'href' },
          missingEverywhere: '.nope',
        },
      },
    });
    assert.equal(res.list?.totalCount, 3);
    assert.equal(res.list?.count, 2);
    assert.equal(res.list?.truncated, true);
    assert.equal(res.truncated, true);
    assert.ok(res.truncatedReasons?.includes('list-limit'));
    assert.deepEqual(res.list?.items, [
      { name: 'Áo sơ mi', price: '320.000đ', badge: '-20%', link: 'https://shop.example.com/products/ao-so-mi', missingEverywhere: null },
      { name: 'Quần tây', price: '490.000đ', badge: null, link: 'https://shop.example.com/products/quan-tay', missingEverywhere: null },
    ]);
    assert.equal(res.missingSelectors?.length, 1);
    assert.equal(res.missingSelectors?.[0]?.target, 'list.fields.missingEverywhere');

    await assert.rejects(
      invoke({ list: { itemSelector: '.no-cards', fields: { name: '.name' } } }),
      (err: unknown) => err instanceof CapabilityError && err.code === 'SELECTOR_NOT_FOUND' && /no-cards/.test(err.message),
    );
  });

  it('extracts HTML tables into header-keyed row objects, deduplicating headers and neutralizing __proto__ headers', async () => {
    const { invoke } = makeCatalogueAndHarness();
    const res = await invoke({ table: '#orders' });
    assert.deepEqual(res.table?.headers, ['Mã đơn', 'Giá', 'Giá_2', 'col_4', 'col___proto__']);
    assert.equal(res.table?.totalRows, 2);
    assert.equal(res.table?.rowCount, 2);
    assert.deepEqual(res.table?.rows, [
      { 'Mã đơn': '#1001', 'Giá': '320k', 'Giá_2': '300k', col_4: 'Paid', col___proto__: 'safe' },
      { 'Mã đơn': '#1002', 'Giá': '490k', 'Giá_2': '490k', col_4: 'Pending', col___proto__: 'ok' },
    ]);
    assert.equal(({} as Record<string, unknown>).polluted, undefined);

    const simple = await invoke({ table: { selector: '#simple-table', within: '#content' } });
    assert.deepEqual(simple.table?.headers, ['SKU', 'Stock']);
    assert.deepEqual(simple.table?.rows, [{ SKU: 'LIN-01', Stock: '14' }]);

    await assert.rejects(
      invoke({ table: '#missing-table' }),
      (err: unknown) => err instanceof CapabilityError && err.code === 'SELECTOR_NOT_FOUND' && /missing-table/.test(err.message),
    );
  });
});

describe('anti.browser.extract — same-origin fetchJson', () => {
  it('fetches same-origin JSON via GET with same-origin credentials and returns parsed payload', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const { invoke } = makeCatalogueAndHarness({
      fetchImpl: async (url, init) => {
        calls.push({ url, init });
        return {
          ok: true,
          status: 200,
          url,
          headers: { get: (k: string) => (k.toLowerCase() === 'content-type' ? 'application/json; charset=utf-8' : null) },
          text: async () => JSON.stringify({ cart: { item_count: 2, total: 810000 } }),
        };
      },
    });

    const res = await invoke({ fetchJson: { url: '/cart.js', headers: { 'X-Requested-With': 'XMLHttpRequest' } } });
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.url, 'https://shop.example.com/cart.js');
    assert.equal(calls[0]?.init?.method, 'GET');
    assert.equal(calls[0]?.init?.credentials, 'same-origin');
    assert.equal(res.fetchJson?.ok, true);
    assert.equal(res.fetchJson?.status, 200);
    assert.deepEqual(res.fetchJson?.data, { cart: { item_count: 2, total: 810000 } });
    assert.equal(res.truncated, false);
  });

  it('refuses cross-origin fetchJson before calling fetch and also refuses cross-origin redirects', async () => {
    let fetchCalled = false;
    const { invoke } = makeCatalogueAndHarness({
      fetchImpl: async () => {
        fetchCalled = true;
        return { ok: true, status: 200, url: 'https://evil.example.com/leak', text: async () => '{}' };
      },
    });

    await assert.rejects(
      invoke({ fetchJson: { url: 'https://evil.example.com/api.json' } }),
      (err: unknown) =>
        err instanceof CapabilityError
        && err.code === 'POLICY_DENIED'
        && err.details?.reason === 'CROSS_ORIGIN_REFUSED',
    );
    assert.equal(fetchCalled, false, 'cross-origin URL must be refused before invoking fetch');

    await assert.rejects(
      invoke({ fetchJson: { url: '/redirect-me' } }),
      (err: unknown) =>
        err instanceof CapabilityError
        && err.code === 'POLICY_DENIED'
        && err.details?.reason === 'CROSS_ORIGIN_REFUSED',
    );
    assert.equal(fetchCalled, true);
  });

  it('handles non-JSON responses, HTTP errors, and oversized streaming bodies safely', async () => {
    const htmlHarness = makeCatalogueAndHarness({
      fetchImpl: async (url) => ({
        ok: true,
        status: 200,
        url,
        headers: { get: () => 'text/html' },
        text: async () => '<html><body>Login required</body></html>',
      }),
    });
    const htmlRes = await htmlHarness.invoke({ fetchJson: { url: '/admin/orders.json' } });
    assert.equal(htmlRes.fetchJson?.ok, false);
    assert.match(htmlRes.fetchJson?.error ?? '', /not valid JSON/i);
    assert.match(htmlRes.fetchJson?.preview ?? '', /Login required/);

    const errHarness = makeCatalogueAndHarness({
      fetchImpl: async (url) => ({
        ok: false,
        status: 404,
        statusText: 'Not Found',
        url,
        headers: { get: () => 'application/json' },
        text: async () => JSON.stringify({ error: 'missing' }),
      }),
    });
    const errRes = await errHarness.invoke({ fetchJson: { url: '/products/none.js' } });
    assert.equal(errRes.fetchJson?.ok, false);
    assert.equal(errRes.fetchJson?.status, 404);
    assert.deepEqual(errRes.fetchJson?.data, { error: 'missing' });

    let cancelled = false;
    const chunk = new TextEncoder().encode('x'.repeat(100_000));
    let reads = 0;
    const streamHarness = makeCatalogueAndHarness({
      fetchImpl: async (url) => ({
        ok: true,
        status: 200,
        url,
        headers: { get: () => 'application/json' },
        body: {
          getReader: () => ({
            read: async () => {
              reads += 1;
              return reads <= 10 ? { done: false, value: chunk } : { done: true, value: undefined };
            },
            cancel: async () => { cancelled = true; },
          }),
        },
      }),
    });
    const streamRes = await streamHarness.invoke({ fetchJson: { url: '/huge.json' }, maxBytes: 4096 });
    assert.equal(cancelled, true, 'oversized stream must be cancelled early');
    assert.equal(streamRes.truncated, true);
    assert.ok(streamRes.truncatedReasons?.includes('fetch-stream-cap'));
    assert.equal(streamRes.fetchJson?.ok, false);
    assert.equal(streamRes.fetchJson?.truncated, true);
  });
});

describe('anti.browser.extract — byte ceiling truncation and evaluate infra reuse', () => {
  it('truncates large fetchJson arrays cleanly to stay within maxBytes while keeping valid JSON', async () => {
    const bigItems = Array.from({ length: 200 }, (_, i) => ({
      id: i + 1,
      title: `Sản phẩm số ${i + 1} - mô tả đủ dài để vượt giới hạn byte`,
      price: (i + 1) * 10000,
    }));
    const { invoke } = makeCatalogueAndHarness({
      fetchImpl: async (url) => ({
        ok: true,
        status: 200,
        url,
        headers: { get: () => 'application/json' },
        text: async () => JSON.stringify(bigItems),
      }),
    });

    const maxBytes = 2048;
    const res = await invoke({ fetchJson: { url: '/api/items.json' }, maxBytes });
    const actualBytes = Buffer.byteLength(JSON.stringify(res), 'utf8');
    assert.ok(actualBytes <= maxBytes, `serialized size ${actualBytes} must not exceed ${maxBytes}`);
    assert.equal(res.byteLength, actualBytes);
    assert.equal(res.truncated, true);
    assert.ok(res.truncatedReasons?.includes('max-bytes'));
    assert.equal(res.fetchJson?.truncated, true);
    assert.equal(res.fetchJson?.originalLength, 200);
    assert.ok(Array.isArray(res.fetchJson?.data));
    assert.ok((res.fetchJson?.data as unknown[]).length > 0 && (res.fetchJson?.data as unknown[]).length < 200);
  });

  it('truncates nested objects, huge field strings, and oversized missingSelectors deterministically within maxBytes', () => {
    const huge: ExtractResult = {
      ok: true,
      url: 'https://shop.example.com/',
      fields: { bio: 'A'.repeat(20_000) },
      fetchJson: {
        ok: true,
        url: 'https://shop.example.com/data.json',
        status: 200,
        byteLength: 50_000,
        data: { nested: { deep: { arr: Array.from({ length: 100 }, (_, i) => ({ k: i, v: 'B'.repeat(200) })) } } },
      },
      missingSelectors: Array.from({ length: 30 }, (_, i) => ({
        target: `fields.missing_${i}`,
        selector: `.very-long-selector-name-${i}-${'x'.repeat(80)}`,
        reason: 'SELECTOR_NOT_FOUND' as const,
      })),
      byteLength: 0,
      maxBytes: 1500,
      truncated: false,
    };
    const cut = truncateExtractResult(huge, 1500);
    const bytes = Buffer.byteLength(JSON.stringify(cut), 'utf8');
    assert.ok(bytes <= 1500, `expected <= 1500 bytes, got ${bytes}`);
    assert.equal(cut.truncated, true);
    assert.ok(cut.truncatedReasons?.includes('max-bytes'));
  });

  it('supports combining fields, list, table, and fetchJson in a single call', async () => {
    const { invoke } = makeCatalogueAndHarness({
      fetchImpl: async (url) => ({
        ok: true,
        status: 200,
        url,
        headers: { get: () => 'application/json' },
        text: async () => JSON.stringify({ currency: 'VND' }),
      }),
    });
    const res = await invoke({
      fields: { title: { selector: 'h1', within: '#content' } },
      list: { itemSelector: '.card', limit: 1, fields: { name: '.name' } },
      table: '#simple-table',
      fetchJson: { url: '/shop.json' },
    });
    assert.equal(res.fields?.title, 'Áo Khoác Linen');
    assert.deepEqual(res.list?.items, [{ name: 'Áo sơ mi' }]);
    assert.deepEqual(res.table?.rows, [{ SKU: 'LIN-01', Stock: '14' }]);
    assert.deepEqual(res.fetchJson?.data, { currency: 'VND' });
    assert.equal(res.truncated, true);
    assert.ok(res.truncatedReasons?.includes('list-limit'));
  });

  it('reuses browser.evalChecked (tab binding, timeout clamping, serializer truncation markers, EVAL_HARD_TIMEOUT propagation)', async () => {
    const { invoke, evalCalls } = makeCatalogueAndHarness();
    const clamped = await invoke({ fields: { title: 'h1' }, paneId: 'mobile', timeoutMs: 99_999 });
    assert.equal(evalCalls.length, 1);
    assert.equal(evalCalls[0]?.tabId, 'tab-1');
    assert.equal(evalCalls[0]?.paneId, 'mobile');
    assert.equal(evalCalls[0]?.budgetMs, 29_000);
    assert.equal(clamped.clamped, true);
    assert.equal(clamped.requestedTimeoutMs, 99_999);
    assert.equal(clamped.timeoutMs, 29_000);

    // Serializer truncation marker (`[MaxDepth]`) surfaced via BrowserControlPort.evalChecked -> findEvalTruncation
    const truncatedHarness = makeCatalogueAndHarness({
      evalJsOverride: async () => ({
        url: 'https://shop.example.com/',
        fields: { deep: '[MaxDepth]' },
        fieldsMatchedCount: 1,
        fieldsTotalCount: 1,
      }),
    });
    const markerRes = await truncatedHarness.invoke({ fields: { deep: 'h1' } });
    assert.equal(markerRes.truncated, true);
    assert.ok(markerRes.truncatedReasons?.includes('max-depth'));

    // EVAL_HARD_TIMEOUT from eval ceiling propagates untouched
    const timeoutHarness = makeCatalogueAndHarness({
      evalJsOverride: async () => {
        throw new CapabilityError('EVAL_HARD_TIMEOUT', 'Eval exceeded hard ceiling');
      },
    });
    await assert.rejects(
      timeoutHarness.invoke({ fields: { title: 'h1' } }),
      (err: unknown) => err instanceof CapabilityError && err.code === 'EVAL_HARD_TIMEOUT',
    );
  });

  it('generates valid JS for specs containing U+2028/U+2029 and quotes without code injection', () => {
    const spec = parseExtractParams({
      fields: { weird: { selector: 'div[data-x="a\u2028b\u2029c"]' } },
    });
    const script = buildExtractScript(spec);
    assert.doesNotMatch(script, /\u2028|\u2029/);
    assert.doesNotThrow(() => new vm.Script(script));
  });
});
