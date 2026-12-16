import * as pty from 'node-pty';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as zlib from 'node:zlib';
import { execFile, spawn } from 'node:child_process';
import { EventEmitter } from 'events';
import { performance } from 'node:perf_hooks';
import { isBenchmarkEnabled, recordBenchmark } from '../benchmark/telemetry';
import { StorageLocations } from '../config/storage-locations';
import { TerminalWaitInput, TerminalWaitResult, CapabilityError, CONTROL_PLANE_DEFAULT_PROJECT_ID } from '../../shared/control-plane-contracts';
import { TerminalDeltaResult, TerminalJournalEntry, TerminalAckPayload, TerminalSyncViewResult, TerminalSleepResult, TerminalRoleMeta } from '../../shared/contracts';
import { ownerKey } from './window-owner';
import { pickCloseSuccessor } from './close-successor';
import { PtyWorkerHost } from './pty-worker-host';
import { absorbConoutRelayErrors } from './pty-conout-relay';
import { applyShellPriority } from './shell-priority';
import { settleConsoleListOnAgentExit } from './pty-agent-teardown';
import {
  INCREMENTAL_PERSIST_THRESHOLD_BYTES,
  EscapedTailBlock,
  encodeTailIncremental,
  buildSessionFragmentParts,
} from '../../shared/terminal-persist-serializer';
import { createConptyDllDa1Filter } from './conpty-dll-da1';
import { isInPlaceSyncSpinnerBlock } from '../../shared/terminal-options';
export function resolveScriptsDir(): string | undefined {
  let dir = __dirname;
  for (let i = 0; i < 6; i++) {
    const candidate = path.join(dir, 'scripts');
    try {
      if (fs.existsSync(path.join(dir, 'package.json')) && fs.existsSync(path.join(candidate, 'antifan-agent.cjs'))) {
        return candidate;
      }
    } catch {}
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  const fallback = path.resolve(__dirname, '..', '..', '..', 'scripts');
  try {
    if (fs.existsSync(fallback) && fs.existsSync(path.join(fallback, 'antifan-agent.cjs'))) {
      return fallback;
    }
  } catch {}
  return undefined;
}

const RUN_FILE_ID_PATTERN = /^((?:terminal|split)-\d+)\.(?:brief\.)?json$/;

/**
 * Terminal ids named by the OMP run-state files in a runs directory (`<id>.json`,
 * `<id>.brief.json`). Leftover temp files and the control directory never match.
 */
export function idsFromRunFileNames(names: Iterable<string>): string[] {
  const ids: string[] = [];
  for (const name of names) {
    const match = RUN_FILE_ID_PATTERN.exec(name);
    if (match) ids.push(match[1]!);
  }
  return ids;
}

export const BACKPRESSURE_HIGH_WATERMARK_BYTES = 256 * 1024; // 256 KiB
export const BACKPRESSURE_LOW_WATERMARK_BYTES = 64 * 1024;  // 64 KiB
export const BACKPRESSURE_MAX_PENDING_BYTES = 1024 * 1024;   // 1 MiB ring buffer

export type PtyPauseReason = 'queue' | 'ws' | 'handover';
export const PTY_PAUSE_FAILSAFE_TIMEOUT_MS = 5_000;
export const RESTORED_TAIL_COMPRESS_THRESHOLD_BYTES = 32 * 1024; // 32 KiB
export const COLD_SESSION_COMPRESS_AFTER_MS = 60_000;            // 60 s

export const PTY_SCRUBBED_ENV_VARS = [
  'ANTIFAN_TERMINAL_HOST_TOKEN',
  'ANTIFAN_TERMINAL_HOST_VERSION',
  'ELECTRON_RUN_AS_NODE',
  'CI',
  'CLAUDECODE',
] as const;

export interface TerminalEnvOptions {
  baseEnv?: NodeJS.ProcessEnv;
  envPath: string;
  configDir?: string;
  dataRoot?: string;
  bridgeEndpoint?: { port: number; host: string; pid: number } | null;
  id: string;
  generation: number;
  affinitySessionId: string;
  affinityGeneration: string;
  parentSessionId?: string;
}

export function buildTerminalEnv(options: TerminalEnvOptions): Record<string, string> {
  const env: Record<string, string> = {};
  const base = options.baseEnv || process.env;
  for (const [key, value] of Object.entries(base)) {
    if (value !== undefined) {
      env[key] = value;
    }
  }

  for (const scrubKey of PTY_SCRUBBED_ENV_VARS) {
    delete env[scrubKey];
  }

  env.PATH = options.envPath;
  env.TERM = 'xterm-256color';
  env.FORCE_COLOR = '1';
  // FORCE_COLOR wins over an inherited NO_COLOR, and Node warns about the contradiction in every
  // child it spawns: scrub the loser so terminal output stays free of the noise.
  delete env.NO_COLOR;
  // From the environment being built, not this process's: the caller's baseEnv is the one the PTY inherits.
  env.ANTIFAN_CONFIG_DIR = options.configDir || base.ANTIFAN_CONFIG_DIR || StorageLocations.getConfigDir();
  env.ANTIFAN_DATA_ROOT = options.dataRoot || base.ANTIFAN_DATA_ROOT || StorageLocations.getDataRoot();

  if (options.bridgeEndpoint) {
    env.ANTIFAN_BRIDGE_PORT = String(options.bridgeEndpoint.port);
    env.ANTIFAN_BRIDGE_HOST = options.bridgeEndpoint.host;
    env.ANTIFAN_BRIDGE_PID = String(options.bridgeEndpoint.pid);
  }

  env.ANTIFAN_TERMINAL_SESSION_ID = options.id;
  env.ANTIFAN_TERMINAL_GENERATION = String(options.generation);
  env.ANTIFAN_TERMINAL_AFFINITY_SESSION_ID = options.affinitySessionId;
  env.ANTIFAN_TERMINAL_AFFINITY_GENERATION = options.affinityGeneration;
  if (options.parentSessionId) {
    env.ANTIFAN_TERMINAL_PARENT_SESSION_ID = options.parentSessionId;
  }

  return env;
}

/** What a terminal is for. `sync` is a theme watcher: its process tree must stay alive. */
export type SpaceTerminalRole = 'agent' | 'sync' | 'shell';
/** `never` refuses sleep; `manual` is today's behaviour (the user may sleep it). */
export type TerminalIdlePolicy = 'never' | 'manual';
const SPACE_TERMINAL_ROLES: Record<string, true> = { agent: true, sync: true, shell: true };
const SPACE_TERMINAL_ID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

/**
 * The only role metadata a record may hold. Values arrive from IPC and from the user-writable
 * sessions file, so anything unknown is dropped. `sync` always resolves to `never`: a watcher
 * that can be slept is the failure this metadata exists to prevent.
 */
export function sanitizeRoleMeta(meta: { role?: unknown; idlePolicy?: unknown; spaceTerminalId?: unknown }): {
  role?: SpaceTerminalRole;
  idlePolicy?: TerminalIdlePolicy;
  spaceTerminalId?: string;
} {
  const role = typeof meta.role === 'string' && Object.hasOwn(SPACE_TERMINAL_ROLES, meta.role)
    ? meta.role as SpaceTerminalRole
    : undefined;
  const idlePolicy: TerminalIdlePolicy | undefined = role === 'sync'
    ? 'never'
    : meta.idlePolicy === 'never' || meta.idlePolicy === 'manual' ? meta.idlePolicy : undefined;
  const spaceTerminalId = typeof meta.spaceTerminalId === 'string' && SPACE_TERMINAL_ID_PATTERN.test(meta.spaceTerminalId)
    ? meta.spaceTerminalId
    : undefined;
  return { role, idlePolicy, spaceTerminalId };
}

export function killProcessTree(pid: number | undefined): Promise<void> {
  if (!pid || typeof pid !== 'number' || pid <= 0 || !Number.isFinite(pid)) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    let settled = false;
    const settle = () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve();
      }
    };
    const timer = setTimeout(settle, 2000);
    timer.unref?.();

    if (process.platform === 'win32') {
      try {
        const child = spawn(
          'taskkill',
          ['/pid', String(Math.floor(pid)), '/T', '/F'],
          { windowsHide: true, stdio: 'ignore' }
        );
        child.unref();
        child.on('error', settle);
        child.on('close', settle);
      } catch {
        settle();
      }
    } else {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {}
      }
      settle();
    }
  });
}

export class SessionDeliveryJournal {
  private entries: TerminalJournalEntry[] = [];
  // Index of the oldest live entry; entries[0..head-1] are already evicted.
  // Eviction advances this pointer instead of shift() so dropping the oldest
  // chunk is O(1) instead of an O(n) array move on every append over budget.
  private head = 0;
  private totalBytes = 0;
  private readonly MAX_BYTES = 2 * 1024 * 1024; // 2 MiB hard bound
  private readonly MAX_CHUNKS = 4096; // 4,096 chunks hard bound

  private get liveLength(): number {
    return this.entries.length - this.head;
  }

  public append(generation: number, seq: number, data: string, byteLength = Buffer.byteLength(data, 'utf8')): void {
    const entry: TerminalJournalEntry = {
      seq,
      generation,
      data,
      byteLength,
      timestamp: Date.now(),
    };
    this.entries.push(entry);
    this.totalBytes += byteLength;

    // Dual-bound eviction: evict oldest while over bytes or chunks
    while (
      this.liveLength > 1 &&
      (this.totalBytes > this.MAX_BYTES || this.liveLength > this.MAX_CHUNKS)
    ) {
      const removed = this.entries[this.head];
      if (removed) {
        this.totalBytes -= removed.byteLength;
      }
      this.head++;
    }

    // The evicted prefix is dead weight; once it outweighs the live tail,
    // compact so the backing array cannot grow unbounded under sustained churn.
    if (this.head >= 1024 && this.head >= this.liveLength) {
      this.entries = this.entries.slice(this.head);
      this.head = 0;
    }
  }

  public getDelta(generation: number, fromSeq: number): TerminalDeltaResult {
    if (this.liveLength === 0) {
      return {
        status: 'OK',
        generation,
        fromSeq,
        throughSeq: fromSeq - 1,
        chunks: [],
      };
    }

    const currentGen = this.entries[this.entries.length - 1]?.generation ?? generation;
    if (generation > 0 && generation !== currentGen) {
      return {
        status: 'GENERATION_MISMATCH',
        currentGeneration: currentGen,
      };
    }

    const retainedFromSeq = this.entries[this.head]?.seq ?? 0;
    const retainedThroughSeq = this.entries[this.entries.length - 1]?.seq ?? 0;

    const effectiveFromSeq = Math.max(1, fromSeq);
    // Only consider expired if chunks were actually evicted and requested sequence is before retention window
    if (retainedFromSeq > 1 && effectiveFromSeq < retainedFromSeq) {
      return {
        status: 'DELTA_EXPIRED',
        generation: currentGen,
        retainedFromSeq,
        retainedThroughSeq,
      };
    }

    const chunks: Array<{ seq: number; data: string }> = [];
    for (let i = this.head; i < this.entries.length; i++) {
      const e = this.entries[i]!;
      if (e.seq >= effectiveFromSeq) {
        chunks.push({ seq: e.seq, data: e.data });
      }
    }

    return {
      status: 'OK',
      generation: currentGen,
      fromSeq: effectiveFromSeq,
      throughSeq: retainedThroughSeq,
      chunks,
    };
  }

  public getRetainedRange(): { fromSeq: number; throughSeq: number; bytes: number; chunks: number } {
    if (this.liveLength === 0) {
      return { fromSeq: 0, throughSeq: 0, bytes: 0, chunks: 0 };
    }
    return {
      fromSeq: this.entries[this.head]?.seq ?? 0,
      throughSeq: this.entries[this.entries.length - 1]?.seq ?? 0,
      bytes: this.totalBytes,
      chunks: this.liveLength,
    };
  }

  public clear(): void {
    this.entries = [];
    this.head = 0;
    this.totalBytes = 0;
  }
}

export class SessionRecord {
  public id: string;
  public name: string;
  public cwd: string;
  public pty: pty.IPty | null = null;
  public splitOf?: string;
  /**
   * The workspace attribution this row carries: the capsule it was created in, or nothing once a
   * transfer moved it into a project that owns no workspace. Absence is the canonical clearing
   * state - an empty string would attribute the row to nothing while still looking like a stamp -
   * which is why the transfer path clears it rather than blanking it.
   */
  public capsuleId?: string;
  /**
   * The window owner this session belongs to. Deliberately separate from `capsuleId`, which
   * stays the workspace-attribution field: two project windows may attach the same folder, so
   * the capsule cannot decide which window's sidebar shows the row. A record written before
   * owner keys existed has none, and keeps the capsule rule's visibility.
   */
  public ownerKey?: string;
  public disposed?: boolean;
  public lastSeq = 0;
  public sessionGeneration: number;
  public state: 'running' | 'exited' | 'closed' | 'sleeping' = 'running';
  public deliveryJournal: SessionDeliveryJournal;
  public exitCode?: number;
  public exitSignal?: number;
  public exitedAt?: number;
  public closedAt?: number;
  public dataSubscription?: { dispose: () => void };
  public exitSubscription?: { dispose: () => void };
  public pendingCols?: number;
  public pendingRows?: number;
  public pendingMinimumRows?: number;
  public pendingParentId?: string;
  public pendingParentGeneration?: number;
  private _restoredTail?: string;
  public compressedRestoredTail: Buffer | null = null;
  public restoredTailByteLength = 0;
  public restoredTailVersion = 0;
  private _restoredTailPreview?: string;
  public lastActivityAt = Date.now();
  public pendingClearScreen?: boolean;
  public altScreen?: boolean;
  public altScreenScanTail?: string;
  public win32InputMode?: boolean;
  public win32InputScanTail?: string;
  public useConptyDll?: boolean;
  public inputLineBuffer?: string;
  public lastInputAt?: number;
  public category?: string;
  public sleptAt?: number;
  /**
   * What the shell is for, and whether it may be slept. Sleeping kills the process tree, so a
   * `never` session — a theme watcher above all — is refused by `sleepSession` rather than
   * silently losing its uploads. `spaceTerminalId` names the manifest entry that minted it, so a
   * second Space open reuses the shell instead of starting another.
   */
  public role?: SpaceTerminalRole;
  public idlePolicy?: TerminalIdlePolicy;
  public spaceTerminalId?: string;
  /**
   * True on a record restored without a shell. It is what lets a read
   * path tell "the shell this tab owns was never restarted" apart from "this
   * record simply holds no PTY" (a seeded record, a sleeping tab's record): the
   * first real touch — write, switch, resize, attach, wait — mints the shell
   * through ensureSessionPty, which clears the flag.
   */
  public restoredPendingPty = false;
  public readonly pauseReasons = new Set<PtyPauseReason>();
  public readonly pauseFailsafeTimers = new Map<PtyPauseReason, NodeJS.Timeout>();
  public pendingEmitQueue: Array<{ data: string; seq: number; generation: number; bytes: number }> = [];
  public pendingEmitBytes = 0;
  public unackedBytes = 0;
  public inFlightChunkBytes = new Map<number, number>();


  public chunks: Buffer[] = [];
  public bufferBytes = 0;
  public contentVersion = 0;
  private _materialized: string | null = null;
  private _materializedAt = 0;
  private lastSpinnerUpKey: string | null = null;

  constructor(fields: {
    id: string;
    cwd: string;
    capsuleId: string;
    ownerKey?: string;
    sessionGeneration: number;
    name?: string;
    pty?: pty.IPty | null;
    restoredTail?: string;
    pendingCols?: number;
    pendingRows?: number;
    pendingMinimumRows?: number;
    pendingParentId?: string;
    pendingParentGeneration?: number;
    splitOf?: string;
    state?: 'running' | 'exited' | 'closed' | 'sleeping';
    category?: string;
    disposed?: boolean;
  }) {
    this.id = fields.id;
    this.name = fields.name ?? `Terminal ${fields.id.replace('terminal-', '')}`;
    this.cwd = fields.cwd;
    this.capsuleId = fields.capsuleId;
    this.ownerKey = fields.ownerKey;
    this.sessionGeneration = fields.sessionGeneration;
    this.pty = fields.pty ?? null;
    this.restoredTail = fields.restoredTail;
    this.pendingCols = fields.pendingCols;
    this.pendingRows = fields.pendingRows;
    this.pendingMinimumRows = fields.pendingMinimumRows;
    this.pendingParentId = fields.pendingParentId;
    this.pendingParentGeneration = fields.pendingParentGeneration;
    this.splitOf = fields.splitOf;
    this.state = fields.state ?? 'running';
    this.category = fields.category;
    this.disposed = fields.disposed ?? false;
    this.deliveryJournal = new SessionDeliveryJournal();
  }

  public get pausedForBackpressure(): boolean {
    return this.pauseReasons.size > 0;
  }

  public set pausedForBackpressure(value: boolean) {
    if (value) {
      this.pauseReasons.add('queue');
    } else {
      this.pauseReasons.clear();
    }
  }

  public get restoredTail(): string | undefined {
    if (this.compressedRestoredTail !== null) {
      return zlib.inflateRawSync(this.compressedRestoredTail).toString('utf8');
    }
    return this._restoredTail;
  }

  public set restoredTail(val: string | undefined) {
    this.compressedRestoredTail = null;
    this._restoredTailPreview = undefined;
    if (typeof val === 'string' && val.length > 0) {
      this._restoredTail = val;
      this.restoredTailByteLength = Buffer.byteLength(val, 'utf8');
    } else {
      this._restoredTail = undefined;
      this.restoredTailByteLength = 0;
    }
    this.restoredTailVersion++;
  }

  public get hasRestoredTail(): boolean {
    return this.compressedRestoredTail !== null || Boolean(this._restoredTail);
  }

  /** Storage footprint of `restoredTail` in bytes (compressed Buffer bytes when compressed). */
  public get restoredTailStoredBytes(): number {
    if (this.compressedRestoredTail !== null) return this.compressedRestoredTail.length;
    return this.restoredTailByteLength;
  }

  /**
   * Compresses `restoredTail` in-memory with raw DEFLATE when its UTF-8 byte length exceeds
   * `thresholdBytes`. Retains a tiny bounded preview tail so `listSessions(paged=true)` never
   * needs to inflate the full transcript on routine broadcasts.
   */
  public compressRestoredTail(thresholdBytes = RESTORED_TAIL_COMPRESS_THRESHOLD_BYTES): boolean {
    if (this.compressedRestoredTail !== null) return true;
    if (!this._restoredTail) return false;
    const rawBytes = this.restoredTailByteLength || Buffer.byteLength(this._restoredTail, 'utf8');
    if (rawBytes <= thresholdBytes) return false;
    const rawBuf = Buffer.from(this._restoredTail, 'utf8');
    const deflated = zlib.deflateRawSync(rawBuf);
    if (deflated.length >= rawBuf.length) return false;
    this._restoredTailPreview = safeSliceTail(this._restoredTail, ACTIVE_SNAPSHOT_BUDGET_BYTES + 2048);
    this.compressedRestoredTail = deflated;
    this.restoredTailByteLength = rawBuf.length;
    this._restoredTail = undefined;
    return true;
  }

  /**
   * Returns the last `maxBytes` UTF-8 bytes of `restoredTail`, serving from the bounded preview
   * when compressed and `maxBytes` fits within the active snapshot budget.
   */
  public sliceRestoredTail(maxBytes: number): string {
    if (maxBytes <= 0 || !this.hasRestoredTail) return '';
    if (this.compressedRestoredTail !== null) {
      if (this._restoredTailPreview !== undefined && maxBytes <= ACTIVE_SNAPSHOT_BUDGET_BYTES) {
        return safeSliceTail(this._restoredTailPreview, maxBytes);
      }
      const inflated = this.restoredTail;
      return inflated ? safeSliceTail(inflated, maxBytes) : '';
    }
    return this._restoredTail ? safeSliceTail(this._restoredTail, maxBytes) : '';
  }

  public get buffer(): string {
    if (this._materialized !== null) {
      this._materializedAt = Date.now();
      return this._materialized;
    }
    if (this.chunks.length === 0) {
      return '';
    }
    if (this.chunks.length === 1) {
      this._materialized = this.chunks[0]!.toString('utf8');
      this._materializedAt = Date.now();
      return this._materialized;
    }
    this._materialized = Buffer.concat(this.chunks, this.bufferBytes).toString('utf8');
    this._materializedAt = Date.now();
    return this._materialized;
  }

  /**
   * Reads the live buffer without pinning a duplicate UTF-16 copy in `_materialized`.
   * Used by transient readers (`composeTranscript`, `getFullBuffer`, `parkRecord`).
   */
  public readBufferTransient(): string {
    if (this._materialized !== null) {
      return this._materialized;
    }
    if (this.chunks.length === 0) return '';
    if (this.chunks.length === 1) return this.chunks[0]!.toString('utf8');
    return Buffer.concat(this.chunks, this.bufferBytes).toString('utf8');
  }

  /**
   * The sealed buffer string while one exists, else null.
   */
  public get materializedBuffer(): string | null {
    return this._materialized;
  }

  public get materializedAt(): number {
    return this._materializedAt;
  }

  /** Releases any cached UTF-16 materialized string while keeping `chunks` intact. */
  public releaseMaterialized(): boolean {
    if (this._materialized === null) return false;
    this._materialized = null;
    this._materializedAt = 0;
    return true;
  }

  public set buffer(val: string) {
    const str = typeof val === 'string' ? val : '';
    this.chunks = [];
    this.bufferBytes = 0;
    this.lastSpinnerUpKey = null;
    this.contentVersion++;
    if (str.length > 0) {
      const b = Buffer.from(str, 'utf8');
      this.chunks.push(b);
      this.bufferBytes = b.length;
      this._materialized = str;
      this._materializedAt = Date.now();
    } else {
      this._materialized = null;
      this._materializedAt = 0;
    }
  }

  public appendData(data: string | Buffer, dataBytes?: number): void {
    if (!data || (typeof data === 'string' && data.length === 0)) return;
    this._materialized = null;
    this._materializedAt = 0;
    this.lastActivityAt = Date.now();
    const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
    if (buf.length > 0) {
      const nextBytes = (dataBytes !== undefined && typeof data === 'string') ? dataBytes : buf.length;
      // Coalesce consecutive in-place synchronized spinner frames (\x1b[?2026h...\x1b[NA...\x1b[NB...\x1b[?2026l)
      // in the retained transcript so long-running agent spinners never evict the real TUI screen.
      const spinnerUpKey =
        typeof data === 'string' && data.includes('\u001b[?2026h')
          ? isInPlaceSyncSpinnerBlock(data)
          : null;
      if (spinnerUpKey !== null && this.lastSpinnerUpKey === spinnerUpKey && this.chunks.length > 0) {
        const prev = this.chunks[this.chunks.length - 1]!;
        this.chunks[this.chunks.length - 1] = buf;
        this.bufferBytes = Math.max(0, this.bufferBytes - prev.length) + nextBytes;
        this.contentVersion++;
        return;
      }
      this.lastSpinnerUpKey = spinnerUpKey;
      this.chunks.push(buf);
      this.bufferBytes += nextBytes;
      this.contentVersion++;
    }
  }

  public trimTail(maxBytes: number): void {
    if (this.bufferBytes <= maxBytes) return;
    this._materialized = null;
    this._materializedAt = 0;
    this.lastSpinnerUpKey = null;
    this.contentVersion++;
    let excess = this.bufferBytes - maxBytes;
    // Count the whole chunks to drop and remove them in one splice: `shift()` per chunk
    // copies the array each time once it outgrows V8's in-place left-trim (~16k chunks of
    // small PTY reads), which made one 256KB trim cost hundreds of ms on the daemon thread.
    let drop = 0;
    while (drop < this.chunks.length && excess > 0) {
      const first = this.chunks[drop]!;
      if (first.length <= excess) {
        excess -= first.length;
        this.bufferBytes -= first.length;
        drop++;
        continue;
      }
      let cutOffset = excess;
      while (cutOffset < first.length && (first[cutOffset]! & 0xc0) === 0x80) {
        cutOffset++;
      }
      const nlIdx = first.indexOf(0x0a, cutOffset);
      if (nlIdx !== -1 && (nlIdx - cutOffset) < 2048) {
        cutOffset = nlIdx + 1;
      }
      if (cutOffset < first.length) {
        this.bufferBytes -= cutOffset;
        this.chunks[drop] = Buffer.from(first.subarray(cutOffset));
      } else {
        this.bufferBytes -= first.length;
        drop++;
      }
      break;
    }
    if (drop > 0) this.chunks.splice(0, drop);
  }
}

