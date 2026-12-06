import { after, before, describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CapabilityCatalogue } from '../../src/main/tools/capability-catalogue';
import { BrowserControlPort, type BrowserHostPort } from '../../src/main/tools/browser-control-port';
import { registerBrowserCapabilities } from '../../src/main/tools/browser-capabilities';
import { CapabilityTransportAdapter } from '../../src/main/tools/capability-transport';
import { ArtifactStore } from '../../src/main/tools/artifact-store';
import { AttachmentRegistry } from '../../src/main/run/attachment-registry';
import { AntiFanMcpServer } from '../../src/main/mcp/mcp-server';
import { buildMcpToolList, DEPRECATED_MCP_TOOL_ALIASES } from '../../src/main/mcp/mcp-tool-list';
import { resetStorefrontUnlockStateForTests } from '../../src/main/tools/storefront-unlock';
import type { ThemeQaWorkflow } from '../../src/main/qa/theme-qa-workflow';
import { getLifecycleLogPath, lifecycleLogDrained } from '../../src/main/diagnostics/main-lifecycle-log';
import { issueRuntimeLease, makeControlPlaneId, type BrowserTarget } from '../../src/shared/control-plane-contracts';

const ISOLATED_ENV_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-srv-dep-env-'));
const PREV_ENV = {
  ANTIFAN_DATA_ROOT: process.env.ANTIFAN_DATA_ROOT,
  ANTIFAN_RUNTIME_DIR: process.env.ANTIFAN_RUNTIME_DIR,
  ANTIFAN_CONFIG_DIR: process.env.ANTIFAN_CONFIG_DIR,
};
process.env.ANTIFAN_DATA_ROOT = ISOLATED_ENV_ROOT;
process.env.ANTIFAN_RUNTIME_DIR = path.join(ISOLATED_ENV_ROOT, 'runtime');
process.env.ANTIFAN_CONFIG_DIR = path.join(ISOLATED_ENV_ROOT, 'config');
fs.mkdirSync(process.env.ANTIFAN_RUNTIME_DIR, { recursive: true });
fs.mkdirSync(process.env.ANTIFAN_CONFIG_DIR, { recursive: true });

function createTestPng(width: number, height: number): Buffer {
  const buf = Buffer.alloc(33);
  buf[0] = 0x89;
  buf[1] = 0x50;
  buf[2] = 0x4e;
  buf[3] = 0x47;
  buf[4] = 0x0d;
  buf[5] = 0x0a;
  buf[6] = 0x1a;
  buf[7] = 0x0a;
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8;
  buf[25] = 2;
  return buf;
}

