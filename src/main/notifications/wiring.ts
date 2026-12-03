import type { RunCardLifecycle, RunCardState } from '../../shared/contracts';
import type { AutomationRunRecord } from '../automation/types';
import type { LeaderJobRow, LeaderJobsBoard } from '../leader/leader-jobs-board';
import type {
  DesktopNotificationDispatchResult,
  DesktopNotificationTarget,
  DesktopNotifier,
} from './desktop-notifier';

export interface NotificationSessionMeta {
  name?: string;
  projectId?: string;
  projectName?: string;
  tabId?: string;
  isWorker?: boolean;
}

export interface NotificationEventBridgeOptions {
  notifier: DesktopNotifier;
  resolveSessionMeta?: (terminalSessionId: string) => NotificationSessionMeta | undefined;
  resolveAutomationName?: (automationId: string) => string | undefined;
}

interface PreviousRunSnapshot {
  state: RunCardLifecycle;
  runSeq: number;
  stale: boolean;
}

interface PreviousJobSnapshot {
  needsMe: boolean;
  reportStatus: string | null;
  round: number | null;
  state: string;
}

/**
 * Stateful edge-detector that translates RunCard changes, Leader Jobs Board deltas,
 * Automation run completions, and RAM-gate queue events into single-shot DesktopNotifier calls.
 *
 * The first snapshot of RunCards / LeaderJobsBoard seeds the baseline without firing stale
 * notifications for events that were already waiting before the app launched.
 */
export class NotificationEventBridge {
  private readonly notifier: DesktopNotifier;
  private readonly resolveSessionMeta?: (terminalSessionId: string) => NotificationSessionMeta | undefined;
  private readonly resolveAutomationName?: (automationId: string) => string | undefined;

  private runCardsSeeded = false;
  private readonly prevRunCards = new Map<string, PreviousRunSnapshot>();

  private leaderBoardSeeded = false;
  private readonly prevJobs = new Map<string, PreviousJobSnapshot>();

  constructor(options: NotificationEventBridgeOptions) {
    this.notifier = options.notifier;
    this.resolveSessionMeta = options.resolveSessionMeta;
    this.resolveAutomationName = options.resolveAutomationName;
  }

  public handleRunCards(cards: readonly RunCardState[]): DesktopNotificationDispatchResult[] {
    const results: DesktopNotificationDispatchResult[] = [];
    const list = Array.isArray(cards) ? cards : [];

    if (!this.runCardsSeeded) {
      this.runCardsSeeded = true;
      for (const card of list) {
        this.prevRunCards.set(card.terminalSessionId, {
          state: card.state,
          runSeq: card.runSeq,
          stale: card.stale,
        });
      }
      return results;
    }

    const seen = new Set<string>();
    for (const card of list) {
      const id = card.terminalSessionId;
      seen.add(id);
      const prev = this.prevRunCards.get(id);
      const meta = this.resolveSessionMeta?.(id);
      const label = notificationLabel(meta, id);
      const target: DesktopNotificationTarget = {
        kind: 'terminal',
        terminalSessionId: id,
        ...(meta?.projectId ? { projectId: meta.projectId } : {}),
        ...(meta?.tabId ? { tabId: meta.tabId } : {}),
      };

      // 1. Newly entered waiting_user (either first time seen after boot or transitioned from another state / newer runSeq).
      const enteredWaitingUser =
        card.state === 'waiting_user' &&
        !card.stale &&
        (!prev || prev.state !== 'waiting_user' || card.runSeq > prev.runSeq);

      if (enteredWaitingUser) {
        const detail = card.promptHead
          ? `Đang chờ bạn trả lời: ${card.promptHead}`
          : card.lastTool
            ? `Đang chờ xác nhận ở bước ${card.lastTool}.`
            : 'Worker đang chờ bạn phản hồi.';
        results.push(
          this.notifier.notifyNeedsInput({
            sourceId: `run:${id}`,
            label,
            detail,
            target,
          }),
        );
      }

      // 2. Active run finished: running -> idle | ended (non-stale, real runSeq > 0).
      const finishedRun =
        prev !== undefined &&
        prev.state === 'running' &&
        !prev.stale &&
        (card.state === 'idle' || card.state === 'ended') &&
        !card.stale &&
        card.runSeq > 0;

      if (finishedRun) {
        const detail = card.promptHead
          ? `Đã hoàn tất lượt chạy: ${card.promptHead}`
          : 'Worker đã hoàn tất lượt chạy.';
        results.push(
          this.notifier.notifyWorkerDone({
            sourceId: `run:${id}`,
            label,
            detail,
            target,
          }),
        );
      }

      this.prevRunCards.set(id, {
        state: card.state,
        runSeq: card.runSeq,
        stale: card.stale,
      });
    }

    for (const oldId of [...this.prevRunCards.keys()]) {
      if (!seen.has(oldId)) this.prevRunCards.delete(oldId);
    }

    return results;
  }

