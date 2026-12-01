import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { safeSliceTail } from '../../src/main/browser/terminal-manager';
import {
  EscapedTailBlock,
  buildSessionFragmentParts,
  encodeTailIncremental,
  INCREMENTAL_PERSIST_THRESHOLD_BYTES,
} from '../../src/shared/terminal-persist-serializer';

function decodeFragment(
  chunks: readonly Buffer[],
  maxBytes: number,
  previousBlocks?: readonly EscapedTailBlock[],
  options?: { blockTargetBytes?: number; smallTailMergeBytes?: number },
): {
  encoded: ReturnType<typeof encodeTailIncremental>;
  parsed: { id: string; state: string; exitCode?: number; buffer: string };
  escapedJoined: string;
} {
  const encoded = encodeTailIncremental(chunks, maxBytes, previousBlocks, options);
  const parts = buildSessionFragmentParts(
    { id: 'terminal-1', name: 'Terminal 1', cwd: 'E:/Work/app', state: 'running', exitCode: 0 },
    encoded.escapedParts,
  );
  const parsed = JSON.parse(Buffer.concat(parts).toString('utf8')) as {
    id: string;
    state: string;
    exitCode?: number;
    buffer: string;
  };
  const escapedJoined = Buffer.concat(encoded.escapedParts).toString('utf8');
  return { encoded, parsed, escapedJoined };
}