describe('AntiFanMcpServer deprecated alias hiding and runtime backward compatibility', () => {
  let originalElectronEntry: unknown;

  before(() => {
    const electronPath = require.resolve('electron');
    originalElectronEntry = require.cache[electronPath];
    require.cache[electronPath] = {
      id: electronPath,
      filename: electronPath,
      loaded: true,
      exports: {
        nativeImage: {
          createFromBuffer: (buf: Buffer) => ({
            getSize: () => {
              if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50) {
                return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
              }
              return { width: 800, height: 600 };
            },
            isEmpty: () => false,
            getBitmap: () => Buffer.alloc(800 * 600 * 4),
          }),
        },
      },
    } as NodeModule;
  });

  after(() => {
    const electronPath = require.resolve('electron');
    if (originalElectronEntry) {
      require.cache[electronPath] = originalElectronEntry as NodeModule;
    } else {
      delete require.cache[electronPath];
    }
    for (const [key, val] of Object.entries(PREV_ENV)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
    fs.rmSync(ISOLATED_ENV_ROOT, { recursive: true, force: true });
  });

  it('hides all 9 deprecated aliases from listTools() while executing every one and logging 1 deprecation event per call', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-srv-dep-theme-'));
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-srv-dep-data-'));
    fs.mkdirSync(path.join(root, 'layout'), { recursive: true });
    fs.writeFileSync(path.join(root, 'layout', 'theme.liquid'), '<html></html>', 'utf8');

    const projectId = makeControlPlaneId('project');
    const workspaceId = makeControlPlaneId('workspace');
    const runtimeId = makeControlPlaneId('binding');
    const lease = issueRuntimeLease(projectId, workspaceId, 60_000, 1);
    lease.runtimeId = runtimeId;

    let currentUrl = 'https://shop.myharavan.com/password';
    let unlocked = false;
    let vp = { width: 1280, height: 800, mobile: false };
    const png = createTestPng(800, 600);

    const host: BrowserHostPort = {
      getTabList: () => [{ id: 'tab-1', url: currentUrl, attached: true, customViewport: { ...vp } }],
      hasTab: (id) => id === 'tab-1',
      getActiveTabId: () => 'tab-1',
      getAutomationTabId: () => 'tab-1',
      getTabUrl: () => currentUrl,
      getDocumentGeneration: () => 1,
      getMutationRevision: () => 1,
      navigate: async () => {
        currentUrl = unlocked ? 'https://shop.myharavan.com/' : 'https://shop.myharavan.com/password';
        return true;
      },
      reload: async () => true,
      getDom: async () => '<html><body><main>Demo</main></body></html>',
      captureScreenshot: async () => png.toString('base64'),
      captureVerificationScreenshot: async () => ({
        data: png.toString('base64'),
        backend: 'cdp',
        dpr: 1,
        zoom: 1,
        cssViewport: { width: 800, height: 600 },
        cssCaptureSize: { width: 800, height: 600 },
        rasterSize: { width: 800, height: 600 },
        bytes: png.length,
        sha256: 'deadbeef',
      } as never),
      setViewportSize: (opts) => {
        vp = { width: opts.width, height: opts.height, mobile: Boolean(opts.mobile) };
        return { success: true };
      },
      readRenderSurface: async () => ({
        vw: vp.width,
        vh: vp.height,
        layoutWidth: vp.width,
        visualViewportWidth: vp.width,
        visualViewportHeight: vp.height,
        screenWidth: vp.width,
        screenHeight: vp.height,
        dpr: 1,
      } as never),
      getNetworkTracker: () => ({
        isAttached: () => true,
        isSettled: () => true,
        hasTimedOut: () => false,
        inflightCount: () => 0,
        unsettledUrls: () => [],
        awaitQuiescence: async () => ({ settled: true, timedOut: false, durationMs: 0 }),
      }) as never,
      evalJs: async (expression) => {
        const pathname = new URL(currentUrl).pathname;
        if (expression.includes('antifan:storefront-unlock:inspect')) {
          return {
            href: currentUrl,
            origin: 'https://shop.myharavan.com',
            host: 'shop.myharavan.com',
            protocol: 'https:',
            pathname,
            wallForm: pathname === '/password',
            captcha: false,
            shopifyFormType: false,
            shopifyGlobal: false,
            haravanGlobal: true,
            haravanAsset: false,
          };
        }
        if (expression.includes('antifan:storefront-unlock:submit')) {
          unlocked = true;
          return { status: 0, type: 'opaqueredirect' };
        }
        if (expression.includes('__antifan_override_')) {
          return { applied: true, id: 'alias-style', byteLength: 14, url: currentUrl, matchedElements: 1 };
        }
        if (expression.includes('clientWidth') || expression.includes('innerWidth')) {
          return {
            innerWidth: vp.width,
            innerHeight: vp.height,
            visualViewportWidth: vp.width,
            visualViewportHeight: vp.height,
            screenWidth: vp.width,
            screenHeight: vp.height,
            hasOverflow: false,
            deltaX: 0,
            culprits: [],
            clientWidth: vp.width,
          };
        }
        if (expression.includes('data-template')) return { template: 'index', sections: [] };
        if (expression.includes('performance.getEntriesByType')) {
          return { observedRequests: [], forms: [], contracts: { add: false, change: false, read: true } };
        }
        if (expression.includes('variants') || expression.includes('product')) {
          return { handle: 'demo-product', variants: [] };
        }
        return { ok: true };
      },
    };

    const workflow = {
      validate: async (input: { target: BrowserTarget }) => ({
        runId: 'run-alias',
        attemptId: 'att-alias',
        workspaceId,
        target: input.target,
        summary: { passed: true, verdict: 'PASS', totalIssues: 0, criticalCount: 0, certification: 'STRUCTURAL' },
        checklist: { layout: true, responsive: true, overflow: true, diagnostics: true, liquidClean: true, assetsValid: true, hsCompliant: true },
        artifacts: [],
        verification: 'PASS',
        execution: 'COMPLETED',
        recovery: { attempted: 0, succeeded: 0 },
        evidenceCoverage: 1,
        profile: 'audit',
        thresholdsSource: 'defaults',
        coverage: { measured: 1, expected: 1 },
        coverageFloor: 0,
        measuredRules: [],
        createdAt: Date.now(),
      }),
    } as unknown as ThemeQaWorkflow;

    const catalogue = new CapabilityCatalogue({
      runtime: { mode: 'standalone', lifecycle: 'active' },
      projectId,
      workspaceId,
      runtimeId,
      hostEpoch: 1,
      allowEval: true,
      getActiveLease: () => lease,
      resolveTabId: (id) => (id === 'tab-1' ? 'tab-1' : undefined),
      getDocumentGeneration: () => 1,
    });
    const artifactStore = new ArtifactStore({ root: path.join(dataRoot, 'artifacts') });
    registerBrowserCapabilities(catalogue, new BrowserControlPort(host, artifactStore), workflow, () => root);
    const registry = new AttachmentRegistry({ getDocumentGeneration: () => 1 }, dataRoot);
    const transport = new CapabilityTransportAdapter(catalogue, registry);
    const issued = await registry.issueAttachment(
      makeControlPlaneId('run'),
      makeControlPlaneId('attempt'),
      projectId,
      workspaceId,
      { lease, leaseToken: lease.token, hostEpoch: 1, grant: 'write', tabId: 'tab-1', backendId: 'codex' }
    );
    const mcpServer = new AntiFanMcpServer(host as never, false, transport, {
      attachmentId: issued.launch.attachmentId,
      attachmentSecret: issued.launch.secret,
      authorityRevision: issued.launch.authorityRevision,
    });

    const warns: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warns.push(args.map(String).join(' '));
    };

    resetStorefrontUnlockStateForTests();
    try {
      const builtNames = buildMcpToolList(transport, false).map((t) => t.name);
      const serverNames = (await mcpServer.listTools()).tools.map((t) => t.name);
      assert.strictEqual(new Set(serverNames).size, serverNames.length, 'no duplicate names in AntiFanMcpServer.listTools()');
      for (const [deprecated, canonical] of DEPRECATED_MCP_TOOL_ALIASES.entries()) {
        assert.ok(!builtNames.includes(deprecated), `buildMcpToolList must omit ${deprecated}`);
        assert.ok(!serverNames.includes(deprecated), `listTools must omit ${deprecated}`);
        assert.ok(builtNames.includes(canonical), `buildMcpToolList must keep ${canonical}`);
        assert.ok(serverNames.includes(canonical), `listTools must keep ${canonical}`);
      }

      const logPath = getLifecycleLogPath();
      assert.ok(logPath, 'isolated lifecycle log path must be initialized');
      await lifecycleLogDrained();
      const linesBefore = fs.existsSync(logPath)
        ? fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean).length
        : 0;

      const calls: Array<[string, Record<string, unknown>]> = [
        ['anti.theme.qa_validate', { workspaceRoot: root, waitIfBusyMs: 0 }],
        ['anti.browser.wait', { condition: 'timeout', timeoutMs: 10 }],
        ['anti.theme.unlock_storefront', { tabId: 'tab-1' }],
        ['browser.set-viewport', { width: 1024, height: 768 }],
        ['anti.theme.style_override', { tabId: 'tab-1', operation: 'apply', id: 'alias-style', css: 'body{margin:0}' }],
        ['browser.promote-baseline', {}],
        ['storefront.resolve_product', { handle: 'demo-product' }],
        ['anti.theme.debug_bundle', {}],
        ['browser.get-viewport', {}],
      ];
      assert.strictEqual(calls.length, 9);

      for (const [alias, args] of calls) {
        const res = await mcpServer.callTool(alias, args);
        assert.strictEqual(res.isError, undefined, `${alias} failed: ${res.content[0]?.text}`);
        const parsed = JSON.parse(res.content[0]?.text || '{}') as { ok?: boolean };
        assert.strictEqual(parsed.ok, true, `${alias} returned ok !== true`);
      }

      const canonicalRes = await mcpServer.callTool('browser.wait', { condition: 'timeout', timeoutMs: 10 });
      assert.strictEqual(canonicalRes.isError, undefined, `canonical browser.wait failed: ${canonicalRes.content[0]?.text}`);

      const invalidAliasRes = await mcpServer.callTool('browser.set-viewport', {});
      assert.strictEqual(invalidAliasRes.isError, true, 'hidden alias must still enforce canonical required args');
      assert.match(invalidAliasRes.content[0]?.text || '', /INVALID_ARGUMENT/);
      assert.match(invalidAliasRes.content[0]?.text || '', /width/);

      await lifecycleLogDrained();
      const newLines = fs.readFileSync(logPath, 'utf8')
        .split('\n')
        .filter(Boolean)
        .slice(linesBefore)
        .map((line) => JSON.parse(line) as { event?: string; alias?: string; canonical?: string });
      const depEvents = newLines.filter((entry) => entry.event === 'mcp.tool.deprecated_alias');
      const expectedDep = new Map<string, string>(DEPRECATED_MCP_TOOL_ALIASES.entries());
      // One warn + lifecycle entry per deprecated call (9 valid + 1 invalid required-arg test on browser.set-viewport)
      assert.strictEqual(depEvents.length, 10, `expected 10 deprecated lifecycle events, got ${JSON.stringify(depEvents)}`);
      assert.strictEqual(warns.filter((w) => w.includes('DEPRECATED tool alias')).length, 10);
      for (const [alias, canonical] of expectedDep.entries()) {
        assert.ok(
          depEvents.some((ev) => ev.alias === alias && ev.canonical === canonical),
          `lifecycle log missing deprecation event for ${alias} -> ${canonical}`
        );
        assert.ok(
          warns.some((w) => w.includes(alias) && w.includes(canonical)),
          `console.warn missing deprecation notice for ${alias} -> ${canonical}`
        );
      }
    } finally {
      console.warn = origWarn;
      resetStorefrontUnlockStateForTests();
      registry.dispose();
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(dataRoot, { recursive: true, force: true });
    }
  });
});
