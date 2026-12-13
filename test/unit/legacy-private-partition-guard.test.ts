import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  LEGACY_PRIVATE_LOCK_CODE,
  assertPartitionNotLegacyPrivate,
  assertPathNotLegacyPrivate,
  isLegacyPrivateCookieJar,
  isLegacyPrivatePartitionDirName,
  isLegacyPrivatePartitionName,
  isLegacyPrivatePath,
} from '../../src/main/security/legacy-private-partition-guard';
import { WorkspaceFilePort } from '../../src/main/tools/workspace-file-port';
import {
  configureBrowserSessionPartition,
  deriveCapsulePartition,
  isLegacyPrivatePartition,
  isLegacyPrivateSession,
  trimOversizedHttpCaches,
} from '../../src/main/browser/browser-session-partition';
import { NativeTabHost } from '../../src/main/browser/native-tab-host';
import { pruneDeadStores, pruneDeadStoresAsync } from '../../src/main/browser/dead-store-cleaner';
import { LocalSessionVault } from '../../src/main/browser/local-session-vault';
import { BridgeServer } from '../../src/main/bridge/bridge-server';
import { BrowserControlPort } from '../../src/main/tools/browser-control-port';
import { CapabilityCatalogue } from '../../src/main/tools/capability-catalogue';
import { issueRuntimeLease, makeControlPlaneId } from '../../src/shared/control-plane-contracts';
import { registerProjectCapabilities } from '../../src/main/tools/project-capabilities';
import { registerTerminalCapabilities } from '../../src/main/tools/terminal-capabilities';
import type { TerminalManager } from '../../src/main/browser/terminal-manager';