describe('terminal-persist-serializer incremental tail encoding', () => {
  it('matches safeSliceTail + JSON.stringify across ANSI, quotes, escapes, Vietnamese, CJK and emoji', () => {
    const sampleLine =
      '[2026-12-02] \x1b[38;5;48mINFO\x1b[0m "quoted" \\path\\ \t tab — Tôi phải sửa báo cáo 日本語中文 😀🚀✨🎉\r\n';
    const smallChunks = [Buffer.from(sampleLine, 'utf8')];
    const largeChunks: Buffer[] = [];
    for (let i = 0; i < 1100; i++) {
      largeChunks.push(Buffer.from(`#${i} ${sampleLine}`, 'utf8'));
    }
    const slidingChunks: Buffer[] = [];
    for (let i = 0; i < 14000; i++) {
      slidingChunks.push(Buffer.from(`#${i} ${sampleLine}`, 'utf8'));
    }

    for (const [label, chunks, maxBytes] of [
      ['under-threshold', smallChunks, 1024 * 1024],
      ['near-1mib', largeChunks, 1024 * 1024],
      ['sliding-over-1mib', slidingChunks, 1024 * 1024],
      ['exact-1mib-window', slidingChunks, INCREMENTAL_PERSIST_THRESHOLD_BYTES],
    ] as const) {
      const expectedText = safeSliceTail([...chunks], maxBytes);
      const expectedEscaped = JSON.stringify(expectedText).slice(1, -1);
      const { parsed, escapedJoined } = decodeFragment(chunks, maxBytes);
      assert.strictEqual(parsed.buffer, expectedText, `${label}: parsed buffer mismatch`);
      assert.strictEqual(escapedJoined, expectedEscaped, `${label}: escaped body mismatch`);
    }
  });

  it('reuses stable blocks when appending a small tail below the 1 MiB cap', () => {
    const chunks: Buffer[] = [];
    const chunkText = '── Nhật ký xử lý đơn hàng \x1b[32mOK\x1b[0m "x" \\y\\ 🚀\r\n'.repeat(160);
    for (let i = 0; i < 20; i++) {
      chunks.push(Buffer.from(`[${i}] ${chunkText}`, 'utf8'));
    }
    const maxBytes = 1024 * 1024;
    const totalInitial = chunks.reduce((acc, c) => acc + c.length, 0);
    assert.ok(totalInitial >= 190 * 1024 && totalInitial < maxBytes);

    const first = decodeFragment(chunks, maxBytes);
    assert.strictEqual(first.encoded.reusedRawBytes, 0);
    assert.strictEqual(first.parsed.buffer, safeSliceTail(chunks, maxBytes));

    chunks.push(Buffer.from('tail append ✓\r\n'.repeat(250), 'utf8'));
    const second = decodeFragment(chunks, maxBytes, first.encoded.blocks);

    assert.ok(
      second.encoded.reusedRawBytes >= 190 * 1024,
      `expected reusedRawBytes >= 190 KiB, got ${second.encoded.reusedRawBytes}`,
    );
    assert.ok(
      second.encoded.encodedRawBytes <= 16 * 1024,
      `expected encodedRawBytes <= 16 KiB, got ${second.encoded.encodedRawBytes}`,
    );
    assert.strictEqual(second.parsed.buffer, safeSliceTail(chunks, maxBytes));
  });

  it('reuses middle blocks on a sliding window above 1 MiB', () => {
    const chunks: Buffer[] = [];
    const line = 'log entry with UTF-8 tiếng Việt 🎉 and "quotes"\n'.repeat(128);
    while (chunks.reduce((acc, c) => acc + c.length, 0) < 1300 * 1024) {
      chunks.push(Buffer.from(line, 'utf8'));
    }
    const maxBytes = 1024 * 1024;

    const first = decodeFragment(chunks, maxBytes);
    assert.strictEqual(first.parsed.buffer, safeSliceTail(chunks, maxBytes));

    chunks.push(Buffer.from('new trailing output after 1.3 MiB\n'.repeat(220), 'utf8'));
    const second = decodeFragment(chunks, maxBytes, first.encoded.blocks);

    assert.ok(
      second.encoded.reusedRawBytes >= 850 * 1024,
      `expected reusedRawBytes >= 850 KiB across sliding window, got ${second.encoded.reusedRawBytes}`,
    );
    assert.strictEqual(second.parsed.buffer, safeSliceTail(chunks, maxBytes));
  });

  it('merges small trickling tail appends to keep block count bounded', () => {
    const chunks: Buffer[] = [];
    const seed = 'seed-line-with-ansi-\x1b[33mwarn\x1b[0m\n'.repeat(500);
    for (let i = 0; i < 11; i++) {
      chunks.push(Buffer.from(seed, 'utf8'));
    }
    const maxBytes = 1024 * 1024;

    let prevBlocks = encodeTailIncremental(chunks, maxBytes).blocks;
    const firstBlockRef = prevBlocks[0];
    assert.ok(firstBlockRef);

    for (let step = 0; step < 50; step++) {
      chunks.push(Buffer.from(`step-${step}-` + 'x'.repeat(1015) + '\n', 'utf8'));
      const result = decodeFragment(chunks, maxBytes, prevBlocks);
      prevBlocks = result.encoded.blocks;
      assert.strictEqual(result.parsed.buffer, safeSliceTail(chunks, maxBytes));
      assert.strictEqual(prevBlocks[0], firstBlockRef, `first block must remain reused at step ${step}`);
    }

    assert.ok(prevBlocks.length <= 20, `expected <= 20 blocks after 50 tiny appends, got ${prevBlocks.length}`);
  });

  it('matches safeSliceTail byte-for-byte across 250 randomized split-UTF8, invalid-byte and trim steps', () => {
    const alphabet = [
      Buffer.from('a', 'utf8'),
      Buffer.from('\n', 'utf8'),
      Buffer.from('"', 'utf8'),
      Buffer.from('\\', 'utf8'),
      Buffer.from('\x1b[31m', 'utf8'),
      Buffer.from('é', 'utf8'),
      Buffer.from('ệ', 'utf8'),
      Buffer.from('中', 'utf8'),
      Buffer.from('😀', 'utf8'),
      Buffer.from([0x80]),
      Buffer.from([0xff]),
    ];

    let seed = 0x51a7b3c9;
    const rnd = (n: number): number => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return seed % n;
    };

    const chunks: Buffer[] = [];
    let prevBlocks: readonly EscapedTailBlock[] | undefined;
    const maxBytes = 1200;

    for (let step = 0; step < 250; step++) {
      const addCount = 1 + rnd(4);
      for (let a = 0; a < addCount; a++) {
        const pieceParts: Buffer[] = [];
        const partsLen = 1 + rnd(8);
        for (let p = 0; p < partsLen; p++) {
          pieceParts.push(alphabet[rnd(alphabet.length)]!);
        }
        const combined = Buffer.concat(pieceParts);
        if (combined.length > 2 && rnd(3) === 0) {
          const splitAt = 1 + rnd(combined.length - 1);
          chunks.push(Buffer.from(combined.subarray(0, splitAt)));
          chunks.push(Buffer.from(combined.subarray(splitAt)));
        } else {
          chunks.push(combined);
        }
      }

      if (chunks.length > 35 && rnd(4) === 0) {
        chunks.splice(0, 1 + rnd(5));
      }

      const { encoded, parsed, escapedJoined } = decodeFragment(chunks, maxBytes, prevBlocks, {
        blockTargetBytes: 256,
        smallTailMergeBytes: 64,
      });
      prevBlocks = encoded.blocks;

      const expectedText = safeSliceTail(chunks, maxBytes);
      const expectedEscaped = JSON.stringify(expectedText).slice(1, -1);
      assert.strictEqual(parsed.buffer, expectedText, `step ${step}: parsed buffer mismatch`);
      assert.strictEqual(escapedJoined, expectedEscaped, `step ${step}: escaped body mismatch`);
    }
  });
});
