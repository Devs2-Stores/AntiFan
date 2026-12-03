import type { RunCardLifecycle, RunCardState } from '../../shared/contracts';
import type { AutomationRunRecord } from '../automation/types';
import type { LeaderJobsBoard } from '../leader/leader-jobs-board';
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
  /** Clock seam for tests; compared with a run card's `lastEventAt`. */
  now?: () => number;
}

interface PreviousRunSnapshot {
  state: RunCardLifecycle;
  runSeq: number;
  /** When the card was last in a projection. */
  seenAt: number;
}

/**
 * How long a run card may be missing from the projection before it is forgotten. The run-state
 * service drops a card for a pass when its file is locked mid-rename; forgetting it at once would
 * make its return look like a new ask and toast the same question again.
 */
const RUN_CARD_FORGET_MS = 10 * 60_000;

/**
 * Stateful edge-detector that translates RunCard changes, Automation run failures, and
 * RAM-gate queue events into single-shot DesktopNotifier calls.
 *
 * Only what actually waits on the owner in a terminal (or a real failure) toasts:
 * - a run entering `waiting_user` (an interactive ask or approval prompt shown in that terminal);
 * - an automation run failing or timing out;
 * - a RAM-gate spawn queue alert.
 *
 * A normal turn end (`running -> idle | ended`), a killed/stale run, and Leader Jobs Board ledger
 * states (`verified`, `needsMe`, `needs_input`, `worker_dead`, `DONE`, `NEEDS_INPUT`) do NOT toast:
 * if a Leader actually prompts the owner for approval in its terminal, its own run card enters
 * `waiting_user` and toasts from `handleRunCards`. Nothing toasts for state already present at launch.
 */
export class NotificationEventBridge {
  private readonly notifier: DesktopNotifier;
  private readonly resolveSessionMeta?: (terminalSessionId: string) => NotificationSessionMeta | undefined;
  private readonly resolveAutomationName?: (automationId: string) => string | undefined;
  private readonly now: () => number;
  /** An ask older than this bridge belongs to a session restored at launch. */
  private readonly startedAt: number;

  private runCardsSeeded = false;
  private readonly prevRunCards = new Map<string, PreviousRunSnapshot>();

  constructor(options: NotificationEventBridgeOptions) {
    this.notifier = options.notifier;
    this.resolveSessionMeta = options.resolveSessionMeta;
    this.resolveAutomationName = options.resolveAutomationName;
    this.now = options.now ?? Date.now;
    this.startedAt = this.now();
  }

  public handleRunCards(cards: readonly RunCardState[]): DesktopNotificationDispatchResult[] {
    const results: DesktopNotificationDispatchResult[] = [];
    const list = Array.isArray(cards) ? cards : [];
    const now = this.now();
    // The first projection is the baseline: what already waited at launch is not news.
    const seeding = !this.runCardsSeeded;
    this.runCardsSeeded = true;

    const seen = new Set<string>();
    for (const card of list) {
      const id = card.terminalSessionId;
      seen.add(id);
      const prev = this.prevRunCards.get(id);
      this.prevRunCards.set(id, { state: card.state, runSeq: card.runSeq, seenAt: now });
      if (seeding) continue;

      if (this.enteredWaitingUser(card, prev)) {
        // `promptHead` is the owner's own prompt that started the run, not the question.
        const detail = card.promptHead
          ? `Agent đang hỏi, chờ bạn trả lời · việc: ${card.promptHead}`
          : card.lastTool
            ? `Đang chờ xác nhận ở bước ${card.lastTool}.`
            : 'Agent đang hỏi, chờ bạn trả lời.';
        results.push(this.notifyTerminal(id, detail));
      }
    }

    for (const [id, snapshot] of this.prevRunCards) {
      if (!seen.has(id) && now - snapshot.seenAt > RUN_CARD_FORGET_MS) this.prevRunCards.delete(id);
    }
    return results;
  }

  /**
   * Leader Jobs Board ledger rows never toast on their own: `needsMe`, `worker_dead`, `NEEDS_INPUT`,
   * `DONE` and even `verified` are ledger states without proof that an approval prompt is shown in
   * any terminal. When a Leader actually asks or prompts for approval in its terminal, that
   * terminal's run card enters `waiting_user` and `handleRunCards` notifies instead.
   */
  public handleLeaderJobsBoard(_board: LeaderJobsBoard): DesktopNotificationDispatchResult[] {
    return [];
  }

  /**
   * A run that started waiting on the owner (an ask or approval tool call) since the last
   * projection. A card seen for the first time counts only when its last event is newer than this
   * bridge: an older one is a session restored at launch.
   */
  private enteredWaitingUser(card: RunCardState, prev: PreviousRunSnapshot | undefined): boolean {
    if (card.state !== 'waiting_user' || card.stale) return false;
    if (prev) return prev.state !== 'waiting_user' || card.runSeq > prev.runSeq;
    return typeof card.lastEventAt === 'number' && card.lastEventAt >= this.startedAt;
  }

  /**
   * A "Cần bạn" toast whose click brings the owner to terminal `id`.
   */
  private notifyTerminal(id: string, detail: string): DesktopNotificationDispatchResult {
    const meta = this.resolveSessionMeta?.(id);
    return this.notifier.notifyNeedsInput({
      sourceId: `run:${id}`,
      label: notificationLabel(meta, id),
      detail,
      target: {
        kind: 'terminal',
        terminalSessionId: id,
        ...(meta?.projectId ? { projectId: meta.projectId } : {}),
        ...(meta?.tabId ? { tabId: meta.tabId } : {}),
      },
    });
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