export type Session = SessionRecord;
type SavedSession = {
  id: string;
  name: string;
  cwd: string;
  buffer?: string;
  splitOf?: string;
  capsuleId?: string;
  // Window owner the row belongs to; absent on a file written before owner keys
  // existed, so those rows are restored without one and keep the capsule rule.
  ownerKey?: string;
  cols?: number;
  rows?: number;
  // Sleep/archive metadata. `state` is written for every session so a session the
  // user put to sleep survives a restart without a PTY; `restoredTail` carries
  // that session's whole transcript, which for a sleeping record is the only
  // place it lives (its live `buffer` is empty by definition).
  state?: 'running' | 'exited' | 'closed' | 'sleeping';
  category?: string;
  role?: SpaceTerminalRole;
  idlePolicy?: TerminalIdlePolicy;
  spaceTerminalId?: string;
  restoredTail?: string;
  // Exit metadata is persisted so an exited tab comes back with its real status;
  // absent on rows written before the fields existed.
  exitCode?: number;
  exitedAt?: number;
};
// Interactive TUIs (agent spinners, status bars) redraw continuously and consume
// a transcript tail fast: a 512KB ceiling evicted output within a couple of
// minutes even at ~3KB/s of redraw chatter, which surfaced to users as output
// that "started mid-word". 4MB retains hours of TUI traffic per session.
export const MAX_TRANSCRIPT_BYTES = 4 * 1024 * 1024; // 4MB in-memory history buffer
export const MAX_PERSISTED_BYTES = 1024 * 1024; // 1MB per session on disk (restart recovery)
// Re-slicing the transcript copies the whole retained tail, so only trim after a
// generous overshoot instead of on every 64KB of new output.
const TRANSCRIPT_TRIM_OVERSHOOT_BYTES = 256 * 1024;
// The state file is rewritten whole on every persist (up to 1MB of tail per session), so how often
// output alone may trigger a write is what bounds disk churn: 16 busy agent TUIs on a 5 s cadence
// rewrote ~20MB every 5 s (~4MB/s). Structure (create/close/rename/owner/sleep/exit) still reaches
// disk within 5 s; output alone waits up to 60 s, which is the most of a busy tail a hard kill of
// the terminal host can lose. Shutdown and persistSync flush everything at once.
const STRUCTURAL_PERSIST_DELAY_MS = 5_000;
const TRANSCRIPT_PERSIST_DELAY_MS = 60_000;
// The boundary stamped between the restored on-disk transcript and the live
// shell output inside composeTranscript. Kept as a constant so the wire
// preview builder slices the same seam the full composer inserts.
export const RESTORE_SEPARATOR = '\r\n── phiên trước ──\r\n';
const RESTORE_SEPARATOR_BYTES = Buffer.byteLength(RESTORE_SEPARATOR, 'utf8');
/**
 * Default preference for Windows Pseudo Console (ConPTY) on Windows 10 build 18309+ / Windows 11.
 * Off by default: measured on this machine, a ConPTY-backed session leaves the Electron
 * process unable to exit after teardown (the live theme proof stages its report and then
 * never terminates), while the same proof exits cleanly on winpty. Opt in with
 * ANTIFAN_USE_CONPTY=1 only after re-verifying process exit on the target machine;
 * ANTIFAN_USE_CONPTY=0 forces the winpty fallback. The terminal host process opts in through
 * its spawn environment (daemonEnv), so only the GUI's in-process manager stays on winpty.
 */
export const DEFAULT_USE_CONPTY = false;
const MIN_TERMINAL_ROWS = 8;
type SessionIdPrefix = 'terminal' | 'split';
const MIN_SPLIT_TERMINAL_ROWS = 4;
const MIN_SPLIT_TERMINAL_COLS = 20;
const SPLIT_TERMINAL_FRACTION = 0.2;
// Rolling input line cap: enough to hold any real command, small enough that a
// paste or runaway key repeat cannot grow it.
const INPUT_LINE_MAX_CHARS = 128;
// Whole-line match only: `cls`, `clear`, or `Clear-Host` surrounded by
// whitespace. Anything else on the line (arguments, pipes) is not a clear.
// Case-insensitive because both shells this manager spawns are: PowerShell and
// cmd.exe resolve `CLS` / `Cls` / `CLEAR-HOST` to the same command, so a
// case-sensitive pattern silently missed every non-canonical spelling the user
// actually types. Exported so the spec test asserts THIS pattern instead of a
// duplicated copy that can drift out of sync with the implementation.
export const CLEAR_SCREEN_COMMAND_RE = /^\s*(?:cls|clear|clear-host)\s*$/i;
// Same-clock ack-latency stamps are kept per session; the cap bounds memory for
// sequences that are never acked (subscriber closed, chunks gated downstream).
const MAX_EMIT_TIME_STAMPS_PER_SESSION = 256;
// The alternate-screen switches a PTY stream reports as text. Named here so the
// chunk-boundary scan and its test read the same spellings, and the retained tail
// (`length - 1`) is derived from them instead of a hand-copied 7.
export const ALT_SCREEN_ON_SEQ = '\x1b[?1049h';
export const ALT_SCREEN_OFF_SEQ = '\x1b[?1049l';
export const ALT_SCREEN_SEQ_LENGTH = ALT_SCREEN_ON_SEQ.length;
export const WIN32_INPUT_MODE_ON_SEQ = '\x1b[?9001h';
export const WIN32_INPUT_MODE_OFF_SEQ = '\x1b[?9001l';
export const WIN32_INPUT_MODE_SEQ_LENGTH = 8;
export const WIN32_INPUT_LEAKED_KEYSTROKE_RE = /;\d+;\d+;\d+;\d+_\[/;
// waitTerminal output-match scans only the transcript tail: a full 4MB regex
// scan on every wait call stalls the main thread for a match that virtually
// always lives in recent output.
const WAIT_MATCH_WINDOW_BYTES = 64 * 1024;
// Wire budget for the session-state payload (the `'session'` broadcast and every
// session-list answer). Transcript content does NOT travel on this channel: the
// renderer hydrates via getFullBuffer and resyncs via getDelta/syncTerminalView,
// and the mobile surface fetches `antifan.terminalGetFullBuffer` the same way.
// What remains is a small preview tail per session — enough for the sleep
// preview's first paint and the no-RPC hydration fallback — so broadcast cost
// stays bounded by tab metadata instead of transcript size. The pre-pruning
// budget was 160 KiB; listSessions(paged=false) still returns full transcripts.
export const GLOBAL_JSON_BUFFER_BUDGET_BYTES = 16 * 1024; // 16 KiB pacing budget per session push — ~6.4 KiB active + ~9.6 KiB split across remaining previews (≈22 KiB+ total at N=7 bases+splits)
export const ACTIVE_SNAPSHOT_BUDGET_BYTES = Math.floor(GLOBAL_JSON_BUFFER_BUDGET_BYTES * 0.4);
export const BACKGROUND_SNAPSHOT_BUDGET_BYTES = Math.floor(GLOBAL_JSON_BUFFER_BUDGET_BYTES * 0.6);

export interface SessionSummary {
  id: string;
  name: string;
  cwd: string;
  active: boolean;
  buffer: string;
  snapshotThroughSeq?: number;
  /** Names the parent when this entry is a split pane, and is absent on base sessions. */
  splitOf?: string;
  /**
   * On a base entry: the ids of every split it owns, in creation order. Each split is also its
   * own entry (own transcript, role and cwd), so a viewer never needs the parent to describe it.
   */
  splitSessionIds?: string[];
  bufferLength: number;
  sessionGeneration: number;
  state?: 'running' | 'exited' | 'closed' | 'sleeping';
  exitCode?: number;
  exitedAt?: number;
  closedAt?: number;
  // Sleep/archive metadata for the tab strip: the user-assigned group and the
  // moment the tab was put to sleep (absent while it is awake).
  category?: string;
  /** What the tab is for and whether it may sleep; see `Session.role`. Absent when never set. */
  role?: SpaceTerminalRole;
  idlePolicy?: TerminalIdlePolicy;
  spaceTerminalId?: string;
  /** The OS process id of the shell this row runs, while it has one: what a process probe starts from. */
  shellPid?: number;
  sleptAt?: number;
  cols?: number;
  rows?: number;
  // True while the session's foreground program is on the alternate screen (vim,
  // htop, an agent TUI). That screen is not scrollback, so a viewer must offer the
  // transcript instead of pretending the history is there.
  altScreen?: boolean;
  /**
   * Workspace capsule the session was created in. It travels with the summary so a
   * consumer that only sees summaries — the daemon-backed facade, which owns no
   * session records — can still answer "whose session is this" without a second
   * registry. Absent for a session minted before capsule provenance existed.
   */
  capsuleId?: string;
  /**
   * Window owner the session belongs to; the field a window's visibility rule matches first,
   * before falling back to the capsule. It travels with the summary for the same reason
   * `capsuleId` does: a consumer that only sees summaries — the daemon-backed facade, which
   * owns no session records — must still be able to answer "whose session is this". Absent for
   * a session written before owner keys existed, which keeps the capsule rule's visibility.
   */
  ownerKey?: string;
  /**
   * The one identity the session's folder has however it was spelled (junction, 8.3 name,
   * letter case): `canonicalFolderKey` of the capsule's workspace root, or of `cwd` when no
   * capsule names one. Projection-only, stamped by the host when the window's state is
   * built — never persisted, so the session record keeps the folder it was told, not a
   * frozen canonicalization of it.
   */
  folderKey?: string;
  /** Basename of the canonical folder path, original casing — what a folder group is titled. */
  folderLabel?: string;
  /** Canonical real path `folderKey` is the key of — what a folder-scoped action opens. */
  folderPath?: string;
  /**
   * Display name the hub shows for a session still wearing its minted `Terminal N` name:
   * `<folderLabel> · <n>` where `n` counts this window's visible rows in the same folder,
   * in list order. A user-renamed session shows `name` instead, so this stays the *badge*
   * a minted name never earned rather than a second name fighting the user's.
   */
  displayLabel?: string;
  /**
   * On an `agent:` row only: whether an agent still holds the shell (some tab carries a live
   * affinity to it). `false` means the agent that minted it is gone — its tab closed or its
   * window went away — so the row is no longer read-only to the shared manager. Projection-only,
   * stamped by the host when the window's state is built and never persisted; the manager's
   * write gate asks the same question again at decision time.
   */
  agentHeld?: boolean;
}
export interface TerminalManagerStats {
  sessionCount: number;
  runningPtyCount: number;
  transcriptBytes: number;
  dataSubscriptionCount: number;
  exitSubscriptionCount: number;
}

/**
 * The sessions an annotation can be sent to, derived from `listSessions()`.
 *
 * Only a running base session has a shell that accepts the queued prompt, and a
 * split pane is the same tab as the parent it belongs to — so this is the
 * DISPATCH scope. The picker shows a wider set (see `selectAnnotationPickerRows`):
 * parked terminals stay visible as disabled rows so an all-sleeping window does
 * not render an empty menu that silently drops the send.
 */
export function selectAnnotationTargets(sessions: SessionSummary[]): SessionSummary[] {
  return sessions.filter((s) => s.state === 'running' && !s.splitOf);
}

/**
 * Every base-session row the picker may name, running or parked.
 *
 * Rows that are not running carry no live shell — sleeping killed the process
 * tree, so a write would only ever reach a bare respawned prompt, never the
 * agent that was parked — so the picker renders them `disabled` rather than
 * hiding them. Split panes still never appear: they duplicate their parent.
 */
export function selectAnnotationPickerRows(sessions: SessionSummary[]): SessionSummary[] {
  return sessions.filter((s) => !s.splitOf);
}
export interface TerminalSessionDiagnostics {
  sessionId: string;
  generation: number;
  lastSeq: number;
  bufferBytes: number;
  state: 'running' | 'exited' | 'closed' | 'sleeping';
  splitOf?: string;
  altScreen: boolean;
  /** Capsule the session is attributed to; absent once a transfer cleared it. */
  capsuleId?: string;
  /** Window owner the session belongs to; absent on a row written before owner keys existed. */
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

export function safeSliceTail(target: string | SessionRecord | Buffer[], maxBytes: number): string {
  if (!target || maxBytes <= 0) return '';
  if (typeof target === 'string') {
    // A UTF-16 code unit is 1-3 UTF-8 bytes, so only a string that is short
    // even at 3 bytes per unit is known to fit without encoding it.
    if (target.length * 3 <= maxBytes) return target;
    // The last maxBytes + 1 code units already hold at least maxBytes bytes.
    // Encoding only that suffix (never starting on a dangling low surrogate)
    // yields the same byte tail as encoding the whole string - a sleeping
    // session's ~1MB restored tail is previewed on every session-list answer.
    let start = Math.max(0, target.length - maxBytes - 1);
    const lead = target.charCodeAt(start);
    if (start > 0 && lead >= 0xdc00 && lead <= 0xdfff) start++;
    const buf = Buffer.from(start > 0 ? target.slice(start) : target, 'utf8');
    if (start === 0 && buf.length <= maxBytes) return target;
    let cutOffset = buf.length - maxBytes;
    while (cutOffset < buf.length && (buf[cutOffset]! & 0xc0) === 0x80) {
      cutOffset++;
    }
    const nlIdx = buf.indexOf(0x0a, cutOffset);
    if (nlIdx !== -1 && (nlIdx - cutOffset) < 2048) {
      cutOffset = nlIdx + 1;
    }
    return buf.subarray(cutOffset).toString('utf8');
  }

  const chunks = Array.isArray(target) ? target : target.chunks;
  if (!chunks || chunks.length === 0) {
    // A record with no chunk array carries its transcript as the buffer string alone; the accessor
    // is O(1) on an empty SessionRecord, so this never materializes a live transcript.
    return Array.isArray(target) ? '' : safeSliceTail(target.buffer || '', maxBytes);
  }
  const totalBytes = Array.isArray(target)
    ? chunks.reduce((acc, c) => acc + c.length, 0)
    : target.bufferBytes;
  if (totalBytes <= maxBytes) {
    return Buffer.concat(chunks, totalBytes).toString('utf8');
  }
  let excess = totalBytes - maxBytes;
  const kept: Buffer[] = [];
  let keptBytes = 0;
  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i]!;
    if (excess >= c.length) {
      excess -= c.length;
      continue;
    }
    if (excess > 0) {
      let cutOffset = excess;
      while (cutOffset < c.length && (c[cutOffset]! & 0xc0) === 0x80) {
        cutOffset++;
      }
      const nlIdx = c.indexOf(0x0a, cutOffset);
      if (nlIdx !== -1 && (nlIdx - cutOffset) < 2048) {
        cutOffset = nlIdx + 1;
      }
      if (cutOffset < c.length) {
        const sliced = c.subarray(cutOffset);
        kept.push(sliced);
        keptBytes += sliced.length;
      }
      excess = 0;
    } else {
      kept.push(c);
      keptBytes += c.length;
    }
  }
  return Buffer.concat(kept, keptBytes).toString('utf8');
}

export function safeSliceTailJsonBounded(str: string, maxJsonBytes: number): string {
  if (!str || maxJsonBytes < 2) return '';
  const resetPrefix = '\x1b[0m';
  // JSON.stringify('\x1b[0m') produces "\u001b[0m" (11 bytes: 6 for \u001b, 3 for [0m, 2 for quotes)
  const prefixByteCost = 11;
  if (maxJsonBytes < prefixByteCost) return '';
  const targetBodyBudget = maxJsonBytes - prefixByteCost;
  if (targetBodyBudget <= 0) return '';
  let bodyCost = 0;
  let cutIndex = str.length;

  for (let i = str.length - 1; i >= 0; i--) {
    const code = str.charCodeAt(i);
    let charCost = 1;
    if (code === 0x1b) {
      charCost = 6;
    } else if (code === 0x22 || code === 0x5c || code === 0x0a || code === 0x0d || code === 0x09) {
      charCost = 2;
    } else if (code < 0x20) {
      charCost = 6;
    } else if (code <= 0x7f) {
      charCost = 1;
    } else if (code <= 0x7ff) {
      charCost = 2;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      if (i > 0 && str.charCodeAt(i - 1) >= 0xd800 && str.charCodeAt(i - 1) <= 0xdbff) {
        charCost = 4;
        i--;
      } else {
        charCost = 6;
      }
    } else if (code >= 0xd800 && code <= 0xdbff) {
      charCost = 6;
    } else {
      charCost = 3;
    }

    if (bodyCost + charCost > targetBodyBudget) {
      break;
    }
    bodyCost += charCost;
    cutIndex = i;
  }

  if (cutIndex > 0) {
    const nl = str.indexOf('\n', cutIndex);
    if (nl !== -1 && nl < str.length - 1) {
      cutIndex = nl + 1;
    }
  }

  if (cutIndex < str.length && str.charCodeAt(cutIndex) >= 0xdc00 && str.charCodeAt(cutIndex) <= 0xdfff) {
    cutIndex++;
  }

  const rawSlice = str.slice(cutIndex);
  const result = `${resetPrefix}${rawSlice}`;
  return result;
}
/**
 * The capsule a session is stamped with when no window's verified workspace claimed it.
 *
 * A window that has no capsule of its own creates exactly these sessions, and it is how a
 * window decides whether an untagged record is its own or belongs to some project: the
 * capsules a project window is scoped to are generated ids, never this sentinel.
 */
export const DEFAULT_TERMINAL_CAPSULE_ID = 'default';

/**
 * The owner key of a session no window claimed: what `ownerKey()` maps the `unassigned` owner
 * to. A record created outside any window's call — a bare `getInstance().createSession()` —
 * belongs to no project window, and this is the value that says so instead of leaving the owner
 * ambiguous and letting some other window's rule adopt it.
 */
export const DEFAULT_TERMINAL_OWNER_KEY = ownerKey({ kind: 'unassigned' });

/**
 * Owner key for a session an agent asked for through a page: the tab is the agent's identity, so
 * every session one tab's agent mints is that owner's. A request with no tab (an MCP or bridge
 * call with no page context) is `agent:unbound` rather than whichever window happens to be
 * active — borrowing the active window is exactly how one window's terminal surfaced in
 * another's sidebar.
 */
export function agentTerminalOwnerKey(tabId?: string): string {
  return `agent:${tabId?.trim() || 'unbound'}`;
}

/** Whether an owner key names an agent (`agent:<tabId>`), as {@link agentTerminalOwnerKey} mints it. */
export function isAgentOwnerKey(key: unknown): key is string {
  return typeof key === 'string' && key.startsWith('agent:');
}

export interface TerminalShellArgsOptions {
  shell: string;
  ownerKey?: string;
  role?: SpaceTerminalRole | string;
  platform?: NodeJS.Platform;
}

const POWERSHELL_BASENAME_RE = /(?:^|[\\/])(?:powershell|pwsh)(?:\.exe)?$/i;

/**
 * Automated shells (agent panes, Leader workers and sync watchers) run CLIs directly from PATH
 * and self-register workspace trust when needed; skipping `$PROFILE` and the startup logo avoids
 * profile load cost without touching user-interactive terminals whose personal aliases live there.
 */
export function buildTerminalShellArgs(options: TerminalShellArgsOptions): string[] {
  if ((options.platform ?? process.platform) !== 'win32') return [];
  if (!POWERSHELL_BASENAME_RE.test(options.shell.trim())) return [];
  if (isAgentOwnerKey(options.ownerKey) || options.role === 'agent' || options.role === 'sync') {
    return ['-NoLogo', '-NoProfile'];
  }
  return [];
}

/**
 * The provenance tag a session created by a project window that has no capsule of its own
 * carries: the project that window verified, and the workspace it attached.
 *
 * Two windows that both lack a capsule belong to two projects, and both would otherwise
 * fall back to the shared sentinel and see each other's terminals. The tag is derived from
 * the owner and the verified root, so it is stable across restarts and unique per project
 * workspace — two projects may attach the same directory, and their terminals must stay
 * separate even then. The `workspace:` prefix keeps it from colliding with a generated
 * capsule id or a user-named capsule.
 */
export function workspaceTerminalProvenance(ownerKey: string, workspacePath: string): string {
  return `workspace:${ownerKey}:${path.normalize(workspacePath)}`;
}

/**
 * What a viewer renders for one window: the sessions it may show, which one is
 * active, and that session's transcript.
 */
interface PersistedFragmentEntry {
  readonly parts: readonly Buffer[];
  readonly fragment: Buffer;
  readonly tailBlocks?: readonly EscapedTailBlock[];
  readonly lastSeq: number;
  readonly bufferBytes: number;
  readonly contentVersion: number;
  readonly materialized: string;
  readonly name: string;
  readonly cwd: string;
  readonly splitOf?: string;
  readonly capsuleId?: string;
  readonly ownerKey?: string;
  readonly cols: number;
  readonly rows: number;
  readonly state: 'running' | 'exited' | 'closed' | 'sleeping';
  readonly category?: string;
  readonly role?: SpaceTerminalRole;
  readonly idlePolicy?: TerminalIdlePolicy;
  readonly spaceTerminalId?: string;
  readonly restoredTailSource?: string;
  readonly restoredTailVersion?: number;
  readonly exitCode?: number;
  readonly exitedAt?: number;
}

function makePersistedFragmentEntry(
  fields: Omit<PersistedFragmentEntry, 'fragment'> & { fragment?: Buffer },
): PersistedFragmentEntry {
  let materializedFragment = fields.fragment;
  return {
    ...fields,
    get fragment(): Buffer {
      if (!materializedFragment) {
        materializedFragment = fields.parts.length === 1
          ? fields.parts[0]!
          : Buffer.concat(fields.parts);
      }
      return materializedFragment;
    },
  };
}

export interface TerminalSessionStateProjection {
  activeSessionId: string;
  sessions: SessionSummary[];
  splitSessionIds?: string[];
  snapshot: string;
  snapshotThroughSeq: number;
}

export class TerminalManager extends EventEmitter {
  private static instance: TerminalManager | any | undefined;
  private static constructionCount = 0;
  private sessions = new Map<string, Session>();
  private sessionGenerations = new Map<string, number>();
  private activeSessionId = '';
  private bridgeEndpoint: { port: number; host: string; pid: number } | null = null;
  private currentCwd = process.cwd();
  /**
   * The directory this process started in. `currentCwd` is process-wide mutable
   * state that a workspace switch rewrites for every window; this never changes,
   * so it is the only safe last-resort cwd for a window that has no verified
   * workspace of its own (inheriting the mutable one is how one project's
   * terminal opens in another project's directory).
   */
  private readonly initialCwd = process.cwd();
  private currentCapsuleId: string = DEFAULT_TERMINAL_CAPSULE_ID;
  /**
   * Workspace capsule of the window asking for a session right now. A window
   * passes its verified capsule into `startTerminal`/`createSession`, and every
   * record created inside that call is tagged with it instead of the process-wide
   * active capsule — which is a different window's workspace whenever two project
   * windows are open. Always cleared by the caller, so it can never leak forward.
   */
  private creationCapsuleId: string | undefined;
  /** The capsule a record created right now belongs to. */
  private get effectiveCreationCapsuleId(): string { return this.creationCapsuleId || this.currentCapsuleId; }
  /**
   * Window owner asking for a session right now. Mirrors {@link creationCapsuleId}: the window
   * passes its owner key into `startTerminal`/`createSession`, every record created inside that
   * call is stamped with it, and the caller clears it in a `finally` so it cannot leak forward
   * into another window's creation. Unlike the capsule, the owner decides visibility.
   */
  private creationOwnerKey: string | undefined;
  /** The owner a record created right now belongs to. */
  private get effectiveCreationOwnerKey(): string { return this.creationOwnerKey || DEFAULT_TERMINAL_OWNER_KEY; }
  private persistTimer: NodeJS.Timeout | null = null;
  /**
   * Monotonic deadline of the armed persistTimer; meaningful only while persistTimer is set. Node
   * timers run on the monotonic clock, so a wall-clock deadline could be defeated by a clock step:
   * a forward step would swallow a structural write, a backward step would postpone one.
   */
  private persistDueAt = 0;
  private isPersisting = false;
  private hasPendingPersist = false;
  private activePersistPromise: Promise<void> | null = null;
  private writeSequence = 0;
  private lastCols = 120;
  private lastRows = 30;
  private idCounters: Record<SessionIdPrefix, number> = { terminal: 0, split: 0 };
  private idCountersLoadedFrom = '';
  private isDisposed = false;
  private benchmarkChunkSeq = 0;
  private benchmarkChunkBytes = 0;
  private conptyFallbackLogged = false;
  /**
   * Set only by the terminal host daemon: shells start on a worker thread there, so ConPTY's
   * synchronous startup never stalls the RPC loop every window waits on. `null` spawns inline.
   */
  private ptyWorkerHost: PtyWorkerHost | null = null;
  private conptyFailed = false;
  // Sessions whose transcript changed since the last confirmed disk write.
  // persistAsync/persistSync re-serialize only dirty (or field-changed) sessions
  // and reuse the cached JSON fragment for the rest; the set is cleared only
  // after the file write is confirmed so a crash mid-write loses nothing.
  private dirtySessionIds = new Set<string>();
  // Key of the last reported state-write failure; empty while writes succeed.
  private lastPersistFailure = '';
  // Key of the last reported per-session serialize failure, deduplicated per session.
  private lastSessionPersistFailures = new Map<string, string>();
  private persistedFragments = new Map<string, PersistedFragmentEntry>();
  private readonly defaultSerializeSessionFragment: (s: Session) => Buffer;
  private coldSweepTimer: NodeJS.Timeout | null = null;
  private pauseFailsafeTimeoutMs = PTY_PAUSE_FAILSAFE_TIMEOUT_MS;
  // True once any session record existed this run. Persisting an empty session
  // list is only meaningful after that point; before it, an empty write would
  // wipe a state file the fresh instance has not restored yet.
  private hadAnySessions = false;
  // Same-clock emit stamps for ack-latency measurement, keyed per session so
  // per-generation seq restarts cannot collide across sessions. Only populated
  // while benchmark mode is enabled.
  private emitTimeMs = new Map<string, Map<number, number>>();

