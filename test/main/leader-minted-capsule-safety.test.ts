/**
 * Guards protecting theme-folder projects and previously-affiliated capsules from accidental
 * deletion by Leader worker-close cleanup (`removeLeaderMintedCapsule` / `removeLeaderMintedProject`):
 *   1. `removeProjectEntry` clears any stale `LeaderRegistry` minted record for the project's
 *      capsule so later workers in that folder never inherit a stale minted-cleanup target.
 *   2. `removeLeaderMintedCapsule` refuses capsules with `migrationMarker: 'explicit'`
 *      (`CAPSULE_WAS_EXPLICIT_PROJECT`) — a capsule whose project affiliation was later cleared
 *      was an explicit project, never an orphan that "never became a project".
 *   3. `removeLeaderMintedCapsule` refuses capsules carrying `shopBindings` (`CAPSULE_HAS_SHOP_BINDINGS`).
 *   4. `removeLeaderMintedProject` refuses projects carrying durable shop bindings
 *      (`PROJECT_HAS_SHOP_BINDINGS`).
 */
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { installElectronStub } from '../support/electron-stub';

installElectronStub();

import { WorkspaceCapsuleManager } from '../../src/main/project/workspace-capsule';
import { LeaderRegistry } from '../../src/main/leader/leader-registry';
import { TerminalManager } from '../../src/main/browser/terminal-manager';
import {
  isKnownProjectId,
  projectRegistry as sharedProjectRegistry,
  removeLeaderMintedCapsule,
  removeLeaderMintedProject,
  removeProjectEntry,
  setCapsuleManagerForTesting,
  synchronizeCapsulesWithRegistry,
} from '../../src/main/index';

const PROJECT_DEMO = 'project-733d5990-aa23-40b6-8485-06c1e4d86672';
const WORKSPACE_DEMO = 'workspace-30145985-649f-455c-a8e7-31ab551b65fc';
const CAPSULE_DEMO = 'capsule-f508e4c3-eb81-4181-90d5-7aa9c6295860';
const CAPSULE_ACTIVE = 'capsule-active-guard';

let tmpDir = '';
let scratchRoot = '';
let previousScratchRoots: string | undefined;
let previousConfigDir: string | undefined;
let themeFolder = '';
let manager: WorkspaceCapsuleManager;
let restoreTerminals: () => void = () => undefined;

function installNoTerminals(): () => void {
  const fake = {
    listSessions: () => [],
    sessionOwnerKey: () => undefined,
    sessionCapsuleId: () => undefined,
    closeSession: async () => true,
  };
  const holder = TerminalManager as unknown as { instance?: unknown };
  const previous = holder.instance;
  holder.instance = fake;
  return () => {
    holder.instance = previous;
  };
}

function seedState(capsuleOverrides: Record<string, unknown> = {}): string {
  const capsulesPath = path.join(tmpDir, 'workspace-capsules.json');
  fs.writeFileSync(
    capsulesPath,
    JSON.stringify(
      {
        version: 2,
        activeCapsuleId: CAPSULE_ACTIVE,
        capsules: [
          {
            id: CAPSULE_ACTIVE,
            name: 'Active',
            workspacePath: path.join(tmpDir, 'active-root'),
            state: {},
            createdAt: 1000,
            updatedAt: 1000,
            migrationMarker: 'legacy',
          },
          {
            id: CAPSULE_DEMO,
            name: 'Sapo-Demo-36rjicda',
            workspacePath: themeFolder,
            state: {},
            createdAt: 1000,
            updatedAt: 1000,
            projectId: PROJECT_DEMO,
            workspaceId: WORKSPACE_DEMO,
            migrationMarker: 'explicit',
            ...capsuleOverrides,
          },
        ],
      },
      null,
      2
    ),
    'utf8'
  );
  manager = new WorkspaceCapsuleManager({
    filePath: capsulesPath,
    affiliationAuthority: { projectRegistry: sharedProjectRegistry },
  });
  setCapsuleManagerForTesting(manager);
  synchronizeCapsulesWithRegistry(manager, sharedProjectRegistry, tmpDir);
  return capsulesPath;
}

