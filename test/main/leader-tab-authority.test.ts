/**
 * A Leader drives the web tabs of its workers' projects, as it drives their terminals. The authority
 * is narrow: only a Leader terminal, only tabs a worker owns or that measure into a worker's project.
 * Runs under plain node: every seam is a double.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert';

import { createLeaderTabAuthority } from '../../src/main/leader/leader-tab-authority';
import { CapabilityCatalogue } from '../../src/main/tools/capability-catalogue';
import { AttachmentRegistry } from '../../src/main/run/attachment-registry';
import { CapabilityError, issueRuntimeLease, makeControlPlaneId } from '../../src/shared/control-plane-contracts';

interface World {
  leaders: Set<string>;
  workers: Record<string, string[]>;
  tabOwners: Record<string, string[]>;
  tabProject: Record<string, string>;
  terminalProject: Record<string, string>;
}

function world(): World {
  return {
    leaders: new Set(['leader-1', 'leader-2']),
    workers: { 'leader-1': ['worker-a'], 'leader-2': ['worker-z'] },
    tabOwners: {
      'tab-leader': ['leader-1'],
      'tab-worker-a': ['worker-a'],
      'tab-worker-z': ['worker-z'],
      'tab-user-in-a': [],
      'tab-user-elsewhere': [],
    },
    tabProject: { 'tab-user-in-a': 'project-a', 'tab-worker-a': 'project-a', 'tab-user-elsewhere': 'project-x' },
    terminalProject: { 'worker-a': 'project-a', 'worker-z': 'project-z', 'leader-1': 'project-apps' },
  };
}

function authorityOf(w: World) {
  return createLeaderTabAuthority({
    isLeader: (id) => w.leaders.has(id),
    workersOf: (id) => w.workers[id] ?? [],
    tabOwnerTerminals: (tabId) => w.tabOwners[tabId] ?? [],
    tabProjectId: (tabId) => w.tabProject[tabId],
    terminalProjectId: (id) => w.terminalProject[id],
  });
}

describe('leader tab authority', () => {
  it('lets a Leader drive a tab its worker owns, in another project', () => {
    const auth = authorityOf(world());
    assert.equal(auth.leaderDrivesTab('leader-1', 'tab-worker-a'), true);
  });

  it('lets a Leader drive a tab that only measures into its worker\'s project', () => {
    const auth = authorityOf(world());
    assert.equal(auth.leaderDrivesTab('leader-1', 'tab-user-in-a'), true);
  });

  it('refuses a tab in an unrelated project and another Leader\'s worker tabs', () => {
    const auth = authorityOf(world());
    assert.equal(auth.leaderDrivesTab('leader-1', 'tab-user-elsewhere'), false);
    assert.equal(auth.leaderDrivesTab('leader-1', 'tab-worker-z'), false);
  });

  it('gives a worker or any other terminal nothing', () => {
    const auth = authorityOf(world());
    assert.equal(auth.leaderDrivesTab('worker-a', 'tab-worker-a'), false);
    assert.equal(auth.leaderDrivesTab('terminal-9', 'tab-worker-a'), false);
    assert.equal(auth.leaderDrivesTab('', 'tab-worker-a'), false);
  });

  it('gives a Leader with no workers nothing', () => {
    const w = world();
    w.workers['leader-1'] = [];
    assert.equal(authorityOf(w).leaderDrivesTab('leader-1', 'tab-user-in-a'), false);
  });

  it('follows the Leader that owns the bound tab, not the requested tab\'s owner', () => {
    const auth = authorityOf(world());
    assert.equal(auth.leaderDrivesViaPrimary('tab-leader', 'tab-worker-a'), true);
    assert.equal(auth.leaderDrivesViaPrimary('tab-worker-a', 'tab-leader'), false, 'a worker\'s bound tab grants nothing over the Leader');
    assert.equal(auth.leaderDrivesViaPrimary('tab-user-elsewhere', 'tab-worker-a'), false, 'an unowned bound tab grants nothing');
  });
});

describe('leader tab authority at the retarget gate', () => {
  function catalogueOf(w: World): CapabilityCatalogue {
    const auth = authorityOf(w);
    const projectId = makeControlPlaneId('project');
    const workspaceId = makeControlPlaneId('workspace');
    const lease = issueRuntimeLease(projectId, workspaceId, 30_000, 1);
    return new CapabilityCatalogue({
      runtime: { mode: 'standalone', lifecycle: 'active' },
      projectId,
      workspaceId,
      runtimeId: lease.runtimeId,
      hostEpoch: 1,
      allowEval: true,
      isTabAllowed: (bound: string, requested: string) => bound === requested,
      resolveTabAffiliation: (id: string) => (w.tabProject[id] ? { projectId: 'project-foreign', workspaceId: 'ws-foreign' } : undefined),
      resolveTabId: (id: string) => id,
      getDocumentGeneration: () => 1,
      leaderDrivesTab: auth.leaderDrivesTab,
    });
  }

  it('accepts a worker\'s tab for the Leader\'s own attachment only', () => {
    const catalogue = catalogueOf(world());
    const scope = { projectId: 'project-apps', workspaceId: 'ws-apps' };
    assert.equal(catalogue.isTabAllowedForRetarget('tab-leader', 'tab-worker-a', { ...scope, originTerminalSessionId: 'leader-1' }), true);
    assert.equal(catalogue.isTabAllowedForRetarget('tab-leader', 'tab-worker-a', scope), false, 'no origin terminal, no authority');
    assert.equal(catalogue.isTabAllowedForRetarget('tab-leader', 'tab-worker-a', { ...scope, originTerminalSessionId: 'worker-a' }), false);
    assert.equal(catalogue.isTabAllowedForRetarget('tab-leader', 'tab-worker-z', { ...scope, originTerminalSessionId: 'leader-1' }), false);
  });

  it('treats a throwing probe as no authority', () => {
    const projectId = makeControlPlaneId('project');
    const workspaceId = makeControlPlaneId('workspace');
    const lease = issueRuntimeLease(projectId, workspaceId, 30_000, 1);
    const catalogue = new CapabilityCatalogue({
      runtime: { mode: 'standalone', lifecycle: 'active' },
      projectId, workspaceId, runtimeId: lease.runtimeId, hostEpoch: 1, allowEval: true,
      leaderDrivesTab: () => { throw new Error('probe down'); },
    });
    assert.equal(catalogue.leaderDrivesTabForOrigin('leader-1', 'tab-worker-a'), false);
  });
});

describe('leader tab authority at the attachment rebind', () => {
  async function mint(registry: AttachmentRegistry, origin: string) {
    const projectId = makeControlPlaneId('project');
    const workspaceId = makeControlPlaneId('workspace');
    const lease = issueRuntimeLease(projectId, workspaceId, 60_000, 1);
    const { record } = await registry.issueAttachment(
      makeControlPlaneId('run'),
      makeControlPlaneId('attempt'),
      projectId,
      workspaceId,
      {
        backendId: 'test-backend',
        lease,
        leaseToken: lease.token,
        hostEpoch: 1,
        tabId: 'tab-leader',
        grant: 'write',
        documentGeneration: 1,
        originTerminalSessionId: origin,
      },
    );
    return record;
  }

  function registryOf(withAuthority: boolean): AttachmentRegistry {
    const registry = new AttachmentRegistry({
      isTabAllowed: () => true,
      releaseSessionTab: () => false,
      releaseSessionTabPool: () => false,
    });
    registry.setTabAffiliationResolver((tabId) => (tabId === 'tab-worker-a'
      ? { projectId: 'project-a', workspaceId: 'ws-a' }
      : undefined));
    if (withAuthority) registry.setLeaderTabAuthority(authorityOf(world()).leaderDrivesTab);
    return registry;
  }

  it('lets a Leader rebind onto a worker project\'s tab', async () => {
    const registry = registryOf(true);
    const record = await mint(registry, 'leader-1');
    const rotated = await registry.updateAttachmentTab(record.id, 'tab-worker-a', 2);
    assert.ok(rotated);
  });

  it('still refuses the same rebind for a terminal that is not that tab\'s Leader', async () => {
    const registry = registryOf(true);
    const record = await mint(registry, 'leader-2');
    await assert.rejects(
      () => registry.updateAttachmentTab(record.id, 'tab-worker-a', 2),
      (err: unknown) => err instanceof CapabilityError && err.code === 'PROJECT_MISMATCH',
    );
  });

  it('refuses a foreign-project rebind when no Leader authority is wired', async () => {
    const registry = registryOf(false);
    const record = await mint(registry, 'leader-1');
    await assert.rejects(
      () => registry.updateAttachmentTab(record.id, 'tab-worker-a', 2),
      (err: unknown) => err instanceof CapabilityError && err.code === 'PROJECT_MISMATCH',
    );
  });
});
