import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { ensureProjectForWorkspace } from '../../src/main/project/auto-project';
import {
  PROJECT_SHOP_BINDINGS_FILE,
  ProjectRegistry,
  ProjectShopBindingStore,
} from '../../src/main/project/project-registry';
import {
  listProjectsFromDeps,
  resolveProjectForUrlFromDeps,
  type ProjectListResult,
} from '../../src/main/project/project-routing';
import { WorkspaceCapsuleManager } from '../../src/main/project/workspace-capsule';
import { TabAmbientAuthority } from '../../src/main/browser/tab-ambient-authority';
import { TabAuthorityDirectory } from '../../src/main/browser/tab-authority-directory';
import type { NativeTabHost } from '../../src/main/browser/native-tab-host';
import type { ProjectWindowShell } from '../../src/main/browser/project-window-shell';
import { registerBrowserCapabilities } from '../../src/main/tools/browser-capabilities';
import { BrowserControlPort, type BrowserHostPort } from '../../src/main/tools/browser-control-port';
import { CapabilityCatalogue } from '../../src/main/tools/capability-catalogue';
import {
  CapabilityError,
  CONTROL_PLANE_DEFAULT_PROJECT_ID,
  makeControlPlaneId,
  type BrowserTarget,
  type CapabilityRequestContext,
  type RuntimeLease,
} from '../../src/shared/control-plane-contracts';

function makeTempProjectEnv() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-proj-routing-'));
  const configDir = path.join(tmpDir, 'config');
  const dataRoot = path.join(tmpDir, 'control-plane');
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(dataRoot, { recursive: true });

  const registry = new ProjectRegistry();
  const capsules = new WorkspaceCapsuleManager({
    filePath: path.join(configDir, 'workspace-capsules.json'),
    affiliationAuthority: { projectRegistry: registry },
  });
  const bindingsPath = path.join(configDir, PROJECT_SHOP_BINDINGS_FILE);
  const shopStore = ProjectShopBindingStore.forFile(bindingsPath);
  registry.attachShopBindingStore(shopStore);

  return {
    tmpDir,
    configDir,
    dataRoot,
    bindingsPath,
    registry,
    capsules,
    shopStore,
    cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true }),
  };
}

function makeContext(
  projectId: string,
  workspaceId = makeControlPlaneId('workspace'),
  browserTarget?: BrowserTarget,
): CapabilityRequestContext {
  const lease: RuntimeLease = {
    token: 'lease-tok',
    expiresAt: Date.now() + 60_000,
    runtimeId: 'run-routing',
    projectId,
    workspaceId,
    protocolVersion: 1,
    hostEpoch: 1,
    ownerPid: process.pid,
    issuedAt: Date.now(),
  };
  return {
    lease,
    leaseToken: 'lease-tok',
    projectId,
    workspaceId,
    runId: 'run-routing',
    attemptId: 'att-routing',
    ...(browserTarget ? { browserTarget } : {}),
    grant: 'write',
  };
}

function makeShell(projectId: string): ProjectWindowShell {
  return {
    owner: { kind: 'project', projectId },
    window: { isDestroyed: () => false },
  } as unknown as ProjectWindowShell;
}

function buildHost(overrides: Partial<BrowserHostPort> = {}): BrowserHostPort {
  return {
    getTabList: () => [],
    navigate: () => true,
    reload: () => true,
    getDom: async () => '<html></html>',
    captureScreenshot: async () => '',
    evalJs: async () => null,
    ...overrides,
  };
}

