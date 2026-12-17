'use strict';
/**
 * Durable FIFO Spawn Queue under `<dataRoot>/runtime/spawn-queue/`.
 *
 * Guarantees:
 * - Strict FIFO ordering (monotonic `seq`) persisted atomically across app restarts.
 * - Zero idle polling: no timer runs when the queue has 0 pending executable tickets.
 * - Low-cadence chained `setTimeout` (`DEFAULT_POLL_MS = 10_000`, `.unref()`) while pending
 *   tickets wait for host RAM/CPU/lag to recover, plus immediate `kick()` on resource release.
 * - In-flight ramp-up RAM reservation (`DEFAULT_RAMP_UP_RESERVE_MS = 15_000`) shared across
 *   processes via `queue.json`, so two back-to-back spawns never overshoot the 2048 MB floor.
 * - Ticket cancellation, TTL expiration, restart recovery of stale `spawning` tickets,
 *   append-only `events.jsonl`, optional `<jobDir>/queue-events.jsonl`, and Leader mailbox
 *   wake notification in `<dataRoot>/leader/<leaderId>/inbox.jsonl`.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {
  DEFAULT_WORKER_ESTIMATES_MB,
  probeMachinePressure,
  readSpawnGateConfig,
  resolveDataRoot,
} = require('./machine-pressure-probe.cjs');

const QUEUE_SCHEMA = 'spawn-queue/1';
const EVENT_SCHEMA = 'spawn-queue-event/1';
const INBOX_SCHEMA = 'leader-inbox/1';
const QUEUE_DIR_NAME = 'spawn-queue';
const QUEUE_FILE_NAME = 'queue.json';
const QUEUE_LOCK_FILE_NAME = 'queue.lock';
const EVENTS_FILE_NAME = 'events.jsonl';

const DEFAULT_POLL_MS = 10_000;
const DEFAULT_TTL_MS = 30 * 60_000;
const DEFAULT_RAMP_UP_RESERVE_MS = 15_000;
const DEFAULT_SPAWNING_STALE_MS = 2 * 60_000;
const DEFAULT_LOCK_TIMEOUT_MS = 3_000;
const DEFAULT_LOCK_STALE_MS = 30_000;
const MAX_RECENT_HISTORY = 100;
const TICKET_ID_RE = /^sq-[A-Za-z0-9_-]{4,80}$/;
const TERMINAL_ID_RE = /^[A-Za-z0-9._-]+$/;
const RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

const ENV_POLL_MS = 'ANTIFAN_SPAWN_QUEUE_POLL_MS';
const ENV_TTL_MS = 'ANTIFAN_SPAWN_QUEUE_TTL_MS';
const ENV_RAMP_UP_MS = 'ANTIFAN_SPAWN_RAMP_UP_MS';

function isTicketId(value) {
  return typeof value === 'string' && TICKET_ID_RE.test(value.trim());
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    // Fallback if SharedArrayBuffer unavailable
  }
}

function queueDirOf(options = {}) {
  if (typeof options.queueDir === 'string' && options.queueDir.trim()) {
    return path.resolve(options.queueDir.trim());
  }
  return path.join(resolveDataRoot(options), 'runtime', QUEUE_DIR_NAME);
}

function queueFileOf(options = {}) {
  return path.join(queueDirOf(options), QUEUE_FILE_NAME);
}

function eventsFileOf(options = {}) {
  return path.join(queueDirOf(options), EVENTS_FILE_NAME);
}

function leaderInboxFileOf(dataRoot, leaderId) {
  if (!dataRoot || typeof leaderId !== 'string' || !TERMINAL_ID_RE.test(leaderId.trim())) return null;
  return path.join(path.resolve(dataRoot), 'leader', leaderId.trim(), 'inbox.jsonl');
}

function emptyState(now = Date.now()) {
  return {
    schema: QUEUE_SCHEMA,
    nextSeq: 1,
    updatedAt: now,
    tickets: [],
    recentSpawns: [],
  };
}

function readQueueState(queueFile, now = Date.now()) {
  for (let attempt = 0; ; attempt++) {
    try {
      const raw = fs.readFileSync(queueFile, 'utf8');
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return emptyState(now);
      const tickets = Array.isArray(parsed.tickets) ? parsed.tickets : [];
      const maxSeq = tickets.reduce((m, t) => (Number.isInteger(t?.seq) && t.seq > m ? t.seq : m), 0);
      const nextSeq = Number.isInteger(parsed.nextSeq) && parsed.nextSeq > maxSeq ? parsed.nextSeq : maxSeq + 1;
      const recentSpawns = Array.isArray(parsed.recentSpawns) ? parsed.recentSpawns : [];
      return {
        schema: QUEUE_SCHEMA,
        nextSeq,
        updatedAt: Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : now,
        tickets,
        recentSpawns,
      };
    } catch (err) {
      if (err?.code === 'ENOENT') return emptyState(now);
      if (attempt < 5 && RETRY_CODES.has(err?.code)) {
        sleepSync(20 * (attempt + 1));
        continue;
      }
      return emptyState(now);
    }
  }
}

function writeQueueStateAtomic(queueFile, state, now = Date.now()) {
  const dir = path.dirname(queueFile);
  fs.mkdirSync(dir, { recursive: true });
  const payload = {
    schema: QUEUE_SCHEMA,
    nextSeq: state.nextSeq,
    updatedAt: now,
    tickets: state.tickets,
    recentSpawns: (state.recentSpawns || []).filter((r) => r && Number.isFinite(r.expiresAt) && r.expiresAt > now),
  };
  const tmp = path.join(dir, `.queue.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`);
  fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(tmp, queueFile);
      return;
    } catch (err) {
      if (attempt >= 8 || !RETRY_CODES.has(err?.code)) {
        try {
          fs.rmSync(tmp, { force: true });
        } catch {}
        throw err;
      }
      sleepSync(25 * (attempt + 1));
    }
  }
}

/**
 * Cross-process exclusive lock (`O_EXCL`) around short read-modify-write mutations of `queue.json`
 * (especially ticket claiming between the Electron main watcher and CLI `wait-any` drainer).
 * Recovers stale locks left behind by dead PIDs or exceeding `staleMs`.
 */
