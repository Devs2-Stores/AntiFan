import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { installElectronStub } from '../support/electron-stub';

// The stub must be in the require cache before src/main/index is loaded: an import that throws
// registers no case, and a file with no registered case still reports as one passing test.
installElectronStub();

import { ProjectRegistry } from '../../src/main/project/project-registry';
import { WorkspaceCapsuleManager } from '../../src/main/project/workspace-capsule';
import { ControlPlaneRuntime } from '../../src/main/control-plane/control-plane-runtime';
import type { TerminalManager } from '../../src/main/browser/terminal-manager';
import {
  CONTROL_PLANE_DEFAULT_PROJECT_ID,
  CONTROL_PLANE_DEFAULT_WORKSPACE_ID,
  isControlPlaneId,
} from '../../src/shared/control-plane-contracts';
import {
  synchronizeCapsulesWithRegistry,
  isKnownProjectId,
  resolveWindowRecord,
  hasValidatedAffiliation,
  uniqueValidatedClaim,
  projectRegistry as sharedProjectRegistry,
} from '../../src/main/index';

describe('Capsule store to ProjectRegistry synchronization', () => {

  it('a re-registered capsule never reopens a closed project and never re-attaches its workspace', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-sync-test-closed-'));
    try {
      const statePath = path.join(tmpDir, 'workspace-capsules.json');
      const wsPath = path.join(tmpDir, 'closed-workspace');
      fs.mkdirSync(wsPath, { recursive: true });
      const projectId = 'project-00000000-0000-4000-8000-0000000000c1';
      const workspaceId = 'workspace-00000000-0000-4000-8000-0000000000c1';
      fs.writeFileSync(statePath, JSON.stringify({
        version: 1,
        activeCapsuleId: 'capsule-closed',
        capsules: [{
          id: 'capsule-closed',
          name: 'Closed One',
          workspacePath: wsPath,
          state: {},
          createdAt: 1000,
          updatedAt: 1000,
          projectId,
          workspaceId,
          migrationMarker: 'explicit',
        }],
      }, null, 2), 'utf8');

      const registry = new ProjectRegistry();
      const manager = new WorkspaceCapsuleManager({ filePath: statePath, affiliationAuthority: { projectRegistry: registry } });
      synchronizeCapsulesWithRegistry(manager, registry, tmpDir);
      assert.strictEqual(registry.getProject(projectId).state, 'open');

      registry.closeProject(projectId);

      const second = synchronizeCapsulesWithRegistry(manager, registry, tmpDir);
      assert.strictEqual(registry.getProject(projectId).state, 'closed', 'a background sync must never reopen what the owner closed');
      assert.strictEqual(second.registeredProjects, 0);
      assert.strictEqual(second.registeredWorkspaces, 0);
      assert.throws(() => registry.getWorkspace(workspaceId, projectId), /Workspace is detached/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('a legacy capsule over a closed project folder mints no duplicate project', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-sync-test-closed-legacy-'));
    try {
      const statePath = path.join(tmpDir, 'workspace-capsules.json');
      const wsPath = path.join(tmpDir, 'retired-workspace');
      fs.mkdirSync(wsPath, { recursive: true });

      const registry = new ProjectRegistry();
      const closedProjectId = 'project-00000000-0000-4000-8000-0000000000c2';
      const closedWorkspaceId = 'workspace-00000000-0000-4000-8000-0000000000c2';
      registry.registerProject({ id: closedProjectId, name: 'Retired', dataRoot: path.resolve(tmpDir), state: 'open', createdAt: 1000, updatedAt: 1000 });
      registry.registerWorkspace({ id: closedWorkspaceId, projectId: closedProjectId, rootPath: path.resolve(wsPath), state: 'attached', createdAt: 1000, updatedAt: 1000 });
      registry.closeProject(closedProjectId);

      fs.writeFileSync(statePath, JSON.stringify({
        version: 1,
        activeCapsuleId: 'capsule-retired-legacy',
        capsules: [{
          id: 'capsule-retired-legacy',
          name: 'Retired',
          workspacePath: wsPath,
          state: {},
          createdAt: 1000,
          updatedAt: 1000,
          migrationMarker: 'legacy',
        }],
      }, null, 2), 'utf8');

      const manager = new WorkspaceCapsuleManager({ filePath: statePath, affiliationAuthority: { projectRegistry: registry } });
      const result = synchronizeCapsulesWithRegistry(manager, registry, tmpDir);
      assert.strictEqual(result.registeredProjects, 0, 'the closed row already owns the folder');
      assert.strictEqual(registry.listProjects().length, 1);
      assert.strictEqual(registry.getProject(closedProjectId).state, 'closed');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('a capsule-claimed project becomes openable and control-plane-resolvable after synchronization', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-sync-test-1-'));
    try {
      const statePath = path.join(tmpDir, 'workspace-capsules.json');
      const wsPath = path.join(tmpDir, 'beta-workspace');
      fs.mkdirSync(wsPath, { recursive: true });

      const registry = new ProjectRegistry();
      const manager = new WorkspaceCapsuleManager({
        filePath: statePath,
        affiliationAuthority: { projectRegistry: registry },
      });

      const projectId = 'project-00000000-0000-4000-8000-0000000000d2';
      const workspaceId = 'workspace-00000000-0000-4000-8000-0000000000d2';

      // Seed explicit capsule into the file as the matrix harness does
      const capsuleData = {
        version: 1,
        activeCapsuleId: 'capsule-beta',
        capsules: [
          {
            id: 'capsule-beta',
            name: 'Matrix Beta',
            workspacePath: wsPath,
            state: {},
            createdAt: 1000,
            updatedAt: 1000,
            projectId,
            workspaceId,
            migrationMarker: 'explicit',
          },
        ],
      };
      fs.writeFileSync(statePath, JSON.stringify(capsuleData, null, 2), 'utf8');

      // Re-read with manager
      const reloadedManager = new WorkspaceCapsuleManager({
        filePath: statePath,
        affiliationAuthority: { projectRegistry: registry },
      });

      // Before synchronization: registry knows nothing about beta
      assert.strictEqual(registry.listProjects().length, 0);
      assert.throws(
        () => registry.getWorkspace(workspaceId, projectId),
        /Workspace not found/,
      );

      // Run synchronization
      const syncResult = synchronizeCapsulesWithRegistry(reloadedManager, registry, tmpDir);
      assert.strictEqual(syncResult.registeredProjects, 1);
      assert.strictEqual(syncResult.registeredWorkspaces, 1);

      // After synchronization: project and workspace are registered and control-plane-resolvable
      const project = registry.getProject(projectId);
      assert.strictEqual(project.id, projectId);
      assert.strictEqual(project.name, 'Matrix Beta');
      assert.strictEqual(project.state, 'open');

      const workspace = registry.getWorkspace(workspaceId, projectId);
      assert.strictEqual(workspace.id, workspaceId);
      assert.strictEqual(workspace.projectId, projectId);
      assert.strictEqual(workspace.state, 'attached');
      assert.strictEqual(workspace.rootPath, path.resolve(wsPath));

      // Also verify shared registry instance
      synchronizeCapsulesWithRegistry(reloadedManager, sharedProjectRegistry, tmpDir);
      assert.strictEqual(isKnownProjectId(projectId), true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('a legacy capsule missing ids gets minted, persisted via capsule store, registered, and stays idempotent on rerun', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-sync-test-2-'));
    try {
      const statePath = path.join(tmpDir, 'workspace-capsules.json');
      const wsPath = path.join(tmpDir, 'unaffiliated-workspace');
      fs.mkdirSync(wsPath, { recursive: true });

      const registry = new ProjectRegistry();
      const manager = new WorkspaceCapsuleManager({
        filePath: statePath,
        affiliationAuthority: { projectRegistry: registry },
      });

      const created = manager.create('Legacy Workspace', wsPath);
      assert.strictEqual(created.projectId, undefined);
      assert.strictEqual(created.workspaceId, undefined);

      const syncResult = synchronizeCapsulesWithRegistry(manager, registry, tmpDir);
      assert.strictEqual(syncResult.registeredProjects, 1);
      assert.strictEqual(syncResult.registeredWorkspaces, 1);

      const updated = manager.get(created.id);
      if (!hasValidatedAffiliation(updated)) {
        assert.fail('expected backfilled capsule to have validated affiliation');
      }
      assert.ok(isControlPlaneId(updated.projectId, 'project'));
      assert.ok(isControlPlaneId(updated.workspaceId, 'workspace'));
      assert.strictEqual(updated.migrationMarker, 'explicit');

      const project = registry.getProject(updated.projectId);
      assert.strictEqual(project.name, 'Legacy Workspace');
      assert.strictEqual(project.state, 'open');

      const workspace = registry.getWorkspace(updated.workspaceId, updated.projectId);
      assert.strictEqual(workspace.rootPath, path.resolve(wsPath));
      assert.strictEqual(workspace.state, 'attached');

      const diskAfterFirst = fs.readFileSync(statePath, 'utf8');

      const secondResult = synchronizeCapsulesWithRegistry(manager, registry, tmpDir);
      assert.strictEqual(secondResult.registeredProjects, 0);
      assert.strictEqual(secondResult.registeredWorkspaces, 0);
      assert.strictEqual(fs.readFileSync(statePath, 'utf8'), diskAfterFirst);
      assert.strictEqual(manager.get(created.id).projectId, updated.projectId);
      assert.strictEqual(manager.get(created.id).workspaceId, updated.workspaceId);

      const reloaded = new WorkspaceCapsuleManager({
        filePath: statePath,
        affiliationAuthority: { projectRegistry: registry },
      });
      const thirdResult = synchronizeCapsulesWithRegistry(reloaded, registry, tmpDir);
      assert.strictEqual(thirdResult.registeredProjects, 0);
      assert.strictEqual(thirdResult.registeredWorkspaces, 0);
      assert.strictEqual(fs.readFileSync(statePath, 'utf8'), diskAfterFirst);

      const freshRegistry = new ProjectRegistry();
      const reloadedForFreshRegistry = new WorkspaceCapsuleManager({
        filePath: statePath,
        affiliationAuthority: { projectRegistry: freshRegistry },
      });
      const freshResult = synchronizeCapsulesWithRegistry(reloadedForFreshRegistry, freshRegistry, tmpDir);
      assert.strictEqual(freshResult.registeredProjects, 1);
      assert.strictEqual(freshResult.registeredWorkspaces, 1);
      assert.strictEqual(freshRegistry.getWorkspace(updated.workspaceId, updated.projectId).rootPath, path.resolve(wsPath));
      assert.strictEqual(fs.readFileSync(statePath, 'utf8'), diskAfterFirst);

      assert.strictEqual(isKnownProjectId('project-00000000-0000-4000-8000-0000000000ff'), false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('duplicate legacy capsules for one path keep existing explicit affiliation intact and mint only one representative', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-sync-test-dup-path-'));
    try {
      const statePath = path.join(tmpDir, 'workspace-capsules.json');
      const explicitDir = path.join(tmpDir, 'explicit-dir');
      const multiLegacyDir = path.join(tmpDir, 'multi-legacy-dir');
      fs.mkdirSync(explicitDir, { recursive: true });
      fs.mkdirSync(multiLegacyDir, { recursive: true });

      const explicitProjectId = 'project-00000000-0000-4000-8000-0000000000f1';
      const explicitWorkspaceId = 'workspace-00000000-0000-4000-8000-0000000000f1';

      fs.writeFileSync(statePath, JSON.stringify({
        version: 2,
        activeCapsuleId: 'capsule-explicit-owner',
        capsules: [
          {
            id: 'capsule-legacy-shadow',
            name: 'Shadow Legacy',
            workspacePath: explicitDir,
            state: {},
            createdAt: 500,
            updatedAt: 500,
            migrationMarker: 'legacy',
          },
          {
            id: 'capsule-explicit-owner',
            name: 'Explicit Owner',
            workspacePath: explicitDir,
            state: {},
            createdAt: 1000,
            updatedAt: 1000,
            projectId: explicitProjectId,
            workspaceId: explicitWorkspaceId,
            migrationMarker: 'explicit',
          },
          {
            id: 'capsule-legacy-old',
            name: 'Legacy Old',
            workspacePath: multiLegacyDir,
            state: {},
            createdAt: 1000,
            updatedAt: 1000,
            migrationMarker: 'legacy',
          },
          {
            id: 'capsule-legacy-new',
            name: 'Legacy New',
            workspacePath: multiLegacyDir,
            state: {},
            createdAt: 1500,
            updatedAt: 2000,
            migrationMarker: 'legacy',
          },
        ],
      }, null, 2), 'utf8');

      const registry = new ProjectRegistry();
      const manager = new WorkspaceCapsuleManager({
        filePath: statePath,
        affiliationAuthority: { projectRegistry: registry },
      });

      const first = synchronizeCapsulesWithRegistry(manager, registry, tmpDir);
      assert.strictEqual(first.registeredProjects, 2);
      assert.strictEqual(first.registeredWorkspaces, 2);

      const owner = manager.get('capsule-explicit-owner');
      assert.strictEqual(owner.projectId, explicitProjectId);
      assert.strictEqual(owner.workspaceId, explicitWorkspaceId);
      assert.strictEqual(manager.get('capsule-legacy-shadow').projectId, undefined);
      assert.strictEqual(manager.get('capsule-legacy-shadow').workspaceId, undefined);
      assert.deepStrictEqual(
        registry.findWorkspacesByRoot(explicitDir).map((ws) => ws.projectId),
        [explicitProjectId],
      );

      const winner = manager.get('capsule-legacy-new');
      if (!hasValidatedAffiliation(winner)) {
        assert.fail('expected winning legacy capsule to have validated affiliation');
      }
      assert.strictEqual(winner.migrationMarker, 'explicit');
      assert.strictEqual(manager.get('capsule-legacy-old').projectId, undefined);
      assert.strictEqual(manager.get('capsule-legacy-old').workspaceId, undefined);
      assert.deepStrictEqual(
        registry.findWorkspacesByRoot(multiLegacyDir).map((ws) => ws.projectId),
        [winner.projectId],
      );

      const diskAfterFirst = fs.readFileSync(statePath, 'utf8');
      const second = synchronizeCapsulesWithRegistry(manager, registry, tmpDir);
      assert.strictEqual(second.registeredProjects, 0);
      assert.strictEqual(second.registeredWorkspaces, 0);
      assert.strictEqual(fs.readFileSync(statePath, 'utf8'), diskAfterFirst);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('a persisted explicit marker without a workspace id authorizes nothing', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-sync-test-4-'));
    try {
      const statePath = path.join(tmpDir, 'workspace-capsules.json');
      const wsPath = path.join(tmpDir, 'explicit-marker-without-workspace');
      fs.mkdirSync(wsPath, { recursive: true });

      const registry = new ProjectRegistry();
      const projectId = 'project-00000000-0000-4000-8000-0000000000d4';

      // Reachable from disk: the loader honours a persisted marker without checking that the
      // record also carries the workspace id the marker implies.
      fs.writeFileSync(statePath, JSON.stringify({
        version: 1,
        activeCapsuleId: 'capsule-incomplete',
        capsules: [
          {
            id: 'capsule-incomplete',
            name: 'Marker Only',
            workspacePath: wsPath,
            state: {},
            createdAt: 1000,
            updatedAt: 1000,
            projectId,
            migrationMarker: 'explicit',
          },
        ],
      }, null, 2), 'utf8');

      const manager = new WorkspaceCapsuleManager({
        filePath: statePath,
        affiliationAuthority: { projectRegistry: registry },
      });

      const [loaded] = manager.list();
      assert.ok(loaded);
      assert.strictEqual(loaded.migrationMarker, 'explicit');
      assert.strictEqual(loaded.workspaceId, undefined);
      assert.strictEqual(hasValidatedAffiliation(loaded), false);

      const syncResult = synchronizeCapsulesWithRegistry(manager, registry, tmpDir);
      assert.strictEqual(syncResult.registeredProjects, 0);
      assert.strictEqual(syncResult.registeredWorkspaces, 0);
      assert.strictEqual(registry.listAllWorkspaces().length, 0);
      assert.strictEqual(
        uniqueValidatedClaim(manager.list(), projectId),
        undefined,
        'an incomplete record must not authorize an open: it names no workspace the registry could resolve',
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('duplicate projectId capsules keep matching workspacePath, reassign duplicate with one log line, and stay idempotent', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-sync-test-5-'));
    try {
      const statePath = path.join(tmpDir, 'workspace-capsules.json');
      const firstPath = path.join(tmpDir, 'claim-a');
      const secondPath = path.join(tmpDir, 'claim-b');
      fs.mkdirSync(firstPath, { recursive: true });
      fs.mkdirSync(secondPath, { recursive: true });

      const sharedProjectId = 'project-00000000-0000-4000-8000-0000000000d5';
      const matchingWorkspaceId = 'workspace-00000000-0000-4000-8000-0000000000d6';

      const registry = new ProjectRegistry();
      registry.ensureInitialWorkspace(sharedProjectId, matchingWorkspaceId, secondPath, tmpDir);

      fs.writeFileSync(statePath, JSON.stringify({
        version: 2,
        activeCapsuleId: 'capsule-claim-a',
        capsules: [
          {
            id: 'capsule-claim-a',
            name: 'Claim A',
            workspacePath: firstPath,
            state: {},
            createdAt: 1000,
            updatedAt: 2000,
            projectId: sharedProjectId,
            workspaceId: 'workspace-00000000-0000-4000-8000-0000000000d5',
            migrationMarker: 'explicit',
          },
          {
            id: 'capsule-claim-b',
            name: 'Claim B',
            workspacePath: secondPath,
            state: {},
            createdAt: 1000,
            updatedAt: 1000,
            projectId: sharedProjectId,
            workspaceId: matchingWorkspaceId,
            migrationMarker: 'explicit',
          },
        ],
      }, null, 2), 'utf8');

      const manager = new WorkspaceCapsuleManager({
        filePath: statePath,
        affiliationAuthority: { projectRegistry: registry },
      });

      const warnings: string[] = [];
      const originalWarn = console.warn;
      console.warn = (...args: unknown[]) => {
        warnings.push(args.map((arg) => String(arg)).join(' '));
      };
      let firstSync: { registeredProjects: number; registeredWorkspaces: number };
      try {
        firstSync = synchronizeCapsulesWithRegistry(manager, registry, tmpDir);
      } finally {
        console.warn = originalWarn;
      }

      assert.strictEqual(firstSync.registeredProjects, 1);
      assert.strictEqual(firstSync.registeredWorkspaces, 1);
      assert.strictEqual(warnings.length, 1);
      assert.match(warnings[0] ?? '', new RegExp(sharedProjectId));
      assert.match(warnings[0] ?? '', /capsule-claim-b/);
      assert.match(warnings[0] ?? '', /capsule-claim-a/);

      const keeper = manager.get('capsule-claim-b');
      const reassigned = manager.get('capsule-claim-a');
      if (!hasValidatedAffiliation(reassigned)) {
        assert.fail('expected reassigned duplicate capsule to have validated affiliation');
      }
      assert.strictEqual(keeper.projectId, sharedProjectId);
      assert.strictEqual(keeper.workspaceId, matchingWorkspaceId);
      assert.ok(isControlPlaneId(reassigned.projectId, 'project'));
      assert.ok(isControlPlaneId(reassigned.workspaceId, 'workspace'));
      assert.notStrictEqual(reassigned.projectId, sharedProjectId);
      assert.strictEqual(uniqueValidatedClaim(manager.list(), sharedProjectId)?.id, 'capsule-claim-b');
      assert.strictEqual(uniqueValidatedClaim(manager.list(), reassigned.projectId)?.id, 'capsule-claim-a');
      assert.deepStrictEqual(registry.findWorkspacesByRoot(secondPath).map((ws) => ws.projectId), [sharedProjectId]);
      assert.deepStrictEqual(registry.findWorkspacesByRoot(firstPath).map((ws) => ws.projectId), [reassigned.projectId]);

      const diskAfterFirst = fs.readFileSync(statePath, 'utf8');
      const warningsSecond: string[] = [];
      console.warn = (...args: unknown[]) => {
        warningsSecond.push(args.map((arg) => String(arg)).join(' '));
      };
      let secondSync: { registeredProjects: number; registeredWorkspaces: number };
      try {
        secondSync = synchronizeCapsulesWithRegistry(manager, registry, tmpDir);
      } finally {
        console.warn = originalWarn;
      }
      assert.strictEqual(secondSync.registeredProjects, 0);
      assert.strictEqual(secondSync.registeredWorkspaces, 0);
      assert.strictEqual(warningsSecond.length, 0);
      assert.strictEqual(fs.readFileSync(statePath, 'utf8'), diskAfterFirst);

      const coldStatePath = path.join(tmpDir, 'cold-workspace-capsules.json');
      fs.writeFileSync(coldStatePath, JSON.stringify({
        version: 2,
        activeCapsuleId: 'capsule-claim-a',
        capsules: [
          {
            id: 'capsule-claim-a',
            name: 'Claim A',
            workspacePath: firstPath,
            state: {},
            createdAt: 1000,
            updatedAt: 1000,
            projectId: sharedProjectId,
            workspaceId: 'workspace-00000000-0000-4000-8000-0000000000d5',
            migrationMarker: 'explicit',
          },
          {
            id: 'capsule-claim-b',
            name: 'Claim B',
            workspacePath: secondPath,
            state: {},
            createdAt: 1000,
            updatedAt: 2000,
            projectId: sharedProjectId,
            workspaceId: matchingWorkspaceId,
            migrationMarker: 'explicit',
          },
        ],
      }, null, 2), 'utf8');

      const coldRegistry = new ProjectRegistry();
      const coldManager = new WorkspaceCapsuleManager({
        filePath: coldStatePath,
        affiliationAuthority: { projectRegistry: coldRegistry },
      });
      const coldWarnings: string[] = [];
      console.warn = (...args: unknown[]) => {
        coldWarnings.push(args.map((arg) => String(arg)).join(' '));
      };
      try {
        const coldFirst = synchronizeCapsulesWithRegistry(coldManager, coldRegistry, tmpDir);
        assert.strictEqual(coldFirst.registeredProjects, 2);
        assert.strictEqual(coldFirst.registeredWorkspaces, 2);
      } finally {
        console.warn = originalWarn;
      }
      assert.strictEqual(coldWarnings.length, 1);
      assert.strictEqual(coldManager.get('capsule-claim-a').projectId, sharedProjectId);
      assert.notStrictEqual(coldManager.get('capsule-claim-b').projectId, sharedProjectId);
      assert.strictEqual(synchronizeCapsulesWithRegistry(coldManager, coldRegistry, tmpDir).registeredProjects, 0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('a capsule whose claimed workspace id differs from its path registers the claimed id', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-sync-test-3-'));
    try {
      const statePath = path.join(tmpDir, 'workspace-capsules.json');
      const wsPath = path.join(tmpDir, 'folder-name-different-from-workspace-id');
      fs.mkdirSync(wsPath, { recursive: true });

      const registry = new ProjectRegistry();
      const projectId = 'project-00000000-0000-4000-8000-0000000000d3';
      const claimedWorkspaceId = 'workspace-custom-uuid-4000-8000-0000000000d3';

      const capsuleData = {
        version: 1,
        activeCapsuleId: 'capsule-gamma',
        capsules: [
          {
            id: 'capsule-gamma',
            name: 'Matrix Gamma',
            workspacePath: wsPath,
            state: {},
            createdAt: 1000,
            updatedAt: 1000,
            projectId,
            workspaceId: claimedWorkspaceId,
            migrationMarker: 'explicit',
          },
        ],
      };
      fs.writeFileSync(statePath, JSON.stringify(capsuleData, null, 2), 'utf8');

      const manager = new WorkspaceCapsuleManager({
        filePath: statePath,
        affiliationAuthority: { projectRegistry: registry },
      });

      const syncResult = synchronizeCapsulesWithRegistry(manager, registry, tmpDir);
      assert.strictEqual(syncResult.registeredProjects, 1);
      assert.strictEqual(syncResult.registeredWorkspaces, 1);

      // Verify the exact claimed workspaceId was registered, NOT an id derived from path or newly minted
      const workspace = registry.getWorkspace(claimedWorkspaceId, projectId);
      assert.strictEqual(workspace.id, claimedWorkspaceId);
      assert.strictEqual(workspace.projectId, projectId);
      assert.strictEqual(workspace.rootPath, path.resolve(wsPath));
      assert.strictEqual(workspace.state, 'attached');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('re-running the synchronizer twice changes nothing', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-sync-test-4-'));
    try {
      const statePath = path.join(tmpDir, 'workspace-capsules.json');
      const wsPath = path.join(tmpDir, 'delta-workspace');
      fs.mkdirSync(wsPath, { recursive: true });

      const registry = new ProjectRegistry();
      const projectId = 'project-00000000-0000-4000-8000-0000000000d4';
      const workspaceId = 'workspace-00000000-0000-4000-8000-0000000000d4';

      const capsuleData = {
        version: 1,
        activeCapsuleId: 'capsule-delta',
        capsules: [
          {
            id: 'capsule-delta',
            name: 'Matrix Delta',
            workspacePath: wsPath,
            state: {},
            createdAt: 1500,
            updatedAt: 1500,
            projectId,
            workspaceId,
            migrationMarker: 'explicit',
          },
        ],
      };
      fs.writeFileSync(statePath, JSON.stringify(capsuleData, null, 2), 'utf8');

      const manager = new WorkspaceCapsuleManager({
        filePath: statePath,
        affiliationAuthority: { projectRegistry: registry },
      });

      // First run
      const firstResult = synchronizeCapsulesWithRegistry(manager, registry, tmpDir);
      assert.strictEqual(firstResult.registeredProjects, 1);
      assert.strictEqual(firstResult.registeredWorkspaces, 1);

      const projectsSnapshot1 = registry.listProjects();
      const workspacesSnapshot1 = registry.listAllWorkspaces();

      // Second run
      const secondResult = synchronizeCapsulesWithRegistry(manager, registry, tmpDir);
      assert.strictEqual(secondResult.registeredProjects, 0);
      assert.strictEqual(secondResult.registeredWorkspaces, 0);

      const projectsSnapshot2 = registry.listProjects();
      const workspacesSnapshot2 = registry.listAllWorkspaces();

      // State is identical
      assert.deepStrictEqual(projectsSnapshot2, projectsSnapshot1);
      assert.deepStrictEqual(workspacesSnapshot2, workspacesSnapshot1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('resolveWindowRecord follows fallback order for registry-only project and never produces an empty root', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-sync-test-5-'));
    try {
      const registry = sharedProjectRegistry;
      const projectId = 'project-00000000-0000-4000-8000-0000000000e1';
      const workspaceId = 'workspace-00000000-0000-4000-8000-0000000000e1';
      const rootPath = path.join(tmpDir, 'registry-root');
      fs.mkdirSync(rootPath, { recursive: true });

      // Register only in ProjectRegistry (no capsule in capsule store)
      registry.ensureInitialWorkspace(projectId, workspaceId, rootPath, tmpDir);

      const record = resolveWindowRecord({ kind: 'project', projectId });
      // 1. Registry workspace root wins
      assert.strictEqual(record.workspacePath, path.resolve(rootPath));
      assert.strictEqual(record.workspaceId, workspaceId);
      assert.strictEqual(record.projectId, projectId);
      assert.ok(record.workspacePath && record.workspacePath.length > 0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('cwd inside a backfilled legacy child capsule resolves to itself rather than an enclosing parent capsule', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-sync-test-6-'));
    try {
      const statePath = path.join(tmpDir, 'workspace-capsules.json');
      const cpDataRoot = path.join(tmpDir, 'cp');
      const appsDir = path.join(tmpDir, 'apps');
      const pancakeDir = path.join(appsDir, 'Pancake');
      const pancakeSubDir = path.join(pancakeDir, 'src');
      fs.mkdirSync(pancakeSubDir, { recursive: true });
      fs.mkdirSync(cpDataRoot, { recursive: true });

      const parentProjectId = 'project-00000000-0000-4000-8000-0000000000e9';
      const parentWorkspaceId = 'workspace-00000000-0000-4000-8000-0000000000e9';

      fs.writeFileSync(statePath, JSON.stringify({
        version: 2,
        activeCapsuleId: 'capsule-pancake',
        capsules: [
          {
            id: 'capsule-apps',
            name: 'apps',
            workspacePath: appsDir,
            state: {},
            createdAt: 1000,
            updatedAt: 1000,
            projectId: parentProjectId,
            workspaceId: parentWorkspaceId,
            migrationMarker: 'explicit',
          },
          {
            id: 'capsule-pancake',
            name: 'Pancake',
            workspacePath: pancakeDir,
            state: {},
            createdAt: 1200,
            updatedAt: 1200,
            migrationMarker: 'legacy',
          },
        ],
      }, null, 2), 'utf8');

      const registry = new ProjectRegistry();
      const manager = new WorkspaceCapsuleManager({
        filePath: statePath,
        affiliationAuthority: { projectRegistry: registry },
      });

      const syncResult = synchronizeCapsulesWithRegistry(manager, registry, tmpDir);
      assert.strictEqual(syncResult.registeredProjects, 2);
      assert.strictEqual(syncResult.registeredWorkspaces, 2);

      const pancake = manager.get('capsule-pancake');
      if (!hasValidatedAffiliation(pancake)) {
        assert.fail('expected Pancake legacy capsule to have validated affiliation');
      }
      assert.notStrictEqual(pancake.projectId, parentProjectId);

      const terminalStub = {
        sessionCapsuleId: () => undefined,
        sessionOwnerKey: () => undefined,
        getStats: () => ({ sessions: 0 }),
        getSession: () => undefined,
        listSessions: () => [],
        getActiveSessionId: () => undefined,
        getCurrentCwd: () => undefined,
      } as unknown as TerminalManager;

      const runtime = new ControlPlaneRuntime({
        projectId: CONTROL_PLANE_DEFAULT_PROJECT_ID,
        workspaceId: CONTROL_PLANE_DEFAULT_WORKSPACE_ID,
        projects: registry,
        dataRoot: cpDataRoot,
        terminal: terminalStub,
      });

      const resolvedPancake = runtime.resolveWorkspaceForSession({ cwd: pancakeDir });
      assert.strictEqual(resolvedPancake.projectId, pancake.projectId);
      assert.strictEqual(resolvedPancake.id, pancake.workspaceId);
      assert.strictEqual(resolvedPancake.rootPath, path.resolve(pancakeDir));

      const resolvedSubdir = runtime.resolveWorkspaceForSession({ cwd: pancakeSubDir });
      assert.strictEqual(resolvedSubdir.projectId, pancake.projectId);
      assert.strictEqual(resolvedSubdir.id, pancake.workspaceId);
      assert.strictEqual(resolvedSubdir.rootPath, path.resolve(pancakeDir));

      const resolvedParent = runtime.resolveWorkspaceForSession({ cwd: appsDir });
      assert.strictEqual(resolvedParent.projectId, parentProjectId);
      assert.strictEqual(resolvedParent.id, parentWorkspaceId);
      assert.strictEqual(resolvedParent.rootPath, path.resolve(appsDir));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('duplicate validated capsules with distinct projectIds for one workspace path collapse to one open project at boot seed', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-sync-test-boot-dedupe-'));
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map((arg) => String(arg)).join(' '));
    };
    try {
      const statePath = path.join(tmpDir, 'workspace-capsules.json');
      const sharedPath = path.join(tmpDir, 'Dientulinhanh');
      const otherPath = path.join(tmpDir, 'Sartor');
      fs.mkdirSync(sharedPath, { recursive: true });
      fs.mkdirSync(otherPath, { recursive: true });

      const projectA = 'project-00000000-0000-4000-8000-0000000000c1';
      const workspaceA = 'workspace-00000000-0000-4000-8000-0000000000c1';
      const projectB = 'project-00000000-0000-4000-8000-0000000000c2';
      const workspaceB = 'workspace-00000000-0000-4000-8000-0000000000c2';
      const projectC = 'project-00000000-0000-4000-8000-0000000000c3';
      const workspaceC = 'workspace-00000000-0000-4000-8000-0000000000c3';

      fs.writeFileSync(statePath, JSON.stringify({
        version: 2,
        activeCapsuleId: 'capsule-a',
        capsules: [
          {
            id: 'capsule-a',
            name: 'Dientulinhanh',
            workspacePath: sharedPath,
            state: {},
            createdAt: 1000,
            updatedAt: 1000,
            projectId: projectA,
            workspaceId: workspaceA,
            migrationMarker: 'explicit',
          },
          {
            id: 'capsule-b',
            name: 'Dientulinhanh dup',
            workspacePath: sharedPath.replace(/\\/g, '/').toUpperCase() + '/',
            state: {},
            createdAt: 2000,
            updatedAt: 2000,
            projectId: projectB,
            workspaceId: workspaceB,
            migrationMarker: 'explicit',
          },
          {
            id: 'capsule-c',
            name: 'Sartor',
            workspacePath: otherPath,
            state: {},
            createdAt: 3000,
            updatedAt: 3000,
            projectId: projectC,
            workspaceId: workspaceC,
            migrationMarker: 'explicit',
          },
        ],
      }, null, 2), 'utf8');

      const registry = new ProjectRegistry();
      const manager = new WorkspaceCapsuleManager({
        filePath: statePath,
        affiliationAuthority: { projectRegistry: registry },
      });

      synchronizeCapsulesWithRegistry(manager, registry, tmpDir);

      const openProjects = registry.listProjects().filter((p) => p.state === 'open');
      assert.strictEqual(openProjects.length, 2, '3 capsules across 2 distinct paths must seed only 2 open projects');
      assert.strictEqual(registry.listProjects().length, 2, 'no orphan duplicate project row should remain');
      assert.strictEqual(registry.listAllWorkspaces().length, 2, 'each distinct path must have exactly 1 workspace');
      assert.deepStrictEqual(registry.findWorkspacesByRoot(sharedPath).map((ws) => ws.projectId), [projectA]);
      assert.deepStrictEqual(registry.findWorkspacesByRoot(otherPath).map((ws) => ws.projectId), [projectC]);
      assert.strictEqual(registry.findOpenByPath(sharedPath)?.project.id, projectA);
      assert.strictEqual(warnings.length, 1);
    } finally {
      console.warn = originalWarn;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
