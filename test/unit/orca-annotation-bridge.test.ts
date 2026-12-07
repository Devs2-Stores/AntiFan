import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { buildAnnotationTargetMenu } from '../../src/main/browser/element-picker';
import {
  applyOrcaListing,
  buildOrcaRowsRefreshScript,
  ORCA_CHAT_PREFIX,
  ORCA_TERM_PREFIX,
  dispatchAnnotationToOrca,
  isOrcaAnnotationTargetId,
  listOrcaAnnotationTargets,
  matchWorkspacePathScore,
  mergeAnnotationRows,
  type OrcaCliRunner,
} from '../../src/main/browser/orca-annotation-bridge';

const fakeCliExists = (p: string) => p.endsWith('orca.exe');

describe('orca-annotation-bridge', () => {
  it('phân biệt id của Orca với id phiên cục bộ', () => {
    assert.equal(isOrcaAnnotationTargetId(`${ORCA_TERM_PREFIX}term_1`), true);
    assert.equal(isOrcaAnnotationTargetId(`${ORCA_CHAT_PREFIX}sess-1`), true);
    assert.equal(isOrcaAnnotationTargetId('capsule-abc:sess-1'), false);
    assert.equal(isOrcaAnnotationTargetId(''), false);
    assert.equal(isOrcaAnnotationTargetId(undefined), false);
  });

  it('gộp row Orca sau row cục bộ và không nhân đôi id', () => {
    const local = [{ id: 'local-a', name: 'A' }, { id: 'local-b', name: 'B' }];
    const orca = [{ id: 'local-b', name: 'B-orca' }, { id: `${ORCA_TERM_PREFIX}t1`, name: 'T1' }];
    const merged = mergeAnnotationRows(local, orca);
    assert.deepEqual(merged.map((row) => row.id), ['local-a', 'local-b', `${ORCA_TERM_PREFIX}t1`]);
    assert.equal(merged[1]!.name, 'B', 'a local row always wins its own id');
    assert.deepEqual(mergeAnnotationRows([], orca).map((row) => row.id), ['local-b', `${ORCA_TERM_PREFIX}t1`]);
  });

  it('ưu tiên Tầng 1 boundHandle (MCP tab owner) khi cùng workspace có nhiều agent', async () => {
    const runner: OrcaCliRunner = async (_cmd, args) => {
      if (args[0] === 'terminal') {
        return {
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify({
            ok: true,
            result: {
              terminals: [
                { handle: 'term_omp_1', worktreePath: 'E:/Work/apps/AntiFan', tabId: 't1', leafId: 'l1', title: 'WEBHUB', connected: true, writable: true, orphaned: false, agentIdentity: 'omp', lastOutputAt: 2000 },
                { handle: 'term_agy_2', worktreePath: 'E:/Work/apps/AntiFan', tabId: 't2', leafId: 'l2', title: 'AGY Worker', connected: true, writable: true, orphaned: false, agentIdentity: 'antigravity', lastOutputAt: 1000 },
              ],
            },
          }),
        };
      }
      return { exitCode: 0, stderr: '', stdout: JSON.stringify({ ok: true, result: { agents: [] } }) };
    };

    const res = await listOrcaAnnotationTargets({
      workspacePath: 'E:\\Work\\apps\\AntiFan',
      boundHandle: 'term_agy_2',
      fileExists: fakeCliExists,
      runner,
    });
    assert.equal(res.orcaAvailable, true);
    assert.equal(res.preferredTargetId, `${ORCA_TERM_PREFIX}term_agy_2`);
    assert.equal(res.targets[0]?.displayLabel?.startsWith('★ [antigravity]'), true);

    const menu = buildAnnotationTargetMenu(res.targets, undefined, res.preferredTargetId);
    assert.equal(menu.selectedValue, `${ORCA_TERM_PREFIX}term_agy_2`);
    assert.equal(menu.deliverableCount, 2);
  });

  it('khớp Tầng 2 cả parent/child path (<Theme> <-> <Theme>/Haravan) và chỉ demote chứ không giấu dự án khác', async () => {
    assert.equal(matchWorkspacePathScore('E:\\Work\\themes\\devs2\\S2 Tech Nova', 'E:/Work/themes/devs2/S2 Tech Nova/Haravan'), 1);
    const runner: OrcaCliRunner = async (_cmd, args) => {
      if (args[0] === 'terminal') {
        return {
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify({
            ok: true,
            result: {
              terminals: [
                { handle: 'term_other', worktreePath: 'E:/Work/shopify/nollie', tabId: 't0', leafId: 'l0', connected: true, writable: true, agentIdentity: 'omp', lastOutputAt: 9999 },
                { handle: 'term_shell', worktreePath: 'E:\\Work\\themes\\devs2\\S2 Tech Nova\\Haravan', tabId: 't1', leafId: 'l1', connected: true, writable: true, lastOutputAt: 5000 },
                { handle: 'term_tech', worktreePath: 'E:\\Work\\themes\\devs2\\S2 Tech Nova\\Haravan', tabId: 't2', leafId: 'l2', connected: true, writable: true, agentIdentity: 'antigravity', lastOutputAt: 3000 },
              ],
            },
          }),
        };
      }
      return { exitCode: 0, stderr: '', stdout: JSON.stringify({ ok: true, result: { agents: [] } }) };
    };

    const res = await listOrcaAnnotationTargets({
      workspacePath: 'E:\\Work\\themes\\devs2\\S2 Tech Nova',
      fileExists: fakeCliExists,
      runner,
    });
    // A foreign-project terminal stays visible (demoted to the tail) instead of
    // being dropped: hiding live terminals behind a wrong workspace guess is
    // indistinguishable from a broken annotation feature.
    assert.equal(res.targets.length, 3);
    assert.equal(res.targets.at(-1)?.id, `${ORCA_TERM_PREFIX}term_other`);
    assert.equal(res.preferredTargetId, `${ORCA_TERM_PREFIX}term_tech`);
  });

  it('dispatch terminal direct, terminal mail (cleanup temp file), chat, và phát hiện agent_prompt_blocked', async () => {
    const calls: string[][] = [];
    let observedBodyFile = '';
    const runner: OrcaCliRunner = async (_cmd, args) => {
      calls.push([...args]);
      if (args[0] === 'orchestration') {
        const idx = args.indexOf('--body-file');
        observedBodyFile = idx >= 0 ? args[idx + 1]! : '';
        assert.equal(fs.existsSync(observedBodyFile), true);
      }
      if (args.includes('term_blocked')) {
        return { exitCode: 1, stdout: JSON.stringify({ ok: false, error: { code: 'agent_prompt_blocked' } }), stderr: '' };
      }
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, result: { accepted: true } }), stderr: '' };
    };

    const r1 = await dispatchAnnotationToOrca({
      targetId: `${ORCA_TERM_PREFIX}term_1`,
      fullPrompt: '/queue sửa\nheader @.antifan/annotations/a.md',
      fileExists: fakeCliExists,
      runner,
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.channel, 'orca-terminal');
    assert.deepEqual(calls[0], ['terminal', 'send', '--terminal', 'term_1', '--text', '/queue sửa header @.antifan/annotations/a.md', '--enter', '--json']);

    const r2 = await dispatchAnnotationToOrca({
      targetId: `${ORCA_TERM_PREFIX}term_1`,
      fullPrompt: '/queue kiểm tra',
      mode: 'mail',
      fileExists: fakeCliExists,
      runner,
    });
    assert.equal(r2.ok, true);
    assert.equal(r2.channel, 'orca-mail');
    assert.equal(fs.existsSync(observedBodyFile), false);

    const r3 = await dispatchAnnotationToOrca({
      targetId: `${ORCA_CHAT_PREFIX}sess-99`,
      fullPrompt: '/queue xem lại',
      fileExists: fakeCliExists,
      runner,
    });
    assert.equal(r3.ok, true);
    assert.equal(r3.channel, 'orca-agent');

    const rBlocked = await dispatchAnnotationToOrca({
      targetId: `${ORCA_TERM_PREFIX}term_blocked`,
      fullPrompt: '/queue test',
      fileExists: fakeCliExists,
      runner,
    });
    assert.equal(rBlocked.ok, false);
    assert.equal(rBlocked.code, 'AGENT_PROMPT_BLOCKED');
  });

  it('fail-soft trả rỗng khi Orca CLI không tồn tại', async () => {
    const res = await listOrcaAnnotationTargets({ env: {}, fileExists: () => false });
    assert.deepEqual(res, { targets: [], preferredTargetId: '', orcaAvailable: false });
  });
  it('script re-inject tự chứa hoàn toàn: không throw trong page scope, gộp row mới và loại row Orca cũ', () => {
    // Regression: the builder used to interpolate isOrcaAnnotationTargetId.toString(),
    // which references parseOrcaTargetId — undefined in page scope — so the script
    // threw and the silent downstream .catch froze every open picker on stale rows.
    const rows = [
      { id: `${ORCA_TERM_PREFIX}term_new`, displayLabel: '[omp] New worker' },
      { id: `${ORCA_CHAT_PREFIX}chat_new`, displayLabel: '[omp] Chat' },
    ];
    const script = buildOrcaRowsRefreshScript(rows);
    const events: string[] = [];
    const fakeWindow = {
      __antifanTerminalContext: {
        sessions: [
          { id: 'local-a', displayLabel: 'Local' },
          { id: `${ORCA_TERM_PREFIX}term_stale`, displayLabel: '[omp] Stale worker' },
        ],
      },
      dispatchEvent(ev: { type?: string }) { events.push(String(ev?.type ?? '')); return true; },
    };
    class FakeCustomEvent {
      type: string;
      constructor(type: string) { this.type = type; }
    }
    // Execute exactly what the page would execute, with only page-scope globals
    // available: a module-scope reference throws here the same way it did live.
    const fn = new Function('window', 'CustomEvent', script);
    fn(fakeWindow, FakeCustomEvent);
    const ids = fakeWindow.__antifanTerminalContext.sessions.map((row: { id: string }) => row.id);
    assert.deepEqual(ids, ['local-a', `${ORCA_TERM_PREFIX}term_new`, `${ORCA_CHAT_PREFIX}chat_new`]);
    assert.deepEqual(events, ['antifan-terminal-context-changed']);
    assert.equal((fakeWindow.__antifanTerminalContext as { orcaPending?: boolean }).orcaPending, false);
  });

  it('script re-inject pending=true giữ trạng thái "đang tải" cho menu Gửi tới', () => {
    const script = buildOrcaRowsRefreshScript([], true);
    const fakeWindow = {
      __antifanTerminalContext: { sessions: [{ id: 'local-a' }] },
      dispatchEvent() { return true; },
    };
    class FakeCustomEvent {
      type: string;
      constructor(type: string) { this.type = type; }
    }
    new Function('window', 'CustomEvent', script)(fakeWindow, FakeCustomEvent);
    assert.equal((fakeWindow.__antifanTerminalContext as { orcaPending?: boolean }).orcaPending, true);
  });

  it('listing lỗi (CLI lạnh/timeout) giữ nguyên row đang dùng, listing mới thì thay', () => {
    const cached = [{ id: `${ORCA_TERM_PREFIX}term_a` }, { id: `${ORCA_CHAT_PREFIX}chat_a` }];
    const failed = applyOrcaListing(cached, null);
    assert.equal(failed.failed, true);
    assert.deepEqual(failed.rows, cached, 'a failed round-trip must not empty a working picker');
    assert.equal(failed.changed, false);

    const missingCli = applyOrcaListing(cached, { targets: [], orcaAvailable: false });
    assert.equal(missingCli.failed, true);
    assert.deepEqual(missingCli.rows, cached);

    const same = applyOrcaListing(cached, { targets: [{ id: `${ORCA_TERM_PREFIX}term_a` }, { id: `${ORCA_CHAT_PREFIX}chat_a` }], orcaAvailable: true });
    assert.equal(same.failed, false);
    assert.equal(same.changed, false);
    assert.equal(same.rows, cached, 'unchanged ids keep the cached row objects');

    const next = applyOrcaListing(cached, { targets: [{ id: `${ORCA_TERM_PREFIX}term_b` }], orcaAvailable: true });
    assert.equal(next.changed, true);
    assert.deepEqual(next.rows.map((row) => row.id), [`${ORCA_TERM_PREFIX}term_b`]);
  });

});
