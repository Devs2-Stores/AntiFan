/**
 * Top-bar Project Select trigger, dropdown overlay IPC, search/keyboard/context-menu flows,
 * and CSS outline rule enforcement on standalone.css.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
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
  terminalTabPrefs: { layout: 'sidebar', sidebarWidth: 380 },
};

const PROJECTS = [
  { projectId: 'devs2', name: 'devs2', workspacePath: 'E:\\Work\\themes\\devs2', color: '#34d399', status: 'LIVE' },
  { projectId: 'antifan', name: 'AntiFan', workspacePath: 'E:\\Work\\apps\\AntiFan', color: '#38bdf8', status: 'LIVE' },
  { projectId: 'apps', name: 'apps', workspacePath: 'E:\\Work\\apps', color: '#94a3b8', status: 'DEAD' },
];

async function loadManager(): Promise<{ harness: StandaloneHarness; projectWebRequests: Array<Record<string, unknown>> }> {
  const projectWebRequests: Array<Record<string, unknown>> = [];
  const harness = loadStandalone({ initialState: MANAGER_STATE });
  harness.api.listProjects = async () => ({ candidates: [], stored: PROJECTS });
  harness.api.projectWeb = async (payload?: Record<string, unknown>) => {
    if (payload) projectWebRequests.push(payload);
    if (payload?.op === 'state') {
      return {
        projects: {
          devs2: { docked: false, tabCount: 2, live: true, awakeCount: 2 },
          antifan: { docked: true, tabCount: 1, live: true, awakeCount: 1 },
          apps: { docked: false, tabCount: 0, live: false, awakeCount: 0 },
        },
        select: 'antifan',
      };
    }
    return {
      projects: {
        devs2: { docked: payload?.projectId === 'devs2', tabCount: 2, live: true, awakeCount: 2 },
        antifan: { docked: payload?.projectId === 'antifan', tabCount: 1, live: true, awakeCount: 1 },
        apps: { docked: payload?.projectId === 'apps', tabCount: 0, live: false, awakeCount: 0 },
      },
    };
  };
  await flush();
  await harness.read<() => Promise<boolean>>('ensureProjectAppearance')();
  harness.renderTabs();
  return { harness, projectWebRequests };
}

function trigger(harness: StandaloneHarness): FakeElement {
  return harness.elements.get('projectSelectTrigger')!;
}

function popover(harness: StandaloneHarness): FakeElement {
  return harness.elements.get('projectSelectPopover')!;
}

describe('Project Select top bar & dropdown overlay', () => {
  it('syncs active project name, color, live dot, tab count, and path hint onto the top-bar Select trigger', async () => {
    const { harness } = await loadManager();
    const label = harness.elements.get('projectSelectLabel')!;
    const dot = harness.elements.get('projectSelectDot')!;
    const count = harness.elements.get('projectSelectCount')!;
    const hint = harness.elements.get('projectSelectPathHint')!;

    assert.strictEqual(label.textContent, 'AntiFan');
    assert.strictEqual(label.style.color, '#38bdf8');
    assert.strictEqual(dot.classList.contains('is-live'), true);
    assert.strictEqual(count.textContent, '1');
    assert.strictEqual(count.hidden, false);
    assert.strictEqual(hint.textContent, 'E:\\Work\\apps\\AntiFan');
    assert.strictEqual(hint.hidden, false);
    assert.strictEqual(trigger(harness).getAttribute('data-project-id'), 'antifan');

    // Selecting an idle 0-tab project updates dot & hides count pill cleanly.
    harness.tabsRoot.querySelector('.terminal-tab-category-header[data-project-id="apps"]')!.dispatch('click');
    await flush();
    assert.strictEqual(label.textContent, 'apps');
    assert.strictEqual(dot.classList.contains('is-live'), false);
    assert.strictEqual(count.hidden, true);
  });

  it('toggles overlay via op:overlay without hiding/undocking Web Hub, and closes on selection or Escape', async () => {
    const { harness, projectWebRequests } = await loadManager();
    projectWebRequests.length = 0;

    // Open dropdown
    trigger(harness).dispatch('click');
    await flush();
    assert.strictEqual(popover(harness).classList.contains('is-open'), true);
    assert.strictEqual(trigger(harness).getAttribute('aria-expanded'), 'true');
    assert.strictEqual(harness.elements.get('projectSelectBackdrop')!.hidden, false);
    assert.strictEqual(harness.read<boolean>("document.documentElement.classList.contains('is-web-overlay')"), true);
    assert.deepStrictEqual(JSON.parse(JSON.stringify(projectWebRequests)), [{ op: 'overlay', active: true }]);

    // Selecting another project docks it and closes the dropdown without sending op:hide.
    projectWebRequests.length = 0;
    harness.tabsRoot.querySelector('.terminal-tab-category-header[data-project-id="devs2"]')!.dispatch('click');
    await flush();
    const afterSelectReqs: Array<Record<string, unknown>> = projectWebRequests;
    assert.strictEqual(popover(harness).classList.contains('is-open'), false);
    assert.strictEqual(trigger(harness).getAttribute('aria-expanded'), 'false');
    assert.strictEqual(harness.read<boolean>("document.documentElement.classList.contains('is-web-overlay')"), false);
    assert.strictEqual(afterSelectReqs.some((r) => r.op === 'hide'), false);
    assert.strictEqual(afterSelectReqs.some((r) => r.op === 'dock' && r.projectId === 'devs2'), true);
    assert.strictEqual(afterSelectReqs.some((r) => r.op === 'overlay' && r.active === false), true);
    assert.strictEqual(harness.elements.get('projectSelectLabel')!.textContent, 'devs2');
    assert.strictEqual(harness.elements.get('projectSelectCount')!.textContent, '2');
  });

  it('keeps active trigger label steady while searching inside dropdown, clears query first on Escape, then closes dropdown', async () => {
    const { harness } = await loadManager();
    trigger(harness).dispatch('click');
    await flush();

    const searchInput = harness.tabsRoot.querySelector('.terminal-tab-search-input')!;
    searchInput.value = 'devs';
    searchInput.dispatch('input');
    await flush();

    // Trigger still displays active project ('AntiFan'), not empty!
    assert.strictEqual(harness.elements.get('projectSelectLabel')!.textContent, 'AntiFan');

    // First Escape clears search while keeping dropdown open.
    searchInput.dispatch('keydown', { key: 'Escape' });
    await flush();
    assert.strictEqual(searchInput.value, '');
    assert.strictEqual(popover(harness).classList.contains('is-open'), true);

    // Second Escape closes dropdown and returns focus to trigger.
    searchInput.dispatch('keydown', { key: 'Escape' });
    await flush();
    assert.strictEqual(popover(harness).classList.contains('is-open'), false);
    assert.strictEqual(trigger(harness).getAttribute('aria-expanded'), 'false');
  });

  it('opens the project context menu on right-click of the top-bar Select trigger', async () => {
    const { harness, projectWebRequests } = await loadManager();
    projectWebRequests.length = 0;

    trigger(harness).dispatch('contextmenu', { clientX: 220, clientY: 20 });
    await flush();

    const menuItems = harness.queryAll('.context-item[role="menuitem"]').map((el) => el.textContent);
    assert.ok(menuItems.includes('Mở Web tab'));
    assert.ok(menuItems.includes('Đổi màu dự án…'));
    assert.ok(menuItems.includes('Mở dự án này'));
    assert.ok(menuItems.includes('Xóa dự án khỏi danh sách'));
    assert.deepStrictEqual(JSON.parse(JSON.stringify(projectWebRequests)), [{ op: 'overlay', active: true }]);
  });

  it('closes project select dropdown and clears overlay when web tab is docked externally via event or workspace selection', async () => {
    const { harness, projectWebRequests } = await loadManager();
    const searchInput = harness.tabsRoot.querySelector('.terminal-tab-search-input')!;

    // 1. External project web selection closes dropdown and preserves typed query.
    trigger(harness).dispatch('click');
    await flush();
    searchInput.value = 'apps';
    searchInput.dispatch('input');
    await flush();
    projectWebRequests.length = 0;

    harness.emitProjectWebEvent({ kind: 'select', projectId: 'devs2' });
    await flush();
    assert.strictEqual(popover(harness).classList.contains('is-open'), false);
    assert.strictEqual(trigger(harness).getAttribute('aria-expanded'), 'false');
    assert.strictEqual(harness.elements.get('projectSelectBackdrop')!.hidden, true);
    assert.strictEqual(harness.read<boolean>("document.documentElement.classList.contains('is-web-overlay')"), false);
    assert.strictEqual(projectWebRequests.some((r) => r.op === 'overlay' && r.active === false), true);
    assert.strictEqual(searchInput.value, 'apps');

    // 2. External selectWebForWorkspace also closes dropdown and clears overlay.
    harness.read<() => void>("() => setTabSearchQuery('')")();
    trigger(harness).dispatch('click');
    await flush();
    assert.strictEqual(popover(harness).classList.contains('is-open'), true);
    projectWebRequests.length = 0;

    harness.read<() => void>("() => selectWebForWorkspace('devs2', { projectId: 'devs2', workspaceId: 'ws-1', label: 'worker1' })")();
    await flush();
    assert.strictEqual(popover(harness).classList.contains('is-open'), false);
    assert.strictEqual(trigger(harness).getAttribute('aria-expanded'), 'false');
    assert.strictEqual(harness.read<boolean>("document.documentElement.classList.contains('is-web-overlay')"), false);
    assert.strictEqual(projectWebRequests.some((r) => r.op === 'overlay' && r.active === false), true);
  });

  it('closes project select dropdown and sends overlay:false on webDetachBtn click, external clearWebSelection, and projectOpenPicker', async () => {
    const { harness, projectWebRequests } = await loadManager();

    // 1. Detach button click closes open dropdown and sends overlay:false before clearing webDockedProjectId.
    trigger(harness).dispatch('click');
    await flush();
    assert.strictEqual(popover(harness).classList.contains('is-open'), true);
    assert.strictEqual(harness.read<boolean>("document.documentElement.classList.contains('is-web-overlay')"), true);
    projectWebRequests.length = 0;

    const detachBtn = harness.tabStrip.querySelector('.terminal-tab-strip-detach')!;
    assert.ok(detachBtn, 'detach button should be visible for docked project');
    detachBtn.dispatch('click');
    await flush();
    assert.strictEqual(popover(harness).classList.contains('is-open'), false);
    assert.strictEqual(trigger(harness).getAttribute('aria-expanded'), 'false');
    assert.strictEqual(harness.read<boolean>("document.documentElement.classList.contains('is-web-overlay')"), false);
    assert.strictEqual(projectWebRequests.some((r) => r.op === 'overlay' && r.active === false), true);

    // 2. External state clear (selected project becomes non-live) closes open dropdown cleanly.
    harness.emitProjectWebEvent({ kind: 'select', projectId: 'devs2' });
    await flush();
    trigger(harness).dispatch('click');
    await flush();
    assert.strictEqual(popover(harness).classList.contains('is-open'), true);
    projectWebRequests.length = 0;

    harness.emitProjectWebEvent({
      kind: 'state',
      projects: {
        devs2: { docked: false, tabCount: 0, live: false, awakeCount: 0 },
        antifan: { docked: false, tabCount: 1, live: true, awakeCount: 1 },
      },
    });
    await flush();
    assert.strictEqual(popover(harness).classList.contains('is-open'), false);
    assert.strictEqual(trigger(harness).getAttribute('aria-expanded'), 'false');
    assert.strictEqual(harness.read<boolean>("document.documentElement.classList.contains('is-web-overlay')"), false);
    assert.strictEqual(projectWebRequests.some((r) => r.op === 'overlay' && r.active === false), true);

    // 3. Opening projectOpenPicker modal closes the project select dropdown first.
    trigger(harness).dispatch('click');
    await flush();
    assert.strictEqual(popover(harness).classList.contains('is-open'), true);
    harness.emitProjectPicker({ requestId: 'req-picker-close-dropdown' });
    await flush();
    assert.strictEqual(popover(harness).classList.contains('is-open'), false);
    assert.strictEqual(trigger(harness).getAttribute('aria-expanded'), 'false');
  });

  it('still clears search query when user clicks a project directly from the dropdown', async () => {
    const { harness } = await loadManager();
    trigger(harness).dispatch('click');
    await flush();
    const searchInput = harness.tabsRoot.querySelector('.terminal-tab-search-input')!;
    searchInput.value = 'devs';
    searchInput.dispatch('input');
    await flush();

    harness.tabsRoot.querySelector('.terminal-tab-category-header[data-project-id="devs2"]')!.dispatch('click');
    await flush();
    assert.strictEqual(popover(harness).classList.contains('is-open'), false);
    assert.strictEqual(searchInput.value, '');
  });

  it('shows For Me lock badge, live dot, independent tab count, and docks For Me on click', async () => {
    const FOR_ME_ID = 'project-00000000-0000-4000-8000-000000000002';
    const FOR_ME_PATH = 'C:\\Users\\Admin\\AppData\\Roaming\\AntiFan\\for-me';
    const projectWebRequests: Array<Record<string, unknown>> = [];
    const harness = loadStandalone({ initialState: MANAGER_STATE });
    harness.api.listProjects = async () => ({
      candidates: [],
      stored: [
        ...PROJECTS,
        { projectId: FOR_ME_ID, name: 'For Me', workspacePath: FOR_ME_PATH, color: '#eab308', status: 'LIVE', personalOwnerOnly: true },
      ],
    });
    harness.api.projectWeb = async (payload?: Record<string, unknown>) => {
      if (payload) projectWebRequests.push(payload);
      if (payload?.op === 'state') {
        return {
          projects: {
            antifan: { docked: true, tabCount: 2, live: true, awakeCount: 2 },
          },
          select: 'antifan',
        };
      }
      return {
        projects: {
          antifan: { docked: payload?.projectId === 'antifan', tabCount: 2, live: true, awakeCount: 2 },
          [FOR_ME_ID]: { docked: payload?.projectId === FOR_ME_ID, tabCount: 1, live: true, awakeCount: 1 },
        },
      };
    };
    await flush();
    await harness.read<() => Promise<boolean>>('ensureProjectAppearance')();
    harness.renderTabs();

    const forMeHeader = harness.tabsRoot.querySelector(`.terminal-tab-category-header[data-project-id="${FOR_ME_ID}"]`)!;
    assert.ok(forMeHeader, 'For Me header must render in dropdown');
    assert.strictEqual(forMeHeader.querySelector('[data-role="personal-lock-badge"]')?.hidden, false);

    projectWebRequests.length = 0;
    forMeHeader.dispatch('click');
    await flush();

    assert.strictEqual(projectWebRequests.some((r) => r.op === 'dock' && r.projectId === FOR_ME_ID), true);
    assert.strictEqual(harness.elements.get('projectSelectLabel')!.textContent, 'For Me');
    assert.strictEqual(harness.elements.get('projectSelectDot')!.classList.contains('is-live'), true);
    assert.strictEqual(harness.elements.get('projectSelectCount')!.textContent, '1');
    assert.strictEqual(harness.elements.get('projectSelectCount')!.hidden, false);
    assert.strictEqual(harness.elements.get('projectSelectPathHint')!.textContent, FOR_ME_PATH);
    assert.strictEqual(forMeHeader.querySelector('[data-role="web-tab-count"]')?.textContent, '1');
  });

  it('does not leak For Me unlock banner, approval modal, or web overlay onto normal projects when grants or pending requests exist', async () => {
    const FOR_ME_ID = 'project-00000000-0000-4000-8000-000000000002';
    const FOR_ME_PATH = 'C:\\Users\\Admin\\AppData\\Roaming\\AntiFan\\for-me';
    const projectWebRequests: Array<Record<string, unknown>> = [];
    const harness = loadStandalone({ initialState: MANAGER_STATE });
    harness.api.listProjects = async () => ({
      candidates: [],
      stored: [
        ...PROJECTS,
        { projectId: FOR_ME_ID, name: 'For Me', workspacePath: FOR_ME_PATH, color: '#eab308', status: 'LIVE', personalOwnerOnly: true },
      ],
    });
    harness.api.projectWeb = async (payload?: Record<string, unknown>) => {
      if (payload) projectWebRequests.push(payload);
      if (payload?.op === 'state') {
        return {
          projects: {
            antifan: { docked: true, tabCount: 1, live: true, awakeCount: 1 },
            [FOR_ME_ID]: { docked: false, tabCount: 1, live: true, awakeCount: 1 },
          },
          select: 'antifan',
        };
      }
      return {
        projects: {
          antifan: { docked: payload?.projectId === 'antifan', tabCount: 1, live: true, awakeCount: 1 },
          [FOR_ME_ID]: { docked: payload?.projectId === FOR_ME_ID, tabCount: 1, live: true, awakeCount: 1 },
        },
      };
    };
    await flush();
    await harness.read<() => Promise<boolean>>('ensureProjectAppearance')();
    harness.renderTabs();

    projectWebRequests.length = 0;
    const futureExpiry = Date.now() + 20 * 60_000;
    harness.emitPersonalOwnerLockState({
      pendingRequests: [
        {
          id: 'for-me-req-leak-check',
          agentLabel: 'Test Agent',
          agentPid: 9999,
          capability: 'anti.browser.tabs.create',
          actionSummary: 'Mở tab mới',
          tabId: FOR_ME_ID,
        },
      ],
      activeGrants: [
        {
          id: 'for-me-grant-leak-check',
          agentLabel: 'Test Agent',
          capability: 'anti.browser.tabs.create',
          tabId: FOR_ME_ID,
          expiresAt: futureExpiry,
        },
      ],
    });
    await flush();

    const banner = harness.elements.get('forMeUnlockBanner')!;
    const overlay = harness.elements.get('forMeApprovalOverlay')!;

    assert.strictEqual(harness.elements.get('projectSelectLabel')!.textContent, 'AntiFan');
    assert.strictEqual(banner.hidden, true, 'unlock banner must stay hidden while viewing normal project');
    assert.strictEqual(overlay.style.display, 'none', 'approval overlay must stay hidden while viewing normal project');
    assert.strictEqual(harness.read<boolean>("document.documentElement.classList.contains('is-web-overlay')"), false);
    assert.strictEqual(projectWebRequests.some((r) => r.op === 'overlay' && r.active === true), false);

    // Selecting For Me shows For Me UI; switching back to AntiFan hides it immediately.
    harness.tabsRoot.querySelector(`.terminal-tab-category-header[data-project-id="${FOR_ME_ID}"]`)!.dispatch('click');
    await flush();
    assert.strictEqual(banner.hidden, false);
    assert.strictEqual(overlay.style.display, 'flex');
    assert.strictEqual(harness.read<boolean>("document.documentElement.classList.contains('is-web-overlay')"), true);

    projectWebRequests.length = 0;
    harness.tabsRoot.querySelector('.terminal-tab-category-header[data-project-id="antifan"]')!.dispatch('click');
    await flush();
    assert.strictEqual(harness.elements.get('projectSelectLabel')!.textContent, 'AntiFan');
    assert.strictEqual(banner.hidden, true, 'unlock banner must hide immediately upon leaving For Me');
    assert.strictEqual(overlay.style.display, 'none', 'approval overlay must hide immediately upon leaving For Me');
    assert.strictEqual(harness.read<boolean>("document.documentElement.classList.contains('is-web-overlay')"), false);
    assert.strictEqual(projectWebRequests.some((r) => r.op === 'overlay' && r.active === false), true);
  });

  it('keeps standalone.css free of non-none CSS outline declarations and preserves global outline reset', () => {
    const cssPath = path.resolve(__dirname, '../../../src/renderer/standalone.css');
    const raw = fs.readFileSync(cssPath, 'utf8');
    const clean = raw.replace(/\/\*[\s\S]*?\*\//g, '');
    assert.match(clean, /\*,\s*\*::before,\s*\*::after,\s*:focus,\s*:focus-visible,\s*:focus-within\s*\{\s*outline:\s*none;/);
    const nonNoneOutlines = [...clean.matchAll(/(?:^|[;\s{])outline\s*:\s*([^;]+);/gi)]
      .map((m) => (m[1] || '').trim().toLowerCase())
      .filter((val) => val !== 'none' && val !== '0' && val !== '0px');
    assert.deepStrictEqual(nonNoneOutlines, [], `standalone.css must not declare non-none outline: ${nonNoneOutlines.join(', ')}`);
  });

  it('meets WCAG AA text contrast (>= 4.5) and UI dot contrast (>= 3.0) in standalone.css', () => {
    type Rgb = [number, number, number];
    const parseColor = (rawColor: string): [number, number, number, number] => {
      const s = rawColor.trim().toLowerCase();
      if (s.startsWith('#')) {
        const hex = s.slice(1);
        const full = hex.length === 3 ? hex.split('').map((c) => c + c).join('') : hex;
        return [
          parseInt(full.slice(0, 2), 16),
          parseInt(full.slice(2, 4), 16),
          parseInt(full.slice(4, 6), 16),
          1,
        ];
      }
      const m = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/.exec(s);
      if (!m) throw new Error(`Unsupported color: ${rawColor}`);
      return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
    };
    const composite = (fgRaw: string, bgRgb: Rgb, extraOpacity = 1): Rgb => {
      const [r, g, b, a] = parseColor(fgRaw);
      const eff = a * extraOpacity;
      return [
        Math.round(r * eff + bgRgb[0] * (1 - eff)),
        Math.round(g * eff + bgRgb[1] * (1 - eff)),
        Math.round(b * eff + bgRgb[2] * (1 - eff)),
      ];
    };
    const luminance = ([r, g, b]: Rgb): number => {
      const lin = [r, g, b].map((v) => {
        const c = v / 255;
        return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
      });
      return 0.2126 * lin[0]! + 0.7152 * lin[1]! + 0.0722 * lin[2]!;
    };
    const contrastRatio = (fg: Rgb, bg: Rgb): number => {
      const l1 = luminance(fg);
      const l2 = luminance(bg);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };
    const ruleProp = (css: string, selectorRe: RegExp, prop: string): string => {
      const blockMatch = selectorRe.exec(css);
      assert.ok(blockMatch, `Missing CSS block matching ${selectorRe}`);
      const propMatch = new RegExp(`(?:^|[;\\s])${prop}\\s*:\\s*([^;]+);`, 'i').exec(blockMatch[1]!);
      assert.ok(propMatch, `Missing property ${prop} in ${selectorRe}`);
      return propMatch[1]!.trim();
    };

    const css = fs.readFileSync(path.resolve(__dirname, '../../../src/renderer/standalone.css'), 'utf8');
    const popoverBg: Rgb = [19, 27, 41]; // #131b29
    const topbarTopBg: Rgb = [16, 22, 34]; // #101622
    const triggerBg = composite('rgba(255, 255, 255, 0.05)', topbarTopBg);
    const footerBg = composite('rgba(8, 12, 20, 0.52)', popoverBg);
    const searchBg = composite('rgba(255, 255, 255, 0.035)', popoverBg);
    const modalBg: Rgb = [18, 26, 39]; // #121a27

    const textChecks: Array<{ name: string; selectorRe: RegExp; bg: Rgb; prop?: string }> = [
      { name: '.project-select-path-hint', selectorRe: /\.project-select-path-hint\s*\{([^}]+)\}/, bg: topbarTopBg },
      { name: '.project-select-footer', selectorRe: /\.project-select-footer\s*\{([^}]+)\}/, bg: footerBg },
      { name: '.terminal-tab-search-icon', selectorRe: /\.terminal-tab-search-icon\s*\{([^}]+)\}/, bg: searchBg },
      { name: '.terminal-tab-search-input::placeholder', selectorRe: /\.terminal-tab-search-input::placeholder\s*\{([^}]+)\}/, bg: searchBg },
      { name: '.terminal-tab-search-empty', selectorRe: /\.terminal-tab-search-empty\s*\{([^}]+)\}/, bg: popoverBg },
      { name: '.project-open-row-path', selectorRe: /\.project-open-row-path\s*\{([^}]+)\}/, bg: modalBg },
    ];
    for (const item of textChecks) {
      const color = ruleProp(css, item.selectorRe, 'color');
      const ratio = contrastRatio(composite(color, item.bg), item.bg);
      assert.ok(ratio >= 4.5, `${item.name} color ${color} contrast ${ratio.toFixed(2)} must be >= 4.5`);
    }

    const categoryLabelColor = ruleProp(css, /\.terminal-tab-category-label\s*\{([^}]+)\}/, 'color');
    const staleOpacity = Number(ruleProp(css, /\.terminal-tab-category-header\.is-project-stale\s*\{([^}]+)\}/, 'opacity'));
    const staleRatio = contrastRatio(composite(categoryLabelColor, popoverBg, staleOpacity), popoverBg);
    assert.ok(staleRatio >= 4.5, `.terminal-tab-category-header.is-project-stale contrast ${staleRatio.toFixed(2)} must be >= 4.5`);

    const dotChecks: Array<{ name: string; selectorRe: RegExp; bg: Rgb }> = [
      { name: '.project-select-dot', selectorRe: /\.project-select-dot\s*\{([^}]+)\}/, bg: triggerBg },
      { name: '.project-web-live-dot', selectorRe: /\.project-web-live-dot\s*\{([^}]+)\}/, bg: popoverBg },
      { name: '.project-workspace-live-dot', selectorRe: /\.project-workspace-live-dot\s*\{([^}]+)\}/, bg: popoverBg },
    ];
    for (const dot of dotChecks) {
      const bgProp = ruleProp(css, dot.selectorRe, 'background');
      const ratio = contrastRatio(composite(bgProp, dot.bg), dot.bg);
      assert.ok(ratio >= 3.0, `${dot.name} background ${bgProp} contrast ${ratio.toFixed(2)} must be >= 3.0`);
    }
  });
});
