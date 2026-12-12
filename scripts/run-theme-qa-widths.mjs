#!/usr/bin/env node
/**
 * node scripts/run-theme-qa-widths.mjs --project <project-id> --workspace-root <theme> --url <url> [--url <url> ...]
 * Or replace --url with --routes-file routes.json: [{url, baselineViewports?}]. A supplied
 * baselineViewports must cite real desktop/tablet/mobile compareReceiptIds for that route.
 * stdout: one JSON report. stderr: progress + heartbeat. Exit 0: requested checks passed,
 * 1: failed/incomplete, 2: bad input. A structural PASS is NOT a visual certification.
 */
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const launcher = fileURLToPath(new URL('./antifan-agent.cjs', import.meta.url));
const viewports = [
  { name: 'desktop', width: 1440, height: 900 },
  { name: 'tablet', width: 768, height: 1024 },
  { name: 'mobile', width: 375, height: 812 },
];

function validateRoutes(routes) {
  if (!Array.isArray(routes) || !routes.length) throw new Error('At least one route is required');
  let origin, theme;
  return routes.map((route, i) => {
    if (typeof route?.url !== 'string' || !URL.canParse(route.url)) throw new Error(`Invalid route ${i + 1}`);
    const url = new URL(route.url);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw new Error('Use HTTP(S) storefront URLs without credentials');
    const pin = JSON.stringify([url.searchParams.getAll('themeid'), url.searchParams.getAll('preview_theme_id')]);
    origin ??= url.origin;
    theme ??= pin;
    if (url.origin !== origin || theme !== pin) throw new Error('All routes must use the same origin and theme');
    const { baselineViewports } = route;
    if (baselineViewports === undefined) return { url: url.href };
    const receipts = {};
    for (const { name } of viewports) {
      const id = baselineViewports?.[name]?.compareReceiptId;
      if (typeof id !== 'string' || !id.trim()) throw new Error(`Route ${i + 1} requires baselineViewports.${name}.compareReceiptId`);
      receipts[name] = { compareReceiptId: id.trim() };
    }
    return { url: url.href, baselineViewports: receipts };
  });
}

function refusal(code) {
  return Object.assign(new Error(code), { code });
}

// Do not send raw RPC diagnostics (which may include URLs, cookies or page text) to the monitor.
function errorCode(error) {
  return typeof error?.code === 'string' && /^[A-Z][A-Z_0-9]{1,79}$/.test(error.code) ? error.code : 'MCP_REQUEST_FAILED';
}

async function call(client, name, args) {
  // The client timeout must outlive the host's per-tab QA lease, including teardown.
  const timeout = name === 'theme.qa_validate' ? 350_000 : 60_000;
  const reply = await client.callTool({ name, arguments: args }, undefined, { timeout });
  const text = reply.content?.find(item => item.type === 'text')?.text;
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    // Some launcher refusals arrive as "CODE: details" rather than JSON.
    const code = typeof text === 'string' && /^([A-Z][A-Z_0-9]{1,79}):/.exec(text)?.[1];
    throw refusal(reply.isError ? (code || 'MCP_REFUSED') : 'INVALID_MCP_RESPONSE');
  }
  if (reply.isError) throw refusal(errorCode(value?.code ? value : value?.error));
  return value;
}

function widthMatches(observed, requested) {
  // Same CSS rounding tolerance as ThemeQaWorkflow's VIEWPORT_MISMATCH gate.
  return Number.isFinite(observed) && Math.abs(observed - requested) <= 2;
}

