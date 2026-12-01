/**
 * Incremental JSON string-body encoding for large terminal transcripts.
 *
 * `terminal-sessions.json` stores each session's transcript tail as a single JSON
 * string field (`"buffer":"..."`). Because JSON string escaping operates per
 * Unicode scalar value without cross-character state, a large chunked tail can be
 * sliced at safe UTF-8 boundaries, escaped once per stable block, and streamed to
 * disk as ordered `Buffer` parts while remaining byte-for-byte compatible with
 * `JSON.stringify(safeSliceTail(chunks, maxBytes))`.
 */

export const INCREMENTAL_PERSIST_THRESHOLD_BYTES = 64 * 1024;
export const INCREMENTAL_BLOCK_TARGET_BYTES = 64 * 1024;
export const INCREMENTAL_SMALL_TAIL_MERGE_BYTES = 16 * 1024;

export interface EscapedTailBlock {
  readonly rawChunks: readonly Buffer[];
  readonly rawBytes: number;
  readonly escaped: Buffer;
  readonly startsCleanUtf8: boolean;
  readonly endsCleanUtf8: boolean;
}

export interface TailChunkWindow {
  readonly headSlice: Buffer | null;
  readonly wholeStartIndex: number;
  readonly keptBytes: number;
}

export interface IncrementalTailEncodeResult {
  readonly escapedParts: readonly Buffer[];
  readonly blocks: readonly EscapedTailBlock[];
  readonly reusedRawBytes: number;
  readonly encodedRawBytes: number;
}

export function startsWithUtf8Continuation(buf: Buffer): boolean {
  return buf.length > 0 && (buf[0]! & 0xc0) === 0x80;
}

export function tailEndsIncompleteUtf8(chunks: readonly Buffer[]): boolean {
  // UTF-8 sequences are at most 4 bytes, so inspecting the final 4 bytes across
  // non-empty trailing chunks suffices to detect a split multi-byte sequence.
  const collected: number[] = [];
  for (let cIdx = chunks.length - 1; cIdx >= 0 && collected.length < 4; cIdx--) {
    const chunk = chunks[cIdx]!;
    for (let bIdx = chunk.length - 1; bIdx >= 0 && collected.length < 4; bIdx--) {
      collected.push(chunk[bIdx]!);
    }
  }
  if (collected.length === 0) return false;

  // `collected` is reversed (collected[0] is the very last byte).
  let contCount = 0;
  while (contCount < collected.length && (collected[contCount]! & 0xc0) === 0x80) {
    contCount++;
  }
  if (contCount === collected.length) {
    // Only continuation bytes in the final 4 bytes means any lead byte was
    // already too far back to form a valid sequence; Node emits U+FFFD either way.
    return false;
  }

  const lead = collected[contCount]!;
  const have = contCount + 1;
  if (lead < 0x80) return false;
  if (lead >= 0xc0 && lead <= 0xdf) return have < 2;
  if (lead >= 0xe0 && lead <= 0xef) return have < 3;
  if (lead >= 0xf0 && lead <= 0xf4) return have < 4;
  return false;
}

export function escapeJsonStringBodyUtf8(
  rawChunks: readonly Buffer[],
  rawBytes?: number,
): Buffer {
  if (rawChunks.length === 0) return Buffer.alloc(0);

  let text: string;
  if (rawChunks.length === 1) {
    const only = rawChunks[0]!;
    if (only.length === 0) return Buffer.alloc(0);
    text = only.toString('utf8');
  } else {
    let total = rawBytes;
    if (total === undefined) {
      total = 0;
      for (const chunk of rawChunks) total += chunk.length;
    }
    if (total === 0) return Buffer.alloc(0);
    text = Buffer.concat(rawChunks, total).toString('utf8');
  }

  const jsonStr = JSON.stringify(text);
  return Buffer.from(jsonStr.slice(1, -1), 'utf8');
}

