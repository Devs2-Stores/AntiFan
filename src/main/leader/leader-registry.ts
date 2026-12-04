import { EventEmitter } from 'node:events';

export interface LeaderWorkerRecord {
  leaderId: string;
  title?: string;
  assignedAt: number;
  ownerKey?: string;
  cli?: 'omp' | 'agy';
}

export interface LeaderMintedRecord {
  capsuleId: string;
  workspacePath: string;
  mintedAt: number;
  leaderId?: string;
  mintedProjectId?: string;
}

export class LeaderRegistry extends EventEmitter {
  private static instance: LeaderRegistry | undefined;

  public static getInstance(): LeaderRegistry {
    if (!LeaderRegistry.instance) LeaderRegistry.instance = new LeaderRegistry();
    return LeaderRegistry.instance;
  }

  public static resetInstance(): void {
    LeaderRegistry.instance?.removeAllListeners();
    LeaderRegistry.instance = undefined;
  }

  private constructor() {
    super();
  }

  public isLeader(_id: string): boolean {
    return false;
  }

  public leaders(): string[] {
    return [];
  }

  public setLeader(_id: string, _on: boolean): boolean {
    return false;
  }

  public assignWorker(_workerId: string, _leaderId: string, _title?: string, _ownerKey?: string): boolean {
    return false;
  }

  public syncWorkerOwnerKey(_sessionId: string, _ownerKey: string): boolean {
    return false;
  }

  public inheritWorker(_childId: string, _parentWorkerId: string): boolean {
    return false;
  }

  public recordMinted(
    _workerId: string,
    _record: { capsuleId: string; workspacePath: string; leaderId?: string; mintedProjectId?: string },
  ): boolean {
    return false;
  }

  public recordJoined(_workerId: string, _capsuleId: string): boolean {
    return false;
  }

  public mintedOf(_workerId: string): LeaderMintedRecord | undefined {
    return undefined;
  }

  public clearMinted(_capsuleId: string): boolean {
    return false;
  }

  public workerOf(_id: string): LeaderWorkerRecord | undefined {
    return undefined;
  }

  public workersOf(_leaderId: string): string[] {
    return [];
  }

  public isAgyWorker(_id: string): boolean {
    return false;
  }

  public forget(_id: string): void {}

  public prune(_liveIds: ReadonlySet<string>): void {}
}