  private supportsConpty(): boolean {
    if (process.platform !== 'win32') return false;
    const override = process.env.ANTIFAN_USE_CONPTY;
    if (override === '0') return false;
    if (override !== '1' && !DEFAULT_USE_CONPTY) return false;
    try {
      const match = /(\d+)\.(\d+)\.(\d+)/.exec(os.release());
      if (match && match[3]) {
        const build = parseInt(match[3], 10);
        return build >= 18309;
      }
    } catch {}
    return false;
  }

  /**
   * ConPTY sessions run on node-pty's bundled OpenConsole 1.23 rather than the inbox conhost.
   * Measured with 20 live agents: the inbox conhost delivered ~5.5x more, smaller reads (main
   * thread 24% -> 65% CPU) and crashed the process on exit; OpenConsole coalesces reads, cut
   * console-host CPU from 141% (winpty) to 1.3%, and echoes a keystroke in p50 0.5 ms vs 32 ms.
   * ANTIFAN_USE_CONPTY_DLL=0 returns to the inbox conhost.
   */
  private supportsConptyDll(): boolean {
    return process.platform === 'win32' && process.env.ANTIFAN_USE_CONPTY_DLL !== '0';
  }

  private subscribers = new Map<string, TerminalSubscriberState>();
  // Single canonical owner. Construction is private and only the composition root's
  // getInstance() may create the one TerminalManager; no module can spawn a second
  // owner with duplicate PTYs or an uncoordinated process tree. Tests may reset the
  // static field for isolation but each process still yields exactly one instance.
  private constructor() {
    super();
    this.setMaxListeners(50);
    this.defaultSerializeSessionFragment = this.serializeSessionFragment;
    TerminalManager.constructionCount++;
    if (TerminalManager.constructionCount > 1) {
      throw new Error(
        'TerminalManager: a second instance was constructed. The composition root owns ' +
          'the single canonical instance; duplicate owners are forbidden (dual-plane invariant).'
      );
    }
  }
  private getInitialSplitRows(parentRows = this.lastRows): number {
    return Math.max(MIN_SPLIT_TERMINAL_ROWS, Math.floor((parentRows || 30) * SPLIT_TERMINAL_FRACTION));
  }

  private statePath(): string {
    const dir = process.env.ANTIFAN_CONFIG_DIR || StorageLocations.getConfigDir();
    return path.join(dir, 'terminal-sessions.json');
  }

  /** Sidecar for the id counters; sits next to the sessions file so both follow the same config dir. */
  private idCountersPath(): string {
    return path.join(path.dirname(this.statePath()), 'terminal-id-counters.json');
  }

  /**
   * Where the OMP hook's run files live: `<data root>/runtime/runs`, the same directory
   * `leaderRunsDir()` reads. The config dir is not a reliable anchor for it: `ANTIFAN_CONFIG_DIR`
   * can point anywhere, independent of the data root, so the runtime dir is only a sibling of the
   * config dir by default. When the state path has been redirected away from the effective config
   * dir (an isolated instance or a test), the id space is isolated too, so the runs dir is taken
   * as the sibling of that redirected config dir instead of reading the live runtime dir.
   */
  runsDirPath(): string {
    const stateDir = path.resolve(path.dirname(this.statePath()));
    const effectiveConfigDir = path.resolve(process.env.ANTIFAN_CONFIG_DIR || StorageLocations.getConfigDir());
    if (stateDir === effectiveConfigDir) return path.join(StorageLocations.getRuntimeDir(), 'runs');
    return path.join(stateDir, '..', 'runtime', 'runs');
  }

  /** The Leader registry sits next to the sessions file (same config dir). */
  private leaderRegistryPath(): string {
    return path.join(path.dirname(this.statePath()), 'leader-terminals.json');
  }

  /**
   * Raises the in-memory counters to the highest numeric suffix among `ids`.
   * Returns true when a counter moved, so callers know the sidecar is stale.
   */
  private noteSessionIds(ids: Iterable<unknown>): boolean {
    let raised = false;
    for (const id of ids) {
      if (typeof id !== 'string') continue;
      const match = /^(terminal|split)-(\d+)$/.exec(id);
      if (!match) continue;
      const prefix = match[1] as SessionIdPrefix;
      const n = Number(match[2]);
      if (Number.isSafeInteger(n) && n > this.idCounters[prefix]) {
        this.idCounters[prefix] = n;
        raised = true;
      }
    }
    return raised;
  }

  /**
   * Loads the counters for the current config dir once: the sidecar value, raised by every id
   * the saved sessions file still names (a legacy install has no sidecar). A different state
   * path (test redirects) is a different id space and reloads from scratch.
   */
  private ensureIdCounters(): void {
    const sidecarPath = this.idCountersPath();
    if (this.idCountersLoadedFrom === sidecarPath) return;
    this.idCountersLoadedFrom = sidecarPath;
    this.idCounters = { terminal: 0, split: 0 };
    try {
      const value = JSON.parse(fs.readFileSync(sidecarPath, 'utf8')) as Partial<Record<SessionIdPrefix, unknown>>;
      for (const prefix of ['terminal', 'split'] as const) {
        const n = value?.[prefix];
        if (typeof n === 'number' && Number.isSafeInteger(n) && n > 0) this.idCounters[prefix] = n;
      }
    } catch {}
    let raised = false;
    try {
      const saved = JSON.parse(fs.readFileSync(this.statePath(), 'utf8'));
      const rows: unknown[] = Array.isArray(saved) ? saved : Array.isArray(saved?.sessions) ? saved.sessions : [];
      raised = this.noteSessionIds(rows.map(row => (row as { id?: unknown } | null)?.id)) || raised;
    } catch {}
    // Ids a past daemon already handed out may live on only in the Leader registry or in the
    // run files the OMP hook wrote; a fresh mint must stay above them or it would inherit that
    // terminal's worker gate and run card. A missing directory or file just means no floor.
    try {
      raised = this.noteSessionIds(idsFromRunFileNames(fs.readdirSync(this.runsDirPath()))) || raised;
    } catch {}
    try {
      const registry = JSON.parse(fs.readFileSync(this.leaderRegistryPath(), 'utf8')) as { leaders?: unknown; workers?: unknown } | null;
      const registryIds: unknown[] = [];
      if (Array.isArray(registry?.leaders)) registryIds.push(...registry.leaders);
      if (registry?.workers && typeof registry.workers === 'object') registryIds.push(...Object.keys(registry.workers));
      raised = this.noteSessionIds(registryIds) || raised;
    } catch {}
    if (raised) this.persistIdCounters();
  }