export function sliceTailChunkWindow(
  chunks: readonly Buffer[],
  maxBytes: number,
): TailChunkWindow {
  if (maxBytes <= 0 || chunks.length === 0) {
    return { headSlice: null, wholeStartIndex: chunks.length, keptBytes: 0 };
  }

  let totalBytes = 0;
  for (const chunk of chunks) {
    totalBytes += chunk.length;
  }
  if (totalBytes === 0) {
    return { headSlice: null, wholeStartIndex: chunks.length, keptBytes: 0 };
  }
  if (totalBytes <= maxBytes) {
    return { headSlice: null, wholeStartIndex: 0, keptBytes: totalBytes };
  }

  let excess = totalBytes - maxBytes;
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
      const headSlice = cutOffset < c.length ? c.subarray(cutOffset) : null;
      let wholeBytes = 0;
      for (let j = i + 1; j < chunks.length; j++) {
        wholeBytes += chunks[j]!.length;
      }
      return {
        headSlice,
        wholeStartIndex: i + 1,
        keptBytes: (headSlice ? headSlice.length : 0) + wholeBytes,
      };
    }

    let wholeBytes = 0;
    for (let j = i; j < chunks.length; j++) {
      wholeBytes += chunks[j]!.length;
    }
    return {
      headSlice: null,
      wholeStartIndex: i,
      keptBytes: wholeBytes,
    };
  }

  return { headSlice: null, wholeStartIndex: chunks.length, keptBytes: 0 };
}

