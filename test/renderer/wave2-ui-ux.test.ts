/**
 * Wave 2 Standalone Terminal Manager UI/UX & Terminal smoothness tests:
 * 1. Terminal smoothness & correctness: strict FIFO delta replay without live-chunk interleaving,
 *    60fps focused / 4fps unfocused paint coalescing, hidden-only WebGL blur trim, and focus-aware polling.
 * 2. Leader Board Needs-You 1-click approval cards + badge (pure AntiFan leader questions).
 * 3. Automations P0 UI: BELL/PROMPT/AGENT/RETRY badges and nextRetryAt display.
 * 4. Sidebar Custom Folder Groups, Capsule actions, and Git Worktree menu integration.
 */
import { afterEach, describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { loadStandalone, pickHeaderMenuItem, type StandaloneHarness } from './standalone-harness';

const flush = async (rounds = 6): Promise<void> => {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
};

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const MANAGER_STATE = {
  projectWindow: { owner: { kind: 'unassigned' }, title: 'Unassigned' },
  terminalTabPrefs: { layout: 'sidebar', sidebarWidth: 240 },
};

const opened: StandaloneHarness[] = [];

afterEach(() => {
  for (const harness of opened.splice(0)) {
    try { harness.read<() => void>('closeLeaderBoard')(); } catch {}
    try { harness.read<(skipFocus?: boolean) => void>('closeAutomationsTab')(true); } catch {}
  }
});

async function loadManager(): Promise<StandaloneHarness> {
  const harness = loadStandalone({ initialState: MANAGER_STATE });
  opened.push(harness);
  await flush();
  harness.apiCalls.length = 0;
  harness.apiCallArgs.length = 0;
  return harness;
}

describe('Terminal smoothness, FIFO delta replay & RAM optimizations', () => {
  it('replays >32 KiB contiguous deltas in strict FIFO order without live-chunk interleaving', async () => {
    const harness = await loadManager();
    const sessions = [
      { id: 's-1', name: 'Tab 1', state: 'running', buffer: 'init-1\n', snapshotThroughSeq: 1, sessionGeneration: 1 },
      { id: 's-2', name: 'Tab 2', state: 'running', buffer: 'init-2\n', snapshotThroughSeq: 10, sessionGeneration: 1 },
    ];
    harness.setSessions(sessions);
    harness.setActiveId('s-2');
    harness.emitSession({ sessions, activeSessionId: 's-2' });
    await flush();

    const s2Term = harness.terminals[harness.terminals.length - 1]!;
    // Hide s-2 by switching to s-1
    harness.emitSession({ sessions, activeSessionId: 's-1' });
    await flush();

    // Queue 80 KiB of contiguous output (>2 slices of 32 KiB)
    const chunkA = 'A'.repeat(40_000);
    const chunkB = 'B'.repeat(40_000);
    harness.emitData({ sessionId: 's-2', seq: 11, generation: 1, data: chunkA });
    harness.emitData({ sessionId: 's-2', seq: 12, generation: 1, data: chunkB });
    await flush();

    const writesBefore = s2Term.writes.length;
    // Wake s-2 and immediately send live seq 13 -> live chunk MUST land strictly AFTER all 80 KiB delta!
    harness.emitSession({ sessions, activeSessionId: 's-2' });
    harness.emitData({ sessionId: 's-2', seq: 13, generation: 1, data: 'LIVE_TAIL_13' });
    await wait(60);
    await flush();

    const replayed = s2Term.writes.slice(writesBefore).join('');
    assert.strictEqual(replayed.length, 80_012, 'all 80 KiB delta + live tail must be written intact');
    assert.ok(replayed.startsWith('AAAA'), 'delta batch A must arrive first');
    assert.ok(replayed.endsWith('BBBBBBBBLIVE_TAIL_13'), 'live chunk must never interleave ahead of delta batches');
  });

  it('uses smooth 60fps focused / 4fps unfocused paint windows and 3x unfocused poll cadence', async () => {
    const harness = await loadManager();
    assert.strictEqual(harness.read<number>('FOCUSED_STREAM_COALESCE_MS'), 16);
    assert.strictEqual(harness.read<number>('UNFOCUSED_PANE_PAINT_WINDOW_MS'), 250);

    const bridgeFocused = harness.read<number>('BRIDGE_POLL_FOCUSED_MS');
    const bridgeUnfocused = harness.read<number>('BRIDGE_POLL_UNFOCUSED_MS');
    const autoFocused = harness.read<number>('AUTOMATIONS_POLL_FOCUSED_MS');
    const autoUnfocused = harness.read<number>('AUTOMATIONS_POLL_UNFOCUSED_MS');
    assert.strictEqual(bridgeUnfocused, bridgeFocused * 3);
    assert.strictEqual(autoUnfocused, autoFocused * 3);

    harness.read<() => void>('scheduleBlurWebglTrim')();
    assert.ok(harness.read<unknown>('blurWebglTrimTimer') !== null, 'blur timer arms on prolonged blur');
    harness.read<() => void>('cancelBlurWebglTrim')();
    assert.strictEqual(harness.read<unknown>('blurWebglTrimTimer'), null, 'focus cancels blur trim timer');
  });

  it('compacts spinner floods on hydrate and nudges ConPTY (cols-1 -> cols) only for live TUI sessions', async () => {
    const harness = await loadManager();
    const resizes: Array<[string, number, number]> = [];
    harness.api.resizeTerminalTo = (id: unknown, cols: unknown, rows: unknown) => {
      resizes.push([String(id), Number(cols), Number(rows)]);
    };
    const mkSpinner = (tag: string) =>
      `\u001b[?2004h\u001b[?2026h\u001b[?7l\u001b[28A\r╭─── ${tag} ───╮\u001b[?7h\u001b[28B\u001b[4G\u001b[?2026l`;
    const hugeSpinner = Array.from({ length: 120 }, (_, i) => mkSpinner(i === 119 ? 'FINAL' : `T${i}`)).join('');
    (harness.api as unknown as { getFullBuffer: unknown }).getFullBuffer = async (id: string) => ({
      buffer: id === 's-tui' ? hugeSpinner : 'PS C:\\workspace> ',
      snapshotThroughSeq: 50,
    });

    const sessions = [
      { id: 's-tui', name: 'OMP Tab', state: 'running', cols: 120, rows: 30, buffer: hugeSpinner, snapshotThroughSeq: 50, sessionGeneration: 1 },
      { id: 's-shell', name: 'Shell Tab', state: 'running', cols: 120, rows: 30, buffer: 'PS C:\\workspace> ', snapshotThroughSeq: 50, sessionGeneration: 1 },
    ];
    harness.setSessions(sessions);
    harness.setActiveId('s-tui');
    harness.emitSession({ sessions, activeSessionId: 's-tui' });
    await wait(90);
    await flush();

    const tuiTerm = harness.terminals[harness.terminals.length - 1]!;
    const written = tuiTerm.writes.join('');
    assert.ok(written.includes('╭─── FINAL ───╮'), 'keeps latest spinner frame');
    assert.ok(!written.includes('╭─── T0 ───╮'), 'compacts redundant spinner frames before xterm write');
    const tuiResizes = resizes.filter(([id]) => id === 's-tui');
    assert.ok(
      tuiResizes.some(([, cols]) => cols === 119) && tuiResizes[tuiResizes.length - 1]?.[1] === 120,
      `expected ConPTY cols-1 -> cols redraw nudge, got ${JSON.stringify(tuiResizes)}`,
    );

    resizes.length = 0;
    harness.emitSession({ sessions, activeSessionId: 's-shell' });
    await wait(90);
    await flush();
    const shellResizes = resizes.filter(([id, cols]) => id === 's-shell' && cols === 119);
    assert.strictEqual(shellResizes.length, 0, 'plain non-TUI shells must not receive ConPTY resize nudges');
  });
});

describe('Wave 2 Leader Board Needs-You 1-click cards', () => {
  it('polls only the count when closed and ignores replies from an older board or badge request', async () => {
    const harness = await loadManager();
    const delayed = Promise.withResolvers<unknown>();
    const oldList = Promise.withResolvers<unknown>();
    harness.api.countLeaderNeedsYou = () => delayed.promise;
    harness.api.listLeaderNeedsYou = () => oldList.promise;
    harness.apiCalls.length = 0;
    await harness.refreshBridgeStatus();
    assert.ok(harness.apiCalls.includes('countLeaderNeedsYou'));
    assert.ok(!harness.apiCalls.includes('listLeaderNeedsYou'));
    harness.leaderBoardButton.dispatch('click');
    await flush();
    assert.ok(harness.apiCalls.includes('listLeaderNeedsYou'));
    harness.read<() => void>('closeLeaderBoard')();
    harness.api.countLeaderNeedsYou = async () => ({ ok: true, count: 3 });
    await harness.refreshBridgeStatus();
    await flush();
    const badge = harness.elements.get('leaderBoardNeedsBadge');
    assert.equal(badge?.textContent, '3');
    harness.api.listLeaderNeedsYou = async () => ({ ok: true, items: [{ id: 'q-1', jobId: 'fresh', question: 'Mới' }] });
    harness.leaderBoardButton.dispatch('click');
    await flush();
    delayed.resolve({ ok: true, count: 9 });
    oldList.resolve({ ok: true, items: [] });
    await flush();
    await wait(0);
    assert.equal(badge?.textContent, '1');
    assert.equal(harness.leaderBoardDialog.querySelector('.needs-you-question')?.textContent, 'Mới');
  });

  it('keeps the live input and thumbnail through pushes and isolates two jobs with the same question id', async () => {
    const harness = await loadManager();
    const jobs = ['a', 'b'];
    harness.api.listLeaderNeedsYou = async () => ({
      ok: true,
      items: jobs.map((jobId) => ({ jobId, id: 'q-1', question: jobId, images: [{ dataUrl: 'data:image/png;base64,AA==' }] })),
    });
    const sent: unknown[] = [];
    harness.api.answerLeaderNeedsYou = async (payload: unknown) => {
      sent.push(JSON.parse(JSON.stringify(payload)));
      jobs.shift();
      return { ok: true };
    };
    harness.leaderBoardButton.dispatch('click');
    await flush();
    await wait(0);
    const dialog = harness.leaderBoardDialog;
    const inputs = () => dialog.querySelectorAll('.needs-you-input');
    const second = inputs()[1]!;
    const thumbnail = dialog.querySelectorAll('.needs-you-thumb-img')[1];
    second.focus();
    second.value = 'đang gõ';
    second.dispatch('input');
    harness.emitRunCardState({ runs: [] });
    await harness.refreshBridgeStatus();
    await flush();
    await wait(0);
    assert.equal(inputs()[1], second);
    assert.equal(harness.read('document.activeElement'), second);
    assert.equal(dialog.querySelectorAll('.needs-you-thumb-img')[1], thumbnail);
    assert.equal(inputs()[0]!.value, '');
    inputs()[0]!.value = 'xong';
    dialog.querySelector('.needs-you-send-btn')!.dispatch('click');
    await flush();
    await wait(0);
    assert.deepEqual(sent, [{ id: 'q-1', source: 'leader-question', jobId: 'a', answer: 'xong' }]);
    assert.equal(inputs().length, 1);
    assert.equal(inputs()[0], second);
    assert.equal(second.value, 'đang gõ');
  });

  it('renders Leader Needs-You cards with badge and 1-click recommended option approval', async () => {
    const harness = await loadManager();

    const answered: unknown[] = [];
    let pendingItems = [
      {
        id: 'q-1',
        source: 'leader-question',
        jobId: 'job-theme-1',
        title: 'Duyệt màu nút CTA',
        question: 'Chọn phương án màu cho nút đặt hàng?',
        options: [
          { label: 'Xanh dương chuẩn', value: 'blue', recommended: true },
          { label: 'Đen tối giản', value: 'black', recommended: false },
        ],
      },
      {
        id: 'q-2',
        source: 'leader-question',
        jobId: 'job-theme-2',
        title: 'Duyệt bố cục header',
        question: 'Giữ thanh tìm kiếm mở sẵn không?',
        options: ['Giữ', 'Thu gọn'],
      },
    ];
    harness.api.listLeaderNeedsYou = async () => ({ ok: true, items: pendingItems });
    harness.api.answerLeaderNeedsYou = async (payload: unknown) => {
      answered.push(JSON.parse(JSON.stringify(payload)));
      const p = payload as { id: string };
      pendingItems = pendingItems.filter((item) => item.id !== p.id);
      return { ok: true, delivered: true };
    };

    harness.leaderBoardButton.dispatch('click');
    await wait(30);
    await flush();

    const badge = harness.elements.get('leaderBoardNeedsBadge');
    assert.strictEqual(badge?.textContent, '2', 'header badge shows pending Needs-You count');

    const cards = harness.leaderBoardDialog.querySelectorAll('.needs-you-card');
    assert.strictEqual(cards.length, 2, 'all pending Leader cards render');
    assert.strictEqual(cards[0]!.querySelector('.needs-you-source-badge')?.textContent, 'Leader');
    assert.strictEqual(cards[1]!.querySelector('.needs-you-source-badge')?.textContent, 'Leader');

    const recBtn = cards[0]!.querySelector('.needs-you-opt-btn.is-recommended');
    assert.ok(recBtn, 'recommended option button is highlighted');
    recBtn.dispatch('click');
    await flush();
    await wait(0);

    assert.deepStrictEqual(answered, [
      { id: 'q-1', source: 'leader-question', answer: 'blue', jobId: 'job-theme-1' },
    ]);
    assert.strictEqual(harness.leaderBoardDialog.querySelectorAll('.needs-you-card').length, 1);
    assert.strictEqual(badge?.textContent, '1');
  });
});

describe('Wave 2 Automations P0 UI', () => {
  it('renders BELL / AGENT / RETRY badges and nextRetryAt line', async () => {
    const harness = await loadManager();
    harness.api.automationList = async () => ({
      ok: true,
      automations: [
        {
          id: 'auto-1',
          name: 'Nhắc kiểm tra báo cáo sáng',
          schedule: 'once@2026-12-12 08:30',
          actionKind: 'agent-turn',
          command: '',
          prompt: 'Kiểm tra báo cáo sáng',
          agentTurn: { cli: 'omp', model: 'claude-sonnet-5-5' },
          retryPolicy: { maxRetries: 3, delayMinutes: 15 },
          retryCount: 1,
          nextRunAt: '2026-12-12T01:30:00.000Z',
          nextRetryAt: '2026-12-12T01:45:00.000Z',
          enabled: true,
        },
      ],
    });

    harness.read<() => void>('openAutomationsTab')();
    await flush();

    const tbody = harness.elements.get('automationsTableBody');
    assert.ok(tbody);
    const badges = tbody.querySelectorAll('.automations-kind-badge').map((b) => b.textContent);
    assert.ok(badges.includes('BELL'), 'renders BELL badge for once@ schedule');
    assert.ok(badges.includes('AGENT · OMP'), 'renders AGENT badge with CLI');
    assert.ok(badges.includes('RETRY 1/3'), 'renders RETRY counter badge');
    assert.ok(tbody.querySelector('.automations-next-retry'), 'renders nextRetryAt line');
  });
});

describe('Wave 2 Sidebar Custom Folder Groups, Capsule CRUD & Git Worktrees', () => {
  it('renders custom folder groups at the top, persists collapse, and exposes capsule/worktree menu items without CLI preset chevron', async () => {
    const harness = await loadManager();
    const collapsedCalls: unknown[] = [];
    harness.api.listFolderGroups = async () => ({
      ok: true,
      groups: [
        { id: 'fg-1', name: 'Storefront Themes', color: '#38bdf8', collapsed: false, order: 0, memberIds: ['p1'] },
      ],
    });
    harness.api.setFolderGroupCollapsed = async (id: unknown, collapsed: unknown) => {
      collapsedCalls.push([id, collapsed]);
      return { ok: true };
    };
    harness.api.listCapsules = async () => ({
      activeCapsuleId: 'cap-1',
      capsules: [{ id: 'cap-1', name: 'Alpha', workspacePath: 'C:\\workspace\\alpha', projectId: 'p1' }],
    });
    harness.api.listProjects = async () => ({
      candidates: [],
      stored: [{ projectId: 'p1', name: 'Alpha', workspacePath: 'C:\\workspace\\alpha', status: 'LIVE' }],
    });
    await harness.read<() => Promise<boolean>>('ensureProjectAppearance')();
    await harness.read<(rerender?: boolean) => Promise<void>>('refreshCustomFolderGroups')(false);

    harness.setSessions([
      { id: 's-1', name: 'Alpha 1', state: 'running', ownerKey: 'project:p1', capsuleId: 'cap-1', folderKey: 'c:\\workspace\\alpha', folderLabel: 'Alpha', folderPath: 'C:\\workspace\\alpha' },
    ]);
    harness.setActiveId('s-1');
    harness.renderTabs();

    assert.strictEqual(
      harness.tabStrip.querySelector('.terminal-tab-strip-preset-btn'),
      null,
      'tab strip must not render removed CLI preset chevron',
    );

    const customHeader = harness.tabsRoot.querySelector('.terminal-custom-group-header[data-custom-group-id="fg-1"]');
    assert.ok(customHeader, 'custom folder group header renders in sidebar');
    assert.strictEqual(customHeader.querySelector('.terminal-custom-group-label')?.textContent, 'Storefront Themes');

    customHeader.dispatch('click');
    await flush();
    assert.deepStrictEqual(collapsedCalls, [['fg-1', true]], 'clicking custom group toggles & persists collapsed state');

    const projHeader = harness.tabsRoot.querySelector('.terminal-tab-category-header[data-category="project:p1"]');
    assert.ok(projHeader);
    const labels = pickHeaderMenuItem(harness, projHeader, null);
    assert.ok(labels.includes('Đổi tên…'), 'project menu includes rename');
    assert.ok(labels.includes('Đổi thư mục (Relocate)…'), 'project menu includes relocate');
    assert.ok(labels.includes('Gán vào nhóm…'), 'project menu includes assign folder group');
    assert.ok(labels.includes('Worktrees (Git)…'), 'project menu includes Git Worktrees');
    assert.ok(labels.includes('Gỡ khỏi sidebar'), 'project menu includes safe removeCapsule');
  });
});
