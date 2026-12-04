import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { ProjectRegistry } from '../../src/main/project/project-registry';
import { WorkspaceCapsuleManager } from '../../src/main/project/workspace-capsule';
import { ensureProjectForWorkspace } from '../../src/main/project/auto-project';
import { makeControlPlaneId } from '../../src/shared/control-plane-contracts';

function makeHarness() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-auto-project-'));
  const registry = new ProjectRegistry();
  const capsules = new WorkspaceCapsuleManager({
    filePath: path.join(tmpDir, 'workspace-capsules.json'),
    affiliationAuthority: { projectRegistry: registry },
  });
  return {
    tmpDir,
    registry,
    capsules,
    deps: { registry, capsules, dataRoot: path.join(tmpDir, 'control-plane') },
    cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true }),
  };
}

describe('ensureProjectForWorkspace', () => {
  it('mints one capsule, project and workspace for a folder nobody opened yet', async () => {
    const harness = makeHarness();
    const folder = path.join(harness.tmpDir, 'fresh-worktree');
    fs.mkdirSync(folder, { recursive: true });
    try {
      const result = await ensureProjectForWorkspace(harness.deps, folder);
      assert.ok(result, 'expected a minted project');
      assert.equal(result.created, true);
      assert.equal(result.reopened, false);

      const project = harness.registry.getProject(result.projectId);
      assert.equal(project.state, 'open');
      const workspace = harness.registry.getWorkspace(result.workspaceId, result.projectId);
      assert.equal(workspace.state, 'attached');
      assert.equal(fs.realpathSync.native(workspace.rootPath), fs.realpathSync.native(folder));

      const capsules = harness.capsules.list();
      assert.equal(capsules.length, 1);
      assert.equal(capsules[0]?.projectId, result.projectId);
      assert.equal(capsules[0]?.workspaceId, result.workspaceId);
    } finally {
      harness.cleanup();
    }
  });

  it('returns the same ids on a second call and creates nothing new', async () => {
    const harness = makeHarness();
    const folder = path.join(harness.tmpDir, 'repeat-worktree');
    fs.mkdirSync(folder, { recursive: true });
    try {
      const first = await ensureProjectForWorkspace(harness.deps, folder);
      const second = await ensureProjectForWorkspace(harness.deps, folder);
      assert.ok(first && second);
      assert.equal(first.projectId, second.projectId);
      assert.equal(first.workspaceId, second.workspaceId);
      assert.equal(second.created, false);
      assert.equal(harness.capsules.list().length, 1);
      assert.equal(harness.registry.listProjects().length, 1);
    } finally {
      harness.cleanup();
    }
  });

  it('keeps a subfolder inside an existing open workspace in that project', async () => {
    const harness = makeHarness();
    const root = path.join(harness.tmpDir, 'main-repo');
    const subfolder = path.join(root, 'packages', 'app');
    fs.mkdirSync(subfolder, { recursive: true });
    try {
      const seedProject = harness.registry.createProject('main-repo', harness.tmpDir);
      const seedWorkspace = harness.registry.ensureInitialWorkspace(
        seedProject.id,
        makeControlPlaneId('workspace'),
        root,
        harness.tmpDir,
      );

      const result = await ensureProjectForWorkspace(harness.deps, subfolder);
      assert.ok(result);
      assert.equal(result.projectId, seedProject.id);
      assert.equal(result.workspaceId, seedWorkspace.id);
      assert.equal(result.created, false);
      assert.equal(harness.capsules.list().length, 0);
    } finally {
      harness.cleanup();
    }
  });

  it('reopens the project a capsule at the folder already claims', async () => {
    const harness = makeHarness();
    const folder = path.join(harness.tmpDir, 'closed-worktree');
    fs.mkdirSync(folder, { recursive: true });
    try {
      const project = harness.registry.createProject('closed-worktree', harness.tmpDir);
      const workspace = harness.registry.ensureInitialWorkspace(
        project.id,
        makeControlPlaneId('workspace'),
        folder,
        harness.tmpDir,
      );
      const capsule = harness.capsules.create('closed-worktree', folder);
      harness.capsules.setAffiliation(capsule.id, { projectId: project.id, workspaceId: workspace.id });
      harness.registry.closeProject(project.id);

      const result = await ensureProjectForWorkspace(harness.deps, folder);
      assert.ok(result);
      assert.equal(result.projectId, project.id);
      assert.equal(result.reopened, true);
      assert.equal(harness.registry.getProject(project.id).state, 'open');
    } finally {
      harness.cleanup();
    }
  });

  it('ignores a folder that does not exist', async () => {
    const harness = makeHarness();
    try {
      const result = await ensureProjectForWorkspace(harness.deps, path.join(harness.tmpDir, 'missing'));
      assert.equal(result, null);
      assert.equal(harness.registry.listProjects().length, 0);
    } finally {
      harness.cleanup();
    }
  });
});