describe('leader minted capsule & project safety guards', () => {
  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-minted-safety-'));
    process.env.ANTIFAN_USER_DATA = path.join(tmpDir, 'user-data');
    fs.mkdirSync(process.env.ANTIFAN_USER_DATA, { recursive: true });
    previousConfigDir = process.env.ANTIFAN_CONFIG_DIR;
    process.env.ANTIFAN_CONFIG_DIR = path.join(tmpDir, 'config');
    fs.mkdirSync(process.env.ANTIFAN_CONFIG_DIR, { recursive: true });
    scratchRoot = path.join(tmpDir, 'leader-scratch');
    previousScratchRoots = process.env.ANTIFAN_LEADER_SCRATCH_ROOTS;
    process.env.ANTIFAN_LEADER_SCRATCH_ROOTS = scratchRoot;
    sharedProjectRegistry.attachAppearanceStore({
      get: () => ({}),
      set: () => ({}),
      remove: () => true,
    });
  });

  after(() => {
    delete process.env.ANTIFAN_USER_DATA;
    if (previousConfigDir === undefined) delete process.env.ANTIFAN_CONFIG_DIR;
    else process.env.ANTIFAN_CONFIG_DIR = previousConfigDir;
    if (previousScratchRoots === undefined) delete process.env.ANTIFAN_LEADER_SCRATCH_ROOTS;
    else process.env.ANTIFAN_LEADER_SCRATCH_ROOTS = previousScratchRoots;
    LeaderRegistry.resetInstance();
    setCapsuleManagerForTesting(null);
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  });

  beforeEach(() => {
    LeaderRegistry.resetInstance();
    themeFolder = path.join(tmpDir, 'themes', 'f1genz', 'Purity', 'Sapo-Demo-36rjicda');
    fs.mkdirSync(themeFolder, { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'active-root'), { recursive: true });
    fs.rmSync(path.join(process.env.ANTIFAN_USER_DATA ?? '', 'saved-tabs.json'), { force: true });
    restoreTerminals = installNoTerminals();
  });

  afterEach(() => {
    restoreTerminals();
    try {
      for (const binding of sharedProjectRegistry.getShopBindings(PROJECT_DEMO)) {
        sharedProjectRegistry.removeShopBinding(PROJECT_DEMO, binding.shopId);
      }
    } catch {}
    try {
      const record = sharedProjectRegistry.getProject(PROJECT_DEMO);
      sharedProjectRegistry.registerProject({ ...record, state: 'closed' });
    } catch {}
  });

  it('1) removeProjectEntry clears stale LeaderRegistry minted entry and removeLeaderMintedCapsule refuses an explicit unaffiliated capsule', async () => {
    const capsulesPath = seedState();
    const leaderReg = LeaderRegistry.getInstance();
    leaderReg.setLeader('terminal-lead', true);
    assert.strictEqual(
      leaderReg.recordMinted('terminal-old', {
        capsuleId: CAPSULE_DEMO,
        workspacePath: themeFolder,
        leaderId: 'terminal-lead',
        mintedProjectId: PROJECT_DEMO,
      }),
      true
    );

    // Stage 1: user removes project entry -> affiliation clears, migrationMarker stays 'explicit'.
    const removed = await removeProjectEntry({ projectId: PROJECT_DEMO });
    assert.deepStrictEqual(removed, { status: 'REMOVED', projectId: PROJECT_DEMO });
    assert.strictEqual(leaderReg.mintedOf('terminal-old'), undefined, 'removeProjectEntry must clear stale LeaderRegistry minted tracking');
    assert.strictEqual(leaderReg.recordJoined('terminal-worker-later', CAPSULE_DEMO), false, 'later worker in the theme folder must not inherit a cleared minted capsule');

    // Stage 2 defense-in-depth: even if a stale minted record invoked removeLeaderMintedCapsule,
    // an explicit previously-affiliated capsule must be refused and preserved on disk.
    const capsuleRemoval = await removeLeaderMintedCapsule({ capsuleId: CAPSULE_DEMO, mintedBy: 'caller' });
    assert.deepStrictEqual(capsuleRemoval, {
      status: 'REFUSED',
      reason: 'CAPSULE_WAS_EXPLICIT_PROJECT',
      capsuleId: CAPSULE_DEMO,
    });
    assert.ok(manager.list().some((c) => c.id === CAPSULE_DEMO), 'explicit capsule must remain in memory');
    const onDisk = JSON.parse(fs.readFileSync(capsulesPath, 'utf8')) as { capsules: Array<{ id: string }> };
    assert.ok(onDisk.capsules.some((c) => c.id === CAPSULE_DEMO), 'explicit capsule must remain persisted on disk');
  });

  it('2) removeLeaderMintedCapsule refuses an unaffiliated legacy capsule that carries shopBindings', async () => {
    seedState({
      projectId: undefined,
      workspaceId: undefined,
      migrationMarker: 'legacy',
      shopBindings: [
        {
          shopId: 'sapo:f1genz-purity-demo-36rjicda.mysapo.net',
          platform: 'sapo',
          environment: 'dev',
          storefrontDomains: ['f1genz-purity-demo-36rjicda.mysapo.net'],
        },
      ],
    });

    const result = await removeLeaderMintedCapsule({ capsuleId: CAPSULE_DEMO, mintedBy: 'caller' });
    assert.deepStrictEqual(result, {
      status: 'REFUSED',
      reason: 'CAPSULE_HAS_SHOP_BINDINGS',
      capsuleId: CAPSULE_DEMO,
    });
    assert.ok(manager.list().some((c) => c.id === CAPSULE_DEMO));
  });

  it('3) removeLeaderMintedProject refuses a minted project that has durable shop bindings', async () => {
    themeFolder = path.join(scratchRoot, 'shop-bound-job');
    fs.mkdirSync(themeFolder, { recursive: true });
    seedState();
    sharedProjectRegistry.setShopBinding(PROJECT_DEMO, {
      shopId: 'sapo:f1genz-purity-demo-36rjicda.mysapo.net',
      platform: 'sapo',
      environment: 'dev',
      storefrontDomains: ['f1genz-purity-demo-36rjicda.mysapo.net'],
      draftThemeIds: ['1188987'],
      workspaceId: WORKSPACE_DEMO,
    });

    const result = await removeLeaderMintedProject(CAPSULE_DEMO, PROJECT_DEMO);
    assert.deepStrictEqual(result, {
      status: 'REFUSED',
      reason: 'PROJECT_HAS_SHOP_BINDINGS',
      projectId: PROJECT_DEMO,
    });
    assert.strictEqual(isKnownProjectId(PROJECT_DEMO), true, 'shop-bound project must remain open');
  });
});
