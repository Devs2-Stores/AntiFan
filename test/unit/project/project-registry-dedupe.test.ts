import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ProjectRegistry } from '../../../src/main/project/project-registry';
import { ProjectPreferences } from '../../../src/main/project/project-preferences';
import {
  CONTROL_PLANE_DEFAULT_PROJECT_ID,
  CONTROL_PLANE_DEFAULT_WORKSPACE_ID,
  makeControlPlaneId,
} from '../../../src/shared/control-plane-contracts';

describe('ProjectRegistry dedupe, reopen, and path index invariants', () => {
  it('createProject dedupes open projects by normalized realpath (spelling and junction)', (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-reg-dedupe-'));
    const dataRoot = path.join(tmpDir, 'control-plane');
    const repoDir = path.join(tmpDir, 'Dientulinhanh');
    const linkDir = path.join(tmpDir, 'Dientulinhanh-junction');
    fs.mkdirSync(repoDir, { recursive: true });
    try {
      const registry = new ProjectRegistry();
      const first = registry.createProject('Dientulinhanh', dataRoot, repoDir);
      const dupSpelling = registry.createProject(
        'Dientulinhanh dup',
        dataRoot,
        repoDir.replace(/\\/g, '/').toUpperCase() + '/',
      );
      assert.equal(dupSpelling.id, first.id, 'different spelling of same path must return existing project id');
      assert.equal(registry.listProjects().length, 1);

      let hasJunction = false;
      try {
        fs.symlinkSync(repoDir, linkDir, 'junction');
        hasJunction = true;
      } catch {
        // Junction creation unavailable in this environment; spelling dedupe already verified above.
      }
      if (hasJunction) {
        const dupJunction = registry.createProject('Dientulinhanh link', dataRoot, linkDir);
        assert.equal(dupJunction.id, first.id, 'junction to existing open path must return existing project id');
        assert.equal(registry.listProjects().length, 1);
      } else {
        t.diagnostic('junction creation skipped');
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('attachWorkspace enforces single-owner per normalized realpath without mutating project A', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-reg-attach-'));
    const dataRoot = path.join(tmpDir, 'control-plane');
    const sharedDir = path.join(tmpDir, 'shared-repo');
    fs.mkdirSync(sharedDir, { recursive: true });
    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(' '));
    try {
      const registry = new ProjectRegistry();
      const projectA = registry.createProject('Project A', dataRoot);
      const projectB = registry.createProject('Project B', dataRoot);
      const wsA = registry.attachWorkspace(projectA.id, sharedDir);

      const attemptB = registry.attachWorkspace(projectB.id, sharedDir.replace(/\\/g, '/').toUpperCase() + '/');
      assert.equal(attemptB.id, wsA.id, 'must return existing owner workspace');
      assert.equal(attemptB.projectId, projectA.id, 'ownership must remain on project A');
      assert.equal(registry.listWorkspaces(projectA.id).length, 1);
      assert.equal(registry.listWorkspaces(projectB.id).length, 0, 'project B must not attach a workspace owned by A');
      assert.equal(registry.findWorkspacesByRoot(sharedDir).length, 1);
      assert.equal(registry.findWorkspacesByRoot(sharedDir)[0]?.projectId, projectA.id);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0] ?? '', /already attached to open project/);
    } finally {
      console.warn = origWarn;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('reopens closed project via createProject with preserved id, appearance, shop bindings, and accurate indexes', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-reg-reopen-'));
    const dataRoot = path.join(tmpDir, 'control-plane');
    const repoDir = path.join(tmpDir, 'theme-a');
    const childDir = path.join(tmpDir, 'theme-a-worker');
    fs.mkdirSync(repoDir, { recursive: true });
    fs.mkdirSync(childDir, { recursive: true });
    try {
      const registry = new ProjectRegistry();
      registry.attachAppearanceStore(new ProjectPreferences(path.join(tmpDir, 'appearance.json')));

      const created = registry.createProject('Theme A', dataRoot, repoDir);
      const mainWs = registry.attachWorkspace(created.id, repoDir);
      const childWs = registry.attachWorkspace(created.id, childDir);
      registry.setProjectAppearance(created.id, { color: '#11cc88', starred: true });
      registry.setShopBinding(created.id, {
        shopId: 'haravan:sartor.myharavan.com',
        platform: 'haravan',
        environment: 'dev',
        storefrontDomains: ['sartor.myharavan.com'],
        liveThemeId: '200001',
      });

      assert.equal(registry.findOpenByPath(repoDir)?.nested, true);
      assert.equal(registry.findOpenByPath(childDir)?.nested, true);

      // Detach child before closing so only mainWs belongs to closedPathIndex.
      registry.detachWorkspace(childWs.id, created.id);
      assert.equal(registry.findOpenByPath(childDir), undefined);
      assert.equal(registry.findOpenByPath(repoDir)?.nested, false);

      // Close project: moves repoDir from open index to closed index; detached childDir stays unindexed.
      const closed = registry.closeProject(created.id);
      assert.equal(closed.state, 'closed');
      assert.equal(registry.findOpenByPath(repoDir), undefined);
      assert.equal(registry.findClosedByPath(repoDir)?.project.id, created.id);
      assert.equal(registry.findClosedByPath(childDir), undefined);
      assert.equal(registry.findWorkspacesByRoot(repoDir).length, 0);

      // Re-create for the same path reopens the closed row instead of minting a new id.
      const reopened = registry.createProject('Theme A v2', dataRoot, repoDir);
      assert.equal(reopened.id, created.id);
      assert.equal(reopened.state, 'open');
      assert.equal(reopened.name, 'Theme A v2');
      assert.equal(reopened.color, '#11cc88');
      assert.equal(reopened.starred, true);
      assert.equal(registry.getShopBindings(reopened.id).length, 1);
      assert.equal(registry.listProjects().length, 1);

      // Index must now reflect the reopened open state and cleared closed state.
      const openHit = registry.findOpenByPath(repoDir);
      assert.ok(openHit);
      assert.equal(openHit.project.id, created.id);
      assert.equal(openHit.workspace.id, mainWs.id);
      assert.equal(openHit.nested, false);
      assert.equal(registry.findClosedByPath(repoDir), undefined);
      assert.equal(registry.findWorkspacesByRoot(repoDir).length, 1);

      // A second close + reopen cycle keeps indexes consistent.
      registry.closeProject(created.id);
      assert.equal(registry.findOpenByPath(repoDir), undefined);
      assert.equal(registry.findClosedByPath(repoDir)?.project.id, created.id);
      const reopenedAgain = registry.reopenProject(created.id, { workspaceRootPath: repoDir });
      assert.equal(reopenedAgain.project.id, created.id);
      assert.equal(reopenedAgain.workspace?.id, mainWs.id);
      assert.equal(registry.findOpenByPath(repoDir)?.project.id, created.id);
      assert.equal(registry.findClosedByPath(repoDir), undefined);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('collapses duplicate boot-seed rows (registerProject + registerWorkspace) to one project per distinct path', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-reg-boot-seed-'));
    const dataRoot = path.join(tmpDir, 'control-plane');
    const distinctDirs = ['Dientulinhanh', 'Sartor', 'AntiFan', 'ShopB'].map((name) => {
      const full = path.join(tmpDir, name);
      fs.mkdirSync(full, { recursive: true });
      return full;
    });

    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(' '));
    try {
      const registry = new ProjectRegistry();
      const firstProjectIds = new Map<string, string>();
      const firstWorkspaceIds = new Map<string, string>();

      // Simulate 12 validated capsules in workspace-capsules.json covering only 4 distinct paths
      // (the same registerProject + registerWorkspace flow registerValidatedCapsule executes at boot).
      for (let round = 0; round < 3; round++) {
        for (const dir of distinctDirs) {
          const projectId = makeControlPlaneId('project');
          const workspaceId = makeControlPlaneId('workspace');
          const spelled = round === 0
            ? dir
            : round === 1
              ? dir.replace(/\\/g, '/').toUpperCase() + '/'
              : `${dir}${path.sep}.`;

          registry.registerProject({
            id: projectId,
            name: `${path.basename(dir)}-${round}`,
            dataRoot,
            state: 'open',
            createdAt: 1000 + round,
            updatedAt: 1000 + round,
          });
          const ws = registry.registerWorkspace({
            id: workspaceId,
            projectId,
            rootPath: spelled,
            state: 'attached',
            createdAt: 1000 + round,
            updatedAt: 1000 + round,
          });

          if (round === 0) {
            firstProjectIds.set(dir, projectId);
            firstWorkspaceIds.set(dir, workspaceId);
          } else {
            assert.equal(ws.projectId, firstProjectIds.get(dir), 'duplicate seed must return original owner project');
            assert.equal(ws.id, firstWorkspaceIds.get(dir), 'duplicate seed must return original owner workspace');
          }
        }
      }

      const openProjects = registry.listProjects().filter((p) => p.state === 'open');
      assert.equal(openProjects.length, distinctDirs.length, 'must collapse 12 duplicate capsules to 4 open projects');
      assert.equal(registry.listProjects().length, distinctDirs.length, 'must leave no orphan duplicate project rows');
      assert.equal(registry.listAllWorkspaces().length, distinctDirs.length, 'must leave exactly one workspace per path');
      for (const dir of distinctDirs) {
        const owners = registry.findWorkspacesByRoot(dir);
        assert.equal(owners.length, 1);
        assert.equal(owners[0]?.projectId, firstProjectIds.get(dir));
      }
      assert.equal(warnings.length, distinctDirs.length * 2);
    } finally {
      console.warn = origWarn;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('default control-plane lease never blocks a real project from owning a path', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-reg-default-lease-'));
    const dataRoot = path.join(tmpDir, 'control-plane');
    const dir = path.join(tmpDir, 'real-project');
    fs.mkdirSync(dir, { recursive: true });
    try {
      const registry = new ProjectRegistry();
      registry.ensureInitialWorkspace(
        CONTROL_PLANE_DEFAULT_PROJECT_ID,
        CONTROL_PLANE_DEFAULT_WORKSPACE_ID,
        dir,
        dataRoot,
      );
      assert.equal(registry.findOpenByPath(dir), undefined);
      assert.equal(registry.findWorkspacesByRoot(dir).length, 0);

      const real = registry.createProject('Real Project', dataRoot, dir);
      assert.notEqual(real.id, CONTROL_PLANE_DEFAULT_PROJECT_ID);
      assert.equal(registry.findOpenByPath(dir)?.project.id, real.id);
      assert.equal(registry.findWorkspacesByRoot(dir)[0]?.projectId, real.id);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
