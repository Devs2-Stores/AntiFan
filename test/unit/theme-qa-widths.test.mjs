import assert from 'node:assert/strict';
import test from 'node:test';
import { runThemeQaWidths } from '../../scripts/run-theme-qa-widths.mjs';

const projectId = 'project-test';
const routes = ['/', '/products/a'].map(path => ({ url: `https://shop.example${path}?themeid=123` }));
const reply = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });

// Each connection has one mutable binding, like the launcher-backed MCP proxy.
function harness({ pause, createId, changeReport, refuse, matchedProjectId = projectId, shopProjectId } = {}) {
  const events = [], calls = [], closed = [], disconnected = [];
  let sessions = 0;
  const options = {
    projectId, workspaceRoot: process.cwd(), routes,
    onProgress: event => events.push(event),
    createClient() {
      const id = ++sessions;
      const tabId = createId ? createId(id) : `owned-${id}`;
      let width, url;
      return {
        async connect() {},
        async callTool({ name, arguments: args }) {
          calls.push({ id, name, args });
          if (refuse?.(name, id)) return { ...reply({ code: 'TARGET_STALE' }), isError: true };
          if (name === 'anti.project.list') return reply({ matchedProjectId: args.shopHost ? shopProjectId : matchedProjectId });
          if (name === 'anti.browser.tabs.list') return reply([{ id: 'user-tab' }]);
          if (name === 'anti.browser.tabs.create') {
            assert.equal(args.activate, false);
            assert.equal(args.bind, true);
            url = args.url;
            return reply({ tabId });
          }
          assert.equal(args.tabId, tabId, 'no ambient or cross-lane targets');
          if (name === 'anti.browser.navigate') {
            url = args.url;
            return reply({ navigated: true, target: { tabId, projectId } });
          }
          if (name === 'browser.wait') return reply({ satisfied: true });
          if (name === 'anti.browser.set_viewport') {
            width = args.width;
            return reply({ success: true, verified: true, observedWidth: width, observedHeight: args.height });
          }
          if (name === 'theme.qa_validate') {
            assert.equal(args.expectedUrl, url);
            assert.equal(args.multiBreakpoint, false);
            assert.equal(args.profile, 'build-strict');
            if (pause) await pause;
            const report = {
              runId: `run-${id}`, target: { tabId, projectId }, viewport: { width, observedWidth: width },
              summary: { verdict: 'PASS', passed: true, criticalCount: 0, certification: 'STRUCTURAL', matrixVerdict: 'INCONCLUSIVE' },
              receipt: { written: true, path: `receipt-${id}.json` }, execution: 'COMPLETED',
            };
            changeReport?.(report, args);
            return reply(report);
          }
          if (name === 'anti.browser.tabs.close') {
            closed.push(tabId);
            return reply({ closed: true, tabId });
          }
          throw new Error(`Unexpected MCP request: ${name}`);
        },
        async close() { disconnected.push(id); },
      };
    },
  };
  return { options, events, calls, closed, disconnected };
}

test('three independent widths overlap, routes on each tab stay serial, and idle heartbeats stop after cleanup', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] });
  const gate = Promise.withResolvers();
  const h = harness({ pause: gate.promise });
  const running = runThemeQaWidths(h.options);
  await new Promise(resolve => setImmediate(resolve));
  const pending = h.calls.filter(c => c.name === 'theme.qa_validate');
  t.mock.timers.tick(10_000);
  t.mock.timers.tick(10_000);
  const beats = h.events.filter(e => e.event === 'heartbeat');
  gate.resolve();
  const result = await running;
  assert.equal(pending.length, 3);
  assert.equal(new Set(pending.map(c => c.id)).size, 3);
  assert.ok(pending.every(c => c.args.expectedUrl === routes[0].url));
  assert.equal(beats.length, 2);
  assert.equal(beats[1].completed, 0);
  assert.equal(beats[1].total, 6);
  assert.equal(beats[1].elapsedMs, 20_000);
  assert.ok(beats[1].lanes.every(l => l.stage === 'theme.qa_validate'));
  assert.equal(result.verdict, 'PASS');
  assert.equal(result.certified, false, 'three structural passes are not visual certification');
  assert.deepEqual(result.cells.map(c => [c.route, c.width]), [[1, 1440], [1, 768], [1, 375], [2, 1440], [2, 768], [2, 375]]);
  assert.deepEqual(h.closed.sort(), ['owned-1', 'owned-2', 'owned-3']);
  assert.deepEqual(h.disconnected.sort(), [1, 2, 3]);
  const count = h.events.length;
  t.mock.timers.tick(20_000);
  assert.equal(h.events.length, count);
});

