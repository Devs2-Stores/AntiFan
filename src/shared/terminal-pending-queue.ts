/**
 * Bounded per-pane pending output queue for hidden terminals.
 *
 * When a pooled terminal pane is hidden (not `.active`), the renderer skips
 * xterm parsing/painting while still acknowledging incoming chunks for daemon
 * backpressure. Buffering contiguous seq-ordered chunks up to a strict 1 MiB
 * character cap allows tab switches to replay only the missing delta instead
 * of resetting xterm and re-parsing up to 2 MiB from `getFullBuffer`.
 *
 * If any chunk overflows the cap, arrives truncated (e.g., throttled activity
 * envelope), lacks valid sequence metadata, or leaves a seq gap relative to
 * the pane's rendered cursor, the queue invalidates and immediately drops its
 * buffered strings so the caller falls back cleanly to `atomicHydratePane`.
 */

export const DEFAULT_MAX_PENDING_CHARS = 1024 * 1024; // 1 MiB characters per hidden pane

// Main's `TERMINAL_ACTIVITY_DATA_TAIL_CHARS` is 4096 and surrogate-pair
// alignment can trim 1 leading low surrogate, so any activity envelope of
// length >= 4095 may have dropped older output from its head.
export const ACTIVITY_TRUNCATION_THRESHOLD_CHARS = 4095;

export type PendingInvalidReason =
  | 'gap'
  | 'overflow'
  | 'truncated'
  | 'generation'
  | 'unsequenced'
  | 'invalidated';

export interface PendingTerminalChunk {
  seq: number;
  fromSeq?: number;
  throughSeq?: number;
  generation?: number;
  data: string;
  truncated?: boolean;
}

export interface PendingEnqueueResult {
  accepted: boolean;
  overflowed: boolean;
  invalidReason: PendingInvalidReason | null;
  totalChars: number;
  chunkCount: number;
}

export type PendingDrainResult =
  | {
      ok: true;
      reason: 'contiguous';
      data: string;
      throughSeq: number;
      chunkCount: number;
      charCount: number;
    }
  | {
      ok: false;
      reason: PendingInvalidReason;
      data: '';
      throughSeq: number;
      chunkCount: 0;
      charCount: 0;
    };

export type PendingBatchedDrainResult =
  | {
      ok: true;
      reason: 'contiguous';
      batches: string[];
      throughSeq: number;
      chunkCount: number;
      charCount: number;
    }
  | {
      ok: false;
      reason: PendingInvalidReason;
      batches: [];
      throughSeq: number;
      chunkCount: 0;
      charCount: 0;
    };

export const DEFAULT_DRAIN_BATCH_CHARS = 32 * 1024;

interface QueuedEntry {
  startSeq: number;
  endSeq: number;
  data: string;
}

export class TerminalPendingQueue {
  public readonly maxChars: number;
  private chunks: QueuedEntry[] = [];
  private _totalChars = 0;
  private _invalidReason: PendingInvalidReason | null = null;
  private _highWaterSeq = 0;
  private _isSorted = true;

  constructor(maxChars: number = DEFAULT_MAX_PENDING_CHARS) {
    this.maxChars =
      typeof maxChars === 'number' && Number.isFinite(maxChars) && maxChars >= 0
        ? Math.floor(maxChars)
        : DEFAULT_MAX_PENDING_CHARS;
  }

  public get totalChars(): number {
    return this._totalChars;
  }

  public get size(): number {
    return this.chunks.length;
  }

  public get overflowed(): boolean {
    return this._invalidReason === 'overflow';
  }

  public get invalidReason(): PendingInvalidReason | null {
    return this._invalidReason;
  }

  public get highWaterSeq(): number {
    return this._highWaterSeq;
  }

  public get isEmpty(): boolean {
    return this.chunks.length === 0 && this._invalidReason === null;
  }

