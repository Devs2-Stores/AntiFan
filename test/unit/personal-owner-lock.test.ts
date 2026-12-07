import { after, beforeEach, describe, it } from 'node:test';
import { EventEmitter } from 'node:events';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { BridgeServer } from '../../src/main/bridge/bridge-server';
import type { NativeTabHost } from '../../src/main/browser/native-tab-host';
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
  enforceAgentCapabilityAccess,
  isPersonalOwnerPath,
  resolveEffectiveTabPartition,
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

  it('2. isolates persist:for-me-owner partition and excludes it from all cookie vault/sync/cleaner flows', async () => {
    assert.equal(isPersonalOwnerPartition(PERSONAL_OWNER_PARTITION), true);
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
          cookieJar: 'for-me-owner',
          defaultPartition: 'persist:profile-profile-2',
        }),
      (err: unknown) => err instanceof CapabilityError && err.details?.code === PERSONAL_OWNER_LOCK_CODE,
    );

    const fakePersonalSession = {
      getStoragePath: () => path.join(tempRoot, 'Electron', 'Partitions', 'for-me-owner'),
      cookies: { get: async () => [{ name: 'SID', value: 'personal-secret' }], set: async () => {} },
    } as unknown as Electron.Session;
    assert.equal(isPersonalOwnerSession(fakePersonalSession), true);

    const vaultExport = await LocalSessionVault.getInstance().exportVaultToFile(
      fakePersonalSession,
      path.join(tempRoot, 'vault.enc'),
    );
    assert.equal(vaultExport.success, false);
    assert.match(vaultExport.error ?? '', /FOR_ME_LOCKED|for-me-owner|For Me/i);

    const syncRes = await ChromeProfileSyncManager.getInstance().syncProfile('Default', fakePersonalSession);
    assert.equal(syncRes.success, false);
    assert.match(syncRes.message, /FOR_ME_LOCKED|for-me-owner|For Me/i);

    const userData = path.join(tempRoot, 'electron-user-data');
    const cleanCfgDir = path.join(tempRoot, 'electron-config');
    const forMePartDir = path.join(userData, 'Partitions', 'for-me-owner');
    const junkPartName = 'capsule-capsule-99999999-9999-4999-8999-999999999999';
    const junkPartDir = path.join(userData, 'Partitions', junkPartName);
    fs.mkdirSync(forMePartDir, { recursive: true });
    fs.mkdirSync(junkPartDir, { recursive: true });
    fs.mkdirSync(cleanCfgDir, { recursive: true });
    fs.writeFileSync(path.join(forMePartDir, 'Cookies'), 'keep', 'utf8');
    fs.writeFileSync(path.join(junkPartDir, 'Cookies'), 'prune', 'utf8');
    const oldSec = Date.now() / 1000 - 40 * 86_400;
    fs.utimesSync(forMePartDir, oldSec, oldSec);
    fs.utimesSync(junkPartDir, oldSec, oldSec);

    const cleanup = pruneDeadStores({
      profileDir: userData,
      configDir: cleanCfgDir,
      livePartitions: ['persist:profile-profile-2'],
    });
    assert.ok(fs.existsSync(forMePartDir), 'Partitions/for-me-owner must never be pruned');
    assert.ok(!fs.existsSync(junkPartDir), 'stale non-personal partition should be pruned');
    assert.equal(cleanup.deletedPartitions.includes('for-me-owner'), false);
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
    lock.dispose();
  });

  it('5. confines file/path parameters and enforces OMP edit-guard REFUSED_FOR_ME_LOCKED', async () => {
    const resolvedDir = StorageLocations.ensurePersonalOwnerWorkspaceDir();
    const secretFile = path.join(resolvedDir, 'bank.txt');
    fs.writeFileSync(secretFile, 'top-secret', 'utf8');

    assert.equal(isPersonalOwnerPath(secretFile), true);
    assert.equal(isPersonalOwnerPath('C:\\Users\\Admin\\AppData\\Roaming\\AntiFan\\Partitions\\for-me-owner\\Cookies'), true);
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
});
