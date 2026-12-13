import { describe, it, beforeEach, afterEach } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ProjectRegistry } from '../../../src/main/project/project-registry';
import { ProjectPreferences } from '../../../src/main/project/project-preferences';
import { WorkspaceCapsuleManager } from '../../../src/main/project/workspace-capsule';

describe('WorkspaceCapsuleManager safe CRUD (renameCapsule, relocateCapsule, removeCapsule)', () => {
  let tmpDir: string;
  let capsulesFile: string;
  let prefsFile: string;
  let dataRoot: string;
  let dirA: string;
  let dirB: string;
  let dirC: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-capsule-crud-'));
    capsulesFile = path.join(tmpDir, 'workspace-capsules.json');
    prefsFile = path.join(tmpDir, 'project-preferences.json');
    dataRoot = path.join(tmpDir, 'control-plane');
    dirA = path.join(tmpDir, 'repo-alpha');
    dirB = path.join(tmpDir, 'repo-beta');
    dirC = path.join(tmpDir, 'repo-gamma');
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });
    fs.mkdirSync(dirC, { recursive: true });
    fs.writeFileSync(path.join(dirA, 'keep.txt'), 'never delete', 'utf8');
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function setupAffiliatedCapsule() {
    const registry = new ProjectRegistry();
    registry.attachAppearanceStore(new ProjectPreferences(prefsFile));
    const manager = new WorkspaceCapsuleManager({
      filePath: capsulesFile,
      affiliationAuthority: { projectRegistry: registry },
    });

    const project = registry.createProject('Alpha', dataRoot, dirA);
    const ws = registry.listWorkspaces(project.id)[0]!;
    registry.setProjectAppearance(project.id, { color: '#22c55e', starred: true });
    registry.setShopBinding(project.id, {
      shopId: 'haravan:alpha.myharavan.com',
      platform: 'haravan',
      environment: 'dev',
      storefrontDomains: ['alpha.myharavan.com'],
      liveThemeId: '100001',
    });

    const capsule = manager.create('Alpha', dirA);
    manager.setAffiliation(capsule.id, { projectId: project.id, workspaceId: ws.id });
    manager.setBrief(capsule.id, { siteName: 'Alpha Shop', themeId: '100001' });
    return { registry, manager, project, ws, capsuleId: capsule.id };
  }

  it('renameCapsule persists the new name and syncs ProjectRegistry without losing appearance or shop bindings', () => {
    const { registry, manager, project, capsuleId } = setupAffiliatedCapsule();

    const renamed = manager.renameCapsule(capsuleId, 'Alpha Storefront');
    assert.equal(renamed.name, 'Alpha Storefront');

    const regProject = registry.getProject(project.id);
    assert.equal(regProject.name, 'Alpha Storefront');
    assert.equal(regProject.color, '#22c55e');
    assert.equal(regProject.starred, true);
    assert.equal(registry.getShopBindings(project.id).length, 1);

    const reloaded = new WorkspaceCapsuleManager({ filePath: capsulesFile });
    assert.equal(reloaded.get(capsuleId).name, 'Alpha Storefront');

    assert.throws(() => manager.renameCapsule(capsuleId, '   '), /name is required/i);
  });

  it('relocateCapsule validates path, canonicalizes junctions, updates ProjectRegistry indexes, and preserves appearance & bindings', () => {
    const { registry, manager, project, ws, capsuleId } = setupAffiliatedCapsule();

    // Missing directory or regular file is rejected cleanly without mutating state.
    assert.throws(
      () => manager.relocateCapsule(capsuleId, path.join(tmpDir, 'does-not-exist')),
      /does not exist/i,
    );
    const plainFile = path.join(tmpDir, 'not-a-dir.txt');
    fs.writeFileSync(plainFile, 'x', 'utf8');
    assert.throws(() => manager.relocateCapsule(capsuleId, plainFile), /not a directory/i);

    // Optional junction test: relocate through junction -> canonicalizes to realpath of dirB.
    let targetInput = dirB;
    const junctionPath = path.join(tmpDir, 'dirB-junction');
    try {
      fs.symlinkSync(dirB, junctionPath, 'junction');
      targetInput = junctionPath;
    } catch {
      // Fallback to direct dirB path.
    }

    const expectedRealB = fs.realpathSync.native(dirB);
    const relocated = manager.relocateCapsule(capsuleId, targetInput);
    assert.equal(relocated.workspacePath, expectedRealB);
    assert.equal(relocated.brief?.siteName, 'Alpha Shop');

    // Registry path index moved from dirA -> dirB, while keeping id, color, star, and shop bindings!
    assert.equal(registry.findOpenByPath(dirA), undefined);
    const hitB = registry.findOpenByPath(dirB);
    assert.ok(hitB);
    assert.equal(hitB.project.id, project.id);
    assert.equal(hitB.workspace.id, ws.id);
    assert.equal(hitB.workspace.rootPath, expectedRealB);
    assert.equal(hitB.project.color, '#22c55e');
    assert.equal(hitB.project.starred, true);
    assert.equal(registry.getShopBindings(project.id).length, 1);
    assert.equal(registry.getShopBindings(project.id)[0]?.shopId, 'haravan:alpha.myharavan.com');

    // Persisted cleanly on disk.
    const reloaded = new WorkspaceCapsuleManager({ filePath: capsulesFile });
    assert.equal(reloaded.get(capsuleId).workspacePath, expectedRealB);

    // Refuses relocating onto a directory owned by a different open project.
    registry.createProject('Gamma', dataRoot, dirC);
    assert.throws(
      () => manager.relocateCapsule(capsuleId, dirC),
      /already owned by project/i,
    );
    assert.equal(manager.get(capsuleId).workspacePath, expectedRealB);
  });

  it('removeCapsule removes safely from sidebar & closes project without touching disk files', () => {
    const { registry, manager, project, capsuleId } = setupAffiliatedCapsule();
    const second = manager.create('Beta', dirB);
    manager.switchTo(capsuleId);

    // allowActive: false refuses removing active capsule.
    assert.throws(
      () => manager.removeCapsule(capsuleId, { allowActive: false }),
      /active capsule cannot be removed/i,
    );

    // Default removeCapsule succeeds even on active capsule, switches active to surviving capsule,
    // closes affiliated project in registry, and NEVER deletes files on disk.
    const result = manager.removeCapsule(capsuleId);
    assert.equal(result.removed.id, capsuleId);
    assert.equal(result.nextActiveCapsuleId, second.id);
    assert.equal(result.closedProjectId, project.id);
    assert.equal(manager.getActive()?.id, second.id);
    assert.equal(manager.list().length, 1);
    assert.equal(registry.getProject(project.id).state, 'closed');
    assert.equal(fs.readFileSync(path.join(dirA, 'keep.txt'), 'utf8'), 'never delete');

    // Removing the last capsule leaves activeCapsuleId empty.
    const finalRes = manager.removeCapsule(second.id);
    assert.equal(finalRes.nextActiveCapsuleId, '');
    assert.equal(manager.getActive(), null);
    assert.equal(manager.list().length, 0);
  });

  it('removeCapsule does not close the project when another capsule still claims that projectId', () => {
    const { registry, manager, project, ws, capsuleId } = setupAffiliatedCapsule();
    const twin = manager.create('Alpha Twin', dirB);
    manager.setAffiliation(twin.id, { projectId: project.id, workspaceId: ws.id });

    const result = manager.removeCapsule(capsuleId);
    assert.equal(result.closedProjectId, undefined);
    assert.equal(registry.getProject(project.id).state, 'open');
  });
});
