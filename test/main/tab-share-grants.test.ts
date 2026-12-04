/**
 * Tab share grants: a user hands one of their own tabs to the agents of its project.
 *
 * The grant widens exactly one decision, the explicit-retarget check. Everything else
 * here pins the ways it must NOT widen: another project, an expired or withdrawn grant,
 * a closed tab, session ownership, and anything an agent can call.
 *
 * Runs under plain node: the host is a prototype double and the lifecycle journal is
 * pinned to a temp directory so nothing touches the live data root.
 */
import { afterEach, after, describe, it } from 'node:test';
import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-share-grants-'));
process.env.ANTIFAN_RUNTIME_DIR = runtimeDir;
for (const key of Object.keys(process.env)) {
  if (key.startsWith('ANTIFAN_') && key !== 'ANTIFAN_RUNTIME_DIR') delete process.env[key];
}

import { NativeTabHost } from '../../src/main/browser/native-tab-host';
import {
  ALL_PROJECTS_SHARE,
  DEFAULT_TAB_SHARE_TTL_MS,
  MAX_TAB_SHARE_TTL_MS,
  TabShareGrants,
  tabShareGrants,
  type TabShareGrant,
} from '../../src/main/browser/tab-share-grants';
const MINUTE = 60_000;

interface TestClock {
  now: () => number;
  advance: (ms: number) => void;
}

/** A clock the tests move by hand; grants stamp their expiry from it. */
function makeClock(start = Date.now()): TestClock {
  let current = start;
  return { now: () => current, advance: (ms) => { current += ms; } };
}
describe('tab share grant registry', () => {
  it('expires a grant at its TTL and treats the boundary as expired', () => {
    const clock = makeClock();
    const grants = new TabShareGrants({ now: clock.now });
    const grant = grants.grant('tab-a', 'project-a', 5 * MINUTE);
    assert.strictEqual(grant.expiresAt - grant.grantedAt, 5 * MINUTE);

    clock.advance(5 * MINUTE - 1);
    assert.ok(grants.get('tab-a'), 'one millisecond before expiry the grant is live');
    clock.advance(1);
    assert.strictEqual(grants.get('tab-a'), undefined, 'at expiry the grant is gone');
    assert.deepStrictEqual(grants.all(), [], 'an expired grant is not listed');
  });

  it('uses the default TTL when none is given and clamps a longer one to the maximum', () => {
    const clock = makeClock();
    const grants = new TabShareGrants({ now: clock.now });
    assert.strictEqual(grants.grant('tab-default', 'project-a').expiresAt - clock.now(), DEFAULT_TAB_SHARE_TTL_MS);
    assert.strictEqual(grants.grant('tab-long', 'project-a', 24 * 60 * MINUTE).expiresAt - clock.now(), MAX_TAB_SHARE_TTL_MS);
    assert.strictEqual(grants.grant('tab-nan', 'project-a', Number.NaN).expiresAt - clock.now(), DEFAULT_TAB_SHARE_TTL_MS);
    assert.strictEqual(grants.grant('tab-neg', 'project-a', -5).expiresAt - clock.now(), DEFAULT_TAB_SHARE_TTL_MS);
  });

  it('revokes a grant and reports whether one was live', () => {
    const grants = new TabShareGrants();
    grants.grant('tab-a', 'project-a');
    assert.strictEqual(grants.revoke('tab-a'), true);
    assert.strictEqual(grants.get('tab-a'), undefined);
    assert.strictEqual(grants.revoke('tab-a'), false, 'a second revoke finds nothing');
  });

  it('drops the grant of a closed tab and leaves other tabs alone', () => {
    const grants = new TabShareGrants();
    grants.grant('tab-a', 'project-a');
    grants.grant('tab-b', 'project-a');
    grants.revokeForClosedTab('tab-a');
    assert.strictEqual(grants.get('tab-a'), undefined);
    assert.ok(grants.get('tab-b'));
  });

  it('replaces an earlier grant for the same tab', () => {
    const clock = makeClock();
    const grants = new TabShareGrants({ now: clock.now });
    grants.grant('tab-a', 'project-a', MINUTE);
    clock.advance(30_000);
    const second = grants.grant('tab-a', 'project-b', 10 * MINUTE);
    assert.strictEqual(grants.get('tab-a')?.projectId, 'project-b');
    assert.strictEqual(grants.get('tab-a')?.expiresAt, second.expiresAt);
    assert.strictEqual(grants.all().length, 1);
  });

  it('refuses a grant without a tab or a project', () => {
    const grants = new TabShareGrants();
    assert.throws(() => grants.grant('', 'project-a'));
    assert.throws(() => grants.grant('tab-a', '  '));
    assert.strictEqual(grants.all().length, 0);
  });

  it('journals grant, use, revoke and expiry, and survives a throwing journal', () => {
    const clock = makeClock();
    const events: string[] = [];
    const grants = new TabShareGrants({ now: clock.now, journal: (event) => { events.push(event); } });
    const grant = grants.grant('tab-a', 'project-a', MINUTE);
    grants.noteUse(grant);
    grants.revoke('tab-a');
    grants.grant('tab-b', 'project-a', MINUTE);
    clock.advance(MINUTE);
    grants.get('tab-b');
    assert.deepStrictEqual(events, [
      'tab-share-grant.granted',
      'tab-share-grant.used',
      'tab-share-grant.revoked',
      'tab-share-grant.granted',
      'tab-share-grant.expired',
    ]);

    const faulty = new TabShareGrants({ journal: () => { throw new Error('journal down'); } });
    assert.ok(faulty.grant('tab-a', 'project-a'), 'a failing journal must not stop the grant');
    assert.strictEqual(faulty.revoke('tab-a'), true);
  });
});

