/**
 * Typed TypeScript facade + process-wide coordinator over `scripts/lib/spawn-queue.cjs`.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { StorageLocations } from '../config/storage-locations';
import type { MachinePressureProbeOptions, MachinePressureVerdict, SpawnWorkerKind } from './machine-pressure-probe';

export type SpawnTicketSource = 'terminal.create' | 'leader-dispatch' | 'automation' | 'omp-subagent' | (string & {});
export type SpawnTicketStatus = 'queued' | 'spawning' | 'spawned' | 'cancelled' | 'expired' | 'failed';

export interface SpawnTicketProbeSummary {
  ok: boolean;
  freeMb: number | null;
  reserveMb: number | null;
  commitFreeMb: number | null;
  cpuPct: number | null;
  lagMs: number | null;
  liveWorkers: number;
  estimatedMb: number | null;
  requiredFreeMb: number | null;
  sampledAt: number | null;
}

export interface SpawnTicket {
  ticketId: string;
  seq: number;
  source: SpawnTicketSource;
  kind: SpawnWorkerKind;
  status: SpawnTicketStatus;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
  estimatedMb: number;
  leaderId?: string | null;
  jobDir?: string | null;
  jobName?: string | null;
  label?: string | null;
  dedupeKey?: string;
  reasons: string[];
  lastProbeAt?: number;
  lastProbe?: SpawnTicketProbeSummary | null;
  payload: Record<string, unknown>;
  result?: Record<string, unknown> | null;
  error?: string | null;
  spawnedAt?: number | null;
  cancelledAt?: number | null;
  expiredAt?: number | null;
  position?: number;
  waitedMs?: number;
  waitedSec?: number;
  expiresInMs?: number | null;
}

export interface SpawnEnqueueRequest {
  source: SpawnTicketSource;
  kind: SpawnWorkerKind;
  estimatedMb?: number;
  ttlMs?: number;
  leaderId?: string | null;
  jobDir?: string | null;
  jobName?: string | null;
  label?: string | null;
  dedupeKey?: string;
  reasons: string[];
  probe?: MachinePressureVerdict | null;
  payload?: Record<string, unknown>;
}

export interface SpawnEnqueueResult {
  queued: true;
  deduped?: boolean;
  ticketId: string;
  position: number;
  reasons: string[];
  expiresAt: number;
  createdAt: number;
  kind: SpawnWorkerKind;
  source: SpawnTicketSource;
  estimatedMb?: number;
  probe: SpawnTicketProbeSummary | null;
}

export interface SpawnCancelResult {
  cancelled: boolean;
  ticketId?: string;
  status?: SpawnTicketStatus;
  reason?: string;
  ticket?: SpawnTicket;
}

export interface SpawnQueueSnapshot {
  schema: string;
  queueFile: string;
  count: number;
  totalPending: number;
  spawningCount: number;
  inFlightReservedMb: number;
  pending: SpawnTicket[];
  spawning: SpawnTicket[];
  recent: SpawnTicket[];
  activeTimer?: boolean;
}

export interface SpawnDrainResult {
  spawned: Array<{ ticketId: string; source: string; kind: string; result: Record<string, unknown> }>;
  failed: Array<{ ticketId: string; error: string }>;
  expired: string[];
  blocked: boolean;
  blockReasons: string[];
  remaining: number;
  empty: boolean;
}

export type SpawnTicketExecutor = (
  ticket: SpawnTicket,
  probe: MachinePressureVerdict,
) => Promise<Record<string, unknown> | { requeue: true; reasons?: string[] } | void> | Record<string, unknown> | { requeue: true; reasons?: string[] } | void;

export interface SpawnQueueOptions {
  dataRoot?: string;
  configDir?: string;
  runsDir?: string;
  queueDir?: string;
  env?: NodeJS.ProcessEnv;
  pollMs?: number;
  defaultTtlMs?: number;
  rampUpReserveMs?: number;
  spawningStaleMs?: number;
  now?: () => number;
  pidAlive?: (pid: number) => boolean;
  probe?: (opts: MachinePressureProbeOptions) => Promise<MachinePressureVerdict>;
  onEvent?: (event: Record<string, unknown>) => void;
}

export interface ISpawnQueue {
  readonly queueDir: string;
  readonly queueFile: string;
  readonly eventsFile: string;
  readonly hasActiveTimer: boolean;
  registerExecutor(source: SpawnTicketSource, fn: SpawnTicketExecutor): () => void;
  recoverAndArmIfNeeded(): number;
  syncTimerState(): void;
  startWatching?(): boolean;
  stopWatching?(): void;
  enqueue(request: SpawnEnqueueRequest): SpawnEnqueueResult;
  cancel(ticketId: string, reason?: string): SpawnCancelResult;
  get(ticketId: string): SpawnTicket | null;
  list(opts?: { leaderId?: string; source?: string; jobDir?: string; recentLimit?: number }): SpawnQueueSnapshot;
  getInFlightReservedMb(): number;
  recordImmediateSpawn(kind: SpawnWorkerKind, estimatedMb?: number, refId?: string | null): void;
  kick(): Promise<SpawnDrainResult>;
  drainOnce(opts?: { maxSpawns?: number }): Promise<SpawnDrainResult>;
  stop(): void;
  dispose(): Promise<void>;
}

function resolveScriptsLib(fileName: string): string {
  let dir = __dirname;
  for (let i = 0; i < 8; i++) {
    const candidate = path.join(dir, 'scripts', 'lib', fileName);
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.resolve(__dirname, '..', '..', '..', 'scripts', 'lib', fileName);
}

// eslint-disable-next-line @typescript-eslint/no-require-imports
const raw = require(resolveScriptsLib('spawn-queue.cjs')) as {
  QUEUE_SCHEMA: string;
  EVENT_SCHEMA: string;
  DEFAULT_POLL_MS: number;
  DEFAULT_TTL_MS: number;
  DEFAULT_RAMP_UP_RESERVE_MS: number;
  TICKET_ID_RE: RegExp;
  isTicketId: (value: unknown) => value is string;
  queueDirOf: (opts?: { dataRoot?: string; queueDir?: string; env?: NodeJS.ProcessEnv }) => string;
  queueFileOf: (opts?: { dataRoot?: string; queueDir?: string; env?: NodeJS.ProcessEnv }) => string;
  eventsFileOf: (opts?: { dataRoot?: string; queueDir?: string; env?: NodeJS.ProcessEnv }) => string;
  readQueueEvents: (opts?: { dataRoot?: string; queueDir?: string; leaderId?: string; sinceAt?: number; event?: string }) => Array<Record<string, unknown>>;
  readSpawnQueueSnapshot: (opts?: { dataRoot?: string; queueDir?: string; leaderId?: string; source?: string; jobDir?: string; recentLimit?: number; now?: number | (() => number) }) => SpawnQueueSnapshot;
  SpawnQueue: new (options?: SpawnQueueOptions) => ISpawnQueue;
};

export const QUEUE_SCHEMA = raw.QUEUE_SCHEMA;
export const EVENT_SCHEMA = raw.EVENT_SCHEMA;
export const DEFAULT_POLL_MS = raw.DEFAULT_POLL_MS;
export const DEFAULT_TTL_MS = raw.DEFAULT_TTL_MS;
export const DEFAULT_RAMP_UP_RESERVE_MS = raw.DEFAULT_RAMP_UP_RESERVE_MS;
export const TICKET_ID_RE = raw.TICKET_ID_RE;
export const isTicketId = raw.isTicketId;
export const queueDirOf = raw.queueDirOf;
export const queueFileOf = raw.queueFileOf;
export const eventsFileOf = raw.eventsFileOf;
export const readQueueEvents = raw.readQueueEvents;
export const readSpawnQueueSnapshot = raw.readSpawnQueueSnapshot;
export const SpawnQueue = raw.SpawnQueue;

let sharedQueue: ISpawnQueue | null = null;
let sharedQueueDataRoot: string | null = null;

/**
 * Process-wide lazy accessor for the main-process durable SpawnQueue.
 * Recreates cleanly if `ANTIFAN_DATA_ROOT` changes across isolated test cases.
 */
export function getSharedSpawnQueue(options?: SpawnQueueOptions): ISpawnQueue {
  const dataRoot = options?.dataRoot ? path.resolve(options.dataRoot) : StorageLocations.getDataRoot();
  if (!sharedQueue || sharedQueueDataRoot !== dataRoot) {
    if (sharedQueue) {
      sharedQueue.stop();
    }
    sharedQueue = new SpawnQueue({
      dataRoot,
      configDir: options?.configDir ?? StorageLocations.getConfigDir(dataRoot),
      ...options,
    });
    sharedQueueDataRoot = dataRoot;
  }
  return sharedQueue;
}

export function stopSharedSpawnQueue(): void {
  if (sharedQueue) {
    sharedQueue.stop();
  }
}

export async function disposeSharedSpawnQueue(): Promise<void> {
  if (sharedQueue) {
    await sharedQueue.dispose();
  }
}

export function setSharedSpawnQueueForTests(queue: ISpawnQueue | null, dataRoot?: string | null): void {
  if (sharedQueue && sharedQueue !== queue) {
    sharedQueue.stop();
  }
  sharedQueue = queue;
  sharedQueueDataRoot = queue ? (dataRoot ?? StorageLocations.getDataRoot()) : null;
}
