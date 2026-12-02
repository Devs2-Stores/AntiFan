import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as vm from 'node:vm';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DoubleEscapeScanner, DoubleEscapeScanResult } from '../../src/main/qa/scanners/double-escape-scanner';
import { ThemeQaWorkflow } from '../../src/main/qa/theme-qa-workflow';
import { BrowserControlPort, BrowserHostPort } from '../../src/main/tools/browser-control-port';
import { TINY_PNG_BASE64, withCanonicalCapture } from './verification-capture-fixture';
import { ArtifactStore } from '../../src/main/tools/artifact-store';
import { BrowserTarget } from '../../src/shared/control-plane-contracts';

// Real defect captured on https://s2-solar-energy.myharavan.com/collections/ho-gia-dinh-hoa-luoi
// (triple-escaped merchant text, 60 hits). Verbatim so removing the detector fails this suite.
const LIVE_SOURCE_SAMPLE =
  ';nh h&#242;a lưới </h1> <p class="so-catalog-head__desc">G&amp;amp;#243;i &amp;amp;#273;i&amp;amp;#7879;n m&amp;amp;#7863;t tr&amp;amp;#7901;i h&amp;amp;#242;a l&amp;amp;#432;&amp;amp;#7903;i</p>';

describe('DoubleEscapeScanner — HTML source scan', () => {
  it('detects the real triple-escaped Solar Energy sample and locates the paragraph', () => {
    const html = `<!DOCTYPE html><html><head><title>Solar</title></head><body>${LIVE_SOURCE_SAMPLE}</body></html>`;
    const result = DoubleEscapeScanner.scanHtmlString(html);
    assert.strictEqual(result.hasGarbledText, true);
    assert.ok(result.findings.length >= 1);
    assert.ok(result.findings.every((f) => f.type === 'html_source'));
    assert.ok(result.findings.some((f) => f.message.includes('&amp;amp;#243;')));
    assert.strictEqual(result.findings[0]?.selector, 'p.so-catalog-head__desc');
    assert.ok((result.findings[0]?.snippet || '').includes('#243;'));
  });

  it('does not flag clean Vietnamese text, valid single escapes, or literal ampersands', () => {
    const html = `
      <html><body>
        <h1>Gói điện mặt trời hòa lưới 5 kWp</h1>
        <p>A &amp; B — bảng giá &amp; ưu đãi</p>
        <p>Escape hợp lệ: &#243; &#7879; và &#x1EBF;</p>
        <a href="/cart?ref=a&amp;b=2">Giỏ hàng</a>
      </body></html>`;
    const result = DoubleEscapeScanner.scanHtmlString(html);
    assert.strictEqual(result.hasGarbledText, false);
    assert.deepStrictEqual(result.findings, []);
  });

  it('ignores entity chains inside code, pre, script, textarea and comments', () => {
    const html = `
      <html><body>
        <pre>Output &amp;amp;#243; verbatim</pre>
        <code>&amp;#243;</code>
        <script>var s = "&amp;amp;#243;";</script>
        <textarea>&amp;lt;span&amp;gt;</textarea>
        <!-- legacy &amp;lt;markup&amp;gt; -->
        <p>Nội dung sạch</p>
      </body></html>`;
    const result = DoubleEscapeScanner.scanHtmlString(html);
    assert.strictEqual(result.hasGarbledText, false);
    assert.deepStrictEqual(result.findings, []);
  });

  it('ignores over-escaped sequences confined to attribute values', () => {
    const html = '<html><body><div data-html="G&amp;amp;#243;i" class="card">Nội dung sạch</div></body></html>';
    const result = DoubleEscapeScanner.scanHtmlString(html);
    assert.strictEqual(result.hasGarbledText, false);
  });

  it('collapses deeper multi-layer chains into one finding per element and sample', () => {
    const html = '<html><body><p>G&amp;amp;amp;amp;#7863;t</p></body></html>';
    const result = DoubleEscapeScanner.scanHtmlString(html);
    assert.strictEqual(result.hasGarbledText, true);
    assert.strictEqual(result.findings.length, 1);
    assert.ok(result.findings[0]?.message.includes('&amp;amp;amp;amp;#7863;'));
    assert.strictEqual(result.findings[0]?.selector, 'p');
  });

  it('flags a single double-escape layer that renders as &#NNN; residue', () => {
    const html = '<html><body><span id="price">Gi&#233; &amp;#7863;m</span></body></html>';
    const result = DoubleEscapeScanner.scanHtmlString(html);
    assert.strictEqual(result.hasGarbledText, true);
    assert.strictEqual(result.findings[0]?.selector, 'span#price');
    assert.ok(result.findings[0]?.message.includes('&amp;#7863;'));
  });
});

