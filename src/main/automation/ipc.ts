/**
 * Local Automation Runner — Chrome IPC handlers & input validation.
 *
 * Channels:
 * - `antifan:automation:list`
 * - `antifan:automation:get`
 * - `antifan:automation:create`
 * - `antifan:automation:update`
 * - `antifan:automation:remove`
 * - `antifan:automation:set-enabled`
 * - `antifan:automation:run-now`
 * - `antifan:automation:runs`
 */

import { AUTOMATION_CHANNELS, type AutomationIpcErrorCode } from '../../shared/contracts';
import type { IpcRoute } from '../browser/ipc-router';
import { AutomationAlreadyRunningError, DEFAULT_MISSED_GRACE_MS, type AutomationScheduler } from './scheduler';
import { resolveEffectiveAgentTurnModel } from './runner';
import {
  getEffectiveNextRunTime,
  getNextRunTimes,
  parseSchedule,
  parseTimestampInput,
  resolveEffectiveNotAfterMs,
  validateTimezone,
} from './schedule';
import { getAutomationScheduler, getAutomationStore } from './service';
import {
  AutomationStore,
  normalizeActionKind,
  normalizeAgentTurnConfig,
  normalizeRetryPolicy,
  normalizeTerminalTarget,
} from './store';
import {
  AUTOMATION_ID_RE,
  VALID_AGENT_TURN_CLIS,
  type AgentTurnCli,
  type AutomationActionKind,
  type AutomationDefinition,
  type AutomationRunRecord,
  type AutomationRunStatus,
  type CreateAutomationInput,
  type UpdateAutomationInput,
} from './types';

const VALID_RUN_STATUSES: ReadonlySet<AutomationRunStatus> = new Set([
  'ok',
  'failed',
  'skipped_precheck',
  'timeout',
  'missed',
  'queued',
]);

const MAX_NAME_LEN = 200;
const MAX_COMMAND_LEN = 4096;
const MAX_PROMPT_LEN = 32_768;
const MAX_CWD_LEN = 1024;
const MAX_TIMEOUT_SEC = 86_400;
const MAX_RUNS_LIMIT = 500;
const DEFAULT_RUNS_LIMIT = 50;

export interface AutomationListItem extends AutomationDefinition {
  nextRunAt: string | null;
  lastRun: AutomationRunRecord | null;
  running: boolean;
  effectiveAgentModel?: string;
}

export type AutomationIpcResult<T> =
  | ({ ok: true } & T)
  | { ok: false; code: AutomationIpcErrorCode; error: string };

export interface AutomationIpcDeps {
  getStore: () => AutomationStore;
  getScheduler: () => AutomationScheduler;
  now?: () => Date;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function hasNullByte(text: string): boolean {
  return text.includes('\0');
}

function fail(code: AutomationIpcErrorCode, error: string): { ok: false; code: AutomationIpcErrorCode; error: string } {
  return { ok: false, code, error };
}

function parseId(raw: unknown): { ok: true; id: string } | { ok: false; error: string } {
  if (typeof raw !== 'string') return { ok: false, error: 'id must be a non-empty string' };
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64 || hasNullByte(trimmed) || !AUTOMATION_ID_RE.test(trimmed)) {
    return { ok: false, error: 'id must match [a-zA-Z0-9][a-zA-Z0-9._-]{0,63}' };
  }
  return { ok: true, id: trimmed };
}

function parseBoundedText(
  raw: unknown,
  field: string,
  maxLen: number,
  allowEmpty: boolean,
): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof raw !== 'string') return { ok: false, error: `${field} must be a string` };
  if (hasNullByte(raw)) return { ok: false, error: `${field} must not contain null bytes` };
  const trimmed = raw.trim();
  if (!allowEmpty && !trimmed) return { ok: false, error: `${field} must be a non-empty string` };
  if (trimmed.length > maxLen) return { ok: false, error: `${field} exceeds maximum length of ${maxLen}` };
  return { ok: true, value: trimmed };
}