function withQueueLock(queueDir, fn, { timeoutMs = DEFAULT_LOCK_TIMEOUT_MS, staleMs = DEFAULT_LOCK_STALE_MS, nowFn = Date.now } = {}) {
  fs.mkdirSync(queueDir, { recursive: true });
  const lockFile = path.join(queueDir, QUEUE_LOCK_FILE_NAME);
  const nonce = crypto.randomBytes(6).toString('hex');
  const deadline = Date.now() + Math.max(50, timeoutMs);
  let acquired = false;
  let attempt = 0;

  while (Date.now() <= deadline) {
    try {
      const fd = fs.openSync(
        lockFile,
        fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_RDWR,
        0o600,
      );
      try {
        const rec = JSON.stringify({ pid: process.pid, at: nowFn(), wallAt: Date.now(), nonce });
        fs.writeFileSync(fd, rec, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST' && !RETRY_CODES.has(err?.code)) {
        throw err;
      }
      // Inspect existing lock for staleness (dead owner PID or expired TTL).
      if (err?.code === 'EEXIST') {
        try {
          const raw = fs.readFileSync(lockFile, 'utf8');
          const parsed = raw ? JSON.parse(raw) : null;
          const ownerPid = parsed && Number.isInteger(parsed.pid) ? parsed.pid : null;
          const lockWallAt = parsed && Number.isFinite(parsed.wallAt) ? parsed.wallAt : (parsed && Number.isFinite(parsed.at) ? parsed.at : 0);
          const ownerDead = ownerPid !== null && ownerPid !== process.pid && !isPidAlive(ownerPid);
          const lockExpired = lockWallAt > 0 && (Date.now() - lockWallAt) > staleMs;
          if (ownerDead || lockExpired) {
            try {
              fs.unlinkSync(lockFile);
              continue;
            } catch {}
          }
        } catch (readErr) {
          // Empty/corrupt lock older than 1s or already vanished: check stat mtime before unlinking.
          if (readErr?.code === 'ENOENT') continue;
          try {
            const st = fs.statSync(lockFile);
            if (Date.now() - st.mtimeMs > Math.min(staleMs, 5_000)) {
              fs.unlinkSync(lockFile);
              continue;
            }
          } catch {}
        }
      }
      attempt += 1;
      sleepSync(Math.min(25, 5 * attempt));
    }
  }

  if (!acquired) {
    return { locked: false, value: undefined };
  }

  try {
    return { locked: true, value: fn() };
  } finally {
    try {
      const raw = fs.readFileSync(lockFile, 'utf8');
      const parsed = raw ? JSON.parse(raw) : null;
      if (!parsed || parsed.nonce === nonce) {
        fs.unlinkSync(lockFile);
      }
    } catch {
      try {
        fs.unlinkSync(lockFile);
      } catch {}
    }
  }
}

function appendJsonlSafe(filePath, record) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.appendFileSync(filePath, `${JSON.stringify(record)}\n`, 'utf8');
  } catch {
    // Event logging is best-effort and must never crash the drainer
  }
}

function compactHistory(state) {
  const active = [];
  const terminal = [];
  for (const t of state.tickets) {
    if (t.status === 'queued' || t.status === 'spawning') active.push(t);
    else terminal.push(t);
  }
  active.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
  terminal.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  state.tickets = [...active, ...terminal.slice(0, MAX_RECENT_HISTORY)];
}

function summarizeProbe(probe) {
  if (!probe || typeof probe !== 'object') return null;
  return {
    ok: probe.ok === true,
    freeMb: probe.freeMb ?? null,
    reserveMb: probe.reserveMb ?? null,
    commitFreeMb: probe.commitFreeMb ?? null,
    cpuPct: probe.cpuPct ?? null,
    lagMs: probe.lagMs ?? null,
    liveWorkers: probe.liveWorkers ?? 0,
    estimatedMb: probe.estimatedMb ?? null,
    requiredFreeMb: probe.requiredFreeMb ?? null,
    sampledAt: probe.sampledAt ?? null,
  };
}

function activeInFlightReservedMb(state, now) {
  let sum = 0;
  for (const entry of state.recentSpawns || []) {
    if (entry && Number.isFinite(entry.expiresAt) && entry.expiresAt > now && Number.isFinite(entry.estimatedMb)) {
      sum += Math.max(0, entry.estimatedMb);
    }
  }
  // Also count tickets currently mid-spawn
  for (const t of state.tickets || []) {
    if (t && t.status === 'spawning' && Number.isFinite(t.estimatedMb)) {
      sum += Math.max(0, t.estimatedMb);
    }
  }
  return Math.round(sum);
}

/**
 * Append a Leader wake event to `<dataRoot>/leader/<leaderId>/inbox.jsonl` (compatible with fleet-watch/leader-wake).
 */
function notifyLeaderInbox({ dataRoot, leaderId, eventKind, ticket, detail, now }) {
  const inboxFile = leaderInboxFileOf(dataRoot, leaderId);
  if (!inboxFile) return null;
  let lastSeq = 0;
  const seenKeys = new Set();
  try {
    const raw = fs.readFileSync(inboxFile, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const rec = JSON.parse(line);
        if (Number.isInteger(rec.seq) && rec.seq > lastSeq) lastSeq = rec.seq;
        if (typeof rec.key === 'string') seenKeys.add(rec.key);
      } catch {}
    }
  } catch {
    // File may not exist yet
  }
  const key = `spawn_queue:${eventKind}:${ticket.ticketId}`;
  if (seenKeys.has(key)) return null;
  const sessionId =
    (typeof ticket.result?.sessionId === 'string' && ticket.result.sessionId) ||
    (typeof ticket.result?.worker === 'string' && ticket.result.worker) ||
    null;
  const record = {
    schema: INBOX_SCHEMA,
    seq: lastSeq + 1,
    key,
    kind: eventKind,
    rawKind: eventKind,
    wake: true,
    at: now,
    leader: leaderId,
    terminal: sessionId,
    job: ticket.jobName ?? null,
    jobDir: ticket.jobDir ?? null,
    ticketId: ticket.ticketId,
    source: ticket.source,
    workerKind: ticket.kind,
    ...(ticket.result ? { result: ticket.result } : {}),
    ...(ticket.error ? { error: ticket.error } : {}),
    detail: detail || `ticket ${ticket.ticketId} (${ticket.kind}/${ticket.source}) ${eventKind}`,
  };
  appendJsonlSafe(inboxFile, record);
  return record;
}