describe('DoubleEscapeScanner — Browser injection script', () => {
  interface MockNode {
    textContent: string;
    parentElement: {
      tagName: string;
      id: string;
      className: string;
      getAttribute: (name: string) => string | null;
      closest: (selector: string) => { matched: string } | null;
    };
  }

  function makeNode(text: string, opts: { tag: string; id?: string; className?: string; excluded?: boolean }): MockNode {
    const el = {
      tagName: opts.tag.toUpperCase(),
      id: opts.id || '',
      className: opts.className || '',
      excluded: opts.excluded === true,
    };
    return {
      textContent: text,
      parentElement: {
        tagName: el.tagName,
        id: el.id,
        className: el.className,
        getAttribute: (name: string) => (name === 'id' && el.id ? el.id : null),
        closest: (selector: string) => (el.excluded ? { matched: selector } : null),
      },
    };
  }

  function runScript(nodes: MockNode[]): DoubleEscapeScanResult {
    const scriptText = DoubleEscapeScanner.getBrowserScanScript();
    const script = new vm.Script(scriptText);

    const NodeFilter = { SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2, FILTER_SKIP: 3 };
    let idx = 0;
    let filter: { acceptNode: (node: unknown) => number } | null = null;
    const walker = {
      nextNode: (): MockNode | null => {
        while (idx < nodes.length) {
          const node = nodes[idx++];
          if (!node) continue;
          if (!filter || filter.acceptNode(node) === NodeFilter.FILTER_ACCEPT) return node;
        }
        return null;
      },
    };
    const mockDocument = {
      body: {},
      documentElement: {},
      createTreeWalker: (_root: unknown, _whatToShow: number, f?: { acceptNode: (node: unknown) => number }) => {
        filter = f || null;
        idx = 0;
        return walker;
      },
    };

    const context = vm.createContext({ document: mockDocument, NodeFilter, console: { log: () => {} } });
    return script.runInContext(context) as DoubleEscapeScanResult;
  }

  it('flags rendered entity residue in visible text nodes with selector and snippet', () => {
    const result = runScript([
      makeNode('Bảng giá điện mặt trời', { tag: 'h1' }),
      makeNode('G&#243;i &#273;i&#7879;n m&#7863;t tr&#7901;i', { tag: 'p', className: 'desc extra' }),
    ]);
    assert.strictEqual(result.hasGarbledText, true);
    assert.strictEqual(result.findings.length, 1);
    const f = result.findings[0]!;
    assert.strictEqual(f.type, 'rendered_text');
    assert.strictEqual(f.selector, 'p.desc.extra');
    assert.ok(f.message.includes('&#243;'));
    assert.ok(f.snippet?.includes('m&#7863;t'));
  });

  it('reports multi-layer &amp;amp; residue as a single rendered_text finding', () => {
    const result = runScript([makeNode('G&amp;amp;#243;i', { tag: 'span', id: 'catalog-desc' })]);
    assert.strictEqual(result.hasGarbledText, true);
    assert.strictEqual(result.findings.length, 1);
    assert.strictEqual(result.findings[0]!.selector, 'span#catalog-desc');
    assert.ok(result.findings[0]!.message.includes('&amp;amp;'));
  });

  it('does not flag clean Vietnamese text or a bare ampersand', () => {
    const result = runScript([
      makeNode('Gói điện mặt trời hòa lưới 5 kWp', { tag: 'p' }),
      makeNode('A & B — ưu đãi & quà tặng', { tag: 'div' }),
    ]);
    assert.strictEqual(result.hasGarbledText, false);
    assert.strictEqual(result.findings.length, 0);
    assert.strictEqual(result.scannedElementsCount, 1, 'the ampersand node must have been scanned, not skipped');
  });

  it('excludes code/pre/script parents even when they contain entity markup', () => {
    const result = runScript([
      makeNode('G&#243;i &#273;i&#7879;n', { tag: 'code', excluded: true }),
      makeNode('&amp;lt;span&amp;gt;', { tag: 'pre', excluded: true }),
    ]);
    assert.strictEqual(result.hasGarbledText, false);
    assert.strictEqual(result.scannedElementsCount, 0);
  });
});