export function encodeTailIncremental(
  chunks: readonly Buffer[],
  maxBytes: number,
  previousBlocks?: readonly EscapedTailBlock[],
  options?: { blockTargetBytes?: number; smallTailMergeBytes?: number },
): IncrementalTailEncodeResult {
  const window = sliceTailChunkWindow(chunks, maxBytes);
  if (window.keptBytes === 0) {
    return { escapedParts: [], blocks: [], reusedRawBytes: 0, encodedRawBytes: 0 };
  }

  const blockTargetBytes = options?.blockTargetBytes ?? INCREMENTAL_BLOCK_TARGET_BYTES;
  const smallTailMergeBytes = options?.smallTailMergeBytes ?? INCREMENTAL_SMALL_TAIL_MERGE_BYTES;

  const whole: Buffer[] = [];
  for (let i = window.wholeStartIndex; i < chunks.length; i++) {
    const c = chunks[i]!;
    if (c.length > 0) whole.push(c);
  }

  const byFirstChunk = new Map<Buffer, number[]>();
  if (previousBlocks && previousBlocks.length > 0) {
    for (let bIdx = 0; bIdx < previousBlocks.length; bIdx++) {
      const block = previousBlocks[bIdx]!;
      const first = block.rawChunks[0];
      if (!first) continue;
      let list = byFirstChunk.get(first);
      if (!list) {
        list = [];
        byFirstChunk.set(first, list);
      }
      list.push(bIdx);
    }
  }

  const matchesExactAt = (pos: number, block: EscapedTailBlock): boolean => {
    const len = block.rawChunks.length;
    if (len === 0 || pos + len > whole.length) return false;
    for (let k = 0; k < len; k++) {
      if (whole[pos + k] !== block.rawChunks[k]) return false;
    }
    return true;
  };

  const hasExactMatchAt = (pos: number): boolean => {
    if (!previousBlocks || pos >= whole.length) return false;
    const indices = byFirstChunk.get(whole[pos]!);
    if (!indices) return false;
    for (const bIdx of indices) {
      if (matchesExactAt(pos, previousBlocks[bIdx]!)) return true;
    }
    return false;
  };

  const escapedParts: Buffer[] = [];
  const newBlocks: EscapedTailBlock[] = [];
  let reusedRawBytes = 0;
  let encodedRawBytes = 0;

  let pending: Buffer[] = window.headSlice && window.headSlice.length > 0 ? [window.headSlice] : [];
  let pendingIncludesHeadSlice = pending.length > 0;

  const flushPending = (): void => {
    if (pending.length === 0) return;

    let pIdx = 0;
    if (pendingIncludesHeadSlice) {
      const headGroup: Buffer[] = [pending[0]!];
      let headBytes = pending[0]!.length;
      pIdx = 1;
      while (
        pIdx < pending.length &&
        (tailEndsIncompleteUtf8(headGroup) || startsWithUtf8Continuation(pending[pIdx]!))
      ) {
        const nextChunk = pending[pIdx]!;
        headGroup.push(nextChunk);
        headBytes += nextChunk.length;
        pIdx++;
      }
      const escapedHead = escapeJsonStringBodyUtf8(headGroup, headBytes);
      if (escapedHead.length > 0) escapedParts.push(escapedHead);
      encodedRawBytes += headBytes;
      pendingIncludesHeadSlice = false;
    }

    while (pIdx < pending.length) {
      const gChunks: Buffer[] = [];
      let gBytes = 0;
      while (pIdx < pending.length) {
        const nextChunk = pending[pIdx]!;
        gChunks.push(nextChunk);
        gBytes += nextChunk.length;
        pIdx++;

        if (
          gBytes >= blockTargetBytes &&
          !tailEndsIncompleteUtf8(gChunks) &&
          (pIdx >= pending.length || !startsWithUtf8Continuation(pending[pIdx]!))
        ) {
          break;
        }
      }

      const escaped = escapeJsonStringBodyUtf8(gChunks, gBytes);
      if (escaped.length > 0) escapedParts.push(escaped);
      newBlocks.push({
        rawChunks: gChunks,
        rawBytes: gBytes,
        escaped,
        startsCleanUtf8: !startsWithUtf8Continuation(gChunks[0]!),
        endsCleanUtf8: !tailEndsIncompleteUtf8(gChunks),
      });
      encodedRawBytes += gBytes;
    }

    pending = [];
  };

  let i = 0;
  while (i < whole.length) {
    const chunk = whole[i]!;
    let matchedBlock: EscapedTailBlock | null = null;

    if (previousBlocks) {
      const candidates = byFirstChunk.get(chunk);
      if (candidates) {
        for (const bIdx of candidates) {
          const candidate = previousBlocks[bIdx]!;
          if (!matchesExactAt(i, candidate)) continue;

          const nextIdx = i + candidate.rawChunks.length;
          // Merge small trailing blocks into newly appended output so frequent tiny
          // writes do not fragment the block list over time.
          if (
            candidate.rawBytes < smallTailMergeBytes &&
            nextIdx < whole.length &&
            !hasExactMatchAt(nextIdx)
          ) {
            continue;
          }

          if (pending.length > 0) {
            if (tailEndsIncompleteUtf8(pending) || !candidate.startsCleanUtf8) continue;
          } else if (newBlocks.length > 0) {
            const prevBlock = newBlocks[newBlocks.length - 1]!;
            if (!prevBlock.endsCleanUtf8 || !candidate.startsCleanUtf8) continue;
          }

          if (
            nextIdx < whole.length &&
            (!candidate.endsCleanUtf8 || startsWithUtf8Continuation(whole[nextIdx]!))
          ) {
            continue;
          }

          matchedBlock = candidate;
          break;
        }
      }
    }

    if (matchedBlock) {
      flushPending();
      newBlocks.push(matchedBlock);
      if (matchedBlock.escaped.length > 0) escapedParts.push(matchedBlock.escaped);
      reusedRawBytes += matchedBlock.rawBytes;
      i += matchedBlock.rawChunks.length;
    } else {
      pending.push(chunk);
      i++;
    }
  }

  flushPending();

  return {
    escapedParts,
    blocks: newBlocks,
    reusedRawBytes,
    encodedRawBytes,
  };
}

export function buildSessionFragmentParts(
  metaWithoutBuffer: Record<string, unknown>,
  escapedBufferParts: readonly Buffer[],
): Buffer[] {
  const metaJson = JSON.stringify(metaWithoutBuffer);
  const prefix = Buffer.from(
    metaJson.length > 2 ? `${metaJson.slice(0, -1)},"buffer":"` : '{"buffer":"',
    'utf8',
  );
  const suffix = Buffer.from('"}', 'utf8');
  const parts: Buffer[] = [prefix];
  for (const part of escapedBufferParts) {
    if (part.length > 0) parts.push(part);
  }
  parts.push(suffix);
  return parts;
}
