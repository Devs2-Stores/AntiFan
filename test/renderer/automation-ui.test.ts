import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { loadStandalone, type FakeElement } from './standalone-harness';

function collectText(el: FakeElement | null | undefined): string {
  if (!el) return '';
  const parts: string[] = [];
  if (el.textContent) parts.push(el.textContent);
  for (const child of el.children || []) {
    parts.push(collectText(child));
  }
  return parts.join(' ');
}

describe('Standalone automation UI', () => {
  it('renders timezone, effective AGY model, queued state, and structured outcome labels accurately', async () => {
    const h = loadStandalone();
    const items = [
      {
        id: 'agy-legacy',
        name: 'Legacy AGY Task',
        schedule: '0 9 * * *',
        timezone: 'Asia/Ho_Chi_Minh',
        actionKind: 'agent-turn',
        command: '',
        prompt: 'check pipeline',
        agentTurn: { cli: 'agy', model: 'gemini-4-neon', extraArgs: ['--fast'] },
        effectiveAgentModel: 'gemini-4-neon-high',
        timeout: 300,
        enabled: true,
        running: false,
        queued: false,
        nextRunAt: '2026-12-20T02:00:00.000Z',
        lastRun: {
          runId: 'run-1',
          status: 'failed',
          outcomeCode: 'structured_json_error',
          durationMs: 1200,
          error: 'structured error payload',
        },
      },
      {
        id: 'queued-job',
        name: 'Queued Bell',
        schedule: 'once@2026-12-20T10:00:00.000Z',
        actionKind: 'shell',
        command: 'echo wait',
        timeout: 60,
        enabled: true,
        running: false,
        queued: true,
        nextRunAt: '2026-12-20T10:00:00.000Z',
        lastRun: {
          runId: 'run-prev',
          status: 'ok',
          durationMs: 100,
        },
      },
    ];

    h.assign(`automationsItems = ${JSON.stringify(items)}; renderAutomationsTable();`);
    const tbody = h.read<FakeElement>("document.getElementById('automationsTableBody')");
    const renderedText = collectText(tbody);
    assert.ok(renderedText.includes('[gemini-4-neon-high]'), 'shows effective AGY model instead of bare legacy family');
    assert.ok(!renderedText.includes('[gemini-4-neon]'), 'does not show bare legacy AGY family');
    assert.ok(renderedText.includes('TZ: Asia/Ho_Chi_Minh'), 'shows explicit backend timezone');
    assert.ok(renderedText.includes('Lỗi JSON cấu trúc'), 'shows structured outcome label');
    assert.ok(renderedText.includes('Đang xếp hàng'), 'shows real queued label when queued');

    // Run-now returning status: 'queued' must show queued notice, NOT completed ('Đã chạy xong')
    const runNowResult = { ok: true, run: { status: 'queued', queuePosition: 2, durationMs: 0 } };
    h.assign(`
      api.automationRunNow = async () => (${JSON.stringify(runNowResult)});
      api.automationList = async () => ({ ok: true, automations: [] });
    `);
    await h.read<Promise<void>>(`handleAutomationRunNow(${JSON.stringify(items[1])})`);
    const noticeText = h.read<string>("document.getElementById('automationsNotice').textContent");
    assert.match(noticeText, /hàng chờ.*#2/i);
    assert.ok(!noticeText.includes('Đã chạy xong'), 'queued run must not be labelled completed');
  });

  it('validates bare AGY family models and preserves legacy one-off/extraArgs fields on non-schedule edits without hidden reschedule', async () => {
    const h = loadStandalone();
    const updates: Array<{ id: string; patch: Record<string, unknown> }> = [];
    h.assign('window.__capturedUpdates = [];');
    h.assign(`
      api.automationUpdate = async (id, patch) => {
        window.__capturedUpdates.push({ id, patch });
        return { ok: true, automation: { id, ...patch } };
      };
      api.automationList = async () => ({ ok: true, automations: [] });
    `);

    const legacyItem = {
      id: 'legacy-oneoff-agy',
      name: 'Legacy One-Off AGY',
      schedule: 'once@2026-12-20T09:00:00.000Z',
      notAfter: '2026-12-20T09:00:00.000Z',
      timezone: 'UTC',
      actionKind: 'agent-turn',
      command: '',
      prompt: 'verify status',
      agentTurn: { cli: 'agy', model: 'gemini-4-neon', extraArgs: ['--fast', '--model', 'gemini-4-neon'] },
      effectiveAgentModel: 'gemini-4-neon-high',
      retryPolicy: { maxRetries: 2, delayMinutes: 10, backoffMinutes: [5, 15], retryOnPatterns: ['QUOTA'] },
      timeout: 180,
      enabled: false,
    };

    h.assign(`openAutomationFormModal(${JSON.stringify(legacyItem)})`);
    assert.equal(
      h.read<string>("document.getElementById('automationFieldAgentModel').value"),
      'gemini-4-neon-high',
      'edit form populates effectiveAgentModel for legacy AGY record',
    );
    assert.equal(
      h.read<boolean>("document.getElementById('automationFieldEnabled').checked"),
      false,
      'disabled record stays disabled (no accidental enabling)',
    );

    // 1. Typing a bare AGY family model triggers actionable validation error without calling IPC
    h.assign("document.getElementById('automationFieldAgentModel').value = 'gemini-4-neon';");
    await h.read<Promise<void>>('submitAutomationForm({ preventDefault() {} })');
    const errText = h.read<string>("document.getElementById('automationFormError').textContent");
    assert.match(errText, /gemini-4-neon-high/);
    assert.equal(h.read<number>('window.__capturedUpdates.length'), 0);

    // 2. Restoring exact AGY model and renaming ONLY the name omits unchanged schedule/notAfter/enabled
    h.assign("document.getElementById('automationFieldAgentModel').value = 'gemini-4-neon-high';");
    h.assign("document.getElementById('automationFieldName').value = 'Legacy One-Off AGY Renamed';");
    await h.read<Promise<void>>('submitAutomationForm({ preventDefault() {} })');
    const captured = JSON.parse(JSON.stringify(h.read<typeof updates>('window.__capturedUpdates'))) as typeof updates;
    assert.equal(captured.length, 1);
    const patch = captured[0]!.patch;
    assert.equal(patch.name, 'Legacy One-Off AGY Renamed');
    assert.equal('schedule' in patch, false, 'unchanged one-off schedule must be omitted to avoid hidden reschedule');
    assert.equal('notAfter' in patch, false, 'unchanged notAfter must be omitted for legacy equal-notAfter compatibility');
    assert.equal('enabled' in patch, false, 'unchanged enabled flag must be omitted');
    assert.deepEqual(patch.agentTurn, { cli: 'agy', model: 'gemini-4-neon-high', extraArgs: ['--fast'] });
    assert.deepEqual(
      (patch.retryPolicy as { backoffMinutes?: number[]; retryOnPatterns?: string[] }).backoffMinutes,
      [5, 15],
    );
  });
});