function parsePositiveSeconds(raw: unknown, field: string): { ok: true; value: number } | { ok: false; error: string } {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0 || raw > MAX_TIMEOUT_SEC) {
    return { ok: false, error: `${field} must be a finite number between 1 and ${MAX_TIMEOUT_SEC}` };
  }
  return { ok: true, value: raw };
}

function toListItem(
  def: AutomationDefinition,
  lastRun: AutomationRunRecord | null,
  running: boolean,
  now: Date,
): AutomationListItem {
  let nextRunAt: string | null = null;
  if (def.enabled) {
    try {
      const next = getEffectiveNextRunTime(def, now, DEFAULT_MISSED_GRACE_MS);
      nextRunAt = next ? next.toISOString() : null;
    } catch {
      nextRunAt = null;
    }
  }
  const effectiveAgentModel =
    (def.actionKind ?? 'shell') === 'agent-turn' && def.agentTurn
      ? resolveEffectiveAgentTurnModel(def.agentTurn).model
      : undefined;
  return {
    ...def,
    nextRunAt,
    lastRun,
    running,
    ...(effectiveAgentModel ? { effectiveAgentModel } : {}),
  };
}

export interface AutomationIpcHandlers {
  list(rawQuery?: unknown): AutomationIpcResult<{ automations: AutomationListItem[] }>;
  get(rawPayload?: unknown): AutomationIpcResult<{
    automation: AutomationDefinition;
    nextRuns: string[];
    recentRuns: AutomationRunRecord[];
    running: boolean;
  }>;
  create(rawPayload?: unknown): AutomationIpcResult<{ automation: AutomationListItem }>;
  update(rawPayload?: unknown): AutomationIpcResult<{ automation: AutomationListItem }>;
  remove(rawPayload?: unknown): AutomationIpcResult<{ removed: true; id: string }>;
  setEnabled(rawPayload?: unknown): AutomationIpcResult<{ automation: AutomationListItem }>;
  runNow(rawPayload?: unknown): Promise<AutomationIpcResult<{ run: AutomationRunRecord }>>;
  runs(rawQuery?: unknown): AutomationIpcResult<{ runs: AutomationRunRecord[] }>;
}

