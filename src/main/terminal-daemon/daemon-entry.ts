/**
 * Terminal Host daemon entry — owns the PTYs so a GUI restart cannot kill them.
 *
 * Runs under Electron's Node runtime (`ELECTRON_RUN_AS_NODE=1`) from a staged directory outside the
 * dev workspace. It must never execute out of `apps/AntiFan/`: a running host holds Windows file
 * locks on `node-pty`'s native binaries, which makes the next `npm run compile` fail EBUSY during
 * exactly the dogfooding loop this daemon exists to support.
 *
 * Transport and envelope are the GUI bridge's, unchanged — `{id, method, params}` in,
 * `{id, success, data, error}` out, `{event, data}` for pushes — so the GUI's terminal proxy is a
 * drop-in for the in-process `TerminalManager` rather than a second protocol to keep in sync.
 */

function shouldEnableDaemonCompileCache(): boolean {
  if (require.main !== module) return false;
  if (process.env.NODE_TEST_CONTEXT) return false;
  if (process.env.ANTIFAN_DISABLE_COMPILE_CACHE === '1') return false;
  if (process.env.NODE_ENV === 'test') return false;
  if (process.execArgv.some((arg) => arg === '--test' || arg.startsWith('--test-'))) return false;
  return true;
}

/**
 * Enable Node.js portable V8 compile cache before loading heavy modules (`ws`, `terminal-manager`,
 * `node-pty`). Skipped automatically under unit tests so test runs never leave stray cache files.
 */
export function enableDaemonCompileCache(options?: {
  force?: boolean;
  directory?: string;
  moduleApi?: { enableCompileCache?: (arg: { directory?: string; portable?: boolean } | string) => unknown };
}): boolean {
  if (!options?.force && !shouldEnableDaemonCompileCache()) return false;
  try {
    const mod = options?.moduleApi ?? (require('node:module') as {
      enableCompileCache?: (arg: { directory?: string; portable?: boolean } | string) => unknown;
    });
    if (typeof mod?.enableCompileCache !== 'function') return false;
    const nodePath = require('node:path') as typeof import('node:path');
    const nodeOs = require('node:os') as typeof import('node:os');
    const handshakeIdx = process.argv.indexOf('--handshake');
    const handshakeArg = handshakeIdx !== -1 ? process.argv[handshakeIdx + 1] : undefined;
    const directory = options?.directory
      || process.env.NODE_COMPILE_CACHE
      || (process.env.ANTIFAN_DATA_ROOT
        ? nodePath.join(process.env.ANTIFAN_DATA_ROOT, 'compile-cache', 'daemon')
        : (handshakeArg
          ? nodePath.join(nodePath.dirname(handshakeArg), 'compile-cache', 'daemon')
          : nodePath.join(nodeOs.tmpdir(), 'antifan-daemon-compile-cache')));
    try {
      mod.enableCompileCache({ directory, portable: true });
    } catch {
      mod.enableCompileCache(directory);
    }
    return true;
  } catch {
    return false;
  }
}

enableDaemonCompileCache();

import * as fs from 'node:fs';
import * as http from 'node:http';
import * as crypto from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocketServer, WebSocket } from 'ws';
import { TerminalManager, safeSliceTail } from '../browser/terminal-manager';
import {
  TERMINAL_ACTIVITY_STREAM_IDLE_MS,
  TERMINAL_ACTIVITY_THROTTLE_MS,
  buildTerminalActivityEnvelope,
  classifyTerminalActivityChunk,
  mergeTerminalActivityEnvelopes,
  type TerminalActivityStreamState,
} from '../browser/terminal-activity-throttle';
import { HOST_METHOD, HOST_EVENT, LIVE_RUNS_CODE, describeLiveRuns } from './protocol';
import type { HostSetDisplayedSessionsResult, HostShutdownRefusal } from './protocol';
import { listLiveRuns } from '../run/live-runs';
import { OutputBatcher } from './output-batcher';
import type { BridgeRequestPayload, BridgeResponsePayload, BridgeEventPayload, TerminalDataPayload, TerminalDeltaResult } from '../../shared/contracts';
import { CapabilityError } from '../../shared/control-plane-contracts';

export const WS_BACKPRESSURE_HIGH_WATER_BYTES = 2 * 1024 * 1024;
export const WS_BACKPRESSURE_LOW_WATER_BYTES = 512 * 1024;
export const WS_BACKPRESSURE_DRAIN_POLL_MS = 25;
export const CATCHUP_SLICE_MAX_CHARS = 256 * 1024;

export interface DaemonClientSocketLike {
  readyState: number;
  bufferedAmount: number;
  send(data: string): void;
}

export interface DaemonStreamManagerLike {
  getTerminalDelta(sessionId: string, generation: number, fromSeq: number): TerminalDeltaResult;
  setStreamBackpressure?: (sessionId: string, active: boolean) => void;
}

export interface DaemonStreamHubOptions {
  highWaterBytes?: number;
  lowWaterBytes?: number;
  drainPollMs?: number;
  activityThrottleMs?: number;
  clock?: () => number;
  log?: (message: string) => void;
  serialize?: (payload: BridgeEventPayload<unknown>) => string;
}

interface DroppedSessionRange {
  generation: number;
  firstSeq: number;
  lastSeq: number;
}

interface HiddenActivitySlot {
  lastSentAt: number;
  lastStreamAt: number;
  lastGeneration: number | undefined;
  streamState: TerminalActivityStreamState;
  isAi: boolean;
  controlTail: string;
  pending: TerminalDataPayload | null;
  timer: NodeJS.Timeout | null;
}

interface ClientStreamState {
  /** `null` = legacy unfiltered mode (receives every session). `Set` = opt-in displayed filter. */
  displayedIds: Set<string> | null;
  /** When true, emit throttled <=512-char `HOST_EVENT.activity` frames for hidden sessions so tab indicators stay live. */
  emitHiddenActivity: boolean;
  droppedWhileHidden: Map<string, DroppedSessionRange>;
  hiddenActivitySlots: Map<string, HiddenActivitySlot>;
}