function makeFakeWindowHost(
  projectId: string,
  initialTabs: Array<{ id: string; url: string }> = [],
  onCreate?: (url?: string, activate?: boolean, options?: Record<string, unknown>) => void,
): NativeTabHost {
  const tabs = initialTabs.map((t) => ({ ...t }));
  let seq = 0;
  return {
    windowOwnerKey: () => `project:${projectId}`,
    canHostTabs: () => true,
    hasTab: (id: string) => tabs.some((t) => t.id === id),
    getTabList: () => tabs.map((t) => ({ ...t })),
    getAutomationTabId: () => null,
    getTabCapsuleId: () => undefined,
    createTab: (url?: string, activate?: boolean, options?: Record<string, unknown>) => {
      seq += 1;
      const tabId = `tab-${projectId}-${seq}`;
      tabs.push({ id: tabId, url: url || 'about:blank' });
      onCreate?.(url, activate, options);
      return tabId;
    },
  } as unknown as NativeTabHost;
}

describe('Phase 1 Item 225 — project-tab-routing', () => {
  describe('capability registration', () => {
    it('registers anti.project.list and workspacePath on tab creation tools cleanly', () => {
      const catalogue = new CapabilityCatalogue({
        runtime: { mode: 'standalone', lifecycle: 'active' },
        projectId: makeControlPlaneId('project'),
        workspaceId: makeControlPlaneId('workspace'),
        runtimeId: 'run-reg',
        hostEpoch: 1,
      });
      const port = new BrowserControlPort(buildHost({ getManagedTabIds: () => new Set() }));

      registerBrowserCapabilities(catalogue, port);

      const projectList = catalogue.get('anti.project.list');
      assert.ok(projectList, 'anti.project.list must be registered');
      assert.equal(projectList.policy.effect, 'read');
      assert.equal(projectList.policy.risk, 'read');
      assert.equal(projectList.policy.requiresBrowserTarget, false);
      assert.equal(projectList.policy.schedulerLane, 'unbounded');
      assert.deepEqual(
        Object.keys((projectList.inputSchema.properties as Record<string, unknown>) || {}).sort(),
        ['includeUnregistered', 'query', 'shopHost', 'workspacePath'],
      );

      for (const name of ['anti.browser.tabs.create', 'browser.open-tab', 'antifan_open_tab']) {
        const cap = catalogue.get(name);
        assert.ok(cap, `${name} must be registered`);
        const props = (cap.inputSchema.properties as Record<string, unknown>) || {};
        assert.ok('workspacePath' in props, `${name} exposes workspacePath`);
      }
    });
  });

  describe('ensureProjectForWorkspace ancestor resolution', () => {
    it('returns the parent project when open and cwd is a subfolder', async () => {
      const env = makeTempProjectEnv();
      const parentDir = path.join(env.tmpDir, 'themes', 'f1genz');
      const childDir = path.join(parentDir, 'Purity');
      fs.mkdirSync(childDir, { recursive: true });
      try {
        const project = env.registry.createProject('F1GENZ Themes', env.dataRoot);
        const ws = env.registry.ensureInitialWorkspace(
          project.id,
          makeControlPlaneId('workspace'),
          parentDir,
          env.dataRoot,
        );
        const cap = env.capsules.create('F1GENZ Themes', parentDir);
        env.capsules.setAffiliation(cap.id, { projectId: project.id, workspaceId: ws.id });

        const result = await ensureProjectForWorkspace(
          { registry: env.registry, capsules: env.capsules, dataRoot: env.dataRoot },
          childDir,
        );
        assert.ok(result);
        assert.equal(result.projectId, project.id);
        assert.equal(result.workspaceId, ws.id);
        assert.equal(result.created, false);
        assert.equal(result.reopened, false);
        assert.equal(env.capsules.list().length, 1);
      } finally {
        env.cleanup();
      }
    });

    it('reopens a closed parent capsule for a child subfolder without overwriting rootPath or minting a new project', async () => {
      const env = makeTempProjectEnv();
      const parentDir = path.join(env.tmpDir, 'themes', 'f1genz');
      const childDir = path.join(parentDir, 'Purity', 'sections');
      fs.mkdirSync(childDir, { recursive: true });
      try {
        const project = env.registry.createProject('F1GENZ Themes', env.dataRoot);
        const ws = env.registry.ensureInitialWorkspace(
          project.id,
          makeControlPlaneId('workspace'),
          parentDir,
          env.dataRoot,
        );
        const cap = env.capsules.create('F1GENZ Themes', parentDir);
        env.capsules.setAffiliation(cap.id, { projectId: project.id, workspaceId: ws.id });
        env.registry.closeProject(project.id);
        assert.equal(env.registry.getProject(project.id).state, 'closed');

        const result = await ensureProjectForWorkspace(
          { registry: env.registry, capsules: env.capsules, dataRoot: env.dataRoot },
          childDir,
        );
        assert.ok(result);
        assert.equal(result.projectId, project.id);
        assert.equal(result.workspaceId, ws.id);
        assert.equal(result.created, false);
        assert.equal(result.reopened, true);
        assert.equal(env.registry.getProject(project.id).state, 'open');

        const reopenedWs = env.registry.getWorkspace(ws.id, project.id);
        assert.equal(reopenedWs.state, 'attached');
        assert.equal(fs.realpathSync.native(reopenedWs.rootPath), fs.realpathSync.native(parentDir));
        assert.equal(env.capsules.list().length, 1);
        assert.equal(env.registry.listProjects().length, 1);
      } finally {
        env.cleanup();
      }
    });

    it('skips ambiguous ancestor capsules sharing a root across distinct projectIds', async () => {
      const env = makeTempProjectEnv();
      const parentDir = path.join(env.tmpDir, 'themes', 'shared-root');
      const childDir = path.join(parentDir, 'Purity');
      fs.mkdirSync(childDir, { recursive: true });
      try {
        const p1 = env.registry.createProject('Owner 1', env.dataRoot);
        const w1 = env.registry.ensureInitialWorkspace(p1.id, makeControlPlaneId('workspace'), parentDir, env.dataRoot);
        const c1 = env.capsules.create('Owner 1', parentDir);
        env.capsules.setAffiliation(c1.id, { projectId: p1.id, workspaceId: w1.id });
        env.registry.closeProject(p1.id);

        const p2 = env.registry.createProject('Owner 2', env.dataRoot);
        const w2 = env.registry.ensureInitialWorkspace(p2.id, makeControlPlaneId('workspace'), parentDir, env.dataRoot);
        const c2 = env.capsules.create('Owner 2', parentDir);
        env.capsules.setAffiliation(c2.id, { projectId: p2.id, workspaceId: w2.id });
        env.registry.closeProject(p2.id);

        const result = await ensureProjectForWorkspace(
          { registry: env.registry, capsules: env.capsules, dataRoot: env.dataRoot },
          childDir,
        );
        assert.ok(result);
        assert.notEqual(result.projectId, p1.id);
        assert.notEqual(result.projectId, p2.id);
        assert.equal(result.created, true);
      } finally {
        env.cleanup();
      }
    });
  });

  describe('anti.project.list capability', () => {
    it('filters by query, resolves workspacePath & unique/ambiguous shopHost from disk, includes unregistered capsules, and leaks no secrets', async () => {
      const env = makeTempProjectEnv();
      const f1genzDir = path.join(env.tmpDir, 'themes', 'f1genz');
      const puritySub = path.join(f1genzDir, 'Purity');
      const gacDir = path.join(env.tmpDir, 'apps', 'GacStudio');
      const strayDir = path.join(env.tmpDir, 'scratch', 'unregistered');
      fs.mkdirSync(puritySub, { recursive: true });
      fs.mkdirSync(gacDir, { recursive: true });
      fs.mkdirSync(strayDir, { recursive: true });

      try {
        const projF1 = env.registry.createProject('F1GENZ', env.dataRoot);
        const wsF1 = env.registry.ensureInitialWorkspace(
          projF1.id,
          makeControlPlaneId('workspace'),
          f1genzDir,
          env.dataRoot,
        );
        const capF1 = env.capsules.create('F1GENZ', f1genzDir);
        env.capsules.setAffiliation(capF1.id, { projectId: projF1.id, workspaceId: wsF1.id });

        const projGac = env.registry.createProject('Gac Studio', env.dataRoot);
        const wsGac = env.registry.ensureInitialWorkspace(
          projGac.id,
          makeControlPlaneId('workspace'),
          gacDir,
          env.dataRoot,
        );
        const capGac = env.capsules.create('Gac Studio', gacDir);
        env.capsules.setAffiliation(capGac.id, { projectId: projGac.id, workspaceId: wsGac.id });

        // Unregistered capsule with no projectId
        const strayCap = env.capsules.create('Stray Folder', strayDir);

        // Bind unique + ambiguous shops on disk
        env.shopStore.set(projF1.id, {
          shopId: 'haravan:purity-demo.myharavan.com',
          platform: 'haravan',
          environment: 'dev',
          storefrontDomains: ['purity-demo.myharavan.com'],
        });
        env.shopStore.set(projGac.id, {
          shopId: 'haravan:gac-demo.myharavan.com',
          platform: 'haravan',
          environment: 'staging',
          storefrontDomains: ['gac-demo.myharavan.com'],
        });

        const directory = new TabAuthorityDirectory();
        directory.register(
          makeShell(projGac.id),
          makeFakeWindowHost(projGac.id, [
            { id: 't1', url: 'https://gac-demo.myharavan.com' },
            { id: 't2', url: 'https://gac-demo.myharavan.com/cart' },
          ]),
        );

        const isKnown = (pid: string): boolean => {
          if (pid === CONTROL_PLANE_DEFAULT_PROJECT_ID) return false;
          try {
            if (env.registry.getProject(pid).state === 'open') return true;
          } catch {}
          return Boolean(directory.hostForProject(pid));
        };

        const port = new BrowserControlPort(
          buildHost({
            listProjects: (query) =>
              listProjectsFromDeps(
                {
                  registry: env.registry,
                  capsules: () => env.capsules.list(),
                  hosts: () => directory.hosts(),
                  hostForProject: (pid) => directory.hostForProject(pid),
                  listAllShopBindings: () => env.shopStore.listAll(),
                  isKnownProjectId: isKnown,
                },
                query,
              ),
          }),
        );
        const catalogue = new CapabilityCatalogue({
          runtime: { mode: 'standalone', lifecycle: 'active' },
          projectId: CONTROL_PLANE_DEFAULT_PROJECT_ID,
          workspaceId: makeControlPlaneId('workspace'),
          runtimeId: 'run-list',
          hostEpoch: 1,
        });
        registerBrowserCapabilities(catalogue, port);
        const listCap = catalogue.get('anti.project.list')!;
        const ctx = makeContext(CONTROL_PLANE_DEFAULT_PROJECT_ID);

        // 1. Default listing + liveWindow/tabCount + no unmatchedCapsules
        const allRes = (await listCap.execute({}, ctx)) as ProjectListResult;
        assert.deepEqual(allRes.liveProjectIds, [projGac.id]);
        assert.equal(allRes.projects.length, 2);
        assert.equal(allRes.unmatchedCapsules, undefined);
        const gacRow = allRes.projects.find((p) => p.projectId === projGac.id)!;
        const f1Row = allRes.projects.find((p) => p.projectId === projF1.id)!;
        assert.equal(gacRow.liveWindow, true);
        assert.equal(gacRow.tabCount, 2);
        assert.equal(f1Row.liveWindow, false);
        assert.equal(f1Row.tabCount, 0);

        // Verify zero secret-like keys anywhere in output
        const serialized = JSON.stringify(allRes);
        assert.doesNotMatch(serialized, /"(cookie|cookies|token|secret|password|authorization)"/i);

        // 2. query substring filter
        const queryRes = (await listCap.execute({ query: 'purity' }, ctx)) as ProjectListResult;
        assert.equal(queryRes.projects.length, 0);
        const byPathRes = (await listCap.execute({ query: 'f1genz' }, ctx)) as ProjectListResult;
        assert.equal(byPathRes.projects.length, 1);
        assert.equal(byPathRes.projects[0]?.projectId, projF1.id);

        // 3. workspacePath match (child Purity -> parent F1GENZ)
        const wsRes = (await listCap.execute({ workspacePath: puritySub }, ctx)) as ProjectListResult;
        assert.equal(wsRes.matchedProjectId, projF1.id);

        // 4. shopHost match with scheme/uppercase/port/path + fresh disk update
        const externalWriter = new ProjectShopBindingStore(env.bindingsPath);
        externalWriter.set(projF1.id, {
          shopId: 'haravan:fresh-purity.myharavan.com',
          platform: 'haravan',
          environment: 'dev',
          storefrontDomains: ['fresh-purity.myharavan.com'],
        });
        const shopRes = (await listCap.execute(
          { shopHost: 'HTTPS://FRESH-PURITY.MYHARAVAN.COM:443/products/ao' },
          ctx,
        )) as ProjectListResult;
        assert.equal(shopRes.matchedProjectId, projF1.id);

        // 5. Ambiguous shopHost (both projects bind shared-shop.myharavan.com) -> undefined
        externalWriter.set(projF1.id, {
          shopId: 'haravan:shared-shop.myharavan.com',
          platform: 'haravan',
          storefrontDomains: ['shared-shop.myharavan.com'],
        });
        externalWriter.set(projGac.id, {
          shopId: 'haravan:shared-shop.myharavan.com',
          platform: 'haravan',
          storefrontDomains: ['shared-shop.myharavan.com'],
        });
        const ambigRes = (await listCap.execute({ shopHost: 'shared-shop.myharavan.com' }, ctx)) as ProjectListResult;
        assert.equal(ambigRes.matchedProjectId, undefined);

        // 6. includeUnregistered: true
        const unregRes = (await listCap.execute({ includeUnregistered: true }, ctx)) as ProjectListResult;
        assert.equal(unregRes.unmatchedCapsules?.length, 1);
        assert.equal(unregRes.unmatchedCapsules?.[0]?.capsuleId, strayCap.id);
      } finally {
        env.cleanup();
      }
    });
  });

  describe('anti.browser.tabs.create project routing', () => {
    function buildRoutingHarness(env: ReturnType<typeof makeTempProjectEnv>) {
      const directory = new TabAuthorityDirectory();
      const ensureCalls: Array<{ projectId: string; visible?: boolean }> = [];
      const createCalls: Array<{ projectId?: string; url?: string; options?: Record<string, unknown> }> = [];
      const isKnown = (pid: string): boolean => {
        if (pid === CONTROL_PLANE_DEFAULT_PROJECT_ID || pid === 'default-project') return false;
        try {
          if (env.registry.getProject(pid).state === 'open') return true;
        } catch {}
        return Boolean(directory.hostForProject(pid));
      };
      const ambient = new TabAmbientAuthority({ directory });

      const host: BrowserHostPort = buildHost({
        hasTab: (tabId?: string | null) => Boolean(tabId && directory.hostForTab(tabId)),
        getTabList: () => directory.hosts().flatMap((h) => h.getTabList()),
        ensureProjectTabHost: async (projectId, opts) => {
          ensureCalls.push({ projectId, visible: opts?.visible });
          if (!isKnown(projectId)) {
            throw new CapabilityError('TARGET_REQUIRED', `Project '${projectId}' is not a known project`);
          }
          if (!directory.hostForProject(projectId)) {
            directory.register(
              makeShell(projectId),
              makeFakeWindowHost(projectId, [], (url, _act, createOpts) => {
                createCalls.push({
                  projectId: typeof createOpts?.projectId === 'string' ? createOpts.projectId : projectId,
                  url,
                  options: createOpts,
                });
              }),
            );
          }
        },
        createTab: (url, activate = false, options) => {
          const { anchorTabId, projectId, ...hostOptions } = options ?? {};
          const targetHost = ambient.hostForNewTab(anchorTabId, projectId);
          return targetHost.createTab(url, activate, projectId ? { ...hostOptions, projectId } : hostOptions);
        },
        resolveProjectForWorkspace: async (workspacePath) =>
          ensureProjectForWorkspace(
            { registry: env.registry, capsules: env.capsules, dataRoot: env.dataRoot },
            workspacePath,
          ),
        resolveProjectForUrl: (url) =>
          resolveProjectForUrlFromDeps(url, {
            listAllShopBindings: () => env.shopStore.listAll(),
            isKnownProjectId: isKnown,
          }),
      });

      const port = new BrowserControlPort(host);
      const catalogue = new CapabilityCatalogue({
        runtime: { mode: 'standalone', lifecycle: 'active' },
        projectId: CONTROL_PLANE_DEFAULT_PROJECT_ID,
        workspaceId: makeControlPlaneId('workspace'),
        runtimeId: 'run-create',
        hostEpoch: 1,
      });
      registerBrowserCapabilities(catalogue, port);
      const createCap = catalogue.get('anti.browser.tabs.create')!;
      return { directory, ensureCalls, createCalls, createCap, isKnown };
    }

    it('resolves workspacePath (closed parent capsule) to parent projectId and creates tab in parent window', async () => {
      const env = makeTempProjectEnv();
      const parentDir = path.join(env.tmpDir, 'themes', 'f1genz');
      const purityDir = path.join(parentDir, 'Purity');
      const gacDir = path.join(env.tmpDir, 'apps', 'GacStudio');
      fs.mkdirSync(purityDir, { recursive: true });
      fs.mkdirSync(gacDir, { recursive: true });
      try {
        const projF1 = env.registry.createProject('F1GENZ', env.dataRoot);
        const wsF1 = env.registry.ensureInitialWorkspace(projF1.id, makeControlPlaneId('workspace'), parentDir, env.dataRoot);
        const capF1 = env.capsules.create('F1GENZ', parentDir);
        env.capsules.setAffiliation(capF1.id, { projectId: projF1.id, workspaceId: wsF1.id });
        env.registry.closeProject(projF1.id);

        const projGac = env.registry.createProject('Gac Studio', env.dataRoot);
        env.registry.ensureInitialWorkspace(projGac.id, makeControlPlaneId('workspace'), gacDir, env.dataRoot);

        const h = buildRoutingHarness(env);
        // Live Gac Studio window is already open, F1GENZ is closed
        h.directory.register(makeShell(projGac.id), makeFakeWindowHost(projGac.id));

        const res = (await h.createCap.execute(
          { url: 'https://purity-demo.myharavan.com/', workspacePath: purityDir },
          makeContext(CONTROL_PLANE_DEFAULT_PROJECT_ID),
        )) as { tabId: string };

        assert.ok(res.tabId.startsWith(`tab-${projF1.id}-`), `expected tab in F1GENZ window, got ${res.tabId}`);
        assert.deepEqual(h.ensureCalls, [{ projectId: projF1.id, visible: true }]);
        assert.equal(h.createCalls[0]?.options?.projectId, projF1.id);
      } finally {
        env.cleanup();
      }
    });

    it('throws INVALID_ARGUMENT when workspacePath is empty, missing, or a file', async () => {
      const env = makeTempProjectEnv();
      const filePath = path.join(env.tmpDir, 'not-a-dir.txt');
      fs.writeFileSync(filePath, 'hello', 'utf8');
      try {
        const h = buildRoutingHarness(env);
        const ctx = makeContext(CONTROL_PLANE_DEFAULT_PROJECT_ID);

        for (const badPath of ['', '   ', path.join(env.tmpDir, 'does-not-exist'), filePath]) {
          await assert.rejects(
            () => Promise.resolve(h.createCap.execute({ url: 'https://shop.example/', workspacePath: badPath }, ctx)),
            (err: unknown) => err instanceof CapabilityError && err.code === 'INVALID_ARGUMENT',
            `expected INVALID_ARGUMENT for ${JSON.stringify(badPath)}`,
          );
        }
        assert.deepEqual(h.ensureCalls, []);
        assert.deepEqual(h.createCalls, []);
      } finally {
        env.cleanup();
      }
    });

    it('auto-resolves unique shop URL from ProjectShopBindingStore when projectId and workspacePath are omitted', async () => {
      const env = makeTempProjectEnv();
      const f1Dir = path.join(env.tmpDir, 'themes', 'f1genz');
      const gacDir = path.join(env.tmpDir, 'apps', 'GacStudio');
      fs.mkdirSync(f1Dir, { recursive: true });
      fs.mkdirSync(gacDir, { recursive: true });
      try {
        const projF1 = env.registry.createProject('F1GENZ', env.dataRoot);
        env.registry.ensureInitialWorkspace(projF1.id, makeControlPlaneId('workspace'), f1Dir, env.dataRoot);
        const projGac = env.registry.createProject('Gac Studio', env.dataRoot);
        env.registry.ensureInitialWorkspace(projGac.id, makeControlPlaneId('workspace'), gacDir, env.dataRoot);

        env.shopStore.set(projF1.id, {
          shopId: 'haravan:purity-shop.myharavan.com',
          platform: 'haravan',
          storefrontDomains: ['purity-shop.myharavan.com'],
        });

        const h = buildRoutingHarness(env);
        // Two project windows live — without URL matching, ambientHostOrThrow would fail closed
        h.directory.register(makeShell(projGac.id), makeFakeWindowHost(projGac.id));
        h.directory.register(
          makeShell(projF1.id),
          makeFakeWindowHost(projF1.id, [], (url, _act, opts) => {
            h.createCalls.push({ projectId: projF1.id, url, options: opts });
          }),
        );

        const res = (await h.createCap.execute(
          { url: 'https://purity-shop.myharavan.com/collections/all' },
          makeContext(CONTROL_PLANE_DEFAULT_PROJECT_ID),
        )) as { tabId: string };

        assert.ok(res.tabId.startsWith(`tab-${projF1.id}-`));
        assert.deepEqual(h.ensureCalls, [{ projectId: projF1.id, visible: true }]);
        assert.equal(h.createCalls.length, 1);
      } finally {
        env.cleanup();
      }
    });

    it('fails closed with TARGET_REQUIRED on shared hosts and ambiguous shop bindings when multiple windows are live', async () => {
      const env = makeTempProjectEnv();
      const dirA = path.join(env.tmpDir, 'a');
      const dirB = path.join(env.tmpDir, 'b');
      fs.mkdirSync(dirA, { recursive: true });
      fs.mkdirSync(dirB, { recursive: true });
      try {
        const projA = env.registry.createProject('Proj A', env.dataRoot);
        env.registry.ensureInitialWorkspace(projA.id, makeControlPlaneId('workspace'), dirA, env.dataRoot);
        const projB = env.registry.createProject('Proj B', env.dataRoot);
        env.registry.ensureInitialWorkspace(projB.id, makeControlPlaneId('workspace'), dirB, env.dataRoot);

        // Shared host explicitly bound should still be skipped by resolveProjectForUrl
        env.shopStore.set(projA.id, {
          shopId: 'haravan:accounts.haravan.com',
          platform: 'haravan',
          storefrontDomains: ['accounts.haravan.com'],
        });
        // Ambiguous shop bound to both projects
        env.shopStore.set(projA.id, {
          shopId: 'haravan:dual.myharavan.com',
          platform: 'haravan',
          storefrontDomains: ['dual.myharavan.com'],
        });
        env.shopStore.set(projB.id, {
          shopId: 'haravan:dual.myharavan.com',
          platform: 'haravan',
          storefrontDomains: ['dual.myharavan.com'],
        });

        const h = buildRoutingHarness(env);
        h.directory.register(makeShell(projA.id), makeFakeWindowHost(projA.id));
        h.directory.register(makeShell(projB.id), makeFakeWindowHost(projB.id));
        const ctx = makeContext(CONTROL_PLANE_DEFAULT_PROJECT_ID);

        for (const url of [
          'https://accounts.haravan.com/oauth/authorize',
          'https://partners.haravan.com/themes',
          'https://accounts.google.com/',
          'http://localhost:3000/',
          'https://dual.myharavan.com/',
        ]) {
          await assert.rejects(
            () => Promise.resolve(h.createCap.execute({ url }, ctx)),
            (err: unknown) =>
              err instanceof CapabilityError &&
              err.code === 'TARGET_REQUIRED' &&
              /anti\.project\.list/.test(String(err.details?.recovery)) &&
              /workspacePath/.test(String(err.details?.recovery)),
            `expected TARGET_REQUIRED for ${url}`,
          );
        }
        assert.deepEqual(h.ensureCalls, []);
        assert.deepEqual(h.createCalls, []);
      } finally {
        env.cleanup();
      }
    });

    it('keeps real authenticatedProjectId scope even when foreign workspacePath or shop url is passed', async () => {
      const env = makeTempProjectEnv();
      const dirF1 = path.join(env.tmpDir, 'themes', 'f1genz');
      const dirGac = path.join(env.tmpDir, 'apps', 'GacStudio');
      fs.mkdirSync(dirF1, { recursive: true });
      fs.mkdirSync(dirGac, { recursive: true });
      try {
        const projF1 = env.registry.createProject('F1GENZ', env.dataRoot);
        const wsF1 = env.registry.ensureInitialWorkspace(projF1.id, makeControlPlaneId('workspace'), dirF1, env.dataRoot);
        const projGac = env.registry.createProject('Gac Studio', env.dataRoot);
        const wsGac = env.registry.ensureInitialWorkspace(projGac.id, makeControlPlaneId('workspace'), dirGac, env.dataRoot);

        env.shopStore.set(projF1.id, {
          shopId: 'haravan:purity-shop.myharavan.com',
          platform: 'haravan',
          storefrontDomains: ['purity-shop.myharavan.com'],
        });

        const h = buildRoutingHarness(env);
        h.directory.register(
          makeShell(projGac.id),
          makeFakeWindowHost(projGac.id, [{ id: 'gac-tab-1', url: 'https://gac.example/' }], (url, _act, opts) => {
            h.createCalls.push({ projectId: projGac.id, url, options: opts });
          }),
        );
        h.directory.register(makeShell(projF1.id), makeFakeWindowHost(projF1.id));

        // 1. Real authenticatedProjectId without bound tab
        await h.createCap.execute(
          { url: 'https://purity-shop.myharavan.com/', workspacePath: dirF1 },
          makeContext(projGac.id, wsGac.id),
        );
        assert.deepEqual(h.ensureCalls, [{ projectId: projGac.id, visible: true }]);
        assert.equal(h.createCalls[0]?.projectId, projGac.id);
        assert.notEqual(h.createCalls[0]?.projectId, wsF1.projectId);

        // 2. Session with a live bound tab keeps the bound tab's project window
        const boundTarget: BrowserTarget = {
          projectId: projGac.id,
          workspaceId: wsGac.id,
          runtimeId: 'run-create',
          tabId: 'gac-tab-1',
          browserEpoch: 1,
          documentGeneration: 1,
        };
        await h.createCap.execute(
          { url: 'https://purity-shop.myharavan.com/', workspacePath: dirF1 },
          makeContext(projGac.id, wsGac.id, boundTarget),
        );
        assert.equal(h.createCalls.length, 2);
        assert.equal(h.createCalls[1]?.projectId, projGac.id);
      } finally {
        env.cleanup();
      }
    });
  });
});
