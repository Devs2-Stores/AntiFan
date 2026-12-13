/**
 * Which capsule owns a newly created tab.
 *
 * The rule exists because the process has ONE active capsule but many windows, each with its own
 * verified workspace: defaulting a tab to the active capsule files a tab opened in window B under
 * window A's capsule whenever A happens to be the active one. Live proof of the old behaviour is in
 * `plans/260927-0315-project-windows/reports/project-windows-matrix.json` (a popup and a
 * toolbar-created tab owned by window B carried `capsule-matrix-alpha`, window A's capsule).
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { NativeTabHost, resolveNewTabCapsuleId } from '../../src/main/browser/native-tab-host';

describe('window workspace root on the terminal routing path', () => {
  it('is verified once by the setter and read without disk I/O afterwards', () => {
    const first = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-root-'));
    const second = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-root-'));
    try {
      // Built without the constructor (no Electron shell); the affiliation field starts
      // undefined, which the setter overwrites.
      const host = Object.create(NativeTabHost.prototype) as NativeTabHost;
      assert.strictEqual(host.setWindowWorkspaceAffiliation({ workspacePath: first }), true);
      assert.strictEqual(host.resolveWindowWorkspaceRoot(), path.normalize(first));

      // Once verified, routing never re-stats: the answer survives the folder vanishing.
      fs.rmSync(first, { recursive: true, force: true });
      assert.strictEqual(host.resolveWindowWorkspaceRoot(), path.normalize(first));

      // A missing folder is refused at the setter and the previous association kept.
      assert.strictEqual(host.setWindowWorkspaceAffiliation({ workspacePath: first }), false);
      assert.strictEqual(host.resolveWindowWorkspaceRoot(), path.normalize(first));

      // Reassignment and clearing take effect immediately.
      assert.strictEqual(host.setWindowWorkspaceAffiliation({ workspacePath: second }), true);
      assert.strictEqual(host.resolveWindowWorkspaceRoot(), path.normalize(second));
      assert.strictEqual(host.setWindowWorkspaceAffiliation(null), true);
      assert.strictEqual(host.resolveWindowWorkspaceRoot(), '');
    } finally {
      fs.rmSync(first, { recursive: true, force: true });
      fs.rmSync(second, { recursive: true, force: true });
    }
  });
});

describe('new-tab capsule resolution', () => {
  it('prefers a measured capsule over both the window and the process-wide selection', () => {
    assert.strictEqual(
      resolveNewTabCapsuleId({
        explicit: 'capsule-source-tab',
        windowWorkspaceCapsuleId: 'capsule-window',
        activeCapsuleId: 'capsule-active',
      }),
      'capsule-source-tab',
    );
  });

  it('falls back to the window verified workspace before the active capsule', () => {
    assert.strictEqual(
      resolveNewTabCapsuleId({
        windowWorkspaceCapsuleId: 'capsule-window',
        activeCapsuleId: 'capsule-active',
      }),
      'capsule-window',
    );
  });

  it('falls back to the active capsule only when the window has no verified workspace', () => {
    assert.strictEqual(resolveNewTabCapsuleId({ activeCapsuleId: 'capsule-active' }), 'capsule-active');
    assert.strictEqual(resolveNewTabCapsuleId({ windowWorkspaceCapsuleId: null, activeCapsuleId: 'capsule-active' }), 'capsule-active');
  });

  it('reports no capsule when nothing measured one', () => {
    assert.strictEqual(resolveNewTabCapsuleId({}), undefined);
    assert.strictEqual(resolveNewTabCapsuleId({ explicit: '', windowWorkspaceCapsuleId: '   ', activeCapsuleId: null }), undefined);
  });

  it('never lets a blank string shadow a real capsule later in the chain', () => {
    assert.strictEqual(
      resolveNewTabCapsuleId({ explicit: '  ', windowWorkspaceCapsuleId: '', activeCapsuleId: 'capsule-active' }),
      'capsule-active',
    );
  });

  it('does not fall back to the process-wide active capsule when a registry-only window has a verified workspacePath', () => {
    assert.strictEqual(
      resolveNewTabCapsuleId({
        windowWorkspaceCapsuleId: undefined,
        windowWorkspacePath: 'C:\\workspace\\customizes\\StoreA',
        activeCapsuleId: 'capsule-pancake',
      }),
      undefined,
    );
  });

  it('keeps explicit > windowWorkspaceCapsuleId precedence when windowWorkspacePath is present', () => {
    assert.strictEqual(
      resolveNewTabCapsuleId({
        explicit: 'capsule-source-tab',
        windowWorkspaceCapsuleId: 'capsule-window',
        windowWorkspacePath: 'C:\\workspace\\themes\\ThemeB',
        activeCapsuleId: 'capsule-pancake',
      }),
      'capsule-source-tab',
    );
    assert.strictEqual(
      resolveNewTabCapsuleId({
        windowWorkspaceCapsuleId: 'capsule-window',
        windowWorkspacePath: 'C:\\workspace\\themes\\ThemeB',
        activeCapsuleId: 'capsule-pancake',
      }),
      'capsule-window',
    );
  });

  it('still falls back to the active capsule on an Unassigned window with blank/null windowWorkspacePath', () => {
    assert.strictEqual(
      resolveNewTabCapsuleId({
        windowWorkspaceCapsuleId: undefined,
        windowWorkspacePath: '',
        activeCapsuleId: 'capsule-pancake',
      }),
      'capsule-pancake',
    );
    assert.strictEqual(
      resolveNewTabCapsuleId({
        windowWorkspaceCapsuleId: null,
        windowWorkspacePath: '   ',
        activeCapsuleId: 'capsule-pancake',
      }),
      'capsule-pancake',
    );
  });
});

describe('createTab capsule stamping on registry-only vs capsule vs Unassigned windows', () => {
  function makeHibernatedTabHost(config: {
    owner: { kind: 'project'; projectId: string } | { kind: 'unassigned' };
    affiliation: { workspacePath: string; capsuleId?: string } | null;
    capsules: Array<{ id: string; workspacePath: string }>;
    activeCapsuleId?: string;
  }): NativeTabHost {
    const host = Object.create(NativeTabHost.prototype) as Record<string, unknown>;
    host.isDisposed = false;
    host.shell = { owner: config.owner, isSidebarOpen: false, sidebarWidth: 380 };
    host.tabs = new Map();
    host.tabOrder = [];
    host.activeTabId = '';
    host.sessionTabPools = new Map();
    host.capsuleManager = {
      list: () => config.capsules,
      getActive: () => config.capsules.find((c) => c.id === config.activeCapsuleId),
    };
    host.getSharedProfilePartition = () => 'persist:antifan-profile-default';
    host.canHostTabs = () => true;
    host.broadcastState = () => {};
    host.schedulePersist = () => {};
    host.listTerminalSessionIds = () => [];
    host.getTerminalAgentAffinity = () => undefined;
    assert.strictEqual((host as unknown as NativeTabHost).setWindowWorkspaceAffiliation(config.affiliation), true);
    return host as unknown as NativeTabHost;
  }

  it('leaves a newly created tab unstamped on a registry-only window and resolves the window workspace instead of active foreign capsule', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-registry-create-'));
    const storeADir = path.join(tmpRoot, 'StoreA');
    const foreignDir = path.join(tmpRoot, 'ForeignApp');
    fs.mkdirSync(storeADir, { recursive: true });
    fs.mkdirSync(foreignDir, { recursive: true });
    try {
      const host = makeHibernatedTabHost({
        owner: { kind: 'project', projectId: 'project-store-a-registry' },
        affiliation: { workspacePath: storeADir },
        capsules: [{ id: 'capsule-foreign', workspacePath: foreignDir }],
        activeCapsuleId: 'capsule-foreign',
      });

      const tabId = host.createTab('https://unmapped-store-a.invalid/', true, { hibernated: true });
      assert.ok(tabId, 'createTab should mint a tab id');
      assert.strictEqual(host.getTabCapsuleId(tabId), undefined, 'registry-only window must not stamp the foreign active capsule');
      assert.strictEqual(host.resolveTabWorkspace(tabId), path.normalize(storeADir), 'tab workspace must resolve to the owning registry window');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('keeps stamping the window capsule on a capsule-backed project window', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-capsule-create-'));
    const s2Dir = path.join(tmpRoot, 'S2-Spa');
    const pancakeDir = path.join(tmpRoot, 'Pancake');
    fs.mkdirSync(s2Dir, { recursive: true });
    fs.mkdirSync(pancakeDir, { recursive: true });
    try {
      const host = makeHibernatedTabHost({
        owner: { kind: 'project', projectId: 'project-s2' },
        affiliation: { workspacePath: s2Dir, capsuleId: 'capsule-s2' },
        capsules: [
          { id: 'capsule-s2', workspacePath: s2Dir },
          { id: 'capsule-pancake', workspacePath: pancakeDir },
        ],
        activeCapsuleId: 'capsule-pancake',
      });

      const tabId = host.createTab('https://unmapped-s2.invalid/', true, { hibernated: true });
      assert.strictEqual(host.getTabCapsuleId(tabId), 'capsule-s2');
      assert.strictEqual(host.resolveTabWorkspace(tabId), path.normalize(s2Dir));
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('still falls back to activeCapsuleId on an Unassigned window', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-unassigned-create-'));
    const pancakeDir = path.join(tmpRoot, 'Pancake');
    fs.mkdirSync(pancakeDir, { recursive: true });
    try {
      const host = makeHibernatedTabHost({
        owner: { kind: 'unassigned' },
        affiliation: null,
        capsules: [{ id: 'capsule-pancake', workspacePath: pancakeDir }],
        activeCapsuleId: 'capsule-pancake',
      });

      const tabId = host.createTab('https://unmapped.invalid/', true, { hibernated: true });
      assert.strictEqual(host.getTabCapsuleId(tabId), 'capsule-pancake');
      assert.strictEqual(host.resolveTabWorkspace(tabId), path.normalize(pancakeDir));
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
