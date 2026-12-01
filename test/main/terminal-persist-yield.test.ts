import { describe, it, before, after, beforeEach, mock } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { TerminalManager, SessionRecord } from '../../src/main/browser/terminal-manager';
import type { EscapedTailBlock } from '../../src/shared/terminal-persist-serializer';

/**
 * The terminal host persists every session's transcript tail on its only JS thread — the same
 * thread that forwards keystrokes to the PTYs. These tests pin the properties that keep that
 * write from stalling typing: clean or unchanged sessions reuse cached fragments, large sessions
 * incrementally escape only appended tails, the background write yields between dirty sessions,
 * mid-write mutations stay dirty, and one session error never blocks healthy sessions.
 */
describe('TerminalManager background persist stays off the keystroke path', () => {
  const tm = TerminalManager.getInstance();
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-persist-yield-'));
  const testStateFile = path.join(tempDir, 'terminal-sessions.json');

  type FakeSession = {
    id: string;
    name: string;
    cwd: string;
    buffer: string;
    bufferBytes: number;
    lastSeq: number;
    state: 'running';
    pty: { cols: number; rows: number };
  };
  type AnySession = FakeSession | SessionRecord;
  type Internals = {
    statePath: () => string;
    sessions: Map<string, AnySession>;
    dirtySessionIds: Set<string>;
    persistTimer: NodeJS.Timeout | null;
    persistedFragments: Map<string, { fragment: Buffer; tailBlocks?: readonly EscapedTailBlock[] }>;
    serializeSessionFragment: (s: AnySession) => Buffer;
    persistAsync: () => Promise<void>;
    persistSync: () => void;
    readSavedSessions: () => { sessions: Array<{ id: string; buffer?: string }> };
  };
  const internals = tm as unknown as Internals;
  const originalStatePath = internals.statePath.bind(tm);
  const originalSerialize = internals.serializeSessionFragment;

  const fakeSession = (id: string, buffer: string): FakeSession => ({
    id,
    name: `Terminal ${id}`,
    cwd: 'E:/Work/project',
    buffer,
    bufferBytes: Buffer.byteLength(buffer, 'utf8'),
    lastSeq: 1,
    state: 'running',
    pty: { cols: 120, rows: 30 },
  });

  const readDisk = (): { sessions: Array<{ id: string; buffer: string }> } =>
    JSON.parse(fs.readFileSync(testStateFile, 'utf8'));

  before(() => {
    internals.statePath = () => testStateFile;
  });

  beforeEach(() => {
    if (internals.persistTimer) {
      clearTimeout(internals.persistTimer);
      internals.persistTimer = null;
    }
    internals.serializeSessionFragment = originalSerialize;
    internals.sessions.clear();
    internals.dirtySessionIds.clear();
    internals.persistedFragments.clear();
    try { fs.rmSync(testStateFile, { force: true }); } catch {}
    for (const id of ['a', 'b', 'c']) {
      internals.sessions.set(id, fakeSession(id, `── ${id}: Tôi phải sửa lại báo cáo \u001b[38;5;48m ✓\r\n`));
      internals.dirtySessionIds.add(id);
    }
  });

  after(async () => {
    if (internals.persistTimer) {
      clearTimeout(internals.persistTimer);
      internals.persistTimer = null;
    }
    internals.serializeSessionFragment = originalSerialize;
    internals.sessions.clear();
    await tm.dispose();
    internals.statePath = originalStatePath;
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('writes valid UTF-8 JSON and reuses the encoded fragment of a clean session', async () => {
    await internals.persistAsync();
    const disk = readDisk();
    assert.deepEqual(disk.sessions.map((s) => s.id), ['a', 'b', 'c']);
    assert.equal(disk.sessions[0]!.buffer, internals.sessions.get('a')!.buffer, 'non-ASCII transcript must round-trip byte-exact');
    assert.equal(internals.dirtySessionIds.size, 0, 'a confirmed write clears the dirty set');

    const cachedA = internals.persistedFragments.get('a')!.fragment;
    assert.ok(Buffer.isBuffer(cachedA), 'fragments are cached already encoded');

    const b = internals.sessions.get('b') as FakeSession;
    b.buffer += 'mới\r\n';
    b.bufferBytes = Buffer.byteLength(b.buffer, 'utf8');
    b.lastSeq += 1;
    internals.dirtySessionIds.add('b');
    await internals.persistAsync();

    assert.equal(internals.persistedFragments.get('a')!.fragment, cachedA, 'a clean session must not be re-encoded');
    assert.equal(readDisk().sessions[1]!.buffer, b.buffer);
  });

  it('yields to the event loop after each freshly serialized fragment', async () => {
    const order: string[] = [];
    let scheduled = false;
    internals.serializeSessionFragment = function (this: unknown, s: AnySession): Buffer {
      order.push(`fragment:${s.id}`);
      if (!scheduled) {
        scheduled = true;
        setImmediate(() => order.push('keystroke'));
      }
      return originalSerialize.call(this, s as FakeSession);
    };
    await internals.persistAsync();
    assert.deepEqual(order, ['fragment:a', 'keystroke', 'fragment:b', 'fragment:c']);
  });

  it('leaves out a session closed while the write was yielding', async () => {
    let closed = false;
    internals.serializeSessionFragment = function (this: unknown, s: AnySession): Buffer {
      if (!closed) {
        closed = true;
        setImmediate(() => internals.sessions.delete('a'));
      }
      return originalSerialize.call(this, s as FakeSession);
    };
    await internals.persistAsync();
    assert.deepEqual(readDisk().sessions.map((s) => s.id), ['b', 'c']);
    assert.equal(internals.persistedFragments.has('a'), false, 'the closed session fragment must not stay cached');
  });

  it('skips re-serialization for unchanged sessions even when marked dirty', async () => {
    const big = new SessionRecord({ id: 'big', cwd: 'E:/Work/project', capsuleId: 'default', sessionGeneration: 1 });
    big.appendData('── big transcript line ✓\r\n'.repeat(6000));
    big.lastSeq = 1;
    const small = new SessionRecord({ id: 'small', cwd: 'E:/Work/project', capsuleId: 'default', sessionGeneration: 1 });
    small.appendData('initial small output\r\n');
    small.lastSeq = 1;

    internals.sessions.clear();
    internals.dirtySessionIds.clear();
    internals.sessions.set('big', big);
    internals.sessions.set('small', small);
    internals.dirtySessionIds.add('big');
    internals.dirtySessionIds.add('small');

    await internals.persistAsync();
    const bigEntryBefore = internals.persistedFragments.get('big');
    const bigFragmentBefore = bigEntryBefore?.fragment;
    assert.ok(bigEntryBefore && Buffer.isBuffer(bigFragmentBefore));

    // Re-dirty `big` without any content or metadata change.
    internals.dirtySessionIds.add('big');
    small.appendData('updated small output\r\n');
    small.lastSeq = 2;
    internals.dirtySessionIds.add('small');

    await internals.persistAsync();
    assert.equal(internals.persistedFragments.get('big'), bigEntryBefore, 'unchanged false-dirty session must reuse cache entry');
    assert.equal(internals.persistedFragments.get('big')?.fragment, bigFragmentBefore);
    assert.equal(internals.dirtySessionIds.size, 0);

    const disk = readDisk();
    assert.equal(disk.sessions.find((s) => s.id === 'small')?.buffer, small.buffer);
    assert.equal(disk.sessions.find((s) => s.id === 'big')?.buffer, big.buffer);
  });

  it('incrementally appends tail for large chunked sessions and keeps readSavedSessions compatible', async () => {
    const rec = new SessionRecord({ id: 'big-tail', cwd: 'E:/Work/project', capsuleId: 'default', sessionGeneration: 1 });
    for (let i = 0; i < 3; i++) {
      rec.appendData(`[chunk-${i}] Báo cáo xử lý ✓ `.repeat(2000));
    }
    rec.lastSeq = 3;

    internals.sessions.clear();
    internals.dirtySessionIds.clear();
    internals.sessions.set('big-tail', rec);
    internals.dirtySessionIds.add('big-tail');

    await internals.persistAsync();
    const firstBlocks = internals.persistedFragments.get('big-tail')?.tailBlocks;
    assert.ok(firstBlocks && firstBlocks.length >= 2, 'large session must cache escaped tail blocks');

    rec.appendData('tail-added-line ✓\r\n'.repeat(100));
    rec.lastSeq = 4;
    internals.dirtySessionIds.add('big-tail');

    await internals.persistAsync();
    const secondBlocks = internals.persistedFragments.get('big-tail')?.tailBlocks;
    assert.ok(secondBlocks && secondBlocks.length >= 2);
    assert.equal(secondBlocks[0], firstBlocks[0], 'first tail block must be reused without re-escaping');
    assert.equal(secondBlocks[1], firstBlocks[1], 'second tail block must be reused without re-escaping');

    assert.equal(readDisk().sessions.find((s) => s.id === 'big-tail')?.buffer, rec.buffer);
    assert.equal(internals.readSavedSessions().sessions.find((s) => s.id === 'big-tail')?.buffer, rec.buffer);
  });

  it('yields between every dirty session in order and keeps mid-write mutations dirty', async () => {
    internals.sessions.set('d', fakeSession('d', '── d: cuối danh sách\r\n'));
    internals.dirtySessionIds.add('d');

    const order: string[] = [];
    const seen = new Set<string>();
    internals.serializeSessionFragment = function (this: unknown, s: AnySession): Buffer {
      order.push(`fragment:${s.id}`);
      if (!seen.has(s.id)) {
        seen.add(s.id);
        setImmediate(() => order.push(`rpc-input-after:${s.id}`));
      }
      return originalSerialize.call(this, s as FakeSession);
    };

    await internals.persistAsync();
    assert.deepEqual(order, [
      'fragment:a',
      'rpc-input-after:a',
      'fragment:b',
      'rpc-input-after:b',
      'fragment:c',
      'rpc-input-after:c',
      'fragment:d',
      'rpc-input-after:d',
    ]);
    assert.deepEqual(readDisk().sessions.map((s) => s.id), ['a', 'b', 'c', 'd']);

    // Mutate session 'a' while persistAsync is yielding between 'a' and 'b'.
    internals.sessions.clear();
    internals.dirtySessionIds.clear();
    internals.persistedFragments.clear();
    for (const id of ['a', 'b', 'c']) {
      const rec = new SessionRecord({ id, cwd: 'E:/Work/project', capsuleId: 'default', sessionGeneration: 1 });
      rec.appendData(`initial-${id}\r\n`);
      rec.lastSeq = 1;
      internals.sessions.set(id, rec);
      internals.dirtySessionIds.add(id);
    }

    let mutatedDuringYield = false;
    internals.serializeSessionFragment = function (this: unknown, s: AnySession): Buffer {
      const buf = originalSerialize.call(this, s as FakeSession);
      if (s.id === 'a' && !mutatedDuringYield) {
        mutatedDuringYield = true;
        setImmediate(() => {
          const recA = internals.sessions.get('a') as SessionRecord;
          recA.appendData('mutated-mid-write\r\n');
          recA.lastSeq += 1;
          internals.dirtySessionIds.add('a');
        });
      }
      return buf;
    };

    await internals.persistAsync();
    assert.equal(internals.dirtySessionIds.has('a'), true, 'a session mutated mid-write must remain dirty');
    assert.equal(internals.dirtySessionIds.has('b'), false);
    assert.equal(internals.dirtySessionIds.has('c'), false);

    internals.serializeSessionFragment = originalSerialize;
    await internals.persistAsync();
    assert.equal(internals.dirtySessionIds.size, 0);
    assert.ok(readDisk().sessions.find((s) => s.id === 'a')?.buffer.includes('mutated-mid-write'));
  });

  it('isolates per-session serialization errors so healthy sessions still persist in async and sync modes', async () => {
    const warn = mock.method(console, 'warn', () => {});
    try {
      let failB = true;
      internals.serializeSessionFragment = function (this: unknown, s: AnySession): Buffer {
        if (s.id === 'b' && failB) {
          throw new Error('boom-b');
        }
        return originalSerialize.call(this, s as FakeSession);
      };

      // Case 1: no prior cache for 'b' -> 'a' and 'c' still persist, 'b' stays dirty.
      await internals.persistAsync();
      assert.deepEqual(readDisk().sessions.map((s) => s.id), ['a', 'c']);
      assert.equal(internals.dirtySessionIds.has('a'), false);
      assert.equal(internals.dirtySessionIds.has('c'), false);
      assert.equal(internals.dirtySessionIds.has('b'), true);
      assert.ok(warn.mock.calls.some((call) => String(call.arguments[0]).includes('session b serialize failed')));

      // Populate valid cache for all three sessions.
      failB = false;
      await internals.persistAsync();
      assert.deepEqual(readDisk().sessions.map((s) => s.id), ['a', 'b', 'c']);
      assert.equal(internals.dirtySessionIds.size, 0);

      // Case 2: prior cache exists for 'b' -> 'a' and 'c' update, 'b' keeps prior valid disk entry and stays dirty.
      const prevB = readDisk().sessions.find((s) => s.id === 'b')!.buffer;
      for (const id of ['a', 'b', 'c']) {
        const s = internals.sessions.get(id) as FakeSession;
        s.buffer += `async-v2-${id}\r\n`;
        s.bufferBytes = Buffer.byteLength(s.buffer, 'utf8');
        s.lastSeq += 1;
        internals.dirtySessionIds.add(id);
      }
      failB = true;
      await internals.persistAsync();
      const afterPartialAsync = readDisk();
      assert.ok(afterPartialAsync.sessions.find((s) => s.id === 'a')!.buffer.includes('async-v2-a'));
      assert.ok(afterPartialAsync.sessions.find((s) => s.id === 'c')!.buffer.includes('async-v2-c'));
      assert.equal(afterPartialAsync.sessions.find((s) => s.id === 'b')!.buffer, prevB);
      assert.deepEqual([...internals.dirtySessionIds], ['b']);

      // Recovery on next pass once 'b' succeeds.
      failB = false;
      await internals.persistAsync();
      assert.ok(readDisk().sessions.find((s) => s.id === 'b')!.buffer.includes('async-v2-b'));
      assert.equal(internals.dirtySessionIds.size, 0);

      // Case 3: persistSync isolates per-session error too.
      const prevBForSync = readDisk().sessions.find((s) => s.id === 'b')!.buffer;
      for (const id of ['a', 'b', 'c']) {
        const s = internals.sessions.get(id) as FakeSession;
        s.buffer += `sync-v3-${id}\r\n`;
        s.bufferBytes = Buffer.byteLength(s.buffer, 'utf8');
        s.lastSeq += 1;
        internals.dirtySessionIds.add(id);
      }
      failB = true;
      internals.persistSync();
      const afterSync = readDisk();
      assert.ok(afterSync.sessions.find((s) => s.id === 'a')!.buffer.includes('sync-v3-a'));
      assert.ok(afterSync.sessions.find((s) => s.id === 'c')!.buffer.includes('sync-v3-c'));
      assert.equal(afterSync.sessions.find((s) => s.id === 'b')!.buffer, prevBForSync);
      assert.deepEqual([...internals.dirtySessionIds], ['b']);
    } finally {
      warn.mock.restore();
    }
  });
});
