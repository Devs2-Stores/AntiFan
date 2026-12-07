import { after, beforeEach, describe, it } from 'node:test';
import { EventEmitter } from 'node:events';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { WebSocket } from 'ws';
import { BridgeServer } from '../../src/main/bridge/bridge-server';
import {
  buildPersonalOwnerCookieSetDetails,
  isPriorityPersonalAuthCookie,
  type NativeTabHost,
} from '../../src/main/browser/native-tab-host';
import { StorageLocations } from '../../src/main/config/storage-locations';
import { WorkspaceCapsuleManager } from '../../src/main/project/workspace-capsule';
import { ProjectRegistry } from '../../src/main/project/project-registry';
import { ProjectIntakeServer } from '../../src/main/project/intake-server';
import { listProjectsFromDeps } from '../../src/main/project/project-routing';
import {
  isPersonalOwnerPartition,
  isPersonalOwnerSession,
  PERSONAL_OWNER_PARTITION,
} from '../../src/main/browser/browser-session-partition';
import { LocalSessionVault } from '../../src/main/browser/local-session-vault';
import { ChromeProfileSyncManager } from '../../src/main/browser/chrome-profile-sync';
import { pruneDeadStores } from '../../src/main/browser/dead-store-cleaner';
import { BrowserControlPort, type BrowserHostPort } from '../../src/main/tools/browser-control-port';
import { WorkspaceFilePort } from '../../src/main/tools/workspace-file-port';
import {
  buildDiagnosticsMemorySnapshot,
  FOR_ME_MEMORY_MASK_LABEL,
} from '../../src/main/tools/diagnostics-capabilities';
import {
  PERSONAL_OWNER_DENY_COOLDOWN_MS,
  PERSONAL_OWNER_PENDING_TTL_MS,
  PersonalOwnerLockService,
  describeClosedTabAcrossHosts,
  derivePersonalOwnerProfilePartition,
  enforceAgentCapabilityAccess,
  formatPersonalOwnerApprovalAction,
  isPersonalOwnerPath,
  resolveEffectiveTabPartition,
  resolveTabDisplayHintFromHost,
  resolveTabOwnershipFromHost,
} from '../../src/main/security/personal-owner-lock';
import {
  CapabilityError,
  PERSONAL_OWNER_CAPSULE_ID,
  PERSONAL_OWNER_LOCK_CODE,
  PERSONAL_OWNER_PROJECT_ID,
  PERSONAL_OWNER_PROJECT_NAME,
  PERSONAL_OWNER_WORKSPACE_ID,
  makeControlPlaneId,
} from '../../src/shared/control-plane-contracts';
import type { PersonalOwnerActiveGrant } from '../../src/shared/contracts';

const REPO_ROOT = fs.existsSync(path.join(process.cwd(), 'src', 'omp-hooks', 'edit-guard-policy.ts'))
  ? process.cwd()
  : path.resolve(__dirname, '..', '..', '..');

