/**
 * Regression contract for state-matrix pointer-events and modal vs non-modal disclosure grading:
 *   (a) Fixed wrapper with `pointer-events: none` containing a panel with `pointer-events: auto`
 *       and interactive links -> must NOT report OVERLAY_POINTER_EVENTS_NONE.
 *   (b) Overlay with actual effective `pointer-events: none` (direct, inherited, or `inert`
 *       ancestor) -> MUST still report OVERLAY_POINTER_EVENTS_NONE (critical).
 *   (c) Non-modal floating disclosure panel (trigger with aria-expanded + aria-controls, panel
 *       role="region", no aria-modal, no scroll lock), toggle remains hit-testable when open,
 *       Escape closes -> must NOT report CLOSE_CONTROL_MISSING (nor SCROLL_NOT_LOCKED/FOCUS_NOT_MOVED).
 *   (d) Real modals (role="dialog", role="alertdialog", aria-modal="true", <dialog>, or
 *       scroll-locking overlay covering trigger) missing a close control -> MUST still report
 *       CLOSE_CONTROL_MISSING (critical).
 *   (e) Panel role="region" that covers its toggle button when open (hit-test at toggle center
 *       misses the toggle) and has no internal close control -> MUST still report
 *       CLOSE_CONTROL_MISSING (critical).
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { runStateMatrix, type StateMatrixDeps, type StateMatrixResult } from '../../src/main/qa/state-matrix';

type Dom = { window: { eval(code: string): unknown; document: { querySelector(s: string): unknown } } };

function openDom(html: string, opts: { width?: number; height?: number; styles?: string } = {}): Dom {
  const req = createRequire(__filename);
  const jsdomPath = req.resolve('jsdom', {
    paths: process.env.ANTIFAN_JSDOM ? [process.env.ANTIFAN_JSDOM, __dirname] : [__dirname],
  });
  const { JSDOM } = req(jsdomPath) as { JSDOM: new (h: string, o: Record<string, unknown>) => Dom };
  const width = opts.width ?? 1440;
  const height = opts.height ?? 900;
  const styleBlock = opts.styles ? `<style>${opts.styles}</style>` : '';
  const dom = new JSDOM(`<!doctype html><html><head>${styleBlock}</head><body>${html}</body></html>`, {
    runScripts: 'outside-only',
    url: 'https://demo.example.com/',
  });
  dom.window.eval(`
    Object.defineProperty(window, 'innerWidth', { value: ${width}, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: ${height}, configurable: true });
    Object.defineProperty(window, 'scrollY', { value: 0, configurable: true, writable: true });
    Object.defineProperty(window, 'scrollX', { value: 0, configurable: true, writable: true });
    Element.prototype.scrollIntoView = function () {};
    Element.prototype.getBoundingClientRect = function () {
      for (let cur = this; cur && cur.nodeType === 1; cur = cur.parentElement) {
        if (cur.hasAttribute('hidden') || getComputedStyle(cur).display === 'none') {
          return { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0, x: 0, y: 0, toJSON() { return this; } };
        }
      }
      const raw = this.getAttribute('data-rect');
      const [left, top, w, h] = raw ? raw.split(',').map(Number) : [0, 0, 0, 0];
      return { left, top, width: w, height: h, right: left + w, bottom: top + h, x: left, y: top, toJSON() { return this; } };
    };
    const computeEffPe = (el) => {
      for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
        if (cur.inert === true || cur.hasAttribute('inert')) return 'none';
      }
      for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
        const pe = (getComputedStyle(cur).pointerEvents || '').trim().toLowerCase();
        if (pe && pe !== 'inherit') return pe;
      }
      return 'auto';
    };
    const computeZ = (el) => {
      let maxZ = 0;
      for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
        const z = parseInt(getComputedStyle(cur).zIndex, 10);
        if (!Number.isNaN(z) && z > maxZ) maxZ = z;
      }
      return maxZ;
    };
    // Geometry + z-index + pointer-events + inert aware hit-test matching Chromium semantics.
    document.elementFromPoint = function (x, y) {
      const nodes = Array.from(document.querySelectorAll('body, body *'));
      let best = null;
      let bestZ = -Infinity;
      let bestOrder = -1;
      nodes.forEach((el, idx) => {
        for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
          if (cur.hasAttribute('hidden')) return;
          const cs = getComputedStyle(cur);
          if (cs.display === 'none' || cs.visibility === 'hidden') return;
        }
        if (computeEffPe(el) === 'none') return;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return;
        if (x < r.left || x >= r.right || y < r.top || y >= r.bottom) return;
        const z = computeZ(el);
        if (z > bestZ || (z === bestZ && idx > bestOrder)) {
          best = el;
          bestZ = z;
          bestOrder = idx;
        }
      });
      return best || document.body;
    };
  `);
  return dom;
}

function jsdomDeps(
  dom: Dom,
  handlers: {
    onClick?: (selector: string) => void;
    onKey?: (key: string) => void;
  } = {}
): StateMatrixDeps {
  return {
    evalJs: async (script) => dom.window.eval(script),
    click: async (selector) => {
      handlers.onClick?.(selector);
      return { ok: true };
    },
    clickAt: async () => ({ ok: true }),
    hover: async () => ({ ok: true }),
    hoverAt: async () => ({ ok: true }),
    pressKey: async (key) => {
      handlers.onKey?.(key);
      return { ok: true };
    },
    wait: async () => undefined,
  };
}

const codesOf = (res: StateMatrixResult): string[] => res.triggers[0]?.failures.map((f) => f.code) ?? [];

describe('state-matrix pointer-events and non-modal disclosure grading', () => {
  it('(a) fixed wrapper with pointer-events:none containing panel with pointer-events:auto and links does NOT report OVERLAY_POINTER_EVENTS_NONE', async () => {
    const html = `
      <main data-rect="0,0,1440,900"><p>Nội dung trang chủ</p></main>
      <div class="fab-wrap" style="position:fixed;pointer-events:none;z-index:50" data-rect="1080,420,320,460">
        <div id="contact-panel" class="fab-panel" role="region" aria-label="Liên hệ nhanh" hidden style="position:absolute;pointer-events:auto;z-index:51;background:#fff" data-rect="1080,420,320,380">
          <a href="#hotline" class="fab-link" style="display:block;pointer-events:auto" data-rect="1096,460,288,48">Gọi 1900 1234</a>
          <a href="#zalo" class="fab-link" style="display:block;pointer-events:auto" data-rect="1096,520,288,48">Chat Zalo</a>
        </div>
        <button type="button" class="fab-toggle" aria-expanded="false" aria-controls="contact-panel" aria-label="Liên hệ" style="pointer-events:auto;z-index:51" data-rect="1352,820,48,48">?</button>
      </div>
    `;
    const dom = openDom(html);
    const res = await runStateMatrix(
      jsdomDeps(dom, {
        onClick: (selector) => {
          dom.window.eval(`(() => {
            const btn = document.querySelector(${JSON.stringify(selector)});
            const panel = document.getElementById('contact-panel');
            if (!btn || !panel) return;
            const open = panel.hasAttribute('hidden');
            if (open) { panel.removeAttribute('hidden'); btn.setAttribute('aria-expanded', 'true'); }
            else { panel.setAttribute('hidden', ''); btn.setAttribute('aria-expanded', 'false'); }
          })()`);
        },
        onKey: (key) => {
          if (key !== 'Escape') return;
          dom.window.eval(`(() => {
            const panel = document.getElementById('contact-panel');
            const btn = document.querySelector('.fab-toggle');
            if (panel) panel.setAttribute('hidden', '');
            if (btn) btn.setAttribute('aria-expanded', 'false');
          })()`);
        },
      }),
      { gradeVisualQuality: false }
    );

    assert.strictEqual(res.triggers.length, 1);
    const codes = codesOf(res);
    assert.ok(!codes.includes('OVERLAY_POINTER_EVENTS_NONE'), `must not flag pointer-events:auto panel inside pointer-events:none wrapper; got ${codes.join(', ')}`);
    assert.strictEqual(res.triggers[0]?.open?.pointerEvents, 'auto');
  });

  it('(b) overlay with actual effective pointer-events:none (direct, inherited, or inert ancestor) STILL reports OVERLAY_POINTER_EVENTS_NONE', async () => {
    const cases: Array<{ label: string; wrapperStyle: string; wrapperAttr?: string; panelStyle: string }> = [
      {
        label: 'direct pointer-events:none on panel',
        wrapperStyle: 'position:fixed;z-index:50',
        panelStyle: 'position:fixed;pointer-events:none;z-index:100;background:#fff',
      },
      {
        label: 'inherited pointer-events:none without child override',
        wrapperStyle: 'position:fixed;pointer-events:none;z-index:50',
        panelStyle: 'position:absolute;z-index:51;background:#fff',
      },
      {
        label: 'inert ancestor overrides child pointer-events:auto',
        wrapperStyle: 'position:fixed;z-index:50',
        wrapperAttr: 'inert',
        panelStyle: 'position:absolute;pointer-events:auto;z-index:51;background:#fff',
      },
    ];

    for (const tc of cases) {
      const html = `
        <main data-rect="0,0,1440,900"><p>Nội dung</p></main>
        <header data-rect="0,0,1440,64">
          <button type="button" class="open-btn" aria-expanded="false" aria-controls="dead-panel" data-rect="1280,12,120,40">Mở hộp</button>
        </header>
        <div class="overlay-host" ${tc.wrapperAttr ?? ''} style="${tc.wrapperStyle}" data-rect="480,200,480,320">
          <div id="dead-panel" class="modal" role="dialog" aria-modal="true" hidden style="${tc.panelStyle}" data-rect="480,200,480,320">
            <button type="button" class="close" aria-label="Đóng" data-rect="912,212,36,36">×</button>
            <p>Không bấm được</p>
          </div>
        </div>
      `;
      const dom = openDom(html);
      const res = await runStateMatrix(
        jsdomDeps(dom, {
          onClick: () => {
            dom.window.eval(`(() => {
              const panel = document.getElementById('dead-panel');
              panel.removeAttribute('hidden');
              document.body.style.overflow = 'hidden';
            })()`);
          },
          onKey: (key) => {
            if (key !== 'Escape') return;
            dom.window.eval(`(() => {
              document.getElementById('dead-panel').setAttribute('hidden', '');
              document.body.style.overflow = '';
            })()`);
          },
        }),
        { gradeVisualQuality: false, closeMethods: ['escape'] }
      );
      const codes = codesOf(res);
      assert.ok(codes.includes('OVERLAY_POINTER_EVENTS_NONE'), `${tc.label}: expected OVERLAY_POINTER_EVENTS_NONE, got ${codes.join(', ')}`);
      const failure = res.triggers[0]?.failures.find((f) => f.code === 'OVERLAY_POINTER_EVENTS_NONE');
      assert.strictEqual(failure?.severity, 'critical', tc.label);
    }
  });

  it('(c) non-modal disclosure (aria-expanded + aria-controls, role="region", no scroll lock, toggle hit-testable, Esc closes) does NOT report CLOSE_CONTROL_MISSING', async () => {
    const html = `
      <main data-rect="0,0,1440,900"><p>Nội dung trang chủ</p></main>
      <div class="fab-wrap" style="position:fixed;pointer-events:none;z-index:50" data-rect="1080,420,320,460">
        <div id="support-panel" class="fab-panel" role="region" aria-label="Hỗ trợ khách hàng" hidden style="position:absolute;pointer-events:auto;z-index:51;background:#fff" data-rect="1080,420,320,360">
          <a href="#hotline" style="display:block;pointer-events:auto" data-rect="1096,460,288,48">Hotline</a>
          <a href="#chat" style="display:block;pointer-events:auto" data-rect="1096,520,288,48">Chat</a>
        </div>
        <button type="button" class="fab-toggle" aria-expanded="false" aria-controls="support-panel" aria-label="Hỗ trợ" style="pointer-events:auto;z-index:51" data-rect="1352,800,48,48">
          <span class="fab-icon" data-rect="1364,812,24,24">?</span>
        </button>
      </div>
    `;
    const dom = openDom(html);
    const res = await runStateMatrix(
      jsdomDeps(dom, {
        onClick: (selector) => {
          dom.window.eval(`(() => {
            const btn = document.querySelector(${JSON.stringify(selector)});
            const panel = document.getElementById('support-panel');
            if (!btn || !panel) return;
            const opening = panel.hasAttribute('hidden');
            if (opening) { panel.removeAttribute('hidden'); btn.setAttribute('aria-expanded', 'true'); }
            else { panel.setAttribute('hidden', ''); btn.setAttribute('aria-expanded', 'false'); }
          })()`);
        },
        onKey: (key) => {
          if (key !== 'Escape') return;
          dom.window.eval(`(() => {
            document.getElementById('support-panel')?.setAttribute('hidden', '');
            const btn = document.querySelector('.fab-toggle');
            if (btn) { btn.setAttribute('aria-expanded', 'false'); btn.focus(); }
          })()`);
        },
      }),
      { gradeVisualQuality: false }
    );

    assert.strictEqual(res.triggers.length, 1);
    const codes = codesOf(res);
    assert.ok(!codes.includes('CLOSE_CONTROL_MISSING'), `non-modal disclosure with hit-testable toggle must not report CLOSE_CONTROL_MISSING, got: ${codes.join(', ')}`);
    assert.ok(!codes.includes('OVERLAY_POINTER_EVENTS_NONE'), `unexpected OVERLAY_POINTER_EVENTS_NONE: ${codes.join(', ')}`);
    assert.ok(!codes.includes('SCROLL_NOT_LOCKED'), `non-modal disclosure must not require scroll lock: ${codes.join(', ')}`);
    assert.ok(!codes.includes('FOCUS_NOT_MOVED'), `non-modal disclosure must not require focus trap: ${codes.join(', ')}`);
    assert.strictEqual(res.triggers[0]?.status, 'PASS');
    assert.strictEqual(res.summary.criticalCount, 0);
  });

  it('(d) real modals (role="dialog", role="alertdialog", aria-modal="true", <dialog>, or scroll-locking overlay covering trigger) missing close button STILL report CLOSE_CONTROL_MISSING', async () => {
    const cases: Array<{ label: string; panelTag: string; panelAttrs: string; panelRect: string; lockScroll: boolean }> = [
      {
        label: 'role="dialog" without close button (toggle uncovered)',
        panelTag: 'div',
        panelAttrs: 'role="dialog" aria-label="Thông báo"',
        panelRect: '480,220,480,280',
        lockScroll: false,
      },
      {
        label: 'role="alertdialog" without close button',
        panelTag: 'div',
        panelAttrs: 'role="alertdialog" aria-label="Cảnh báo"',
        panelRect: '480,220,480,280',
        lockScroll: false,
      },
      {
        label: 'aria-modal="true" without close button',
        panelTag: 'div',
        panelAttrs: 'role="region" aria-modal="true" aria-label="Xác nhận"',
        panelRect: '480,220,480,280',
        lockScroll: false,
      },
      {
        label: 'native <dialog> modal without close button',
        panelTag: 'dialog',
        panelAttrs: 'aria-label="Hộp thoại"',
        panelRect: '480,220,480,280',
        lockScroll: false,
      },
      {
        label: 'scroll-locking overlay covering trigger without role="dialog" or close button',
        panelTag: 'div',
        panelAttrs: 'role="region" aria-label="Bảng nổi khóa cuộn"',
        panelRect: '1080,420,340,460',
        lockScroll: true,
      },
    ];

    for (const tc of cases) {
      const html = `
        <main data-rect="0,0,1440,900"><p>Nội dung</p></main>
        <button type="button" class="open-modal" aria-expanded="false" aria-controls="real-modal" style="position:fixed;z-index:20" data-rect="1340,800,48,48">Mở</button>
        <${tc.panelTag} id="real-modal" ${tc.panelAttrs} hidden style="position:fixed;pointer-events:auto;z-index:100;background:#fff" data-rect="${tc.panelRect}">
          <h2>Tiêu đề</h2>
          <p>Không có nút đóng bên trong</p>
        </${tc.panelTag}>
      `;
      const dom = openDom(html);
      const res = await runStateMatrix(
        jsdomDeps(dom, {
          onClick: () => {
            dom.window.eval(`(() => {
              const panel = document.getElementById('real-modal');
              const btn = document.querySelector('.open-modal');
              panel.removeAttribute('hidden');
              if (panel.tagName === 'DIALOG') panel.setAttribute('open', '');
              btn.setAttribute('aria-expanded', 'true');
              if (${tc.lockScroll}) document.body.style.overflow = 'hidden';
            })()`);
          },
          onKey: (key) => {
            if (key !== 'Escape') return;
            dom.window.eval(`(() => {
              const panel = document.getElementById('real-modal');
              const btn = document.querySelector('.open-modal');
              panel.setAttribute('hidden', '');
              panel.removeAttribute('open');
              btn.setAttribute('aria-expanded', 'false');
              document.body.style.overflow = '';
              btn.focus();
            })()`);
          },
        }),
        { gradeVisualQuality: false, closeMethods: ['escape'] }
      );
      const codes = codesOf(res);
      assert.ok(codes.includes('CLOSE_CONTROL_MISSING'), `${tc.label}: expected CLOSE_CONTROL_MISSING, got ${codes.join(', ')}`);
      const failure = res.triggers[0]?.failures.find((f) => f.code === 'CLOSE_CONTROL_MISSING');
      assert.strictEqual(failure?.severity, 'critical', tc.label);
    }
  });

  it('(e) role="region" panel covering its toggle button when open (toggle hit-test misses) and lacking internal close control STILL reports CLOSE_CONTROL_MISSING', async () => {
    // Toggle sits at (1352,800,48,48) -> center (1376, 824).
    // Panel opens at (1080,500,340,360) -> covers x:[1080..1420], y:[500..860], burying the toggle at z-index 60 > 50!
    const html = `
      <main data-rect="0,0,1440,900"><p>Nội dung trang chủ</p></main>
      <div class="fab-wrap" style="position:fixed;pointer-events:none;z-index:50" data-rect="1080,500,340,360">
        <button type="button" class="fab-toggle" aria-expanded="false" aria-controls="covering-region" aria-label="Hỗ trợ" style="position:fixed;pointer-events:auto;z-index:50" data-rect="1352,800,48,48">?</button>
        <div id="covering-region" class="fab-panel" role="region" aria-label="Hỗ trợ che nút" hidden style="position:fixed;pointer-events:auto;z-index:60;background:#fff" data-rect="1080,500,340,360">
          <a href="#hotline" style="display:block;pointer-events:auto" data-rect="1096,540,288,48">Hotline</a>
        </div>
      </div>
    `;
    const dom = openDom(html);
    const res = await runStateMatrix(
      jsdomDeps(dom, {
        onClick: () => {
          dom.window.eval(`(() => {
            const panel = document.getElementById('covering-region');
            const btn = document.querySelector('.fab-toggle');
            panel.removeAttribute('hidden');
            btn.setAttribute('aria-expanded', 'true');
          })()`);
        },
        onKey: (key) => {
          if (key !== 'Escape') return;
          dom.window.eval(`(() => {
            document.getElementById('covering-region')?.setAttribute('hidden', '');
            const btn = document.querySelector('.fab-toggle');
            if (btn) { btn.setAttribute('aria-expanded', 'false'); btn.focus(); }
          })()`);
        },
      }),
      { gradeVisualQuality: false, closeMethods: ['escape'] }
    );

    assert.strictEqual(res.triggers.length, 1);
    const codes = codesOf(res);
    assert.ok(codes.includes('CLOSE_CONTROL_MISSING'), `region panel covering its own toggle must still report CLOSE_CONTROL_MISSING, got: ${codes.join(', ')}`);
    const failure = res.triggers[0]?.failures.find((f) => f.code === 'CLOSE_CONTROL_MISSING');
    assert.strictEqual(failure?.severity, 'critical');
  });
});