describe('legacy-private-partition-guard (headless residual denial)', () => {
  it('blocks legacy private partitions, cookieJar aliases, and partition directory names while allowing valid siblings', () => {
    assert.strictEqual(isLegacyPrivatePartitionName('persist:for-me-owner'), true);
    assert.strictEqual(isLegacyPrivatePartitionName('persist:for-me-owner-profile-2'), true);
    assert.strictEqual(isLegacyPrivatePartition('persist:for-me-owner'), true);
    assert.strictEqual(isLegacyPrivateCookieJar('for-me'), true);
    assert.strictEqual(isLegacyPrivateCookieJar('for-me-owner'), true);
    assert.strictEqual(isLegacyPrivateCookieJar('for-me-owner-alt'), true);
    assert.strictEqual(isLegacyPrivatePartitionDirName('for-me-owner'), true);
    assert.strictEqual(isLegacyPrivatePartitionDirName('for-me-owner-2'), true);

    assert.throws(() => assertPartitionNotLegacyPrivate('persist:for-me-owner'), /FOR_ME_LOCKED|reserved|denied/i);
    assert.throws(() => assertPartitionNotLegacyPrivate('for-me-owner'), /FOR_ME_LOCKED|reserved|denied/i);
    assert.throws(() => deriveCapsulePartition('for-me-owner'), (err: unknown) => {
      const e = err as { code?: string; details?: { code?: string } };
      return e?.code === 'POLICY_DENIED' && e?.details?.code === LEGACY_PRIVATE_LOCK_CODE;
    });

    // Valid siblings & normal partitions remain allowed
    assert.strictEqual(isLegacyPrivatePartitionName('persist:antifan-profile-default'), false);
    assert.strictEqual(isLegacyPrivatePartitionName('persist:capsule-alpha'), false);
    assert.strictEqual(isLegacyPrivatePartitionName('persist:for-me-sibling'), false);
    assert.strictEqual(isLegacyPrivateCookieJar('shop-alpha'), false);
    assert.strictEqual(isLegacyPrivateCookieJar('for-me-sibling'), false);
    assert.strictEqual(isLegacyPrivatePartitionDirName('capsule-alpha'), false);
    assert.strictEqual(isLegacyPrivatePartitionDirName('for-me-sibling'), false);
    assert.doesNotThrow(() => assertPartitionNotLegacyPrivate('shop-alpha'));
    assert.strictEqual(deriveCapsulePartition('alpha'), 'persist:capsule-alpha');
  });

  it('blocks legacy private filesystem paths (default, partition segment, env override, symlink traversal) while allowing normal siblings', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-legacy-priv-'));
    try {
      const syntheticAppData = path.join(tmp, 'Roaming');
      const syntheticForMe = path.join(syntheticAppData, 'AntiFan', 'for-me');
      const syntheticSibling = path.join(syntheticAppData, 'AntiFan', 'for-me-sibling');
      const syntheticNormalProject = path.join(tmp, 'projects', 'store-alpha');
      const syntheticPartitions = path.join(tmp, 'Profile', 'Partitions');
      const syntheticForMePart = path.join(syntheticPartitions, 'for-me-owner');
      const syntheticForMePartAlt = path.join(syntheticPartitions, 'for-me-owner-2');
      const syntheticNormalPart = path.join(syntheticPartitions, 'capsule-alpha');
      const syntheticEnvForMe = path.join(tmp, 'custom-private-root');
      fs.mkdirSync(syntheticForMe, { recursive: true });
      fs.mkdirSync(syntheticSibling, { recursive: true });
      fs.mkdirSync(syntheticNormalProject, { recursive: true });
      fs.mkdirSync(syntheticForMePart, { recursive: true });
      fs.mkdirSync(syntheticForMePartAlt, { recursive: true });
      fs.mkdirSync(syntheticNormalPart, { recursive: true });
      fs.mkdirSync(syntheticEnvForMe, { recursive: true });

      const env = { ...process.env, APPDATA: syntheticAppData, ANTIFAN_FOR_ME_DIR: '' };
      assert.strictEqual(isLegacyPrivatePath(syntheticForMe, { env }), true);
      assert.strictEqual(isLegacyPrivatePath(path.join(syntheticForMe, 'notes.txt'), { env }), true);
      assert.strictEqual(isLegacyPrivatePath(syntheticForMePart, { env, partitionsDir: syntheticPartitions }), true);
      assert.strictEqual(isLegacyPrivatePath(path.join(syntheticForMePartAlt, 'Cookies'), { env, partitionsDir: syntheticPartitions }), true);
      assert.strictEqual(isLegacyPrivatePath(path.join(syntheticEnvForMe, 'doc.md'), { env: { ...env, ANTIFAN_FOR_ME_DIR: syntheticEnvForMe } }), true);

      // Valid siblings & normal projects must remain allowed
      assert.strictEqual(isLegacyPrivatePath(syntheticSibling, { env, partitionsDir: syntheticPartitions }), false);
      assert.strictEqual(isLegacyPrivatePath(syntheticNormalProject, { env, partitionsDir: syntheticPartitions }), false);
      assert.strictEqual(isLegacyPrivatePath(syntheticNormalPart, { env, partitionsDir: syntheticPartitions }), false);

      // WorkspaceFilePort blocks legacy private roots & targets, allows normal workspaces
      const port = new WorkspaceFilePort();
      assert.throws(() => port.read(syntheticForMe, 'notes.txt'), (err: unknown) => {
        const e = err as { code?: string; details?: { code?: string } };
        return e?.code === 'POLICY_DENIED' && e?.details?.code === LEGACY_PRIVATE_LOCK_CODE;
      });
      await assert.rejects(() => port.write(syntheticForMePart, 'Cookies', 'x'), (err: unknown) => {
        const e = err as { code?: string; details?: { code?: string } };
        return e?.code === 'POLICY_DENIED' && e?.details?.code === LEGACY_PRIVATE_LOCK_CODE;
      });
      const normalFile = path.join(syntheticNormalProject, 'ok.txt');
      fs.writeFileSync(normalFile, 'hello', 'utf8');
      assert.strictEqual(port.read(syntheticNormalProject, 'ok.txt').content, 'hello');
      assert.doesNotThrow(() => assertPathNotLegacyPrivate(syntheticSibling, { env }));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('skips legacy private partitions in trimOversizedHttpCaches and dead-store-cleaner without opening or deleting them', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-legacy-clean-'));
    try {
      const profileDir = path.join(tmp, 'Profile');
      const configDir = path.join(tmp, 'Config');
      const partitionsDir = path.join(profileDir, 'Partitions');
      const forMeDir = path.join(partitionsDir, 'for-me-owner');
      const deadCapsuleDir = path.join(partitionsDir, 'capsule-capsule-11111111-1111-1111-1111-111111111111');
      fs.mkdirSync(forMeDir, { recursive: true });
      fs.mkdirSync(deadCapsuleDir, { recursive: true });
      fs.mkdirSync(configDir, { recursive: true });
      const sentinel = path.join(forMeDir, 'sentinel.dat');
      fs.writeFileSync(sentinel, 'keep', 'utf8');

      // trimOversizedHttpCaches must never call getCacheSize / clearCache on persist:for-me-owner*
      const touched: string[] = [];
      const res = await trimOversizedHttpCaches({
        partitions: ['persist:for-me-owner', 'persist:for-me-owner-2', 'persist:capsule-normal'],
        maxCacheBytesPerPartition: 10,
        resolveSession: (part) => ({
          storagePath: part.includes('for-me-owner') ? forMeDir : path.join(partitionsDir, 'capsule-normal'),
          getCacheSize: async () => { touched.push(part); return 100; },
          clearCache: async () => { touched.push(`clear:${part}`); },
        }) as unknown as Electron.Session,
      });
      assert.deepStrictEqual(touched, ['persist:capsule-normal', 'clear:persist:capsule-normal']);
      assert.strictEqual(res.scannedPartitions, 1);
      assert.strictEqual(res.trimmedPartitions, 1);

      // isLegacyPrivateSession identifies storagePath pointing at Partitions/for-me-owner
      const fakePrivateSess = { getStoragePath: () => forMeDir } as unknown as Electron.Session;
      const fakeNormalSess = { getStoragePath: () => path.join(partitionsDir, 'capsule-normal') } as unknown as Electron.Session;
      assert.strictEqual(isLegacyPrivateSession(fakePrivateSess), true);
      assert.strictEqual(isLegacyPrivateSession(fakeNormalSess), false);

      // LocalSessionVault refuses credential import against legacy private session
      const vault = LocalSessionVault.getInstance();
      const importRes = await vault.importVaultFromJson(fakePrivateSess, []);
      assert.strictEqual(importRes.success, false);
      assert.match(String(importRes.error || ''), /FOR_ME_LOCKED/);

      // dead-store-cleaner (sync & async) preserves for-me-owner and marks it skipped
      const syncReport = pruneDeadStores({ profileDir, configDir, livePartitions: [], dryRun: true });
      assert.ok(syncReport.skippedPartitions.includes('for-me-owner'));
      assert.strictEqual(fs.existsSync(sentinel), true);

      const asyncReport = await pruneDeadStoresAsync({ profileDir, configDir, livePartitions: [], dryRun: true });
      assert.ok(asyncReport.skippedPartitions.includes('for-me-owner'));
      assert.strictEqual(fs.existsSync(sentinel), true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('refuses legacy private partitions/paths in BridgeServer, BrowserControlPort, project.list, and terminal.create', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-legacy-rpc-'));
    try {
      const forMeDir = path.join(tmp, 'AntiFan', 'for-me');
      const normalDir = path.join(tmp, 'projects', 'normal-shop');
      fs.mkdirSync(forMeDir, { recursive: true });
      fs.mkdirSync(normalDir, { recursive: true });

      // 1. BridgeServer.issueExtensionGrant refuses persist:for-me-owner
      const fakeBridge = Object.create(BridgeServer.prototype) as BridgeServer;
      (fakeBridge as unknown as Record<string, unknown>).extensionGrants = new Map();
      assert.throws(() => fakeBridge.issueExtensionGrant('persist:for-me-owner'), (err: unknown) => {
        const e = err as { code?: string; details?: { code?: string } };
        return e?.code === 'POLICY_DENIED' && e?.details?.code === LEGACY_PRIVATE_LOCK_CODE;
      });
      const normalGrant = fakeBridge.issueExtensionGrant('persist:capsule-normal');
      assert.strictEqual(normalGrant.targetPartitionId, 'persist:capsule-normal');

      // 2. BrowserControlPort.openTab refuses cookieJar targeting for-me / for-me-owner
      let createdCalls = 0;
      const bcp = new BrowserControlPort({
        createTab: () => { createdCalls += 1; return `tab-${createdCalls}`; },
        getTabList: () => [],
        listProjects: () => ({ projects: [] }),
      } as unknown as ConstructorParameters<typeof BrowserControlPort>[0]);
      assert.throws(() => bcp.openTab({ url: 'about:blank', cookieJar: 'for-me-owner' }), (err: unknown) => {
        const e = err as { code?: string; details?: { code?: string } };
        return e?.code === 'POLICY_DENIED' && e?.details?.code === LEGACY_PRIVATE_LOCK_CODE;
      });
      assert.throws(() => bcp.openTab({ url: 'about:blank', cookieJar: 'for-me' }), (err: unknown) => {
        const e = err as { code?: string; details?: { code?: string } };
        return e?.code === 'POLICY_DENIED' && e?.details?.code === LEGACY_PRIVATE_LOCK_CODE;
      });
      assert.strictEqual(bcp.openTab({ url: 'about:blank', cookieJar: 'shop-alpha' }).tabId, 'tab-1');

      // 3. anti.project.list refuses workspacePath inside AntiFan/for-me, allows normal project
      const projectId = makeControlPlaneId('project');
      const workspaceId = makeControlPlaneId('workspace');
      const lease = issueRuntimeLease(projectId, workspaceId, 30_000, 1);
      const cat = new CapabilityCatalogue({
        runtime: { mode: 'standalone', lifecycle: 'active' },
        projectId,
        workspaceId,
        runtimeId: lease.runtimeId,
        hostEpoch: 1,
        getActiveLease: () => lease,
      });
      const ctx = (requestId: string) => ({ requestId, attachmentId: 'att-1', projectId, workspaceId, runtimeId: lease.runtimeId, lease, grant: 'write' }) as never;
      registerProjectCapabilities(cat, bcp);
      await assert.rejects(
        () => cat.dispatch('anti.project.list', { workspacePath: forMeDir }, ctx('r1')),
        (err: unknown) => {
          const e = err as { code?: string; details?: { code?: string } };
          return e?.code === 'POLICY_DENIED' && e?.details?.code === LEGACY_PRIVATE_LOCK_CODE;
        },
      );
      const okProjects = await cat.dispatch('anti.project.list', { workspacePath: normalDir }, ctx('r2'));
      assert.ok(okProjects);

      // 4. terminal.create refuses cwd inside AntiFan/for-me or Partitions/for-me-owner
      const termCat = new CapabilityCatalogue({
        runtime: { mode: 'standalone', lifecycle: 'active' },
        projectId,
        workspaceId,
        runtimeId: lease.runtimeId,
        hostEpoch: 1,
        getActiveLease: () => lease,
      });
      const fakeTerm = {
        listSessions: () => [],
        getSession: () => undefined,
      } as unknown as TerminalManager;
      registerTerminalCapabilities(termCat, fakeTerm, {
        ownerTabId: () => 'tab-1',
        homeTerminalId: () => 'term-1',
        isHomeSplit: () => false,
        tabAffiliation: () => ({ live: true }),
      });
      await assert.rejects(
        () => termCat.dispatch('terminal.create', { cwd: forMeDir }, ctx('r3')),
        (err: unknown) => {
          const e = err as { code?: string; details?: { code?: string } };
          return e?.code === 'POLICY_DENIED' && e?.details?.code === LEGACY_PRIVATE_LOCK_CODE;
        },
      );
      await assert.rejects(
        () => termCat.dispatch('terminal.create', { cwd: path.join(tmp, 'Profile', 'Partitions', 'for-me-owner') }, ctx('r4')),
        (err: unknown) => {
          const e = err as { code?: string; details?: { code?: string } };
          return e?.code === 'POLICY_DENIED' && e?.details?.code === LEGACY_PRIVATE_LOCK_CODE;
        },
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('denies legacy private partitions in configureBrowserSessionPartition and NativeTabHost getPartitionSession/createTab/restoreTabs before fromPartition without crashing or deleting persisted data', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-legacy-nth-'));
    try {
      const legacyDir = path.join(tmp, 'Profile', 'Partitions', 'for-me-owner');
      fs.mkdirSync(legacyDir, { recursive: true });
      const sentinel = path.join(legacyDir, 'keep-data.dat');
      fs.writeFileSync(sentinel, 'persisted-sentinel', 'utf8');

      const isLegacyDenied = (err: unknown): boolean => {
        const e = err as { code?: string; details?: { code?: string } };
        return e?.code === 'POLICY_DENIED' && e?.details?.code === LEGACY_PRIVATE_LOCK_CODE;
      };

      // 1. configureBrowserSessionPartition throws FOR_ME_LOCKED BEFORE session.fromPartition()
      assert.throws(() => configureBrowserSessionPartition('persist:for-me-owner'), isLegacyDenied);
      assert.throws(() => configureBrowserSessionPartition('persist:for-me-owner-2'), isLegacyDenied);
      assert.throws(() => configureBrowserSessionPartition('for-me-owner'), isLegacyDenied);

      // 2. NativeTabHost.getPartitionSession, getTabSession, isValidCapsulePartition, createTab
      const fakeHost = Object.create(NativeTabHost.prototype) as NativeTabHost;
      const hostRec = fakeHost as unknown as Record<string, unknown>;
      hostRec.tabs = new Map([
        ['tab-legacy', { state: { partition: 'persist:for-me-owner' } }],
      ]);
      hostRec.tabOrder = [];
      hostRec.capsuleManager = {
        list: () => [],
        getActive: () => undefined,
      };
      hostRec.resolveWindowWorkspaceRoot = () => undefined;
      hostRec.getSharedProfilePartition = () => 'persist:profile-default';
      hostRec.isDisposed = false;

      assert.throws(() => fakeHost.getPartitionSession('persist:for-me-owner'), isLegacyDenied);
      assert.throws(() => fakeHost.getPartitionSession('persist:for-me-owner-alt'), isLegacyDenied);
      assert.throws(() => fakeHost.getTabSession('tab-legacy'), isLegacyDenied);
      assert.strictEqual(fakeHost.isValidCapsulePartition('persist:for-me-owner'), false);
      assert.strictEqual(fakeHost.isValidCapsulePartition('persist:for-me-owner-2'), false);
      assert.strictEqual(fakeHost.isValidCapsulePartition('persist:capsule-alpha'), true);
      assert.strictEqual(fakeHost.isValidCapsulePartition('persist:capsule-for-me-sibling'), true);

      assert.throws(
        () => fakeHost.createTab('https://example.test/', false, { partition: 'persist:for-me-owner' }),
        isLegacyDenied,
      );
      assert.throws(
        () => fakeHost.createTab('https://example.test/', false, { partition: 'persist:for-me-owner-2', hibernated: true }),
        isLegacyDenied,
      );
      assert.throws(
        () => fakeHost.createTab('https://example.test/', false, { cookieJar: 'for-me-owner' }),
        isLegacyDenied,
      );
      assert.throws(
        () => fakeHost.createTab('https://example.test/', false, { capsuleId: 'for-me-owner', isolateSession: true }),
        isLegacyDenied,
      );

      // 3. restoreTabs / ingestTabRow skips legacy private rows without crashing startup or deleting persisted data,
      //    while restoring normal sibling rows cleanly.
      const createdUrls: Array<{ url: string; capsuleId?: string }> = [];
      const restoredTabs = new Map<string, { state: Record<string, unknown>; projectId?: string }>();
      let seq = 0;
      const restoreHost = Object.create(NativeTabHost.prototype) as NativeTabHost;
      const rRec = restoreHost as unknown as Record<string, unknown>;
      rRec.tabs = restoredTabs;
      rRec.tabOrder = [];
      rRec.bookmarks = [];
      rRec.mutedSites = new Set();
      rRec.shell = { sidebarWidth: 320, isSidebarOpen: true };
      rRec.idleTabDiscardMinutes = 30;
      rRec.windowOwnerKey = () => 'main';
      rRec.isTerminalOnlyWindow = () => false;
      rRec.restoreWindowTerminalLayout = () => {};
      rRec.applyTerminalTabPrefs = () => {};
      rRec.restoreMutedSites = () => {};
      rRec.reconcileWorkerTabsAfterRestore = () => {};
      rRec.updateLayout = () => {};
      rRec.switchTab = (id: string) => { rRec.activeTabId = id; };
      rRec.setDevicePreset = () => {};
      rRec.capsuleManager = { list: () => [] };
      rRec.tabPreviewUnsubscribers = new Map();
      rRec.loadSavedTabsDocument = () => ({
        version: 2,
        owners: {
          main: {
            activeTabId: 'old-legacy',
            tabs: [
              { id: 'old-legacy', url: 'https://private.example.test/', partition: 'persist:for-me-owner' },
              { id: 'old-legacy-jar', url: 'https://private2.example.test/', cookieJar: 'for-me-owner' },
              { id: 'old-legacy-cap', url: 'https://private3.example.test/', capsuleId: 'for-me-owner' },
              { id: 'old-sibling', url: 'https://sibling.example.test/', capsuleId: 'for-me-sibling' },
              { id: 'old-normal', url: 'https://normal.example.test/', capsuleId: 'capsule-alpha' },
            ],
          },
        },
      });
      rRec.createTab = (url: string, _activate?: boolean, opts?: { capsuleId?: string }) => {
        seq += 1;
        const id = `minted-${seq}`;
        createdUrls.push({ url, capsuleId: opts?.capsuleId });
        restoredTabs.set(id, { state: { id, url, capsuleId: opts?.capsuleId } });
        (rRec.tabOrder as string[]).push(id);
        return id;
      };

      assert.doesNotThrow(() => restoreHost.restoreTabs());
      assert.deepStrictEqual(createdUrls, [
        { url: 'https://sibling.example.test/', capsuleId: 'for-me-sibling' },
        { url: 'https://normal.example.test/', capsuleId: 'capsule-alpha' },
      ]);
      // Persisted synthetic directory and file on disk remain untouched
      assert.strictEqual(fs.existsSync(sentinel), true);
      assert.strictEqual(fs.readFileSync(sentinel, 'utf8'), 'persisted-sentinel');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