  /**
   * Mark the queue non-contiguous/unusable until the next drain or clear, and
   * immediately release buffered chunk strings so hidden tabs hold zero memory
   * once full rehydration is inevitable.
   */
  public invalidate(reason: PendingInvalidReason = 'invalidated'): void {
    if (this._invalidReason === null) {
      this._invalidReason = reason;
    }
    if (reason === 'generation') {
      this._highWaterSeq = 0;
    }
    this.chunks = [];
    this._totalChars = 0;
    this._isSorted = true;
  }

  public clear(): void {
    this.chunks = [];
    this._totalChars = 0;
    this._invalidReason = null;
    this._highWaterSeq = 0;
    this._isSorted = true;
  }

  public enqueue(chunk: PendingTerminalChunk): PendingEnqueueResult {
    const rawSeq =
      chunk && typeof chunk.seq === 'number' && Number.isFinite(chunk.seq)
        ? Math.floor(chunk.seq)
        : 0;
    const rawFrom = chunk ? chunk.fromSeq : undefined;
    const rawThrough = chunk ? chunk.throughSeq : undefined;
    const startSeq =
      rawFrom !== undefined && typeof rawFrom === 'number' && Number.isFinite(rawFrom) && rawFrom > 0
        ? Math.floor(rawFrom)
        : rawSeq;
    const endSeq =
      rawThrough !== undefined && typeof rawThrough === 'number' && Number.isFinite(rawThrough) && rawThrough > 0
        ? Math.floor(rawThrough)
        : rawSeq;
    const data = chunk && typeof chunk.data === 'string' ? chunk.data : '';

    if (endSeq > this._highWaterSeq) {
      this._highWaterSeq = endSeq;
    }

    if (this._invalidReason !== null) {
      return {
        accepted: false,
        overflowed: this._invalidReason === 'overflow',
        invalidReason: this._invalidReason,
        totalChars: 0,
        chunkCount: 0,
      };
    }

    if (chunk && chunk.truncated === true) {
      this.invalidate('truncated');
      return {
        accepted: false,
        overflowed: false,
        invalidReason: this._invalidReason,
        totalChars: 0,
        chunkCount: 0,
      };
    }

    if (startSeq <= 0 || endSeq <= 0 || endSeq < startSeq) {
      this.invalidate('unsequenced');
      return {
        accepted: false,
        overflowed: false,
        invalidReason: this._invalidReason,
        totalChars: 0,
        chunkCount: 0,
      };
    }

    const len = this.chunks.length;
    const last = len > 0 ? this.chunks[len - 1] : undefined;
    if (last !== undefined && last.startSeq === startSeq && last.endSeq === endSeq) {
      return {
        accepted: true,
        overflowed: false,
        invalidReason: null,
        totalChars: this._totalChars,
        chunkCount: len,
      };
    }

    const nextTotal = this._totalChars + data.length;
    if (nextTotal > this.maxChars) {
      this.invalidate('overflow');
      return {
        accepted: false,
        overflowed: true,
        invalidReason: this._invalidReason,
        totalChars: 0,
        chunkCount: 0,
      };
    }

    if (data.length === 0 && last !== undefined && last.endSeq + 1 === startSeq) {
      last.endSeq = endSeq;
      return {
        accepted: true,
        overflowed: false,
        invalidReason: null,
        totalChars: this._totalChars,
        chunkCount: len,
      };
    }

    if (
      last !== undefined &&
      (startSeq < last.startSeq || (startSeq === last.startSeq && endSeq < last.endSeq))
    ) {
      this._isSorted = false;
    }

    this.chunks.push({ startSeq, endSeq, data });
    this._totalChars = nextTotal;

    return {
      accepted: true,
      overflowed: false,
      invalidReason: null,
      totalChars: nextTotal,
      chunkCount: len + 1,
    };
  }

