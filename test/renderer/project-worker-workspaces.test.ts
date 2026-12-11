/**
 * Orca-style worker workspace nesting under each parent project in `#terminalTabs`.
 *
 * Worker worktrees come from `api.listProjects()` (`project.workspaces[]` with `rootPath`, plus
 * optional `parentProjectId`/`role` and matching flat records) and render indented under the
 * parent project header with no extra top-level project sections and no terminal glyphs.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { loadStandalone, type FakeElement, type StandaloneHarness } from './standalone-harness';

const flush = async (): Promise<void> => {
  for (let i = 0; i < 4; i += 1) {
    const { promise, resolve } = Promise.withResolvers<void>();
    setImmediate(resolve);
    await promise;
  }
};

const MANAGER_STATE = {
  projectWindow: { owner: { kind: 'unassigned' }, title: 'Unassigned' },
  terminalTabPrefs: { layout: 'sidebar', sidebarWidth: 240 },
};

async function loadManager(stored: Array<Record<string, unknown>>, candidates: Array<Record<string, unknown>> = []): Promise<StandaloneHarness> {
  const harness = loadStandalone({ initialState: MANAGER_STATE });
  harness.api.listProjects = async () => ({ candidates, stored });
  await flush();
  await harness.read<() => Promise<boolean>>('ensureProjectAppearance')();
  harness.renderTabs();
  return harness;
}

const topHeaders = (harness: StandaloneHarness): FakeElement[] =>
  harness.tabsRoot.querySelectorAll('.terminal-tab-category-header[data-group-kind="project"]');

const workspaceContainer = (harness: StandaloneHarness, parentProjectId: string): FakeElement | null =>
  harness.tabsRoot.querySelector(`.project-workspaces[data-parent-project-id="${parentProjectId}"]`);

const workspaceRows = (harness: StandaloneHarness, parentProjectId: string): FakeElement[] =>
  harness.tabsRoot.querySelectorAll(`.project-workspace-row[data-parent-project-id="${parentProjectId}"]`);

describe('worker workspace nesting under parent project', () => {
  it('renders N indented workspace rows from project.workspaces[] without root row or extra top-level sections', async () => {
    const harness = await loadManager([
      {
        projectId: 'antifan',
        name: 'AntiFan',
        workspacePath: 'E:\\Work\\apps\\AntiFan',
        status: 'DEAD',
        workspaces: [
          { id: 'ws-root', rootPath: 'e:/work/apps/antifan/' },
          { id: 'ws-cut', rootPath: 'C:\\Users\\Admin\\orca\\workspaces\\AntiFan\\w-main-cut' },
          { id: 'ws-rend', rootPath: 'C:\\Users\\Admin\\orca\\workspaces\\AntiFan\\w-renderer' },
          { id: 'ws-mcp', rootPath: 'C:\\Users\\Admin\\orca\\workspaces\\AntiFan\\w-mcp' },
          { id: 'ws-plug', rootPath: 'C:\\Users\\Admin\\orca\\workspaces\\AntiFan\\w-plugin' },
        ],
      },
    ]);

    assert.deepStrictEqual(
      topHeaders(harness).map((h) => h.getAttribute('data-project-id')),
      ['antifan'],
      'only 1 top-level project section is rendered',
    );
    assert.ok(workspaceContainer(harness, 'antifan'), 'indented .project-workspaces container exists');

    const rows = workspaceRows(harness, 'antifan');
    assert.strictEqual(rows.length, 4, 'renders exactly N=4 worker workspace rows, excluding project root');
    assert.deepStrictEqual(
      rows.map((r) => r.querySelector('[data-role="workspace-label"]')?.textContent),
      ['w-main-cut', 'w-renderer', 'w-mcp', 'w-plugin'],
    );
    assert.ok(!/[⤷▶◔☾👑]/.test(harness.tabsRoot.textContent), 'no terminal or leader glyphs rendered');
  });

  it('nests flat worker project records via parentProjectId/role or matching rootPath with zero extra top-level sections', async () => {
    const harness = await loadManager([
      {
        projectId: 'antifan',
        name: 'AntiFan',
        workspacePath: 'E:\\Work\\apps\\AntiFan',
        status: 'DEAD',
        workspaces: [
          { rootPath: 'E:\\Work\\apps\\AntiFan', role: 'root' },
          { rootPath: 'C:\\Users\\Admin\\orca\\workspaces\\AntiFan\\w-renderer', role: 'worker' },
        ],
      },
      {
        projectId: 'antifan-w-renderer',
        name: 'W-RENDERER',
        workspacePath: 'C:\\Users\\Admin\\orca\\workspaces\\AntiFan\\w-renderer',
        status: 'DEAD',
      },
      {
        projectId: 'antifan-w-mcp',
        name: 'W-MCP',
        workspacePath: 'C:\\Users\\Admin\\orca\\workspaces\\AntiFan\\w-mcp',
        parentProjectId: 'antifan',
        role: 'worker',
        status: 'LIVE',
      },
      {
        projectId: 'antifan-root-dup',
        name: 'AntiFan Root',
        workspacePath: 'E:\\Work\\apps\\AntiFan',
        parentProjectId: 'antifan',
        role: 'root',
        status: 'DEAD',
      },
    ]);

    assert.deepStrictEqual(
      topHeaders(harness).map((h) => h.getAttribute('data-project-id')),
      ['antifan'],
      'flat worker records are nested instead of becoming top-level project sections',
    );

    const rows = workspaceRows(harness, 'antifan');
    assert.strictEqual(rows.length, 2);
    assert.deepStrictEqual(
      rows.map((r) => r.querySelector('[data-role="workspace-label"]')?.textContent),
      ['w-renderer', 'w-mcp'],
    );
    assert.deepStrictEqual(
      rows.map((r) => r.getAttribute('data-workspace-project-id')),
      ['antifan-w-renderer', 'antifan-w-mcp'],
    );

    const parentHeader = topHeaders(harness)[0]!;
    assert.strictEqual(parentHeader.classList.contains('is-awake-promoted'), true, 'live worker promotes parent project');
  });

  it('supports opening Web tabs on both individual worker workspace rows and the parent project', async () => {
    const dockCalls: Array<{ projectId?: string; workspaceId?: string; workspaceRoot?: string }> = [];
    const harness = await loadManager([
      {
        projectId: 'antifan',
        name: 'AntiFan',
        workspacePath: 'E:\\Work\\apps\\AntiFan',
        status: 'DEAD',
        workspaces: [
          {
            id: 'ws-cut',
            rootPath: 'C:\\Users\\Admin\\orca\\workspaces\\AntiFan\\w-main-cut',
          },
          {
            id: 'ws-plug',
            projectId: 'antifan-w-plugin',
            rootPath: 'C:\\Users\\Admin\\orca\\workspaces\\AntiFan\\w-plugin',
          },
        ],
      },
    ]);
    harness.api.projectWeb = async (payload) => {
      if (payload?.op === 'dock') {
        dockCalls.push({
          projectId: payload.projectId,
          workspaceId: payload.workspaceId,
          workspaceRoot: payload.workspaceRoot,
        });
      }
      return { projects: {} };
    };

    const rows = workspaceRows(harness, 'antifan');
    const firstBtn = rows[0]!.querySelector('[data-role="open-workspace-web-tab"]')!;
    firstBtn.dispatch('click');
    await flush();

    assert.deepStrictEqual(dockCalls[0], {
      projectId: 'antifan',
      workspaceId: 'ws-cut',
      workspaceRoot: 'C:\\Users\\Admin\\orca\\workspaces\\AntiFan\\w-main-cut',
    });
    assert.strictEqual(workspaceRows(harness, 'antifan')[0]!.classList.contains('is-selected'), true);
    assert.strictEqual(workspaceRows(harness, 'antifan')[0]!.getAttribute('aria-current'), 'true');
    assert.strictEqual(topHeaders(harness)[0]!.classList.contains('is-strip-selected'), false);

    workspaceRows(harness, 'antifan')[1]!.dispatch('click');
    await flush();
    assert.deepStrictEqual(dockCalls[1], {
      projectId: 'antifan-w-plugin',
      workspaceId: 'ws-plug',
      workspaceRoot: 'C:\\Users\\Admin\\orca\\workspaces\\AntiFan\\w-plugin',
    });

    topHeaders(harness)[0]!.querySelector('[data-role="new-web-tab"]')!.dispatch('click');
    await flush();
    assert.deepStrictEqual(dockCalls[2], {
      projectId: 'antifan',
      workspaceId: undefined,
      workspaceRoot: undefined,
    });
    assert.strictEqual(topHeaders(harness)[0]!.classList.contains('is-strip-selected'), true);
    assert.strictEqual(workspaceRows(harness, 'antifan')[1]!.classList.contains('is-selected'), false);
  });

  it('filters worker workspaces on search and collapses nested workspaces with the parent folder block', async () => {
    const harness = await loadManager([
      {
        projectId: 'antifan',
        name: 'AntiFan',
        workspacePath: 'E:\\Work\\apps\\AntiFan',
        status: 'DEAD',
        workspaces: [
          { rootPath: 'C:\\Users\\Admin\\orca\\workspaces\\AntiFan\\w-main-cut' },
          { rootPath: 'C:\\Users\\Admin\\orca\\workspaces\\AntiFan\\w-plugin' },
        ],
      },
    ]);

    harness.assign("setTabSearchQuery('w-plugin')");
    assert.deepStrictEqual(
      workspaceRows(harness, 'antifan').map((r) => r.querySelector('[data-role="workspace-label"]')?.textContent),
      ['w-plugin'],
    );
    assert.strictEqual(topHeaders(harness)[0]!.classList.contains('is-parent-collapsed'), false);
    assert.strictEqual(workspaceContainer(harness, 'antifan')?.classList.contains('is-parent-collapsed'), false);

    harness.assign("setTabSearchQuery('')");
    const parentBlock = harness.tabsRoot.querySelector('.terminal-tab-parent-header[data-parent-key="parent:e:\\work\\apps"]')!;
    assert.strictEqual(topHeaders(harness)[0]!.classList.contains('is-parent-collapsed'), false);
    assert.strictEqual(workspaceContainer(harness, 'antifan')?.classList.contains('is-parent-collapsed'), false);

    parentBlock.dispatch('click');
    await flush();
    assert.strictEqual(topHeaders(harness)[0]!.classList.contains('is-parent-collapsed'), true);
    assert.strictEqual(workspaceContainer(harness, 'antifan')?.classList.contains('is-parent-collapsed'), true);

    parentBlock.dispatch('click');
    await flush();
    assert.strictEqual(topHeaders(harness)[0]!.classList.contains('is-parent-collapsed'), false);
    assert.strictEqual(workspaceContainer(harness, 'antifan')?.classList.contains('is-parent-collapsed'), false);
  });

  it('omits .project-workspaces container when a project only has its root workspace', async () => {
    const harness = await loadManager([
      {
        projectId: 'solo',
        name: 'Solo',
        workspacePath: 'E:\\Work\\solo',
        status: 'DEAD',
        workspaces: [{ rootPath: 'E:\\Work\\solo', role: 'root' }],
      },
    ]);

    assert.strictEqual(workspaceContainer(harness, 'solo'), null);
    assert.strictEqual(workspaceRows(harness, 'solo').length, 0);
  });
});