describe('ThemeQaWorkflow integration — DoubleEscapeScanner', () => {
  const target: BrowserTarget = {
    projectId: 'project-12345678901234567890',
    workspaceId: 'workspace-12345678901234567890',
    runtimeId: 'binding-12345678901234567890',
    tabId: 'tab-escape-1',
    browserEpoch: 1,
    documentGeneration: 1,
  };

  function buildWorkflow(root: string, pageHtml: string): ThemeQaWorkflow {
    const mockHost: BrowserHostPort = withCanonicalCapture({
      getTabList: () => [{ id: 'tab-escape-1', url: 'https://store.example.com/' }],
      navigate: () => true,
      reload: () => true,
      getDom: async () => pageHtml,
      captureScreenshot: async () => TINY_PNG_BASE64,
      getNetworkTracker: () => ({
        isAttached: () => true,
        awaitQuiescence: async () => ({ settled: true, durationMs: 1, timedOut: false }),
      }),
      evalJs: async (expr: unknown) => {
        if (typeof expr === 'string') {
          if (expr.includes('naturalWidth') || expr.includes('img.decode')) {
            return { settled: true, brokenImages: [] };
          }
          if (expr.includes('document.fonts') || expr.includes('requestAnimationFrame')) {
            return true;
          }
        }
        return null;
      },
      getDocumentGeneration: () => 1,
      isCurrentTarget: () => true,
      getDiagnostics: () => ({ console: [], failures: [] }),
    });
    const artifactStore = new ArtifactStore({ root: path.join(root, 'artifacts') });
    const browser = new BrowserControlPort(mockHost, artifactStore);
    return new ThemeQaWorkflow({
      browser,
      artifacts: artifactStore,
      reload: () => ({ reloaded: true, target }),
      fsQuiescenceMs: 0,
    });
  }

  it('fails verdict, checklist and criticalCount when over-escaped text is present', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-workflow-escape-'));
    try {
      const pageHtml = `<!DOCTYPE html><html><head><title>Solar</title></head><body>${LIVE_SOURCE_SAMPLE}</body></html>`;
      const workflow = buildWorkflow(root, pageHtml);
      const report = await workflow.validate({
        profile: 'audit',
        runId: 'run-escape-test',
        attemptId: 'attempt-escape-test',
        workspaceRoot: root,
        target,
      });

      assert.strictEqual(report.findings?.doubleEscape?.hasGarbledText, true, 'Detailed findings must include doubleEscape result');
      assert.ok((report.findings?.doubleEscape?.findings || []).every((f) => f.type === 'html_source'));
      assert.strictEqual(report.summary.verdict, 'FAIL', 'Over-escaped text must fail the summary verdict, not just the checklist');
      assert.strictEqual(report.summary.passed, false);
      assert.strictEqual(report.checklist.diagnostics, false, 'Diagnostics checklist must be false on over-escaped text');
      assert.ok(report.summary.criticalCount >= 1, 'Critical count must include the escape finding');
      assert.ok(report.summary.totalIssues >= 1);
      const differential = report.findings?.differential;
      const listed = [...(differential?.introducedRegressions || []), ...(differential?.unclassifiedFindings || [])];
      assert.ok(
        listed.some((i) => i.category === 'double_escape'),
        'Escape findings must appear as double_escape issue items'
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('leaves doubleEscape clean on a page with valid escapes only', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-workflow-clean-'));
    try {
      const pageHtml = `<!DOCTYPE html><html><head><title>Sạch</title></head><body>
        <h1>Gói điện mặt trời &#242;a lưới</h1>
        <p>Ưu đãi A &amp; B cho đơn hàng</p>
        <pre>hướng dẫn: &amp;#243;</pre>
      </body></html>`;
      const workflow = buildWorkflow(root, pageHtml);
      const report = await workflow.validate({
        profile: 'audit',
        runId: 'run-escape-clean',
        attemptId: 'attempt-escape-clean',
        workspaceRoot: root,
        target,
      });
      assert.strictEqual(report.findings?.doubleEscape?.hasGarbledText, false);
      assert.deepStrictEqual(report.findings?.doubleEscape?.findings, []);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