/**
 * Read queue events appended to `events.jsonl` after `sinceAt` (or all when omitted).
 */
function readQueueEvents(options = {}) {
  const file = eventsFileOf(options);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const out = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const ev = JSON.parse(line);
      if (!ev || typeof ev !== 'object') continue;
      if (options.leaderId && ev.leaderId !== options.leaderId) continue;
      if (options.sinceAt !== undefined && !(typeof ev.at === 'number' && ev.at > options.sinceAt)) continue;
      if (options.event && ev.event !== options.event) continue;
      out.push(ev);
    } catch {}
  }
  return out;
}

/**
 * Pure read-only snapshot of queued/recent tickets from disk (safe for CLI `status` / `needs-me` / `terminal.list`).
 */
function readSpawnQueueSnapshot(options = {}) {
  const now = typeof options.now === 'function' ? options.now() : (options.now ?? Date.now());
  const file = queueFileOf(options);
  const state = readQueueState(file, now);
  const leaderFilter = options.leaderId || null;
  const sourceFilter = options.source || null;
  const jobDirFilter = options.jobDir ? path.resolve(options.jobDir).replace(/\\/g, '/').toLowerCase() : null;

  const allQueued = state.tickets
    .filter((t) => t && t.status === 'queued' && !(Number.isFinite(t.expiresAt) && now >= t.expiresAt))
    .sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));

  const posMap = new Map();
  allQueued.forEach((t, idx) => posMap.set(t.ticketId, idx + 1));

  const matches = (t) => {
    if (!t) return false;
    if (leaderFilter && t.leaderId !== leaderFilter) return false;
    if (sourceFilter && t.source !== sourceFilter) return false;
    if (jobDirFilter) {
      const td = typeof t.jobDir === 'string' && t.jobDir ? path.resolve(t.jobDir).replace(/\\/g, '/').toLowerCase() : '';
      if (td !== jobDirFilter) return false;
    }
    return true;
  };

  const pending = allQueued.filter(matches).map((t) => {
    const waitedMs = Math.max(0, now - (t.createdAt ?? now));
    return {
      ...t,
      position: posMap.get(t.ticketId) ?? 1,
      waitedMs,
      waitedSec: Math.floor(waitedMs / 1000),
      expiresInMs: Number.isFinite(t.expiresAt) ? Math.max(0, t.expiresAt - now) : null,
    };
  });

  const spawning = state.tickets
    .filter((t) => t && t.status === 'spawning' && matches(t))
    .map((t) => ({
      ...t,
      waitedMs: Math.max(0, now - (t.createdAt ?? now)),
      waitedSec: Math.floor(Math.max(0, now - (t.createdAt ?? now)) / 1000),
    }));

  const recentLimit = Number.isInteger(options.recentLimit) ? Math.max(0, options.recentLimit) : 20;
  const recent = state.tickets
    .filter((t) => t && t.status !== 'queued' && t.status !== 'spawning' && matches(t))
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    .slice(0, recentLimit);

  return {
    schema: QUEUE_SCHEMA,
    queueFile: file.replace(/\\/g, '/'),
    count: pending.length,
    totalPending: allQueued.length,
    spawningCount: spawning.length,
    inFlightReservedMb: activeInFlightReservedMb(state, now),
    pending,
    spawning,
    recent,
  };
}