/**
 * Per-client stream filter and WebSocket backpressure bridge for the daemon host.
 *
 * - Legacy clients (that never call `setDisplayedSessions`, or pass `null`) keep receiving 100%
 *   of raw `antifan:terminal:data` broadcasts.
 * - Opt-in clients receive raw data only for sessions currently displayed across their windows,
 *   skipping both `JSON.stringify` and `ws.send` for hidden sessions while still receiving all
 *   lifecycle/metadata events (`session`, `exit`, `session-closed`, etc.).
 * - When a hidden session with dropped chunks re-enters a client's displayed set, its missed
 *   delta is pushed immediately over the same socket so the terminal catches up losslessly.
 * - Monitors `ws.bufferedAmount` with high/low-water hysteresis and bridges backpressure into
 *   `TerminalManager.setStreamBackpressure(sessionId, active)` with a drain timer so paused
 *   PTYs resume promptly once the socket drains or the slow client disconnects.
 */
export class DaemonStreamHub {
  private readonly clients = new Map<DaemonClientSocketLike, ClientStreamState>();
  private readonly backpressuredSessions = new Set<string>();
  private readonly highWaterBytes: number;
  private readonly lowWaterBytes: number;
  private readonly drainPollMs: number;
  private readonly activityThrottleMs: number;
  private readonly clock: () => number;
  private readonly logFn: (message: string) => void;
  private readonly serialize: (payload: BridgeEventPayload<unknown>) => string;
  private drainTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly tm: DaemonStreamManagerLike,
    options: DaemonStreamHubOptions = {},
  ) {
    this.highWaterBytes = Math.max(1, options.highWaterBytes ?? WS_BACKPRESSURE_HIGH_WATER_BYTES);
    this.lowWaterBytes = Math.max(0, Math.min(this.highWaterBytes, options.lowWaterBytes ?? WS_BACKPRESSURE_LOW_WATER_BYTES));
    this.drainPollMs = Math.max(5, options.drainPollMs ?? WS_BACKPRESSURE_DRAIN_POLL_MS);
    this.activityThrottleMs = Math.max(20, options.activityThrottleMs ?? TERMINAL_ACTIVITY_THROTTLE_MS);
    this.clock = options.clock ?? Date.now;
    this.logFn = options.log ?? (() => undefined);
    this.serialize = options.serialize ?? ((payload) => JSON.stringify(payload));
  }

  addClient(client: DaemonClientSocketLike): void {
    if (this.clients.has(client)) return;
    this.clients.set(client, {
      displayedIds: null,
      emitHiddenActivity: false,
      droppedWhileHidden: new Map(),
      hiddenActivitySlots: new Map(),
    });
  }

  removeClient(client: DaemonClientSocketLike): void {
    const state = this.clients.get(client);
    if (state) this.clearHiddenActivitySlots(state);
    this.clients.delete(client);
    this.recheckBackpressure();
  }

  isBackpressured(sessionId: string): boolean {
    return this.backpressuredSessions.has(sessionId);
  }

  setDisplayedSessions(
    client: DaemonClientSocketLike,
    sessionIds: string[] | null,
    onBeforeUpdate?: () => void,
    options?: { emitHiddenActivity?: boolean },
  ): HostSetDisplayedSessionsResult {
    onBeforeUpdate?.();
    let state = this.clients.get(client);
    if (!state) {
      state = {
        displayedIds: null,
        emitHiddenActivity: false,
        droppedWhileHidden: new Map(),
        hiddenActivitySlots: new Map(),
      };
      this.clients.set(client, state);
    }
    state.displayedIds = sessionIds === null
      ? null
      : new Set(sessionIds.filter((id) => typeof id === 'string' && id.length > 0));
    state.emitHiddenActivity = sessionIds !== null && options?.emitHiddenActivity === true;
    if (!state.emitHiddenActivity) {
      this.clearHiddenActivitySlots(state);
    } else if (state.displayedIds) {
      for (const sid of state.displayedIds) {
        this.dropHiddenActivitySlot(state, sid);
      }
    }

    const resyncedSessionIds: string[] = [];
    if (client.readyState === WebSocket.OPEN && state.droppedWhileHidden.size > 0) {
      for (const [sessionId, dropped] of [...state.droppedWhileHidden.entries()]) {
        if (state.displayedIds !== null && !state.displayedIds.has(sessionId)) continue;
        state.droppedWhileHidden.delete(sessionId);
        if (this.pushCatchupToClient(client, sessionId, dropped)) {
          resyncedSessionIds.push(sessionId);
        }
      }
    }

    this.recheckBackpressure();
    return {
      displayedCount: state.displayedIds ? state.displayedIds.size : null,
      resyncedSessionIds,
    };
  }

  broadcast(event: string, data: unknown): { sent: number; dropped: number; serialized: boolean } {
    const isDataEvent = event === HOST_EVENT.data;
    const sessionId = this.extractSessionId(data);
    let frame: string | null = null;
    let sent = 0;
    let dropped = 0;
    let maxBuffered = 0;

    let activityEnvelope: TerminalDataPayload | null = null;
    for (const [client, state] of this.clients.entries()) {
      if (client.readyState !== WebSocket.OPEN) continue;
      if (isDataEvent && sessionId && state.displayedIds !== null && !state.displayedIds.has(sessionId)) {
        const dataPayload = data as TerminalDataPayload;
        this.recordDroppedData(state, sessionId, dataPayload);
        if (state.emitHiddenActivity) {
          if (activityEnvelope === null) {
            activityEnvelope = buildTerminalActivityEnvelope(dataPayload);
          }
          this.enqueueHiddenActivity(client, state, sessionId, activityEnvelope);
        }
        dropped += 1;
        continue;
      }
      if (frame === null) {
        frame = this.serialize({ event, data });
      }
      try {
        client.send(frame);
        sent += 1;
        if (isDataEvent && sessionId) {
          const buffered = typeof client.bufferedAmount === 'number' ? client.bufferedAmount : 0;
          if (buffered > maxBuffered) maxBuffered = buffered;
        }
      } catch (err) {
        this.logFn(`broadcast send failed: ${String(err)}`);
      }
    }

    if (isDataEvent && sessionId && sent > 0) {
      this.evaluateSessionBackpressure(sessionId, maxBuffered);
    }

    if (event === HOST_EVENT.sessionClosed && sessionId) {
      for (const state of this.clients.values()) {
        state.droppedWhileHidden.delete(sessionId);
        this.dropHiddenActivitySlot(state, sessionId);
      }
      if (this.backpressuredSessions.delete(sessionId)) {
        this.applyBackpressure(sessionId, false);
        this.maybeStopDrainTimer();
      }
    }

    return { sent, dropped, serialized: frame !== null };
  }

  recheckBackpressure(): void {
    if (this.backpressuredSessions.size === 0) {
      this.maybeStopDrainTimer();
      return;
    }
    for (const sessionId of [...this.backpressuredSessions]) {
      let maxBuffered = 0;
      for (const [client, state] of this.clients.entries()) {
        if (client.readyState !== WebSocket.OPEN) continue;
        if (state.displayedIds !== null && !state.displayedIds.has(sessionId)) continue;
        const buffered = typeof client.bufferedAmount === 'number' ? client.bufferedAmount : 0;
        if (buffered > maxBuffered) maxBuffered = buffered;
      }
      if (maxBuffered <= this.lowWaterBytes) {
        this.backpressuredSessions.delete(sessionId);
        this.applyBackpressure(sessionId, false);
      }
    }
    this.maybeStopDrainTimer();
  }

  dispose(): void {
    if (this.drainTimer) {
      clearInterval(this.drainTimer);
      this.drainTimer = null;
    }
    for (const state of this.clients.values()) {
      this.clearHiddenActivitySlots(state);
    }
    for (const sessionId of [...this.backpressuredSessions]) {
      this.applyBackpressure(sessionId, false);
    }
    this.backpressuredSessions.clear();
    this.clients.clear();
  }

  private clearHiddenActivitySlots(state: ClientStreamState): void {
    for (const slot of state.hiddenActivitySlots.values()) {
      if (slot.timer) clearTimeout(slot.timer);
      slot.timer = null;
      slot.pending = null;
    }
    state.hiddenActivitySlots.clear();
  }

  private dropHiddenActivitySlot(state: ClientStreamState, sessionId: string): void {
    const slot = state.hiddenActivitySlots.get(sessionId);
    if (!slot) return;
    if (slot.timer) clearTimeout(slot.timer);
    slot.timer = null;
    slot.pending = null;
    state.hiddenActivitySlots.delete(sessionId);
  }

  private sendHiddenActivityFrame(client: DaemonClientSocketLike, payload: TerminalDataPayload): void {
    if (client.readyState !== WebSocket.OPEN) return;
    try {
      client.send(this.serialize({ event: HOST_EVENT.activity, data: payload }));
    } catch (err) {
      this.logFn(`hidden activity send failed: ${String(err)}`);
    }
  }

  private enqueueHiddenActivity(
    client: DaemonClientSocketLike,
    state: ClientStreamState,
    sessionId: string,
    envelope: TerminalDataPayload,
  ): void {
    let slot = state.hiddenActivitySlots.get(sessionId);
    if (!slot) {
      slot = {
        lastSentAt: -this.activityThrottleMs,
        lastStreamAt: 0,
        lastGeneration: undefined,
        streamState: 'idle',
        isAi: false,
        controlTail: '',
        pending: null,
        timer: null,
      };
      state.hiddenActivitySlots.set(sessionId, slot);
    }
    const generationChanged =
      slot.lastGeneration !== undefined &&
      envelope.generation !== undefined &&
      slot.lastGeneration !== envelope.generation;
    if (generationChanged || (slot.pending && slot.pending.generation !== envelope.generation)) {
      if (slot.timer) {
        clearTimeout(slot.timer);
        slot.timer = null;
      }
      if (slot.pending) {
        const pending = slot.pending;
        slot.pending = null;
        this.sendHiddenActivityFrame(client, pending);
      }
      slot.streamState = 'idle';
      slot.isAi = false;
      slot.controlTail = '';
      slot.lastStreamAt = 0;
    }
    if (envelope.generation !== undefined) {
      slot.lastGeneration = envelope.generation;
    }

    const now = this.clock();
    const effectivePrevState =
      slot.streamState === 'streaming' &&
      slot.lastStreamAt > 0 &&
      now - slot.lastStreamAt >= TERMINAL_ACTIVITY_STREAM_IDLE_MS
        ? 'idle'
        : slot.streamState;
    const classified = classifyTerminalActivityChunk(
      envelope.data,
      effectivePrevState,
      slot.controlTail,
      slot.isAi,
    );
    slot.isAi = classified.isAi;
    slot.controlTail = classified.controlTail;
    const stateTransition = classified.nextState !== effectivePrevState;
    slot.streamState = classified.nextState;
    if (classified.nextState === 'streaming') {
      slot.lastStreamAt = now;
    }

    const elapsed = now - slot.lastSentAt;
    if (stateTransition || elapsed >= this.activityThrottleMs) {
      const toSend = slot.pending ? mergeTerminalActivityEnvelopes(slot.pending, envelope) : envelope;
      if (slot.timer) {
        clearTimeout(slot.timer);
        slot.timer = null;
      }
      slot.pending = null;
      slot.lastSentAt = now;
      this.sendHiddenActivityFrame(client, toSend);
      return;
    }
    if (slot.timer) {
      slot.pending = slot.pending ? mergeTerminalActivityEnvelopes(slot.pending, envelope) : envelope;
      return;
    }
    slot.pending = envelope;
    const targetSlot = slot;
    const timer = setTimeout(() => {
      targetSlot.timer = null;
      const pending = targetSlot.pending;
      targetSlot.pending = null;
      if (!pending || client.readyState !== WebSocket.OPEN) return;
      if (!state.emitHiddenActivity || state.displayedIds === null || state.displayedIds.has(sessionId)) return;
      const flushNow = this.clock();
      targetSlot.lastSentAt = flushNow;
      if (targetSlot.streamState === 'streaming') targetSlot.lastStreamAt = flushNow;
      this.sendHiddenActivityFrame(client, pending);
    }, Math.max(1, this.activityThrottleMs - elapsed));
    timer.unref?.();
    targetSlot.timer = timer;
  }

  private extractSessionId(payload: unknown): string | null {
    if (!payload || typeof payload !== 'object') return null;
    const record = payload as { sessionId?: unknown; id?: unknown };
    const id = record.sessionId ?? record.id;
    return typeof id === 'string' && id ? id : null;
  }

  private recordDroppedData(state: ClientStreamState, sessionId: string, payload: TerminalDataPayload): void {
    const seq = typeof payload.seq === 'number' ? payload.seq : 0;
    const fromSeq = typeof payload.fromSeq === 'number' && payload.fromSeq > 0 ? payload.fromSeq : seq;
    const throughSeq = typeof payload.throughSeq === 'number' && payload.throughSeq > 0 ? payload.throughSeq : seq;
    const generation = typeof payload.generation === 'number' ? payload.generation : 0;
    const existing = state.droppedWhileHidden.get(sessionId);
    if (!existing || (generation > 0 && existing.generation > 0 && existing.generation !== generation)) {
      state.droppedWhileHidden.set(sessionId, {
        generation,
        firstSeq: Math.max(1, fromSeq),
        lastSeq: Math.max(1, throughSeq),
      });
      return;
    }
    if (generation > 0 && existing.generation === 0) existing.generation = generation;
    if (fromSeq > 0 && fromSeq < existing.firstSeq) existing.firstSeq = fromSeq;
    if (throughSeq > existing.lastSeq) existing.lastSeq = throughSeq;
  }

  private pushCatchupToClient(client: DaemonClientSocketLike, sessionId: string, dropped: DroppedSessionRange): boolean {
    let delta: TerminalDeltaResult;
    try {
      delta = this.tm.getTerminalDelta(sessionId, dropped.generation, dropped.firstSeq);
    } catch (err) {
      this.logFn(`catchup delta failed for ${sessionId}: ${String(err)}`);
      return false;
    }
    if (!delta || delta.status === 'SESSION_CLOSED') return false;

    const sendPayload = (payload: TerminalDataPayload): boolean => {
      if (client.readyState !== WebSocket.OPEN) return false;
      try {
        client.send(this.serialize({ event: HOST_EVENT.data, data: payload }));
        const buffered = typeof client.bufferedAmount === 'number' ? client.bufferedAmount : 0;
        this.evaluateSessionBackpressure(sessionId, buffered);
        return true;
      } catch (err) {
        this.logFn(`catchup send failed for ${sessionId}: ${String(err)}`);
        return false;
      }
    };

    if (delta.status === 'OK') {
      if (!Array.isArray(delta.chunks) || delta.chunks.length === 0) return false;
      let parts: string[] = [];
      let chars = 0;
      let sliceFromSeq = 0;
      let sliceThroughSeq = 0;
      let sentAny = false;

      const flushSlice = (): void => {
        if (parts.length === 0) return;
        const ok = sendPayload({
          sessionId,
          data: parts.join(''),
          seq: sliceThroughSeq,
          fromSeq: sliceFromSeq,
          throughSeq: sliceThroughSeq,
          generation: delta.generation,
        });
        if (ok) sentAny = true;
        parts = [];
        chars = 0;
        sliceFromSeq = 0;
        sliceThroughSeq = 0;
      };

      for (const chunk of delta.chunks) {
        const chunkData = typeof chunk.data === 'string' ? chunk.data : '';
        if (parts.length > 0 && chars + chunkData.length > CATCHUP_SLICE_MAX_CHARS) {
          flushSlice();
        }
        if (parts.length === 0) sliceFromSeq = chunk.seq;
        parts.push(chunkData);
        chars += chunkData.length;
        sliceThroughSeq = chunk.seq;
      }
      flushSlice();
      return sentAny;
    }

    if (delta.status === 'DELTA_EXPIRED') {
      const targetSeq = Math.max(dropped.lastSeq, delta.retainedThroughSeq || 0);
      if (targetSeq <= 0) return false;
      return sendPayload({
        sessionId,
        data: '',
        seq: targetSeq,
        fromSeq: targetSeq,
        throughSeq: targetSeq,
        generation: delta.generation,
      });
    }

    if (delta.status === 'GENERATION_MISMATCH') {
      const targetSeq = Math.max(1, dropped.lastSeq);
      return sendPayload({
        sessionId,
        data: '',
        seq: targetSeq,
        fromSeq: targetSeq,
        throughSeq: targetSeq,
        generation: delta.currentGeneration,
      });
    }

    return false;
  }

  private evaluateSessionBackpressure(sessionId: string, maxBuffered: number): void {
    if (maxBuffered >= this.highWaterBytes) {
      if (!this.backpressuredSessions.has(sessionId)) {
        this.backpressuredSessions.add(sessionId);
        this.applyBackpressure(sessionId, true);
        this.ensureDrainTimer();
      }
    } else if (maxBuffered <= this.lowWaterBytes) {
      if (this.backpressuredSessions.delete(sessionId)) {
        this.applyBackpressure(sessionId, false);
        this.maybeStopDrainTimer();
      }
    }
  }

  private applyBackpressure(sessionId: string, active: boolean): void {
    try {
      this.tm.setStreamBackpressure?.(sessionId, active);
    } catch (err) {
      this.logFn(`setStreamBackpressure(${sessionId}, ${active}) failed: ${String(err)}`);
    }
  }

  private ensureDrainTimer(): void {
    if (this.drainTimer) return;
    this.drainTimer = setInterval(() => this.recheckBackpressure(), this.drainPollMs);
    this.drainTimer.unref?.();
  }

  private maybeStopDrainTimer(): void {
    if (this.backpressuredSessions.size === 0 && this.drainTimer) {
      clearInterval(this.drainTimer);
      this.drainTimer = null;
    }
  }
}