function measureCell(report, lane, projectId, requiresCertification) {
  if (report?.target?.tabId !== lane.tabId || report.target.projectId !== projectId) throw refusal('TARGET_MISMATCH');
  const { summary, receipt, execution, runId } = report;
  const viewport = report.viewport ?? summary?.viewport;
  const observedWidth = viewport?.observedWidth ?? viewport?.width;
  if (!widthMatches(observedWidth, lane.width)) throw refusal('VIEWPORT_MISMATCH');
  const certified = summary?.certification === 'CERTIFIED' && summary.matrixVerdict === 'PASS';
  const passed = summary?.passed === true && summary.verdict === 'PASS' && summary.criticalCount === 0
    && execution === 'COMPLETED' && receipt?.written === true && typeof receipt.path === 'string' && receipt.path.length > 0
    && (!requiresCertification || certified);
  const failed = summary?.verdict === 'FAIL' || summary?.matrixVerdict === 'FAIL';
  return {
    route: lane.route, width: lane.width, observedWidth, tabId: lane.tabId, runId, receipt, execution,
    verdict: failed ? 'FAIL' : passed ? 'PASS' : 'INCONCLUSIVE',
    criticalCount: summary?.criticalCount, certification: summary?.certification, matrixVerdict: summary?.matrixVerdict,
  };
}

