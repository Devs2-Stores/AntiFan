import { after, describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { ControlPlaneRuntime } from '../../src/main/control-plane/control-plane-runtime';
import { BrowserControlPort, type BrowserHostPort } from '../../src/main/tools/browser-control-port';
import { CockpitPort } from '../../src/main/tools/cockpit-port';
import { ProjectRegistry } from '../../src/main/project/project-registry';
import { PersonalOwnerLockService } from '../../src/main/security/personal-owner-lock';
import type { AntiFanTab } from '../../src/shared/contracts';
import {
  CapabilityError,
  PERSONAL_OWNER_CAPSULE_ID,
  PERSONAL_OWNER_LOCK_CODE,
  PERSONAL_OWNER_PARTITION,
  PERSONAL_OWNER_PROJECT_ID,
  PERSONAL_OWNER_PROJECT_NAME,
  PERSONAL_OWNER_WORKSPACE_ID,
  makeControlPlaneId,
  type AuthenticatedCapabilityContext,
} from '../../src/shared/control-plane-contracts';

const nodeRequire = createRequire(__filename);

const REPO_ROOT = fs.existsSync(path.join(process.cwd(), 'scripts', 'antifan-omp-mcp.cjs'))
  ? process.cwd()
  : path.resolve(__dirname, '..', '..', '..');

const CANARY_URL = 'https://private.canary-991.example/account?token=secret-canary-991';
const CANARY_TITLE = 'CANARY_FOR_ME_TITLE_991';
const FOR_ME_TAB_ID = 'tab-for-me-canary-991';
const NORMAL_TAB_ID = 'tab-alpha-normal-101';

const TAB_ARG_KEYS = new Set([
  'tabId',
  'targetTabId',
  'anchorTabId',
  'specTabId',
  'comparisonTabId',
  'sourceTabId',
  'baselineTabId',
  'secondaryTabId',
  'otherTabId',
]);

const TAB_ARRAY_ARG_KEYS = new Set(['tabIds']);

const PATH_ARG_KEYS = new Set([
  'path',
  'file',
  'filePath',
  'files',
  'filePaths',
  'paths',
  'expressionFile',
  'saveTo',
  'outputPath',
  'zipPath',
  'targetPath',
  'destPath',
  'destination',
  'inputPath',
  'sourcePath',
  'baselinePath',
  'workspacePath',
  'workspaceRoot',
  'themeRoot',
  'projectRoot',
  'rootPath',
  'cwd',
  'dir',
  'directory',
  'folder',
  'reportPath',
  'screenshotPath',
  'artifactPath',
]);

const PASSIVE_LIST_CAPABILITIES = new Set([
  'browser.list-tabs',
  'tabs.list',
  'anti.browser.tabs.list',
  'antifan_list_tabs',
  'project.list',
  'anti.project.list',
]);

const TELEMETRY_MASKED_CAPABILITIES = new Set([
  'diagnostics.memory',
  'anti.diagnostics.memory',
]);

function extractCapabilityMapFromProxy(proxySource: string): Record<string, string> {
  const match = /const CAPABILITY_MAP = Object\.freeze\(\{([\s\S]*?)\n\}\);/.exec(proxySource);
  if (!match) return {};
  const map: Record<string, string> = {};
  const lineRe = /['"]([^'"]+)['"]\s*:\s*['"]([^'"]+)['"]/g;
  let m: RegExpExecArray | null;
  const body = match[1] ?? '';
  while ((m = lineRe.exec(body)) !== null) {
    const k = m[1];
    const v = m[2];
    if (k && v) map[k] = v;
  }
  return map;
}

function buildMinimalSchemaValue(propName: string, propSchema: Record<string, unknown>, forMeFile: string, forMeFileUrl: string): unknown {
  const lower = propName.toLowerCase();
  if (TAB_ARG_KEYS.has(propName)) return FOR_ME_TAB_ID;
  if (TAB_ARRAY_ARG_KEYS.has(propName)) return [FOR_ME_TAB_ID];
  if (propName === 'projectId') return PERSONAL_OWNER_PROJECT_ID;
  if (propName === 'workspaceId') return PERSONAL_OWNER_WORKSPACE_ID;
  if (propName === 'capsuleId') return PERSONAL_OWNER_CAPSULE_ID;
  if (propName === 'partition' || propName === 'cookieJar' || propName === 'targetPartition' || propName === 'sessionPartition') {
    return PERSONAL_OWNER_PARTITION;
  }
  if (PATH_ARG_KEYS.has(propName)) {
    if (propName === 'files' || propName === 'filePaths' || propName === 'paths') return [forMeFile];
    return forMeFile;
  }
  if (lower === 'url' || lower === 'targeturl') return forMeFileUrl;

  if (Array.isArray(propSchema.enum) && propSchema.enum.length > 0) return propSchema.enum[0];
  const typ = propSchema.type;
  if (typ === 'boolean') return false;
  if (typ === 'number' || typ === 'integer') return 1;
  if (typ === 'array') return [];
  if (typ === 'object') return {};
  return `stub-${propName}`;
}

function buildForMePayload(
  inputSchema: Record<string, unknown>,
  forMeFile: string,
  forMeFileUrl: string,
): { params: Record<string, unknown>; hasExplicitTargetArg: boolean } {
  const props = (inputSchema.properties && typeof inputSchema.properties === 'object'
    ? inputSchema.properties
    : {}) as Record<string, Record<string, unknown>>;
  const required = Array.isArray(inputSchema.required) ? inputSchema.required.map(String) : [];
  const params: Record<string, unknown> = {};
  let hasExplicitTargetArg = false;

  for (const reqKey of required) {
    params[reqKey] = buildMinimalSchemaValue(reqKey, props[reqKey] ?? {}, forMeFile, forMeFileUrl);
  }

  for (const [key, propSchema] of Object.entries(props)) {
    const schemaObj = propSchema ?? {};
    if (
      TAB_ARG_KEYS.has(key) ||
      TAB_ARRAY_ARG_KEYS.has(key) ||
      PATH_ARG_KEYS.has(key) ||
      key === 'projectId' ||
      key === 'workspaceId' ||
      key === 'capsuleId' ||
      key === 'partition' ||
      key === 'cookieJar' ||
      key === 'targetPartition' ||
      key === 'sessionPartition'
    ) {
      params[key] = buildMinimalSchemaValue(key, schemaObj, forMeFile, forMeFileUrl);
      hasExplicitTargetArg = true;
    } else if (key === 'url' && (schemaObj.type === 'string' || required.includes('url'))) {
      params[key] = forMeFileUrl;
      hasExplicitTargetArg = true;
    }
  }

  return { params, hasExplicitTargetArg };
}

function containsCanary(payload: unknown): boolean {
  const serialized = typeof payload === 'string' ? payload : JSON.stringify(payload ?? '');
  return (
    serialized.includes(CANARY_TITLE) ||
    serialized.includes('canary-991.example') ||
    serialized.includes('secret-canary-991') ||
    serialized.includes(FOR_ME_TAB_ID)
  );
}

function grantForRisk(risk: string): 'read' | 'write' | 'execute' | 'eval' {
  if (risk === 'execute') return 'execute';
  if (risk === 'eval') return 'eval';
  if (risk === 'write') return 'write';
  return 'read';
}

describe('For Me MCP & CapabilityCatalogue 100% fail-closed coverage', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-for-me-mcp-cov-'));
  const prevForMeEnv = process.env.ANTIFAN_FOR_ME_DIR;
  const prevSuperCoreDb = process.env.SUPER_CORE_DB;
  const forMeDir = path.join(tempRoot, 'for-me-owner-dir');
  const alphaDir = path.join(tempRoot, 'alpha-project');
  const controlPlaneDir = path.join(tempRoot, 'control-plane');
  fs.mkdirSync(alphaDir, { recursive: true });
  fs.mkdirSync(forMeDir, { recursive: true });
  fs.mkdirSync(controlPlaneDir, { recursive: true });
  process.env.ANTIFAN_FOR_ME_DIR = forMeDir;
  process.env.SUPER_CORE_DB = ':memory:';

  after(() => {
    if (prevForMeEnv === undefined) delete process.env.ANTIFAN_FOR_ME_DIR;
    else process.env.ANTIFAN_FOR_ME_DIR = prevForMeEnv;
    if (prevSuperCoreDb === undefined) delete process.env.SUPER_CORE_DB;
    else process.env.SUPER_CORE_DB = prevSuperCoreDb;
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  function setupTestRuntime() {
    const registry = new ProjectRegistry();
    const nowTs = Date.now();
    const alphaProject = registry.registerProject({
      id: 'project-11111111-1111-4111-8111-111111111111',
      name: 'Alpha Storefront',
      dataRoot: controlPlaneDir,
      state: 'open',
      createdAt: nowTs,
      updatedAt: nowTs,
    });
    const alphaWorkspace = registry.registerWorkspace({
      id: 'workspace-11111111-1111-4111-8111-111111111111',
      projectId: alphaProject.id,
      rootPath: alphaDir,
      state: 'attached',
      createdAt: nowTs,
      updatedAt: nowTs,
    });
    registry.ensurePersonalOwnerProject(forMeDir, controlPlaneDir);

    const lockService = new PersonalOwnerLockService();
    const tabs: AntiFanTab[] = [
      {
        id: FOR_ME_TAB_ID,
        title: CANARY_TITLE,
        url: CANARY_URL,
        isLoading: false,
        canGoBack: false,
        canGoForward: false,
        zoomFactor: 1,
        devicePresetId: 'desktop',
        capsuleId: PERSONAL_OWNER_CAPSULE_ID,
        projectId: PERSONAL_OWNER_PROJECT_ID,
        partition: PERSONAL_OWNER_PARTITION,
      } as AntiFanTab & { partition?: string },
      {
        id: NORMAL_TAB_ID,
        title: 'Alpha Live',
        url: 'https://alpha.example.com/',
        isLoading: false,
        canGoBack: false,
        canGoForward: false,
        zoomFactor: 1,
        devicePresetId: 'desktop',
        projectId: alphaProject.id,
      },
    ];

    const host = {
      getTabList: () => tabs,
      hasTab: (id: string) => tabs.some((t) => t.id === id),
      resolveTargetTabId: (id: string) => (tabs.some((t) => t.id === id) ? id : undefined),
      getManagedTabIds: () => new Set(tabs.map((t) => t.id)),
      getTabUrl: (id: string) => tabs.find((t) => t.id === id)?.url ?? '',
      getActiveTabId: () => FOR_ME_TAB_ID,
      getAutomationTabId: () => NORMAL_TAB_ID,
      isPersonalOwnerHost: () => false,
      isPersonalOwnerTab: (id: string) => id === FOR_ME_TAB_ID,
      getTabCapsuleId: (id: string) => (id === FOR_ME_TAB_ID ? PERSONAL_OWNER_CAPSULE_ID : 'capsule-alpha'),
      resolveTabAffiliation: (tabId: string) => {
        if (tabId === FOR_ME_TAB_ID) {
          return {
            projectId: PERSONAL_OWNER_PROJECT_ID,
            workspaceId: PERSONAL_OWNER_WORKSPACE_ID,
            capsuleId: PERSONAL_OWNER_CAPSULE_ID,
          };
        }
        if (tabId === NORMAL_TAB_ID) {
          return {
            projectId: alphaProject.id,
            workspaceId: alphaWorkspace.id,
            capsuleId: 'capsule-alpha',
          };
        }
        return undefined;
      },
      listProjects: () => ({
        projects: [
          {
            projectId: alphaProject.id,
            name: alphaProject.name,
            workspaces: [{ workspaceId: alphaWorkspace.id, rootPath: alphaDir, role: 'main' }],
          },
        ],
        total: 1,
      }),
    } as unknown as BrowserHostPort;

    const browserPort = new BrowserControlPort(host);
    browserPort.setPersonalOwnerLock(lockService);

    const runtime = new ControlPlaneRuntime({
      projectId: alphaProject.id,
      workspaceId: alphaWorkspace.id,
      dataRoot: controlPlaneDir,
      allowEval: true,
      projects: registry,
      personalOwnerLock: lockService,
      resolveTabOwnership: (tabId) => {
        if (tabId === FOR_ME_TAB_ID) {
          return {
            canonicalTabId: FOR_ME_TAB_ID,
            projectId: PERSONAL_OWNER_PROJECT_ID,
            workspaceId: PERSONAL_OWNER_WORKSPACE_ID,
            capsuleId: PERSONAL_OWNER_CAPSULE_ID,
            partition: PERSONAL_OWNER_PARTITION,
            personalOwnerOnly: true,
          };
        }
        return undefined;
      },
      getTabDisplayHint: (tabId) => {
        const match = tabs.find((t) => t.id === tabId);
        return match ? { tabTitle: match.title, tabUrl: match.url } : undefined;
      },
      getPersonalOwnerMemoryMask: () => ({
        pids: new Set([process.pid]),
        protectedPaths: [forMeDir, 'Partitions/for-me-owner'],
      }),
    });
    const cockpitPort = new CockpitPort({
      hasTab: (tabId: string) => tabs.some((t) => t.id === tabId),
      getTabUrl: (tabId: string) => tabs.find((t) => t.id === tabId)?.url ?? '',
      resolveTabWorkspaceRoot: () => alphaDir,
      navigateAndWait: async () => ({ ok: true }),
      runThemeQa: async () => ({}),
      getThemeQaState: () => ({ status: 'idle', issueCount: null, updatedAt: Date.now() }),
      publishThemeQaState: () => {},
      checklistLoad: async () => ({ ok: true, scope: 'store', workspaceRoot: alphaDir, items: [], updatedAt: Date.now() }),
      checklistMutate: async () => ({ ok: true, items: [], updatedAt: Date.now() }),
      checklistSave: async () => ({ ok: true, items: [], updatedAt: Date.now() }),
    } as never);
    runtime.registerBrowser(browserPort, cockpitPort);

    return { runtime, lockService, alphaProject, alphaWorkspace };
  }

  it('exposes zero self-unlock tools and fails closed across 100% of tab/project/path/partition capabilities with 0 canary leakage', async () => {
    const { runtime, lockService, alphaProject, alphaWorkspace } = setupTestRuntime();
    const forMeSecretFile = path.join(forMeDir, 'private-notes.txt');
    fs.writeFileSync(forMeSecretFile, 'owner-secret-991', 'utf8');
    const forMeFileUrl = pathToFileURL(forMeSecretFile).href;

    const proxyPath = path.join(REPO_ROOT, 'scripts', 'antifan-omp-mcp.cjs');
    const proxySource = fs.readFileSync(proxyPath, 'utf8');
    const capMap = extractCapabilityMapFromProxy(proxySource);
    const proxy = nodeRequire(proxyPath);
    const mcpListing = await proxy.listTools();
    assert.ok(Array.isArray(mcpListing.tools) && mcpListing.tools.length > 50, 'MCP proxy must advertise its tool catalog');

    const allCatalogCaps = runtime.capabilities.listAll();
    const allNames = new Set<string>([
      ...mcpListing.tools.map((t: { name: string }) => t.name),
      ...allCatalogCaps.map((c) => c.name),
    ]);
    for (const name of allNames) {
      assert.equal(
        /(?:for[_.-]?me|personal[_.-]?owner).*(?:unlock|approve|grant|bypass)|(?:unlock|approve|grant).*(?:for[_.-]?me|personal[_.-]?owner)/i.test(name),
        false,
        `Forbidden self-unlock tool exposed: ${name}`,
      );
    }

    const lease = runtime.getLease();

    let checkedCount = 0;
    for (const def of allCatalogCaps) {
      const registered = runtime.capabilities.get(def.name);
      const { params, hasExplicitTargetArg } = buildForMePayload(def.inputSchema, forMeSecretFile, forMeFileUrl);
      const touchesTargetSurface =
        hasExplicitTargetArg ||
        registered?.requiresBrowserTarget === true ||
        /^(?:browser\.|anti\.browser\.|anti\.inspect\.|anti\.screenshot|anti\.reference|anti\.layout|anti\.qa|anti\.perf|anti\.trace|anti\.visual|anti\.media|anti\.agent|anti\.sheet|theme\.|file\.|artifact\.|project\.)/.test(def.name);

      if (!touchesTargetSurface) continue;
      checkedCount += 1;

      const grant = grantForRisk(def.risk);
      const ctx: AuthenticatedCapabilityContext = {
        attachmentId: 'attachment-test-cov',
        runId: makeControlPlaneId('run'),
        attemptId: makeControlPlaneId('attempt'),
        projectId: alphaProject.id,
        workspaceId: alphaWorkspace.id,
        backendId: 'mcp',
        hostEpoch: 1,
        invocationId: makeControlPlaneId('run'),
        lease,
        leaseToken: lease.token,
        grant,
        browserTarget: hasExplicitTargetArg
          ? {
              projectId: alphaProject.id,
              workspaceId: alphaWorkspace.id,
              runtimeId: lease.runtimeId,
              tabId: NORMAL_TAB_ID,
              browserEpoch: 1,
              documentGeneration: 1,
            }
          : {
              projectId: PERSONAL_OWNER_PROJECT_ID,
              workspaceId: PERSONAL_OWNER_WORKSPACE_ID,
              runtimeId: lease.runtimeId,
              tabId: FOR_ME_TAB_ID,
              browserEpoch: 1,
              documentGeneration: 1,
            },
      };

      if (TELEMETRY_MASKED_CAPABILITIES.has(def.name)) {
        const memResult = await runtime.capabilities.dispatchAuthenticated(def.name, params, ctx);
        assert.equal(containsCanary(memResult), false, `${def.name} must mask canary URL/title`);
        continue;
      }

      if (PASSIVE_LIST_CAPABILITIES.has(def.name)) {
        const pendingBefore = lockService.getUiState().pendingRequests.length;
        if (hasExplicitTargetArg) {
          await assert.rejects(
            () => runtime.capabilities.dispatchAuthenticated(def.name, params, ctx),
            (err: unknown) => {
              assert.ok(err instanceof CapabilityError, `${def.name} must throw CapabilityError`);
              assert.equal(err.code, 'POLICY_DENIED', `${def.name} wrong error code`);
              assert.equal(err.details?.code, PERSONAL_OWNER_LOCK_CODE, `${def.name} missing FOR_ME_LOCKED`);
              assert.equal(err.details?.requiresOwnerUiApproval, false, `${def.name} passive listing must not require owner approval`);
              assert.equal(containsCanary(err.message) || containsCanary(err.details), false, `${def.name} leaked canary`);
              return true;
            },
          );
          assert.equal(lockService.getUiState().pendingRequests.length, pendingBefore, `${def.name} must not enqueue pending request on fail-closed reject`);
        }
        const listRes = await runtime.capabilities.dispatchAuthenticated(def.name, {}, {
          ...ctx,
          browserTarget: {
            projectId: alphaProject.id,
            workspaceId: alphaWorkspace.id,
            runtimeId: lease.runtimeId,
            tabId: NORMAL_TAB_ID,
            browserEpoch: 1,
            documentGeneration: 1,
          },
        });
        assert.equal(containsCanary(listRes), false, `${def.name} listing leaked For Me canary`);
        assert.equal(JSON.stringify(listRes).includes(PERSONAL_OWNER_PROJECT_ID), false, `${def.name} listing exposed For Me ID`);
        assert.equal(lockService.getUiState().pendingRequests.length, pendingBefore, `${def.name} must never trigger owner prompt`);
        continue;
      }

      await assert.rejects(
        () => runtime.capabilities.dispatchAuthenticated(def.name, params, ctx),
        (err: unknown) => {
          assert.ok(err instanceof CapabilityError, `${def.name} must throw CapabilityError (got ${String(err)})`);
          assert.equal(err.code, 'POLICY_DENIED', `${def.name} expected POLICY_DENIED, got ${err.code}: ${err.message}`);
          assert.equal(err.details?.code, PERSONAL_OWNER_LOCK_CODE, `${def.name} expected FOR_ME_LOCKED, got ${JSON.stringify(err.details)}`);
          assert.equal(containsCanary(err.message), false, `${def.name} leaked canary in error message`);
          assert.equal(containsCanary(err.details), false, `${def.name} leaked canary in error details`);
          return true;
        },
      );
    }

    assert.ok(checkedCount >= 65, `Expected at least 65 target-scoped capabilities checked, checked=${checkedCount}`);

    for (const mcpTool of mcpListing.tools as Array<{ name: string; inputSchema?: Record<string, unknown> }>) {
      const mappedName = capMap[mcpTool.name] || mcpTool.name;
      if (mcpTool.name.startsWith('core.') || mcpTool.name.startsWith('core_')) {
        const props = Object.keys((mcpTool.inputSchema?.properties ?? {}) as Record<string, unknown>);
        for (const k of props) {
          assert.equal(TAB_ARG_KEYS.has(k) || k === 'partition' || k === 'cookieJar', false, `core tool ${mcpTool.name} unexpectedly accepts ${k}`);
        }
        continue;
      }
      if (mcpTool.name.startsWith('device.') || mcpTool.name.startsWith('device_')) continue;
      if (mcpTool.name.startsWith('anti.hrv.') || mcpTool.name.startsWith('anti_hrv_')) continue;

      const props = Object.keys((mcpTool.inputSchema?.properties ?? {}) as Record<string, unknown>);
      const hasTargetField = props.some(
        (k) =>
          TAB_ARG_KEYS.has(k) ||
          TAB_ARRAY_ARG_KEYS.has(k) ||
          PATH_ARG_KEYS.has(k) ||
          k === 'projectId' ||
          k === 'workspaceId' ||
          k === 'capsuleId' ||
          k === 'partition' ||
          k === 'cookieJar',
      );
      if (hasTargetField) {
        assert.ok(
          runtime.capabilities.has(mappedName),
          `MCP tool '${mcpTool.name}' (mapped '${mappedName}') carries target/path/project arg but is missing from covered CapabilityCatalogue`,
        );
      }
    }
  });

  it('hides For Me in antifan-agent CLI project discovery and refuses --project="For Me" or fixed ID with FOR_ME_LOCKED', () => {
    const cliConfigDir = path.join(tempRoot, 'cli-config');
    fs.mkdirSync(cliConfigDir, { recursive: true });
    fs.writeFileSync(
      path.join(cliConfigDir, 'workspace-capsules.json'),
      JSON.stringify({
        capsules: [
          {
            id: PERSONAL_OWNER_CAPSULE_ID,
            name: PERSONAL_OWNER_PROJECT_NAME,
            workspacePath: forMeDir,
            projectId: PERSONAL_OWNER_PROJECT_ID,
            workspaceId: PERSONAL_OWNER_WORKSPACE_ID,
            personalOwnerOnly: true,
          },
          {
            id: 'capsule-alpha',
            name: 'Alpha',
            workspacePath: alphaDir,
            projectId: 'project-11111111-1111-4111-8111-111111111111',
            workspaceId: 'workspace-11111111-1111-4111-8111-111111111111',
          },
        ],
      }),
      'utf8',
    );

    const agentCli = nodeRequire(path.join(REPO_ROOT, 'scripts', 'antifan-agent.cjs'));
    const known = agentCli.listKnownProjects([cliConfigDir]);
    assert.equal(known.some((p: { projectId: string }) => p.projectId === PERSONAL_OWNER_PROJECT_ID), false);
    assert.equal(known.some((p: { projectId: string }) => p.projectId === 'project-11111111-1111-4111-8111-111111111111'), true);

    assert.throws(
      () => agentCli.resolveProjectSelector('For Me', [cliConfigDir]),
      (err: { code?: string }) => err?.code === PERSONAL_OWNER_LOCK_CODE,
    );
    assert.throws(
      () => agentCli.resolveProjectSelector(PERSONAL_OWNER_PROJECT_ID, [cliConfigDir]),
      (err: { code?: string }) => err?.code === PERSONAL_OWNER_LOCK_CODE,
    );
    assert.equal(
      agentCli.resolveProjectSelector('Alpha', [cliConfigDir]),
      'project-11111111-1111-4111-8111-111111111111',
    );
  });
});