// A ticket can outlive the process which queued it. Inspect both references,
// including on drain, before handing control to any pane-creating executor.
function assertQueueable(request) {
  const dirs = new Set();
  for (const value of [request.jobDir, request.payload?.jobDir]) {
    if (!value) continue;
    const dir = path.resolve(value);
    if (dirs.has(dir)) continue;
    dirs.add(dir);
    if (fs.existsSync(path.join(dir, '.pilot'))) throw new Error('Cannot queue a pilot job');
    let job;
    try {
      job = JSON.parse(fs.readFileSync(path.join(dir, 'job.json'), 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') continue; // event-only folder, not necessarily a Leader job
      throw new Error('Unreadable job in spawn queue');
    }
    if (Object.hasOwn(job, 'autonomy') && job.autonomy?.mode !== 'observe') {
      throw new Error('Cannot queue a pilot job or an unrecognized autonomy mode');
    }
  }
  if (dirs.size > 1) throw new Error('Conflicting spawn queue job paths');
}

function persistJobSpawnEvent(ticket, record) {
  if (!ticket || !ticket.jobDir || !record) return;
  const ev = record.event;
  if (ev !== 'failed' && ev !== 'expired' && ev !== 'spawned' && ev !== 'cancelled') return;
  const jobFile = path.join(ticket.jobDir, 'job.json');
  try {
    if (!fs.existsSync(jobFile)) return;
    const raw = fs.readFileSync(jobFile, 'utf8');
    const job = JSON.parse(raw);
    if (!job || typeof job !== 'object' || job.schema !== 'leader-job/1' || job.state === 'closed') return;
    if (job.autonomy?.mode === 'pilot' || fs.existsSync(path.join(ticket.jobDir, '.pilot'))) return;
    const recordAt = Number(record.at) || Date.now();
    const prevAt = Number.isFinite(job.spawnError?.at) ? Number(job.spawnError.at) : null;
    if (ev === 'spawned' || ev === 'cancelled') {
      if (!job.spawnError) return;
      if (prevAt !== null && recordAt < prevAt) return;
      delete job.spawnError;
      job.updatedAt = Math.max(Number(job.updatedAt) || 0, recordAt);
    } else {
      if (prevAt !== null && recordAt < prevAt) return;
      job.spawnError = {
        event: ev,
        at: recordAt,
        ticketId: record.ticketId ?? ticket.ticketId ?? null,
        source: record.source ?? ticket.source ?? null,
        kind: record.kind ?? ticket.kind ?? null,
        error:
          typeof record.error === 'string' && record.error.trim()
            ? record.error.trim()
            : ev === 'expired'
              ? 'queued spawn expired before host resources became available'
              : 'queued spawn failed',
        waitedMs: Number.isFinite(record.waitedMs) ? record.waitedMs : null,
      };
      job.updatedAt = Math.max(Number(job.updatedAt) || 0, recordAt);
    }
    const tmp = `${jobFile}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    fs.writeFileSync(tmp, `${JSON.stringify(job, null, 2)}\n`, 'utf8');
    try {
      fs.renameSync(tmp, jobFile);
    } catch {
      fs.writeFileSync(jobFile, `${JSON.stringify(job, null, 2)}\n`, 'utf8');
      try {
        fs.unlinkSync(tmp);
      } catch {}
    }
  } catch {
    // Best-effort durable mirror onto job.json; never break queue drain on unreadable job file.
  }
}

class SpawnQueue {
  constructor(options = {}) {
    this.env = options.env ?? process.env;
    this.dataRoot = resolveDataRoot({ dataRoot: options.dataRoot, env: this.env });
    this.configDir = options.configDir;
    this.runsDir = options.runsDir;
    this.queueDir = queueDirOf({ queueDir: options.queueDir, dataRoot: this.dataRoot, env: this.env });
    this.queueFile = path.join(this.queueDir, QUEUE_FILE_NAME);
    this.eventsFile = path.join(this.queueDir, EVENTS_FILE_NAME);
    this.nowFn = options.now ?? Date.now;
    this.pidAliveFn = options.pidAlive ?? isPidAlive;

    const envPoll = Number(this.env?.[ENV_POLL_MS]);
    this.pollMs = Math.max(
      20,
      Number.isFinite(options.pollMs)
        ? Math.floor(options.pollMs)
        : Number.isFinite(envPoll) && envPoll >= 20
          ? Math.floor(envPoll)
          : DEFAULT_POLL_MS,
    );
    const envTtl = Number(this.env?.[ENV_TTL_MS]);
    this.defaultTtlMs = Math.max(
      1_000,
      Number.isFinite(options.defaultTtlMs)
        ? Math.floor(options.defaultTtlMs)
        : Number.isFinite(envTtl) && envTtl >= 1_000
          ? Math.floor(envTtl)
          : DEFAULT_TTL_MS,
    );
    const envRamp = Number(this.env?.[ENV_RAMP_UP_MS]);
    this.rampUpReserveMs = Math.max(
      0,
      Number.isFinite(options.rampUpReserveMs)
        ? Math.floor(options.rampUpReserveMs)
        : Number.isFinite(envRamp) && envRamp >= 0
          ? Math.floor(envRamp)
          : DEFAULT_RAMP_UP_RESERVE_MS,
    );
    this.spawningStaleMs = Math.max(
      1_000,
      Number.isFinite(options.spawningStaleMs) ? Math.floor(options.spawningStaleMs) : DEFAULT_SPAWNING_STALE_MS,
    );
    this.probeFn = options.probe ?? ((probeOpts) => probeMachinePressure({ ...probeOpts, dataRoot: this.dataRoot, configDir: this.configDir, runsDir: this.runsDir, env: this.env }));
    this.onEvent = typeof options.onEvent === 'function' ? options.onEvent : null;

    this.executors = new Map();
    this.timer = null;
    this.watcher = null;
    this.watchDebounce = null;
    this.stopped = false;
    this.drainInFlight = null;
    this.drainAgain = false;
  }

  /**
   * Watch `queueDir` for tickets written by external short-lived CLI processes (e.g.
   * `leader-job.mjs dispatch`). Zero polling while idle: the OS watcher wakes only on
   * file renames/writes and arms the poll timer iff pending executable tickets exist.
   */
  startWatching() {
    if (this.stopped || this.watcher) return false;
    try {
      fs.mkdirSync(this.queueDir, { recursive: true });
      this.watcher = fs.watch(this.queueDir, (_eventType, filename) => {
        if (this.stopped) return;
        const name = typeof filename === 'string' ? filename : '';
        if (name && name !== QUEUE_FILE_NAME && !name.startsWith('.queue.tmp-')) return;
        if (this.watchDebounce) clearTimeout(this.watchDebounce);
        this.watchDebounce = setTimeout(() => {
          this.watchDebounce = null;
          if (this.stopped) return;
          this.recoverAndArmIfNeeded();
        }, 150);
        if (typeof this.watchDebounce.unref === 'function') this.watchDebounce.unref();
      });
      if (typeof this.watcher.unref === 'function') this.watcher.unref();
      return true;
    } catch {
      this.watcher = null;
      return false;
    }
  }

  stopWatching() {
    if (this.watchDebounce) {
      clearTimeout(this.watchDebounce);
      this.watchDebounce = null;
    }
    if (this.watcher) {
      try {
        this.watcher.close();
      } catch {}
      this.watcher = null;
    }
  }

  get hasActiveTimer() {
    return this.timer !== null;
  }

  registerExecutor(source, fn) {
    if (typeof source !== 'string' || !source.trim()) throw new Error('source is required');
    if (typeof fn !== 'function') throw new Error('executor must be a function');
    this.executors.set(source.trim(), fn);
    if (!this.stopped) {
      this.recoverAndArmIfNeeded();
    }
    return () => {
      if (this.executors.get(source.trim()) === fn) {
        this.executors.delete(source.trim());
        this.syncTimerState();
      }
    };
  }

  _emitEvent(eventObj, ticket) {
    const record = {
      schema: EVENT_SCHEMA,
      at: eventObj.at ?? this.nowFn(),
      ...eventObj,
    };
    appendJsonlSafe(this.eventsFile, record);
    if (ticket?.jobDir) {
      try {
        if (fs.existsSync(ticket.jobDir)) {
          appendJsonlSafe(path.join(ticket.jobDir, 'queue-events.jsonl'), record);
        }
      } catch {}
      persistJobSpawnEvent(ticket, record);
    }
    if (ticket?.leaderId && (record.event === 'spawned' || record.event === 'failed' || record.event === 'expired')) {
      const inboxKind =
        record.event === 'spawned' ? 'spawned' : record.event === 'failed' ? 'spawn_failed' : 'spawn_expired';
      const detail =
        record.event === 'spawned'
          ? `queued ${ticket.kind} (${ticket.source}) spawned${ticket.result?.sessionId ? `: ${ticket.result.sessionId}` : ''}`
          : record.event === 'expired'
            ? `queued ${ticket.kind} (${ticket.source}) expired after ${Math.round((record.at - ticket.createdAt) / 1000)}s`
            : `queued ${ticket.kind} (${ticket.source}) failed: ${ticket.error || 'unknown error'}`;
      notifyLeaderInbox({
        dataRoot: this.dataRoot,
        leaderId: ticket.leaderId,
        eventKind: inboxKind,
        ticket,
        detail,
        now: record.at,
      });
    }
    if (this.onEvent) {
      try {
        this.onEvent(record);
      } catch {}
    }
    return record;
  }

  _expireAndRecover(state, now) {
    let changed = false;
    const expiredTickets = [];
    for (const t of state.tickets) {
      if (!t) continue;
      if (t.status === 'spawning') {
        const ownerDead = Number.isInteger(t.ownerPid) && t.ownerPid !== process.pid && !this.pidAliveFn(t.ownerPid);
        const tooOld = Number.isFinite(t.spawningAt) && now - t.spawningAt >= this.spawningStaleMs;
        if (ownerDead || tooOld) {
          if (Number.isFinite(t.expiresAt) && now >= t.expiresAt) {
            t.status = 'expired';
            t.expiredAt = now;
            t.updatedAt = now;
            delete t.ownerPid;
            expiredTickets.push(t);
          } else {
            t.status = 'queued';
            t.updatedAt = now;
            delete t.ownerPid;
            delete t.spawningAt;
          }
          changed = true;
        }
      } else if (t.status === 'queued' && Number.isFinite(t.expiresAt) && now >= t.expiresAt) {
        t.status = 'expired';
        t.expiredAt = now;
        t.updatedAt = now;
        expiredTickets.push(t);
        changed = true;
      }
    }
    if (changed) {
      compactHistory(state);
    }
    return { changed, expiredTickets };
  }

  _pendingExecutable(state) {
    return state.tickets
      .filter((t) => t && t.status === 'queued' && this.executors.has(t.source))
      .sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
  }

  _allPending(state) {
    return state.tickets
      .filter((t) => t && t.status === 'queued')
      .sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
  }

  /**
   * Recover persisted state after restart and start the low-cadence timer ONLY if executable queued tickets exist.
   * Idle invariant: when the queue is empty, zero timers are scheduled.
   */
  recoverAndArmIfNeeded() {
    if (this.stopped) return 0;
    const now = this.nowFn();
    const state = readQueueState(this.queueFile, now);
    const { changed, expiredTickets } = this._expireAndRecover(state, now);
    if (changed) {
      writeQueueStateAtomic(this.queueFile, state, now);
      for (const t of expiredTickets) {
        this._emitEvent(
          { event: 'expired', at: now, ticketId: t.ticketId, source: t.source, kind: t.kind, leaderId: t.leaderId ?? null, jobDir: t.jobDir ?? null, jobName: t.jobName ?? null, label: t.label ?? null, waitedMs: Math.max(0, now - t.createdAt) },
          t,
        );
      }
    }
    const executableCount = this._pendingExecutable(state).length;
    if (executableCount > 0) {
      this._armTimer();
    } else {
      this._clearTimer();
    }
    return executableCount;
  }

  syncTimerState() {
    if (this.stopped) {
      this._clearTimer();
      return;
    }
    const now = this.nowFn();
    const state = readQueueState(this.queueFile, now);
    const executableCount = this._pendingExecutable(state).length;
    if (executableCount > 0) {
      this._armTimer();
    } else {
      this._clearTimer();
    }
  }

  _armTimer() {
    if (this.stopped || this.timer !== null) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.stopped) return;
      void this.drainOnce().finally(() => {
        if (!this.stopped) this.syncTimerState();
      });
    }, this.pollMs);
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  _clearTimer() {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  /**
   * Enqueue a spawn request into the durable FIFO queue and immediately return ticket metadata.
   */
  enqueue(request) {
    if (!request || typeof request !== 'object') throw new Error('enqueue request object is required');
    const source = typeof request.source === 'string' && request.source.trim() ? request.source.trim() : 'terminal.create';
    const kind = typeof request.kind === 'string' && request.kind.trim() ? request.kind.trim().toLowerCase() : 'agy';
    if (kind === 'headless') {
      throw new Error('headless workers were removed; dispatch without --headless');
    }
    assertQueueable(request);
    const now = this.nowFn();
    const state = readQueueState(this.queueFile, now);
    const { expiredTickets } = this._expireAndRecover(state, now);

    // Optional dedupe key (e.g. automationId so scheduled ticks never double-queue one automation)
    if (typeof request.dedupeKey === 'string' && request.dedupeKey.trim()) {
      const existing = this._allPending(state).find((t) => t.dedupeKey === request.dedupeKey.trim());
      if (existing) {
        const pending = this._allPending(state);
        const position = pending.findIndex((t) => t.ticketId === existing.ticketId) + 1;
        return {
          queued: true,
          deduped: true,
          ticketId: existing.ticketId,
          position,
          reasons: existing.reasons,
          expiresAt: existing.expiresAt,
          createdAt: existing.createdAt,
          kind: existing.kind,
          source: existing.source,
          probe: existing.lastProbe ?? null,
        };
      }
    }

    const seq = state.nextSeq;
    state.nextSeq = seq + 1;
    const ttlMs = Number.isFinite(request.ttlMs) && request.ttlMs >= 1_000 ? Math.floor(request.ttlMs) : this.defaultTtlMs;
    const cfg = readSpawnGateConfig({ workerKind: kind, env: this.env, dataRoot: this.dataRoot, configDir: this.configDir });
    const estimatedMb = Number.isFinite(request.estimatedMb) ? request.estimatedMb : cfg.estimatedMb;
    const ticketId = `sq-${now.toString(36)}-${seq}-${crypto.randomBytes(2).toString('hex')}`;
    const reasons = Array.isArray(request.reasons) && request.reasons.length > 0
      ? request.reasons.map((r) => String(r))
      : ['host pressure exceeded spawn threshold'];

    const ticket = {
      ticketId,
      seq,
      source,
      kind,
      status: 'queued',
      createdAt: now,
      updatedAt: now,
      expiresAt: now + ttlMs,
      estimatedMb,
      leaderId: request.leaderId ?? null,
      jobDir: request.jobDir ? String(request.jobDir).replace(/\\/g, '/') : null,
      jobName: request.jobName ?? null,
      label: request.label ?? null,
      ...(typeof request.dedupeKey === 'string' && request.dedupeKey.trim() ? { dedupeKey: request.dedupeKey.trim() } : {}),
      reasons,
      lastProbeAt: now,
      lastProbe: summarizeProbe(request.probe),
      payload: request.payload && typeof request.payload === 'object' ? request.payload : {},
      result: null,
      error: null,
    };

    state.tickets.push(ticket);
    compactHistory(state);
    writeQueueStateAtomic(this.queueFile, state, now);

    for (const exp of expiredTickets) {
      this._emitEvent(
        { event: 'expired', at: now, ticketId: exp.ticketId, source: exp.source, kind: exp.kind, leaderId: exp.leaderId ?? null, jobDir: exp.jobDir ?? null, jobName: exp.jobName ?? null, label: exp.label ?? null, waitedMs: Math.max(0, now - exp.createdAt) },
        exp,
      );
    }

    const pending = this._allPending(state);
    const position = pending.findIndex((t) => t.ticketId === ticketId) + 1;

    this._emitEvent(
      {
        event: 'queued',
        at: now,
        ticketId,
        source,
        kind,
        leaderId: ticket.leaderId,
        jobDir: ticket.jobDir,
        jobName: ticket.jobName,
        label: ticket.label,
        position,
        reasons,
        expiresAt: ticket.expiresAt,
      },
      ticket,
    );

    // Arm timer ONLY if an executor for this source is registered in this process
    if (!this.stopped && this.executors.has(source)) {
      this._armTimer();
    }

    return {
      queued: true,
      ticketId,
      position,
      reasons,
      expiresAt: ticket.expiresAt,
      createdAt: ticket.createdAt,
      kind: ticket.kind,
      source: ticket.source,
      estimatedMb,
      probe: ticket.lastProbe,
    };
  }

  /**
   * Cancel a pending queued ticket. Stops the poll timer immediately if the queue becomes empty.
   */
  cancel(ticketId, reason = 'cancelled by caller') {
    const id = typeof ticketId === 'string' ? ticketId.trim() : '';
    if (!id) return { cancelled: false, reason: 'ticketId is required' };
    const now = this.nowFn();
    const state = readQueueState(this.queueFile, now);
    this._expireAndRecover(state, now);
    const ticket = state.tickets.find((t) => t && t.ticketId === id);
    if (!ticket) {
      return { cancelled: false, reason: `ticket "${id}" not found` };
    }
    if (ticket.status !== 'queued') {
      return { cancelled: false, reason: `ticket "${id}" is already ${ticket.status}`, status: ticket.status, ticket };
    }
    ticket.status = 'cancelled';
    ticket.cancelledAt = now;
    ticket.updatedAt = now;
    ticket.error = String(reason);
    compactHistory(state);
    writeQueueStateAtomic(this.queueFile, state, now);

    this._emitEvent(
      {
        event: 'cancelled',
        at: now,
        ticketId: ticket.ticketId,
        source: ticket.source,
        kind: ticket.kind,
        leaderId: ticket.leaderId ?? null,
        jobDir: ticket.jobDir ?? null,
        jobName: ticket.jobName ?? null,
        label: ticket.label ?? null,
        reason: String(reason),
        waitedMs: Math.max(0, now - ticket.createdAt),
      },
      ticket,
    );

    if (this._pendingExecutable(state).length === 0) {
      this._clearTimer();
    }

    return { cancelled: true, ticketId: ticket.ticketId, status: 'cancelled', ticket };
  }

  get(ticketId) {
    const now = this.nowFn();
    const state = readQueueState(this.queueFile, now);
    const ticket = state.tickets.find((t) => t && t.ticketId === ticketId);
    if (!ticket) return null;
    if (ticket.status === 'queued') {
      const pending = this._allPending(state);
      const position = pending.findIndex((t) => t.ticketId === ticketId) + 1;
      return { ...ticket, position, waitedMs: Math.max(0, now - ticket.createdAt) };
    }
    return { ...ticket };
  }

  list(opts = {}) {
    const snap = readSpawnQueueSnapshot({ ...opts, queueDir: this.queueDir, dataRoot: this.dataRoot, env: this.env, now: this.nowFn });
    return { ...snap, activeTimer: this.hasActiveTimer };
  }

  getInFlightReservedMb() {
    const now = this.nowFn();
    const state = readQueueState(this.queueFile, now);
    return activeInFlightReservedMb(state, now);
  }

  /**
   * Record a direct (non-queued) spawn's ramp-up RAM reservation so immediately following
   * spawns account for it before the OS reflects its full working set.
   */
  recordImmediateSpawn(kind, estimatedMb, refId = null) {
    if (this.rampUpReserveMs <= 0) return;
    const now = this.nowFn();
    const state = readQueueState(this.queueFile, now);
    const est = Number.isFinite(estimatedMb) ? estimatedMb : (DEFAULT_WORKER_ESTIMATES_MB[kind] ?? 600);
    state.recentSpawns = state.recentSpawns || [];
    state.recentSpawns.push({
      ticketId: refId || `direct-${now.toString(36)}`,
      estimatedMb: est,
      spawnedAt: now,
      expiresAt: now + this.rampUpReserveMs,
    });
    writeQueueStateAtomic(this.queueFile, state, now);
  }

  /**
   * Trigger an out-of-band drain pass (e.g. immediately after `terminal.close` releases RAM).
   */
  kick() {
    if (this.stopped) return Promise.resolve({ spawned: [], blocked: false, empty: true });
    this._clearTimer();
    return this.drainOnce().finally(() => {
      if (!this.stopped) this.syncTimerState();
    });
  }

  /**
   * Execute one strict-FIFO drain pass over tickets whose `source` has a registered executor.
   * Stops at the first head ticket that still fails the machine pressure probe (no head-of-line jumping).
   */
  drainOnce({ maxSpawns = 8 } = {}) {
    if (this.drainInFlight) {
      this.drainAgain = true;
      return this.drainInFlight;
    }
    const run = this._runDrainOnce({ maxSpawns }).finally(() => {
      this.drainInFlight = null;
      if (this.drainAgain && !this.stopped) {
        this.drainAgain = false;
        this._armTimer();
      }
    });
    this.drainInFlight = run;
    return run;
  }

  async _runDrainOnce({ maxSpawns }) {
    const spawned = [];
    const failed = [];
    const expired = [];
    let blocked = false;
    let blockReasons = [];

    for (let step = 0; step < maxSpawns; step++) {
      if (this.stopped) break;
      const now = this.nowFn();
      const state = readQueueState(this.queueFile, now);
      const { changed, expiredTickets } = this._expireAndRecover(state, now);
      if (changed) {
        writeQueueStateAtomic(this.queueFile, state, now);
        for (const t of expiredTickets) {
          expired.push(t.ticketId);
          this._emitEvent(
            { event: 'expired', at: now, ticketId: t.ticketId, source: t.source, kind: t.kind, leaderId: t.leaderId ?? null, jobDir: t.jobDir ?? null, jobName: t.jobName ?? null, label: t.label ?? null, waitedMs: Math.max(0, now - t.createdAt) },
            t,
          );
        }
      }

      const executable = this._pendingExecutable(state);
      if (executable.length === 0) {
        this._clearTimer();
        break;
      }

      // Strict FIFO: examine only the head ticket among executable sources.
      const head = executable[0];
      const inFlightReservedMb = activeInFlightReservedMb(state, now);
      const probe = await this.probeFn({
        workerKind: head.kind,
        estimatedMb: head.estimatedMb,
        inFlightReservedMb,
      });

      if (!probe.ok) {
        // Persist updated probe & reasons on head ticket so `status`/`needs-me` stay current.
        const freshState = readQueueState(this.queueFile, this.nowFn());
        const target = freshState.tickets.find((t) => t && t.ticketId === head.ticketId && t.status === 'queued');
        if (target) {
          target.reasons = probe.reasons;
          target.lastProbeAt = probe.sampledAt ?? this.nowFn();
          target.lastProbe = summarizeProbe(probe);
          target.updatedAt = this.nowFn();
          writeQueueStateAtomic(this.queueFile, freshState, target.updatedAt);
        }
        blocked = true;
        blockReasons = probe.reasons;
        break;
      }

      // Claim head ticket atomically under a cross-process O_EXCL lock before running executor.
      const claimAt = this.nowFn();
      const claimToken = crypto.randomBytes(6).toString('hex');
      const claimRes = withQueueLock(
        this.queueDir,
        () => {
          const claimState = readQueueState(this.queueFile, claimAt);
          const ticket = claimState.tickets.find((t) => t && t.ticketId === head.ticketId && t.status === 'queued');
          if (!ticket) return null; // Cancelled or claimed concurrently by another process/drainer
          ticket.status = 'spawning';
          ticket.spawningAt = claimAt;
          ticket.ownerPid = process.pid;
          ticket.claimToken = claimToken;
          ticket.updatedAt = claimAt;
          ticket.lastProbeAt = probe.sampledAt ?? claimAt;
          ticket.lastProbe = summarizeProbe(probe);
          writeQueueStateAtomic(this.queueFile, claimState, claimAt);
          return { ...ticket };
        },
        { nowFn: this.nowFn },
      );
      if (!claimRes.locked) {
        blocked = true;
        blockReasons = ['spawn queue lock busy'];
        break;
      }
      const claimTicket = claimRes.value;
      if (!claimTicket) continue; // Cancelled or claimed concurrently

      const executor = this.executors.get(claimTicket.source);
      if (!executor) {
        // Executor was unregistered concurrently: return ticket to queued
        const revertAt = this.nowFn();
        withQueueLock(
          this.queueDir,
          () => {
            const revertState = readQueueState(this.queueFile, revertAt);
            const t = revertState.tickets.find((x) => x && x.ticketId === claimTicket.ticketId && x.status === 'spawning' && x.claimToken === claimToken);
            if (t) {
              t.status = 'queued';
              delete t.ownerPid;
              delete t.spawningAt;
              delete t.claimToken;
              t.updatedAt = revertAt;
              writeQueueStateAtomic(this.queueFile, revertState, revertAt);
            }
          },
          { nowFn: this.nowFn },
        );
        break;
      }

      let outcome;
      try {
        assertQueueable(claimTicket);
        outcome = await executor(claimTicket, probe);
      } catch (err) {
        const failAt = this.nowFn();
        const errMsg = err instanceof Error ? err.message : String(err);
        let failedTicket = null;
        let requeued = false;
        withQueueLock(
          this.queueDir,
          () => {
            const failState = readQueueState(this.queueFile, failAt);
            const t = failState.tickets.find((x) => x && x.ticketId === claimTicket.ticketId);
            if (!t) return;
            if (err && err.requeue === true) {
              // Transient gate (e.g. burst window or per-tab pane limit): keep FIFO slot at head and retry later.
              t.status = 'queued';
              delete t.ownerPid;
              delete t.spawningAt;
              delete t.claimToken;
              t.reasons = [errMsg];
              t.updatedAt = failAt;
              writeQueueStateAtomic(this.queueFile, failState, failAt);
              requeued = true;
              return;
            }
            t.status = 'failed';
            t.error = errMsg;
            delete t.ownerPid;
            delete t.spawningAt;
            delete t.claimToken;
            t.updatedAt = failAt;
            compactHistory(failState);
            writeQueueStateAtomic(this.queueFile, failState, failAt);
            failedTicket = { ...t };
          },
          { nowFn: this.nowFn },
        );
        if (requeued) {
          blocked = true;
          blockReasons = [errMsg];
          break;
        }
        if (failedTicket) {
          failed.push({ ticketId: failedTicket.ticketId, error: errMsg });
          this._emitEvent(
            { event: 'failed', at: failAt, ticketId: failedTicket.ticketId, source: failedTicket.source, kind: failedTicket.kind, leaderId: failedTicket.leaderId ?? null, jobDir: failedTicket.jobDir ?? null, jobName: failedTicket.jobName ?? null, label: failedTicket.label ?? null, error: errMsg, waitedMs: Math.max(0, failAt - failedTicket.createdAt) },
            failedTicket,
          );
        }
        continue;
      }

      // Executor may signal `{ requeue: true, reasons }` if a non-RAM condition (e.g. burst/pane cap) still blocks.
      if (outcome && typeof outcome === 'object' && outcome.requeue === true) {
        const requeueAt = this.nowFn();
        withQueueLock(
          this.queueDir,
          () => {
            const requeueState = readQueueState(this.queueFile, requeueAt);
            const t = requeueState.tickets.find((x) => x && x.ticketId === claimTicket.ticketId);
            if (t) {
              t.status = 'queued';
              delete t.ownerPid;
              delete t.spawningAt;
              delete t.claimToken;
              if (Array.isArray(outcome.reasons) && outcome.reasons.length > 0) t.reasons = outcome.reasons.map(String);
              t.updatedAt = requeueAt;
              writeQueueStateAtomic(this.queueFile, requeueState, requeueAt);
            }
          },
          { nowFn: this.nowFn },
        );
        blocked = true;
        blockReasons = Array.isArray(outcome.reasons) ? outcome.reasons.map(String) : ['requeued by executor'];
        break;
      }

      const doneAt = this.nowFn();
      let spawnedTicket = null;
      withQueueLock(
        this.queueDir,
        () => {
          const doneState = readQueueState(this.queueFile, doneAt);
          const t = doneState.tickets.find((x) => x && x.ticketId === claimTicket.ticketId);
          if (t) {
            t.status = 'spawned';
            t.spawnedAt = doneAt;
            t.updatedAt = doneAt;
            delete t.ownerPid;
            delete t.spawningAt;
            delete t.claimToken;
            t.result = outcome && typeof outcome === 'object' ? outcome : { ok: true };
            if (this.rampUpReserveMs > 0) {
              doneState.recentSpawns = doneState.recentSpawns || [];
              doneState.recentSpawns.push({
                ticketId: t.ticketId,
                estimatedMb: t.estimatedMb ?? DEFAULT_WORKER_ESTIMATES_MB[t.kind] ?? 600,
                spawnedAt: doneAt,
                expiresAt: doneAt + this.rampUpReserveMs,
              });
            }
            compactHistory(doneState);
            writeQueueStateAtomic(this.queueFile, doneState, doneAt);
            spawnedTicket = { ...t };
          }
        },
        { nowFn: this.nowFn },
      );
      if (spawnedTicket) {
        const t = spawnedTicket;
        spawned.push({ ticketId: t.ticketId, source: t.source, kind: t.kind, result: t.result });
        this._emitEvent(
          {
            event: 'spawned',
            at: doneAt,
            ticketId: t.ticketId,
            source: t.source,
            kind: t.kind,
            leaderId: t.leaderId ?? null,
            jobDir: t.jobDir ?? null,
            jobName: t.jobName ?? null,
            label: t.label ?? null,
            result: t.result,
            waitedMs: Math.max(0, doneAt - t.createdAt),
          },
          t,
        );
      }
    }

    const finalState = readQueueState(this.queueFile, this.nowFn());
    const remaining = this._pendingExecutable(finalState).length;
    if (remaining === 0) this._clearTimer();
    return {
      spawned,
      failed,
      expired,
      blocked,
      blockReasons,
      remaining,
      empty: remaining === 0,
    };
  }

  stop() {
    this.stopped = true;
    this._clearTimer();
    this.stopWatching();
  }

  async dispose() {
    this.stop();
    if (this.drainInFlight) {
      await Promise.allSettled([this.drainInFlight]);
    }
  }
}

module.exports = {
  QUEUE_SCHEMA,
  EVENT_SCHEMA,
  INBOX_SCHEMA,
  QUEUE_DIR_NAME,
  QUEUE_FILE_NAME,
  EVENTS_FILE_NAME,
  DEFAULT_POLL_MS,
  DEFAULT_TTL_MS,
  DEFAULT_RAMP_UP_RESERVE_MS,
  DEFAULT_SPAWNING_STALE_MS,
  MAX_RECENT_HISTORY,
  TICKET_ID_RE,
  ENV_POLL_MS,
  ENV_TTL_MS,
  ENV_RAMP_UP_MS,
  isTicketId,
  queueDirOf,
  queueFileOf,
  eventsFileOf,
  leaderInboxFileOf,
  readQueueEvents,
  readSpawnQueueSnapshot,
  SpawnQueue,
};
