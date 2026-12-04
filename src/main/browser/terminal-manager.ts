import { EventEmitter } from 'node:events';
import * as path from 'node:path';
import type {
  TerminalAckPayload,
  TerminalDeltaResult,
  TerminalRoleMeta,
  TerminalSleepResult,
  TerminalSyncViewResult,
} from '../../shared/contracts';
import type { TerminalWaitInput, TerminalWaitResult } from '../../shared/control-plane-contracts';

export type SpaceTerminalRole = 'agent' | 'sync' | 'shell';
export type TerminalIdlePolicy = 'never' | 'manual';

export interface SessionSummary {
  id: string;
  name: string;
  cwd: string;
  active: boolean;
  buffer: string;
  snapshotThroughSeq?: number;
  splitOf?: string;
  splitSessionIds?: string[];
  bufferLength: number;
  sessionGeneration: number;
  state?: 'running' | 'exited' | 'closed' | 'sleeping';
  exitCode?: number;
  exitedAt?: number;
  closedAt?: number;
  category?: string;
  role?: SpaceTerminalRole;
  idlePolicy?: TerminalIdlePolicy;
  spaceTerminalId?: string;
  shellPid?: number;
  sleptAt?: number;
  cols?: number;
  rows?: number;
  altScreen?: boolean;
  capsuleId?: string;
  ownerKey?: string;
  folderKey?: string;
  folderLabel?: string;
  folderPath?: string;
  displayLabel?: string;
  agentHeld?: boolean;
}

export interface TerminalManagerStats {
  sessionCount: number;
  runningPtyCount: number;
  transcriptBytes: number;
  dataSubscriptionCount: number;
  exitSubscriptionCount: number;
}

export interface TerminalSessionDiagnostics {
  sessionId: string;
  generation: number;
  lastSeq: number;
  bufferBytes: number;
  state: 'running' | 'exited' | 'closed' | 'sleeping';
  splitOf?: string;
  altScreen: boolean;
  capsuleId?: string;
  ownerKey?: string;
}

export interface TerminalSubscriberState {
  rendererInstanceId: string;
  sessionId: string;
  generation: number;
  lastAckedSeq: number;
  role: 'DOCK' | 'POPOUT';
  lastHeartbeatAt: number;
}

export interface TerminalDiagnosticsReport {
  timestamp: number;
  sessionCount: number;
  activeSessionId: string;
  sessions: TerminalSessionDiagnostics[];
  subscribers?: TerminalSubscriberState[];
}

export interface TerminalSessionStateProjection {
  activeSessionId: string;
  sessions: SessionSummary[];
  splitSessionIds?: string[];
  snapshot: string;
  snapshotThroughSeq: number;
}

export const DEFAULT_TERMINAL_CAPSULE_ID = 'default';

export function agentTerminalOwnerKey(tabId?: string): string {
  return tabId ? `agent:${tabId}` : 'agent:unbound';
}

export function workspaceTerminalProvenance(ownerKey: string, workspacePath: string): string {
  return `workspace:${ownerKey}:${path.normalize(workspacePath)}`;
}

export function selectAnnotationTargets(sessions: SessionSummary[]): SessionSummary[] {
  return sessions.filter((s) => s.state === 'running' && !s.splitOf);
}

export function selectAnnotationPickerRows(sessions: SessionSummary[]): SessionSummary[] {
  return sessions.filter((s) => !s.splitOf);
}

export class TerminalManager extends EventEmitter {
  private static instance: TerminalManager | undefined;

  public static getInstance(): TerminalManager {
    return (this.instance ??= new TerminalManager());
  }

  public static setInstance(inst?: TerminalManager | unknown): void {
    this.instance = inst as TerminalManager | undefined;
  }

  public persistSync(): void {}

  public setCwd(_cwd: string): void {}

  public setBridgeEndpoint(_endpoint: { port: number; host: string; pid: number } | null): void {}

  public getCurrentCwd(): string {
    return '';
  }

  public getDefaultCwd(): string {
    return '';
  }

  public setCapsule(_capsuleId: string, _cwd?: string, _targetSessionId?: string): string {
    return '';
  }

  public transferSessionOwner(_sessionId: string, _ownerKey: string, _capsuleId?: string): boolean {
    return false;
  }

  public startTerminal(_cwd?: string, _capsuleId?: string, _ownerKey?: string): boolean {
    return false;
  }