/** Three fixed workers, each with its own launcher session, mutable proxy binding and background tab. */
export async function runThemeQaWidths({
  projectId, workspaceRoot, routes, signal,
  onProgress = event => console.error(JSON.stringify(event)),
  createClient = () => new Client({ name: 'theme-qa-widths', version: '1.0.0' }),
}) {
  if (typeof projectId !== 'string' || !projectId.trim()) throw new Error('--project requires a project ID');
  if (typeof workspaceRoot !== 'string' || !workspaceRoot.trim()) throw new Error('--workspace-root requires a theme directory');
  workspaceRoot = fs.realpathSync(workspaceRoot);
  if (!fs.statSync(workspaceRoot).isDirectory()) throw new Error('--workspace-root must be a directory');
  routes = validateRoutes(routes);
  // Keep bridge discovery, not the invoking terminal's current browser authority.
  const env = { ...process.env };
  delete env.ANTIFAN_MCP_BOOTSTRAP;
  delete env.ANTIFAN_ATTACHMENT_SECRET;
  delete env.ANTIFAN_BOUND_TAB_ID;
  const shopHost = new URL(routes[0].url).hostname;
  const lanes = viewports.map(({ width }) => ({ width, route: 1, stage: 'connect' }));
  const owned = new Set();
  const cells = [], errors = [];
  const started = Date.now();
  const total = routes.length * viewports.length;
  const publish = event => onProgress({
    event, completed: cells.length, total, elapsedMs: Date.now() - started,
    lanes: lanes.map(({ width, route, stage }) => ({ width, route, stage })),
  });

  async function runLane(lane, { width, height, name }) {
    const recordError = error => errors.push({ width, route: lane.route, tabId: lane.tabId, stage: lane.stage, code: errorCode(error) });
    const client = createClient();
    const request = (tool, args) => {
      if (signal?.aborted) throw refusal('CANCELLED');
      lane.stage = tool;
      return call(client, tool, args);
    };
    try {
      if (signal?.aborted) throw refusal('CANCELLED');
      // Never fork three clients from one inherited attachment: each proxy rotates its
      // bound target on create/navigate, and the launcher owns renewal and revocation.
      await client.connect(new StdioClientTransport({
        command: process.execPath, args: [launcher, `--project=${projectId}`, 'mcp'],
        cwd: workspaceRoot, env,
      }), { timeout: 60_000 });
      const project = await request('anti.project.list', { workspacePath: workspaceRoot });
      if (project?.matchedProjectId !== projectId) throw refusal('PROJECT_MISMATCH');
      // A workspace can be bound without a registered shop. An explicit foreign
      // shop binding, however, must never be opened under this project's profile.
      const shop = await request('anti.project.list', { shopHost });
      if (shop?.matchedProjectId && shop.matchedProjectId !== projectId) throw refusal('PROJECT_MISMATCH');
      const existing = await request('anti.browser.tabs.list', { all: true });
      if (!Array.isArray(existing) || existing.some(tab => typeof (tab?.id ?? tab?.tabId) !== 'string')) throw refusal('INVALID_TAB_LIST');
      // A real URL avoids the host's idle about:blank reuse path. Never adopt or
      // clean up a pre-existing tab, even if the host returns it from create.
      const opened = await request('anti.browser.tabs.create', {
        url: routes[0].url, workspacePath: workspaceRoot, activate: false, bind: true,
      });
      const tabId = opened?.tabId;
      if (typeof tabId !== 'string' || !tabId || opened.reused === true || owned.has(tabId)
        || existing.some(tab => (tab.id ?? tab.tabId) === tabId)) throw refusal('TAB_NOT_OWNED');
      owned.add(tabId);
      lane.tabId = tabId;
      for (const [index, route] of routes.entries()) {
        lane.route = index + 1;
        if (index > 0) {
          const nav = await request('anti.browser.navigate', { tabId, url: route.url });
          if (nav?.navigated !== true || nav.target?.tabId !== tabId || nav.target.projectId !== projectId) throw refusal('NAVIGATION_FAILED');
        }
        const ready = await request('browser.wait', { tabId, condition: 'document_loaded', timeoutMs: 25_000 });
        if (ready?.satisfied !== true) throw refusal('DOCUMENT_NOT_LOADED');
        const size = await request('anti.browser.set_viewport', { tabId, width, height, mobile: name === 'mobile' });
        if (size?.success !== true || size.verified !== true || !widthMatches(size.observedWidth, width)) throw refusal('VIEWPORT_MISMATCH');
        const report = await request('theme.qa_validate', {
          tabId, workspaceRoot, expectedUrl: route.url, profile: 'build-strict', multiBreakpoint: false,
          ...(route.baselineViewports ? { baselineViewports: route.baselineViewports } : {}),
        });
        cells.push(measureCell(report, lane, projectId, Boolean(route.baselineViewports)));
        publish('progress');
      }
    } catch (error) {
      // A transport refusal can leave a request draining. Do not reuse this tab for another route.
      recordError(error);
    } finally {
      if (lane.tabId) {
        lane.stage = 'anti.browser.tabs.close';
        try {
          const closed = await call(client, lane.stage, { tabId: lane.tabId });
          if (closed?.closed !== true || closed.tabId !== lane.tabId) throw refusal('TAB_CLOSE_FAILED');
        } catch (error) {
          recordError(error);
        }
      }
      lane.stage = 'disconnect';
      try { await client.close(); } catch (error) { recordError(error); }
      lane.stage = 'done';
    }
  }

  publish('start');
  const heartbeat = setInterval(() => publish('heartbeat'), 10_000);
  try {
    const settled = await Promise.allSettled(lanes.map((lane, i) => runLane(lane, viewports[i])));
    for (const result of settled) if (result.status === 'rejected') throw result.reason;
  } finally {
    clearInterval(heartbeat);
  }
  cells.sort((a, b) => a.route - b.route || b.width - a.width);
  const passed = !signal?.aborted && !errors.length && cells.length === total && cells.every(c => c.verdict === 'PASS');
  const certified = passed && cells.every(c => c.certification === 'CERTIFIED' && c.matrixVerdict === 'PASS');
  const verdict = cells.some(c => c.verdict === 'FAIL') ? 'FAIL' : passed ? 'PASS' : 'INCONCLUSIVE';
  publish('finish');
  return { projectId, verdict, certified, total, cells, errors };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const controller = new AbortController();
  // Drain any outstanding create/QA before cleanup, rather than cancelling away its receipt.
  const stop = () => controller.abort();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    const { values } = parseArgs({ options: {
      project: { type: 'string' }, 'workspace-root': { type: 'string' },
      url: { type: 'string', multiple: true }, 'routes-file': { type: 'string' },
    } });
    if (Boolean(values.url) === Boolean(values['routes-file'])) throw new Error('Supply --url <url> [--url ...] or --routes-file <json>');
    const routes = values.url ? values.url.map(url => ({ url })) : JSON.parse(fs.readFileSync(values['routes-file'], 'utf8').replace(/^\uFEFF/, ''));
    const report = await runThemeQaWidths({ projectId: values.project, workspaceRoot: values['workspace-root'], routes, signal: controller.signal });
    console.log(JSON.stringify(report));
    process.exitCode = controller.signal.aborted ? 130 : report.verdict === 'PASS' ? 0 : 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}
