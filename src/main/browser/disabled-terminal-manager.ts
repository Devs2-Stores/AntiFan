import { EventEmitter } from 'node:events';
import {
  CapabilityError,
  type TerminalWaitInput,
  type TerminalWaitResult,
} from '../../shared/control-plane-contracts';
import type {
  TerminalAckPayload,
  TerminalDeltaResult,
  TerminalRoleMeta,
  TerminalSleepResult,
  TerminalSyncViewResult,
} from '../../shared/contracts';
import type {
  SessionSummary,
  TerminalDiagnosticsReport,
  TerminalManagerStats,
  TerminalSessionStateProjection,
  TerminalSubscriberState,
} from './terminal-manager';

export const TERMINAL_DISABLED_NOTICE = {
  title: 'AntiFan — Terminal đã tắt',
  message: 'Terminal đã tắt ở chế độ này (--no-terminal / ANTIFAN_NO_TERMINAL=1).',
  detail: 'Khởi động lại AntiFan không có cờ --no-terminal và không đặt ANTIFAN_NO_TERMINAL=1 để dùng lại Terminal Manager.',
  buttons: ['Đóng'],
} as const;

export class DisabledTerminalManager extends EventEmitter {
  public readonly isDisabled = true;

  public startTerminal(_cwd?: string, _capsuleId?: string, _ownerKey?: string): boolean {
    return false;
  }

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

  public async closeSession(_id: string): Promise<boolean> {
    return false;
  }

  public async closeSplitSession(_parentIdOrSplitId: string): Promise<boolean> {
    return false;
  }

  public write(_input: string): boolean {
    return false;
  }

  public writeTo(_id: string, _input: string): boolean {
    return false;
  }

  public resize(_cols: number, _rows: number): void {}

  public resizeTo(_id: string, _cols: number, _rows: number): void {}

  public async restart(_cwd?: string, _ownerKey?: string): Promise<void> {}

  public switchSession(_id: string): boolean {
    return false;
  }

  public renameSession(_id: string, _name: string): boolean {
    return false;
  }

  public reorderSessions(_orderIds: string[]): boolean {
    return false;
  }

  public sleepSession(_id: string): TerminalSleepResult {
    return { ok: false, reason: 'NOT_RUNNING' };
  }

  public wakeSession(_id: string): boolean {
    return false;
  }

  public setCapsule(_capsuleId: string, _cwd?: string, _targetSessionId?: string): void {}

  public setCwd(_cwd: string): void {}

  public setBridgeEndpoint(_endpoint: { port: number; host: string; pid: number } | null): void {}

  public getBridgeEndpoint(): { port: number; host: string; pid: number } | null {
    return null;
  }

  public usePtyWorker(_log?: (message: string) => void): void {}

  public setCategory(_id: string, _category?: string): boolean {
    return false;
  }

  public setSessionRole(
    _id: string,
    _meta: { role?: unknown; idlePolicy?: unknown; spaceTerminalId?: unknown },
  ): boolean {
    return false;
  }

  public transferSessionOwner(_sessionId: string, _ownerKey: string, _capsuleId?: string): boolean {
    return false;
  }

  public recordSubscriberAck(_ack: TerminalAckPayload): void {}

  public pruneStaleSubscribers(_maxAgeMs = 30000): void {}

  public getSubscribers(_maxAgeMs = 30000): TerminalSubscriberState[] {
    return [];
  }

  public persistSync(): void {}

  public getActiveSessionId(): string {
    return '';
  }

  public getCurrentCwd(): string {
    return '';
  }

  public getDefaultCwd(): string {
    return '';
  }

  public findSessionForWorkspace(_workspacePath: string): string | undefined {
    return undefined;
  }

  public getSession(_id: string, _opts?: { includeBuffer?: boolean }): undefined {
    return undefined;
  }

  public listSessions(_paged = true): SessionSummary[] {
    return [];
  }

  public getSessionState(): TerminalSessionStateProjection {
    return {
      activeSessionId: '',
      sessions: [],
      snapshot: '',
      snapshotThroughSeq: 0,
    };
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

  public getDiagnostics(): TerminalDiagnosticsReport {
    return {
      timestamp: Date.now(),
      sessionCount: 0,
      activeSessionId: '',
      sessions: [],
      subscribers: [],
    };
  }

  public getFullBuffer(sessionId: string): { sessionId: string; buffer: string; snapshotThroughSeq: number } {
    return {
      sessionId,
      buffer: '',
      snapshotThroughSeq: 0,
    };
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

  public sessionCapsuleId(_sessionId: string): string | undefined {
    return undefined;
  }

  public sessionOwnerKey(_sessionId: string): string | undefined {
    return undefined;
  }

  public captureBaselineSeq(sessionId: string): { sessionId: string; sessionGeneration: number; baselineSeq: number } {
    throw new CapabilityError(
      'TERMINAL_DISABLED',
      `TERMINAL_DISABLED: cannot capture terminal sync cursor for "${sessionId}" because terminal manager is disabled (--no-terminal / ANTIFAN_NO_TERMINAL=1).`,
      { sessionId, retryable: false },
    );
  }

  public async waitTerminal(input: TerminalWaitInput, _signal?: AbortSignal): Promise<TerminalWaitResult> {
    throw new CapabilityError(
      'TERMINAL_DISABLED',
      `TERMINAL_DISABLED: cannot wait on terminal "${input.sessionId}" because terminal manager is disabled (--no-terminal / ANTIFAN_NO_TERMINAL=1).`,
      { sessionId: input.sessionId, retryable: false },
    );
  }

  public async shutdownHost(_options: { force?: boolean; allowRuns?: string[] } = {}): Promise<void> {}

  public async kill(): Promise<void> {}

  public async dispose(): Promise<void> {
    this.removeAllListeners();
  }
}
