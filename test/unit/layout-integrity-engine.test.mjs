/**
 * LayoutIntegrityEngine — unit test suite.
 *
 * The in-page detectors are verified in real Chromium by `npm run test:visual-qa`
 * (fixture corpus with known defects and healthy controls). This file covers the
 * reader contract, the unmeasured marker and viewport-name injection.
 *
 * Run with:
 *   node --test --test-force-exit test/unit/layout-integrity-engine.test.mjs
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import * as vm from 'node:vm';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const SOURCE_PATH = path.join(REPO_ROOT, 'src', 'main', 'qa', 'scanners', 'layout-integrity-engine.ts');

// Always bundle src/: .compiled/ belongs to the running app and may be stale.
const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-integrity-test-'));
const outFile = path.join(outDir, 'layout-integrity-engine.mjs');
esbuild.buildSync({ entryPoints: [SOURCE_PATH], bundle: true, format: 'esm', platform: 'node', outfile: outFile, logLevel: 'error' });
const { LayoutIntegrityEngine } = await import(pathToFileURL(outFile).href);
fs.rmSync(outDir, { recursive: true, force: true });

describe('LayoutIntegrityEngine', () => {
  it('defines standard device breakpoints (mobile, tablet, desktop)', () => {
    const bps = LayoutIntegrityEngine.BREAKPOINTS;
    assert.strictEqual(bps.length, 3);
    assert.strictEqual(bps[0]?.name, 'mobile');
    assert.strictEqual(bps[0]?.width, 393);
    assert.strictEqual(bps[1]?.name, 'tablet');
    assert.strictEqual(bps[1]?.width, 820);
    assert.strictEqual(bps[2]?.name, 'desktop');
    assert.strictEqual(bps[2]?.width, 1440);
  });

  describe('readUnmeasuredReason', () => {
    it('returns undefined for non-objects or invalid payloads', () => {
      assert.strictEqual(LayoutIntegrityEngine.readUnmeasuredReason(null), undefined);
      assert.strictEqual(LayoutIntegrityEngine.readUnmeasuredReason(undefined), undefined);
      assert.strictEqual(LayoutIntegrityEngine.readUnmeasuredReason('string'), undefined);
      assert.strictEqual(LayoutIntegrityEngine.readUnmeasuredReason(123), undefined);
      assert.strictEqual(LayoutIntegrityEngine.readUnmeasuredReason([]), undefined);
    });

    it('returns undefined when measured is true', () => {
      assert.strictEqual(LayoutIntegrityEngine.readUnmeasuredReason({ measured: true }), undefined);
      assert.strictEqual(LayoutIntegrityEngine.readUnmeasuredReason({ measured: true, unmeasuredReason: 'ignore me' }), undefined);
    });

    it('returns specified unmeasuredReason when measured is false', () => {
      const reason = 'tab has no laid-out CSS viewport';
      assert.strictEqual(LayoutIntegrityEngine.readUnmeasuredReason({ measured: false, unmeasuredReason: reason }), reason);
    });

    it('returns fallback reason when measured is false but unmeasuredReason is empty', () => {
      assert.strictEqual(
        LayoutIntegrityEngine.readUnmeasuredReason({ measured: false }),
        'the scanned tab reported no measurable CSS viewport'
      );
      assert.strictEqual(
        LayoutIntegrityEngine.readUnmeasuredReason({ measured: false, unmeasuredReason: '   ' }),
        'the scanned tab reported no measurable CSS viewport'
      );
    });
  });

  describe('sandbox in-page evaluation', () => {
    it('returns measured:false when documentElement.clientWidth is 0', () => {
      const scriptText = LayoutIntegrityEngine.getBrowserScanScript("a'$&b");
      const script = new vm.Script(scriptText);
      const sandbox = {
        document: {
          documentElement: {
            clientWidth: 0,
            clientHeight: 0,
          },
          body: null,
          querySelectorAll: () => [],
        },
        window: {
          innerWidth: 0,
          innerHeight: 0,
        },
      };
      vm.createContext(sandbox);
      const result = script.runInContext(sandbox);

      assert.strictEqual(result.measured, false);
      assert.ok(typeof result.unmeasuredReason === 'string');
      assert.ok(result.unmeasuredReason.includes('layout integrity was not measured'));
      assert.strictEqual(result.findings.length, 0);
      assert.strictEqual(result.viewport.name, "a'$&b");
    });

    it('substitutes the layout-shift switch from the scan options and leaves no placeholder behind', () => {
      const withShift = LayoutIntegrityEngine.getBrowserScanScript('active');
      const withoutShift = LayoutIntegrityEngine.getBrowserScanScript('sweep', { skipLayoutShift: true });
      for (const text of [withShift, withoutShift]) {
        assert.ok(!text.includes('__SKIP_LAYOUT_SHIFT__') && !text.includes('__VIEWPORT_NAME__'));
        new vm.Script(text); // still parses
      }
      assert.ok(withShift.includes('const SKIP_LAYOUT_SHIFT = "false" === \'true\''));
      assert.ok(withoutShift.includes('const SKIP_LAYOUT_SHIFT = "true" === \'true\''));
    });

    it('isolates warning caps by ruleId so edge-text warnings do not silence sibling-gap or wrap-quality warnings', () => {
      const scriptText = LayoutIntegrityEngine.getBrowserScanScript('active');
      assert.ok(
        scriptText.includes("const capKey = f.ruleId ? f.kind + ':' + f.ruleId : f.kind;"),
        'warning cap must key by kind:ruleId when ruleId is present'
      );
      assert.ok(
        scriptText.includes("ruleId: 'sibling-gap'") && scriptText.includes("ruleId: 'wrap-quality'"),
        'browser scan script must include sibling-gap and wrap-quality rules'
      );
    });

    it('excludes the Haravan and Sapo/Bizweb preview chrome from the scan (behaviour: visual-qa fixtures 71-72)', () => {
      const scriptText = LayoutIntegrityEngine.getBrowserScanScript('active');
      const line = scriptText.split('\n').find((l) => l.includes('const PLATFORM_PREVIEW_CHROME'));
      assert.ok(line, 'PLATFORM_PREVIEW_CHROME must be declared');
      for (const sel of ['#haravan-notification', '#preview-bar-iframe', '#bizweb-theme-previewer']) {
        assert.ok(line.includes(sel), `PLATFORM_PREVIEW_CHROME must contain ${sel}`);
      }
    });

    it('wires the inner overflow-x clipping, scrolled-header and fixed-vs-sticky collision passes into the scan (behaviour: visual-qa fixtures 51-55)', () => {
      const scriptText = LayoutIntegrityEngine.getBrowserScanScript('active');
      assert.ok(
        scriptText.includes('checkInnerClippedInOverflowAncestor') &&
          scriptText.includes("ancOvX !== 'hidden' && ancOvX !== 'clip'"),
        'browser scan script must include inner overflow-x:hidden|clip clipping detector'
      );
      assert.ok(
        scriptText.includes('checkScrolledStateHeaderAndSticky') &&
          scriptText.includes("classList.add('is-scrolled')") &&
          scriptText.includes("classList.remove('is-scrolled')"),
        'browser scan script must include scrolled-state (scrollY=600 / .is-scrolled) pass with cleanup'
      );
      assert.ok(
        scriptText.includes('checkFixedStickyLayerCollisions'),
        'browser scan script must include fixed-vs-fixed and fixed-vs-sticky layer collision pass'
      );
    });
  });

  describe('long-page sweep & fail-closed guards', () => {
    /**
     * Minimal deterministic DOM harness exercising detector 7 (coverSweep) of the
     * real in-page scan script inside node:vm without needing a live browser.
     */
    function runSweepScenario(opts) {
      const {
        vw,
        vh,
        initialDocH,
        controls = [],
        occluders = [],
        fixedBottomBar = null,
        onScrollTo = null,
        nowStepMs = 0,
        nowJumpAtStep = null,
        blockScrollAfter = null,
      } = opts;

      let currentVw = vw;
      let currentVh = vh;
      let currentDocH = initialDocH;
      let scrollY = 0;
      let nowMs = 1000;
      const visitedY = [];
      let scrollCalls = 0;

      const makeStyle = (overrides = {}) => ({
        display: 'block',
        position: 'static',
        visibility: 'visible',
        opacity: '1',
        overflowX: 'visible',
        overflowY: 'visible',
        pointerEvents: 'auto',
        transform: 'none',
        float: 'none',
        zIndex: 'auto',
        top: 'auto',
        bottom: 'auto',
        backgroundColor: 'rgba(0, 0, 0, 0)',
        backgroundImage: 'none',
        color: 'rgb(0, 0, 0)',
        fontSize: '16px',
        lineHeight: '22px',
        whiteSpace: 'normal',
        textOverflow: 'clip',
        transitionProperty: 'none',
        transitionDuration: '0s',
        animationName: 'none',
        animationDuration: '0s',
        clipPath: 'none',
        clip: 'auto',
        marginTop: '0px',
        marginBottom: '0px',
        marginLeft: '0px',
        marginRight: '0px',
        paddingTop: '0px',
        paddingBottom: '0px',
        paddingLeft: '0px',
        paddingRight: '0px',
        borderTopWidth: '0px',
        borderBottomWidth: '0px',
        borderLeftWidth: '0px',
        borderRightWidth: '0px',
        ...overrides,
      });

      const makeEl = (tag, id, docRect, styleOverrides = {}, fixed = false) => {
        const el = {
          nodeType: 1,
          tagName: tag.toUpperCase(),
          id,
          className: '',
          parentElement: null,
          children: [],
          firstChild: null,
          nextSibling: null,
          _style: makeStyle(styleOverrides),
          _docRect: docRect,
          _fixed: fixed,
          getBoundingClientRect() {
            const dy = this._fixed ? 0 : -scrollY;
            return {
              left: this._docRect.left,
              right: this._docRect.right,
              top: this._docRect.top + dy,
              bottom: this._docRect.bottom + dy,
              width: this._docRect.right - this._docRect.left,
              height: this._docRect.bottom - this._docRect.top,
            };
          },
          getClientRects() {
            return [this.getBoundingClientRect()];
          },
          checkVisibility() {
            return true;
          },
          closest() {
            return null;
          },
          matches(sel) {
            if (sel.includes('button') && this.tagName === 'BUTTON') return true;
            if (sel.includes('a[href]') && this.tagName === 'A') return true;
            return false;
          },
          hasAttribute() {
            return false;
          },
          getAttribute() {
            return null;
          },
          contains(other) {
            return other === this;
          },
          querySelectorAll() {
            return [];
          },
          getAnimations() {
            return [];
          },
          scrollWidth: docRect.right - docRect.left,
          clientWidth: docRect.right - docRect.left,
          scrollHeight: docRect.bottom - docRect.top,
          clientHeight: docRect.bottom - docRect.top,
          clientLeft: 0,
          clientTop: 0,
        };
        return el;
      };

      const body = makeEl('body', '', { left: 0, right: vw, top: 0, bottom: initialDocH });
      Object.defineProperty(body, 'scrollHeight', { get: () => currentDocH });
      Object.defineProperty(body, 'clientHeight', { get: () => currentVh });
      Object.defineProperty(body, 'clientWidth', { get: () => currentVw });
      Object.defineProperty(body, 'scrollWidth', { get: () => currentVw });
      body.scrollTop = 0;
      body.scrollLeft = 0;
      body.scrollTo = () => {};

      const docEl = makeEl('html', '', { left: 0, right: vw, top: 0, bottom: initialDocH });
      Object.defineProperty(docEl, 'scrollHeight', { get: () => currentDocH });
      Object.defineProperty(docEl, 'clientHeight', { get: () => currentVh });
      Object.defineProperty(docEl, 'clientWidth', { get: () => currentVw });
      Object.defineProperty(docEl, 'scrollWidth', { get: () => currentVw });
      body.parentElement = docEl;
      docEl.children = [body];

      const controlEls = controls.map((c) => {
        const el = makeEl('button', c.id, c.rect, { backgroundColor: 'rgb(255, 255, 255)' });
        el.parentElement = body;
        return el;
      });
      const occluderEls = occluders.map((o) => {
        const el = makeEl('div', o.id, o.rect, { backgroundColor: 'rgb(20, 20, 20)' });
        el.parentElement = body;
        return el;
      });
      let bottomBarEl = null;
      if (fixedBottomBar) {
        bottomBarEl = makeEl(
          'div',
          fixedBottomBar.id || 'sticky-bottom-bar',
          fixedBottomBar.rect,
          { position: 'fixed', bottom: '0px', backgroundColor: 'rgb(15, 15, 15)' },
          true
        );
        bottomBarEl.parentElement = body;
      }

      const allElements = [docEl, body, ...controlEls, ...occluderEls, ...(bottomBarEl ? [bottomBarEl] : [])];
      body.children = [...controlEls, ...occluderEls, ...(bottomBarEl ? [bottomBarEl] : [])];

      const stackAt = (x, y) => {
        const hits = [];
        if (bottomBarEl) {
          const br = bottomBarEl.getBoundingClientRect();
          if (x >= br.left && x <= br.right && y >= br.top && y <= br.bottom) hits.push(bottomBarEl);
        }
        for (const o of occluderEls) {
          const r = o.getBoundingClientRect();
          if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) hits.push(o);
        }
        for (const c of controlEls) {
          const r = c.getBoundingClientRect();
          if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) hits.push(c);
        }
        hits.push(body, docEl);
        return hits;
      };

      const windowObj = {
        get innerWidth() {
          return currentVw;
        },
        get innerHeight() {
          return currentVh;
        },
        get scrollX() {
          return 0;
        },
        get scrollY() {
          return scrollY;
        },
        scrollTo(arg) {
          const want = typeof arg === 'object' ? Number(arg.top || 0) : 0;
          scrollCalls++;
          if (blockScrollAfter !== null && scrollCalls > blockScrollAfter && want > 0) {
            return;
          }
          const maxPossible = Math.max(0, currentDocH - currentVh);
          scrollY = Math.max(0, Math.min(want, maxPossible));
          if (want > 0 || visitedY.length === 0) visitedY.push(scrollY);
          if (onScrollTo) {
            onScrollTo({
              want,
              got: scrollY,
              callIndex: scrollCalls,
              setDocH: (h) => { currentDocH = h; },
              setViewport: (w, h) => { currentVw = w; currentVh = h; },
            });
          }
        },
        getComputedStyle(el) {
          return el && el._style ? el._style : makeStyle();
        },
      };

      let perfCalls = 0;
      const sandbox = {
        window: windowObj,
        SVGElement: class SVGElement {},
        getComputedStyle: windowObj.getComputedStyle,
        performance: {
          now() {
            perfCalls++;
            nowMs += nowStepMs;
            if (nowJumpAtStep && scrollCalls >= nowJumpAtStep.afterScrollCall) {
              nowMs += nowJumpAtStep.jumpMs;
            }
            return nowMs;
          },
        },
        NodeFilter: { SHOW_TEXT: 4 },
        document: {
          documentElement: docEl,
          body,
          getElementsByTagName() {
            return allElements;
          },
          querySelectorAll(sel) {
            if (sel.includes('button')) return controlEls;
            return [];
          },
          createTreeWalker() {
            return { nextNode: () => null };
          },
          createRange() {
            return {
              selectNodeContents() {},
              getClientRects: () => [],
            };
          },
          elementFromPoint(x, y) {
            return stackAt(x, y)[0] || body;
          },
          elementsFromPoint(x, y) {
            return stackAt(x, y);
          },
        },
      };

      const scriptText = LayoutIntegrityEngine.getBrowserScanScript('sweep', { skipLayoutShift: true });
      vm.createContext(sandbox);
      const result = new vm.Script(scriptText).runInContext(sandbox);
      return { result, visitedY, finalScrollY: scrollY };
    }

    it('sweeps full 44123px@375x667 without truncation (83 steps, >=20% continuous overlap) and catches mid-page & end-page occlusion', () => {
      const { result, visitedY, finalScrollY } = runSweepScenario({
        vw: 375,
        vh: 667,
        initialDocH: 44123,
        controls: [
          { id: 'mid-btn', rect: { left: 24, right: 200, top: 22100, bottom: 22144 } },
          { id: 'end-btn', rect: { left: 24, right: 200, top: 43800, bottom: 43844 } },
        ],
        occluders: [
          { id: 'mid-cover', rect: { left: 16, right: 240, top: 22090, bottom: 22160 } },
          { id: 'end-cover', rect: { left: 16, right: 240, top: 43790, bottom: 43860 } },
        ],
      });

      assert.strictEqual(result.measured, true);
      assert.strictEqual(result.stats.truncated, false);
      assert.deepStrictEqual([...result.stats.failedDetectors], []);
      assert.deepStrictEqual([...result.stats.truncatedReasons], []);
      assert.strictEqual(result.stats.sweepSteps, 83);
      assert.strictEqual(finalScrollY, 0, 'scroll must be restored after sweep');

      // Verify continuous overlap: every consecutive sweep step advances <= floor(667 * 0.8) = 533px
      // and reaches exact maxScroll = 44123 - 667 = 43456.
      const sweepOffsets = visitedY.slice(0, 83);
      assert.strictEqual(sweepOffsets[0], 0);
      assert.strictEqual(sweepOffsets[sweepOffsets.length - 1], 44123 - 667);
      for (let i = 1; i < sweepOffsets.length; i++) {
        assert.ok(
          sweepOffsets[i] - sweepOffsets[i - 1] <= 533 && sweepOffsets[i] - sweepOffsets[i - 1] > 0,
          `step ${i} jumped ${sweepOffsets[i] - sweepOffsets[i - 1]}px (expected 1..533px)`
        );
      }

      const criticals = result.findings.filter((f) => f.severity === 'critical' && f.kind === 'occlusion');
      assert.ok(criticals.some((f) => f.selector === 'button#mid-btn'), 'must catch mid-page occlusion at y=22100');
      assert.ok(criticals.some((f) => f.selector === 'button#end-btn'), 'must catch end-page occlusion at y=43800');
    });

    it('passes clean negative control at 44123px@375x667 with 0 findings and 0 truncation', () => {
      const { result, finalScrollY } = runSweepScenario({
        vw: 375,
        vh: 667,
        initialDocH: 44123,
        controls: [
          { id: 'mid-btn-ok', rect: { left: 24, right: 200, top: 22100, bottom: 22144 } },
          { id: 'end-btn-ok', rect: { left: 24, right: 200, top: 43800, bottom: 43844 } },
        ],
      });

      assert.strictEqual(result.measured, true);
      assert.strictEqual(result.stats.truncated, false);
      assert.strictEqual(result.stats.sweepSteps, 83);
      assert.strictEqual(result.findings.filter((f) => f.severity === 'critical').length, 0);
      assert.strictEqual(finalScrollY, 0);
    });

    it('sweeps full 47337px@320x568 without truncation (105 steps), preserves overlap boundary & end-page bottom-bar check', () => {
      const stride = Math.floor(568 * 0.8); // 454
      // Place a control right across the bottom viewport boundary of step 35 (y = 35*454 + 568 - 10)
      // so step 35 defers/skips it (height 44 <= vh - stride = 114) and step 36 MUST inspect it via overlap.
      const boundaryTop = 35 * stride + 568 - 10;
      const { result, visitedY, finalScrollY } = runSweepScenario({
        vw: 320,
        vh: 568,
        initialDocH: 47337,
        controls: [
          { id: 'boundary-btn', rect: { left: 20, right: 180, top: boundaryTop, bottom: boundaryTop + 44 } },
          { id: 'mid-btn-320', rect: { left: 20, right: 180, top: 24000, bottom: 24044 } },
          { id: 'footer-btn-320', rect: { left: 20, right: 180, top: 47270, bottom: 47314 } },
        ],
        occluders: [
          { id: 'boundary-cover', rect: { left: 10, right: 200, top: boundaryTop - 4, bottom: boundaryTop + 50 } },
          { id: 'mid-cover-320', rect: { left: 10, right: 200, top: 23990, bottom: 24060 } },
        ],
        fixedBottomBar: { id: 'bottom-sticky', rect: { left: 0, right: 320, top: 500, bottom: 568 } },
      });

      assert.strictEqual(result.measured, true);
      assert.strictEqual(result.stats.truncated, false);
      assert.deepStrictEqual([...result.stats.failedDetectors], []);
      assert.deepStrictEqual([...result.stats.truncatedReasons], []);
      assert.strictEqual(result.stats.sweepSteps, 105);
      assert.strictEqual(finalScrollY, 0);

      const sweepOffsets = visitedY.slice(0, 105);
      assert.strictEqual(sweepOffsets[0], 0);
      assert.strictEqual(sweepOffsets[sweepOffsets.length - 1], 47337 - 568);
      for (let i = 1; i < sweepOffsets.length; i++) {
        assert.ok(
          sweepOffsets[i] - sweepOffsets[i - 1] <= stride && sweepOffsets[i] - sweepOffsets[i - 1] > 0,
          `step ${i} jumped ${sweepOffsets[i] - sweepOffsets[i - 1]}px (expected 1..${stride}px)`
        );
      }

      const criticals = result.findings.filter((f) => f.severity === 'critical');
      assert.ok(criticals.some((f) => f.kind === 'occlusion' && f.selector === 'button#boundary-btn'), 'must catch occlusion at overlap boundary');
      assert.ok(criticals.some((f) => f.kind === 'occlusion' && f.selector === 'button#mid-btn-320'), 'must catch mid-page occlusion');
      assert.ok(
        criticals.some((f) => f.kind === 'sticky-obstruction' && f.selector === 'button#footer-btn-320' && f.details.includes('at the end of the page')),
        'must check bottom sticky obstruction at the very end of the 47337px page'
      );
    });

    it('passes clean negative control at 47337px@320x568 with 0 findings and 0 truncation', () => {
      const { result, finalScrollY } = runSweepScenario({
        vw: 320,
        vh: 568,
        initialDocH: 47337,
        controls: [
          { id: 'mid-clean', rect: { left: 20, right: 180, top: 24000, bottom: 24044 } },
          { id: 'end-clean', rect: { left: 20, right: 180, top: 47000, bottom: 47044 } },
        ],
      });

      assert.strictEqual(result.stats.truncated, false);
      assert.strictEqual(result.stats.sweepSteps, 105);
      assert.strictEqual(result.findings.filter((f) => f.severity === 'critical').length, 0);
      assert.strictEqual(finalScrollY, 0);
    });

    it('handles short non-scrolling and multi-step short pages cleanly', () => {
      const noScroll = runSweepScenario({
        vw: 375,
        vh: 667,
        initialDocH: 500,
        controls: [{ id: 'short-btn', rect: { left: 24, right: 160, top: 120, bottom: 164 } }],
      });
      assert.strictEqual(noScroll.result.stats.truncated, false);
      assert.strictEqual(noScroll.result.stats.sweepSteps, 1);
      assert.strictEqual(noScroll.result.findings.filter((f) => f.severity === 'critical').length, 0);

      const fewSteps = runSweepScenario({
        vw: 375,
        vh: 667,
        initialDocH: 1600,
        controls: [{ id: 'short-end-btn', rect: { left: 24, right: 160, top: 1450, bottom: 1494 } }],
      });
      assert.strictEqual(fewSteps.result.stats.truncated, false);
      assert.strictEqual(fewSteps.result.stats.sweepSteps, 3);
      assert.strictEqual(fewSteps.result.findings.filter((f) => f.severity === 'critical').length, 0);
    });

    it('fails closed when a pathological/infinite page exceeds SWEEP_CAP (200 steps)', () => {
      const { result, finalScrollY } = runSweepScenario({
        vw: 320,
        vh: 568,
        initialDocH: 120000, // 1 + ceil((120000-568)/454) = 265 > 200
        controls: [{ id: 'far-end-btn', rect: { left: 20, right: 180, top: 119900, bottom: 119944 } }],
      });

      assert.strictEqual(result.measured, true);
      assert.strictEqual(result.stats.truncated, true, 'pages exceeding SWEEP_CAP must fail closed');
      assert.strictEqual(result.stats.sweepSteps, 200);
      assert.ok(
        result.stats.truncatedReasons.some((r) => /sweep steps 265 > 200/.test(r)),
        `expected sweep cap truncation reason, got: ${JSON.stringify(result.stats.truncatedReasons)}`
      );
      assert.strictEqual(finalScrollY, 0);
    });

    it('fails closed when page height changes mid-sweep (infinite scroll / dynamic layout growth)', () => {
      const { result, finalScrollY } = runSweepScenario({
        vw: 320,
        vh: 568,
        initialDocH: 10000,
        onScrollTo: ({ callIndex, setDocH }) => {
          // Simulate infinite scroll or lazy expansion growing the page at step 5.
          if (callIndex === 6) setDocH(15000);
        },
      });

      assert.strictEqual(result.stats.truncated, true, 'page height growth mid-sweep must fail closed');
      assert.ok(
        result.stats.truncatedReasons.some((r) => r.includes('page height changed during sweep') && r.includes('10000 -> 15000')),
        `expected layout drift truncation reason, got: ${JSON.stringify(result.stats.truncatedReasons)}`
      );
      assert.ok(result.stats.sweepSteps < 20, 'sweep must stop immediately after detecting layout drift');
      assert.strictEqual(finalScrollY, 0);
    });

    it('fails closed when viewport size changes mid-sweep', () => {
      const { result, finalScrollY } = runSweepScenario({
        vw: 375,
        vh: 667,
        initialDocH: 10000,
        onScrollTo: ({ callIndex, setViewport }) => {
          if (callIndex === 4) setViewport(375, 812);
        },
      });

      assert.strictEqual(result.stats.truncated, true);
      assert.ok(
        result.stats.truncatedReasons.some((r) => r.includes('viewport changed during sweep') && r.includes('375x667 -> 375x812')),
        `expected viewport change truncation reason, got: ${JSON.stringify(result.stats.truncatedReasons)}`
      );
      assert.strictEqual(finalScrollY, 0);
    });

    it('fails closed when sweep time budget is exceeded and still restores scroll position', () => {
      const { result, finalScrollY } = runSweepScenario({
        vw: 320,
        vh: 568,
        initialDocH: 47337,
        nowJumpAtStep: { afterScrollCall: 5, jumpMs: 2500 },
      });

      assert.strictEqual(result.stats.truncated, true, 'exceeding sweep time budget must fail closed');
      assert.ok(
        result.stats.truncatedReasons.some((r) => r.includes('sweep time budget exceeded')),
        `expected timeout truncation reason, got: ${JSON.stringify(result.stats.truncatedReasons)}`
      );
      assert.ok(result.stats.sweepSteps < 105, 'sweep must abort before finishing all steps on timeout');
      assert.strictEqual(finalScrollY, 0, 'scroll must still be restored after timeout break');
    });

    it('fails closed when the page refuses to scroll to the target offset', () => {
      const { result, finalScrollY } = runSweepScenario({
        vw: 375,
        vh: 667,
        initialDocH: 10000,
        blockScrollAfter: 3,
      });

      assert.strictEqual(result.stats.truncated, true);
      assert.ok(
        result.stats.truncatedReasons.some((r) => r.includes('page did not scroll to')),
        `expected scroll-lock truncation reason, got: ${JSON.stringify(result.stats.truncatedReasons)}`
      );
      assert.strictEqual(finalScrollY, 0);
    });
  });
});