  public write(_input: string): boolean {
    return false;
  }

  public writeTo(_id: string, _input: string): boolean {
    return false;
  }

  public getLastInputAt(_id: string): number | undefined {
    return undefined;
  }

  public resize(_cols: number, _rows: number): void {}

  public resizeTo(_id: string, _cols: number, _rows: number): void {}

  public async kill(): Promise<void> {}

  public async restart(_cwd?: string, _ownerKey?: string): Promise<void> {}

  public createSession(
    _cwd?: string,
    _capsuleId?: string,
    _ownerKey?: string,
    _meta?: TerminalRoleMeta,
  ): string {
    return '';
  }

  public createSplitSession(
    _parentId: string,
    _cwd?: string,
    _initialCols?: number,
    _initialRows?: number,
    _meta?: TerminalRoleMeta & { name?: unknown; ownerKey?: unknown },
  ): string {
    return '';
  }

  public async closeSplitSession(_parentIdOrSplitId: string): Promise<boolean> {
    return false;
  }

  public sleepSession(_id: string): TerminalSleepResult {
    return { ok: false, reason: 'NOT_RUNNING' };
  }

  public wakeSession(_id: string): boolean {
    return false;
  }

  public setCategory(_id: string, _category?: string): boolean {
    return false;
  }

  public setSessionRole(
    _id: string,
    _meta: { role?: unknown; idlePolicy?: unknown; spaceTerminalId?: unknown },
  ): boolean {
    return false;
  }

  public listSessions(_paged = true): SessionSummary[] {
    return [];
  }

  public getStats(): TerminalManagerStats {
    return {
      sessionCount: 0,
      runningPtyCount: 0,
      transcriptBytes: 0,
      dataSubscriptionCount: 0,
      exitSubscriptionCount: 0,
    };
  }

  public getFullBuffer(sessionId: string): { sessionId: string; buffer: string; snapshotThroughSeq: number } {
    return { sessionId, buffer: '', snapshotThroughSeq: 0 };
  }

  public getDiagnostics(): TerminalDiagnosticsReport {
    return {
      timestamp: Date.now(),
      sessionCount: 0,
      activeSessionId: '',
      sessions: [],
      subscribers: [],
    };
  }

  public recordSubscriberAck(_ack: TerminalAckPayload): void {}

  public pruneStaleSubscribers(_maxAgeMs = 30000): void {}

  public getSubscribers(_maxAgeMs = 30000): TerminalSubscriberState[] {
    return [];
  }

  public getTerminalDelta(_sessionId: string, _generation: number, _fromSeq: number): TerminalDeltaResult {
    return { status: 'SESSION_CLOSED', finalSeq: 0 };
  }

  public syncTerminalView(_query: {
    sessionId: string;
    knownGeneration: number;
    lastAppliedSeq: number;
  }): TerminalSyncViewResult {
    return { status: 'SESSION_CLOSED', finalSeq: 0 };
  }

  public captureBaselineSeq(sessionId: string): {
    sessionId: string;
    sessionGeneration: number;
    baselineSeq: number;
  } {
    return { sessionId, sessionGeneration: 0, baselineSeq: 0 };
  }

  public renameSession(_id: string, _name: string): boolean {
    return false;
  }

  public switchSession(_id: string): boolean {
    return false;
  }

  public reorderSessions(_orderIds: string[]): boolean {
    return false;
  }

  public async closeSession(_id: string): Promise<boolean> {
    return false;
  }

  public getActiveSessionId(): string {
    return '';
  }

  public getSession(_id: string, _opts?: { includeBuffer?: boolean }): SessionSummary | undefined {
    return undefined;
  }

  public findSessionForWorkspace(_workspacePath: string): string | undefined {
    return undefined;
  }

  public getSessionState(): TerminalSessionStateProjection {
    return {
      activeSessionId: '',
      sessions: [],
      snapshot: '',
      snapshotThroughSeq: 0,
    };
  }

  public sessionCapsuleId(_sessionId: string): string | undefined {
    return undefined;
  }

  public sessionOwnerKey(_sessionId: string): string | undefined {
    return undefined;
  }

  public async dispose(): Promise<void> {}

  public async waitTerminal(_input: TerminalWaitInput, _signal?: AbortSignal): Promise<TerminalWaitResult> {
    return { satisfied: false, sessionGeneration: 0, lastSeq: 0 };
  }
}
