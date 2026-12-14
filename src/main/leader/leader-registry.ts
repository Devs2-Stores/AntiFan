import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { StorageLocations } from '../config/storage-locations';

/** A terminal a Leader drives: who it answers to and what the Leader called it. */
export interface LeaderWorkerRecord {
  leaderId: string;
  title?: string;
  assignedAt: number;
  /**
   * Who the Terminal Manager filed the terminal under when a Leader's terminal.create placed it: the
   * `project:<id>` key of the AntiFan project that owns the folder, or `unassigned` when no open project does
   * (an OMP started there may not reach the AntiFan browser tools). Absent on a record written without a
   * placement (a terminal a Leader adopted by writing to it) or before this field existed: owner unknown.
   */
  ownerKey?: string;
  /** Worker CLI runtime (`omp` or `agy`). Absent for legacy OMP records. */
  cli?: 'omp' | 'agy';
}

/**
 * The capsule a Leader's worker placement created because no capsule recorded the folder. Only a
 * capsule minted by that placement may later be removed with it; a capsule that already existed never
 * gets a record. The record belongs to the capsule, not to the terminal that minted it: it outlives that
 * terminal, so a removal that was refused while a sibling worker still used the folder can be asked again
 * from that sibling.
 */
export interface LeaderMintedRecord {
  capsuleId: string;
  /** Absolute folder of the capsule, as the placement named it. */
  workspacePath: string;
  mintedAt: number;
  /** The Leader terminal whose placement created the capsule. Absent on a record written before this field existed. */
  leaderId?: string;
  /** The project THIS placement minted for the folder (eager adoption's `create` branch), never an
   *  adopted pre-existing ancestor project. Its presence lets close-worker remove a project born
   *  outside the scratch allowlist: the Leader created it, so the Leader may remove it. */
  mintedProjectId?: string;
}

interface LeaderRegistryFile {
  schema: 1;
  leaders: string[];
  workers: Record<string, LeaderWorkerRecord>;
  /** Minted capsules by capsule id. A file written before records outlived their terminal keyed them by terminal id. */
  minted?: Record<string, LeaderMintedRecord>;
  /** Worker terminal id to the id of the minted capsule that terminal was placed in. */
  placements?: Record<string, string>;
}

const FILE_NAME = 'leader-terminals.json';
const TITLE_MAX_CHARS = 80;

/**
 * Which terminals the user marked Leader, and which terminals those Leaders drive.
 *
 * Authority is bound to the terminal id. A terminal minted later must not inherit a closed Leader's
 * rights, and the terminal manager raises its id counters so a live id is never reissued; a daemon that
 * predates the persisted counters can still reissue a closed id until it is restarted, so an id minted
 * for a Leader's worker is cleared of any stale flag or record before it is registered. The flag is
 * flipped only through `setLeader`, which the host calls from the user's own Terminal Manager gesture:
 * nothing an agent sends can reach it.
 *
 * A worker record lives until its own terminal closes: clearing or closing its Leader does not free it,
 * because the record is what makes the worker's OMP hook refuse theme pushes. The worker becomes an
 * orphan that a live Leader may adopt by writing to it. Persisted synchronously on every change, so a
 * crash right after a promotion cannot lose it. Emits `'change'` (no payload) whenever the persisted
 * shape changes.
 */
export class LeaderRegistry extends EventEmitter {
  private static instance: LeaderRegistry | undefined;

  private readonly leaderIds = new Set<string>();
  private readonly workerRecords = new Map<string, LeaderWorkerRecord>();
  private readonly mintedRecords = new Map<string, LeaderMintedRecord>();
  private readonly placements = new Map<string, string>();

  public static getInstance(): LeaderRegistry {
    if (!LeaderRegistry.instance) LeaderRegistry.instance = new LeaderRegistry();
    return LeaderRegistry.instance;
  }

  /** Test seam: drop the singleton so the next `getInstance` reloads from the file path in force. */
  public static resetInstance(): void {
    LeaderRegistry.instance?.removeAllListeners();
    LeaderRegistry.instance = undefined;
  }

  private constructor() {
    super();
    // Every project window's host subscribes to re-push its projections, so more than the default 10 is normal.
    this.setMaxListeners(50);
    this.load();
  }

  /** Same directory rule as the terminal session file: the isolated-instance override wins. */
  private filePath(): string {
    return path.join(process.env.ANTIFAN_CONFIG_DIR || StorageLocations.getConfigDir(), FILE_NAME);
  }