export function createAutomationIpcHandlers(deps: AutomationIpcDeps): AutomationIpcHandlers {
  const nowFn = deps.now ?? (() => new Date());

  return {
    list(rawQuery?: unknown) {
      let enabledFilter: boolean | undefined;
      if (rawQuery !== undefined && rawQuery !== null) {
        if (!isPlainObject(rawQuery)) {
          return fail('INVALID_PAYLOAD', 'list query must be an object');
        }
        if (rawQuery.enabled !== undefined) {
          if (typeof rawQuery.enabled !== 'boolean') {
            return fail('INVALID_PAYLOAD', 'enabled filter must be a boolean');
          }
          enabledFilter = rawQuery.enabled;
        }
      }

      try {
        const store = deps.getStore();
        const scheduler = deps.getScheduler();
        const now = nowFn();
        const latestRuns = store.getLatestRunsByAutomation();
        const runningIds = scheduler.getInFlightIds();
        const items = store
          .list()
          .filter((a) => (enabledFilter === undefined ? true : a.enabled === enabledFilter))
          .map((a) => toListItem(a, latestRuns.get(a.id) ?? null, runningIds.has(a.id), now));
        return { ok: true, automations: items };
      } catch (err) {
        return fail('INTERNAL_ERROR', err instanceof Error ? err.message : String(err));
      }
    },

    get(rawPayload?: unknown) {
      const idCandidate = isPlainObject(rawPayload) ? rawPayload.id : rawPayload;
      const parsedId = parseId(idCandidate);
      if (!parsedId.ok) return fail('INVALID_PAYLOAD', parsedId.error);

      try {
        const store = deps.getStore();
        const scheduler = deps.getScheduler();
        const def = store.get(parsedId.id);
        if (!def) return fail('NOT_FOUND', `Automation "${parsedId.id}" not found`);
        const now = nowFn();
        let nextRuns: string[] = [];
        if (def.enabled) {
          try {
            const naInfo = resolveEffectiveNotAfterMs(def, DEFAULT_MISSED_GRACE_MS);
            if (!naInfo.isImpossibleWindow) {
              const notAfterMs = naInfo.effectiveNotAfterMs;
              nextRuns = getNextRunTimes(def.schedule, 5, now, def.timezone)
                .filter((d) => notAfterMs === null || d.getTime() <= notAfterMs)
                .map((d) => d.toISOString());
            }
          } catch {
            nextRuns = [];
          }
        }
        const recentRuns = store.listRuns({ automationId: def.id, limit: 20 });
        return {
          ok: true,
          automation: def,
          nextRuns,
          recentRuns,
          running: scheduler.isAutomationInFlight(def.id),
        };
      } catch (err) {
        return fail('INTERNAL_ERROR', err instanceof Error ? err.message : String(err));
      }
    },

    create(rawPayload?: unknown) {
      if (!isPlainObject(rawPayload)) {
        return fail('INVALID_PAYLOAD', 'create payload must be an object');
      }

      const nameRes = parseBoundedText(rawPayload.name, 'name', MAX_NAME_LEN, false);
      if (!nameRes.ok) return fail('INVALID_PAYLOAD', nameRes.error);

      const schedRes = parseBoundedText(rawPayload.schedule, 'schedule', 200, false);
      if (!schedRes.ok) return fail('INVALID_PAYLOAD', schedRes.error);
      try {
        parseSchedule(schedRes.value, nowFn());
      } catch (err) {
        return fail('INVALID_PAYLOAD', err instanceof Error ? err.message : String(err));
      }

      let actionKind: AutomationActionKind = 'shell';
      if (rawPayload.actionKind !== undefined && rawPayload.actionKind !== null && rawPayload.actionKind !== '') {
        try {
          actionKind = normalizeActionKind(rawPayload.actionKind);
        } catch (err) {
          return fail('INVALID_PAYLOAD', err instanceof Error ? err.message : String(err));
        }
      }

      const input: CreateAutomationInput = {
        name: nameRes.value,
        schedule: schedRes.value,
        ...(rawPayload.actionKind !== undefined ? { actionKind } : {}),
      };

      if (rawPayload.timezone !== undefined && rawPayload.timezone !== null && rawPayload.timezone !== '') {
        const tzRes = parseBoundedText(rawPayload.timezone, 'timezone', 100, false);
        if (!tzRes.ok) return fail('INVALID_PAYLOAD', tzRes.error);
        try {
          input.timezone = validateTimezone(tzRes.value);
        } catch (err) {
          return fail('INVALID_PAYLOAD', err instanceof Error ? err.message : String(err));
        }
      }

      if (actionKind === 'shell') {
        const cmdRes = parseBoundedText(rawPayload.command, 'command', MAX_COMMAND_LEN, false);
        if (!cmdRes.ok) return fail('INVALID_PAYLOAD', cmdRes.error);
        input.command = cmdRes.value;
      } else {
        if (rawPayload.command !== undefined && rawPayload.command !== null && rawPayload.command !== '') {
          const cmdRes = parseBoundedText(rawPayload.command, 'command', MAX_COMMAND_LEN, true);
          if (!cmdRes.ok) return fail('INVALID_PAYLOAD', cmdRes.error);
          input.command = cmdRes.value;
        } else {
          input.command = '';
        }
        const promptRes = parseBoundedText(rawPayload.prompt, 'prompt', MAX_PROMPT_LEN, false);
        if (!promptRes.ok) return fail('INVALID_PAYLOAD', promptRes.error);
        input.prompt = promptRes.value;
      }

      if (actionKind === 'shell' && rawPayload.prompt !== undefined && rawPayload.prompt !== null && rawPayload.prompt !== '') {
        const promptRes = parseBoundedText(rawPayload.prompt, 'prompt', MAX_PROMPT_LEN, true);
        if (!promptRes.ok) return fail('INVALID_PAYLOAD', promptRes.error);
        if (promptRes.value) input.prompt = promptRes.value;
      }

      if (rawPayload.terminalTarget !== undefined && rawPayload.terminalTarget !== null) {
        try {
          input.terminalTarget = normalizeTerminalTarget(rawPayload.terminalTarget);
        } catch (err) {
          return fail('INVALID_PAYLOAD', err instanceof Error ? err.message : String(err));
        }
      }

      if (actionKind === 'agent-turn' || (rawPayload.agentTurn !== undefined && rawPayload.agentTurn !== null)) {
        try {
          input.agentTurn = normalizeAgentTurnConfig(rawPayload.agentTurn);
        } catch (err) {
          return fail('INVALID_PAYLOAD', err instanceof Error ? err.message : String(err));
        }
      }

      if (rawPayload.id !== undefined && rawPayload.id !== '') {
        const idRes = parseId(rawPayload.id);
        if (!idRes.ok) return fail('INVALID_PAYLOAD', idRes.error);
        input.id = idRes.id;
      }

      if (rawPayload.cwd !== undefined && rawPayload.cwd !== null && rawPayload.cwd !== '') {
        const cwdRes = parseBoundedText(rawPayload.cwd, 'cwd', MAX_CWD_LEN, true);
        if (!cwdRes.ok) return fail('INVALID_PAYLOAD', cwdRes.error);
        if (cwdRes.value) input.cwd = cwdRes.value;
      }

      if (rawPayload.precheck !== undefined && rawPayload.precheck !== null && rawPayload.precheck !== '') {
        const preRes = parseBoundedText(rawPayload.precheck, 'precheck', MAX_COMMAND_LEN, true);
        if (!preRes.ok) return fail('INVALID_PAYLOAD', preRes.error);
        if (preRes.value) input.precheck = preRes.value;
      }

      if (rawPayload.precheckTimeout !== undefined && rawPayload.precheckTimeout !== null) {
        const ptRes = parsePositiveSeconds(rawPayload.precheckTimeout, 'precheckTimeout');
        if (!ptRes.ok) return fail('INVALID_PAYLOAD', ptRes.error);
        input.precheckTimeout = ptRes.value;
      }

      if (rawPayload.timeout !== undefined && rawPayload.timeout !== null) {
        const tRes = parsePositiveSeconds(rawPayload.timeout, 'timeout');
        if (!tRes.ok) return fail('INVALID_PAYLOAD', tRes.error);
        input.timeout = tRes.value;
      }

      if (rawPayload.notAfter !== undefined && rawPayload.notAfter !== null && rawPayload.notAfter !== '') {
        const naRes = parseBoundedText(rawPayload.notAfter, 'notAfter', 120, false);
        if (!naRes.ok) return fail('INVALID_PAYLOAD', naRes.error);
        try {
          input.notAfter = parseTimestampInput(naRes.value, 'notAfter').toISOString();
        } catch (err) {
          return fail('INVALID_PAYLOAD', err instanceof Error ? err.message : String(err));
        }
      }

      if (rawPayload.autoDisableOnSuccess !== undefined && rawPayload.autoDisableOnSuccess !== null) {
        if (typeof rawPayload.autoDisableOnSuccess !== 'boolean') {
          return fail('INVALID_PAYLOAD', 'autoDisableOnSuccess must be a boolean');
        }
        input.autoDisableOnSuccess = rawPayload.autoDisableOnSuccess;
      }

      if (rawPayload.retryPolicy !== undefined && rawPayload.retryPolicy !== null) {
        try {
          input.retryPolicy = normalizeRetryPolicy(rawPayload.retryPolicy);
        } catch (err) {
          return fail('INVALID_PAYLOAD', err instanceof Error ? err.message : String(err));
        }
      }

      if (rawPayload.enabled !== undefined) {
        if (typeof rawPayload.enabled !== 'boolean') {
          return fail('INVALID_PAYLOAD', 'enabled must be a boolean');
        }
        input.enabled = rawPayload.enabled;
      }

      try {
        const store = deps.getStore();
        const now = nowFn();
        const created = store.create(input, now);
        deps.getScheduler().notifyStoreChanged();
        return { ok: true, automation: toListItem(created, null, false, now) };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes('already exists')) return fail('CONFLICT', msg);
        return fail('INVALID_PAYLOAD', msg);
      }
    },

    update(rawPayload?: unknown) {
      if (!isPlainObject(rawPayload)) {
        return fail('INVALID_PAYLOAD', 'update payload must be an object');
      }
      const idRes = parseId(rawPayload.id);
      if (!idRes.ok) return fail('INVALID_PAYLOAD', idRes.error);

      const rawPatch = rawPayload.patch;
      if (!isPlainObject(rawPatch)) {
        return fail('INVALID_PAYLOAD', 'update.patch must be an object');
      }

      const patch: UpdateAutomationInput = {};
      let fieldCount = 0;

      if (rawPatch.name !== undefined) {
        const res = parseBoundedText(rawPatch.name, 'name', MAX_NAME_LEN, false);
        if (!res.ok) return fail('INVALID_PAYLOAD', res.error);
        patch.name = res.value;
        fieldCount += 1;
      }

      if (rawPatch.schedule !== undefined) {
        const res = parseBoundedText(rawPatch.schedule, 'schedule', 200, false);
        if (!res.ok) return fail('INVALID_PAYLOAD', res.error);
        try {
          parseSchedule(res.value, nowFn());
        } catch (err) {
          return fail('INVALID_PAYLOAD', err instanceof Error ? err.message : String(err));
        }
        patch.schedule = res.value;
        fieldCount += 1;
      }

      if (rawPatch.timezone !== undefined) {
        if (rawPatch.timezone === null || rawPatch.timezone === '') {
          patch.timezone = null;
        } else {
          const res = parseBoundedText(rawPatch.timezone, 'timezone', 100, false);
          if (!res.ok) return fail('INVALID_PAYLOAD', res.error);
          try {
            patch.timezone = validateTimezone(res.value);
          } catch (err) {
            return fail('INVALID_PAYLOAD', err instanceof Error ? err.message : String(err));
          }
        }
        fieldCount += 1;
      }

      if (rawPatch.actionKind !== undefined) {
        try {
          patch.actionKind = normalizeActionKind(rawPatch.actionKind);
        } catch (err) {
          return fail('INVALID_PAYLOAD', err instanceof Error ? err.message : String(err));
        }
        fieldCount += 1;
      }

      if (rawPatch.command !== undefined) {
        const allowEmpty = patch.actionKind !== undefined && patch.actionKind !== 'shell';
        const res = parseBoundedText(rawPatch.command, 'command', MAX_COMMAND_LEN, allowEmpty);
        if (!res.ok) return fail('INVALID_PAYLOAD', res.error);
        patch.command = res.value;
        fieldCount += 1;
      }

      if (rawPatch.prompt !== undefined) {
        if (rawPatch.prompt === null || rawPatch.prompt === '') {
          patch.prompt = null;
        } else {
          const res = parseBoundedText(rawPatch.prompt, 'prompt', MAX_PROMPT_LEN, true);
          if (!res.ok) return fail('INVALID_PAYLOAD', res.error);
          patch.prompt = res.value || null;
        }
        fieldCount += 1;
      }

      if (rawPatch.terminalTarget !== undefined) {
        if (rawPatch.terminalTarget === null) {
          patch.terminalTarget = null;
        } else {
          try {
            patch.terminalTarget = normalizeTerminalTarget(rawPatch.terminalTarget) ?? null;
          } catch (err) {
            return fail('INVALID_PAYLOAD', err instanceof Error ? err.message : String(err));
          }
        }
        fieldCount += 1;
      }

      if (rawPatch.agentTurn !== undefined) {
        if (rawPatch.agentTurn === null) {
          patch.agentTurn = null;
        } else {
          let existingAgentTurn: AutomationDefinition['agentTurn'];
          try {
            existingAgentTurn = deps.getStore().get(idRes.id)?.agentTurn;
          } catch {
            existingAgentTurn = undefined;
          }
          try {
            patch.agentTurn = normalizeAgentTurnConfig(rawPatch.agentTurn, { existing: existingAgentTurn });
          } catch (err) {
            return fail('INVALID_PAYLOAD', err instanceof Error ? err.message : String(err));
          }
        }
        fieldCount += 1;
      }

      if (rawPatch.cwd !== undefined) {
        if (rawPatch.cwd === null || rawPatch.cwd === '') {
          patch.cwd = null;
        } else {
          const res = parseBoundedText(rawPatch.cwd, 'cwd', MAX_CWD_LEN, true);
          if (!res.ok) return fail('INVALID_PAYLOAD', res.error);
          patch.cwd = res.value || null;
        }
        fieldCount += 1;
      }

      if (rawPatch.precheck !== undefined) {
        if (rawPatch.precheck === null || rawPatch.precheck === '') {
          patch.precheck = null;
        } else {
          const res = parseBoundedText(rawPatch.precheck, 'precheck', MAX_COMMAND_LEN, true);
          if (!res.ok) return fail('INVALID_PAYLOAD', res.error);
          patch.precheck = res.value || null;
        }
        fieldCount += 1;
      }

      if (rawPatch.precheckTimeout !== undefined) {
        if (rawPatch.precheckTimeout === null) {
          patch.precheckTimeout = null;
        } else {
          const res = parsePositiveSeconds(rawPatch.precheckTimeout, 'precheckTimeout');
          if (!res.ok) return fail('INVALID_PAYLOAD', res.error);
          patch.precheckTimeout = res.value;
        }
        fieldCount += 1;
      }

      if (rawPatch.timeout !== undefined) {
        const res = parsePositiveSeconds(rawPatch.timeout, 'timeout');
        if (!res.ok) return fail('INVALID_PAYLOAD', res.error);
        patch.timeout = res.value;
        fieldCount += 1;
      }

      if (rawPatch.notAfter !== undefined) {
        if (rawPatch.notAfter === null || rawPatch.notAfter === '') {
          patch.notAfter = null;
        } else {
          const res = parseBoundedText(rawPatch.notAfter, 'notAfter', 120, false);
          if (!res.ok) return fail('INVALID_PAYLOAD', res.error);
          try {
            patch.notAfter = parseTimestampInput(res.value, 'notAfter').toISOString();
          } catch (err) {
            return fail('INVALID_PAYLOAD', err instanceof Error ? err.message : String(err));
          }
        }
        fieldCount += 1;
      }

      if (rawPatch.autoDisableOnSuccess !== undefined) {
        if (rawPatch.autoDisableOnSuccess === null) {
          patch.autoDisableOnSuccess = null;
        } else if (typeof rawPatch.autoDisableOnSuccess !== 'boolean') {
          return fail('INVALID_PAYLOAD', 'autoDisableOnSuccess must be a boolean or null');
        } else {
          patch.autoDisableOnSuccess = rawPatch.autoDisableOnSuccess;
        }
        fieldCount += 1;
      }

      if (rawPatch.retryPolicy !== undefined) {
        if (rawPatch.retryPolicy === null) {
          patch.retryPolicy = null;
        } else {
          try {
            patch.retryPolicy = normalizeRetryPolicy(rawPatch.retryPolicy);
          } catch (err) {
            return fail('INVALID_PAYLOAD', err instanceof Error ? err.message : String(err));
          }
        }
        fieldCount += 1;
      }

      if (rawPatch.nextRetryAt !== undefined) {
        if (rawPatch.nextRetryAt === null || rawPatch.nextRetryAt === '') {
          patch.nextRetryAt = null;
        } else {
          const res = parseBoundedText(rawPatch.nextRetryAt, 'nextRetryAt', 120, false);
          if (!res.ok) return fail('INVALID_PAYLOAD', res.error);
          try {
            patch.nextRetryAt = parseTimestampInput(res.value, 'nextRetryAt').toISOString();
          } catch (err) {
            return fail('INVALID_PAYLOAD', err instanceof Error ? err.message : String(err));
          }
        }
        fieldCount += 1;
      }

      if (rawPatch.retryCount !== undefined) {
        if (rawPatch.retryCount === null) {
          patch.retryCount = null;
        } else if (
          typeof rawPatch.retryCount !== 'number' ||
          !Number.isInteger(rawPatch.retryCount) ||
          rawPatch.retryCount < 0
        ) {
          return fail('INVALID_PAYLOAD', 'retryCount must be a non-negative integer or null');
        } else {
          patch.retryCount = rawPatch.retryCount;
        }
        fieldCount += 1;
      }

      if (rawPatch.enabled !== undefined) {
        if (typeof rawPatch.enabled !== 'boolean') {
          return fail('INVALID_PAYLOAD', 'enabled must be a boolean');
        }
        patch.enabled = rawPatch.enabled;
        fieldCount += 1;
      }

      if (fieldCount === 0) {
        return fail('INVALID_PAYLOAD', 'update.patch must specify at least one valid field');
      }

      try {
        const store = deps.getStore();
        const scheduler = deps.getScheduler();
        const now = nowFn();
        const updated = store.update(idRes.id, patch, now);
        scheduler.notifyStoreChanged();
        const lastRun = store.listRuns({ automationId: updated.id, limit: 1 })[0] ?? null;
        return {
          ok: true,
          automation: toListItem(updated, lastRun, scheduler.isAutomationInFlight(updated.id), now),
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes('not found')) return fail('NOT_FOUND', msg);
        return fail('INVALID_PAYLOAD', msg);
      }
    },

    remove(rawPayload?: unknown) {
      const idCandidate = isPlainObject(rawPayload) ? rawPayload.id : rawPayload;
      const idRes = parseId(idCandidate);
      if (!idRes.ok) return fail('INVALID_PAYLOAD', idRes.error);

      try {
        const store = deps.getStore();
        const removed = store.remove(idRes.id);
        if (!removed) return fail('NOT_FOUND', `Automation "${idRes.id}" not found`);
        deps.getScheduler().notifyStoreChanged();
        return { ok: true, removed: true, id: idRes.id };
      } catch (err) {
        return fail('INTERNAL_ERROR', err instanceof Error ? err.message : String(err));
      }
    },

    setEnabled(rawPayload?: unknown) {
      if (!isPlainObject(rawPayload)) {
        return fail('INVALID_PAYLOAD', 'setEnabled payload must be an object');
      }
      const idRes = parseId(rawPayload.id);
      if (!idRes.ok) return fail('INVALID_PAYLOAD', idRes.error);
      if (typeof rawPayload.enabled !== 'boolean') {
        return fail('INVALID_PAYLOAD', 'enabled must be a boolean');
      }

      try {
        const store = deps.getStore();
        const scheduler = deps.getScheduler();
        const now = nowFn();
        const updated = store.update(idRes.id, { enabled: rawPayload.enabled }, now);
        scheduler.notifyStoreChanged();
        const lastRun = store.listRuns({ automationId: updated.id, limit: 1 })[0] ?? null;
        return {
          ok: true,
          automation: toListItem(updated, lastRun, scheduler.isAutomationInFlight(updated.id), now),
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes('not found')) return fail('NOT_FOUND', msg);
        if (msg.includes('Cannot enable') || msg.includes('Invalid ')) return fail('INVALID_PAYLOAD', msg);
        return fail('INTERNAL_ERROR', msg);
      }
    },

    async runNow(rawPayload?: unknown) {
      let idCandidate: unknown;
      let withPrecheck = false;
      if (isPlainObject(rawPayload)) {
        idCandidate = rawPayload.id;
        if (rawPayload.withPrecheck !== undefined) {
          if (typeof rawPayload.withPrecheck !== 'boolean') {
            return fail('INVALID_PAYLOAD', 'withPrecheck must be a boolean');
          }
          withPrecheck = rawPayload.withPrecheck;
        }
      } else {
        idCandidate = rawPayload;
      }

      const idRes = parseId(idCandidate);
      if (!idRes.ok) return fail('INVALID_PAYLOAD', idRes.error);

      try {
        const scheduler = deps.getScheduler();
        const run = await scheduler.runNow(idRes.id, { skipPrecheck: !withPrecheck });
        return { ok: true, run };
      } catch (err) {
        if (err instanceof AutomationAlreadyRunningError) {
          return fail('ALREADY_RUNNING', err.message);
        }
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes('not found')) return fail('NOT_FOUND', msg);
        return fail('INTERNAL_ERROR', msg);
      }
    },

    runs(rawQuery?: unknown) {
      let automationId: string | undefined;
      let status: AutomationRunStatus | undefined;
      let limit = DEFAULT_RUNS_LIMIT;

      if (rawQuery !== undefined && rawQuery !== null) {
        if (!isPlainObject(rawQuery)) {
          return fail('INVALID_PAYLOAD', 'runs query must be an object');
        }
        if (rawQuery.automationId !== undefined && rawQuery.automationId !== '') {
          const idRes = parseId(rawQuery.automationId);
          if (!idRes.ok) return fail('INVALID_PAYLOAD', `automationId: ${idRes.error}`);
          automationId = idRes.id;
        }
        if (rawQuery.status !== undefined && rawQuery.status !== '') {
          if (typeof rawQuery.status !== 'string' || !VALID_RUN_STATUSES.has(rawQuery.status as AutomationRunStatus)) {
            return fail('INVALID_PAYLOAD', 'status must be one of ok | failed | skipped_precheck | timeout | missed | queued');
          }
          status = rawQuery.status as AutomationRunStatus;
        }
        if (rawQuery.limit !== undefined) {
          if (
            typeof rawQuery.limit !== 'number' ||
            !Number.isInteger(rawQuery.limit) ||
            rawQuery.limit < 1 ||
            rawQuery.limit > MAX_RUNS_LIMIT
          ) {
            return fail('INVALID_PAYLOAD', `limit must be an integer between 1 and ${MAX_RUNS_LIMIT}`);
          }
          limit = rawQuery.limit;
        }
      }

      try {
        const store = deps.getStore();
        const runs = store.listRuns({ automationId, status, limit });
        return { ok: true, runs };
      } catch (err) {
        return fail('INTERNAL_ERROR', err instanceof Error ? err.message : String(err));
      }
    },
  };
}

