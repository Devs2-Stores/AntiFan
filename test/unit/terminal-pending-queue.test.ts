import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  TerminalPendingQueue,
  DEFAULT_MAX_PENDING_CHARS,
  ACTIVITY_TRUNCATION_THRESHOLD_CHARS,
} from '../../src/shared/terminal-pending-queue';

describe('TerminalPendingQueue', () => {
  it('exposes the 1 MiB default character cap and activity truncation threshold', () => {
    assert.strictEqual(DEFAULT_MAX_PENDING_CHARS, 1024 * 1024);
    assert.strictEqual(ACTIVITY_TRUNCATION_THRESHOLD_CHARS, 4095);
    const q = new TerminalPendingQueue();
    assert.strictEqual(q.maxChars, DEFAULT_MAX_PENDING_CHARS);
    assert.strictEqual(q.isEmpty, true);
  });

  it('buffers contiguous single and coalesced chunks and drains from baseSeq', () => {
    const q = new TerminalPendingQueue();
    assert.strictEqual(q.enqueue({ seq: 11, data: 'hello ' }).accepted, true);
    assert.strictEqual(
      q.enqueue({ seq: 14, fromSeq: 12, throughSeq: 14, data: 'world!' }).accepted,
      true,
    );
    assert.strictEqual(q.enqueue({ seq: 15, data: '' }).accepted, true);
    assert.strictEqual(q.enqueue({ seq: 16, data: '\n' }).accepted, true);

    assert.strictEqual(q.highWaterSeq, 16);
    assert.strictEqual(q.size, 3, 'contiguous empty chunk coalesces into previous entry');
    assert.strictEqual(q.totalChars, 13);

    const drained = q.drain(10);
    assert.deepStrictEqual(drained, {
      ok: true,
      reason: 'contiguous',
      data: 'hello world!\n',
      throughSeq: 16,
      chunkCount: 3,
      charCount: 13,
    });
    assert.strictEqual(q.isEmpty, true);
    assert.strictEqual(q.size, 0);
    assert.strictEqual(q.totalChars, 0);
  });

  it('reorders out-of-order contiguous chunks and drops duplicates cleanly', () => {
    const q = new TerminalPendingQueue();
    q.enqueue({ seq: 13, data: 'C' });
    q.enqueue({ seq: 11, data: 'A' });
    q.enqueue({ seq: 11, data: 'A-dup' });
    q.enqueue({ seq: 12, data: 'B' });
    q.enqueue({ seq: 10, data: 'already-rendered' });
    q.enqueue({ seq: 13, data: 'C-tail-dup' });

    const drained = q.drain(10);
    assert.deepStrictEqual(drained, {
      ok: true,
      reason: 'contiguous',
      data: 'ABC',
      throughSeq: 13,
      chunkCount: 3,
      charCount: 3,
    });
  });

  it('reorders out-of-order coalesced batches without gaps', () => {
    const q = new TerminalPendingQueue();
    q.enqueue({ seq: 8, fromSeq: 6, throughSeq: 8, data: '678' });
    q.enqueue({ seq: 5, fromSeq: 4, throughSeq: 5, data: '45' });

    const drained = q.drain(3);
    assert.deepStrictEqual(drained, {
      ok: true,
      reason: 'contiguous',
      data: '45678',
      throughSeq: 8,
      chunkCount: 2,
      charCount: 5,
    });
  });

  it('reports gap when leading chunk jumps past baseSeq + 1', () => {
    const q = new TerminalPendingQueue();
    q.enqueue({ seq: 12, data: 'missing-11' });
    q.enqueue({ seq: 13, data: '13' });

    const drained = q.drain(10);
    assert.deepStrictEqual(drained, {
      ok: false,
      reason: 'gap',
      data: '',
      throughSeq: 10,
      chunkCount: 0,
      charCount: 0,
    });
    assert.strictEqual(q.isEmpty, true);
  });

  it('reports gap when an interior sequence is missing', () => {
    const q = new TerminalPendingQueue();
    q.enqueue({ seq: 11, data: '11' });
    q.enqueue({ seq: 13, data: '13' });

    const drained = q.drain(10);
    assert.strictEqual(drained.ok, false);
    assert.strictEqual(drained.reason, 'gap');
    assert.strictEqual(drained.data, '');
    assert.strictEqual(drained.throughSeq, 10);
  });

  it('reports gap when a coalesced batch partially overlaps baseSeq or an earlier entry', () => {
    const q1 = new TerminalPendingQueue();
    q1.enqueue({ seq: 12, fromSeq: 10, throughSeq: 12, data: '10-11-12' });
    const d1 = q1.drain(10);
    assert.strictEqual(d1.ok, false);
    assert.strictEqual(d1.reason, 'gap');

    const q2 = new TerminalPendingQueue();
    q2.enqueue({ seq: 11, data: '11' });
    q2.enqueue({ seq: 13, fromSeq: 11, throughSeq: 13, data: '11-12-13' });
    const d2 = q2.drain(10);
    assert.strictEqual(d2.ok, false);
    assert.strictEqual(d2.reason, 'gap');
  });

  it('allows exactly maxChars and overflows on maxChars + 1 while releasing buffered strings', () => {
    const q = new TerminalPendingQueue();
    const half = 'a'.repeat(512 * 1024);
    const r1 = q.enqueue({ seq: 1, data: half });
    const r2 = q.enqueue({ seq: 2, data: half });
    assert.strictEqual(r1.accepted, true);
    assert.strictEqual(r2.accepted, true);
    assert.strictEqual(q.totalChars, DEFAULT_MAX_PENDING_CHARS);
    assert.strictEqual(q.overflowed, false);

    const r3 = q.enqueue({ seq: 3, data: 'x' });
    assert.deepStrictEqual(r3, {
      accepted: false,
      overflowed: true,
      invalidReason: 'overflow',
      totalChars: 0,
      chunkCount: 0,
    });
    assert.strictEqual(q.overflowed, true);
    assert.strictEqual(q.size, 0, 'buffered chunks are released immediately on overflow');
    assert.strictEqual(q.totalChars, 0);
    assert.strictEqual(q.highWaterSeq, 3);

    const r4 = q.enqueue({ seq: 4, data: 'later' });
    assert.strictEqual(r4.accepted, false);
    assert.strictEqual(r4.overflowed, true);
    assert.strictEqual(q.highWaterSeq, 4);

    const drained = q.drain(0);
    assert.deepStrictEqual(drained, {
      ok: false,
      reason: 'overflow',
      data: '',
      throughSeq: 0,
      chunkCount: 0,
      charCount: 0,
    });
    assert.strictEqual(q.overflowed, false, 'drain resets queue state for future hide cycles');
  });

  it('invalidates on truncated activity envelopes, unsequenced chunks, and generation leaps', () => {
    const qTrunc = new TerminalPendingQueue();
    qTrunc.enqueue({ seq: 5, data: 'ok' });
    const truncRes = qTrunc.enqueue({ seq: 6, data: 'tail', truncated: true });
    assert.strictEqual(truncRes.accepted, false);
    assert.strictEqual(truncRes.invalidReason, 'truncated');
    assert.strictEqual(qTrunc.size, 0);
    assert.strictEqual(qTrunc.drain(4).reason, 'truncated');

    const qUnseq = new TerminalPendingQueue();
    const unseqRes = qUnseq.enqueue({ seq: 0, data: 'no-seq' });
    assert.strictEqual(unseqRes.accepted, false);
    assert.strictEqual(unseqRes.invalidReason, 'unsequenced');
    assert.strictEqual(qUnseq.drain(4).reason, 'unsequenced');

    const qGen = new TerminalPendingQueue();
    qGen.enqueue({ seq: 11, data: 'old-gen' });
    qGen.invalidate('generation');
    assert.strictEqual(qGen.highWaterSeq, 0);
    qGen.enqueue({ seq: 1, generation: 2, data: 'new-gen' });
    const genDrain = qGen.drain(0);
    assert.strictEqual(genDrain.ok, false);
    assert.strictEqual(genDrain.reason, 'generation');
  });

  it('drainBatches slices large replayed output into frame-sized batches without splitting surrogate pairs', () => {
    const q = new TerminalPendingQueue();
    const block = 'a'.repeat(1023) + '😀'; // 1025 UTF-16 code units; surrogate spans index 1023..1024
    q.enqueue({ seq: 1, data: block });
    q.enqueue({ seq: 2, data: block });

    const res = q.drainBatches(0, 1024);
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.throughSeq, 2);
    assert.strictEqual(res.chunkCount, 2);
    assert.strictEqual(res.charCount, block.length * 2);
    assert.ok(res.batches.length >= 2);
    assert.strictEqual(res.batches.join(''), block + block);
    // First batch must stop at 1023 instead of isolating the high surrogate at 1023.
    assert.strictEqual(res.batches[0]?.length, 1023);
  });
});
