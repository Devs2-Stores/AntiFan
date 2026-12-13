import { describe, it, beforeEach, afterEach } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  FolderGroupStore,
  FOLDER_GROUPS_FILE,
  scanDirectoryForProjects,
  disambiguateProjectDisplayNames,
} from '../../../src/main/project/folder-groups';

describe('FolderGroupStore CRUD & membership', () => {
  let tmpDir: string;
  let storeFile: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-fgroups-'));
    storeFile = path.join(tmpDir, FOLDER_GROUPS_FILE);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('supports create, list, rename, color, collapse, reorder, delete, and reloads durably', () => {
    let clock = 1000;
    const store = FolderGroupStore.forConfigDir(tmpDir, { now: () => (clock += 10) });

    const g1 = store.createGroup({ name: 'Themes', color: '#3B82F6' });
    const g2 = store.createGroup({ name: 'Core Apps', collapsed: true });
    const g3 = store.createGroup('Client Stores');

    assert.equal(g1.color, '#3b82f6');
    assert.equal(g1.collapsed, false);
    assert.equal(g2.collapsed, true);
    assert.deepEqual(
      store.listGroups().map((g) => [g.name, g.order]),
      [
        ['Themes', 0],
        ['Core Apps', 1],
        ['Client Stores', 2],
      ],
    );

    const renamed = store.renameGroup(g1.id, 'Storefront Themes');
    assert.equal(renamed.name, 'Storefront Themes');

    const recolored = store.setGroupColor(g2.id, '#10B981');
    assert.equal(recolored.color, '#10b981');
    const clearedColor = store.setGroupColor(g2.id, null);
    assert.equal(clearedColor.color, undefined);

    const toggled = store.setGroupCollapsed(g1.id, true);
    assert.equal(toggled.collapsed, true);

    const reordered = store.reorderGroups([g3.id, g1.id]);
    assert.deepEqual(
      reordered.map((g) => [g.id, g.order]),
      [
        [g3.id, 0],
        [g1.id, 1],
        [g2.id, 2],
      ],
    );

    // Fresh instance reads back exact state from disk.
    const reloaded = new FolderGroupStore(storeFile);
    assert.deepEqual(
      reloaded.listGroups().map((g) => ({
        id: g.id,
        name: g.name,
        color: g.color,
        collapsed: g.collapsed,
        order: g.order,
      })),
      [
        { id: g3.id, name: 'Client Stores', color: undefined, collapsed: false, order: 0 },
        { id: g1.id, name: 'Storefront Themes', color: '#3b82f6', collapsed: true, order: 1 },
        { id: g2.id, name: 'Core Apps', color: undefined, collapsed: true, order: 2 },
      ],
    );

    assert.equal(reloaded.deleteGroup(g1.id), true);
    assert.equal(reloaded.deleteGroup(g1.id), false);
    assert.deepEqual(
      reloaded.listGroups().map((g) => [g.id, g.order]),
      [
        [g3.id, 0],
        [g2.id, 1],
      ],
    );
  });

  it('assigns/moves/removes both projectIds and capsuleIds exclusively across groups', () => {
    const store = new FolderGroupStore(storeFile);
    const groupA = store.createGroup('Group A');
    const groupB = store.createGroup('Group B');

    const projectId = 'project-00000000-0000-4000-8000-0000000000a1';
    const capsuleId = 'capsule-11111111-1111-4111-8111-111111111111';

    store.assignProjectsToGroup(groupA.id, [projectId, capsuleId]);
    assert.deepEqual(store.getGroup(groupA.id)?.memberIds, [projectId, capsuleId]);
    assert.equal(store.findGroupForMember(projectId)?.id, groupA.id);
    assert.equal(store.findGroupForMember(capsuleId)?.id, groupA.id);

    // Moving projectId to groupB automatically detaches it from groupA (no duplicate sidebar entries).
    store.assignProjectToGroup(groupB.id, projectId);
    assert.deepEqual(store.getGroup(groupA.id)?.memberIds, [capsuleId]);
    assert.deepEqual(store.getGroup(groupB.id)?.memberIds, [projectId]);
    assert.equal(store.findGroupForMember(projectId)?.id, groupB.id);
    assert.deepEqual(store.getMemberGroupMap(), {
      [capsuleId]: groupA.id,
      [projectId]: groupB.id,
    });

    // Removing with wrong groupId is a safe no-op.
    assert.equal(store.removeProjectFromGroup(projectId, groupA.id), false);
    assert.equal(store.findGroupForMember(projectId)?.id, groupB.id);

    // Removing without groupId detaches from owning group.
    assert.equal(store.removeProjectFromGroup(projectId), true);
    assert.equal(store.findGroupForMember(projectId), undefined);
    assert.deepEqual(store.getGroup(groupB.id)?.memberIds, []);

    // Deleting groupA unassigns remaining members cleanly.
    assert.equal(store.deleteGroup(groupA.id), true);
    assert.equal(store.findGroupForMember(capsuleId), undefined);
  });

  it('rejects invalid inputs and rolls back memory when disk persist fails', () => {
    const store = new FolderGroupStore(storeFile);
    assert.throws(() => store.createGroup('   '), /name is required/i);
    assert.throws(() => store.createGroup({ name: 'Bad Color', color: 'red' }), /6-digit hex/i);

    const blockedFile = path.join(tmpDir, 'blocker');
    fs.writeFileSync(blockedFile, 'file', 'utf8');
    const unwritable = new FolderGroupStore(path.join(blockedFile, 'nested', 'folder-groups.json'));
    assert.throws(() => unwritable.createGroup('Should Fail'), /Failed to persist/);
    assert.deepEqual(unwritable.listGroups(), []);
  });
});