  public handleLeaderJobsBoard(board: LeaderJobsBoard): DesktopNotificationDispatchResult[] {
    const results: DesktopNotificationDispatchResult[] = [];
    const rows: Array<{ leaderId: string; row: LeaderJobRow }> = [];
    for (const [leaderId, list] of Object.entries(board || {})) {
      if (!Array.isArray(list)) continue;
      for (const row of list) {
        if (row && typeof row.job === 'string') {
          rows.push({ leaderId, row });
        }
      }
    }

    if (!this.leaderBoardSeeded) {
      this.leaderBoardSeeded = true;
      for (const { leaderId, row } of rows) {
        this.prevJobs.set(jobKey(leaderId, row), snapshotJob(row));
      }
      return results;
    }

    const seen = new Set<string>();
    for (const { leaderId, row } of rows) {
      const key = jobKey(leaderId, row);
      seen.add(key);
      const prev = this.prevJobs.get(key);
      const curr = snapshotJob(row);
      const terminalSessionId = (typeof row.worker === 'string' && row.worker.trim()) || leaderId;
      const meta = this.resolveSessionMeta?.(terminalSessionId);
      const prefix = meta?.projectName ? `${meta.projectName} · ` : '';
      const target: DesktopNotificationTarget = {
        kind: 'terminal',
        terminalSessionId,
        jobName: row.job,
        ...(meta?.projectId ? { projectId: meta.projectId } : {}),
        ...(meta?.tabId ? { tabId: meta.tabId } : {}),
      };

      const isNeedsInputStatus = curr.reportStatus === 'NEEDS_INPUT';
      const becameNeedsMe =
        (curr.needsMe || isNeedsInputStatus) &&
        (!prev || (!prev.needsMe && prev.reportStatus !== 'NEEDS_INPUT') || curr.round !== prev.round);

      if (becameNeedsMe) {
        const detail = row.blocking
          ? `${row.job}: ${row.blocking}`
          : isNeedsInputStatus
            ? `${row.job} báo NEEDS_INPUT, cần bạn xử lý.`
            : `${row.job} đang cần bạn kiểm tra.`;
        results.push(
          this.notifier.notifyNeedsInput({
            sourceId: `job:${row.job}`,
            label: `${prefix}${row.job}`,
            detail,
            target,
          }),
        );
      } else {
        const becameDone =
          curr.reportStatus === 'DONE' &&
          (!prev || prev.reportStatus !== 'DONE' || curr.round !== prev.round);
        if (becameDone) {
          results.push(
            this.notifier.notifyWorkerDone({
              sourceId: `job:${row.job}`,
              label: `${prefix}${row.job}`,
              detail: `${row.job}${curr.round ? ` (vòng ${curr.round})` : ''} đã báo DONE.`,
              target,
            }),
          );
        }
      }

      this.prevJobs.set(key, curr);
    }

    for (const oldKey of [...this.prevJobs.keys()]) {
      if (!seen.has(oldKey)) this.prevJobs.delete(oldKey);
    }

    return results;
  }

  public handleAutomationRun(record: AutomationRunRecord): DesktopNotificationDispatchResult | null {
    if (record.status !== 'failed' && record.status !== 'timeout') {
      return null;
    }
    const name = this.resolveAutomationName?.(record.automationId) || record.automationId;
    return this.notifier.notifyAutomationFailed({
      automationId: record.automationId,
      name,
      status: record.status,
      error: record.error || record.stderrTail || undefined,
      target: {
        kind: 'automations',
        automationId: record.automationId,
      },
    });
  }

  public handleRamGateQueued(params: {
    sourceId: string;
    label?: string;
    reason?: string;
    queuedCount?: number;
    availableMb?: number;
    target?: DesktopNotificationTarget;
  }): DesktopNotificationDispatchResult {
    return this.notifier.notifyRamGateQueued(params);
  }
}

function notificationLabel(meta: NotificationSessionMeta | undefined, id: string): string {
  const name = meta?.name || id;
  return meta?.projectName ? `${meta.projectName} · ${name}` : name;
}

function jobKey(leaderId: string, row: LeaderJobRow): string {
  return `${leaderId}::${row.job}`;
}

function snapshotJob(row: LeaderJobRow): PreviousJobSnapshot {
  return {
    needsMe: row.needsMe === true,
    reportStatus: typeof row.reportStatus === 'string' ? row.reportStatus.toUpperCase() : null,
    round: typeof row.round === 'number' ? row.round : null,
    state: row.state,
  };
}
