import type { TerminalRunSnapshot } from '../../shared/contracts';
import { CapabilityError } from '../../shared/control-plane-contracts';

export interface LeaderPlacementRequest {
  cwd: string;
  name?: string;
  leaderOwnerKey?: string;
}

export type LeaderPlacementResult =
  | { ok: true; sessionId: string; ownerKey?: string; capsuleId?: string; minted?: { capsuleId: string } }
  | { ok: false; reason: string; message: string };

export interface LeaderPlacementPort {
  placeTerminal(request: LeaderPlacementRequest): Promise<LeaderPlacementResult>;
}

export interface LeaderMintedProjectRemoval {
  status: 'REMOVED' | 'REMOVED_CAPSULE' | 'NO_PROJECT' | 'REFUSED' | 'FAILED';
  reason?: string;
  projectId?: string;
  capsuleId?: string;
  liveSessions?: number;
}

export type LeaderMintedCapsuleRemoval =
  | { status: 'REMOVED_CAPSULE'; capsuleId: string }
  | { status: 'REFUSED' | 'FAILED'; reason: string; capsuleId: string }
  | { status: 'NOT_ORPHAN' };

export type LeaderMintOwner = 'caller' | 'other' | 'unknown';

export interface LeaderProjectRemovalPort {
  removeMintedProject(request: { capsuleId: string; mintedProjectId?: string }): Promise<LeaderMintedProjectRemoval>;
  removeMintedCapsule(request: { capsuleId: string; mintedBy: LeaderMintOwner }): Promise<LeaderMintedCapsuleRemoval>;
}

export interface TerminalRunSnapshotOptions {
  isProcessAlive?: (pid: number) => boolean;
  clock?: () => number;
  staleMs?: number;
}

export interface RunSettledCriteria {
  minRunSeq?: number;
  afterEventAt?: number;
}

export interface StaleHook {
  id: string;
  state: 'MISSING' | 'INSTALLED_CHANGED' | 'SOURCE_CHANGED' | 'SOURCES_UNREADABLE' | 'NOT_INSTALLED';
  detail: string;
}

export function getLeaderPlacementPort(): LeaderPlacementPort | undefined {
  return undefined;
}

export function getLeaderProjectRemovalPort(): LeaderProjectRemovalPort | undefined {
  return undefined;
}

export function isUnderLeaderScratchRoot(_folder: string): boolean {
  return false;
}

export function leaderPushApprovalsDir(): string {
  return '';
}

export function clearRunFilesOf(_terminalId: string): void {}

export function leaderRunSnapshot(
  _terminalId: string,
  _options?: TerminalRunSnapshotOptions,
): TerminalRunSnapshot | undefined {
  return undefined;
}

export async function waitForRunSettled(
  terminalId: string,
  options: RunSettledCriteria & { timeoutMs: number; signal?: AbortSignal; pollMs?: number },
): Promise<TerminalRunSnapshot> {
  throw new CapabilityError(
    'WAIT_TIMEOUT',
    `Terminal "${terminalId}" did not reach run-idle within ${options.timeoutMs}ms`,
    { sessionId: terminalId },
  );
}

export async function waitForAnyRunSettled(
  terminalIds: readonly string[],
  options: RunSettledCriteria & { timeoutMs: number; signal?: AbortSignal; pollMs?: number },
): Promise<{ sessionId: string; run: TerminalRunSnapshot }> {
  throw new CapabilityError(
    'WAIT_TIMEOUT',
    `None of ${terminalIds.length} terminals reached run-idle within ${options.timeoutMs}ms`,
    { sessionIds: [...terminalIds], runs: {} },
  );
}

export function installedRunStateHookSha256(): string | undefined {
  return undefined;
}

export function leaderHookStatus(
  _terminalId: string,
  _installed: string | undefined,
): { hookSha256?: string; hookOutdated?: boolean } {
  return {};
}

export function installedHooksStale(): StaleHook[] {
  return [];
}