const AUTOMATION_SURFACES = ['sidebar', 'terminalPopout'] as const;

export function createAutomationIpcRoutes(
  deps: AutomationIpcDeps = {
    getStore: getAutomationStore,
    getScheduler: () => getAutomationScheduler(),
  },
): readonly IpcRoute[] {
  const handlers = createAutomationIpcHandlers(deps);
  return [
    {
      channel: AUTOMATION_CHANNELS.LIST,
      surface: AUTOMATION_SURFACES,
      kind: 'handle',
      run: (_target, _event, args) => handlers.list(args[0]),
    },
    {
      channel: AUTOMATION_CHANNELS.GET,
      surface: AUTOMATION_SURFACES,
      kind: 'handle',
      run: (_target, _event, args) => handlers.get(args[0]),
    },
    {
      channel: AUTOMATION_CHANNELS.CREATE,
      surface: AUTOMATION_SURFACES,
      kind: 'handle',
      run: (_target, _event, args) => handlers.create(args[0]),
    },
    {
      channel: AUTOMATION_CHANNELS.UPDATE,
      surface: AUTOMATION_SURFACES,
      kind: 'handle',
      run: (_target, _event, args) => handlers.update(args[0]),
    },
    {
      channel: AUTOMATION_CHANNELS.REMOVE,
      surface: AUTOMATION_SURFACES,
      kind: 'handle',
      run: (_target, _event, args) => handlers.remove(args[0]),
    },
    {
      channel: AUTOMATION_CHANNELS.SET_ENABLED,
      surface: AUTOMATION_SURFACES,
      kind: 'handle',
      run: (_target, _event, args) => handlers.setEnabled(args[0]),
    },
    {
      channel: AUTOMATION_CHANNELS.RUN_NOW,
      surface: AUTOMATION_SURFACES,
      kind: 'handle',
      run: (_target, _event, args) => handlers.runNow(args[0]),
    },
    {
      channel: AUTOMATION_CHANNELS.RUNS,
      surface: AUTOMATION_SURFACES,
      kind: 'handle',
      run: (_target, _event, args) => handlers.runs(args[0]),
    },
  ];
}

export const AUTOMATION_IPC_ROUTES: readonly IpcRoute[] = createAutomationIpcRoutes();