describe('scanDirectoryForProjects (bulk scan, junction dedupe, smart disambiguation)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-bulkscan-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('detects git, Haravan, Sapo, Shopify, and Node projects at depth 1-2 and disambiguates leaf names', () => {
    const root = path.join(tmpDir, 'workspaces');
    // Depth 1 git repo
    fs.mkdirSync(path.join(root, 'AntiFan', '.git'), { recursive: true });
    // Depth 2 colliding leaf names ("Haravan") under two brands
    fs.mkdirSync(path.join(root, 'GroupAlpha', 'Haravan', 'config'), { recursive: true });
    fs.mkdirSync(path.join(root, 'GroupAlpha', 'Haravan', 'layout'), { recursive: true });
    fs.writeFileSync(path.join(root, 'GroupAlpha', 'Haravan', 'config', 'settings.html'), '<form/>', 'utf8');
    fs.writeFileSync(path.join(root, 'GroupAlpha', 'Haravan', 'layout', 'theme.liquid'), '<html/>', 'utf8');

    fs.mkdirSync(path.join(root, 'GroupBeta', 'Haravan', 'config'), { recursive: true });
    fs.mkdirSync(path.join(root, 'GroupBeta', 'Haravan', 'layout'), { recursive: true });
    fs.writeFileSync(path.join(root, 'GroupBeta', 'Haravan', 'config', 'settings_schema.json'), '[]', 'utf8');
    fs.writeFileSync(path.join(root, 'GroupBeta', 'Haravan', 'layout', 'theme.liquid'), '<html/>', 'utf8');

    // Sapo theme
    fs.mkdirSync(path.join(root, 'BrandSapo', 'layout'), { recursive: true });
    fs.writeFileSync(path.join(root, 'BrandSapo', 'layout', 'theme.bwt'), '<html/>', 'utf8');

    // Node package
    fs.mkdirSync(path.join(root, 'Tools', 'mini-cli'), { recursive: true });
    fs.writeFileSync(path.join(root, 'Tools', 'mini-cli', 'package.json'), '{"name":"mini-cli"}', 'utf8');

    // Ignored directories
    fs.mkdirSync(path.join(root, 'node_modules', 'fake-pkg'), { recursive: true });
    fs.writeFileSync(path.join(root, 'node_modules', 'fake-pkg', 'package.json'), '{}', 'utf8');

    const result = scanDirectoryForProjects(root, {
      maxDepth: 2,
      existingPaths: [path.join(root, 'AntiFan')],
    });

    const byRel = new Map(result.projects.map((p) => [p.relativePath, p]));
    assert.equal(result.projects.length, 5);

    assert.equal(byRel.get('AntiFan')?.name, 'AntiFan');
    assert.equal(byRel.get('AntiFan')?.kind, 'git');
    assert.equal(byRel.get('AntiFan')?.alreadyRegistered, true);

    // Colliding "Haravan" leaves automatically receive parent prefixes!
    assert.equal(byRel.get('GroupAlpha/Haravan')?.name, 'GroupAlpha / Haravan');
    assert.equal(byRel.get('GroupAlpha/Haravan')?.kind, 'haravan-theme');
    assert.equal(byRel.get('GroupBeta/Haravan')?.name, 'GroupBeta / Haravan');
    assert.equal(byRel.get('GroupBeta/Haravan')?.kind, 'shopify-theme');

    assert.equal(byRel.get('BrandSapo')?.name, 'BrandSapo');
    assert.equal(byRel.get('BrandSapo')?.kind, 'sapo-theme');

    assert.equal(byRel.get('Tools/mini-cli')?.name, 'mini-cli');
    assert.equal(byRel.get('Tools/mini-cli')?.kind, 'node');

    // excludeExisting omits already-registered entries cleanly.
    const onlyNew = scanDirectoryForProjects(root, {
      maxDepth: 2,
      existingPaths: [path.join(root, 'AntiFan')],
      excludeExisting: true,
    });
    assert.equal(onlyNew.projects.length, 4);
    assert.equal(onlyNew.projects.some((p) => p.relativePath === 'AntiFan'), false);
  });

  it('traverses Windows junctions, deduplicates realpath aliases, and avoids junction cycles', (t) => {
    const root = path.join(tmpDir, 'themes-root');
    const externalStore = path.join(tmpDir, 'external-themes', 'BrandX');
    const localStore = path.join(root, 'LocalTheme');
    fs.mkdirSync(path.join(externalStore, 'layout'), { recursive: true });
    fs.writeFileSync(path.join(externalStore, 'layout', 'theme.liquid'), '<html/>', 'utf8');
    fs.mkdirSync(path.join(localStore, '.git'), { recursive: true });

    let junctionSupported = false;
    try {
      // External target via junction (must be discovered!)
      fs.symlinkSync(externalStore, path.join(root, 'BrandX-Link'), 'junction');
      // Second junction to the SAME external target (must be deduped!)
      fs.symlinkSync(externalStore, path.join(root, 'BrandX-Link-Dup'), 'junction');
      // Junction pointing to already-present localStore (must be deduped!)
      fs.symlinkSync(localStore, path.join(root, 'LocalTheme-Alias'), 'junction');
      // Cyclic junction back to root (must not infinite-loop!)
      fs.symlinkSync(root, path.join(root, 'SelfCycle'), 'junction');
      junctionSupported = true;
    } catch {
      // Non-Windows or restricted symlink environment.
    }

    if (!junctionSupported) {
      t.skip('junction creation unavailable in this environment');
      return;
    }

    const result = scanDirectoryForProjects(root, { maxDepth: 2 });
    assert.equal(result.projects.length, 2, 'must discover LocalTheme + external BrandX once each');
    assert.ok(result.skippedDuplicates >= 3, 'duplicate junctions + cycle must be skipped');

    const linked = result.projects.find((p) => p.realPath.toLowerCase() === fs.realpathSync.native(externalStore).toLowerCase());
    assert.ok(linked, 'external junction target must be discovered');
    assert.equal(linked.isJunctionOrSymlink, true);
  });

  it('escalates disambiguation beyond parent when parent+leaf also collide or match existingNames', () => {
    const names = disambiguateProjectDisplayNames(
      [
        { path: 'C:\\workspace\\Alpha\\Shop\\Haravan', leafName: 'Haravan' },
        { path: 'C:\\workspace\\Beta\\Shop\\Haravan', leafName: 'Haravan' },
        { path: 'C:\\workspace\\Apps\\Dashboard', leafName: 'Dashboard' },
      ],
      ['Dashboard'],
    );
    assert.deepEqual(names, [
      'Alpha / Shop / Haravan',
      'Beta / Shop / Haravan',
      'Apps / Dashboard',
    ]);
  });
});
