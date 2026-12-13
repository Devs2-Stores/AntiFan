/**
 * Read-only MCP capabilities for Local Automation Runner:
 * - `anti.automation.list`: list configured automations with nextRunAt, lastRun summary, and running state.
 * - `anti.automation.runs`: list recent automation execution records (including stdout/stderr tails).
 */

import { CapabilityError } from '../../shared/control-plane-contracts';
import { resolveEffectiveAgentTurnModel } from '../automation/runner';
import { getEffectiveNextRunTime } from '../automation/schedule';
import { DEFAULT_MISSED_GRACE_MS } from '../automation/scheduler';
import { getAutomationScheduler, getAutomationStore } from '../automation/service';
import type { AutomationStore } from '../automation/store';
import type { AutomationRunStatus } from '../automation/types';
import type { CapabilityCatalogue } from './capability-catalogue';
import { readSpawnQueueSnapshot } from '../spawn/spawn-queue';

const VALID_RUN_STATUSES: ReadonlySet<AutomationRunStatus> = new Set([
  'ok',
  'failed',
  'skipped_precheck',
  'timeout',
  'missed',
  'queued',
]);

const READ_ONLY_AUTOMATION_POLICY = {
  effect: 'read' as const,
  risk: 'read' as const,
  requiresBrowserTarget: false,
  schedulerLane: 'short-passive' as const,
  duplicateMode: 'in-process-join' as const,
  recordedVisibility: 'tenant-scoped' as const,
  receiptReadPermission: 'read' as const,
  timeoutMs: 10_000,
  retentionPolicy: 'ephemeral' as const,
  ownerCancellationBehavior: 'abort-immediate' as const,
  subscriberDisconnectBehavior: 'abort-when-unobserved' as const,
  cancellationAckTimeoutMs: 5_000,
  policyVersion: 1,
};

export interface AutomationCapabilityDeps {
  getStore?: () => AutomationStore;
  getRunningIds?: () => ReadonlySet<string>;
  now?: () => Date;
}

export function registerAutomationCapabilities(
  catalogue: CapabilityCatalogue,
  deps: AutomationCapabilityDeps = {},
): void {
  const resolveStore = (): AutomationStore => (deps.getStore ? deps.getStore() : getAutomationStore());
  const resolveRunningIds = (): ReadonlySet<string> =>
    deps.getRunningIds ? deps.getRunningIds() : getAutomationScheduler().getInFlightIds();
  const resolveNow = (): Date => (deps.now ? deps.now() : new Date());

  catalogue.register({
    name: 'anti.automation.list',
    description: 'Read-only list of configured local automations with next run time, last status, and running state.',
    risk: 'read',
    policy: READ_ONLY_AUTOMATION_POLICY,
    inputSchema: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean', description: 'Filter by enabled state' },
      },
    },
    execute: (params: { enabled?: boolean } = {}) => {
      if (params.enabled !== undefined && typeof params.enabled !== 'boolean') {
        throw new CapabilityError('INVALID_ARGUMENT', 'enabled must be a boolean');
      }
      const store = resolveStore();
      const runningIds = resolveRunningIds();
      const now = resolveNow();
      const latestRuns = store.getLatestRunsByAutomation();
      const queuedByAutoId = new Map<string, { ticketId: string; position: number; reasons: string[] }>();
      try {
        const snap = readSpawnQueueSnapshot({ source: 'automation', now: () => now.getTime() });
        for (const t of snap.pending) {
          const aid = typeof t.payload?.automationId === 'string' ? t.payload.automationId : '';
          if (aid && !queuedByAutoId.has(aid)) {
            queuedByAutoId.set(aid, { ticketId: t.ticketId, position: t.position ?? 1, reasons: t.reasons });
          }
        }
      } catch {
        // Queue snapshot is best-effort for read-only listing
      }

      const automations = store
        .list()
        .filter((a) => (params.enabled === undefined ? true : a.enabled === params.enabled))
        .map((a) => {
          let nextRunAt: string | null = null;
          if (a.enabled) {
            try {
              const next = getEffectiveNextRunTime(a, now, DEFAULT_MISSED_GRACE_MS);
              nextRunAt = next ? next.toISOString() : null;
            } catch {
              nextRunAt = null;
            }
          }
          const last = latestRuns.get(a.id) ?? null;
          const queuedInfo = queuedByAutoId.get(a.id) ?? null;
          const effectiveAgentModel =
            (a.actionKind ?? 'shell') === 'agent-turn' && a.agentTurn
              ? resolveEffectiveAgentTurnModel(a.agentTurn).model
              : undefined;
          return {
            ...a,
            nextRunAt,
            lastRunAt: last ? last.startedAt : null,
            lastStatus: last ? last.status : null,
            lastOutcomeCode: last?.outcomeCode ?? null,
            lastDurationMs: last ? last.durationMs : null,
            running: runningIds.has(a.id),
            ...(effectiveAgentModel ? { effectiveAgentModel } : {}),
            ...(queuedInfo ? { queued: true, queuedTicket: queuedInfo } : {}),
          };
        });

      return {
        count: automations.length,
        automations,
      };
    },
  });

  catalogue.register({
    name: 'anti.automation.runs',
    description: 'Read-only history of local automation runs with status, duration, exit code, and stdout/stderr tails.',
    risk: 'read',
    policy: READ_ONLY_AUTOMATION_POLICY,
    inputSchema: {
      type: 'object',
      properties: {
        automationId: { type: 'string', description: 'Filter by automation id' },
        status: {
          type: 'string',
          enum: ['ok', 'failed', 'skipped_precheck', 'timeout', 'missed', 'queued'],
          description: 'Filter by run status',
        },
        limit: { type: 'number', description: 'Max records (1-200, default 20)' },
      },
    },
    execute: (params: { automationId?: string; status?: string; limit?: number } = {}) => {
      if (params.automationId !== undefined && typeof params.automationId !== 'string') {
        throw new CapabilityError('INVALID_ARGUMENT', 'automationId must be a string');
      }
      if (params.status !== undefined) {
        if (typeof params.status !== 'string' || !VALID_RUN_STATUSES.has(params.status as AutomationRunStatus)) {
          throw new CapabilityError(
            'INVALID_ARGUMENT',
            'status must be one of ok | failed | skipped_precheck | timeout | missed | queued',
          );
        }
      }
      let limit = 20;
      if (params.limit !== undefined) {
        if (typeof params.limit !== 'number' || !Number.isInteger(params.limit) || params.limit < 1 || params.limit > 200) {
          throw new CapabilityError('INVALID_ARGUMENT', 'limit must be an integer between 1 and 200');
        }
        limit = params.limit;
      }

      const store = resolveStore();
      const runs = store.listRuns({
        automationId: params.automationId?.trim() || undefined,
        status: params.status as AutomationRunStatus | undefined,
        limit,
      });

      return {
        count: runs.length,
        runs,
      };
    },
  });
}