  private load(): void {
    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(this.filePath(), 'utf8'));
    } catch {
      return;
    }
    if (!raw || typeof raw !== 'object') return;
    const file = raw as Partial<LeaderRegistryFile>;
    if (file.schema !== 1) return;
    if (Array.isArray(file.leaders)) {
      for (const id of file.leaders) {
        if (typeof id === 'string' && id) this.leaderIds.add(id);
      }
    }
    if (file.workers && typeof file.workers === 'object') {
      for (const [workerId, record] of Object.entries(file.workers)) {
        if (!workerId || !record || typeof record.leaderId !== 'string' || !record.leaderId) continue;
        this.workerRecords.set(workerId, {
          leaderId: record.leaderId,
          ...(typeof record.title === 'string' && record.title ? { title: record.title } : {}),
          assignedAt: typeof record.assignedAt === 'number' ? record.assignedAt : 0,
          ...(typeof record.ownerKey === 'string' && record.ownerKey ? { ownerKey: record.ownerKey } : {}),
          ...(record.cli === 'agy' || record.cli === 'omp' ? { cli: record.cli } : {}),
        });
      }
    }
    if (file.minted && typeof file.minted === 'object') {
      for (const [key, record] of Object.entries(file.minted)) {
        if (!key || !record || typeof record.capsuleId !== 'string' || !record.capsuleId) continue;
        if (typeof record.workspacePath !== 'string' || !record.workspacePath) continue;
        this.mintedRecords.set(record.capsuleId, {
          capsuleId: record.capsuleId,
          workspacePath: record.workspacePath,
          mintedAt: typeof record.mintedAt === 'number' ? record.mintedAt : 0,
          ...(typeof record.leaderId === 'string' && record.leaderId ? { leaderId: record.leaderId } : {}),
          ...(typeof record.mintedProjectId === 'string' && record.mintedProjectId ? { mintedProjectId: record.mintedProjectId } : {}),
        });
        if (key !== record.capsuleId) this.placements.set(key, record.capsuleId);
      }
    }
    if (file.placements && typeof file.placements === 'object') {
      for (const [workerId, capsuleId] of Object.entries(file.placements)) {
        if (workerId && typeof capsuleId === 'string' && this.mintedRecords.has(capsuleId)) this.placements.set(workerId, capsuleId);
      }
    }
  }

  /** Persist the current shape and announce it. Returns whether the file was written. */
  private commit(): boolean {
    const file: LeaderRegistryFile = {
      schema: 1,
      leaders: [...this.leaderIds],
      workers: Object.fromEntries(this.workerRecords),
      ...(this.mintedRecords.size > 0 ? { minted: Object.fromEntries(this.mintedRecords), placements: Object.fromEntries(this.placements) } : {}),
    };
    const target = this.filePath();
    const temp = `${target}.tmp-${process.pid}`;
    let persisted = true;
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(temp, JSON.stringify(file), 'utf8');
      fs.renameSync(temp, target);
    } catch (err) {
      persisted = false;
      console.warn('[leader-registry] failed to persist leader terminals:', err);
      try { fs.rmSync(temp, { force: true }); } catch {}
    }
    this.emit('change');
    return persisted;
  }

  public isLeader(id: string): boolean {
    return this.leaderIds.has(id);
  }

  public leaders(): string[] {
    return [...this.leaderIds];
  }

  /**
   * Mark (or clear) a Leader. Marking drops any worker record the terminal had (a Leader is never
   * anybody's worker). Clearing removes the flag only: the workers it drove keep their records, so
   * their theme-push gate survives the Leader. Returns whether the registry changed.
   */
  public setLeader(id: string, on: boolean): boolean {
    if (!id) return false;
    if (on) {
      if (this.leaderIds.has(id)) return false;
      this.leaderIds.add(id);
      this.workerRecords.delete(id);
      this.commit();
      return true;
    }
    if (!this.leaderIds.delete(id)) return false;
    this.commit();
    return true;
  }

  /**
   * Record that `leaderId` drives `workerId`. Ignored unless `leaderId` is a Leader, and a Leader
   * is never its own worker nor another Leader's. A worker another live Leader already drives is never
   * taken from it; a record whose Leader is no longer a Leader may be adopted. A repeat assignment
   * keeps its `assignedAt`, and the title and owner key carry over unless a new one is given.
   *
   * Returns true when the record names `leaderId` and is persisted, false when nothing was recorded
   * (a refused assignment, or a file that could not be written).
   */
  public assignWorker(workerId: string, leaderId: string, title?: string, ownerKey?: string): boolean {
    if (!workerId || !leaderId || workerId === leaderId) return false;
    if (!this.leaderIds.has(leaderId) || this.leaderIds.has(workerId)) return false;
    const existing = this.workerRecords.get(workerId);
    if (existing && existing.leaderId !== leaderId && this.leaderIds.has(existing.leaderId)) return false;
    const cleanTitle = typeof title === 'string' ? title.trim().slice(0, TITLE_MAX_CHARS) : '';
    const cleanOwner = typeof ownerKey === 'string' ? ownerKey.trim() : '';
    const sameLeader = existing?.leaderId === leaderId ? existing : undefined;
    const nextTitle = cleanTitle || existing?.title;
    const nextOwner = cleanOwner || existing?.ownerKey;
    const nextCli = existing?.cli;
    if (sameLeader && nextTitle === sameLeader.title && nextOwner === sameLeader.ownerKey) return true;
    const previous = existing;
    this.workerRecords.set(workerId, {
      leaderId,
      ...(nextTitle ? { title: nextTitle } : {}),
      assignedAt: sameLeader?.assignedAt ?? Date.now(),
      ...(nextOwner ? { ownerKey: nextOwner } : {}),
      ...(nextCli ? { cli: nextCli } : {}),
    });
    if (this.commit()) return true;
    // The change is not on disk: the hook reads the file, so an unsaved record gates nothing. Keep memory honest.
    if (previous) this.workerRecords.set(workerId, previous);
    else this.workerRecords.delete(workerId);
    this.emit('change');
    return false;
  }

  /**
   * Follow a live re-attribution (lazy adoption or a manual Gắn vào… move) onto an already-recorded
   * worker, so a later dispatch measures the owner the terminal actually carries. A session that is
   * not a recorded worker is left alone; an unchanged or non-project owner key writes nothing.
   */
  public syncWorkerOwnerKey(sessionId: string, ownerKey: string): boolean {
    const record = this.workerRecords.get(sessionId);
    if (!record || !ownerKey.startsWith('project:') || record.ownerKey === ownerKey) return false;
    this.workerRecords.set(sessionId, { ...record, ownerKey });
    if (this.commit()) return true;
    this.workerRecords.set(sessionId, record);
    this.emit('change');
    return false;
  }

  /**
   * Make `childId` a worker of the same Leader as `parentWorkerId`, whether or not that Leader is
   * still a Leader: a split of an orphan worker must be gated like the orphan. Returns false when the
   * parent has no record, the child is the parent or a Leader, or the record could not be saved.
   */
  public inheritWorker(childId: string, parentWorkerId: string): boolean {
    if (!childId || !parentWorkerId || childId === parentWorkerId || this.leaderIds.has(childId)) return false;
    const parent = this.workerRecords.get(parentWorkerId);
    if (!parent) return false;
    const previous = this.workerRecords.get(childId);
    this.workerRecords.set(childId, { leaderId: parent.leaderId, assignedAt: Date.now() });
    if (this.commit()) return true;
    if (previous) this.workerRecords.set(childId, previous);
    else this.workerRecords.delete(childId);
    this.emit('change');
    return false;
  }

  /**
   * Record that the placement which minted `workerId` also created capsule `capsuleId` for `workspacePath`,
   * on behalf of Leader `leaderId`. Returns whether the record is persisted. A worker's terminal id is
   * placed in at most one capsule.
   */
  public recordMinted(workerId: string, record: { capsuleId: string; workspacePath: string; leaderId?: string; mintedProjectId?: string }): boolean {
    if (!workerId || !record.capsuleId || !record.workspacePath) return false;
    const previousRecord = this.mintedRecords.get(record.capsuleId);
    const previousPlacement = this.placements.get(workerId);
    this.mintedRecords.set(record.capsuleId, {
      capsuleId: record.capsuleId,
      workspacePath: record.workspacePath,
      mintedAt: Date.now(),
      ...(record.leaderId ? { leaderId: record.leaderId } : {}),
      ...(record.mintedProjectId ? { mintedProjectId: record.mintedProjectId } : {}),
    });
    this.placements.set(workerId, record.capsuleId);
    if (this.commit()) return true;
    if (previousRecord) this.mintedRecords.set(record.capsuleId, previousRecord);
    else this.mintedRecords.delete(record.capsuleId);
    if (previousPlacement) this.placements.set(workerId, previousPlacement);
    else this.placements.delete(workerId);
    this.emit('change');
    return false;
  }

  /**
   * Record that `workerId` was placed in a capsule an earlier placement minted, so that closing it can
   * finish the removal that earlier worker's close could not. False when `capsuleId` is not a minted
   * capsule (a folder that already had a project is never recorded) or the record could not be saved.
   */
  public recordJoined(workerId: string, capsuleId: string): boolean {
    if (!workerId || !capsuleId || !this.mintedRecords.has(capsuleId)) return false;
    const previousPlacement = this.placements.get(workerId);
    this.placements.set(workerId, capsuleId);
    if (this.commit()) return true;
    if (previousPlacement) this.placements.set(workerId, previousPlacement);
    else this.placements.delete(workerId);
    this.emit('change');
    return false;
  }

  /** The minted capsule `workerId` was placed in, whether it minted it or joined it. */
  public mintedOf(workerId: string): LeaderMintedRecord | undefined {
    const capsuleId = this.placements.get(workerId);
    const record = capsuleId ? this.mintedRecords.get(capsuleId) : undefined;
    return record ? { ...record } : undefined;
  }

  /** Drop the record of minted capsule `capsuleId` and every placement that named it, once the capsule was dealt with. Returns whether a record existed. */
  public clearMinted(capsuleId: string): boolean {
    if (!this.mintedRecords.delete(capsuleId)) return false;
    for (const [id, placed] of [...this.placements]) {
      if (placed === capsuleId) this.placements.delete(id);
    }
    this.commit();
    return true;
  }

  public workerOf(id: string): LeaderWorkerRecord | undefined {
    const record = this.workerRecords.get(id);
    return record ? { ...record } : undefined;
  }

  /** Terminal ids recorded as workers of `leaderId`, whether or not it is still a Leader. */
  public workersOf(leaderId: string): string[] {
    if (!leaderId) return [];
    const out: string[] = [];
    for (const [workerId, record] of this.workerRecords) {
      if (record.leaderId === leaderId) out.push(workerId);
    }
    return out;
  }

  /**
   * Whether `id` is recorded as an Agy worker (`cli: 'agy'`). Checks in-memory state first, then
   * falls back to reading `leader-terminals.json` so an external `leader-job.mjs dispatch --cli agy`
   * mark is visible without restarting Electron.
   */
  public isAgyWorker(id: string): boolean {
    if (!id) return false;
    const mem = this.workerRecords.get(id);
    if (mem?.cli === 'agy') return true;
    try {
      const raw = JSON.parse(fs.readFileSync(this.filePath(), 'utf8')) as Partial<LeaderRegistryFile>;
      const rec = raw?.workers && typeof raw.workers === 'object' ? raw.workers[id] : undefined;
      return rec?.cli === 'agy';
    } catch {
      return false;
    }
  }

  /**
   * A terminal was closed: forget it. Drops its Leader flag, its own worker record and its placement. The
   * workers it drove keep theirs: their terminals are still open and still gated. The minted capsule it was
   * placed in stays recorded, for the next worker closed from that folder.
   */
  public forget(id: string): void {
    if (!id) return;
    let changed = this.leaderIds.delete(id);
    if (this.workerRecords.delete(id)) changed = true;
    if (this.placements.delete(id)) changed = true;
    if (changed) this.commit();
  }

  /** Drop every Leader and worker whose terminal is no longer live. Workers of a Leader that closed stay: they are orphans, still gated. */
  public prune(liveIds: ReadonlySet<string>): void {
    let changed = false;
    for (const id of [...this.leaderIds]) {
      if (!liveIds.has(id)) {
        this.leaderIds.delete(id);
        changed = true;
      }
    }
    for (const workerId of [...this.workerRecords.keys()]) {
      if (!liveIds.has(workerId)) {
        this.workerRecords.delete(workerId);
        changed = true;
      }
    }
    for (const workerId of [...this.placements.keys()]) {
      if (!liveIds.has(workerId)) {
        this.placements.delete(workerId);
        changed = true;
      }
    }
    if (changed) this.commit();
  }
}