describe('NativeTabHost share gesture', () => {
  type TabRow = { state: Record<string, unknown>; projectId?: string };
  type CapsuleRow = { id: string; projectId?: string; workspaceId?: string };

  afterEach(() => {
    for (const grant of tabShareGrants.all()) tabShareGrants.revoke(grant.tabId);
  });
  after(() => {
    fs.rmSync(runtimeDir, { recursive: true, force: true });
  });

  function makeHost(options: { owner?: Record<string, unknown>; tabs: Record<string, TabRow>; capsules?: CapsuleRow[] }): NativeTabHost {
    const host = Object.create(NativeTabHost.prototype) as unknown as Record<string, unknown>;
    host.shell = { owner: options.owner ?? { kind: 'unassigned' } };
    host.tabs = new Map(Object.entries(options.tabs));
    host.capsuleManager = { list: () => options.capsules ?? [] };
    host.sessionTabPools = new Map();
    host.terminalAgentAffinity = new Map();
    return host as unknown as NativeTabHost;
  }

  const userTab = (projectId?: string, extra: Record<string, unknown> = {}): TabRow => ({
    state: { id: 'x', ephemeral: false, ...extra },
    ...(projectId ? { projectId } : {}),
  });

  it('shares a user tab under the project it was stamped with', () => {
    const host = makeHost({ tabs: { 'tab-user': userTab('project-a') } });
    const result = host.shareTabWithAgent('tab-user');
    assert.ok(result.ok);
    if (result.ok) {
      assert.strictEqual(result.grant.projectId, 'project-a');
      assert.strictEqual(result.grant.tabId, 'tab-user');
    }
    assert.strictEqual(host.getTabShareGrant('tab-user')?.projectId, 'project-a');
    assert.deepStrictEqual(host.getTabShareMenuState('tab-user'), { available: true, shared: true });
  });

  it('shares a tab of a project window that carries no stamp under that window\'s project', () => {
    const host = makeHost({ owner: { kind: 'project', projectId: 'project-win' }, tabs: { 'tab-user': userTab() } });
    const result = host.shareTabWithAgent('tab-user');
    assert.ok(result.ok);
    assert.strictEqual(host.getTabShareGrant('tab-user')?.projectId, 'project-win');
  });

  it('takes the project from the measured capsule and refuses a tab whose stamp disagrees with it', () => {
    const capsules = [{ id: 'cap-1', projectId: 'project-b' }];
    const measuredOnly = makeHost({ tabs: { 'tab-user': userTab(undefined, { capsuleId: 'cap-1' }) }, capsules });
    assert.ok(measuredOnly.shareTabWithAgent('tab-user').ok);
    assert.strictEqual(measuredOnly.getTabShareGrant('tab-user')?.projectId, 'project-b');

    tabShareGrants.revoke('tab-user');
    const conflicting = makeHost({ tabs: { 'tab-user': userTab('project-a', { capsuleId: 'cap-1' }) }, capsules });
    assert.deepStrictEqual(conflicting.shareTabWithAgent('tab-user'), { ok: false, reason: 'PROJECT_AMBIGUOUS' });
    assert.strictEqual(conflicting.getTabShareGrant('tab-user'), undefined);
  });

  it('refuses to share an agent surface, a tab with no project, an unknown tab and a boot project', () => {
    const host = makeHost({
      tabs: {
        'tab-agent': userTab('project-a', { ephemeral: true }),
        'tab-loose': userTab(),
        'tab-boot': userTab('project-00000000-0000-4000-8000-000000000001'),
      },
    });
    assert.deepStrictEqual(host.shareTabWithAgent('tab-agent'), { ok: false, reason: 'AGENT_TAB' });
    assert.deepStrictEqual(host.shareTabWithAgent('tab-loose'), { ok: false, reason: 'NO_PROJECT' });
    assert.deepStrictEqual(host.shareTabWithAgent('tab-boot'), { ok: false, reason: 'NO_PROJECT' });
    assert.deepStrictEqual(host.shareTabWithAgent('tab-missing'), { ok: false, reason: 'NO_TAB' });
    assert.deepStrictEqual(tabShareGrants.all(), []);
    assert.deepStrictEqual(host.getTabShareMenuState('tab-agent'), { available: false, shared: false });
    assert.deepStrictEqual(host.getTabShareMenuState('tab-loose'), { available: false, shared: false });
    assert.deepStrictEqual(host.getTabShareMenuState(undefined), { available: false, shared: false });
  });

  it('shares a tab with every project, relaxing only the no-project refusal', () => {
    const capsules = [{ id: 'cap-1', projectId: 'project-b' }];
    const host = makeHost({
      tabs: {
        'tab-loose': userTab(),
        'tab-boot': userTab('project-00000000-0000-4000-8000-000000000001'),
        'tab-project': userTab('project-a'),
        'tab-agent': userTab('project-a', { ephemeral: true }),
        'tab-ambiguous': userTab('project-a', { capsuleId: 'cap-1' }),
      },
      capsules,
    });
    assert.strictEqual(host.canShareTabWithAllProjects('tab-loose'), true);
    assert.strictEqual(host.canShareTabWithAllProjects('tab-boot'), true);
    assert.strictEqual(host.canShareTabWithAllProjects('tab-agent'), false);
    assert.strictEqual(host.canShareTabWithAllProjects('tab-ambiguous'), false);
    assert.strictEqual(host.canShareTabWithAllProjects('tab-missing'), false);
    assert.strictEqual(host.canShareTabWithAllProjects(undefined), false);
    assert.deepStrictEqual(host.shareTabWithAllProjects('tab-agent'), { ok: false, reason: 'AGENT_TAB' });
    assert.deepStrictEqual(host.shareTabWithAllProjects('tab-ambiguous'), { ok: false, reason: 'PROJECT_AMBIGUOUS' });
    assert.deepStrictEqual(host.shareTabWithAllProjects('tab-missing'), { ok: false, reason: 'NO_TAB' });
    assert.deepStrictEqual(tabShareGrants.all(), []);

    const loose = host.shareTabWithAllProjects('tab-loose');
    assert.ok(loose.ok);
    assert.strictEqual(host.getTabShareGrant('tab-loose')?.projectId, ALL_PROJECTS_SHARE);
    assert.deepStrictEqual(host.getTabShareMenuState('tab-loose'), { available: true, shared: true });

    assert.ok(host.shareTabWithAllProjects('tab-project').ok);
    assert.strictEqual(host.getTabShareGrant('tab-project')?.projectId, ALL_PROJECTS_SHARE);
    assert.ok(host.revokeTabShare('tab-project'));
    assert.strictEqual(host.getTabShareGrant('tab-project'), undefined);
  });

  it('freezes the measured capsule affiliation into an all-projects grant at the moment of sharing', () => {
    const capsules = [{ id: 'cap-pinned', projectId: 'project-a', workspaceId: 'workspace-a' }];
    const host = makeHost({
      tabs: {
        'tab-pinned': userTab(undefined, { capsuleId: 'cap-pinned' }),
        'tab-loose': userTab(),
      },
      capsules,
    });
    const pinned = host.shareTabWithAllProjects('tab-pinned');
    assert.ok(pinned.ok);
    assert.deepStrictEqual(host.getTabShareGrant('tab-pinned')?.measured, { projectId: 'project-a', workspaceId: 'workspace-a' });
    assert.ok(host.shareTabWithAllProjects('tab-loose').ok);
    assert.strictEqual(host.getTabShareGrant('tab-loose')?.measured, undefined);
  });

  it('offers sharing for a shareable tab and revokes through the same host', () => {
    const host = makeHost({ tabs: { 'tab-user': userTab('project-a') } });
    assert.deepStrictEqual(host.getTabShareMenuState('tab-user'), { available: true, shared: false });
    host.shareTabWithAgent('tab-user');
    assert.strictEqual(host.revokeTabShare('tab-user'), true);
    assert.strictEqual(host.getTabShareGrant('tab-user'), undefined);
    assert.deepStrictEqual(host.getTabShareMenuState('tab-user'), { available: true, shared: false });
    assert.strictEqual(host.revokeTabShare('tab-user'), false);
  });

  it('never makes a shared tab part of the session pool: primary authority is unchanged', () => {
    const host = makeHost({ tabs: { 'tab-user': userTab('project-a'), 'tab-agent': userTab('project-a') } });
    host.shareTabWithAgent('tab-user');
    assert.strictEqual(host.isTabAllowedForPrimary('tab-agent', 'tab-user'), false);
    assert.strictEqual(host.isTabAllowed('tab-agent', 'tab-user'), false);
  });

  it('drops the grant when the tab is closed', () => {
    const host = makeHost({ tabs: { 'tab-user': userTab('project-a') } });
    host.shareTabWithAgent('tab-user');
    const record = { state: { url: 'https://example.com/page', ephemeral: false }, projectId: 'project-a' };
    (host as unknown as { recordTabClosedTelemetry: (id: string, row: unknown, source: string) => void })
      .recordTabClosedTelemetry('tab-user', record, 'test');
    assert.strictEqual(host.getTabShareGrant('tab-user'), undefined);
    assert.strictEqual(tabShareGrants.get('tab-user'), undefined);
  });

  it('expires a host-issued grant on its own clock', () => {
    const host = makeHost({ tabs: { 'tab-user': userTab('project-a') } });
    const result = host.shareTabWithAgent('tab-user', 1);
    assert.ok(result.ok);
    const waitUntil = Date.now() + 5;
    while (Date.now() < waitUntil) { /* the grant's TTL is 1 ms; let it pass */ }
    assert.strictEqual(host.getTabShareGrant('tab-user'), undefined);
  });
});