test('refuses foreign projects and never resizes or closes a user tab or a duplicate binding', async () => {
  const foreign = harness({ matchedProjectId: 'different' });
  const rejected = await runThemeQaWidths(foreign.options);
  assert.equal(rejected.verdict, 'INCONCLUSIVE');
  assert.equal(foreign.calls.some(c => c.name === 'anti.browser.tabs.create'), false);
  assert.equal(foreign.disconnected.length, 3);
  const wrongShop = harness({ shopProjectId: 'different' });
  const mismatch = await runThemeQaWidths(wrongShop.options);
  assert.equal(mismatch.verdict, 'INCONCLUSIVE');
  assert.equal(wrongShop.calls.some(c => c.name === 'anti.browser.tabs.create'), false);

  const h = harness({ createId: id => id === 1 ? 'user-tab' : 'same-tab' });
  const result = await runThemeQaWidths(h.options);
  assert.equal(result.verdict, 'INCONCLUSIVE');
  const writes = h.calls.filter(c => c.name === 'anti.browser.set_viewport');
  assert.ok(writes.every(c => c.args.tabId === 'same-tab'));
  assert.ok(new Set(writes.map(c => c.id)).size <= 1);
  assert.deepEqual(h.closed, ['same-tab']);
  assert.equal(h.disconnected.length, 3);
});

test('drains all clients after refusal and reports failed cleanup without hiding a measured defect', async () => {
  const h = harness({
    refuse: (name, id) => (id === 1 && name === 'theme.qa_validate') || (id === 2 && name === 'anti.browser.tabs.close'),
    changeReport: report => {
      if (report.viewport.width === 375) Object.assign(report.summary, { passed: false, verdict: 'FAIL', criticalCount: 1 });
    },
  });
  const result = await runThemeQaWidths(h.options);
  assert.equal(result.verdict, 'FAIL');
  assert.equal(result.certified, false);
  assert.deepEqual(result.errors.map(e => e.stage).sort(), ['anti.browser.tabs.close', 'theme.qa_validate']);
  assert.ok(result.errors.every(e => e.code === 'TARGET_STALE'));
  assert.deepEqual(h.closed.sort(), ['owned-1', 'owned-3']);
  assert.equal(h.disconnected.length, 3);
});

test('wrong target, viewport drift, and missing receipt cannot produce a passing grid', async () => {
  const h = harness({ changeReport: report => {
    if (report.viewport.width === 1440) report.viewport.observedWidth = 949;
    if (report.viewport.width === 768) report.target.tabId = 'user-tab';
    if (report.viewport.width === 375) report.receipt.written = false;
  } });
  const result = await runThemeQaWidths(h.options);
  assert.equal(result.verdict, 'INCONCLUSIVE');
  assert.equal(result.certified, false);
  assert.ok(!result.cells.some(c => c.verdict === 'PASS'));
  assert.equal(h.closed.length, 3);
});

test('cancellation waits for in-flight measurements before closing and skips later routes', async () => {
  const controller = new AbortController();
  const gate = Promise.withResolvers();
  const h = harness({ pause: gate.promise });
  const running = runThemeQaWidths({ ...h.options, signal: controller.signal });
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(h.closed, []);
  gate.resolve();
  assert.equal((await running).verdict, 'INCONCLUSIVE');
  assert.equal(h.calls.some(c => c.name === 'anti.browser.navigate'), false);
  assert.equal(h.closed.length, 3);
  assert.equal(h.disconnected.length, 3);
});

test('only forwards actual comparison IDs and requires the host to certify every cell', async () => {
  const baselineViewports = Object.fromEntries(['desktop', 'tablet', 'mobile'].map(name => [name, { compareReceiptId: `vcmp_${name}` }]));
  const route = { ...routes[0], baselineViewports };
  const h = harness({ changeReport: (report, args) => {
    assert.deepEqual(args.baselineViewports, baselineViewports);
    Object.assign(report.summary, { certification: 'CERTIFIED', matrixVerdict: 'PASS' });
  } });
  const result = await runThemeQaWidths({ ...h.options, routes: [route] });
  assert.equal(result.certified, true);
  const structural = await runThemeQaWidths({ ...harness().options, routes: [route] });
  assert.equal(structural.verdict, 'INCONCLUSIVE');
  assert.equal(structural.certified, false);
  const invalid = harness();
  await assert.rejects(runThemeQaWidths({ ...invalid.options, routes: [{ ...route, baselineViewports: { desktop: { passed: true, mismatchPercent: 0 } } }] }), /compareReceiptId/);
  await assert.rejects(runThemeQaWidths({ ...invalid.options, routes: [...routes, { url: 'https://other.example/' }] }), /origin/);
  await assert.rejects(runThemeQaWidths({ ...invalid.options, routes: [...routes, { url: 'https://shop.example/?themeid=456' }] }), /theme/);
  assert.deepEqual(invalid.calls, []);
});