const HOST = '127.0.0.1';

/**
 * ANSI CSI/OSC stripping. Prompt detection must read what the user sees; escape sequences are
 * interleaved through every write and would otherwise defeat an end-anchored match.
 */
const ANSI_RE = /[\u001b\u009b][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><]/g;

/**
 * A shell is ready to accept input only once it has printed a prompt.
 *
 * ConPTY silently discards input written before the shell reads stdin, and the shell banner is
 * emitted *before* the prompt — so "the PTY exists" and "we saw output" are both false positives.
 * Measured against node-pty 1.1.0: an identical `write` at the same nominal delay is dropped or
 * accepted purely on whether the prompt had appeared. Exported because the GUI proxy gating
 * programmatic input and this host must agree on what "ready" means.
 */
export function shellLooksReady(buffer: string): boolean {
  return SHELL_PROMPT_RE.test(buffer.replace(ANSI_RE, '').slice(-400));
}
const SHELL_PROMPT_RE = /(?:^|\n)[^\n]*[>$#]\s*$/;

function argValue(name: string): string | undefined {
  const idx = process.argv.indexOf(`--${name}`);
  return idx !== -1 ? process.argv[idx + 1] : undefined;
}

const handshakePath = argValue('handshake') || '';
const logPath = argValue('log') || '';
const requestedPort = Number(argValue('port') || process.env.ANTIFAN_TERMINAL_HOST_PORT || 0) || 0;
const startupCwd = argValue('cwd') || process.cwd();
const startPid = process.pid;

/**
 * A spawner that can write to this process's stdin hands the token over a pipe, which never shows
 * up in the process table. The env var stays the primary channel because the WMI escape hatch
 * (`Win32_Process.Create`) passes a command line and no stdin at all, so the token still has to be
 * readable from the environment there.
 *
 * Reads byte by byte: a read that batched ahead would swallow protocol frames a pipe-capable
 * spawner writes right after the credential.
 */
function tokenFromStdin(): string {
  if (process.stdin.isTTY) return '';
  const bytes: number[] = [];
  const one = Buffer.alloc(1);
  for (let i = 0; i < 4096; i++) {
    let read = 0;
    try {
      read = fs.readSync(0, one, 0, 1, null);
    } catch {
      break;
    }
    if (read <= 0) break;
    const byte = one.readUInt8(0);
    if (byte === 10) break;
    bytes.push(byte);
  }
  return Buffer.from(bytes).toString('utf8').trim();
}

function log(message: string): void {
  const line = `[${new Date().toISOString()}] ${message}`;
  if (!logPath) return;
  try {
    fs.appendFileSync(logPath, `${line}\n`);
  } catch {
    // Logging must never take the host down; a detached host has no console to fall back on.
  }
}

function safeEqual(a: string, b: string): boolean {
  // `timingSafeEqual` throws on unequal lengths, so the length check is a precondition, not just
  // a fast path — comparing lengths first is what makes a short token a mismatch instead of a crash.
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function main(): void {
  const token = process.env.ANTIFAN_TERMINAL_HOST_TOKEN || tokenFromStdin();
  if (!token) {
    log('refusing to start: no host token (ANTIFAN_TERMINAL_HOST_TOKEN unset and stdin carried no token)');
    process.exit(2);
  }

  // The host owns every live PTY and has no console: a death that leaves no line in the log is a
  // loss nobody can diagnose. Known socket faults are contained where they occur; an unknown
  // exception still terminates (a host in an unknown state must not keep serving), but says why
  // first. A rejected RPC handler is one request failing, so it is logged, not fatal.
  process.on('uncaughtExceptionMonitor', (err) => log(`uncaughtException: ${err && err.stack ? err.stack : String(err)}`));
  process.on('unhandledRejection', (reason) => log(`unhandledRejection: ${String(reason)}`));
  process.on('exit', (code) => log(`exit code=${code}`));
  // The host died twice on 02/11/2026 when Windows ran out of commit, at 1.2-1.3 GB, with no record
  // of what that memory was. Each new 128 MiB high-water mark of RSS writes one breakdown line, so the
  // next big host says whether it is JS heap, external Buffers, or neither (worker threads, native).
  let memoryMark = 0;
  const MEMORY_STEP = 128 * 1024 * 1024;
  const memoryWatch = setInterval(() => {
    const m = process.memoryUsage();
    const mark = Math.floor(m.rss / MEMORY_STEP);
    if (mark <= memoryMark) return;
    memoryMark = mark;
    const mb = (n: number) => Math.round(n / (1024 * 1024));
    log(`memory rss=${mb(m.rss)}MB heapUsed=${mb(m.heapUsed)}MB heapTotal=${mb(m.heapTotal)}MB external=${mb(m.external)}MB `
      + `arrayBuffers=${mb(m.arrayBuffers)}MB sessions=${tm.listSessions().length}`);
  }, 60_000);
  memoryWatch.unref();

  const tm = TerminalManager.getInstance();
  tm.usePtyWorker(log);
  if (!tm.startTerminal(startupCwd)) {
    log(`startTerminal failed for cwd=${startupCwd}`);
    process.exit(3);
  }

  const wss = new WebSocketServer({ noServer: true });
  const server = http.createServer((req, res) => {
    // The host is a process control surface, not a web server.
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'NOT_FOUND' }));
  });
  server.on('error', (err) => log(`server error: ${String(err)}`));

  const streamHub = new DaemonStreamHub(tm as unknown as DaemonStreamManagerLike, { log });

  function broadcast(event: string, data: unknown): void {
    streamHub.broadcast(event, data);
  }

  // Output is coalesced per session; every lifecycle event flushes first so a close, restart, or
  // state push can never overtake output the PTY produced before it.
  const batcher = new OutputBatcher(
    (payload) => broadcast(HOST_EVENT.data, payload),
    { getLastInputAt: (sessionId) => tm.getLastInputAt(sessionId) },
  );
  const sessionIdOf = (payload: unknown): string | null => {
    if (!payload || typeof payload !== 'object') return null;
    const record = payload as { sessionId?: unknown; id?: unknown };
    const id = record.sessionId ?? record.id;
    return typeof id === 'string' ? id : null;
  };
  const flushThenBroadcast = (event: string, payload: unknown, forget = false): void => {
    const id = sessionIdOf(payload);
    if (id && forget) batcher.forget(id);
    else batcher.flushAll();
    broadcast(event, payload);
  };

  // TerminalManager emits exactly one data shape (terminal-manager.ts `emit('data', …)`), always
  // sequenced; there is no unsequenced path to preserve.
  tm.on('data', (payload: TerminalDataPayload) => {
    batcher.push(payload);
  });

  tm.on('session', (payload: unknown) => {
    flushThenBroadcast(HOST_EVENT.session, payload);
  });

  // TerminalManager owns the real session lifecycle; the host mirrors those transitions onto the
  // wire so a GUI that attaches later still learns about closes, restarts, wakes, and splits.
  tm.on('session-closed', (payload: unknown) => {
    flushThenBroadcast(HOST_EVENT.sessionClosed, payload, true);
  });
  tm.on('session-restarted', (payload: unknown) => {
    flushThenBroadcast(HOST_EVENT.sessionRestarted, payload);
  });
  tm.on('session-woken', (payload: unknown) => {
    flushThenBroadcast(HOST_EVENT.sessionWoken, payload);
  });
  tm.on('exit', (payload: unknown) => {
    flushThenBroadcast(HOST_EVENT.exit, payload);
  });

  tm.on('session-created', (payload: unknown) => {
    flushThenBroadcast(HOST_EVENT.sessionCreated, payload);
  });

  // Upgrade is the only place the token is checked, so a client that passes it holds an
  // authenticated socket for its lifetime and every later frame can be trusted. The credential
  // must arrive in the header: a query string lands in request logs and network diagnostics.
  server.on('upgrade', (req, socket, head) => {
    const presented = req.headers['x-antifan-token'];
    if (typeof presented !== 'string' || !safeEqual(presented, token)) {
      log(`upgrade rejected: bad token from ${req.socket.remoteAddress}`);
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });

  wss.on('connection', (ws) => {
    log('client connected');
    streamHub.addClient(ws);
    ws.on('error', (err) => log(`client socket error: ${String(err)}`));

    ws.on('message', async (raw) => {
      let payload: BridgeRequestPayload;
      try {
        payload = JSON.parse(String(raw)) as BridgeRequestPayload;
      } catch {
        return;
      }
      const { id, method } = payload;
      const p = (payload.params || {}) as Record<string, unknown>;
      const respond = (success: boolean, data?: unknown, error?: string): void => {
        const resp: BridgeResponsePayload = { id, success, data, error };
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(resp));
      };

      const clean = method.startsWith('antifan.') ? method.slice(8) : method;
      try {
        switch (clean) {
          case HOST_METHOD.listSessions:
          case 'getTerminalSessions': {
            const paged = typeof p.paged === 'boolean' ? p.paged : true;
            respond(true, { sessions: tm.listSessions(paged), activeSessionId: tm.getActiveSessionId() });
            break;
          }

          case HOST_METHOD.start: {
            const cwd = typeof p.cwd === 'string' && p.cwd ? p.cwd : undefined;
            const capsuleId = typeof p.capsuleId === 'string' && p.capsuleId ? p.capsuleId : undefined;
            const ownerKey = typeof p.ownerKey === 'string' && p.ownerKey ? p.ownerKey : undefined;
            const started = tm.startTerminal(cwd, capsuleId, ownerKey);
            respond(started, { started, sessions: tm.listSessions(), activeSessionId: tm.getActiveSessionId() });
            break;
          }

          case HOST_METHOD.getFullBuffer: {
            const sessionId = String(p.sessionId || tm.getActiveSessionId());
            respond(true, tm.getFullBuffer(sessionId));
            break;
          }

          case HOST_METHOD.getDelta: {
            const sessionId = String(p.sessionId || tm.getActiveSessionId());
            respond(true, tm.getTerminalDelta(sessionId, Number(p.generation) || 0, Math.max(1, Number(p.fromSeq) || 0)));
            break;
          }

          case HOST_METHOD.syncView: {
            respond(true, tm.syncTerminalView({
              sessionId: String(p.sessionId || tm.getActiveSessionId()),
              knownGeneration: Number(p.knownGeneration) || 0,
              lastAppliedSeq: Math.max(0, Number(p.lastAppliedSeq) || 0),
            }));
            break;
          }

          case HOST_METHOD.captureBaseline: {
            const sessionId = String(p.sessionId || tm.getActiveSessionId());
            respond(true, tm.captureBaselineSeq(sessionId));
            break;
          }

          case HOST_METHOD.waitReady: {
            const sessionId = String(p.sessionId || tm.getActiveSessionId());
            const timeoutMs = Number(p.timeoutMs) || 15000;
            respond(true, { ready: await waitForShellReady(tm, sessionId, timeoutMs) });
            break;
          }

          case HOST_METHOD.waitTerminal: {
            respond(true, await tm.waitTerminal(p as unknown as Parameters<TerminalManager['waitTerminal']>[0]));
            break;
          }

          case HOST_METHOD.input: {
            if (typeof p.text !== 'string') {
              respond(false, undefined, 'Missing text in terminalInput');
              break;
            }
            const delivered = typeof p.sessionId === 'string' && p.sessionId
              ? tm.writeTo(p.sessionId, p.text)
              : tm.write(p.text);
            respond(true, { written: delivered });
            break;
          }

          case HOST_METHOD.sendKey: {
            const sequence = typeof p.sequence === 'string' ? p.sequence : KEY_MAP[String(p.key || '').toLowerCase()];
            if (typeof sequence !== 'string') {
              respond(false, undefined, `Unknown key: ${String(p.key)}`);
              break;
            }
            const delivered = typeof p.sessionId === 'string' && p.sessionId
              ? tm.writeTo(p.sessionId, sequence)
              : tm.write(sequence);
            respond(true, { sent: delivered, written: delivered, key: String(p.key || '') });
            break;
          }

          case HOST_METHOD.resize: {
            const cols = Number(p.cols) || 80;
            const rows = Number(p.rows) || 24;
            if (typeof p.sessionId === 'string' && p.sessionId) tm.resizeTo(p.sessionId, cols, rows);
            else tm.resize(cols, rows);
            respond(true, { resized: true, cols, rows });
            break;
          }

          case HOST_METHOD.switchSession: {
            const sessionId = String(p.sessionId || '');
            if (!sessionId) {
              respond(false, undefined, 'Missing sessionId');
              break;
            }
            const switched = tm.switchSession(sessionId);
            respond(switched, { switched, activeSessionId: tm.getActiveSessionId() });
            break;
          }

          case HOST_METHOD.newSession: {
            const cwd = typeof p.cwd === 'string' && p.cwd ? p.cwd : undefined;
            const capsuleId = typeof p.capsuleId === 'string' && p.capsuleId ? p.capsuleId : undefined;
            const ownerKey = typeof p.ownerKey === 'string' && p.ownerKey ? p.ownerKey : undefined;
            const roleMeta = p.role !== undefined || p.idlePolicy !== undefined || p.spaceTerminalId !== undefined
              ? { role: p.role, idlePolicy: p.idlePolicy, spaceTerminalId: p.spaceTerminalId }
              : undefined;
            const sessionId = typeof p.parentId === 'string' && p.parentId
              ? tm.createSplitSession(
                  p.parentId,
                  cwd,
                  Number(p.cols) || undefined,
                  Number(p.rows) || undefined,
                  roleMeta || p.name !== undefined || ownerKey ? { ...roleMeta, name: p.name, ownerKey } : undefined,
                )
              : tm.createSession(cwd, capsuleId, ownerKey, roleMeta);
            respond(true, { sessionId, sessions: tm.listSessions(), activeSessionId: tm.getActiveSessionId() });
            break;
          }

          case HOST_METHOD.closeSession: {
            const targetId = String(p.sessionId || tm.getActiveSessionId());
            const closed = await tm.closeSession(targetId);
            respond(closed, { closed, sessions: tm.listSessions(), activeSessionId: tm.getActiveSessionId() });
            break;
          }

          case HOST_METHOD.renameSession: {
            const targetId = String(p.id || p.sessionId || tm.getActiveSessionId());
            const renamed = tm.renameSession(targetId, String(p.name || ''));
            respond(renamed, { renamed, sessions: tm.listSessions() });
            break;
          }

          case HOST_METHOD.sleepSession: {
            const sessionId = String(p.sessionId || '');
            if (!sessionId) {
              respond(false, undefined, 'Missing sessionId');
              break;
            }
            const result = tm.sleepSession(sessionId);
            respond(true, { result, sessions: tm.listSessions(), activeSessionId: tm.getActiveSessionId() });
            break;
          }

          case HOST_METHOD.setCategory: {
            const sessionId = String(p.sessionId || '');
            if (!sessionId) {
              respond(false, undefined, 'Missing sessionId');
              break;
            }
            const ok = tm.setCategory(sessionId, typeof p.category === 'string' ? p.category : undefined);
            respond(ok, { ok });
            break;
          }

          case HOST_METHOD.setSessionRole: {
            const sessionId = String(p.sessionId || '');
            if (!sessionId) {
              respond(false, undefined, 'Missing sessionId');
              break;
            }
            const ok = tm.setSessionRole(sessionId, { role: p.role, idlePolicy: p.idlePolicy, spaceTerminalId: p.spaceTerminalId });
            respond(ok, { ok });
            break;
          }

          case HOST_METHOD.getSession: {
            const sessionId = String(p.sessionId || p.id || '');
            if (!sessionId) {
              respond(false, undefined, 'Missing sessionId');
              break;
            }
            // Scalars only. The buffer is intentionally absent so a liveness check cannot pull a
            // multi-MB transcript across the socket; `includeBuffer` exists for callers that really
            // want the transcript and are prepared to pay for it.
            const summary = tm.listSessions().find(s => s.id === sessionId);
            if (!summary) {
              respond(true, { session: null });
              break;
            }
            const { buffer, ...scalars } = summary;
            respond(true, {
              session: p.includeBuffer ? { ...scalars, buffer } : scalars,
            });
            break;
          }

          case HOST_METHOD.getCurrentCwd:
            respond(true, { cwd: tm.getCurrentCwd() });
            break;

          case HOST_METHOD.closeSplitSession: {
            const target = String(p.sessionId || p.parentId || '');
            if (!target) {
              respond(false, undefined, 'Missing sessionId');
              break;
            }
            const closed = await tm.closeSplitSession(target);
            respond(closed, { closed, sessions: tm.listSessions(), activeSessionId: tm.getActiveSessionId() });
            break;
          }

          case HOST_METHOD.reorderSessions: {
            const orderIds = Array.isArray(p.orderIds) ? p.orderIds.map(String) : [];
            const reordered = tm.reorderSessions(orderIds);
            respond(reordered, { reordered, sessions: tm.listSessions() });
            break;
          }

          case HOST_METHOD.wakeSession: {
            const sessionId = String(p.sessionId || p.id || '');
            if (!sessionId) {
              respond(false, undefined, 'Missing sessionId');
              break;
            }
            const woken = tm.wakeSession(sessionId);
            respond(woken, { woken, sessions: tm.listSessions(), activeSessionId: tm.getActiveSessionId() });
            break;
          }

          case HOST_METHOD.setCapsule: {
            const capsuleId = String(p.capsuleId || '');
            if (!capsuleId) {
              respond(false, undefined, 'Missing capsuleId');
              break;
            }
            tm.setCapsule(
              capsuleId,
              typeof p.cwd === 'string' && p.cwd ? p.cwd : undefined,
              typeof p.sessionId === 'string' && p.sessionId ? p.sessionId : undefined,
            );
            respond(true, { sessions: tm.listSessions(), activeSessionId: tm.getActiveSessionId() });
            break;
          }

          case HOST_METHOD.transferOwner: {
            // The refusal is the manager's answer, not a transport failure: an unknown, closed,
            // empty-keyed or present-but-empty-capsule transfer must resolve `false` on the proxy
            // exactly as it returns `false` in-process. Reporting it as `success:false` would make
            // the proxy reject and hand the caller a different shape for the same call depending
            // on which side it ran.
            const transferred = tm.transferSessionOwner(
              String(p.sessionId || ''),
              String(p.ownerKey || ''),
              // `undefined` is a real answer — "the target project has no workspace" — so it must
              // not be coerced into the same empty string a malformed non-string capsule uses.
              typeof p.capsuleId === 'string' ? p.capsuleId : (p.capsuleId === undefined ? undefined : String(p.capsuleId)),
            );
            respond(true, { transferred });
            break;
          }

          case HOST_METHOD.recordSubscriberAck:
            tm.recordSubscriberAck({
              rendererInstanceId: String(p.rendererInstanceId || ''),
              sessionId: String(p.sessionId || ''),
              generation: Number(p.generation) || 0,
              seq: Number(p.seq) || 0,
              role: p.role === 'DOCK' || p.role === 'POPOUT' ? p.role : undefined,
            });
            respond(true, { ok: true });
            break;

          case HOST_METHOD.shutdown: {
            // Only the explicit "quit everything" action reaches here. dispose() is the
            // shutdown-grade path: it persists once, then tears down EVERY session's PTY —
            // tm.kill() only releases the active session and its split, which orphaned the
            // other N-1 shells on every daemon exit.
            //
            // Ending every PTY also ends every OMP session running in them, mid-turn. A shutdown
            // therefore needs `force:true`, or every live run (run file not `ended`, pid alive) named
            // in `allowRuns`. Approval of a list is not approval of a run that starts later: that run
            // still refuses (2026-11-03: a scripted restart cut a worker that started after the
            // approval). The refusal carries the runs so the caller can show them.
            const allowRuns = Array.isArray(p.allowRuns) ? p.allowRuns.filter((id): id is string => typeof id === 'string') : [];
            const liveRuns = p.force === true ? [] : listLiveRuns(tm.runsDirPath(), { allowRuns });
            if (liveRuns.length > 0) {
              log(`shutdown refused: ${liveRuns.length} live OMP run(s): ${describeLiveRuns(liveRuns)}`);
              const refusal: HostShutdownRefusal = { code: LIVE_RUNS_CODE, runs: liveRuns };
              respond(false, refusal, `${LIVE_RUNS_CODE}: ${liveRuns.length} live OMP run(s): ${describeLiveRuns(liveRuns)}`);
              break;
            }
            respond(true, { shuttingDown: true });
            log('shutdown requested by client');
            // A PTY backend that wedges during teardown (ConPTY has hung process exit before)
            // must not leave a stale host alive: dispose gets a deadline, then the host exits anyway.
            setTimeout(() => {
              log('dispose on shutdown exceeded 5000ms; forcing exit');
              process.exit(0);
            }, 5000).unref?.();
            streamHub.dispose();
            try { await tm.dispose(); } catch (err) { log(`dispose on shutdown failed: ${String(err)}`); }
            setTimeout(() => process.exit(0), 50).unref?.();
            break;
          }

          case HOST_METHOD.getStats:
            respond(true, tm.getStats());
            break;

          case HOST_METHOD.getDiagnostics:
            respond(true, tm.getDiagnostics());
            break;

          case HOST_METHOD.getSessionState:
            respond(true, tm.getSessionState());
            break;
          case HOST_METHOD.setBridgeEndpoint: {
            if (p.endpoint && typeof p.endpoint === 'object') {
              tm.setBridgeEndpoint(p.endpoint as { port: number; host: string; pid: number });
            } else {
              tm.setBridgeEndpoint(null);
            }
            respond(true, { ok: true });
            break;
          }

          case HOST_METHOD.setDisplayedSessions:
          case 'setDisplayedSessions': {
            const rawIds = p.sessionIds;
            if (rawIds !== null && rawIds !== undefined && !Array.isArray(rawIds)) {
              respond(false, undefined, 'Invalid sessionIds: expected string[] or null');
              break;
            }
            const sessionIds = rawIds === null || rawIds === undefined
              ? null
              : rawIds.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0);
            const emitHiddenActivity = p.emitHiddenActivity === true;
            const result = streamHub.setDisplayedSessions(ws, sessionIds, () => batcher.flushAll(), { emitHiddenActivity });
            respond(true, result);
            break;
          }

          case HOST_METHOD.getSubscribers:
            // Raw passthrough, like every sibling handler: TerminalManager.getSubscribers() returns
            // an array, and the proxy is a facade for that method, so wrapping it here would make
            // call sites see a different shape over RPC than in-process.
            respond(true, tm.getSubscribers());
            break;

          case HOST_METHOD.persistSync:
            tm.persistSync();
            respond(true, { persisted: true });
            break;

          case HOST_METHOD.restart: {
            const ownerKey = typeof p.ownerKey === 'string' && p.ownerKey ? p.ownerKey : undefined;
            await tm.restart(typeof p.cwd === 'string' ? p.cwd : undefined, ownerKey);
            respond(true, { restarted: true });
            break;
          }

          case HOST_METHOD.hostPing:
            respond(true, { pong: true, pid: process.pid, hostStartPid: startPid });
            break;

          default:
            respond(false, undefined, `UNKNOWN_METHOD: ${clean}`);
        }
      } catch (err) {
        // A typed refusal (WAIT_TIMEOUT, SESSION_NOT_FOUND, …) must keep its code and details across the RPC;
        // the message alone makes the caller see a generic CAPABILITY_ERROR.
        const typed = err instanceof CapabilityError ? { capabilityError: { code: err.code, details: err.details } } : undefined;
        respond(false, typed, err instanceof Error ? err.message : String(err));
      }
    });

    ws.on('close', () => {
      streamHub.removeClient(ws);
      log('client disconnected');
    });
  });

  server.listen(requestedPort, HOST, () => {
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : requestedPort;
    const handshake = {
      pid: process.pid,
      port,
      protocol: 'ws',
      startedAt: Date.now(),
      // The token is persisted so a restarted GUI can re-authenticate to this still-running host —
      // that re-attach is the entire reason the daemon exists. The file lives under the user-private
      // data root, so it is no more exposed than the session state beside it.
      token,
      version: String(process.env.ANTIFAN_TERMINAL_HOST_VERSION || 'dev'),
      sessionId: tm.getActiveSessionId(),
    };
    if (handshakePath) {
      const tmp = `${handshakePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(handshake, null, 2));
      fs.renameSync(tmp, handshakePath);
    }
    log(`listening on ${HOST}:${port} pid=${process.pid}`);
    console.log(`TERMINAL_HOST_READY ${JSON.stringify(handshake)}`);
  });
}

const KEY_MAP: Record<string, string> = {
  ctrl_c: '\x03',
  ctrl_d: '\x04',
  ctrl_z: '\x1a',
  ctrl_l: '\x0c',
  tab: '\t',
  up: '\x1b[A',
  down: '\x1b[B',
  right: '\x1b[C',
  left: '\x1b[D',
  enter: '\r',
  escape: '\x1b',
  backspace: '\x7f',
  clear: '\x0c',
};

async function waitForShellReady(tm: TerminalManager, sessionId: string, timeoutMs: number): Promise<boolean> {
  // Hydrating the session is the readiness touch: a restored record's shell
  // starts here before the prompt watch begins (getFullBuffer materializes it).
  tm.getFullBuffer(sessionId);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const record = tm.getSession(sessionId);
      if (!record || record.state !== 'running') return false;
      // The prompt lives in the newest output; polling an 8KB tail instead of
      // the full transcript keeps each 100ms tick O(tail) — getFullBuffer
      // materialized multi-MB strings per iteration.
      if (shellLooksReady(safeSliceTail(record.chunks || [], 8 * 1024))) return true;
    } catch {
      return false;
    }
    await delay(100);
  }
  return false;
}

if (require.main === module) {
  main();
}