  public drain(baseSeq: number): PendingDrainResult {
    const startCursor =
      typeof baseSeq === 'number' && Number.isFinite(baseSeq) && baseSeq > 0
        ? Math.floor(baseSeq)
        : 0;
    const invalidReason = this._invalidReason;
    const entries = this.chunks;
    const isSorted = this._isSorted;

    this.clear();

    if (invalidReason !== null) {
      return {
        ok: false,
        reason: invalidReason,
        data: '',
        throughSeq: startCursor,
        chunkCount: 0,
        charCount: 0,
      };
    }

    const len = entries.length;
    if (len === 0) {
      return {
        ok: true,
        reason: 'contiguous',
        data: '',
        throughSeq: startCursor,
        chunkCount: 0,
        charCount: 0,
      };
    }

    if (!isSorted) {
      entries.sort((a, b) => a.startSeq - b.startSeq || a.endSeq - b.endSeq);
    }

    let cursor = startCursor;
    const parts: string[] = [];
    let appliedChunks = 0;
    let charCount = 0;

    for (let i = 0; i < len; i += 1) {
      const entry = entries[i]!;
      if (entry.endSeq <= cursor) {
        continue;
      }
      if (entry.startSeq > cursor + 1) {
        return {
          ok: false,
          reason: 'gap',
          data: '',
          throughSeq: startCursor,
          chunkCount: 0,
          charCount: 0,
        };
      }
      if (entry.startSeq <= cursor) {
        // Coalesced range straddles the rendered cursor; splitting the payload
        // by seq is unsafe, so let the caller fall back to full hydration.
        return {
          ok: false,
          reason: 'gap',
          data: '',
          throughSeq: startCursor,
          chunkCount: 0,
          charCount: 0,
        };
      }
      const entryData = entry.data;
      if (entryData.length > 0) {
        parts.push(entryData);
        charCount += entryData.length;
      }
      cursor = entry.endSeq;
      appliedChunks += 1;
    }

    return {
      ok: true,
      reason: 'contiguous',
      data: parts.length === 0 ? '' : parts.length === 1 ? parts[0]! : parts.join(''),
      throughSeq: cursor,
      chunkCount: appliedChunks,
      charCount,
    };
  }

  /**
   * Like `drain()`, but slices large replayed output into frame-sized batches (default 32 KiB)
   * so renderers can feed xterm incrementally across animation frames without dropping frames.
   */
  public drainBatches(
    baseSeq: number,
    maxBatchChars: number = DEFAULT_DRAIN_BATCH_CHARS,
  ): PendingBatchedDrainResult {
    const drained = this.drain(baseSeq);
    if (!drained.ok) {
      return {
        ok: false,
        reason: drained.reason,
        batches: [],
        throughSeq: drained.throughSeq,
        chunkCount: 0,
        charCount: 0,
      };
    }
    const text = drained.data;
    if (text.length === 0) {
      return {
        ok: true,
        reason: 'contiguous',
        batches: [],
        throughSeq: drained.throughSeq,
        chunkCount: drained.chunkCount,
        charCount: 0,
      };
    }
    const limit =
      typeof maxBatchChars === 'number' && Number.isFinite(maxBatchChars) && maxBatchChars >= 1024
        ? Math.floor(maxBatchChars)
        : DEFAULT_DRAIN_BATCH_CHARS;
    if (text.length <= limit) {
      return {
        ok: true,
        reason: 'contiguous',
        batches: [text],
        throughSeq: drained.throughSeq,
        chunkCount: drained.chunkCount,
        charCount: drained.charCount,
      };
    }
    const batches: string[] = [];
    let offset = 0;
    while (offset < text.length) {
      let end = Math.min(text.length, offset + limit);
      // Avoid splitting a surrogate pair across batch boundaries.
      if (end < text.length) {
        const prevCode = text.charCodeAt(end - 1);
        if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
          end -= 1;
        }
      }
      batches.push(text.slice(offset, end));
      offset = end;
    }
    return {
      ok: true,
      reason: 'contiguous',
      batches,
      throughSeq: drained.throughSeq,
      chunkCount: drained.chunkCount,
      charCount: drained.charCount,
    };
  }
}
