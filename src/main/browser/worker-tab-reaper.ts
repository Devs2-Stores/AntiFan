/**
 * Pure policy for deciding which browser tabs belong to a closing worker terminal
 * and may be closed automatically when that terminal ends.
 *
 * No Electron or host I/O lives here so every ownership and protection rule can be
 * tested deterministically in isolation.
 */
import type { AntiFanTab } from '../../shared/contracts';

export type WorkerTabKeepReason =
  | 'not-created-by-terminal'
  | 'user-attached'
  | 'user-pinned'
  | 'active-tab'
  | 'user-shared'
  | 'owned-by-other-terminal'
  | 'reserved-for-close';

export type WorkerTabCloseDecision =
  | { close: true }
  | { close: false; reason: WorkerTabKeepReason };

export interface WorkerTabCloseCandidate {
  id: string;
  state: AntiFanTab;
  /** Terminal session that minted this tab (or whose minted tab spawned this popup). */
  createdByTerminalId?: string;
  /** Lineage source from terminalAgentAffinity for the closing terminal, if still present. */
  lineageSource?: 'agent_spawned' | 'native_window_open' | 'user_attached';
  /** True when a `native_window_open` tab's parent/opener was itself created by the closing terminal. */
  lineageParentCreatedByTerminal?: boolean;
  /** Explicit user pin override (in addition to `state.pinned`). */
  userPinned?: boolean;
}

export interface WorkerTabReapContext {
  closingTerminalId: string;
  activeTabId: string;
  affiliatedTabIds?: ReadonlySet<string>;
  heldByOtherSessionTabIds?: ReadonlySet<string>;
  sharedByUserTabIds?: ReadonlySet<string>;
  reservedForCloseTabIds?: ReadonlySet<string>;
}

/**
 * Decides whether `candidate` should be closed when `ctx.closingTerminalId` closes.
 *
 * Only tabs actually created by the closing terminal (tracked via `createdByTerminalId` or
 * live `agent_spawned` / terminal-parented `native_window_open` lineage) can ever close;
 * user-opened tabs attached manually or selected via `terminalSessionId` stay open, and
 * user-pinned, visible active, user-shared, cross-terminal, or close-reserved tabs are preserved.
 */
export function shouldCloseTabOnTerminalClose(
  candidate: WorkerTabCloseCandidate,
  ctx: WorkerTabReapContext
): WorkerTabCloseDecision {
  const createdByClosing = Boolean(
    ctx.closingTerminalId && candidate.createdByTerminalId === ctx.closingTerminalId
  );
  const inClosingAffinity = Boolean(ctx.affiliatedTabIds?.has(candidate.id));
  const spawnedByAffinity = inClosingAffinity && (
    candidate.lineageSource === 'agent_spawned'
    || (candidate.lineageSource === 'native_window_open' && candidate.lineageParentCreatedByTerminal === true)
  );

  if (!createdByClosing && !spawnedByAffinity) {
    if (inClosingAffinity && candidate.lineageSource === 'user_attached') {
      return { close: false, reason: 'user-attached' };
    }
    return { close: false, reason: 'not-created-by-terminal' };
  }

  if (candidate.state.pinned === true || candidate.userPinned === true) {
    return { close: false, reason: 'user-pinned' };
  }
  if (candidate.state.ephemeral !== true && candidate.id === ctx.activeTabId) {
    return { close: false, reason: 'active-tab' };
  }
  if (ctx.sharedByUserTabIds?.has(candidate.id)) {
    return { close: false, reason: 'user-shared' };
  }
  if (ctx.heldByOtherSessionTabIds?.has(candidate.id)) {
    return { close: false, reason: 'owned-by-other-terminal' };
  }
  if (ctx.reservedForCloseTabIds?.has(candidate.id)) {
    return { close: false, reason: 'reserved-for-close' };
  }

  return { close: true };
}

/**
 * Plans which tabs to close and which to keep when `ctx.closingTerminalId` closes.
 *
 * Popups and ephemeral agent-plane tabs are ordered ahead of remaining tabs so popups
 * close before their openers without triggering spurious opener re-activations.
 */
export function planWorkerTabClose(
  candidates: readonly WorkerTabCloseCandidate[],
  ctx: WorkerTabReapContext
): { closeIds: string[]; kept: Array<{ id: string; reason: WorkerTabKeepReason }> } {
  const popupOrEphemeral: string[] = [];
  const remaining: string[] = [];
  const kept: Array<{ id: string; reason: WorkerTabKeepReason }> = [];

  for (const candidate of candidates) {
    const decision = shouldCloseTabOnTerminalClose(candidate, ctx);
    if (!decision.close) {
      kept.push({ id: candidate.id, reason: decision.reason });
      continue;
    }
    if (Boolean(candidate.state.popupOf) || candidate.state.ephemeral === true) {
      popupOrEphemeral.push(candidate.id);
    } else {
      remaining.push(candidate.id);
    }
  }

  return {
    closeIds: [...popupOrEphemeral, ...remaining],
    kept,
  };
}