async function httpRequestJson(
  port: number,
  method: string,
  urlPath: string,
  body?: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method,
        path: urlPath,
        headers: payload
          ? {
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(payload),
            }
          : undefined,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let parsed: Record<string, unknown> = {};
          try {
            parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
          } catch {}
          resolve({ status: res.statusCode ?? 0, body: parsed });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe('AntiFan "For Me" personal owner lock (Pha 1)', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-for-me-unit-'));
  const prevForMeDir = process.env.ANTIFAN_FOR_ME_DIR;
  let forMeDir = '';
  let alphaDir = '';

  beforeEach(() => {
    forMeDir = path.join(tempRoot, `run-${Date.now()}-${Math.random().toString(16).slice(2)}`, 'AntiFan', 'for-me');
    alphaDir = path.join(tempRoot, 'alpha-work');
    fs.mkdirSync(alphaDir, { recursive: true });
    process.env.ANTIFAN_FOR_ME_DIR = forMeDir;
  });

  after(() => {
    if (prevForMeDir === undefined) delete process.env.ANTIFAN_FOR_ME_DIR;
    else process.env.ANTIFAN_FOR_ME_DIR = prevForMeDir;
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('1. persists "For Me" outside E:\\Work without .git and refuses mutations/pruning via ProjectIntakeServer', async () => {
    const resolvedDir = StorageLocations.ensurePersonalOwnerWorkspaceDir();
    assert.equal(path.resolve(resolvedDir), path.resolve(forMeDir));
    assert.ok(fs.existsSync(resolvedDir));
    assert.equal(fs.existsSync(path.join(resolvedDir, '.git')), false);
    assert.equal(resolvedDir.toLowerCase().startsWith('e:\\work'), false);

    const cpDir = path.join(tempRoot, `cp-${Date.now()}`);
    fs.mkdirSync(cpDir, { recursive: true });
    const capsuleFile = path.join(tempRoot, `capsules-${Date.now()}.json`);
    const registry = new ProjectRegistry();
    const nowTs = Date.now();

    const capsules = new WorkspaceCapsuleManager({ filePath: capsuleFile, affiliationAuthority: { projectRegistry: registry } });
    const createdCapsule = capsules.ensurePersonalOwnerCapsule(resolvedDir);
    assert.equal(createdCapsule.id, PERSONAL_OWNER_CAPSULE_ID);
    assert.equal(createdCapsule.personalOwnerOnly, true);
    assert.equal(createdCapsule.sessionPartition, PERSONAL_OWNER_PARTITION);

    assert.throws(() => capsules.rename(PERSONAL_OWNER_CAPSULE_ID, 'Hacked'), /FOR_ME_LOCKED|locked/i);
    assert.throws(() => capsules.clearAffiliation(PERSONAL_OWNER_CAPSULE_ID), /FOR_ME_LOCKED|locked/i);
    assert.throws(() => capsules.remove(PERSONAL_OWNER_CAPSULE_ID), /FOR_ME_LOCKED|locked/i);

    capsules.compact();
    const reloadedCapsules = new WorkspaceCapsuleManager({ filePath: capsuleFile });
    const persisted = reloadedCapsules.get(PERSONAL_OWNER_CAPSULE_ID);
    assert.ok(persisted);
    assert.equal(persisted?.name, PERSONAL_OWNER_PROJECT_NAME);
    assert.equal(persisted?.personalOwnerOnly, true);

    const regResult = registry.ensurePersonalOwnerProject(resolvedDir, cpDir);
    assert.equal(regResult.project.id, PERSONAL_OWNER_PROJECT_ID);
    assert.equal(regResult.project.personalOwnerOnly, true);
    assert.equal(regResult.workspace.id, PERSONAL_OWNER_WORKSPACE_ID);
    assert.throws(() => registry.closeProject(PERSONAL_OWNER_PROJECT_ID), /FOR_ME_LOCKED|locked/i);

    const normalProj = registry.registerProject({
      id: 'project-22222222-2222-4222-8222-222222222222',
      name: 'Alpha',
      dataRoot: cpDir,
      state: 'open',
      createdAt: nowTs,
      updatedAt: nowTs,
    });
    registry.registerWorkspace({
      id: 'workspace-22222222-2222-4222-8222-222222222222',
      projectId: normalProj.id,
      rootPath: alphaDir,
      state: 'attached',
      createdAt: nowTs,
      updatedAt: nowTs,
    });

    const intake = new ProjectIntakeServer({ registry, dataRoot: cpDir, port: 0 });
    const port = await intake.start();
    try {
      const postRes = await httpRequestJson(port, 'POST', '/projects', { name: 'For Me', path: resolvedDir });
      assert.equal(postRes.status, 403);
      assert.equal(postRes.body.error || postRes.body.code, PERSONAL_OWNER_LOCK_CODE);

      const openRes = await httpRequestJson(port, 'POST', `/projects/${PERSONAL_OWNER_PROJECT_ID}/open`, { workspaceId: PERSONAL_OWNER_WORKSPACE_ID });
      assert.equal(openRes.status, 403);
      assert.equal(openRes.body.error || openRes.body.code, PERSONAL_OWNER_LOCK_CODE);

      const delProj = await httpRequestJson(port, 'DELETE', `/projects/${PERSONAL_OWNER_PROJECT_ID}`);
      assert.equal(delProj.status, 403);
      assert.equal(delProj.body.error || delProj.body.code, PERSONAL_OWNER_LOCK_CODE);

      const delWs = await httpRequestJson(port, 'DELETE', `/projects/${PERSONAL_OWNER_PROJECT_ID}/workspaces/${PERSONAL_OWNER_WORKSPACE_ID}`);
      assert.equal(delWs.status, 403);
      assert.equal(delWs.body.error || delWs.body.code, PERSONAL_OWNER_LOCK_CODE);

      // M2: GET /projects (ProjectIntakeServer.list()) must never expose For Me
      const listRes = await httpRequestJson(port, 'GET', '/projects');
      assert.equal(listRes.status, 200);
      const listedProjects = Array.isArray(listRes.body.projects) ? (listRes.body.projects as Array<{ project?: { id?: string; name?: string } }>) : [];
      assert.equal(listedProjects.some((entry) => entry.project?.id === PERSONAL_OWNER_PROJECT_ID), false);
      assert.equal(JSON.stringify(listedProjects).includes(resolvedDir), false);
      assert.equal(intake.list().some((entry) => entry.project.id === PERSONAL_OWNER_PROJECT_ID), false);

      // M2: POST /projects must block Partitions/for-me-owner and subpaths
      for (const badPartPath of [
        'C:\\Users\\Admin\\AppData\\Roaming\\AntiFan\\Partitions\\for-me-owner',
        'C:\\Users\\Admin\\AppData\\Roaming\\AntiFan\\Partitions\\for-me-owner\\IndexedDB',
      ]) {
        const partPost = await httpRequestJson(port, 'POST', '/projects', { name: 'ForMePart', path: badPartPath });
        assert.equal(partPost.status, 403);
        assert.equal(partPost.body.error || partPost.body.code, PERSONAL_OWNER_LOCK_CODE);
      }

      const staleDir = path.join(tempRoot, 'stale-proj');
      const staleProj = registry.registerProject({
        id: makeControlPlaneId('project'),
        name: 'StaleProj',
        dataRoot: cpDir,
        state: 'open',
        createdAt: nowTs,
        updatedAt: nowTs,
      });
      registry.registerWorkspace({
        id: makeControlPlaneId('workspace'),
        projectId: staleProj.id,
        rootPath: staleDir,
        state: 'attached',
        createdAt: nowTs,
        updatedAt: nowTs,
      });
      const pruneReport = intake.pruneProjects([normalProj.id]);
      assert.equal(pruneReport.closed.includes(staleProj.id), true);
      assert.equal(pruneReport.closed.includes(PERSONAL_OWNER_PROJECT_ID), false);
      assert.equal(registry.getProject(PERSONAL_OWNER_PROJECT_ID).state, 'open');
    } finally {
      intake.dispose();
    }
  });

  it('2. isolates persist:for-me-owner* partitions and excludes them from vault/external sync/cleaner flows', async () => {
    assert.equal(derivePersonalOwnerProfilePartition(undefined), PERSONAL_OWNER_PARTITION);
    assert.equal(derivePersonalOwnerProfilePartition('Default'), PERSONAL_OWNER_PARTITION);
    assert.equal(derivePersonalOwnerProfilePartition('Profile 2'), 'persist:for-me-owner-profile-2');
    assert.equal(derivePersonalOwnerProfilePartition('../Weird Name'), 'persist:for-me-owner-weird-name');

    assert.equal(isPersonalOwnerPartition(PERSONAL_OWNER_PARTITION), true);
    assert.equal(isPersonalOwnerPartition('persist:for-me-owner-profile-2'), true);
    assert.equal(isPersonalOwnerPartition('for-me-owner-profile-2'), true);
    assert.equal(isPersonalOwnerPartition('persist:profile-profile-2'), false);

    assert.deepEqual(
      resolveEffectiveTabPartition({
        isPersonalOwnerHost: true,
        requestedPartition: 'persist:profile-profile-2',
        cookieJar: 'acc-1',
        defaultPartition: 'persist:profile-profile-2',
      }),
      {
        partition: PERSONAL_OWNER_PARTITION,
        forcedPersonalOwner: true,
      },
    );
    assert.deepEqual(
      resolveEffectiveTabPartition({
        isPersonalOwnerHost: true,
        requestedPartition: 'persist:profile-profile-2',
        defaultPartition: 'persist:for-me-owner-profile-2',
      }),
      {
        partition: 'persist:for-me-owner-profile-2',
        forcedPersonalOwner: true,
      },
    );
    assert.throws(
      () =>
        resolveEffectiveTabPartition({
          isPersonalOwnerHost: false,
          requestedPartition: PERSONAL_OWNER_PARTITION,
          defaultPartition: 'persist:profile-profile-2',
        }),
      (err: unknown) => err instanceof CapabilityError && err.details?.code === PERSONAL_OWNER_LOCK_CODE,
    );
    assert.throws(
      () =>
        resolveEffectiveTabPartition({
          isPersonalOwnerHost: false,
          requestedPartition: 'persist:for-me-owner-profile-2',
          defaultPartition: 'persist:profile-profile-2',
        }),
      (err: unknown) => err instanceof CapabilityError && err.details?.code === PERSONAL_OWNER_LOCK_CODE,
    );
    assert.throws(
      () =>
        resolveEffectiveTabPartition({
          isPersonalOwnerHost: false,
          cookieJar: 'for-me-owner-profile-2',
          defaultPartition: 'persist:profile-profile-2',
        }),
      (err: unknown) => err instanceof CapabilityError && err.details?.code === PERSONAL_OWNER_LOCK_CODE,
    );

    const fakePersonalSession = {
      getStoragePath: () => path.join(tempRoot, 'Electron', 'Partitions', 'for-me-owner'),
      cookies: { get: async () => [{ name: 'SID', value: 'personal-secret' }], set: async () => {} },
    } as unknown as Electron.Session;
    const fakePersonalProfile2Session = {
      getStoragePath: () => path.join(tempRoot, 'Electron', 'Partitions', 'for-me-owner-profile-2'),
      cookies: { get: async () => [], set: async () => {} },
    } as unknown as Electron.Session;
    assert.equal(isPersonalOwnerSession(fakePersonalSession), true);
    assert.equal(isPersonalOwnerSession(fakePersonalProfile2Session), true);

    const vaultExport = await LocalSessionVault.getInstance().exportVaultToFile(
      fakePersonalProfile2Session,
      path.join(tempRoot, 'vault.enc'),
    );
    assert.equal(vaultExport.success, false);
    assert.match(vaultExport.error ?? '', /FOR_ME_LOCKED|for-me-owner|For Me/i);

    const syncManager = ChromeProfileSyncManager.getInstance();
    const prevActiveProfileId = syncManager.activeProfileId;
    const prevChromePath = (syncManager as unknown as { chromeUserDataPath: string }).chromeUserDataPath;
    const fakeChromeRoot = path.join(tempRoot, 'fake-chrome-for-me');
    fs.mkdirSync(path.join(fakeChromeRoot, 'Default'), { recursive: true });
    fs.mkdirSync(path.join(fakeChromeRoot, 'Profile 2'), { recursive: true });
    fs.writeFileSync(
      path.join(fakeChromeRoot, 'Profile 2', 'Bookmarks'),
      JSON.stringify({ roots: { bookmark_bar: { children: [{ type: 'url', name: 'Private', url: 'https://private.example/' }] } } }),
      'utf8',
    );
    (syncManager as unknown as { chromeUserDataPath: string }).chromeUserDataPath = fakeChromeRoot;
    syncManager.activeProfileId = 'Default';
    try {
      const blockedSyncRes = await syncManager.syncProfile('Profile 2', fakePersonalProfile2Session);
      assert.equal(blockedSyncRes.success, false);
      assert.match(blockedSyncRes.message, /FOR_ME_LOCKED|for-me-owner|For Me/i);
      assert.equal(syncManager.activeProfileId, 'Default', 'Failed FOR_ME_LOCKED sync must never change global activeProfileId');

      const origHydrate = (syncManager as unknown as { hydrateCookiesViaOwnedChrome: unknown }).hydrateCookiesViaOwnedChrome;
      (syncManager as unknown as { hydrateCookiesViaOwnedChrome: () => Promise<{ count: number; message: string }> }).hydrateCookiesViaOwnedChrome =
        async () => ({ count: 0, message: '' });
      try {
        const oneWaySyncRes = await syncManager.syncProfile('Profile 2', fakePersonalProfile2Session, {
          allowPersonalOwnerTarget: true,
          preserveGlobalActiveProfile: true,
        });
        assert.equal(oneWaySyncRes.success, true);
        assert.equal(oneWaySyncRes.bookmarksCount, 1);
        assert.equal(syncManager.activeProfileId, 'Default', 'For Me profile sync must preserve global activeProfileId');
      } finally {
        (syncManager as unknown as { hydrateCookiesViaOwnedChrome: unknown }).hydrateCookiesViaOwnedChrome = origHydrate;
      }
    } finally {
      syncManager.activeProfileId = prevActiveProfileId;
      (syncManager as unknown as { chromeUserDataPath: string }).chromeUserDataPath = prevChromePath;
    }

    const userData = path.join(tempRoot, 'electron-user-data');
    const cleanCfgDir = path.join(tempRoot, 'electron-config');
    const forMePartDir = path.join(userData, 'Partitions', 'for-me-owner');
    const forMeProfile2Dir = path.join(userData, 'Partitions', 'for-me-owner-profile-2');
    const junkPartName = 'capsule-capsule-99999999-9999-4999-8999-999999999999';
    const junkPartDir = path.join(userData, 'Partitions', junkPartName);
    fs.mkdirSync(forMePartDir, { recursive: true });
    fs.mkdirSync(forMeProfile2Dir, { recursive: true });
    fs.mkdirSync(junkPartDir, { recursive: true });
    fs.mkdirSync(cleanCfgDir, { recursive: true });
    fs.writeFileSync(path.join(forMePartDir, 'Cookies'), 'keep', 'utf8');
    fs.writeFileSync(path.join(forMeProfile2Dir, 'Cookies'), 'keep-p2', 'utf8');
    fs.writeFileSync(path.join(junkPartDir, 'Cookies'), 'prune', 'utf8');
    const oldSec = Date.now() / 1000 - 40 * 86_400;
    fs.utimesSync(forMePartDir, oldSec, oldSec);
    fs.utimesSync(forMeProfile2Dir, oldSec, oldSec);
    fs.utimesSync(junkPartDir, oldSec, oldSec);

    const cleanup = pruneDeadStores({
      profileDir: userData,
      configDir: cleanCfgDir,
      livePartitions: ['persist:profile-profile-2'],
    });
    assert.ok(fs.existsSync(forMePartDir), 'Partitions/for-me-owner must never be pruned');
    assert.ok(fs.existsSync(forMeProfile2Dir), 'Partitions/for-me-owner-profile-2 must never be pruned');
    assert.ok(!fs.existsSync(junkPartDir), 'stale non-personal partition should be pruned');
    assert.equal(cleanup.deletedPartitions.includes('for-me-owner'), false);
    assert.equal(cleanup.deletedPartitions.includes('for-me-owner-profile-2'), false);
    assert.equal(cleanup.deletedPartitions.includes(junkPartName), true);
  });

  it('3. omits "For Me" from tab/project listings without prompting and masks renderer memory telemetry', async () => {
    const lockService = new PersonalOwnerLockService();
    const forMeTabId = 'tab-for-me-301';
    const normalTabId = 'tab-alpha-302';
    const alphaProjectId = 'project-33333333-3333-4333-8333-333333333333';
    const tabs = [
      {
        id: forMeTabId,
        title: 'Secret Personal Banking',
        url: 'https://bank.example.com/private',
        isLoading: false,
        canGoBack: false,
        canGoForward: false,
        zoomFactor: 1,
        devicePresetId: 'desktop',
        capsuleId: PERSONAL_OWNER_CAPSULE_ID,
        projectId: PERSONAL_OWNER_PROJECT_ID,
      },
      {
        id: normalTabId,
        title: 'Normal Store',
        url: 'https://store.example.com/',
        isLoading: false,
        canGoBack: false,
        canGoForward: false,
        zoomFactor: 1,
        devicePresetId: 'desktop',
        projectId: alphaProjectId,
      },
    ];
    const host = {
      getTabList: () => tabs,
      getManagedTabIds: () => new Set(tabs.map((t) => t.id)),
      isPersonalOwnerHost: () => false,
      isPersonalOwnerTab: (id: string) => id === forMeTabId,
    } as unknown as BrowserHostPort;
    const port = new BrowserControlPort(host);
    port.setPersonalOwnerLock(lockService);

    const rows = port.listTabs({ scope: 'project', projectId: alphaProjectId }) as Array<{ id?: string }>;
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.id, normalTabId);
    assert.equal(JSON.stringify(rows).includes('Secret Personal Banking'), false);
    assert.equal(lockService.getUiState().pendingRequests.length, 0);

    const cpDir = path.join(tempRoot, `cp-list-${Date.now()}`);
    const reg = new ProjectRegistry();
    const nowTs = Date.now();
    reg.ensurePersonalOwnerProject(forMeDir, cpDir);
    const alpha = reg.registerProject({
      id: alphaProjectId,
      name: 'Alpha',
      dataRoot: cpDir,
      state: 'open',
      createdAt: nowTs,
      updatedAt: nowTs,
    });
    reg.registerWorkspace({
      id: makeControlPlaneId('workspace'),
      projectId: alpha.id,
      rootPath: alphaDir,
      state: 'attached',
      createdAt: nowTs,
      updatedAt: nowTs,
    });
    const tmpCapMgr = new WorkspaceCapsuleManager({ filePath: path.join(tempRoot, `caps-list-${Date.now()}.json`) });
    const forMeCap = tmpCapMgr.ensurePersonalOwnerCapsule(forMeDir);
    const listed = listProjectsFromDeps({
      registry: reg,
      capsules: () => [forMeCap],
      hosts: () => [],
      hostForProject: () => undefined,
      listAllShopBindings: () => ({}),
      isKnownProjectId: () => true,
    });
    assert.equal(listed.projects.some((p) => p.projectId === PERSONAL_OWNER_PROJECT_ID), false);
    assert.ok(listed.projects.some((p) => p.projectId === alpha.id));

    const maskedPid = 91901;
    const snapshot = await buildDiagnosticsMemorySnapshot(
      { topN: 10 },
      undefined,
      {
        getAppMetrics: () => [
          {
            pid: maskedPid,
            type: 'Tab',
            name: 'Tab: YouTube Personal Video - Private',
            serviceName: 'for-me-owner',
            cpu: { percentCPUUsage: 4.5 },
            memory: { workingSetSize: 256 * 1024, privateBytes: 200 * 1024 },
          },
          {
            pid: 91902,
            type: 'Tab',
            name: 'Tab: Alpha Storefront',
            cpu: { percentCPUUsage: 1.5 },
            memory: { workingSetSize: 128 * 1024, privateBytes: 100 * 1024 },
          },
        ],
        snapshotOsProcesses: async () => [
          {
            pid: maskedPid,
            ppid: process.pid,
            rssBytes: 256 * 1024 * 1024,
            privateBytes: 200 * 1024 * 1024,
            cmd: 'electron.exe --user-data-dir=Partitions/for-me-owner https://private.youtube.com/watch?v=1',
            cpuPercent: 4.5,
          },
        ],
        getPersonalOwnerMemoryMask: () => ({
          pids: new Set([maskedPid]),
          protectedPaths: [forMeDir],
        }),
      },
    );
    const serializedMem = JSON.stringify(snapshot);
    assert.equal(serializedMem.includes('YouTube Personal'), false);
    assert.equal(serializedMem.includes('private.youtube.com'), false);
    assert.equal(serializedMem.includes('for-me-owner'), false);
    const forMeProc = snapshot.electron.processes.find((p) => p.pid === maskedPid);
    assert.ok(forMeProc);
    assert.equal(forMeProc?.name, FOR_ME_MEMORY_MASK_LABEL);
    assert.equal(forMeProc?.memory.workingSetKb, 256 * 1024);
    assert.equal(forMeProc?.memory.rssMb, 256);
    assert.equal(forMeProc?.memory.privateMb, 200);
    assert.equal(snapshot.topProcesses.items.find((n) => n.pid === maskedPid)?.cmd, FOR_ME_MEMORY_MASK_LABEL);
    lockService.dispose();
  });

  it('4. grants temporary access ONLY via owner UI in RAM with 15/20(default)/30m TTL, dedupe, lock-now, and restart wipe', () => {
    let clock = 1_000_000;
    const lock = new PersonalOwnerLockService({ now: () => clock });

    const ownership = (tabId: string) =>
      tabId === 'tab-fm-1' || tabId === 'tab-fm-2'
        ? { canonicalTabId: tabId, projectId: PERSONAL_OWNER_PROJECT_ID, partition: PERSONAL_OWNER_PARTITION, personalOwnerOnly: true }
        : undefined;

    const r1 = lock.requestApproval({
      attachmentId: 'att-agent-1',
      agentLabel: 'omp-agent',
      agentPid: 4242,
      capability: 'anti.inspect.snapshot',
      tabId: 'tab-fm-1',
      tabTitle: 'My Video',
      tabUrl: 'https://video.example',
    });
    assert.equal(r1.request?.retryCount, 1);
    const r2 = lock.requestApproval({
      attachmentId: 'att-agent-1',
      agentLabel: 'omp-agent',
      agentPid: 4242,
      capability: 'anti.inspect.snapshot',
      tabId: 'tab-fm-1',
    });
    assert.equal(r2.request?.retryCount, 2);
    assert.equal(r2.request?.id, r1.request?.id);
    assert.equal(lock.getUiState().pendingRequests.length, 1);

    assert.equal(lock.denyRequest(r1.request!.id).ok, true);
    const suppressed = lock.requestApproval({
      attachmentId: 'att-agent-1',
      capability: 'anti.inspect.snapshot',
      tabId: 'tab-fm-1',
    });
    assert.equal(suppressed.deniedRecently, true);
    assert.equal(suppressed.request, undefined);

    clock += PERSONAL_OWNER_DENY_COOLDOWN_MS + 1;
    const reAsked = lock.requestApproval({
      attachmentId: 'att-agent-1',
      agentLabel: 'omp-agent',
      agentPid: 4242,
      capability: 'anti.inspect.snapshot',
      tabId: 'tab-fm-1',
    });
    assert.ok(reAsked.request);

    const approvedDefault = lock.approveRequest(reAsked.request!.id);
    assert.equal(approvedDefault.ok, true);
    if (!approvedDefault.ok) throw new Error('expected ok');
    assert.equal(approvedDefault.grant.durationMinutes, 20);
    assert.equal(approvedDefault.grant.expiresAt, clock + 20 * 60_000);

    enforceAgentCapabilityAccess({
      capabilityName: 'anti.inspect.snapshot',
      params: { tabId: 'tab-fm-1' },
      context: { attachmentId: 'att-agent-1' },
      lockService: lock,
      resolveTabOwnership: ownership,
    });

    for (const bad of [
      { cap: 'anti.inspect.snapshot', tabId: 'tab-fm-2', att: 'att-agent-1' },
      { cap: 'anti.browser.navigate', tabId: 'tab-fm-1', att: 'att-agent-1' },
      { cap: 'anti.inspect.snapshot', tabId: 'tab-fm-1', att: 'att-agent-2' },
    ]) {
      assert.throws(
        () =>
          enforceAgentCapabilityAccess({
            capabilityName: bad.cap,
            params: { tabId: bad.tabId },
            context: { attachmentId: bad.att },
            lockService: lock,
            resolveTabOwnership: ownership,
          }),
        (err: unknown) => err instanceof CapabilityError && err.details?.code === PERSONAL_OWNER_LOCK_CODE,
      );
    }

    clock += 1_000;
    const req15 = lock.requestApproval({ attachmentId: 'att-agent-1', capability: 'anti.browser.evaluate', tabId: 'tab-fm-1' });
    const grant15 = lock.approveRequest(req15.request!.id, 15);
    assert.equal(grant15.ok, true);
    assert.equal((grant15 as { ok: true; grant: PersonalOwnerActiveGrant }).grant.durationMinutes, 15);
    clock += 15 * 60_000;
    assert.equal(lock.hasValidGrant({ attachmentId: 'att-agent-1', capability: 'anti.browser.evaluate', tabId: 'tab-fm-1' }), false);

    const req30 = lock.requestApproval({ attachmentId: 'att-agent-1', capability: 'anti.browser.reload', tabId: 'tab-fm-1' });
    const grant30 = lock.approveRequest(req30.request!.id, 30);
    assert.equal(grant30.ok, true);
    assert.equal((grant30 as { ok: true; grant: PersonalOwnerActiveGrant }).grant.durationMinutes, 30);

    const revoked = lock.revokeAllGrants();
    assert.ok(revoked.revokedCount >= 2);
    assert.equal(lock.getUiState().activeGrants.length, 0);
    assert.throws(
      () =>
        enforceAgentCapabilityAccess({
          capabilityName: 'anti.browser.reload',
          params: { tabId: 'tab-fm-1' },
          context: { attachmentId: 'att-agent-1' },
          lockService: lock,
          resolveTabOwnership: ownership,
        }),
      (err: unknown) => err instanceof CapabilityError && err.details?.code === PERSONAL_OWNER_LOCK_CODE,
    );

    const reqPending = lock.requestApproval({ attachmentId: 'att-agent-3', capability: 'anti.browser.reload', tabId: 'tab-fm-1' });
    const freshLockAfterRestart = new PersonalOwnerLockService({ now: () => clock });
    assert.equal(freshLockAfterRestart.getUiState().activeGrants.length, 0);
    assert.equal(freshLockAfterRestart.getUiState().pendingRequests.length, 0);
    clock += PERSONAL_OWNER_PENDING_TTL_MS + 1;
    assert.equal(lock.approveRequest(reqPending.request!.id, 20).ok, false);

    // S1: callers with missing/empty attachmentId fail closed directly without queuing a pending request
    const pendingCountBefore = lock.getUiState().pendingRequests.length;
    for (const emptyAttachment of [undefined, '', '   ']) {
      assert.equal(
        lock.requestApproval({
          attachmentId: emptyAttachment,
          capability: 'anti.browser.evaluate',
          tabId: 'tab-fm-1',
        }).request,
        undefined,
      );
      assert.throws(
        () =>
          enforceAgentCapabilityAccess({
            capabilityName: 'anti.browser.evaluate',
            params: { tabId: 'tab-fm-1' },
            context: emptyAttachment !== undefined ? { attachmentId: emptyAttachment } : undefined,
            lockService: lock,
            resolveTabOwnership: ownership,
          }),
        (err: unknown) =>
          err instanceof CapabilityError &&
          err.code === 'POLICY_DENIED' &&
          err.details?.code === PERSONAL_OWNER_LOCK_CODE &&
          err.details?.requiresOwnerUiApproval === false,
      );
    }
    assert.equal(lock.getUiState().pendingRequests.length, pendingCountBefore);
    lock.dispose();
  });

  it('5. confines file/path parameters and enforces OMP edit-guard REFUSED_FOR_ME_LOCKED', async () => {
    const resolvedDir = StorageLocations.ensurePersonalOwnerWorkspaceDir();
    const secretFile = path.join(resolvedDir, 'bank.txt');
    fs.writeFileSync(secretFile, 'top-secret', 'utf8');

    assert.equal(isPersonalOwnerPath(secretFile), true);
    assert.equal(isPersonalOwnerPath('C:\\Users\\Admin\\AppData\\Roaming\\AntiFan\\Partitions\\for-me-owner\\Cookies'), true);
    assert.equal(isPersonalOwnerPath('C:\\Users\\Admin\\AppData\\Roaming\\AntiFan\\Partitions\\for-me-owner-profile-2\\Cookies'), true);
    assert.equal(
      isPersonalOwnerPath('D:\\CustomRoot\\Partitions\\for-me-owner-profile-2\\Cookies', { partitionsDir: 'D:\\CustomRoot\\Partitions' }),
      true,
    );
    assert.equal(isPersonalOwnerPath(pathToFileURL(secretFile).href), true);
    assert.equal(isPersonalOwnerPath(path.join(alphaDir, 'theme.liquid')), false);

    const filePort = new WorkspaceFilePort();
    assert.throws(
      () => filePort.read(resolvedDir, 'bank.txt'),
      (err: unknown) => err instanceof CapabilityError && err.details?.code === PERSONAL_OWNER_LOCK_CODE,
    );
    assert.throws(
      () =>
        enforceAgentCapabilityAccess({
          capabilityName: 'file.read',
          params: { path: path.relative(alphaDir, secretFile) },
          callerWorkspaceRoot: alphaDir,
          forMeDir: resolvedDir,
        }),
      (err: unknown) => err instanceof CapabilityError && err.details?.code === PERSONAL_OWNER_LOCK_CODE,
    );

    const hookSrcDir = path.join(REPO_ROOT, 'src', 'omp-hooks');
    const hookTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-guard-forme-'));
    try {
      for (const mod of ['edit-mode', 'theme-paths', 'edit-guard-policy']) {
        const src = fs
          .readFileSync(path.join(hookSrcDir, `${mod}.ts`), 'utf8')
          .replace(/from "\.\/(edit-mode|theme-paths|edit-guard-policy)"/g, 'from "./$1.mts"');
        fs.writeFileSync(path.join(hookTmpDir, `${mod}.mts`), src, 'utf8');
      }
      const policy = (await import(pathToFileURL(path.join(hookTmpDir, 'edit-guard-policy.mts')).href)) as {
        REFUSAL_CODES: Record<string, string>;
        planPersonalOwnerPathAccess: (
          tool: unknown,
          input: Record<string, unknown> | undefined,
          targets?: readonly string[],
          env?: NodeJS.ProcessEnv,
        ) => { decision: 'allow' | 'block'; code: string; reason: string };
      };
      const block1 = policy.planPersonalOwnerPathAccess('read', { path: secretFile }, [secretFile]);
      assert.equal(block1.decision, 'block');
      assert.equal(block1.code, policy.REFUSAL_CODES.PERSONAL_OWNER_LOCKED);

      const block2 = policy.planPersonalOwnerPathAccess('bash', {
        command: 'cat "%APPDATA%\\AntiFan\\Partitions\\for-me-owner\\Cookies"',
      });
      assert.equal(block2.decision, 'block');
      assert.equal(block2.code, 'REFUSED_FOR_ME_LOCKED');

      const allowNormal = policy.planPersonalOwnerPathAccess('read', { path: 'E:/Work/customizes/demo/layout/theme.liquid' }, [
        'E:/Work/customizes/demo/layout/theme.liquid',
      ]);
      assert.equal(allowNormal.decision, 'allow');

      // M1: bash/eval commands targeting AntiFan\for-me or Partitions\for-me-owner with empty env ({}) must be blocked
      const emptyEnv: NodeJS.ProcessEnv = {};
      const blockedBashWithEmptyEnv = [
        'ls "C:\\Users\\Admin\\AppData\\Roaming\\AntiFan\\for-me"',
        "ls 'C:\\Users\\Admin\\AppData\\Roaming\\AntiFan\\for-me'",
        'Get-ChildItem C:\\Users\\Admin\\AppData\\Roaming\\AntiFan\\for-me -Force',
        'cd %APPDATA%\\AntiFan\\for-me; dir',
        'ls "C:\\Users\\Admin\\AppData\\Roaming\\AntiFan\\Partitions\\for-me-owner"',
        'cd %APPDATA%\\AntiFan\\Partitions\\for-me-owner; dir',
        'type C:\\Users\\Admin\\AppData\\Roaming\\AntiFan\\for-me\\Cookies | findstr a',
      ];
      for (const cmd of blockedBashWithEmptyEnv) {
        const res = policy.planPersonalOwnerPathAccess('bash', { command: cmd }, [], emptyEnv);
        assert.equal(res.decision, 'block', `Expected M1 block for: ${cmd}`);
        assert.equal(res.code, 'REFUSED_FOR_ME_LOCKED', `Expected REFUSED_FOR_ME_LOCKED for: ${cmd}`);
      }
      const blockedEval = policy.planPersonalOwnerPathAccess(
        'eval',
        { code: 'require("node:fs").readdirSync("C:\\\\Users\\\\Admin\\\\AppData\\\\Roaming\\\\AntiFan\\\\for-me")' },
        [],
        emptyEnv,
      );
      assert.equal(blockedEval.decision, 'block');
      assert.equal(blockedEval.code, 'REFUSED_FOR_ME_LOCKED');

      // Non-regression: worktree name containing antifan-for-me-owner-lock stays allowed
      assert.equal(
        policy.planPersonalOwnerPathAccess(
          'bash',
          { command: 'ls "C:\\Users\\Admin\\orca\\workspaces\\AntiFan\\antifan-for-me-owner-lock"' },
          [],
          emptyEnv,
        ).decision,
        'allow',
      );
    } finally {
      fs.rmSync(hookTmpDir, { recursive: true, force: true });
    }
  });

  it('6. preserves non-regression on ordinary projects while For Me stays locked', () => {
    const filePort = new WorkspaceFilePort();
    const okFile = path.join(alphaDir, 'snippet.liquid');
    fs.writeFileSync(okFile, '<div>ok</div>', 'utf8');
    const res = filePort.read(alphaDir, 'snippet.liquid');
    assert.equal(res.content, '<div>ok</div>');

    const lock = new PersonalOwnerLockService();
    enforceAgentCapabilityAccess({
      capabilityName: 'anti.browser.navigate',
      params: { tabId: 'tab-alpha-1', url: 'https://alpha.example.com' },
      context: { attachmentId: 'att-alpha' },
      lockService: lock,
      resolveTabOwnership: (tabId) => ({
        canonicalTabId: tabId,
        projectId: 'project-33333333-3333-4333-8333-333333333333',
        partition: 'persist:profile-profile-2',
        personalOwnerOnly: false,
      }),
    });
    assert.equal(lock.getUiState().pendingRequests.length, 0);
    lock.dispose();
  });

  it('7. locks BridgeServer extension grants, setTabHost, /api/cookies/import, /api/screenshot, and getStatus for For Me', async () => {
    class FakeBridgeHost extends EventEmitter {
      constructor(
        private readonly tabs: Array<Record<string, unknown>>,
        private readonly activeId: string,
        private readonly isPersonal = false,
      ) {
        super();
      }
      getTabList() { return this.tabs; }
      getActiveTabId() { return this.activeId; }
      hasTab(id: string) { return this.tabs.some((t) => t.id === id); }
      isPersonalOwnerHost() { return this.isPersonal; }
      isPersonalOwnerTab(id: string) { return this.isPersonal || id === 'tab-fm-bridge'; }
      isValidCapsulePartition(p: string) { return Boolean(p); }
      getPartitionSession(p: string) {
        const sub = p === PERSONAL_OWNER_PARTITION ? 'for-me-owner' : p.replace(/^persist:/, '');
        return { getStoragePath: () => path.join(tempRoot, 'Partitions', sub) };
      }
      getTabSession(id: string) {
        const sub = id === 'tab-fm-bridge' ? 'for-me-owner' : 'profile-profile-2';
        return { getStoragePath: () => path.join(tempRoot, 'Partitions', sub) };
      }
      async captureScreenshot() { return Buffer.from('normal-shot').toString('base64'); }
    }

    const normalHost = new FakeBridgeHost([
      { id: 'tab-normal-1', url: 'https://normal.example.com/', title: 'Normal Tab', projectId: 'project-33333333-3333-4333-8333-333333333333' },
      { id: 'tab-fm-bridge', url: 'https://secret-for-me.example.com/', title: 'Secret For Me', projectId: PERSONAL_OWNER_PROJECT_ID, capsuleId: PERSONAL_OWNER_CAPSULE_ID },
    ], 'tab-fm-bridge', false);

    const forMeHost = new FakeBridgeHost([
      { id: 'tab-fm-host-only', url: 'https://secret-for-me-win.example.com/', title: 'Secret Win', projectId: PERSONAL_OWNER_PROJECT_ID },
    ], 'tab-fm-host-only', true);

    const bridge = new BridgeServer(normalHost as unknown as NativeTabHost, 0, false);
    const port = await bridge.start();
    const authHeaders = { Authorization: `Bearer ${bridge.getToken()}`, 'Content-Type': 'application/json' };
    try {
      assert.throws(
        () => bridge.issueExtensionGrant(PERSONAL_OWNER_PARTITION),
        (err: unknown) => err instanceof CapabilityError && err.details?.code === PERSONAL_OWNER_LOCK_CODE,
      );

      bridge.setTabHost(forMeHost as unknown as NativeTabHost);

      const status = bridge.getStatus();
      assert.equal(status.tabCount, 1);
      assert.equal(status.activeTabId, 'tab-normal-1');

      const cookiePartRes = await fetch(`http://127.0.0.1:${port}/api/cookies/import`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ partition: PERSONAL_OWNER_PARTITION, cookies: [] }),
      });
      assert.equal(cookiePartRes.status, 403);
      const cookiePartBody = (await cookiePartRes.json()) as { code?: string; error?: string };
      assert.equal(cookiePartBody.code || cookiePartBody.error, PERSONAL_OWNER_LOCK_CODE);

      const cookieTabRes = await fetch(`http://127.0.0.1:${port}/api/cookies/import`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ tabId: 'tab-fm-bridge', cookies: [] }),
      });
      assert.equal(cookieTabRes.status, 403);

      const shotRes = await fetch(`http://127.0.0.1:${port}/api/screenshot`, { headers: { Authorization: `Bearer ${bridge.getToken()}` } });
      assert.equal(shotRes.status, 403);
      const shotBody = (await shotRes.json()) as { code?: string };
      assert.equal(shotBody.code, PERSONAL_OWNER_LOCK_CODE);
    } finally {
      bridge.dispose();
    }
  });

  it('8. canonicalizes positional tab aliases (#1) for ownership/hints and filters For Me from describeClosedTab', () => {
    const forMeHost = {
      isPersonalOwnerHost: () => true,
      isPersonalOwnerTab: () => true,
      resolveTargetTabId: (id?: string | null) => (id === '#1' || id === '1' ? 'tab-fm-real-1' : undefined),
      getTabList: () => [
        {
          id: 'tab-fm-real-1',
          title: 'Private Owner Watch',
          url: 'https://private.video.example/watch?v=42',
          projectId: PERSONAL_OWNER_PROJECT_ID,
          capsuleId: PERSONAL_OWNER_CAPSULE_ID,
        },
        {
          id: 'tab-fm-real-2',
          title: 'Private Docs',
          url: 'https://docs.private.example',
          projectId: PERSONAL_OWNER_PROJECT_ID,
          capsuleId: PERSONAL_OWNER_CAPSULE_ID,
        },
      ],
      getClosedTabInfo: (id: string) => (id === 'tab-fm-closed-1' ? { url: 'https://private.bank.example', title: 'Closed Private Tab' } : undefined),
    };
    const normalHost = {
      isPersonalOwnerHost: () => false,
      isPersonalOwnerTab: () => false,
      resolveTargetTabId: (id?: string | null) => id ?? undefined,
      getTabList: () => [{ id: 'tab-normal-closed-holder', title: 'Alpha', url: 'https://alpha.example.com' }],
      getClosedTabInfo: (id: string) => (id === 'tab-normal-closed-1' ? { url: 'https://alpha.example.com/closed', title: 'Alpha Closed' } : undefined),
    };

    const resolvedAlias = resolveTabOwnershipFromHost('#1', forMeHost);
    assert.ok(resolvedAlias);
    assert.equal(resolvedAlias?.canonicalTabId, 'tab-fm-real-1');
    assert.equal(resolvedAlias?.personalOwnerOnly, true);

    const hintAlias = resolveTabDisplayHintFromHost('#1', forMeHost);
    assert.deepEqual(hintAlias, {
      tabTitle: 'Private Owner Watch',
      tabUrl: 'https://private.video.example/watch?v=42',
    });

    // Grant granted via alias #1 must bind to canonical tab-fm-real-1 and NEVER transfer when #1 later shifts to tab-fm-real-2
    const lock = new PersonalOwnerLockService();
    try {
      enforceAgentCapabilityAccess({
        capabilityName: 'anti.browser.navigate',
        params: { tabId: '#1' },
        context: { attachmentId: 'att-alias-test' },
        lockService: lock,
        resolveTabOwnership: (tid) => resolveTabOwnershipFromHost(tid, forMeHost),
        getTabDisplayHint: (tid) => resolveTabDisplayHintFromHost(tid, forMeHost),
      });
      assert.fail('Expected FOR_ME_LOCKED');
    } catch (err) {
      assert.ok(err instanceof CapabilityError && err.details?.code === PERSONAL_OWNER_LOCK_CODE);
    }
    const pending = lock.getUiState().pendingRequests;
    assert.equal(pending.length, 1);
    assert.equal(pending[0]?.tabId, 'tab-fm-real-1');
    assert.equal(pending[0]?.tabTitle, 'Private Owner Watch');
    assert.equal(pending[0]?.tabUrl, 'https://private.video.example/watch?v=42');
    const approved = lock.approveRequest(pending[0]!.id, 20);
    assert.equal(approved.ok, true);

    // Simulate closing tab-fm-real-1 so alias #1 now resolves to tab-fm-real-2
    let currentFirstTab = 'tab-fm-real-2';
    const shiftedHost = {
      ...forMeHost,
      resolveTargetTabId: (id?: string | null) => (id === '#1' ? currentFirstTab : id ?? undefined),
    };
    assert.throws(
      () =>
        enforceAgentCapabilityAccess({
          capabilityName: 'anti.browser.navigate',
          params: { tabId: '#1' },
          context: { attachmentId: 'att-alias-test' },
          lockService: lock,
          resolveTabOwnership: (tid) => resolveTabOwnershipFromHost(tid, shiftedHost),
          getTabDisplayHint: (tid) => resolveTabDisplayHintFromHost(tid, shiftedHost),
        }),
      (err: unknown) => err instanceof CapabilityError && err.details?.code === PERSONAL_OWNER_LOCK_CODE,
    );
    lock.dispose();

    // describeClosedTabAcrossHosts ignores For Me closed tabs while returning normal closed tabs
    assert.equal(describeClosedTabAcrossHosts('tab-fm-closed-1', [forMeHost, normalHost]), undefined);
    assert.deepEqual(describeClosedTabAcrossHosts('tab-normal-closed-1', [forMeHost, normalHost]), {
      url: 'https://alpha.example.com/closed',
      title: 'Alpha Closed',
    });
  });

  it('9. blocks agentMove/agentTrajectory, prevents spoofed p.attachmentId on WS RPC, and normalizes targetTabId in agentClear', async () => {
    let moveCalls = 0;
    let trajectoryCalls = 0;
    let evalCalls = 0;
    const clearCalls: Array<{ tabId?: string; paneId?: unknown }> = [];

    class RpcMockHost extends EventEmitter {
      getTabList() {
        return [
          { id: 'tab-fm-rpc', url: 'https://private.example.com', title: 'Private', projectId: PERSONAL_OWNER_PROJECT_ID },
          { id: 'tab-normal-rpc', url: 'https://shop.example.com', title: 'Shop', projectId: 'project-33333333-3333-4333-8333-333333333333' },
        ];
      }
      getActiveTabId() { return 'tab-normal-rpc'; }
      hasTab(id: string) { return id === 'tab-fm-rpc' || id === 'tab-normal-rpc'; }
      isPersonalOwnerHost() { return false; }
      isPersonalOwnerTab(id: string) { return id === 'tab-fm-rpc'; }
      async agentMove() { moveCalls += 1; return true; }
      async agentTrajectory() { trajectoryCalls += 1; return { success: true }; }
      async evalJs() { evalCalls += 1; return 'ok'; }
      async agentClear(tabId?: string, paneId?: unknown) { clearCalls.push({ tabId, paneId }); return true; }
    }

    const host = new RpcMockHost();
    const lock = new PersonalOwnerLockService();
    const bridge = new BridgeServer(host as unknown as NativeTabHost, 0, false);
    bridge.setPersonalOwnerLock(lock);
    const port = await bridge.start();

    const grantedAgentId = 'att-granted-agent';
    for (const cap of ['antifan.agentMove', 'antifan.agentTrajectory', 'antifan.evalJS', 'antifan.agentClear']) {
      const req = lock.requestApproval({
        attachmentId: grantedAgentId,
        capability: cap,
        tabId: 'tab-fm-rpc',
      });
      assert.ok(req.request);
      lock.approveRequest(req.request!.id, 20);
    }

    const ws = new WebSocket(`ws://127.0.0.1:${port}`, {
      headers: { Authorization: `Bearer ${bridge.getToken()}` },
    });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });

    const callRpc = (method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> =>
      new Promise((resolve, reject) => {
        const id = `${method}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
        const onMsg = (raw: unknown) => {
          const parsed = JSON.parse(String(raw)) as { id?: string };
          if (parsed.id !== id) return;
          ws.off('message', onMsg);
          resolve(parsed as Record<string, unknown>);
        };
        ws.on('message', onMsg);
        ws.send(JSON.stringify({ id, method, params }), (err) => {
          if (err) {
            ws.off('message', onMsg);
            reject(err);
          }
        });
      });

    try {
      const pendingBefore = lock.getUiState().pendingRequests.length;
      for (const [method, extra] of [
        ['antifan.agentMove', { tabId: 'tab-fm-rpc', x: 10, y: 10, attachmentId: grantedAgentId }],
        ['agentTrajectory', { tabId: 'tab-fm-rpc', steps: [], attachmentId: grantedAgentId }],
        ['antifan.agentTrajectory', { tabId: 'tab-fm-rpc', steps: [], attachmentId: grantedAgentId }],
        ['antifan.evalJS', { tabId: 'tab-fm-rpc', expression: 'document.cookie', attachmentId: grantedAgentId }],
        ['antifan.agentClear', { tabId: 'tab-fm-rpc', attachmentId: grantedAgentId }],
      ] as const) {
        const resp = await callRpc(method, extra);
        assert.equal(resp.success, false, `${method} must be blocked on For Me even with spoofed p.attachmentId`);
        assert.match(String(resp.error ?? ''), /POLICY_DENIED|FOR_ME_LOCKED/);
      }
      assert.equal(moveCalls, 0);
      assert.equal(trajectoryCalls, 0);
      assert.equal(evalCalls, 0);
      assert.equal(clearCalls.length, 0);
      assert.equal(lock.getUiState().pendingRequests.length, pendingBefore, 'Unbound spoofed WS RPC must not enqueue owner prompts');

      // N2: agentClear passes normalized targetTabId when p.tabId is omitted
      const clearNormal = await callRpc('antifan.agentClear', {});
      assert.equal(clearNormal.success, true);
      assert.deepEqual(clearCalls, [{ tabId: 'tab-normal-rpc', paneId: undefined }]);
    } finally {
      ws.close();
      lock.dispose();
      bridge.dispose();
    }
  });

  it('10. fails closed passively on antifan_list_tabs (0 prompts) and formats actionSummary (capability)', () => {
    const lock = new PersonalOwnerLockService();
    try {
      assert.throws(
        () =>
          enforceAgentCapabilityAccess({
            capabilityName: 'antifan_list_tabs',
            params: { projectId: PERSONAL_OWNER_PROJECT_ID },
            context: { attachmentId: 'att-list-alias' },
            lockService: lock,
          }),
        (err: unknown) =>
          err instanceof CapabilityError &&
          err.code === 'POLICY_DENIED' &&
          err.details?.code === PERSONAL_OWNER_LOCK_CODE &&
          err.details?.requiresOwnerUiApproval === false,
      );
      assert.equal(lock.getUiState().pendingRequests.length, 0);

      // S2: approval action displays both Vietnamese summary and raw capability identifier
      const queued = lock.requestApproval({
        attachmentId: 'att-ui-format',
        capability: 'anti.browser.navigate',
        tabId: 'tab-fm-ui-1',
      });
      assert.ok(queued.request);
      assert.equal(
        formatPersonalOwnerApprovalAction(queued.request!),
        'Điều hướng URL trên tab For Me (browser.navigate)',
      );
      assert.equal(
        formatPersonalOwnerApprovalAction({ capability: 'custom.cap', actionSummary: 'custom.cap' }),
        'custom.cap',
      );
    } finally {
      lock.dispose();
    }
  });

  it('11. preserves Facebook/Gmail/YouTube auth cookie semantics and gates one-way LocalSessionVault import', async () => {
    const fbCookie = buildPersonalOwnerCookieSetDetails({
      name: 'c_user',
      value: '100012345',
      domain: '.facebook.com',
      hostOnly: false,
      path: '/',
      secure: true,
      httpOnly: false,
      sameSite: 'no_restriction',
      expirationDate: Math.floor(Date.now() / 1000) + 86_400,
    });
    assert.ok(fbCookie);
    assert.equal(fbCookie.url, 'https://facebook.com/');
    assert.equal(fbCookie.domain, '.facebook.com');
    assert.equal(fbCookie.sameSite, 'no_restriction');
    assert.equal(isPriorityPersonalAuthCookie({ domain: '.facebook.com', name: 'c_user' }), true);

    const hostPrefixCookie = buildPersonalOwnerCookieSetDetails({
      name: '__Host-GAPS',
      value: 'gap-val',
      domain: '.accounts.google.com',
      hostOnly: true,
      path: '/ServiceLogin',
      secure: false,
      httpOnly: true,
      sameSite: 'lax',
    });
    assert.ok(hostPrefixCookie);
    assert.equal(hostPrefixCookie.url, 'https://accounts.google.com/');
    assert.equal(hostPrefixCookie.domain, undefined, '__Host- and hostOnly cookies must never emit Domain');
    assert.equal(hostPrefixCookie.path, '/', '__Host- cookies must normalize path to /');
    assert.equal(hostPrefixCookie.secure, true);
    assert.ok(typeof hostPrefixCookie.expirationDate === 'number' && hostPrefixCookie.expirationDate > Math.floor(Date.now() / 1000) + 29 * 86_400);
    assert.equal(isPriorityPersonalAuthCookie({ domain: 'accounts.google.com', name: '__Host-GAPS' }), true);

    const gmailSessionCookie = buildPersonalOwnerCookieSetDetails({
      name: 'GMAIL_AT',
      value: 'at-session-val',
      domain: 'mail.google.com',
      hostOnly: true,
      path: '/mail',
      secure: true,
      httpOnly: true,
      sameSite: 'lax',
    });
    assert.ok(gmailSessionCookie);
    assert.equal(gmailSessionCookie.domain, undefined);
    assert.ok(
      typeof gmailSessionCookie.expirationDate === 'number' && gmailSessionCookie.expirationDate > Math.floor(Date.now() / 1000) + 29 * 86_400,
      'Session cookies (like GMAIL_AT) seeded into For Me must receive durable TTL',
    );
    assert.equal(isPriorityPersonalAuthCookie({ domain: 'mail.google.com', name: 'GMAIL_AT' }), true);

    const insecureNone = buildPersonalOwnerCookieSetDetails({
      name: 'misc',
      value: '1',
      domain: '.youtube.com',
      secure: false,
      sameSite: 'no_restriction',
    });
    assert.equal(insecureNone?.sameSite, 'unspecified');
    assert.equal(isPriorityPersonalAuthCookie({ domain: '.youtube.com', name: 'LOGIN_INFO' }), true);

    const expired = buildPersonalOwnerCookieSetDetails({
      name: 'SID',
      value: 'old',
      domain: '.google.com',
      expirationDate: 1_000,
    });
    assert.equal(expired, null);

    let setCalls = 0;
    const fakePersonalTarget = {
      getStoragePath: () => path.join(tempRoot, 'Electron', 'Partitions', 'for-me-owner-profile-2'),
      cookies: {
        get: async () => [],
        set: async () => { setCalls += 1; },
        flushStore: async () => {},
      },
    } as unknown as Electron.Session;

    const samplePayload = [
      { name: 'c_user', value: '123', domain: '.facebook.com', path: '/', secure: true },
    ];
    const blockedImport = await LocalSessionVault.getInstance().importVaultFromJson(fakePersonalTarget, samplePayload);
    assert.equal(blockedImport.success, false);
    assert.match(blockedImport.error ?? '', /FOR_ME_LOCKED/);
    assert.equal(setCalls, 0);

    const allowedInternalImport = await LocalSessionVault.getInstance().importVaultFromJson(
      fakePersonalTarget,
      samplePayload,
      { allowPersonalOwnerTarget: true },
    );
    assert.equal(allowedInternalImport.success, true);
    assert.equal(allowedInternalImport.importedCount, 1);
    assert.equal(setCalls, 1);

    const blockedExport = await LocalSessionVault.getInstance().exportVaultToFile(
      fakePersonalTarget,
      path.join(tempRoot, 'should-never-exist.json'),
    );
    assert.equal(blockedExport.success, false);
    assert.match(blockedExport.error ?? '', /FOR_ME_LOCKED/);
  });
});
