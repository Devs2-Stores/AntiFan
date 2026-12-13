import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
// @ts-ignore jsdom ships no type declarations
import { JSDOM } from 'jsdom';
import { buildDomQuietScript, DEFAULT_DOM_QUIET_IGNORE } from '../../src/main/verification/capture-settle';
import { computeOrigin, classifyDiagnostics } from '../../src/main/qa/diagnostics-filter';
import { resolveTabOwnershipFromHost } from '../../src/main/security/tab-authority';
import { BrokenAssetScanner } from '../../src/main/qa/scanners/broken-asset-scanner';
import { classifyHomeSection, evaluateHomeStructure, HOME_STRUCTURE_RULES, type ClassifiedHomeSection } from '../../src/main/qa/probes/home-structure-rules';
import { runPdpContract } from '../../src/main/qa/probes/pdp-contract';
import { summarizeLighthouseReport } from '../../src/main/tools/lighthouse-runner';
import { injectedScriptStore } from '../../src/main/browser/scripts/injected-script-store';

describe('AntiFan QA Kaizen regressions (Batch A-D)', () => {
  it('REL-01: buildDomQuietScript ignores anonymous reCAPTCHA wrapper injected into document.body', async () => {
    assert.ok(DEFAULT_DOM_QUIET_IGNORE.includes('.grecaptcha-badge'));
    const dom = new JSDOM('<!doctype html><html><body><main>Hello</main></body></html>', {
      url: 'https://demo.myharavan.com/',
      runScripts: 'outside-only',
      pretendToBeVisual: true,
    });
    const script = buildDomQuietScript(160);
    const promise = dom.window.eval(script) as Promise<boolean>;
    // Simulate Google/Haravan reCAPTCHA repeatedly injecting anonymous <div><div class="grecaptcha-badge">
    const timer = setInterval(() => {
      const wrap = dom.window.document.createElement('div');
      const badge = dom.window.document.createElement('div');
      badge.className = 'grecaptcha-badge';
      wrap.appendChild(badge);
      dom.window.document.body.appendChild(wrap);
      wrap.style.opacity = '0.5';
    }, 10);
    try {
      const quiet = await promise;
      assert.strictEqual(quiet, true, 'anonymous reCAPTCHA wrapper mutations must not reset DOM quiet window');
    } finally {
      clearInterval(timer);
      dom.window.close();
    }
  });

  it('REL-11 / AF-LIVE-09: computeOrigin classifies Electron internal runtime warnings as non-first-party', () => {
    const info = computeOrigin('node:electron/js2c/sandbox_bundle', 'https://s2-solar-energy.myharavan.com/');
    assert.strictEqual(info.isFirstParty, false);
    assert.strictEqual(info.origin, 'antifan-runtime');

    const classified = classifyDiagnostics(
      {
        console: [
          {
            level: 3,
            source: 'node:electron/js2c/sandbox_bundle',
            message: '%cElectron Security Warning (Insecure Content-Security-Policy)',
          },
        ],
      },
      'https://s2-solar-energy.myharavan.com/'
    );
    assert.strictEqual(classified.criticalIssues.length, 0);
    assert.strictEqual(classified.warnings.length, 1);
  });

  it('REL-12 / AF-LIVE-04: resolveTabOwnershipFromHost never invents ownership for an unlisted tabId', () => {
    const unlisted = resolveTabOwnershipFromHost('dead-tab-999', {
      getTabList: () => [{ id: 'live-tab-1', projectId: 'proj-live' }],
    });
    assert.strictEqual(unlisted?.canonicalTabId, 'dead-tab-999');
    assert.strictEqual(unlisted?.projectId, undefined, 'unlisted tabId must not inherit any project');

    const listed = resolveTabOwnershipFromHost('live-tab-1', {
      getTabList: () => [{ id: 'live-tab-1', projectId: 'proj-live' }],
    });
    assert.strictEqual(listed?.projectId, 'proj-live');

    assert.strictEqual(resolveTabOwnershipFromHost('live-tab-1', undefined), undefined);
  });

  it('INT-05: BrokenAssetScanner strips query string for type detection and deduplicates protocol-relative URLs', () => {
    const correlated = BrokenAssetScanner.correlateWithNetworkFailures(
      {
        hasBrokenAssets: true,
        brokenAssets: [{ type: 'image', url: '//cdn.hstatic.net/img/a.png?v=1', reason: 'load failure' }],
        totalImagesScanned: 1,
        totalStylesheetsScanned: 1,
      },
      [
        { url: 'https://cdn.hstatic.net/img/a.png?v=2', status: 404 },
        { url: 'https://theme.hstatic.net/t/123/assets/theme.css?v=999', status: 404 },
      ]
    );
    assert.strictEqual(correlated.brokenAssets.length, 2, 'protocol-relative and https duplicate must collapse');
    const css = correlated.brokenAssets.find((f) => f.url.includes('theme.css'));
    assert.ok(css);
    assert.strictEqual(css.type, 'stylesheet');
    assert.strictEqual(css.sourceHint, 'theme-asset');
  });

  it('INT-02 & INT-10: Hero with email/quote form classifies as hero, B2B brands is not critical, and text-wall is warned', () => {
    const heroRole = classifyHomeSection({
      tag: 'section',
      id: 'hero',
      cls: 'so-hero',
      type: 'hero',
      heading: 'Điện mặt trời doanh nghiệp',
      productLinks: 0,
      collectionLinks: 0,
      blogLinks: 0,
      hasEmailInput: true,
      imgCount: 1,
      top: 0,
      height: 600,
      selector: 'section#hero',
    });
    assert.strictEqual(heroRole, 'hero');

    const b2bSections: ClassifiedHomeSection[] = [
      { role: 'hero', tag: 'section', id: 'h', cls: 'lx-hero', type: 'hero', heading: 'Tư vấn pháp lý doanh nghiệp', productLinks: 0, collectionLinks: 0, blogLinks: 0, hasEmailInput: false, imgCount: 1, top: 0, height: 600, selector: '#h', textChars: 200, visualMediaCount: 1, mediaAreaRatio: 0.1, interactiveWidgetCount: 0 },
      { role: 'brands', tag: 'section', id: 'b', cls: 'lx-brands', type: 'brands', heading: 'Đối tác', productLinks: 0, collectionLinks: 0, blogLinks: 0, hasEmailInput: false, imgCount: 0, top: 600, height: 300, selector: '#b', textChars: 400, visualMediaCount: 0, mediaAreaRatio: 0, interactiveWidgetCount: 0 },
      { role: 'usp', tag: 'section', id: 'p1', cls: 'lx-practice', type: 'practice', heading: 'Lĩnh vực tư vấn luật', productLinks: 0, collectionLinks: 0, blogLinks: 0, hasEmailInput: false, imgCount: 0, top: 900, height: 400, selector: '#p1', textChars: 450, visualMediaCount: 0, mediaAreaRatio: 0, interactiveWidgetCount: 0 },
      { role: 'other', tag: 'section', id: 'p2', cls: 'lx-case', type: 'case', heading: 'Dự án tiêu biểu', productLinks: 0, collectionLinks: 0, blogLinks: 0, hasEmailInput: false, imgCount: 0, top: 1300, height: 400, selector: '#p2', textChars: 420, visualMediaCount: 0, mediaAreaRatio: 0, interactiveWidgetCount: 0 },
      { role: 'testimonial', tag: 'section', id: 't', cls: 'lx-testi', type: 'testimonial', heading: 'Đánh giá khách hàng', productLinks: 0, collectionLinks: 0, blogLinks: 0, hasEmailInput: false, imgCount: 0, top: 1700, height: 350, selector: '#t', textChars: 380, visualMediaCount: 0, mediaAreaRatio: 0, interactiveWidgetCount: 0 },
      { role: 'blog', tag: 'section', id: 'bl', cls: 'lx-blog', type: 'blog', heading: 'Tin tức', productLinks: 0, collectionLinks: 0, blogLinks: 3, hasEmailInput: false, imgCount: 1, top: 2050, height: 400, selector: '#bl', textChars: 250, visualMediaCount: 1, mediaAreaRatio: 0.05, interactiveWidgetCount: 0 },
      { role: 'footer', tag: 'footer', id: 'f', cls: 'lx-footer', type: 'footer', heading: '', productLinks: 0, collectionLinks: 0, blogLinks: 0, hasEmailInput: false, imgCount: 0, top: 2450, height: 300, selector: '#f' },
    ];
    const findings = evaluateHomeStructure(b2bSections, { viewportHeight: 900, pageHeight: 2750 }, HOME_STRUCTURE_RULES);
    assert.ok(!findings.some((f) => f.ruleId === 'home-late-role' && f.severity === 'critical'), 'B2B brands before missing product-rail must not be critical');
    assert.ok(findings.some((f) => f.ruleId === 'home-text-wall-run'), '4 consecutive text-only sections must trigger home-text-wall-run');
    assert.ok(findings.some((f) => f.ruleId === 'home-image-starved'), 'low mediaAreaRatio must trigger home-image-starved');
    assert.ok(findings.some((f) => f.ruleId === 'home-static-ux'), '0 interactive widgets must trigger home-static-ux');
  });

  it('INT-01: runPdpContract accepts B2B quote-only product page without false critical add-to-cart/price', async () => {
    const html = `<!doctype html><html lang="vi"><head><meta property="og:type" content="product"></head><body>
      <nav aria-label="Breadcrumb"><a href="/">Trang chủ</a></nav>
      <main>
        <h1>Hệ thống điện mặt trời 500kWp</h1>
        <div data-product-price class="price">Liên hệ báo giá</div>
        <div data-product-sku>SO-500KWP</div>
        <div data-product-available>Sẵn sàng khảo sát</div>
        <button data-action="open-quote">Yêu cầu báo giá EPC</button>
        <section><h2>Hệ thống liên quan</h2><a href="/products/he-1mw">Hệ 1MWp</a></section>
      </main>
      <div id="quote-modal" role="dialog" hidden></div>
    </body></html>`;
    const dom = new JSDOM(html, { url: 'https://s2-solar.myharavan.com/products/he-500kwp', runScripts: 'outside-only' });
    try {
      const res = await runPdpContract({
        evalJs: async (expr) => dom.window.eval(expr),
        click: async () => ({ ok: true }),
        hover: async () => ({ ok: true }),
        wait: async () => {},
      });
      assert.strictEqual(res.measured, true);
      assert.strictEqual(res.passed, true, JSON.stringify(res.findings));
      assert.strictEqual(res.data.commerceMode, 'b2b-quote');
      assert.ok(res.data.present.includes('quote-cta'));
      assert.ok(!res.data.missing.includes('add-to-cart'));
    } finally {
      dom.window.close();
    }
  });

  it('AP-12: summarizeLighthouseReport extracts lcpElement, clsCulprits, diagnostics and failedA11yAudits', () => {
    const summary = summarizeLighthouseReport({
      lighthouseVersion: '12.0.0',
      requestedUrl: 'https://demo.myharavan.com/',
      finalUrl: 'https://demo.myharavan.com/',
      categories: {
        performance: { score: 0.85 },
        accessibility: { score: 0.9, auditRefs: [{ id: 'color-contrast', weight: 3 }] },
      },
      audits: {
        'largest-contentful-paint-element': { details: { items: [{ node: { selector: 'img.hero-img', snippet: '<img class="hero-img">' } }] } },
        'layout-shift-elements': { details: { items: [{ score: 0.1234, node: { selector: 'div.banner' } }] } },
        'unused-javascript': { details: { overallSavingsBytes: 163840 } },
        'color-contrast': { score: 0, title: 'Low contrast', details: { items: [{}, {}] } },
      },
    });
    assert.strictEqual(summary.lcpElement?.selector, 'img.hero-img');
    assert.strictEqual(summary.clsCulprits?.[0]?.selector, 'div.banner');
    assert.strictEqual(summary.diagnostics?.unusedJsBytes, 163840);
    assert.strictEqual(summary.failedA11yAudits?.[0]?.id, 'color-contrast');
    assert.strictEqual(summary.failedA11yAudits?.[0]?.itemCount, 2);
  });

  it('REL-05: media.freeze script sets/removes data-media-freeze and toggles [data-hero-pause]', () => {
    const freezeScript = injectedScriptStore.getScript('media.freeze', { freeze: true, normalizeSliders: false });
    const unfreezeScript = injectedScriptStore.getScript('media.freeze', { freeze: false, normalizeSliders: false });
    const dom = new JSDOM('<!doctype html><html><body><button id="hp" data-hero-pause>Pause</button></body></html>', {
      url: 'https://demo.myharavan.com/',
      runScripts: 'outside-only',
    });
    let clicks = 0;
    const btn = dom.window.document.getElementById('hp')!;
    btn.addEventListener('click', () => { clicks += 1; });
    try {
      dom.window.eval(freezeScript);
      assert.strictEqual(dom.window.document.documentElement.getAttribute('data-media-freeze'), 'true');
      assert.strictEqual(clicks, 1);
      dom.window.eval(unfreezeScript);
      assert.strictEqual(dom.window.document.documentElement.getAttribute('data-media-freeze'), null);
      assert.strictEqual(clicks, 2);
    } finally {
      dom.window.close();
    }
  });

  it('REL-10 / AF-LIVE-03: antifan-omp-mcp.cjs marks PENDING_CLEANUP as isError: true with verdict INCONCLUSIVE', () => {
    const src = fs.readFileSync(path.resolve(process.cwd(), 'scripts/antifan-omp-mcp.cjs'), 'utf8');
    assert.match(src, /_type:\s*'PENDING_CLEANUP'[\s\S]{0,200}ok:\s*false[\s\S]{0,120}verdict:\s*'INCONCLUSIVE'/);
    assert.match(src, /data\._type === 'PENDING_CLEANUP'[\s\S]{0,160}isError:\s*true/);
  });
});