  /**
   * Written synchronously on every mint: the sessions file is debounced (5s), so a hard kill
   * inside that window must not let the next boot hand the same id to a different terminal.
   */
  private persistIdCounters(): void {
    const filePath = this.idCountersPath();
    const tempPath = `${filePath}.tmp-${process.pid}`;
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(tempPath, JSON.stringify(this.idCounters));
      fs.renameSync(tempPath, filePath);
    } catch (err) {
      console.warn('[terminal-manager] failed to persist terminal id counters:', err);
      try { fs.rmSync(tempPath, { force: true }); } catch {}
    }
  }

  /** Mints `terminal-N` / `split-N`; an id is never issued twice, even after its session closed. */
  private mintSessionId(prefix: SessionIdPrefix): string {
    this.ensureIdCounters();
    this.noteSessionIds(this.sessions.keys());
    const n = ++this.idCounters[prefix];
    this.persistIdCounters();
    return `${prefix}-${n}`;
  }
  private cleanOrphanedTempFiles(): void {
    try {
      const dir = path.dirname(this.statePath());
      if (!fs.existsSync(dir)) return;
      const files = fs.readdirSync(dir);
      for (const f of files) {
        if (f.startsWith('terminal-sessions.json.tmp-')) {
          try {
            fs.unlinkSync(path.join(dir, f));
          } catch {}
        }
      }
    } catch {}
  }

  /**
   * A persisted owner key of the retired `web` hub, or `project:<id>` of the control plane's
   * default lease project, names no window: the hub no longer exists and the default lease is
   * not a tenant. The row loses that stamp and reads as unattributed, so project adoption
   * decides where it lives instead of the control plane measuring it as a foreign terminal.
   */
  private sanitizeRestoredOwnerKeys(sessions: unknown[]): SavedSession[] {
    for (const item of sessions) {
      if (!item || typeof item !== 'object') continue;
      const row = item as { ownerKey?: unknown };
      if (typeof row.ownerKey !== 'string') continue;
      if (row.ownerKey === 'web' || row.ownerKey === `project:${CONTROL_PLANE_DEFAULT_PROJECT_ID}`) {
        delete row.ownerKey;
      }
    }
    return sessions as SavedSession[];
  }

  private readSavedSessions(): { activeSessionId?: string; lastCols?: number; lastRows?: number; sessions: SavedSession[] } {
    this.cleanOrphanedTempFiles();
    this.ensureIdCounters();
    try {
      const value = JSON.parse(fs.readFileSync(this.statePath(), 'utf8'));
      if (Array.isArray(value)) {
        this.seedIdCountersFromSaved(value);
        return { sessions: this.sanitizeRestoredOwnerKeys(value) };
      }
      if (value && Array.isArray(value.sessions)) {
        if (typeof value.lastCols === 'number' && value.lastCols >= 40) {
          this.lastCols = value.lastCols;
        }
        if (typeof value.lastRows === 'number' && value.lastRows >= MIN_TERMINAL_ROWS) {
          this.lastRows = value.lastRows;
        }
        this.seedIdCountersFromSaved(value.sessions);
        return {
          activeSessionId: value.activeSessionId,
          lastCols: value.lastCols,
          lastRows: value.lastRows,
          sessions: this.sanitizeRestoredOwnerKeys(value.sessions),
        };
      }
      return { sessions: [] };
    } catch {
      return { sessions: [] };
    }
  }

  /** A restored row's id stays spent even if the user closes it before the next mint. */
  private seedIdCountersFromSaved(rows: unknown[]): void {
    if (this.noteSessionIds(rows.map(row => (row as { id?: unknown } | null)?.id))) this.persistIdCounters();
  }

  /**
   * Serializes one session's persisted record, reusing the cached JSON fragment
   * when nothing the file stores has changed. The transcript is compared by the
   * cheap counters every producer maintains (lastSeq, bufferBytes) plus the
   * restored-tail reference — never by materializing the buffer, which would
   * Buffer.concat up to 4MB per session per persist. The remaining scalar
   * fields are compared by value so a rename/resize/capsule move on a clean
   * session still re-serializes.
   *
   * `restoredTail` is written for every record that has no live shell: for
   * those rows it carries the only surviving copy of the transcript, exactly
   * as it does for a sleeping session. For a live session it stays
   * display-only history and is never persisted — re-writing it would stack
   * one history banner per restart.
   */
  private serializeSessionFragmentEntry(s: Session): { entry: PersistedFragmentEntry; changed: boolean } {
    const cols = s.pendingCols || s.pty?.cols || this.lastCols || 120;
    const rows = s.pendingRows || s.pty?.rows || this.lastRows || 30;
    const state = s.state;
    const category = s.category;
    const isRecord = (s as unknown) instanceof SessionRecord;
    const restoredTailVersion = isRecord ? (s.pty ? -1 : s.restoredTailVersion) : undefined;
    const restoredTailSource = isRecord ? undefined : (s.pty ? undefined : s.restoredTail);
    const lastSeq = s.lastSeq || 0;
    const contentVersion = s.contentVersion ?? 0;
    // SessionRecord tracks every buffer mutation via contentVersion; never pin a multi-MB
    // materialized string inside the persist fragment cache. Plain mock objects without
    // contentVersion tracking still key on their raw buffer string.
    const materialized = isRecord ? '' : (s.materializedBuffer ?? (s.chunks && s.chunks.length > 0 ? '' : (s.buffer || '')));
    const cached = this.persistedFragments.get(s.id);
    if (
      cached &&
      cached.lastSeq === lastSeq &&
      cached.bufferBytes === s.bufferBytes &&
      cached.contentVersion === contentVersion &&
      cached.materialized === materialized &&
      cached.name === s.name &&
      cached.cwd === s.cwd &&
      cached.splitOf === s.splitOf &&
      cached.capsuleId === s.capsuleId &&
      cached.ownerKey === s.ownerKey &&
      cached.cols === cols &&
      cached.rows === rows &&
      cached.state === state &&
      cached.category === category &&
      cached.role === s.role &&
      cached.idlePolicy === s.idlePolicy &&
      cached.spaceTerminalId === s.spaceTerminalId &&
      cached.restoredTailSource === restoredTailSource &&
      cached.restoredTailVersion === restoredTailVersion &&
      cached.exitCode === s.exitCode &&
      cached.exitedAt === s.exitedAt
    ) {
      this.lastSessionPersistFailures.delete(s.id);
      return { entry: cached, changed: false };
    }

    const rawRestoredTail = s.pty ? undefined : s.restoredTail;
    const restoredTail = rawRestoredTail ? safeSliceTail(rawRestoredTail, MAX_PERSISTED_BYTES) : undefined;
    const hasChunks = Array.isArray(s.chunks) && s.chunks.length > 0;
    let parts: readonly Buffer[];
    let tailBlocks: readonly EscapedTailBlock[] | undefined;

    if (hasChunks && s.bufferBytes >= INCREMENTAL_PERSIST_THRESHOLD_BYTES) {
      const encoded = encodeTailIncremental(s.chunks, MAX_PERSISTED_BYTES, cached?.tailBlocks);
      const metaWithoutBuffer: Record<string, unknown> = {
        id: s.id,
        name: s.name,
        cwd: s.cwd,
        splitOf: s.splitOf,
        capsuleId: s.capsuleId,
        ownerKey: s.ownerKey,
        cols,
        rows,
        state,
        category,
        role: s.role,
        idlePolicy: s.idlePolicy,
        spaceTerminalId: s.spaceTerminalId,
        restoredTail,
        exitCode: s.exitCode,
        exitedAt: s.exitedAt,
      };
      parts = buildSessionFragmentParts(metaWithoutBuffer, encoded.escapedParts);
      tailBlocks = encoded.blocks;
    } else {
      const fragment = Buffer.from(JSON.stringify({
        id: s.id,
        name: s.name,
        cwd: s.cwd,
        // Slice the persisted tail straight off the chunk array: the buffer
        // getter's Buffer.concat materialization is never needed for a value
        // that is itself a bounded tail.
        buffer: hasChunks ? safeSliceTail(s.chunks, MAX_PERSISTED_BYTES) : safeSliceTail(s.buffer || '', MAX_PERSISTED_BYTES),
        splitOf: s.splitOf,
        capsuleId: s.capsuleId,
        ownerKey: s.ownerKey,
        cols,
        rows,
        state,
        category,
        role: s.role,
        idlePolicy: s.idlePolicy,
        spaceTerminalId: s.spaceTerminalId,
        restoredTail,
        exitCode: s.exitCode,
        exitedAt: s.exitedAt,
      }), 'utf8');
      parts = [fragment];
      tailBlocks = undefined;
    }

    const entry = makePersistedFragmentEntry({
      parts,
      tailBlocks,
      lastSeq,
      bufferBytes: s.bufferBytes,
      contentVersion,
      materialized,
      name: s.name,
      cwd: s.cwd,
      splitOf: s.splitOf,
      capsuleId: s.capsuleId,
      ownerKey: s.ownerKey,
      cols,
      rows,
      state,
      category,
      role: s.role,
      idlePolicy: s.idlePolicy,
      spaceTerminalId: s.spaceTerminalId,
      restoredTailSource,
      restoredTailVersion,
      exitCode: s.exitCode,
      exitedAt: s.exitedAt,
    });
    // Sleeping sessions with compressed transcripts must not keep a redundant ~1 MiB uncompressed
    // JSON fragment pinned in RAM after serialization.
    if (isRecord && s.state === 'sleeping' && s.compressedRestoredTail !== null) {
      this.persistedFragments.delete(s.id);
    } else {
      this.persistedFragments.set(s.id, entry);
    }
    this.lastSessionPersistFailures.delete(s.id);
    return { entry, changed: true };
  }

  private serializeSessionFragment(s: Session): Buffer {
    return this.serializeSessionFragmentEntry(s).entry.fragment;
  }

  /**
   * Builds the state-file body by hand so clean sessions contribute their
   * cached fragment verbatim instead of a fresh JSON.stringify of the whole
   * payload. Also drops fragment cache entries for sessions that no longer
   * exist so the map cannot leak across closes.
   */
  private serializePersistPayload(failedSessionIds?: Set<string>): Buffer {
    const fragments: Array<Buffer | readonly Buffer[]> = [];
    const useDefault = this.serializeSessionFragment === this.defaultSerializeSessionFragment;
    for (const s of this.sessions.values()) {
      const previous = this.persistedFragments.get(s.id);
      try {
        if (useDefault) {
          fragments.push(this.serializeSessionFragmentEntry(s).entry.parts);
        } else {
          fragments.push(this.serializeSessionFragment(s));
        }
      } catch (err) {
        failedSessionIds?.add(s.id);
        this.reportSessionPersistFailure('sync', s.id, err);
        if (previous) fragments.push(previous.parts);
      }
    }
    return Buffer.concat(this.assemblePersistPayload(fragments));
  }

  /**
   * The background-write form of serializePersistPayload. Re-serializing one
   * dirty session is a ~1MB tail concat + stringify + encode (tens of ms), and
   * a busy host has several dirty at once; yielding after each fresh fragment
   * keeps any single block short so queued keystrokes still reach their PTY.
   * A session closed during a yield is left out, and one opened during it is
   * picked up by the persist it scheduled itself.
   */
  private async serializePersistPayloadAsync(
    expectedWriteSequence?: number,
    failedSessionIds?: Set<string>,
    serializedSnapshots?: Map<string, { lastSeq: number; bufferBytes: number; contentVersion: number }>,
  ): Promise<Buffer[] | null> {
    const serialized: Array<{ session: Session; parts: readonly Buffer[] }> = [];
    const useDefault = this.serializeSessionFragment === this.defaultSerializeSessionFragment;
    for (const s of Array.from(this.sessions.values())) {
      if (expectedWriteSequence !== undefined && this.writeSequence !== expectedWriteSequence) {
        return null;
      }
      if (this.sessions.get(s.id) !== s) continue;
      const previous = this.persistedFragments.get(s.id);
      const snapshot = {
        lastSeq: s.lastSeq || 0,
        bufferBytes: s.bufferBytes,
        contentVersion: s.contentVersion ?? 0,
      };
      let parts: readonly Buffer[] | null = null;
      let changed = false;
      let failed = false;
      try {
        if (useDefault) {
          const result = this.serializeSessionFragmentEntry(s);
          parts = result.entry.parts;
          changed = result.changed;
        } else {
          const previousFragment = previous?.fragment;
          const fragment = this.serializeSessionFragment(s);
          parts = [fragment];
          changed = fragment !== previousFragment;
        }
        serializedSnapshots?.set(s.id, snapshot);
      } catch (err) {
        failed = true;
        failedSessionIds?.add(s.id);
        this.reportSessionPersistFailure('async', s.id, err);
        if (previous) parts = previous.parts;
      }
      if (parts !== null) {
        serialized.push({ session: s, parts });
      }
      if (changed || failed) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    }
    if (expectedWriteSequence !== undefined && this.writeSequence !== expectedWriteSequence) {
      return null;
    }
    return this.assemblePersistPayload(
      serialized.filter(({ session }) => this.sessions.get(session.id) === session).map(({ parts }) => parts),
    );
  }

  /**
   * The state-file body as ordered parts. The background write streams them to disk as they are,
   * so it never allocates one copy of the whole file (tens of MB with many busy sessions) only to
   * write it out once; the synchronous shutdown flush concatenates them.
   */
  private assemblePersistPayload(fragments: ReadonlyArray<Buffer | readonly Buffer[]>): Buffer[] {
    for (const id of this.persistedFragments.keys()) {
      if (!this.sessions.has(id)) this.persistedFragments.delete(id);
    }
    for (const id of this.lastSessionPersistFailures.keys()) {
      if (!this.sessions.has(id)) this.lastSessionPersistFailures.delete(id);
    }
    // Compact JSON: the state file is machine-read on restore, and pretty
    // printing a multi-MB buffer string only burns main-thread time.
    const parts: Buffer[] = [Buffer.from(
      `{"activeSessionId":${JSON.stringify(this.activeSessionId)},` +
      `"lastCols":${this.lastCols || 120},"lastRows":${this.lastRows || 30},` +
      `"sessions":[`,
      'utf8',
    )];
    const comma = Buffer.from(',', 'utf8');
    fragments.forEach((fragment, index) => {
      if (index > 0) parts.push(comma);
      if (Buffer.isBuffer(fragment)) {
        parts.push(fragment);
      } else {
        for (const part of fragment) {
          parts.push(part);
        }
      }
    });
    parts.push(Buffer.from(']}', 'utf8'));
    return parts;
  }

  /**
   * Marks the sessions covered by a confirmed write as clean. Entries dirtied
   * after the snapshot was taken are left set so the next write re-serializes
   * them; the field comparison in serializeSessionFragment is the backstop for
   * any mutation that never went through the dirty set.
   */
  private clearDirtySessions(
    dirtySnapshot: Set<string>,
    failedSessionIds?: Set<string>,
    serializedSnapshots?: Map<string, { lastSeq: number; bufferBytes: number; contentVersion: number }>,
  ): void {
    for (const id of dirtySnapshot) {
      if (failedSessionIds?.has(id)) continue;
      const snapshot = serializedSnapshots?.get(id);
      const live = snapshot ? this.sessions.get(id) : undefined;
      if (
        snapshot &&
        live &&
        (
          (live.lastSeq || 0) !== snapshot.lastSeq ||
          live.bufferBytes !== snapshot.bufferBytes ||
          (live.contentVersion ?? 0) !== snapshot.contentVersion
        )
      ) {
        // Mutated while yielding or writing to disk: keep dirty for the next pass.
        this.dirtySessionIds.add(id);
        continue;
      }
      this.dirtySessionIds.delete(id);
    }
    // A confirmed write re-arms the failure report: the next failure is news again.
    if (!failedSessionIds || failedSessionIds.size === 0) {
      this.lastPersistFailure = '';
    }
  }

  private reportSessionPersistFailure(mode: 'async' | 'sync', sessionId: string, err: unknown): void {
    const error = err as { code?: unknown; message?: unknown } | null | undefined;
    const code = typeof error?.code === 'string' ? error.code : '';
    const message = typeof error?.message === 'string' ? error.message : String(err);
    const key = `${mode}:${code}:${message}`;
    if (this.lastSessionPersistFailures.get(sessionId) === key) return;
    this.lastSessionPersistFailures.set(sessionId, key);
    console.warn(`[terminal-manager] session ${sessionId} serialize failed (${mode}${code ? `, ${code}` : ''}): ${message}`);
  }

  /**
   * Reports a failed state write on the console, once per distinct error until a write succeeds.
   * Not the lifecycle journal: the terminal daemon process imports this class too, and must not
   * write or rotate the Main process's log.
   */
  private reportPersistFailure(mode: 'async' | 'sync', err: unknown): void {
    const error = err as { code?: unknown; message?: unknown } | null | undefined;
    const code = typeof error?.code === 'string' ? error.code : '';
    const message = typeof error?.message === 'string' ? error.message : String(err);
    const key = `${mode}:${code}:${message}`;
    if (key === this.lastPersistFailure) return;
    this.lastPersistFailure = key;
    console.warn(`[terminal-manager] state write failed (${mode}${code ? `, ${code}` : ''}): ${message}`);
  }

  private async persistAsync(): Promise<void> {
    if (this.isDisposed || (this.sessions.size === 0 && !this.hadAnySessions)) {
      return this.activePersistPromise || Promise.resolve();
    }
    if (this.isPersisting) {
      this.hasPendingPersist = true;
      return this.activePersistPromise || Promise.resolve();
    }
    this.isPersisting = true;
    const currentSeq = ++this.writeSequence;
    let currentJob: Promise<void> | null = null;
    currentJob = (async () => {
      const filePath = this.statePath();
      const tempPath = `${filePath}.tmp-async-${currentSeq}-${Date.now()}`;
      // Snapshot before serializing: sessions dirtied while the write is in
      // flight must stay dirty so the next pass re-serializes them.
      const dirtySnapshot = new Set(this.dirtySessionIds);
      const failedSessionIds = new Set<string>();
      const serializedSnapshots = new Map<string, { lastSeq: number; bufferBytes: number; contentVersion: number }>();
      try {
        await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
        const serialized = await this.serializePersistPayloadAsync(currentSeq, failedSessionIds, serializedSnapshots);
        if (!serialized) {
          return;
        }
        await fs.promises.writeFile(tempPath, serialized);
        if (this.writeSequence === currentSeq) {
          try {
            await fs.promises.rename(tempPath, filePath);
            this.clearDirtySessions(dirtySnapshot, failedSessionIds, serializedSnapshots);
          } catch {
            // Windows safe fallback: write directly to target file ONLY if sequence is still current
            if (this.writeSequence === currentSeq) {
              await fs.promises.writeFile(filePath, serialized);
              this.clearDirtySessions(dirtySnapshot, failedSessionIds, serializedSnapshots);
            }
            await fs.promises.unlink(tempPath).catch(() => {});
          }
          if (this.writeSequence !== currentSeq) {
            this.schedulePersist();
          }
        } else {
          await fs.promises.unlink(tempPath).catch(() => {});
        }
      } catch (err) {
        this.reportPersistFailure('async', err);
        await fs.promises.unlink(tempPath).catch(() => {});
      } finally {
        this.isPersisting = false;
        if (currentJob && this.activePersistPromise === currentJob) {
          this.activePersistPromise = null;
        }
        if (this.hasPendingPersist && this.writeSequence === currentSeq) {
          this.hasPendingPersist = false;
          this.schedulePersist();
        }
      }
    })();
    this.activePersistPromise = currentJob;
    return currentJob;
  }

  public persistSync(): void {
    if (this.isDisposed || (this.sessions.size === 0 && !this.hadAnySessions)) return;
    this.writePersistSync();
  }

  /**
   * The raw state flush. `dispose()` calls this directly because it marks the
   * manager disposed before draining — the public guard must stay a guard for
   * ordinary callers without starving the shutdown write.
   */
  private writePersistSync(): void {
    if (this.sessions.size === 0 && !this.hadAnySessions) return;
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    this.hasPendingPersist = false;
    this.activePersistPromise = null;
    const currentSeq = ++this.writeSequence;
    const filePath = this.statePath();
    const tempPath = `${filePath}.tmp-sync-${currentSeq}-${Date.now()}`;
    const dirtySnapshot = new Set(this.dirtySessionIds);
    const failedSessionIds = new Set<string>();
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const serialized = this.serializePersistPayload(failedSessionIds);
      try {
        fs.writeFileSync(tempPath, serialized);
        fs.renameSync(tempPath, filePath);
        this.clearDirtySessions(dirtySnapshot, failedSessionIds);
      } catch {
        // Windows safe fallback: write directly to target file if rename throws (locked / AV / EPERM)
        fs.writeFileSync(filePath, serialized);
        this.clearDirtySessions(dirtySnapshot, failedSessionIds);
        try {
          if (fs.existsSync(tempPath)) {
            fs.unlinkSync(tempPath);
          }
        } catch {}
      }
    } catch (err) {
      this.reportPersistFailure('sync', err);
      try {
        if (fs.existsSync(tempPath)) {
          fs.unlinkSync(tempPath);
        }
      } catch {}
    }
  }
  private persist(): void {
    this.schedulePersist();
  }

  /**
   * Arms the debounced write. An armed timer is only ever pulled earlier, never pushed later: output
   * arriving every few ms must not postpone its own write forever, and a structural change made
   * while a transcript-only write is pending must still land within STRUCTURAL_PERSIST_DELAY_MS.
   */
  private schedulePersist(sessionId?: string, delayMs = STRUCTURAL_PERSIST_DELAY_MS): void {
    if (this.isDisposed) return;
    if (sessionId) this.dirtySessionIds.add(sessionId);
    const dueAt = Date.now() + delayMs;
    if (this.persistTimer) {
      if (this.persistDueAt <= dueAt) return;
      clearTimeout(this.persistTimer);
    }
    this.persistDueAt = dueAt;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      this.persistAsync();
    }, delayMs);
    this.persistTimer.unref?.();
  }

  public static getInstance(): TerminalManager { return this.instance ??= new TerminalManager(); }
  public static setInstance(inst: TerminalManager | any): void { this.instance = inst; }
  public setCwd(cwd: string): void { this.currentCwd = cwd; }
  /**
   * Pin every PTY spawned by this instance to this instance's own bridge endpoint.
   * A terminal-launched agent must attach to the instance that owns the terminal,
   * never to whichever instance last wrote a shared discovery mirror.
   */
  public setBridgeEndpoint(endpoint: { port: number; host: string; pid: number } | null): void {
    this.bridgeEndpoint = endpoint;
  }
  /**
   * Start shells on a worker thread from now on. Called once by the terminal host daemon before it
   * serves; the in-process manager keeps spawning inline.
   */
  public usePtyWorker(log?: (message: string) => void): void {
    if (this.isDisposed || this.ptyWorkerHost) return;
    this.ptyWorkerHost = new PtyWorkerHost(log);
  }
  public getCurrentCwd(): string { return this.currentCwd; }
  /** The immutable process-start directory; see {@link initialCwd}. */
  public getDefaultCwd(): string { return this.initialCwd; }
  /**
   * Point the manager at a workspace capsule, adopting `targetSessionId` when it may, and answer
   * the session this switch made active: the window that asked shows exactly that row next.
   */
  public setCapsule(capsuleId: string, cwd?: string, targetSessionId?: string): string {
    this.currentCapsuleId = capsuleId || DEFAULT_TERMINAL_CAPSULE_ID;
    if (cwd) this.currentCwd = cwd;

    // A running shell keeps the workspace identity it was created in: this switch may only adopt
    // a session that already belongs to this capsule (or has no capsule yet). Adopting a foreign
    // session re-parented a live shell into another project's workspace and typed `Set-Location`
    // into it mid-command, which is how one project's agent ended up prompting in another
    // project's terminal. A foreign target is left completely untouched; the branch below then
    // resolves the session this capsule already owns, or spawns one dedicated to it.
    const target = targetSessionId ? this.sessions.get(targetSessionId) : undefined;
    const mayAdopt = target !== undefined
      && (!target.capsuleId || target.capsuleId === this.currentCapsuleId);
    if (mayAdopt && target) {
      // User explicitly targeted a specific session for this capsule/workspace folder.
      // Adopting IS the touch that resolves the session's shell: a restored
      // record gets its PTY here, the same way a tab click materializes it.
      const live = target.state === 'sleeping'
        ? target
        : (this.materializeOnTouch(target.id) || target);
      live.capsuleId = this.currentCapsuleId;
      if (cwd && !live.disposed) {
        const oldCwd = live.cwd;
        live.cwd = cwd;
        if (oldCwd !== cwd) {
          const isWin = process.platform === 'win32';
          const cdCmd = isWin ? `Set-Location -LiteralPath "${cwd}"\r\n` : `cd "${cwd}"\n`;
          try { live.pty?.write(cdCmd); } catch {}
        }
      }
      this.activeSessionId = target.id;
    } else {
      // Find an existing active/base session belonging to this capsule
      const matching = [...this.sessions.values()].find(s => !s.splitOf && s.capsuleId === this.currentCapsuleId);
      if (matching) {
        // Adopting the capsule's own row is the activation touch: a restored
        // record gets its shell now; a sleeping row stays asleep for a plain
        // capsule switch — the user's tab click wakes it.
        if (matching.state !== 'sleeping') this.materializeOnTouch(matching.id);
        this.activeSessionId = matching.id;
      } else if (this.sessions.size > 0) {
        // Live sessions exist for other capsules, but none for this capsule: spawn a new dedicated session
        const id = this.nextTerminalId();
        this.activeSessionId = id;
        this.spawn(id, this.currentCwd);
      } else {
        // No live sessions at all: restore from saved sessions or spawn fresh.
        // Spawning every saved session costs one Windows PTY each (150-800ms
        // measured), so only the tab the user lands on gets its shell here;
        // every other row comes back shell-free and materializes on first
        // touch through ensureSessionPty.
        const { activeSessionId: savedActiveId, sessions: saved } = this.readSavedSessions();
        const baseSessions = saved.filter(item => !item.splitOf);
        if (baseSessions.length > 0) {
          const matchingSaved = baseSessions.find(item => (item.capsuleId || this.currentCapsuleId) === this.currentCapsuleId);
          const savedActiveEntry = savedActiveId ? saved.find(item => item.id === savedActiveId) : undefined;
          const savedBaseId = savedActiveEntry ? (savedActiveEntry.splitOf || savedActiveEntry.id) : undefined;
          // The caller's explicit target also resolves to its base row: a split id
          // lands on the tab that owns it, and only a target the save actually
          // contains may redirect the eager spawn.
          const targetSavedEntry = targetSessionId ? saved.find(item => item.id === targetSessionId) : undefined;
          const targetBaseId = targetSavedEntry ? (targetSavedEntry.splitOf || targetSavedEntry.id) : undefined;
          const activeBaseId = (targetBaseId && baseSessions.some(item => item.id === targetBaseId))
            ? targetBaseId
            : (matchingSaved
              ? matchingSaved.id
              : (savedBaseId && baseSessions.some(item => item.id === savedBaseId)
                ? savedBaseId
                : baseSessions[0]!.id));

          for (const item of baseSessions) {
            if (item.state === 'sleeping') {
              // A session the user put to sleep before quitting comes back asleep:
              // restoring it must not cost a shell, not even for the landing tab.
              this.restoreShellFreeSession(item, 'sleeping', item.cols, item.rows, MIN_TERMINAL_ROWS);
            } else if (item.state === 'exited' || item.state === 'closed') {
              // A tab whose shell had already died comes back as a transcript:
              // its content and exit status, and zero processes.
              this.restoreShellFreeSession(item, 'exited', item.cols, item.rows, MIN_TERMINAL_ROWS);
            } else if (item.id === activeBaseId) {
              const s = this.spawn(
                item.id,
                item.cwd || this.currentCwd,
                item.restoredTail || item.buffer || '',
                item.cols,
                item.rows,
                MIN_TERMINAL_ROWS,
                undefined,
                undefined,
                undefined,
                { ownerKey: item.ownerKey, role: sanitizeRoleMeta(item).role },
              );
              s.name = item.name || s.name;
              s.capsuleId = item.capsuleId || this.currentCapsuleId;
              s.ownerKey = item.ownerKey;
              s.category = item.category;
              this.restoreRoleMeta(s, item);
            } else {
              // Background tabs stay shell-free records: their transcript is
              // available immediately, their PTY materializes on first touch.
              const s = this.reserveRestoredSession(item, item.cols, item.rows, MIN_TERMINAL_ROWS);
              s.capsuleId = item.capsuleId || this.currentCapsuleId;
              s.ownerKey = item.ownerKey;
            }
          }
          const splitSessions = saved.filter(item => item.splitOf && this.sessions.has(item.splitOf));
          for (const item of splitSessions) {
            const parent = item.splitOf ? this.sessions.get(item.splitOf) : undefined;
            const parentRows = parent?.pty?.rows || parent?.pendingRows;
            const initialRows = item.rows || this.getInitialSplitRows(parentRows || this.lastRows);
            // A pane cannot outlive its parent's live shell, so a save that predates the
            // sleep cascade (or a parent parked while this pane still ran) restores the
            // pane asleep instead of resurrecting a shell under a parked tab. The same
            // holds for a pane under a shell that had already exited.
            if (item.state === 'sleeping' || parent?.state === 'sleeping') {
              this.restoreShellFreeSession(item, 'sleeping', item.cols, initialRows, MIN_SPLIT_TERMINAL_ROWS, item.splitOf, parent?.sessionGeneration);
            } else if (item.state === 'exited' || item.state === 'closed' || parent?.state === 'exited' || parent?.state === 'closed') {
              this.restoreShellFreeSession(item, 'exited', item.cols, initialRows, MIN_SPLIT_TERMINAL_ROWS, item.splitOf, parent?.sessionGeneration);
            } else if (item.splitOf === activeBaseId) {
              const s = this.spawn(
                item.id,
                item.cwd || this.currentCwd,
                item.restoredTail || item.buffer || '',
                item.cols,
                initialRows,
                MIN_SPLIT_TERMINAL_ROWS,
                item.splitOf,
                parent?.sessionGeneration,
                undefined,
                { ownerKey: item.ownerKey, role: sanitizeRoleMeta(item).role },
              );
              s.name = item.name || s.name;
              s.splitOf = item.splitOf;
              s.capsuleId = item.capsuleId || this.currentCapsuleId;
              s.ownerKey = item.ownerKey;
              s.category = item.category ?? parent?.category;
              this.restoreRoleMeta(s, item);
            } else {
              const s = this.reserveRestoredSession(item, item.cols, initialRows, MIN_SPLIT_TERMINAL_ROWS, item.splitOf, parent?.sessionGeneration);
              s.capsuleId = item.capsuleId || this.currentCapsuleId;
              s.ownerKey = item.ownerKey;
            }
          }


          if (targetSessionId && this.sessions.has(targetSessionId)) {
            this.activeSessionId = targetSessionId;
          } else if (matchingSaved && this.sessions.has(matchingSaved.id)) {
            this.activeSessionId = matchingSaved.id;
          } else if (savedActiveId && this.sessions.has(savedActiveId)) {
            const savedTarget = this.sessions.get(savedActiveId);
            this.activeSessionId = savedTarget?.splitOf || savedActiveId;
          } else {
            this.activeSessionId = baseSessions[0]?.id || '';
          }
        } else {
          const id = this.nextTerminalId();
          this.activeSessionId = id;
          this.spawn(id, this.currentCwd);
        }
      }
    }
    this.persist();
    this.emitSession();
    return this.activeSessionId;
  }

  /**
   * Move a live session onto another window owner.
   *
   * Every other path stamps an owner exactly once, at creation, and never again: ownership is what
   * decides which window's sidebar may show the row, so a silent re-stamp would move a running
   * shell out from under the user. This is the one call that is allowed to move it, because a
   * person explicitly asked for it — the terminal manager handing a row to the capsule it belongs to.
   *
   * The window owner and the workspace capsule move together, never separately: a row whose owner
   * and capsule disagree is a shell shown in one project's window while attributed to another
   * project's workspace. A project can exist without a workspace, so `capsuleId` is optional:
   * omitting it clears the old stamp as part of the move, while a present-but-empty value is still
   * refused because it would file the row under a nonexistent capsule. Global creation state
   * (`currentCapsuleId`/`currentCwd`) is deliberately untouched — this re-stamps existing records,
   * it does not adopt anything, so the calling window's next session still lands where it would have.
   *
   * A pane is a separate record with its own PTY, its own capsule AND its own owner, so moving only
   * the row that was addressed would leave a tab and its panes owned by two different windows. The
   * addressed id is therefore resolved to the base session first — the same shape `setCategory`
   * uses — and every pane of that tab is re-stamped with it, so assigning a pane moves its whole tab
   * and assigning a tab takes its panes along.
   *
   * Refuses an unknown or already-closed session with `false` and never throws: a refusal is an
   * answer the caller reports, not an error. An empty owner or a present-but-empty capsule is
   * refused too, since the first would file the row under nothing and the second would claim a
   * workspace the row is not in. A sleeping or exited session transfers like a running one — its tab
   * is still on screen, and the new owner needs the row to render it. One ordinary `'session'`
   * broadcast follows for the whole cascade, so both the window losing the rows and the window
   * gaining them re-render from a single push.
   */
  public transferSessionOwner(sessionId: string, ownerKey: string, capsuleId?: string): boolean {
    const direct = this.sessions.get(sessionId);
    if (!direct || direct.disposed || direct.state === 'closed') return false;
    const nextOwnerKey = typeof ownerKey === 'string' ? ownerKey.trim() : '';
    // A present-but-empty capsule would attribute the row to nothing; an absent one is
    // the canonical answer for a project with no workspace and clears the old stamp.
    const nextCapsuleId = capsuleId === undefined ? undefined : (typeof capsuleId === 'string' ? capsuleId.trim() : '');
    if (!nextOwnerKey || nextCapsuleId === '') return false;
    // A pane cannot outlive the tab it splits, so it may not be owned apart from it either: the
    // addressed id resolves to its base session, exactly as the category and sleep cascades do.
    const baseId = direct.splitOf || sessionId;
    const base = this.sessions.get(baseId) || direct;
    const affected: Session[] = [base];
    for (const split of this.sessions.values()) {
      if (split.splitOf === baseId) affected.push(split);
    }
    const moved = affected.filter(s => s.ownerKey !== nextOwnerKey || s.capsuleId !== nextCapsuleId);
    // Nothing to move: the tab and every pane already belong to the target. Not a failure — the
    // caller asked for a state that already holds — and not a reason to rewrite the file.
    if (moved.length === 0) return true;
    for (const s of moved) {
      s.ownerKey = nextOwnerKey;
      s.capsuleId = nextCapsuleId;
      this.dirtySessionIds.add(s.id);
    }
    // The debounced writer is the same one the category/sleep mutations use, and it goes through
    // serializeSessionFragment: the owner is a persisted field (the restore stamps read it back
    // verbatim), so a transfer that never reached the file would come back owned by the old window.
    // This marks the base dirty and arms the write; the panes were marked in the loop above.
    this.schedulePersist(baseId);
    this.emitSession();
    return true;
  }

  /**
   * Creates the session record (transcript, generation, identity) without a shell.
   * Restoring several Windows PTYs in one loop blocked the main thread for 3.5-7.9s
   * (measured: 150-800ms per spawn), so every restored session starts life as one
   * of these records and mints its shell on first touch via ensureSessionPty.
   */
  private createSessionRecord(
    id: string,
    cwd: string,
    restoredBuffer: string,
    initialCols: number | undefined,
    initialRows: number | undefined,
    minimumRows: number,
    parentSessionId: string | undefined,
    generation: number,
    parentGeneration?: number,
  ): Session {
    const s = new SessionRecord({
      id,
      name: `Terminal ${id.replace('terminal-', '')}`,
      cwd,
      pty: null,
      // The recovered transcript is display-only history: it renders once
      // behind a separator via composeTranscript and is never persisted again.
      restoredTail: restoredBuffer ? safeSliceTail(restoredBuffer, MAX_TRANSCRIPT_BYTES) : undefined,
      capsuleId: this.effectiveCreationCapsuleId,
      ownerKey: this.effectiveCreationOwnerKey,
      disposed: false,
      sessionGeneration: generation,
      state: 'running',
      pendingCols: initialCols || this.lastCols || 120,
      pendingRows: initialRows || this.lastRows || 30,
      pendingMinimumRows: minimumRows,
      pendingParentId: parentSessionId,
      pendingParentGeneration: parentGeneration,
    });
    this.sessions.set(id, s);
    this.hadAnySessions = true;
    this.ensureColdSweepTimer();
    return s;
  }

  private reserveRestoredSession(
    item: SavedSession,
    initialCols: number | undefined,
    initialRows: number | undefined,
    minimumRows: number,
    parentSessionId?: string,
    parentGeneration?: number,
  ): Session {
    const generation = (this.sessionGenerations.get(item.id) || 0) + 1;
    this.sessionGenerations.set(item.id, generation);
    const effectiveCols = initialCols || item.cols;
    const effectiveRows = initialRows || item.rows;
    const s = this.createSessionRecord(
      item.id,
      item.cwd || this.currentCwd,
      item.restoredTail ?? item.buffer ?? '',
      effectiveCols,
      effectiveRows,
      minimumRows,
      parentSessionId,
      generation,
      parentGeneration,
    );
    s.name = item.name || s.name;
    s.splitOf = item.splitOf;
    s.capsuleId = item.capsuleId || this.effectiveCreationCapsuleId;
    s.ownerKey = item.ownerKey;
    s.category = item.category;
    this.restoreRoleMeta(s, item);
    s.restoredPendingPty = true;
    s.compressRestoredTail(RESTORED_TAIL_COMPRESS_THRESHOLD_BYTES);
    return s;
  }

  /**
   * Carry a saved row's role metadata onto its record. The file is user-writable, so only values
   * the setters themselves could have produced survive; anything else restores as "no role".
   */
  private restoreRoleMeta(s: Session, item: SavedSession): void {
    const meta = sanitizeRoleMeta(item);
    s.role = meta.role;
    s.idlePolicy = meta.idlePolicy;
    s.spaceTerminalId = meta.spaceTerminalId;
  }

  /**
   * Restores a session that comes back without a shell: a tab the user put to
   * sleep (`'sleeping'`) or a tab whose shell had already died (`'exited'`).
   * The record, its generation, its category and its whole transcript come
   * back, so the tab renders instantly and costs no process. The generation
   * is reserved here so a later wake reuses it and the
   * `${terminalId}@${generation}` affinity key never migrates.
   */
  private restoreShellFreeSession(
    item: SavedSession,
    state: 'sleeping' | 'exited',
    initialCols: number | undefined,
    initialRows: number | undefined,
    minimumRows: number,
    parentSessionId?: string,
    parentGeneration?: number,
  ): Session {
    const generation = (this.sessionGenerations.get(item.id) || 0) + 1;
    this.sessionGenerations.set(item.id, generation);
    const effectiveCols = initialCols || item.cols;
    const effectiveRows = initialRows || item.rows;
    // A shell-free record keeps its transcript in `restoredTail`; `buffer` is
    // the fallback for a file written before that field existed. Bound to
    // MAX_PERSISTED_BYTES so a restored sleeping/exited tab never bloats heap.
    const rawTranscript = item.restoredTail ?? item.buffer ?? '';
    const transcript = rawTranscript ? safeSliceTail(rawTranscript, MAX_PERSISTED_BYTES) : '';
    const s = this.createSessionRecord(
      item.id,
      item.cwd || this.currentCwd,
      transcript,
      effectiveCols,
      effectiveRows,
      minimumRows,
      parentSessionId,
      generation,
      parentGeneration,
    );
    s.name = item.name || s.name;
    s.splitOf = item.splitOf;
    s.capsuleId = item.capsuleId || this.effectiveCreationCapsuleId;
    s.ownerKey = item.ownerKey;
    s.category = item.category;
    this.restoreRoleMeta(s, item);
    s.state = state;
    if (state === 'sleeping') {
      s.sleptAt = Date.now();
    } else {
      s.exitCode = item.exitCode;
      s.exitedAt = item.exitedAt;
      // A dead shell still resolves like every restored one: the first touch
      // (write, resize, attach) mints a fresh shell in the same cwd — typing
      // is how a user revives an exited tab.
      s.restoredPendingPty = true;
    }
    s.compressRestoredTail(RESTORED_TAIL_COMPRESS_THRESHOLD_BYTES);
    return s;
  }

  /**
   * Guarantees the session has a live shell, materializing a shell-free
   * restored record on demand. Returns the live record (the reserved record
   * is replaced by the spawned one, which is bound to the PTY's data/exit
   * subscriptions).
   */
  private ensureSessionPty(id: string): Session | undefined {
    // Disposal is authoritative over materialization: once dispose() begins, no
    // in-flight restore may mint a PTY that would outlive teardown.
    if (this.isDisposed) return undefined;
    const reserved = this.sessions.get(id);
    if (!reserved || reserved.disposed) return undefined;
    if (reserved.pty) return reserved;
    let live: Session;
    try {
      live = this.spawn(
        id,
        reserved.cwd,
        reserved.restoredTail || reserved.buffer || '',
        reserved.pendingCols,
        reserved.pendingRows,
        reserved.pendingMinimumRows || MIN_TERMINAL_ROWS,
        reserved.pendingParentId,
        reserved.pendingParentGeneration,
        reserved.sessionGeneration,
        { ownerKey: reserved.ownerKey, role: reserved.role },
      );
    } catch {
      return this.sessions.get(id) || reserved;
    }
    // The spawned record carries the restored transcript in restoredTail
    // (passed as restoredBuffer); identity fields are re-applied so tabs,
    // splits and capsule membership survive. Any live output the reserved
    // record accumulated is carried over so nothing is dropped.
    live.name = reserved.name;
    live.splitOf = reserved.splitOf;
    live.capsuleId = reserved.capsuleId;
    live.ownerKey = reserved.ownerKey;
    live.category = reserved.category;
    // The reserved record carries the restored role; the spawned one must not lose it.
    live.role = reserved.role;
    live.idlePolicy = reserved.idlePolicy;
    live.spaceTerminalId = reserved.spaceTerminalId;
    live.lastSeq = reserved.lastSeq || 0;
    if (reserved.chunks && reserved.chunks.length > 0) {
      live.chunks = [...reserved.chunks];
      live.bufferBytes = reserved.bufferBytes;
    } else if (reserved.buffer) {
      live.buffer = reserved.buffer;
      live.bufferBytes = reserved.bufferBytes;
    }
    return live;
  }

  /**
   * The touch path every read/attach route shares: a record restored without
   * a shell (`restoredPendingPty`) is materialized through ensureSessionPty;
   * anything else — a live session, a sleeping tab, a record that simply
   * holds no PTY — is returned as-is so reads can never mint shells on rows
   * that were never restored in the first place.
   */
  private materializeOnTouch(id: string): Session | undefined {
    const s = this.sessions.get(id);
    if (!s || s.disposed || s.state === 'sleeping' || s.pty || !s.restoredPendingPty) {
      return s;
    }
    return this.ensureSessionPty(id) || this.sessions.get(id);
  }

  private spawn(id: string, cwd: string, restoredBuffer = '', initialCols?: number, initialRows?: number, minimumRows = MIN_TERMINAL_ROWS, parentSessionId?: string, parentGeneration?: number, reservedGeneration?: number, spawnMeta?: { ownerKey?: string; role?: SpaceTerminalRole }): Session {
    // The only PTY mint in this class. Throwing here — rather than minting a
    // shell no live manager will ever deliver or kill — is what keeps an
    // in-flight materialization from becoming an orphan after dispose().
    if (this.isDisposed) {
      throw new CapabilityError('RUNTIME_DRAINING', 'TerminalManager is disposed; no new PTY may be spawned');
    }
    let validCwd = cwd || this.currentCwd;
    try {
      if (!validCwd || !fs.existsSync(validCwd) || !fs.statSync(validCwd).isDirectory()) {
        validCwd = process.cwd();
      }
    } catch {
      validCwd = process.cwd();
    }
    const shell = process.platform === 'win32' ? 'powershell.exe' : (process.env.SHELL || '/bin/bash');
    const effectiveOwnerKey = spawnMeta?.ownerKey ?? this.effectiveCreationOwnerKey;
    const shellArgs = buildTerminalShellArgs({ shell, ownerKey: effectiveOwnerKey, role: spawnMeta?.role });
    let child: pty.IPty;
    const cols = Math.max(parentSessionId ? MIN_SPLIT_TERMINAL_COLS : 40, initialCols || this.lastCols || 120);
    const rows = Math.max(minimumRows, initialRows || this.lastRows || 30);
    const scriptsDir = resolveScriptsDir();
    const pathDelimiter = process.platform === 'win32' ? ';' : ':';
    const currentPath = process.env.PATH || '';
    const envPath = scriptsDir ? (currentPath ? `${scriptsDir}${pathDelimiter}${currentPath}` : scriptsDir) : currentPath;
    // A deferred restore reserved this session's generation when it created the
    // record; reusing it keeps agent affinity and the renderer's chunk-generation
    // stream continuous when the shell actually starts.
    const generation = reservedGeneration !== undefined ? reservedGeneration : (this.sessionGenerations.get(id) || 0) + 1;
    this.sessionGenerations.set(id, generation);
    const affinitySessionId = parentSessionId || id;
    const affinityGeneration = String(parentGeneration !== undefined ? parentGeneration : generation);
    const terminalEnv = buildTerminalEnv({
      baseEnv: process.env,
      envPath,
      bridgeEndpoint: this.bridgeEndpoint,
      id,
      generation,
      affinitySessionId,
      affinityGeneration,
      parentSessionId,
    });
    const basePtyOptions: pty.IBasePtyForkOptions = {
      cols,
      rows,
      env: terminalEnv,
    };

    const spawnWithCwd = (options: pty.IPtyForkOptions | pty.IWindowsPtyForkOptions, targetCwd: string): pty.IPty => {
      try {
        return pty.spawn(shell, shellArgs, { ...options, cwd: targetCwd });
      } catch {
        return pty.spawn(shell, shellArgs, { ...options, cwd: os.homedir() });
      }
    };

    const canUseConpty = this.supportsConpty() && !this.conptyFailed;
    const spawnStart = isBenchmarkEnabled() ? performance.now() : 0;
    const useConptyDll = canUseConpty && this.supportsConptyDll();
    let usedConptyDll = false;
    let sessionRef: Session | null = null;
    const workerChild = this.ptyWorkerHost?.spawn(shell, {
      args: shellArgs,
      cols,
      rows,
      cwd: validCwd,
      env: terminalEnv,
      useConpty: canUseConpty,
      useConptyDll,
      fallbackCwd: os.homedir(),
      onConptyFailed: (message) => {
        if (!this.conptyFallbackLogged) {
          this.conptyFallbackLogged = true;
          console.warn('[antifan:terminal] ConPTY spawn failed, falling back to legacy winpty:', message);
        }
        this.conptyFailed = true;
        if (sessionRef) sessionRef.useConptyDll = false;
      },
    });
    if (workerChild) {
      child = workerChild;
      usedConptyDll = useConptyDll;
    } else if (canUseConpty) {
      try {
        child = spawnWithCwd(
          { ...basePtyOptions, useConpty: true, ...(useConptyDll ? { useConptyDll: true } : {}) } as pty.IWindowsPtyForkOptions,
          validCwd,
        );
        usedConptyDll = useConptyDll;
      } catch (err) {
        if (!this.conptyFallbackLogged) {
          this.conptyFallbackLogged = true;
          console.warn('[antifan:terminal] ConPTY spawn failed, falling back to legacy winpty:', err);
        }
        this.conptyFailed = true;
        child = spawnWithCwd({ ...basePtyOptions, useConpty: false }, validCwd);
      }
    } else {
      const legacyOptions: pty.IPtyForkOptions | pty.IWindowsPtyForkOptions = {
        ...basePtyOptions,
        ...(process.platform === 'win32' ? { useConpty: false } : {}),
      };
      child = spawnWithCwd(legacyOptions, validCwd);
    }
    applyShellPriority(child.pid);
    // The worker-hosted proxy carries no agent, so this only arms PTYs spawned on this thread.
    absorbConoutRelayErrors(child);
    settleConsoleListOnAgentExit(child);
    if (isBenchmarkEnabled()) {
      recordBenchmark({ surface: 'terminal', name: 'ptySpawn', value: performance.now() - spawnStart, extra: { sessionId: id, conpty: canUseConpty && !this.conptyFailed } });
    }
    const s = this.createSessionRecord(id, validCwd, restoredBuffer, cols, rows, minimumRows, parentSessionId, generation, parentGeneration);
    sessionRef = s;
    // The record must carry its own shell handle: `writeTo`/`resizeTo` route through it, teardown
    // kills it, and `ensureSessionPty` reads it to tell a live session from a restored shell-free one.
    s.pty = child;
    s.useConptyDll = usedConptyDll;
    // Worker-hosted PTYs answer OpenConsole's boot DA1 query inside pty-worker.
    const filterDa1 = !workerChild && usedConptyDll
      ? createConptyDllDa1Filter((reply) => child.write(reply))
      : null;
    const dataSub = child.onData(rawData => {
      if (s.disposed) return;
      const data = filterDa1 ? filterDa1(rawData) : rawData;
      if (!data) return;
      const dataBytes = Buffer.byteLength(data, 'utf8');
      if (isBenchmarkEnabled()) {
        this.benchmarkChunkSeq += 1;
        this.benchmarkChunkBytes += dataBytes;
        recordBenchmark({ surface: 'terminal', name: 'ptyData', value: dataBytes, extra: { sessionId: id, chunkSeq: this.benchmarkChunkSeq, totalBytes: this.benchmarkChunkBytes } });
      }
      this.appendData(s, data, dataBytes, TRANSCRIPT_PERSIST_DELAY_MS);
    });
    const exitSub = child.onExit(({ exitCode, signal }) => {
      if (s.disposed) return;
      this.clearAllPauseReasons(s, false);
      recordBenchmark({ surface: 'terminal', name: 'exit', extra: { sessionId: id, exitCode } });
      s.state = 'exited';
      s.exitCode = exitCode;
      s.exitSignal = typeof signal === 'number' ? signal : undefined;
      s.exitedAt = Date.now();
      const data = `\r\n[Process exited with code ${exitCode}]\r\n`;
      this.appendData(s, data);
      this.emit('exit', {
        sessionId: s.id,
        sessionGeneration: s.sessionGeneration,
        exitCode,
        signal,
        lastSeq: s.lastSeq,
        exitedAt: s.exitedAt,
      });
      this.emitSession();
    });
    s.dataSubscription = dataSub;
    s.exitSubscription = exitSub;
    this.sessions.set(id, s);
    return s;
  }
  private appendData(s: Session, data: string, dataBytes = Buffer.byteLength(data, 'utf8'), persistDelayMs = STRUCTURAL_PERSIST_DELAY_MS): void {
    if (s.disposed) return;
    // Track the alternate screen buffer so full-screen TUIs (vim/htop/less)
    // are never mistaken for a clear-screen repaint. ConPTY splits chunks mid
    // sequence (`…\x1b[?10` then `49h…`), so the scan runs over the previous
    // chunk's tail plus this one, and the longest sequence minus one byte is
    // retained. The last escape seen wins when both appear in one chunk: leaving
    // the alternate screen is what a viewer must observe, and a stale `true`
    // would silence the next clear-screen repaint.
    const prevAltScreen = Boolean(s.altScreen);
    const altScan = (s.altScreenScanTail || '') + data;
    s.altScreenScanTail = altScan.slice(-(ALT_SCREEN_SEQ_LENGTH - 1));
    let justLeftAltScreen = false;
    if (altScan.includes('\x1b[?1049')) {
      const entered = altScan.lastIndexOf(ALT_SCREEN_ON_SEQ);
      const left = altScan.lastIndexOf(ALT_SCREEN_OFF_SEQ);
      if (entered >= 0 || left >= 0) {
        s.altScreen = entered > left;
        if (!s.altScreen && (prevAltScreen || left > entered)) {
          justLeftAltScreen = true;
        }
      }
    }
    const win32Scan = (s.win32InputScanTail || '') + data;
    s.win32InputScanTail = win32Scan.slice(-(WIN32_INPUT_MODE_SEQ_LENGTH - 1));
    if (win32Scan.includes('\x1b[?9001')) {
      const entered = win32Scan.lastIndexOf(WIN32_INPUT_MODE_ON_SEQ);
      const left = win32Scan.lastIndexOf(WIN32_INPUT_MODE_OFF_SEQ);
      if (entered >= 0 || left >= 0) s.win32InputMode = entered > left;
    }
    if (!s.altScreen && s.win32InputMode === true && !s.useConptyDll) {
      const leakedKeystrokes = WIN32_INPUT_LEAKED_KEYSTROKE_RE.test(data);
      if (leakedKeystrokes || justLeftAltScreen) {
        try {
          s.pty?.write(WIN32_INPUT_MODE_OFF_SEQ);
        } catch {}
        s.win32InputMode = false;
        recordBenchmark({
          surface: 'terminal',
          name: 'win32InputRecovered',
          extra: { sessionId: s.id, reason: leakedKeystrokes ? 'leakedKeystroke' : 'altScreenExit' },
        });
        this.emit('terminal.win32InputRecovered', { sessionId: s.id });
      }
    }
    if (s.pendingClearScreen && !s.altScreen) {
      // The shell is repainting after cls/clear/Ctrl+L: drop the transcript and
      // the retained journal, and tell renderers to wipe scrollback too. The
      // seq counter stays monotonic — the renderer's lastRenderedSeq depends on it.
      //
      // The guard reads the state this instant, and that is deliberate: a chunk
      // that ends mid-sequence has not entered the alternate screen yet, and a
      // clear issued at the prompt applies to the chunk that arrives rather than
      // waiting for a sequence to finish. Deferring it to the end of the alternate
      // screen would turn a prompt-issued clear into a wipe of the full-screen
      // program's own output, which is the opposite of what the keystroke asked
      // for. Only a clear issued *while* the alternate screen is active is held
      // back, because there the program owns the screen and repaints it itself.
      s.buffer = '';
      s.bufferBytes = 0;
      s.restoredTail = undefined;
      s.deliveryJournal.clear();
      data = '\x1b[3J' + data;
      dataBytes += 4; // '\x1b[3J' is 4 bytes
      s.pendingClearScreen = false;
      // A clear is a user action, not chatter: it must reach disk on the structural cadence, or a
      // crash inside the transcript window would restore the scrollback the user just wiped.
      persistDelayMs = STRUCTURAL_PERSIST_DELAY_MS;
    }
    s.lastSeq = (s.lastSeq || 0) + 1;
    s.deliveryJournal.append(s.sessionGeneration, s.lastSeq, data, dataBytes);
    s.appendData(data, dataBytes);
    if (s.bufferBytes > MAX_TRANSCRIPT_BYTES + TRANSCRIPT_TRIM_OVERSHOOT_BYTES) {
      s.trimTail(MAX_TRANSCRIPT_BYTES);
    }
    this.schedulePersist(s.id, persistDelayMs);
    if (isBenchmarkEnabled()) {
      let stamps = this.emitTimeMs.get(s.id);
      if (!stamps) {
        stamps = new Map();
        this.emitTimeMs.set(s.id, stamps);
      }
      stamps.set(s.lastSeq, performance.now());
      // Sequences gated or coalesced downstream are never acked; bound the map
      // so those stamps cannot accumulate for the life of the session.
      while (stamps.size > MAX_EMIT_TIME_STAMPS_PER_SESSION) {
        const oldest = stamps.keys().next();
        if (oldest.done) break;
        stamps.delete(oldest.value);
      }
    }
    this.emitChunkOrQueue(s, data, s.lastSeq, s.sessionGeneration, dataBytes);
  }

  /**
   * Start (or resume) the sessions this window presents.
   *
   * `cwd` is the caller's explicit workspace root; when it is omitted the
   * process-wide `currentCwd` is used, which is why every window-scoped caller
   * passes one. `capsuleId` is creation provenance only — the workspace capsule
   * the creating window was verified against. It tags the sessions this call
   * spawns or restores, and never re-parents a session that already belongs to
   * another capsule.
   *
   * `ownerKey` is the window that is asking, stamped on every record this call creates or
   * restores. It is what decides which window's sidebar may show the session, so it is never
   * derived from the capsule: two project windows may attach the same folder.
   */
  public startTerminal(cwd?: string, capsuleId?: string, ownerKey?: string): boolean {
    if (!capsuleId && !ownerKey) return this.startTerminalWithProvenance(cwd);
    const previousCreationCapsuleId = this.creationCapsuleId;
    const previousCreationOwnerKey = this.creationOwnerKey;
    if (capsuleId) this.creationCapsuleId = capsuleId;
    if (ownerKey) this.creationOwnerKey = ownerKey;
    try {
      return this.startTerminalWithProvenance(cwd);
    } finally {
      this.creationCapsuleId = previousCreationCapsuleId;
      this.creationOwnerKey = previousCreationOwnerKey;
    }
  }

  private startTerminalWithProvenance(cwd?: string): boolean {
    if (cwd) this.currentCwd = cwd;
    const sessions = this.listSessions();
    if (!sessions.length) {
      const { activeSessionId: savedActiveId, sessions: saved } = this.readSavedSessions();
      const baseSessions = saved.filter(item => !item.splitOf);
      if (baseSessions.length > 0) {
        // Only the tab the user lands on gets its shell at boot: every other
        // saved row comes back as a shell-free record whose PTY materializes
        // on first touch. Spawning them all eagerly cost one Windows process
        // (~150-800ms, ~68MB RSS) per historic session the user never opens.
        const savedActiveEntry = savedActiveId ? saved.find(item => item.id === savedActiveId) : undefined;
        const requestedBaseId = savedActiveEntry ? (savedActiveEntry.splitOf || savedActiveEntry.id) : '';
        const activeBaseId = baseSessions.some(item => item.id === requestedBaseId)
          ? requestedBaseId
          : baseSessions[0]!.id;
        for (const item of baseSessions) {
          if (item.state === 'sleeping') {
            // A tab the user put to sleep before quitting must come back asleep:
            // restoring it may not cost a shell, not even for the landing tab.
            this.restoreShellFreeSession(item, 'sleeping', item.cols, item.rows, MIN_TERMINAL_ROWS);
          } else if (item.state === 'exited' || item.state === 'closed') {
            // A tab whose shell had already died is transcript + status, not a
            // fresh process: resurrecting it eagerly was pure process churn.
            this.restoreShellFreeSession(item, 'exited', item.cols, item.rows, MIN_TERMINAL_ROWS);
          } else if (item.id === activeBaseId) {
            const s = this.spawn(
              item.id,
              item.cwd || this.currentCwd,
              item.restoredTail || item.buffer || '',
              item.cols,
              item.rows,
              MIN_TERMINAL_ROWS,
              undefined,
              undefined,
              undefined,
              { ownerKey: item.ownerKey, role: sanitizeRoleMeta(item).role },
            );
            s.name = item.name || s.name;
            s.capsuleId = item.capsuleId || this.effectiveCreationCapsuleId;
            s.ownerKey = item.ownerKey;
            s.category = item.category;
            this.restoreRoleMeta(s, item);
          } else {
            this.reserveRestoredSession(item, item.cols, item.rows, MIN_TERMINAL_ROWS);
          }
        }
        const splitSessions = saved.filter(item => item.splitOf && this.sessions.has(item.splitOf));
        for (const item of splitSessions) {
          const parent = item.splitOf ? this.sessions.get(item.splitOf) : undefined;
          const parentRows = parent?.pty?.rows || parent?.pendingRows;
          const initialRows = item.rows || this.getInitialSplitRows(parentRows || this.lastRows);
          // A pane cannot outlive its parent's live shell, so a save that predates the
          // sleep cascade (or a parent parked while this pane still ran) restores the
          // pane asleep instead of resurrecting a shell under a parked tab. The same
          // holds for a pane under a shell that had already exited.
          if (item.state === 'sleeping' || parent?.state === 'sleeping') {
            this.restoreShellFreeSession(item, 'sleeping', item.cols, initialRows, MIN_SPLIT_TERMINAL_ROWS, item.splitOf, parent?.sessionGeneration);
          } else if (item.state === 'exited' || item.state === 'closed' || parent?.state === 'exited' || parent?.state === 'closed') {
            this.restoreShellFreeSession(item, 'exited', item.cols, initialRows, MIN_SPLIT_TERMINAL_ROWS, item.splitOf, parent?.sessionGeneration);
          } else if (item.splitOf === activeBaseId) {
            const s = this.spawn(
              item.id,
              item.cwd || this.currentCwd,
              item.restoredTail || item.buffer || '',
              item.cols,
              initialRows,
              MIN_SPLIT_TERMINAL_ROWS,
              item.splitOf,
              parent?.sessionGeneration,
              undefined,
              { ownerKey: item.ownerKey, role: sanitizeRoleMeta(item).role },
            );
            s.name = item.name || s.name;
            s.splitOf = item.splitOf;
            s.capsuleId = item.capsuleId || this.effectiveCreationCapsuleId;
            s.ownerKey = item.ownerKey;
            s.category = item.category ?? parent?.category;
            this.restoreRoleMeta(s, item);
          } else {
            this.reserveRestoredSession(item, item.cols, initialRows, MIN_SPLIT_TERMINAL_ROWS, item.splitOf, parent?.sessionGeneration);
          }
        }
        if (savedActiveId && this.sessions.has(savedActiveId)) {
          const savedTarget = this.sessions.get(savedActiveId);
          this.activeSessionId = savedTarget?.splitOf || savedActiveId;
        } else {
          this.activeSessionId = baseSessions[0]?.id || '';
        }
      } else {
        const id = this.nextTerminalId();
        this.activeSessionId = id;
        this.spawn(id, this.currentCwd);
      }
      this.persist();
      this.emitSession();
      return true;
    }
    if (!this.sessions.has(this.activeSessionId)) {
      this.activeSessionId = sessions[0]!.id;
    }
    this.emitSession();
    return true;
  }

  private nextTerminalId(): string {
    return this.mintSessionId('terminal');
  }

  /** True only once the bytes were handed to the pty; false when no writable session exists. */
  public write(input: string): boolean {
    const s = this.resolveWritableSession(this.activeSessionId);
    if (!s || !s.pty) return false;
    // The keystroke must reach the shell before the detector runs: the detector
    // only observes, it never swallows, reorders, or delays input.
    s.pty.write(input);
    s.lastInputAt = Date.now();
    this.trackInputLine(s, input);
    return true;
  }

  public writeTo(id: string, input: string): boolean {
    const s = this.resolveWritableSession(id);
    if (!s || !s.pty) return false;
    s.pty.write(input);
    s.lastInputAt = Date.now();
    this.trackInputLine(s, input);
    return true;
  }

  /** Timestamp (epoch ms) of the last input delivered to this session's PTY, if any. */
  public getLastInputAt(id: string): number | undefined {
    return this.sessions.get(id)?.lastInputAt;
  }

  /**
   * Resolves the record a keystroke must reach, waking a sleeping session first.
   * Typing IS the wake trigger, so it has to run the full `wakeSession`
   * transition — not a bare `ensureSessionPty` — or the affinity tombstone
   * written while the session slept is never cleared and the owning agent stays
   * forbidden (`TERMINAL_FORBIDDEN`) for the rest of the run.
   */
  private resolveWritableSession(id: string): Session | undefined {
    if (!id) return undefined;
    const record = this.sessions.get(id);
    if (record && !record.disposed && record.state === 'sleeping') {
      if (!this.wakeSession(id)) return undefined;
      return this.sessions.get(id);
    }
    return this.ensureSessionPty(id);
  }

  /**
   * Maintains a rolling copy of the line being typed so a clear-screen command
   * can be recognized at the prompt. Enter submits the line for classification;
   * Ctrl+L is itself the clear-screen keystroke and needs no line content.
   * Any other control character (Ctrl+C, Ctrl+U, arrows, escape sequences)
   * abandons the line — the buffer always resets on Enter/Ctrl+L so it can
   * neither grow past INPUT_LINE_MAX_CHARS nor leak across commands.
   */
  private trackInputLine(s: Session, input: string): void {
    let line = s.inputLineBuffer || '';
    for (let i = 0; i < input.length; i++) {
      const ch = input[i]!;
      if (ch === '\r' || ch === '\n') {
        if (CLEAR_SCREEN_COMMAND_RE.test(line)) {
          s.pendingClearScreen = true;
        }
        line = '';
      } else if (ch === '\x0c') {
        s.pendingClearScreen = true;
        line = '';
      } else if (ch === '\x7f' || ch === '\b') {
        line = line.slice(0, -1);
      } else if (ch >= ' ') {
        line += ch;
        if (line.length > INPUT_LINE_MAX_CHARS) {
          line = line.slice(-INPUT_LINE_MAX_CHARS);
        }
      } else {
        line = '';
      }
    }
    s.inputLineBuffer = line;
  }
  public resize(cols: number, rows: number): void {
    const validCols = Math.max(40, cols);
    const validRows = Math.max(MIN_TERMINAL_ROWS, rows);
    if (validCols >= 60 && validRows >= 15) {
      this.lastCols = validCols;
      this.lastRows = validRows;
    }
    for (const s of this.sessions.values()) {
      // A sleeping session has no shell to resize; its geometry is re-applied by
      // the pane when it wakes.
      if (s.disposed || s.state === 'sleeping') continue;
      s.pendingCols = validCols;
      s.pendingRows = validRows;
      if (!s.pty) continue;
      try {
        s.pty.resize(validCols, validRows);
      } catch {}
    }
  }

  public resizeTo(id: string, cols: number, rows: number): void {
    // A resize aimed at a named session is a real touch: the pane it drives is
    // on screen, so a restored record mints its shell here instead of only
    // remembering geometry. Sleeping tabs stay asleep — a layout pass is not
    // the user asking for the tab back.
    const target = this.materializeOnTouch(id);
    const minRows = target?.splitOf ? MIN_SPLIT_TERMINAL_ROWS : MIN_TERMINAL_ROWS;
    const validCols = Math.max(target?.splitOf ? MIN_SPLIT_TERMINAL_COLS : 40, cols);
    const validRows = Math.max(minRows, rows);
    if (target && !target.splitOf && validCols >= 60 && validRows >= 15) {
      this.lastCols = validCols;
      this.lastRows = validRows;
    }
    if (target && !target.disposed) {
      target.pendingCols = validCols;
      target.pendingRows = validRows;
      if (target.pty) {
        try { target.pty.resize(validCols, validRows); } catch {}
      }
    }
  }
  /**
   * Releases the session's shell and every OS resource behind it, and nothing
   * else: no `disposed`, no `state` transition, no event. The record, its
   * transcript, its generation and its tab affinity all survive, which is what
   * makes sleep different from close. `safelyKillSession` builds the terminal
   * state on top of this.
   */
  private async teardownSessionPty(
    s: Session | undefined,
    options?: { awaitConptyExitMs?: number; collectTreeKills?: Promise<void>[] },
  ): Promise<void> {
    if (!s) return;
    const teardownStart = isBenchmarkEnabled() ? performance.now() : 0;
    // Drop per-session bookkeeping that belongs to the dead shell: unacked emit
    // stamps can never be acked once the pty stops emitting chunks.
    // Collected here so the agent tree and the pty tree die in one Promise.all —
    // two serial killProcessTree timeouts would stack into 4s on a stubborn tree.
    const pidsToKill: number[] = [];
    this.emitTimeMs.delete(s.id);
    if (s.dataSubscription) {
      try { s.dataSubscription.dispose(); } catch {}
      s.dataSubscription = undefined;
    }
    if (s.exitSubscription) {
      try { s.exitSubscription.dispose(); } catch {}
      s.exitSubscription = undefined;
    }
    const ptyInstance = s.pty;
    // Clear every pause reason and failsafe timer, then unconditionally resume
    // before teardown so the shell can drain and exit cleanly.
    this.clearAllPauseReasons(s, false);
    if (ptyInstance && typeof ptyInstance.resume === 'function') {
      try { ptyInstance.resume(); } catch {}
    }
    // Detach the handle synchronously: a keystroke arriving during the async kill
    // must not be written into a process that is being torn down.
    s.pty = null;
    s.altScreen = false;
    s.altScreenScanTail = undefined;
    s.win32InputMode = false;
    s.win32InputScanTail = undefined;
    s.useConptyDll = false;
    // The sockets below are destroyed while writes can still be queued on them.
    // A queued write whose peer is already gone surfaces later as an async
    // 'error' (EPIPE) on the SOCKET, not on the pty object; under test-lane
    // CPU contention the peer can die inside the yield below, before the
    // suppressing listener is attached, so it must go on synchronously now
    // (measured: lane run died at `closeSession` with `write EPIPE` from
    // `Socket._writeGeneric`, attributed to the test that was awaiting it).
    {
      const earlySocketOwner = ptyInstance as unknown as {
        _socket?: { on?: (event: string, listener: () => void) => unknown };
        _agent?: { _inSocket?: { on?: (event: string, listener: () => void) => unknown }; _outSocket?: { on?: (event: string, listener: () => void) => unknown } };
      } | null;
      const earlySockets = [
        earlySocketOwner?._agent?._inSocket,
        earlySocketOwner?._agent?._outSocket,
        earlySocketOwner?._socket,
      ];
      for (const socket of earlySockets) {
        if (socket && typeof socket.on === 'function') {
          try { socket.on('error', () => {}); } catch {}
        }
      }
    }
    const pid = ptyInstance?.pid;
    // A pty write issued in the current event-loop turn is still queued on the
    // libuv loop. Tearing the pty down before that write flushes leaves a
    // half-written handle behind and deadlocks process shutdown on Windows
    // (verified: write+close in one turn hangs app.exit/app.quit; one macrotask
    // of separation does not). Yield a single loop turn before killing.
    await new Promise<void>((resolve) => setImmediate(resolve));
    let conptyExitPromise: Promise<void> | null = null;
    let conoutWorker: { terminate?: () => Promise<number> } | null = null;
    if (ptyInstance) {
      try {
        if (typeof (ptyInstance as any).removeAllListeners === 'function') {
          (ptyInstance as any).removeAllListeners();
        }
        if (typeof (ptyInstance as any).on === 'function') {
          (ptyInstance as any).on('error', () => {});
        }
        const agent = (ptyInstance as any)._agent;
        const agentPid = agent?._pid;

        // The sockets below are destroyed while writes can still be queued on them.
        // A queued write whose peer is already gone surfaces later as an async
        // 'error' (EPIPE) on the SOCKET, not on the pty object, so the no-op above
        // cannot catch it: without a listener here it escapes as an unhandled
        // exception and kills whatever the process was doing at that moment
        // (measured: a lane run died at `closeSession` with `write EPIPE` from
        // `Socket._writeGeneric`, attributed to the test that was awaiting it).
        type SuspendableSocket = { on?: (event: string, listener: () => void) => unknown };
        const socketOwner = ptyInstance as unknown as {
          _socket?: SuspendableSocket;
          _agent?: { _inSocket?: SuspendableSocket; _outSocket?: SuspendableSocket };
        };
        const socketCandidates = [
          socketOwner._agent?._inSocket,
          socketOwner._agent?._outSocket,
          socketOwner._socket,
        ];
        for (const socket of socketCandidates) {
          if (socket && typeof socket.on === 'function') {
            try { socket.on('error', () => {}); } catch {}
          }
        }

        if (
          options?.awaitConptyExitMs
          && agent?._useConpty === true
          && agent._exitCode === undefined
          && typeof agent._$onProcessExit === 'function'
        ) {
          conptyExitPromise = new Promise<void>((resolve) => {
            let done = false;
            const finish = () => {
              if (done) return;
              done = true;
              clearTimeout(timer);
              resolve();
            };
            const timer = setTimeout(finish, options.awaitConptyExitMs);
            timer.unref?.();
            const origOnExit = agent._$onProcessExit;
            agent._$onProcessExit = function wrappedConptyExit(this: unknown, ...exitArgs: unknown[]) {
              try {
                return origOnExit.apply(this, exitArgs);
              } finally {
                finish();
              }
            };
          });
        }

        // 1. Kill ptyInstance first while pipes are intact
        try { ptyInstance.kill(); } catch {}

        // 2. Dispose worker thread and close sockets
        if (agent) {
          if (agent._useConpty === true) {
            const relay = agent._conoutSocketWorker;
            if (relay) {
              relay._isDisposed = true;
              if (relay._drainTimeout) {
                clearTimeout(relay._drainTimeout);
                relay._drainTimeout = undefined;
              }
              if (typeof relay._worker?.terminate === 'function') {
                conoutWorker = relay._worker;
              }
            }
            if (typeof agent._flushDataAndCleanUp === 'function') {
              agent._flushDataAndCleanUp = () => {};
            }
          } else {
            try { agent._conoutSocketWorker?.dispose?.(); } catch {}
            try { agent._cleanUpProcess?.(); } catch {}
          }
          try { agent._inSocket?.destroy?.(); } catch {}
          try { agent._outSocket?.destroy?.(); } catch {}
          try { agent._inSocket?.unref?.(); } catch {}
          try { agent._outSocket?.unref?.(); } catch {}
        }
        if (typeof (ptyInstance as any)._socket?.destroy === 'function') {
          try { (ptyInstance as any)._socket.destroy(); } catch {}
        }
        if (typeof (ptyInstance as any)._socket?.unref === 'function') {
          try { (ptyInstance as any)._socket.unref(); } catch {}
        }
        if (!agent?._useConpty && typeof (ptyInstance as any).destroy === 'function') {
          try { (ptyInstance as any).destroy(); } catch {}
        }
        if (typeof (ptyInstance as any).unref === 'function') {
          try { (ptyInstance as any).unref(); } catch {}
        }

        // 3. Kill agent process tree if separate — collected, not awaited: two
        // serial killProcessTree calls stack their 2s timeouts into 4s on a
        // stubborn tree, while the shells are independent and can die together.
        if (agentPid && typeof agentPid === 'number' && agentPid > 0 && agentPid !== pid) {
          pidsToKill.push(agentPid);
        }
      } catch {}
    }
    if (pid && typeof pid === 'number' && pid > 0) {
      pidsToKill.push(pid);
    }
    const treeKill = Promise.all(pidsToKill.map((p) => killProcessTree(p))).then(() => undefined);
    if (conptyExitPromise) {
      await conptyExitPromise;
      if (conoutWorker?.terminate) {
        await Promise.race([
          conoutWorker.terminate().catch(() => 0),
          new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 300);
            t.unref?.();
          }),
        ]);
      }
      if (options?.collectTreeKills) {
        options.collectTreeKills.push(treeKill);
      } else {
        await treeKill;
      }
    } else {
      if (conoutWorker?.terminate) {
        try { void conoutWorker.terminate().catch(() => 0); } catch {}
      }
      await treeKill;
    }
    if (isBenchmarkEnabled()) {
      recordBenchmark({ surface: 'terminal', name: 'ptyTeardown', value: performance.now() - teardownStart, extra: { sessionId: s.id, pids: pidsToKill.length } });
    }
  }
  private async safelyKillSession(
    s: Session | undefined,
    teardownOptions?: { awaitConptyExitMs?: number; collectTreeKills?: Promise<void>[] },
  ): Promise<void> {
    if (!s || s.disposed) return;
    s.disposed = true;
    s.state = 'closed';
    s.closedAt = Date.now();
    this.emit('close', {
      sessionId: s.id,
      sessionGeneration: s.sessionGeneration,
      lastSeq: s.lastSeq,
      closedAt: s.closedAt,
    });
    // A closed record will never persist again, so its dirty flag is dropped;
    // the emit stamps belong to the shell and are cleared by the teardown.
    this.dirtySessionIds.delete(s.id);
    await this.teardownSessionPty(s, teardownOptions);
  }
  private pruneSubscribersForSession(sessionId: string): void {
    for (const [key, sub] of this.subscribers.entries()) {
      if (sub.sessionId === sessionId) {
        this.subscribers.delete(key);
      }
    }
    // A session with no subscribers is unthrottled on the queue reason; independent
    // transport/handover pause reasons remain intact.
    const s = this.sessions.get(sessionId);
    if (s && this.getPauseReasons(s).has('queue') && this.subscribersForSession(sessionId).length === 0) {
      this.removePauseReason(s, 'queue');
      s.pendingEmitQueue = [];
      s.pendingEmitBytes = 0;
      s.unackedBytes = 0;
      s.inFlightChunkBytes.clear();
    }
  }
  public async kill(): Promise<void> {
    const s = this.sessions.get(this.activeSessionId);
    if (s) {
      for (const split of [...this.sessions.values()].filter(x => x.splitOf === s.id)) {
        await this.safelyKillSession(split);
        this.sessions.delete(split.id);
        this.sessionGenerations.delete(split.id);
        this.dirtySessionIds.delete(split.id);
        this.persistedFragments.delete(split.id);
        this.pruneSubscribersForSession(split.id);
        this.emit('session-closed', { id: split.id, generation: split.sessionGeneration });
      }
      await this.safelyKillSession(s);
      this.sessions.delete(s.id);
      this.sessionGenerations.delete(s.id);
      this.dirtySessionIds.delete(s.id);
      this.persistedFragments.delete(s.id);
      this.pruneSubscribersForSession(s.id);
      if (this.activeSessionId === s.id) {
        this.activeSessionId = this.listSessions()[0]?.id || '';
      }
      this.persist();
      this.emitSession();
    }
  }

  /**
   * Replace the session this window is on with a fresh shell.
   *
   * `ownerKey` is the window asking, stamped on the record when this call has to mint one (it
   * only ever does when no session exists at all). A session that is being replaced keeps its own
   * owner: the row the user is looking at stays where it is, whichever window asked to restart it.
   */
  public async restart(cwd?: string, ownerKey?: string): Promise<void> {
    if (!ownerKey) return this.restartWithProvenance(cwd);
    const previousCreationOwnerKey = this.creationOwnerKey;
    this.creationOwnerKey = ownerKey;
    try {
      return await this.restartWithProvenance(cwd);
    } finally {
      this.creationOwnerKey = previousCreationOwnerKey;
    }
  }

  private async restartWithProvenance(cwd?: string): Promise<void> {
    if (cwd) this.currentCwd = cwd;
    let id = this.activeSessionId;
    if (!id || !this.sessions.has(id)) {
      const list = this.listSessions();
      if (list.length > 0) {
        id = list[0]!.id;
        this.activeSessionId = id;
      } else {
        id = this.nextTerminalId();
        this.activeSessionId = id;
      }
    }
    for (const split of [...this.sessions.values()].filter(x => x.splitOf === id)) {
      await this.safelyKillSession(split);
      this.sessions.delete(split.id);
      this.emit('session-closed', { id: split.id, generation: split.sessionGeneration });
    }
    const targetSession = this.sessions.get(id);
    const prevName = targetSession?.name;
    const prevCategory = targetSession?.category;
    const prevCapsuleId = targetSession?.capsuleId;
    const prevOwnerKey = targetSession?.ownerKey;
    // A restarted watcher is still a watcher: its sleep guard and Space identity travel with the tab.
    const prevRole = targetSession
      ? { role: targetSession.role, idlePolicy: targetSession.idlePolicy, spaceTerminalId: targetSession.spaceTerminalId }
      : undefined;
    if (targetSession) {
      await this.safelyKillSession(targetSession);
      this.sessions.delete(id);
    }
    const s = this.spawn(
      id,
      cwd || this.currentCwd,
      '',
      undefined,
      undefined,
      MIN_TERMINAL_ROWS,
      undefined,
      undefined,
      undefined,
      { ownerKey: prevOwnerKey, role: prevRole ? sanitizeRoleMeta(prevRole).role : undefined },
    );
    if (prevName) s.name = prevName;
    if (prevCapsuleId) s.capsuleId = prevCapsuleId;
    if (prevOwnerKey) s.ownerKey = prevOwnerKey;
    if (prevCategory) s.category = prevCategory;
    if (prevRole) {
      const clean = sanitizeRoleMeta(prevRole);
      s.role = clean.role;
      s.idlePolicy = clean.idlePolicy;
      s.spaceTerminalId = clean.spaceTerminalId;
    }
    this.persist();
    this.emitSession();
    this.emit('session-restarted', { id, generation: s.sessionGeneration });
  }

  /**
   * Synchronously create a new terminal session.
   *
   * ASYNC/SYNC SEAM NOTE:
   * This in-process TerminalManager method is synchronous and returns a `string` session ID immediately.
   * However, in default daemon mode, `TerminalManager.setInstance(proxy)` installs `DaemonTerminalProxy`
   * as the process-wide singleton, whose corresponding `createSession` is ASYNCHRONOUS and returns `Promise<string>`.
   * Callers holding `TerminalManager.getInstance()` across process boundaries MUST await `createSession(...)`
   * (e.g. `await terminal.createSession(...)`) to ensure compatibility with both in-process and daemon-backed runtimes.
   * A bare synchronous read (`const id = tm.createSession()`) receives a `Promise` in daemon mode, which will fail
   * runtime type assertions and serialize as `{}` over JSON RPC.
   *
   * `ownerKey` is the window (or agent) the new session belongs to, and decides which window's
   * sidebar may show the row. Omitted, the session lands on {@link DEFAULT_TERMINAL_OWNER_KEY}.
   */
  public createSession(cwd?: string, capsuleId?: string, ownerKey?: string, meta?: TerminalRoleMeta): string {
    if (!capsuleId && !ownerKey && !meta) return this.createSessionWithProvenance(cwd);
    const previousCreationCapsuleId = this.creationCapsuleId;
    const previousCreationOwnerKey = this.creationOwnerKey;
    if (capsuleId) this.creationCapsuleId = capsuleId;
    if (ownerKey) this.creationOwnerKey = ownerKey;
    try {
      return this.createSessionWithProvenance(cwd, meta);
    } finally {
      this.creationCapsuleId = previousCreationCapsuleId;
      this.creationOwnerKey = previousCreationOwnerKey;
    }
  }

  private createSessionWithProvenance(cwd?: string, meta?: TerminalRoleMeta): string {
    const id = this.nextTerminalId();
    // A new row is not a selection. Whoever minted it - an agent, a Leader worker, another window -
    // must not move the terminal the user is on, so only a manager with no live active row lands on
    // it; a window that asked for the row selects it itself (`NativeTabHost.selectSessionForSender`).
    if (!this.activeSessionId || !this.sessions.has(this.activeSessionId)) this.activeSessionId = id;
    const clean = meta ? sanitizeRoleMeta(meta) : undefined;
    const s = this.spawn(
      id,
      cwd || this.currentCwd,
      '',
      undefined,
      undefined,
      MIN_TERMINAL_ROWS,
      undefined,
      undefined,
      undefined,
      { ownerKey: this.effectiveCreationOwnerKey, role: clean?.role },
    );
    if (clean) {
      // Stamped before the first persist/emit: a watcher is never visible without its guard.
      s.role = clean.role;
      s.idlePolicy = clean.idlePolicy;
      s.spaceTerminalId = clean.spaceTerminalId;
    }
    this.persist();
    this.emitSession();
    this.emit('session-created', { id, generation: s.sessionGeneration });
    return id;
  }

  /**
   * A split the user made by hand: no Space entry owns it, it is not a watcher and no agent minted
   * it. This is the only kind the split toggle may reuse or remove; a Space pane, a sync pane and an
   * agent's pane are closed by naming them.
   */
  private static isManualSplit(s: Session): boolean {
    return !s.spaceTerminalId && s.role !== 'sync' && !isAgentOwnerKey(s.ownerKey);
  }

  /**
   * Mint (or reuse) a split pane under `parentId`. A parent may own several splits. With a
   * `spaceTerminalId` the pane is the manifest entry's: an existing pane of this parent with the
   * same id is reused (and woken) instead of duplicated. Without one the call is the split
   * toggle's: it reuses the parent's manual split when there is one and adds the first otherwise.
   * The pane owns the role, idle policy and label it is minted with.
   *
   * An `agent:` `ownerKey` marks the pane as an agent's own: it is always a NEW pane (never the
   * user's manual split) and it is stamped with that key instead of inheriting the parent's.
   */
  public createSplitSession(parentId: string, cwd?: string, initialCols?: number, initialRows?: number, meta?: TerminalRoleMeta & { name?: unknown; ownerKey?: unknown }): string {
    const parentRecord = this.sessions.get(parentId);
    if (!parentRecord || parentRecord.disposed || parentRecord.splitOf) return '';
    // Splitting genuinely needs two live shells: route a sleeping parent through
    // the wake transition instead of a bare ensureSessionPty, so the wake is
    // broadcast (and the affinity tombstone cleared) exactly once.
    const parent = parentRecord.state === 'sleeping'
      ? (this.wakeSession(parentId) ? (this.sessions.get(parentId) || parentRecord) : parentRecord)
      : (this.ensureSessionPty(parentId) || parentRecord);
    const clean = sanitizeRoleMeta(meta || {});
    const agentOwnerKey = isAgentOwnerKey(meta?.ownerKey) ? meta.ownerKey : undefined;
    const siblings = [...this.sessions.values()].filter(x => x.splitOf === parentId);
    const existing = agentOwnerKey
      ? undefined
      : clean.spaceTerminalId
        ? siblings.find(x => x.spaceTerminalId === clean.spaceTerminalId)
        : siblings.find(x => TerminalManager.isManualSplit(x));

    if (existing) {
      // The sidebar may hide a sleeping split, so the split toggle is also its
      // explicit wake path. Reuse the existing pane instead of creating a second
      // split, and wake it after the parent has been made live above.
      if (existing.state === 'sleeping') this.wakeSession(existing.id);
      return existing.id;
    }
    const id = this.mintSessionId('split');
    const targetCols = Math.max(MIN_SPLIT_TERMINAL_COLS, initialCols || this.lastCols || 120);
    const targetRows = Math.max(MIN_SPLIT_TERMINAL_ROWS, initialRows || this.getInitialSplitRows(parent.pty?.rows));
    const splitOwnerKey = agentOwnerKey ?? (parent.ownerKey || this.effectiveCreationOwnerKey);
    const splitSession = this.spawn(
      id,
      cwd || parent.cwd,
      '',
      targetCols,
      targetRows,
      MIN_SPLIT_TERMINAL_ROWS,
      parentId,
      parent.sessionGeneration,
      undefined,
      { ownerKey: splitOwnerKey, role: clean.role },
    );
    splitSession.splitOf = parentId;
    splitSession.capsuleId = parent.capsuleId || this.currentCapsuleId;
    splitSession.ownerKey = splitOwnerKey;
    splitSession.category = parent.category;
    splitSession.role = clean.role;
    splitSession.idlePolicy = clean.idlePolicy;
    splitSession.spaceTerminalId = clean.spaceTerminalId;
    const label = typeof meta?.name === 'string' ? meta.name.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 80) : '';
    if (label) splitSession.name = label;
    this.persist();
    this.emitSession();
    this.emit('session-created', { id, parentId, generation: splitSession.sessionGeneration });
    return id;
  }

  /**
   * Close one split. A split id closes exactly that pane. A parent id closes the parent's most
   * recently created manual split and never a Space or sync pane, so the split toggle cannot kill
   * a watcher; it reports `false` when the parent has no manual split.
   */
  public async closeSplitSession(parentIdOrSplitId: string): Promise<boolean> {
    const direct = this.sessions.get(parentIdOrSplitId);
    let split: Session | undefined;
    if (direct && direct.splitOf) {
      split = direct;
    } else {
      const manual = [...this.sessions.values()].filter(x => x.splitOf === parentIdOrSplitId && TerminalManager.isManualSplit(x));
      split = manual[manual.length - 1];
    }
    if (!split) return false;
    await this.safelyKillSession(split);
    this.sessions.delete(split.id);
    this.sessionGenerations.delete(split.id);
    this.dirtySessionIds.delete(split.id);
    this.persistedFragments.delete(split.id);
    this.pruneSubscribersForSession(split.id);
    this.emit('session-closed', { id: split.id, generation: split.sessionGeneration });
    this.persist();
    this.emitSession();
    return true;
  }

  /**
   * Puts a running session to sleep: the shell and its whole process tree are
   * released, the transcript is folded into `restoredTail` and the record stays
   * in the session map so every viewer keeps its history.
   *
   * A base session takes its split panes with it: a pane has no life outside the
   * tab it splits, and a pane left running under a parked tab keeps a shell for a
   * session the user believes is put away. `wakeSession` is the mirror — waking a
   * pane wakes the tab that owns it.
   *
   * Sleep is NOT close. It never sets `disposed` and never emits `'close'` or
   * `'session-closed'`: `native-tab-host.ts` treats those as the signal to drop
   * the browser-tab ↔ terminal affinity mapping, which would make the session
   * permanently unwakeable and wedge the owning agent. The only event is the
   * ordinary `'session'` broadcast.
   */
  public sleepSession(id: string): TerminalSleepResult {
    const s = this.sessions.get(id);
    if (!s || s.disposed || s.state !== 'running') return { ok: false, reason: 'NOT_RUNNING' };
    if (this.hasWatcherGuard(id)) return { ok: false, reason: 'SLEEP_REFUSED_WATCHER' };
    // A pane is subordinate to the tab it splits, so parking the parent parks its panes
    // in the same breath. A split left running under a sleeping parent keeps a PTY
    // alive for a tab the user believes is parked, and the sidebar files that pane by
    // its own category — the parent it inherits its group from is no longer awake —
    // so the row leaks out of its parent's group as a standalone entry.
    for (const split of [...this.sessions.values()]) {
      if (split.splitOf === id) this.parkRecord(split);
    }
    const parked = this.parkRecord(s);
    // One broadcast for the whole cascade: the panes and their parent change state
    // together, and a per-record emit would paint the sidebar mid-park.
    this.emitSession();
    return parked ? { ok: true } : { ok: false, reason: 'NOT_RUNNING' };
  }

  /**
   * The per-record half of `sleepSession`: releases the shell, folds the live output
   * behind the restored tail and leaves the record in the map. Deliberately silent —
   * the caller owns the single broadcast for the whole cascade.
   */
  private parkRecord(s: Session | undefined): boolean {
    if (!s || s.disposed || s.state !== 'running') return false;
    // Disposes the data/exit subscriptions first, so no chunk can land between
    // the fold and the kill.
    void this.teardownSessionPty(s);
    // Fold the live output behind the restored tail so getFullBuffer /
    // listSessions / mobile-remote-html keep serving the whole transcript from a
    // record that has no shell and an empty live buffer. A record that never
    // grew live output (a restored shell never touched) keeps its tail as-is:
    // re-composing it would stack a second history separator onto the first.
    // Cap to MAX_PERSISTED_BYTES (1 MiB) so a sleeping tab never retains 4 MiB
    // raw (8 MiB UTF-16) in RAM, then compress in-memory and drop any stale
    // persistedFragments entry.
    if (s.bufferBytes > 0) {
      s.restoredTail = safeSliceTail(this.composeTranscript(s), MAX_PERSISTED_BYTES);
    } else if (s.restoredTailByteLength > MAX_PERSISTED_BYTES) {
      const currentTail = s.restoredTail;
      if (currentTail) s.restoredTail = safeSliceTail(currentTail, MAX_PERSISTED_BYTES);
    }
    s.buffer = '';
    s.bufferBytes = 0;
    s.releaseMaterialized();
    s.deliveryJournal.clear();
    // Shell-scoped input state dies with the shell: a stale pendingClearScreen
    // would wipe the folded transcript on the first chunk after the wake.
    s.pendingClearScreen = false;
    s.altScreen = false;
    s.altScreenScanTail = undefined;
    s.win32InputMode = false;
    s.win32InputScanTail = undefined;
    s.useConptyDll = false;
    s.inputLineBuffer = '';
    s.state = 'sleeping';
    s.sleptAt = Date.now();
    s.compressRestoredTail(RESTORED_TAIL_COMPRESS_THRESHOLD_BYTES);
    this.persistedFragments.delete(s.id);
    this.schedulePersist(s.id);
    return true;
  }

  /**
   * Wakes a sleeping session: materializes a fresh shell in the same cwd and
   * reuses the reserved generation, so the `${terminalId}@${generation}` affinity
   * key is stable and `'session-restarted'` (which would migrate that key) is
   * never emitted. On failure the session is left asleep so a retry is possible.
   */
  public wakeSession(id: string): boolean {
    const s = this.sessions.get(id);
    if (!s || s.disposed || s.state !== 'sleeping') return false;
    // The mirror of the sleep cascade: a pane needs the tab it splits to be live, so a
    // wake request for a pane wakes that tab first. A pane awake under a sleeping parent
    // is a shell the sidebar cannot file — its group comes from a parent that is parked —
    // and the parent's own wake path would then park it again on the next sleep.
    if (s.splitOf) {
      const parent = this.sessions.get(s.splitOf);
      if (parent && !parent.disposed && parent.state === 'sleeping') this.wakeSession(s.splitOf);
      // The parent's wake cascades to every parked pane below, so this record may
      // already be live: a re-read keeps the outer call from walking the same
      // transition twice and emitting a duplicate 'session-woken'.
      const afterParent = this.sessions.get(id);
      if (afterParent && afterParent.state === 'running' && afterParent.pty) return true;
    }
    // ensureSessionPty replaces the reserved record with the spawned one, so the
    // state flip and the event must be driven from the returned live record.
    const live = this.ensureSessionPty(id);
    if (!live || !live.pty) return false;
    // The folded transcript returns to the live buffer. It is the SAME session
    // continuing, not a previous run, so its history must travel in the field a
    // running session persists: a `restoredTail` is display-only and is dropped
    // from disk for a live session, which would lose the whole transcript if the
    // user quit before the shell printed anything new.
    const foldedTail = live.restoredTail;
    if (foldedTail) {
      const existingLive = typeof live.readBufferTransient === 'function' ? live.readBufferTransient() : (live.buffer || '');
      live.buffer = foldedTail + existingLive;
      live.restoredTail = undefined;
      if (live.bufferBytes > RESTORED_TAIL_COMPRESS_THRESHOLD_BYTES && typeof live.releaseMaterialized === 'function') {
        live.releaseMaterialized();
      }
    }
    live.state = 'running';
    live.sleptAt = undefined;
    live.lastActivityAt = Date.now();
    // The wake mirrors the sleep cascade (sleepSession → parkRecord parks every
    // pane in one transition): a woken tab must bring back the panes it parked,
    // or the split comes up mounted but shell-less and its first keystroke is
    // buffered into a pane the pool never materializes. The cascade runs BEFORE
    // the final broadcast so no frame ever shows the parent awake while its
    // panes are still asleep; a pane whose spawn fails stays asleep and remains
    // wakeable through the split toggle, exactly as before.
    for (const pane of [...this.sessions.values()]) {
      if (pane.splitOf === id && !pane.disposed && pane.state === 'sleeping') {
        this.wakeSession(pane.id);
      }
    }
    const current = this.sessions.get(id) || live;
    this.schedulePersist(id);
    this.emitSession();
    this.emit('session-woken', { id, generation: current.sessionGeneration });
    return true;
  }

  /**
   * Assigns (or clears) the tab-strip category. Whitespace and empty strings
   * mean "no category" rather than an unnamed group.
   */
  public setCategory(id: string, category?: string): boolean {
    const direct = this.sessions.get(id);
    if (!direct || direct.disposed) return false;
    const baseId = direct.splitOf || id;
    const s = this.sessions.get(baseId) || direct;
    const trimmed = typeof category === 'string' ? category.trim() : '';
    s.category = trimmed ? trimmed : undefined;
    this.schedulePersist(baseId);
    for (const split of this.sessions.values()) {
      if (split.splitOf === baseId) {
        split.category = s.category;
        this.dirtySessionIds.add(split.id);
      }
    }
    this.emitSession();
    return true;
  }

  /**
   * Whether `sleepSession(id)` must refuse because the tab (or one of its panes) is declared
   * `never`. A tab sleeps with its panes, so a pane declared `never` protects its parent as well.
   */
  private hasWatcherGuard(id: string): boolean {
    const direct = this.sessions.get(id);
    if (!direct) return false;
    const baseId = direct.splitOf || id;
    for (const s of this.sessions.values()) {
      if ((s.id === baseId || s.splitOf === baseId) && !s.disposed && s.idlePolicy === 'never') return true;
    }
    return false;
  }

  /**
   * Set (or clear, with `role: undefined`) what a terminal is for. A `sync` role always carries
   * `idlePolicy: 'never'`, so marking a shell as a watcher is what protects it from sleep. The
   * metadata belongs to the addressed record itself: a split pane owns its own role, so a sync
   * watcher in a lower pane is not the parent tab's watcher and the parent's role is untouched.
   */
  public setSessionRole(id: string, meta: { role?: unknown; idlePolicy?: unknown; spaceTerminalId?: unknown }): boolean {
    const s = this.sessions.get(id);
    if (!s || s.disposed) return false;
    const clean = sanitizeRoleMeta(meta);
    s.role = clean.role;
    s.idlePolicy = clean.idlePolicy;
    s.spaceTerminalId = clean.spaceTerminalId;
    this.dirtySessionIds.add(id);
    this.schedulePersist(id);
    this.emitSession();
    return true;
  }

  /**
   * The transcript a viewer should render: the restored on-disk tail behind a
   * separator, then the live shell output. Single source for getFullBuffer and
   * listSessions so the two views can never drift apart.
   */
  private composeTranscript(s: Session): string {
    const tail = s.restoredTail;
    const live = typeof s.readBufferTransient === 'function' ? s.readBufferTransient() : (s.buffer || '');
    return (tail ? tail + RESTORE_SEPARATOR : '') + live;
  }

  /**
   * The transcript's last `maxBytes` UTF-8 bytes built without materializing
   * the live chunks: the restored tail is sliced from its bounded preview when
   * compressed, and the live portion is sliced straight off the chunk array.
   * Every wire preview needs exactly this — composeTranscript + a byte slice
   * would Buffer.concat up to 4MB per session on every session-list answer.
   */
  private transcriptTail(s: Session, maxBytes: number): string {
    if (maxBytes <= 0) return '';
    const liveTail = s.chunks && s.chunks.length > 0
      ? safeSliceTail(s.chunks, maxBytes)
      // No chunk array: the buffer accessor is O(1) on an empty record, and a
      // record that only carries a materialized buffer still previews it.
      : safeSliceTail(s.buffer || '', maxBytes);
    const liveBytes = Buffer.byteLength(liveTail, 'utf8');
    if (liveBytes >= maxBytes) return liveTail;
    const hasTail = typeof s.hasRestoredTail === 'boolean' ? s.hasRestoredTail : Boolean(s.restoredTail);
    if (!hasTail) return liveTail;
    const headBudget = maxBytes - RESTORE_SEPARATOR_BYTES - liveBytes;
    const head = headBudget > 0
      ? (typeof s.sliceRestoredTail === 'function'
        ? s.sliceRestoredTail(headBudget)
        : safeSliceTail(s.restoredTail || '', headBudget))
      : '';
    return head + (head ? RESTORE_SEPARATOR : '') + liveTail;
  }

  /**
   * Every live pane: base sessions first, each followed by the splits it owns.
   *
   * A split is an independent terminal (own id, own transcript, own activity), so it is
   * projected as its own entry — the tab strip keys panes by id and would otherwise show
   * a split as part of its parent. Base entries list their splits in `splitSessionIds`, in
   * creation order.
   */
  public listSessions(paged = true): SessionSummary[] {
    const all = [...this.sessions.values()];
    const baseSessions = all.filter(s => !s.splitOf);
    const splitsByParent = new Map<string, Session[]>();
    for (const s of all) {
      if (!s.splitOf) continue;
      const siblings = splitsByParent.get(s.splitOf);
      if (siblings) siblings.push(s);
      else splitsByParent.set(s.splitOf, [s]);
    }

    // `cwd` is the directory the split was created in (a split does not follow the
    // parent's later `cd`), and `state`/`exitCode` are its own PTY's.
    const summarize = (s: Session, active: boolean, buffer: string): SessionSummary => ({
      id: s.id,
      name: s.name,
      cwd: s.cwd,
      active,
      buffer,
      snapshotThroughSeq: s.lastSeq || 0,
      splitOf: s.splitOf,
      bufferLength: s.bufferBytes ?? Buffer.byteLength(s.buffer, 'utf8'),
      sessionGeneration: s.sessionGeneration,
      state: s.state,
      exitCode: s.exitCode,
      exitedAt: s.exitedAt,
      closedAt: s.closedAt,
      category: s.category,
      ...(s.role ? { role: s.role } : {}),
      ...(s.idlePolicy ? { idlePolicy: s.idlePolicy } : {}),
      ...(s.spaceTerminalId ? { spaceTerminalId: s.spaceTerminalId } : {}),
      ...(s.pty?.pid ? { shellPid: s.pty.pid } : {}),
      sleptAt: s.sleptAt,
      cols: s.pendingCols || s.pty?.cols || this.lastCols || 120,
      rows: s.pendingRows || s.pty?.rows || this.lastRows || 30,
      altScreen: Boolean(s.altScreen),
      ...(s.capsuleId ? { capsuleId: s.capsuleId } : {}),
      ...(s.ownerKey ? { ownerKey: s.ownerKey } : {}),
    });

    if (!paged || baseSessions.length === 0) {
      const summaries: SessionSummary[] = [];
      for (const s of baseSessions) {
        const splits = splitsByParent.get(s.id) || [];
        summaries.push({
          ...summarize(s, s.id === this.activeSessionId, this.composeTranscript(s)),
          ...(splits.length > 0 ? { splitSessionIds: splits.map((split) => split.id) } : {}),
        });
        for (const split of splits) {
          summaries.push(summarize(split, false, this.composeTranscript(split)));
        }
      }
      return summaries;
    }

    const activeBudget = ACTIVE_SNAPSHOT_BUDGET_BYTES;
    const bgBudget = all.length > 1
      ? Math.floor(BACKGROUND_SNAPSHOT_BUDGET_BYTES / (all.length - 1))
      : activeBudget;

    const summaries: SessionSummary[] = [];
    for (const s of baseSessions) {
      const isActive = s.id === this.activeSessionId;
      const splits = splitsByParent.get(s.id) || [];
      const baseSlotBudget = isActive ? activeBudget : bgBudget;

      summaries.push({
        ...summarize(s, isActive, safeSliceTailJsonBounded(this.transcriptTail(s, baseSlotBudget), baseSlotBudget)),
        ...(splits.length > 0 ? { splitSessionIds: splits.map((split) => split.id) } : {}),
      });
      // Each split carries its own transcript, so a sibling split can never be rendered
      // in another split's place.
      for (const split of splits) {
        summaries.push(summarize(split, false, safeSliceTailJsonBounded(this.transcriptTail(split, bgBudget), bgBudget)));
      }
    }
    return summaries;
  }

  public getStats(): TerminalManagerStats {
    let runningPtyCount = 0;
    let transcriptBytes = 0;
    let dataSubscriptionCount = 0;
    let exitSubscriptionCount = 0;
    for (const session of this.sessions.values()) {
      if (session.pty && session.state === 'running' && !session.disposed) runningPtyCount++;
      const restoredBytes = (session as unknown) instanceof SessionRecord
        ? session.restoredTailByteLength
        : (session.restoredTail ? Buffer.byteLength(session.restoredTail, 'utf8') : 0);
      transcriptBytes += (session.bufferBytes ?? Buffer.byteLength(session.buffer || '', 'utf8'))
        + restoredBytes;
      if (session.dataSubscription) dataSubscriptionCount++;
      if (session.exitSubscription) exitSubscriptionCount++;
    }
    return {
      sessionCount: this.sessions.size,
      runningPtyCount,
      transcriptBytes,
      dataSubscriptionCount,
      exitSubscriptionCount,
    };
  }

  public getFullBuffer(sessionId: string): { sessionId: string; buffer: string; snapshotThroughSeq: number } {
    // Hydration is the attach touch: a pane asking for the transcript is a pane
    // on screen, so a restored record's shell starts here.
    const s = this.materializeOnTouch(sessionId);
    return {
      sessionId,
      buffer: s ? this.composeTranscript(s) : '',
      snapshotThroughSeq: s ? (s.lastSeq || 0) : 0,
    };
  }

  /**
   * Process diagnostics: every session this process holds, with its capsule.
   *
   * The report is process-wide by construction — narrowing it to the sessions one window may
   * see is a presentation rule and lives with the other window-scoped projections, so a
   * caller that renders it for a window narrows it there instead of asking the authority here.
   */
  public getDiagnostics(): TerminalDiagnosticsReport {
    return {
      timestamp: Date.now(),
      sessionCount: this.sessions.size,
      activeSessionId: this.activeSessionId,
      sessions: [...this.sessions.values()].map(s => ({
        sessionId: s.id,
        generation: s.sessionGeneration || 0,
        lastSeq: s.lastSeq || 0,
        bufferBytes: s.bufferBytes ?? Buffer.byteLength(s.buffer || '', 'utf8'),
        state: s.state,
        splitOf: s.splitOf,
        altScreen: Boolean(s.altScreen),
        capsuleId: s.capsuleId,
        ...(s.ownerKey ? { ownerKey: s.ownerKey } : {}),
      })),
      subscribers: this.getSubscribers(),
    };
  }

  public recordSubscriberAck(ack: TerminalAckPayload): void {
    if (!ack || !ack.rendererInstanceId || !ack.sessionId) return;
    const key = `${ack.rendererInstanceId}:${ack.sessionId}`;
    const existing = this.subscribers.get(key);
    const ackGen = ack.generation || 0;
    const existingGen = existing?.generation || 0;

    // Reject stale ACKs from an older generation
    if (ackGen < existingGen) {
      return;
    }

    // If generation advanced, reset lastAckedSeq to current ack.seq; otherwise take maximum
    const newLastAckedSeq = (ackGen > existingGen)
      ? (ack.seq || 0)
      : Math.max(existing?.lastAckedSeq || 0, ack.seq || 0);

    this.subscribers.set(key, {
      rendererInstanceId: ack.rendererInstanceId,
      sessionId: ack.sessionId,
      generation: ackGen,
      lastAckedSeq: newLastAckedSeq,
      role: ack.role || existing?.role || 'DOCK',
      lastHeartbeatAt: Date.now(),
    });
    // The ack covers a contiguous seq prefix; subtract every emitted chunk it covers.
    const session = this.materializeOnTouch(ack.sessionId);
    if (session && newLastAckedSeq > 0) {
      let decremented = 0;
      for (const [seq, bytes] of session.inFlightChunkBytes) {
        if (seq <= newLastAckedSeq) {
          decremented += bytes;
          session.inFlightChunkBytes.delete(seq);
        }
      }
      session.unackedBytes = Math.max(0, session.unackedBytes - decremented);
      if (this.getPauseReasons(session).has('queue') && session.unackedBytes < BACKPRESSURE_LOW_WATERMARK_BYTES) {
        this.drainPendingEmitQueue(session);
      }
    }
    if (isBenchmarkEnabled()) {
      // Same-clock latency: the emit stamp was taken in this process when the
      // chunk was dispatched, so no renderer clock skew enters the measurement.
      const stamps = this.emitTimeMs.get(ack.sessionId);
      if (stamps) {
        const emitTime = stamps.get(ack.seq);
        if (emitTime !== undefined) {
          recordBenchmark({
            surface: 'terminal',
            name: 'ackLatency',
            value: performance.now() - emitTime,
            extra: { sessionId: ack.sessionId, seq: ack.seq },
          });
        }
        // The ack covers this seq and everything before it; drop the covered
        // stamps so the map only ever holds in-flight sequences.
        for (const seq of stamps.keys()) {
          if (seq <= ack.seq) stamps.delete(seq);
        }
      }
    }
    this.pruneStaleSubscribers();
  }

  public pruneStaleSubscribers(maxAgeMs = 30000): void {
    const now = Date.now();
    for (const [key, sub] of this.subscribers.entries()) {
      if (now - sub.lastHeartbeatAt >= maxAgeMs) {
        this.subscribers.delete(key);
      }
    }
  }

  public getSubscribers(maxAgeMs = 30000): TerminalSubscriberState[] {
    this.pruneStaleSubscribers(maxAgeMs);
    return [...this.subscribers.values()];
  }

  public getTerminalDelta(sessionId: string, generation: number, fromSeq: number): TerminalDeltaResult {
    const s = this.materializeOnTouch(sessionId);
    if (!s || s.state === 'closed') {
      return { status: 'SESSION_CLOSED', finalSeq: s?.lastSeq || 0 };
    }
    if (generation > 0 && s.sessionGeneration !== generation) {
      return { status: 'GENERATION_MISMATCH', currentGeneration: s.sessionGeneration };
    }
    return s.deliveryJournal.getDelta(generation || s.sessionGeneration, fromSeq);
  }

  public syncTerminalView(query: { sessionId: string; knownGeneration: number; lastAppliedSeq: number }): TerminalSyncViewResult {
    const s = this.materializeOnTouch(query.sessionId);
    if (!s || s.state === 'closed') {
      return { status: 'SESSION_CLOSED', finalSeq: s?.lastSeq || 0 };
    }
    if (query.knownGeneration > 0 && query.knownGeneration !== s.sessionGeneration) {
      return { status: 'GENERATION_CHANGED', currentGeneration: s.sessionGeneration };
    }
    if (query.lastAppliedSeq >= s.lastSeq) {
      return { status: 'UP_TO_DATE', generation: s.sessionGeneration, lastSeq: s.lastSeq };
    }
    const delta = s.deliveryJournal.getDelta(s.sessionGeneration, query.lastAppliedSeq + 1);
    if (delta.status === 'OK') {
      return {
        status: 'DELTA',
        generation: s.sessionGeneration,
        fromSeq: delta.fromSeq,
        throughSeq: delta.throughSeq,
        chunks: delta.chunks,
      };
    }
    if (delta.status === 'DELTA_EXPIRED') {
      return {
        status: 'DELTA_EXPIRED',
        generation: s.sessionGeneration,
        retainedFromSeq: delta.retainedFromSeq,
        retainedThroughSeq: delta.retainedThroughSeq,
      };
    }
    if (delta.status === 'GENERATION_MISMATCH') {
      return { status: 'GENERATION_CHANGED', currentGeneration: delta.currentGeneration };
    }
    return { status: 'UP_TO_DATE', generation: s.sessionGeneration, lastSeq: s.lastSeq };
  }

  public captureBaselineSeq(sessionId: string): { sessionId: string; sessionGeneration: number; baselineSeq: number } {
    const s = this.sessions.get(sessionId);
    if (!s) {
      throw new CapabilityError('INVALID_ARGUMENT', `Terminal session "${sessionId}" not found`);
    }
    if (s.disposed || (s.state !== 'running' && s.state !== 'sleeping')) {
      throw new CapabilityError('SESSION_CLOSED', `Terminal session "${sessionId}" is not running (state: ${s.state})`);
    }
    return {
      sessionId,
      sessionGeneration: s.sessionGeneration,
      baselineSeq: s.lastSeq || 0,
    };
  }

  public renameSession(id: string, name: string): boolean {
    const s = this.sessions.get(id);
    if (!s || s.splitOf || !name.trim()) return false;
    s.name = name.trim();
    this.persist();
    this.emitSession();
    return true;
  }

  public switchSession(id: string): boolean {
    const s = this.sessions.get(id);
    if (!s || s.disposed) return false;
    const targetId = s.splitOf ? s.splitOf : id;
    if (s.splitOf && !this.sessions.has(s.splitOf)) return false;
    if (this.activeSessionId === targetId) {
      return true;
    }
    const prevActive = this.activeSessionId ? this.sessions.get(this.activeSessionId) : undefined;
    if (prevActive instanceof SessionRecord && prevActive.chunks.length > 0) {
      prevActive.releaseMaterialized();
    }
    // Selecting a sleeping tab is a free read of its transcript: materializing
    // its shell here would silently undo the nap on a plain tab click.
    const target = s.splitOf ? this.sessions.get(targetId) : s;
    if (!target || target.state !== 'sleeping') {
      this.materializeOnTouch(targetId);
    }
    const nextActive = this.sessions.get(targetId);
    if (nextActive instanceof SessionRecord) {
      nextActive.lastActivityAt = Date.now();
    }
    this.activeSessionId = targetId;
    this.emitSession();
    return true;
  }

  public reorderSessions(orderIds: string[]): boolean {
    if (!Array.isArray(orderIds) || orderIds.length === 0) return false;
    const reordered = new Map<string, Session>();
    for (const id of orderIds) {
      const s = this.sessions.get(id);
      if (s) reordered.set(id, s);
    }
    for (const [id, s] of this.sessions.entries()) {
      if (!reordered.has(id)) reordered.set(id, s);
    }
    this.sessions = reordered;
    this.persist();
    this.emitSession();
    return true;
  }

  public async closeSession(id: string): Promise<boolean> {
    const s = this.sessions.get(id);
    if (!s || s.splitOf) return false;
    // Chosen while the closing row is still listed: its neighbour in its own owner's rows, not
    // the first row of every project, which would drag the selection to another project.
    const successor = pickCloseSuccessor(this.listSessions(), id, (sid) => this.sessionOwnerKey(sid));
    // Every split is its own PTY: closing the parent releases all of them, or a
    // sibling split survives as an orphan with no tab that could ever show or close it.
    const splits = [...this.sessions.values()].filter(x => x.splitOf === id);
    for (const split of splits) {
      await this.safelyKillSession(split);
      this.sessions.delete(split.id);
      this.sessionGenerations.delete(split.id);
      this.dirtySessionIds.delete(split.id);
      this.persistedFragments.delete(split.id);
      this.pruneSubscribersForSession(split.id);
      this.emit('session-closed', { id: split.id, generation: split.sessionGeneration });
    }
    await this.safelyKillSession(s);
    this.sessions.delete(id);
    this.sessionGenerations.delete(id);
    this.dirtySessionIds.delete(id);
    this.persistedFragments.delete(id);
    this.pruneSubscribersForSession(id);
    if (this.activeSessionId === id) {
      this.activeSessionId = successor;
    }
    this.emit('session-closed', { id, generation: s.sessionGeneration });
    this.persist();
    this.emitSession();
    return true;
  }

  public getActiveSessionId(): string {
    return this.activeSessionId;
  }
  public getSession(id: string, _opts?: { includeBuffer?: boolean }) {
    return this.sessions.get(id);
  }

  private subscribersForSession(sessionId: string): TerminalSubscriberState[] {
    const out: TerminalSubscriberState[] = [];
    for (const sub of this.subscribers.values()) {
      if (sub.sessionId === sessionId) out.push(sub);
    }
    return out;
  }


  private ensureColdSweepTimer(): void {
    if (this.isDisposed || this.coldSweepTimer) return;
    this.coldSweepTimer = setInterval(() => {
      if (this.isDisposed) {
        if (this.coldSweepTimer) {
          clearInterval(this.coldSweepTimer);
          this.coldSweepTimer = null;
        }
        return;
      }
      this.compressColdSessionTranscripts();
    }, COLD_SESSION_COMPRESS_AFTER_MS);
    this.coldSweepTimer.unref?.();
  }

  /**
   * Compresses `restoredTail` in-memory for sleeping, exited, or hidden/cold (>60s) sessions
   * above `RESTORED_TAIL_COMPRESS_THRESHOLD_BYTES` (32 KiB), releases stale `_materialized`
   * UTF-16 string duplicates, and evicts redundant `persistedFragments` for sleeping records.
   */
  public compressColdSessionTranscripts(
    now = Date.now(),
    coldAfterMs = COLD_SESSION_COMPRESS_AFTER_MS,
  ): { compressedSessions: number; releasedMaterialized: number; evictedFragments: number } {
    let compressedSessions = 0;
    let releasedMaterialized = 0;
    let evictedFragments = 0;
    for (const s of this.sessions.values()) {
      if (!(s instanceof SessionRecord) || s.disposed) continue;
      const isHiddenOrInactive = s.id !== this.activeSessionId || s.state === 'sleeping' || s.state === 'exited';
      const idleMs = now - s.lastActivityAt;
      const isCold = s.state === 'sleeping' || s.state === 'exited' || (isHiddenOrInactive && idleMs >= coldAfterMs);
      if (isCold && s.compressedRestoredTail === null && s.restoredTailByteLength > RESTORED_TAIL_COMPRESS_THRESHOLD_BYTES) {
        if (s.compressRestoredTail(RESTORED_TAIL_COMPRESS_THRESHOLD_BYTES)) {
          compressedSessions++;
        }
      }
      if (s.materializedBuffer !== null) {
        const matAgeMs = s.materializedAt > 0 ? now - s.materializedAt : coldAfterMs;
        if (s.state === 'sleeping' || (s.chunks.length > 0 && (isCold || matAgeMs >= coldAfterMs))) {
          if (s.releaseMaterialized()) {
            releasedMaterialized++;
          }
        }
      }
      if (s.state === 'sleeping' && s.compressedRestoredTail !== null && this.persistedFragments.delete(s.id)) {
        evictedFragments++;
      }
    }
    return { compressedSessions, releasedMaterialized, evictedFragments };
  }

  private getPauseReasons(s: Session): Set<PtyPauseReason> {
    if (s.pauseReasons instanceof Set) return s.pauseReasons;
    const set = new Set<PtyPauseReason>();
    if (s.pausedForBackpressure) set.add('queue');
    (s as unknown as { pauseReasons: Set<PtyPauseReason> }).pauseReasons = set;
    return set;
  }

  private getPauseTimers(s: Session): Map<PtyPauseReason, NodeJS.Timeout> {
    if (s.pauseFailsafeTimers instanceof Map) return s.pauseFailsafeTimers;
    const map = new Map<PtyPauseReason, NodeJS.Timeout>();
    (s as unknown as { pauseFailsafeTimers: Map<PtyPauseReason, NodeJS.Timeout> }).pauseFailsafeTimers = map;
    return map;
  }

  private addPauseReason(s: Session, reason: PtyPauseReason): void {
    if (s.disposed || s.state === 'closed' || s.state === 'sleeping') return;
    const reasons = this.getPauseReasons(s);
    const wasPaused = reasons.size > 0;
    const alreadyHasReason = reasons.has(reason);
    reasons.add(reason);
    if (!wasPaused && reasons.size > 0) {
      if (s.pty && typeof s.pty.pause === 'function') {
        try { s.pty.pause(); } catch {}
      }
    }
    // Arm a failsafe auto-resume timer for 'ws' and 'queue' so a hung/crashed subscriber or
    // wedged socket can never deadlock the PTY indefinitely. Do not reset an already armed timer
    // for the same reason, so repeated backpressure ticks cannot starve the failsafe.
    if ((reason === 'ws' || reason === 'queue') && !alreadyHasReason) {
      const timers = this.getPauseTimers(s);
      if (!timers.has(reason)) {
        const timer = setTimeout(() => {
          timers.delete(reason);
          this.onPauseFailsafeTimeout(s, reason);
        }, this.pauseFailsafeTimeoutMs);
        timer.unref?.();
        timers.set(reason, timer);
      }
    }
  }

  private removePauseReason(s: Session, reason: PtyPauseReason): void {
    const timers = this.getPauseTimers(s);
    const timer = timers.get(reason);
    if (timer) {
      clearTimeout(timer);
      timers.delete(reason);
    }
    const reasons = this.getPauseReasons(s);
    const hadReason = reasons.delete(reason);
    if (hadReason && reasons.size === 0) {
      if (s.pty && typeof s.pty.resume === 'function') {
        try { s.pty.resume(); } catch {}
      }
    }
  }

  private onPauseFailsafeTimeout(s: Session, reason: PtyPauseReason): void {
    if (s.disposed || this.sessions.get(s.id) !== s) {
      this.clearAllPauseReasons(s, false);
      return;
    }
    if (reason === 'queue') {
      // Subscriber failed to ack before the failsafe deadline: reset stale in-flight accounting
      // and flush queued chunks so the PTY resumes and does not immediately re-lock.
      s.unackedBytes = 0;
      s.inFlightChunkBytes.clear();
      if (s.pendingEmitQueue.length > 0) {
        this.drainPendingEmitQueue(s);
      }
      this.removePauseReason(s, 'queue');
      return;
    }
    this.removePauseReason(s, reason);
  }

  private clearAllPauseReasons(s: Session, resumePty = false): void {
    const timers = s.pauseFailsafeTimers;
    if (timers instanceof Map) {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    }
    const reasons = s.pauseReasons;
    const wasPaused = reasons instanceof Set ? reasons.size > 0 : Boolean(s.pausedForBackpressure);
    if (reasons instanceof Set) {
      reasons.clear();
    } else {
      s.pausedForBackpressure = false;
    }
    if (resumePty && wasPaused && s.pty && typeof s.pty.resume === 'function') {
      try { s.pty.resume(); } catch {}
    }
  }

  /**
   * Stream-transport backpressure control (e.g. WebSocket `ws.bufferedAmount` high/low watermarks
   * in `daemon-entry.ts`). Operates on the independent `'ws'` pause reason with failsafe auto-resume.
   */
  public setStreamBackpressure(sessionId: string, active: boolean): void {
    const s = this.sessions.get(sessionId);
    if (!s || s.disposed) return;
    if (active) {
      this.addPauseReason(s, 'ws');
    } else {
      this.removePauseReason(s, 'ws');
    }
  }

  /** Explicit multi-reason pause/resume control (`'queue' | 'ws' | 'handover'`). */
  public setPauseReason(sessionId: string, reason: PtyPauseReason, active: boolean): void {
    const s = this.sessions.get(sessionId);
    if (!s || s.disposed) return;
    if (active) {
      this.addPauseReason(s, reason);
    } else {
      this.removePauseReason(s, reason);
    }
  }

  /** Test seam: override the failsafe auto-resume timeout (default 5000 ms). */
  public setPauseFailsafeTimeoutForTesting(timeoutMs: number): void {
    this.pauseFailsafeTimeoutMs = Math.max(1, Math.floor(timeoutMs));
  }

  /**
   * Drain the paused session's pending queue until the low-watermark budget is spent,
   * then re-engage backpressure if unacked is still above the high watermark.
   */
  private drainPendingEmitQueue(s: Session): void {
    while (s.pendingEmitQueue.length > 0 && s.unackedBytes < BACKPRESSURE_HIGH_WATERMARK_BYTES) {
      const chunk = s.pendingEmitQueue.shift()!;
      this.emit('data', {
        sessionId: s.id,
        data: chunk.data,
        seq: chunk.seq,
        generation: chunk.generation,
      });
      s.unackedBytes += chunk.bytes;
      s.inFlightChunkBytes.set(chunk.seq, chunk.bytes);
      s.pendingEmitBytes -= chunk.bytes;
    }
    if (s.unackedBytes < BACKPRESSURE_HIGH_WATERMARK_BYTES && s.pendingEmitQueue.length === 0) {
      this.removePauseReason(s, 'queue');
    }
  }

  private enqueueBackpressureChunk(s: Session, data: string, seq: number, generation: number, bytes: number): void {
    s.pendingEmitQueue.push({ data, seq, generation, bytes });
    s.pendingEmitBytes += bytes;
    while (s.pendingEmitBytes > BACKPRESSURE_MAX_PENDING_BYTES && s.pendingEmitQueue.length > 0) {
      // The journal/transcript already captured this data; we are only dropping the
      // immediate-emission copy. Read it back via getDelta/getFullBuffer if needed.
      const dropped = s.pendingEmitQueue.shift()!;
      s.pendingEmitBytes -= dropped.bytes;
    }
  }

  /**
   * Public entry point: session went backpressure-paused. Emits paused chunks only
   * when there is room below the high watermark.
   */
  public emitChunkOrQueue(s: Session, data: string, seq: number, generation: number, bytes: number): void {
    const hasSubs = this.subscribersForSession(s.id).length > 0;
    if (!hasSubs) {
      this.emit('data', { sessionId: s.id, data, seq, generation });
      return;
    }
    if (!this.getPauseReasons(s).has('queue')) {
      this.emit('data', { sessionId: s.id, data, seq, generation });
      s.unackedBytes += bytes;
      s.inFlightChunkBytes.set(seq, bytes);
      if (s.unackedBytes > BACKPRESSURE_HIGH_WATERMARK_BYTES) {
        this.addPauseReason(s, 'queue');
      }
    } else {
      this.enqueueBackpressureChunk(s, data, seq, generation, bytes);
    }
  }

  public findSessionForWorkspace(workspacePath: string): string | undefined {
    if (!workspacePath) return undefined;
    const normalizedTarget = path.normalize(workspacePath).toLowerCase().replace(/\\/g, '/');
    for (const session of this.sessions.values()) {
      if (!session.splitOf && session.cwd) {
        const normalizedCwd = path.normalize(session.cwd).toLowerCase().replace(/\\/g, '/');
        if (normalizedCwd === normalizedTarget || normalizedTarget.startsWith(normalizedCwd) || normalizedCwd.startsWith(normalizedTarget)) {
          return session.id;
        }
      }
    }
    return undefined;
  }
  public getSessionState(): TerminalSessionStateProjection {
    const s = this.sessions.get(this.activeSessionId);
    const sessionsList = this.listSessions();
    const activeSummary = sessionsList.find(x => x.id === this.activeSessionId);
    return {
      activeSessionId: this.activeSessionId,
      sessions: sessionsList,
      splitSessionIds: activeSummary?.splitSessionIds,
      snapshot: activeSummary?.buffer || (s ? safeSliceTailJsonBounded(this.transcriptTail(s, ACTIVE_SNAPSHOT_BUDGET_BYTES), ACTIVE_SNAPSHOT_BUDGET_BYTES) : ''),
      snapshotThroughSeq: s ? (s.lastSeq || 0) : 0,
    };
  }

  /** Workspace capsule a session belongs to, or undefined for an unknown session. */
  public sessionCapsuleId(sessionId: string): string | undefined {
    const s = this.sessions.get(sessionId);
    return s ? (s.capsuleId || undefined) : undefined;
  }

  /**
   * Window owner a session belongs to, or undefined for an unknown session. Also undefined for a
   * row written before owner keys existed: that row is still matched by the capsule rule, so
   * answering with an invented owner would hand it to the wrong window.
   */
  public sessionOwnerKey(sessionId: string): string | undefined {
    const s = this.sessions.get(sessionId);
    return s ? (s.ownerKey || undefined) : undefined;
  }

  private emitSession(): void {
    this.emit('session', this.getSessionState());
  }

  public async dispose(): Promise<void> {
    if (this.isDisposed) return;
    // Disposal must be authoritative from the first synchronous step:
    // ensureSessionPty and spawn refuse on this flag, so nothing materializing
    // behind the persists below can mint a PTY that outlives this teardown.
    // The flag therefore goes up BEFORE any await, not after.
    this.isDisposed = true;
    // Allow a later canonical to be constructed after teardown (test isolation etc.):
    // each process still holds at most ONE live instance at any moment.
    TerminalManager.constructionCount = 0;
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    if (this.coldSweepTimer) {
      clearInterval(this.coldSweepTimer);
      this.coldSweepTimer = null;
    }
    for (const s of this.sessions.values()) {
      this.clearAllPauseReasons(s, false);
    }
    if (this.activePersistPromise) {
      try {
        await this.activePersistPromise;
      } catch {}
    }
    // The final flush bypasses the public persistSync guard, which would see
    // isDisposed and skip the shutdown write entirely.
    this.writePersistSync();
    this.removeAllListeners();
    const pendingKills: Promise<void>[] = [];
    for (const [, s] of this.sessions.entries()) {
      if ((s.pty as any)?._agent?._useConpty === true) {
        await this.safelyKillSession(s, { awaitConptyExitMs: 500, collectTreeKills: pendingKills });
      } else {
        pendingKills.push(this.safelyKillSession(s));
      }
    }
    await Promise.allSettled(pendingKills);
    if (this.ptyWorkerHost) {
      await this.ptyWorkerHost.dispose();
      this.ptyWorkerHost = null;
    }
    this.sessions.clear();
    this.sessionGenerations.clear();
    this.persistedFragments.clear();
    this.lastSessionPersistFailures.clear();
    this.subscribers.clear();
    this.emitTimeMs.clear();
    this.dirtySessionIds.clear();
    TerminalManager.instance = undefined;
  }

  public async waitTerminal(input: TerminalWaitInput, signal?: AbortSignal): Promise<TerminalWaitResult> {
    if (!input.sessionId) {
      throw new CapabilityError('INVALID_ARGUMENT', 'sessionId is required for terminal wait');
    }
    // A sleeping session has no shell that could ever satisfy the condition, and
    // materializing one here would silently undo the nap (an MCP terminal.wait or
    // a HaravanSyncBarrier awaitSync must never cost a PTY). Refuse explicitly
    // instead of waiting for a timeout the caller cannot explain.
    const asleep = this.sessions.get(input.sessionId);
    if (asleep && !asleep.disposed && asleep.state === 'sleeping') {
      return {
        satisfied: false,
        sessionGeneration: asleep.sessionGeneration,
        lastSeq: asleep.lastSeq || 0,
      };
    }
    const s = this.ensureSessionPty(input.sessionId) || this.sessions.get(input.sessionId);
    if (!s) {
      throw new CapabilityError('INVALID_ARGUMENT', `Terminal session ${input.sessionId} not found`);
    }
    if (input.sessionGeneration !== undefined && input.sessionGeneration !== s.sessionGeneration) {
      throw new CapabilityError(
        'SESSION_STALE',
        `Terminal session generation mismatch: requested ${input.sessionGeneration}, active is ${s.sessionGeneration}`
      );
    }
    const validConditions = ['exit', 'output-match', 'silence'];
    if (!validConditions.includes(input.condition)) {
      throw new CapabilityError('INVALID_ARGUMENT', `Unsupported wait condition: ${input.condition}`);
    }

    // Fail-fast if session already terminated and condition is not exit
    if (s.state === 'exited' || s.state === 'closed') {
      if (input.condition === 'exit') {
        return {
          satisfied: true,
          sessionGeneration: s.sessionGeneration,
          lastSeq: s.lastSeq || 0,
          exitCode: s.exitCode,
        };
      }
      throw new CapabilityError('SESSION_CLOSED', 'Terminal session already terminated');
    }

    // Fast path for output-match: output that already arrived must satisfy the
    // wait without a live event. Without afterSeq the whole tail window counts;
    // with afterSeq only chunks past that sequence count, read from the journal
    // so a chunk that landed between the caller's list/write and this wait is
    // not missed (the event for it has already fired).
    let alreadyArrivedAfterSeq = '';
    if (input.condition === 'output-match') {
      if (!input.pattern) {
        throw new CapabilityError('INVALID_ARGUMENT', 'pattern is required for output-match condition');
      }
      let regex: RegExp;
      try {
        regex = new RegExp(input.pattern);
      } catch (err) {
        throw new CapabilityError('INVALID_ARGUMENT', `Invalid regex pattern: ${(err as Error).message}`);
      }
      // Sliced off the chunk array: the buffer getter concatenates and decodes the whole live
      // transcript (up to 4MB, ~19ms) and every appended chunk drops that copy again.
      if (input.afterSeq === undefined && regex.test(safeSliceTail(s, WAIT_MATCH_WINDOW_BYTES))) {
        return {
          satisfied: true,
          sessionGeneration: s.sessionGeneration,
          lastSeq: s.lastSeq || 0,
          outputTail: safeSliceTail(s, 4096),
        };
      }
      if (input.afterSeq !== undefined && (s.lastSeq || 0) > input.afterSeq) {
        const delta = s.deliveryJournal.getDelta(s.sessionGeneration, input.afterSeq + 1);
        if (delta.status === 'OK') {
          alreadyArrivedAfterSeq = delta.chunks.map((chunk) => chunk.data).join('');
          if (alreadyArrivedAfterSeq.length > 0 && regex.test(alreadyArrivedAfterSeq)) {
            return {
              satisfied: true,
              sessionGeneration: s.sessionGeneration,
              lastSeq: delta.throughSeq,
              outputTail: safeSliceTail(s, 4096),
            };
          }
        }
      }
    }

    let regex: RegExp | undefined;
    if (input.condition === 'output-match') {
      if (!input.pattern) {
        throw new CapabilityError('INVALID_ARGUMENT', 'pattern is required for output-match condition');
      }
      try {
        regex = new RegExp(input.pattern);
      } catch (err) {
        throw new CapabilityError('INVALID_ARGUMENT', `Invalid regex pattern: ${(err as Error).message}`);
      }
    }

    return new Promise<TerminalWaitResult>((resolve, reject) => {
      let settled = false;
      let timeoutTimer: NodeJS.Timeout | null = null;
      let silenceTimer: NodeJS.Timeout | null = null;

      // What the session had produced when the wait ended without a verdict: a caller that
      // timed out or was aborted can then see whether the shell was still working.
      const waitProgressDetails = () => ({
        sessionId: input.sessionId,
        outputTail: safeSliceTail(s, 4096),
        lastSeq: s.lastSeq || 0,
        sessionGeneration: s.sessionGeneration,
      });

      const cleanup = () => {
        settled = true;
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
          timeoutTimer = null;
        }
        if (silenceTimer) {
          clearTimeout(silenceTimer);
          silenceTimer = null;
        }
        this.removeListener('data', onData);
        this.removeListener('exit', onExit);
        this.removeListener('close', onClose);
        if (signal) {
          signal.removeEventListener('abort', onAbort);
        }
      };

      const onAbort = () => {
        if (settled) return;
        cleanup();
        reject(new CapabilityError('WAIT_ABORTED', 'Terminal wait was aborted', waitProgressDetails()));
      };

      if (signal?.aborted) {
        onAbort();
        return;
      }
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      const timeoutMs = input.timeoutMs ?? 30_000;
      timeoutTimer = setTimeout(() => {
        if (settled) return;
        cleanup();
        reject(new CapabilityError('WAIT_TIMEOUT', `Terminal wait timed out after ${timeoutMs}ms`, waitProgressDetails()));
      }, timeoutMs);
      timeoutTimer.unref?.();

      let accumulatedAfterSeq = alreadyArrivedAfterSeq;
      const onData = (evt: { sessionId: string; data: string; seq: number }) => {
        if (settled || evt.sessionId !== input.sessionId) return;
        if (input.afterSeq !== undefined && evt.seq <= input.afterSeq) return;

        if (input.condition === 'output-match' && regex) {
          if (input.afterSeq !== undefined) {
            accumulatedAfterSeq += evt.data;
            if (regex.test(evt.data) || regex.test(accumulatedAfterSeq)) {
              cleanup();
              resolve({
                satisfied: true,
                sessionGeneration: s.sessionGeneration,
                lastSeq: evt.seq,
                outputTail: safeSliceTail(s, 4096),
              });
              return;
            }
          } else {
            if (regex.test(evt.data) || regex.test(safeSliceTail(s, WAIT_MATCH_WINDOW_BYTES))) {
              cleanup();
              resolve({
                satisfied: true,
                sessionGeneration: s.sessionGeneration,
                lastSeq: evt.seq,
                outputTail: safeSliceTail(s, 4096),
              });
              return;
            }
          }
        }
        if (input.condition === 'silence') {
          if (silenceTimer) clearTimeout(silenceTimer);
          silenceTimer = setTimeout(() => {
            if (settled) return;
            cleanup();
            resolve({
              satisfied: true,
              sessionGeneration: s.sessionGeneration,
              lastSeq: s.lastSeq || 0,
              outputTail: safeSliceTail(s, 4096),
            });
          }, input.silenceMs ?? 1000);
          silenceTimer.unref?.();
        }
      };

      const onExit = (evt: { sessionId: string; sessionGeneration: number; exitCode?: number }) => {
        if (settled || evt.sessionId !== input.sessionId) return;
        if (input.condition === 'exit') {
          cleanup();
          resolve({
            satisfied: true,
            sessionGeneration: s.sessionGeneration,
            lastSeq: s.lastSeq || 0,
            exitCode: evt.exitCode,
            outputTail: safeSliceTail(s, 4096),
          });
        } else {
          cleanup();
          reject(new CapabilityError('SESSION_CLOSED', 'Terminal session exited before wait condition was satisfied'));
        }
      };

      const onClose = (evt: { sessionId: string; sessionGeneration: number }) => {
        if (settled || evt.sessionId !== input.sessionId) return;
        cleanup();
        reject(new CapabilityError('SESSION_CLOSED', 'Terminal session closed before wait condition was satisfied'));
      };

      this.on('data', onData);
      this.on('exit', onExit);
      this.on('close', onClose);

      if (input.condition === 'silence') {
        silenceTimer = setTimeout(() => {
          if (settled) return;
          cleanup();
          resolve({
            satisfied: true,
            sessionGeneration: s.sessionGeneration,
            lastSeq: s.lastSeq || 0,
            outputTail: safeSliceTail(s, 4096),
          });
        }, input.silenceMs ?? 1000);
        silenceTimer.unref?.();
      }
    });
  }
}
