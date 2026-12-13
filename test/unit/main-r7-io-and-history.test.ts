import { describe, it, mock } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { EventStore } from '../../src/main/session/event-store';
import { RunRecovery } from '../../src/main/session/run-recovery';
import { HistoryManager, CHROME_HISTORY_TEMP_PREFIX } from '../../src/main/browser/history-manager';
import {
  RunStateService,
  WORKSPACE_ROOT_CACHE_MAX_ENTRIES,
  CHANGES_CACHE_MAX_ENTRIES,
} from '../../src/main/run/run-state-service';
import {
  captureHibernatedNavigationHistory,
  restoreHibernatedNavigationHistory,
  MAX_HIBERNATED_HISTORY_ENTRIES,
  evictOldestTabThemeQaReports,
  MAX_TAB_THEME_QA_FULL_REPORTS,
  type TabThemeQaState,
} from '../../src/main/browser/native-tab-host';

// Redirect runtime/config paths so unit tests never touch live user data.
const testRuntimeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-r7-runtime-'));
process.env.ANTIFAN_RUNTIME_DIR = testRuntimeRoot;
process.env.ANTIFAN_CONFIG_DIR = path.join(testRuntimeRoot, 'config');

describe('R7 EventStore async buffered queue & async rotation', () => {
  const projectId = 'project-12345678901234567890';
  const workspaceId = 'workspace-12345678901234567890';

  it('batches async appends in strict sequence order and guarantees durability on flush()', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-r7-events-'));
    try {
      const filePath = path.join(dir, 'events.jsonl');
      const store = new EventStore({ filePath, projectId, workspaceId });
      for (let i = 0; i < 25; i++) {
        store.append({
          type: 'assistant/chunk',
          projectId,
          workspaceId,
          runId: 'run-batch',
          attemptId: 'att-batch',
          createdAt: Date.now(),
          payload: { idx: i, text: `chunk-${i}` },
        });
      }
      // Same-instance replay sees buffered events immediately even before flush settles.
      assert.strictEqual(store.replay().length, 25);

      await store.flush();

      const reopened = new EventStore({ filePath, projectId, workspaceId });
      const replayed = reopened.replay();
      assert.strictEqual(replayed.length, 25);
      for (let i = 0; i < 25; i++) {
        assert.strictEqual(replayed[i]!.sequence, i + 1);
        assert.strictEqual((replayed[i]!.payload as { idx: number }).idx, i);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it('rotates asynchronously inside the write queue, preserves in-flight runs, and leaves no stray temp files', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-r7-events-rot-'));
    try {
      const filePath = path.join(dir, 'events.jsonl');
      const store = new EventStore({ filePath, projectId, workspaceId, maxFileBytes: 2048, maxArchives: 2 });

      store.append({
        type: 'run/start',
        projectId,
        workspaceId,
        runId: 'run-still-active',
        attemptId: 'att-active',
        createdAt: Date.now(),
        payload: { state: 'streaming' },
      });

      // Emit enough completed runs across multiple batches to force multiple rotations.
      for (let wave = 0; wave < 4; wave++) {
        for (let i = 0; i < 20; i++) {
          const rid = `run-done-${wave}-${i}`;
          store.append({
            type: 'run/start',
            projectId,
            workspaceId,
            runId: rid,
            attemptId: `att-${wave}-${i}`,
            createdAt: Date.now(),
            payload: { state: 'streaming', pad: 'a'.repeat(160) },
          });
          store.append({
            type: 'run/end',
            projectId,
            workspaceId,
            runId: rid,
            attemptId: `att-${wave}-${i}`,
            createdAt: Date.now(),
            payload: { state: 'completed' },
          });
        }
        await store.flush();
      }

      const files = fs.readdirSync(dir);
      const baks = files.filter((n) => n.startsWith('events.jsonl.bak.'));
      const strayTemps = files.filter((n) => n.includes('.rot-'));
      assert.ok(baks.length >= 1 && baks.length <= 2, `expected 1..2 archive files, got ${baks.length}`);
      assert.deepStrictEqual(strayTemps, [], 'atomic rotation must not leave stray .rot-* temp files');

      const reopened = new EventStore({ filePath, projectId, workspaceId, maxFileBytes: 2048, maxArchives: 2 });
      const recovered = new RunRecovery().recover(reopened.replay());
      assert.strictEqual(
        recovered.find((r) => r.runId === 'run-still-active')?.state,
        'interrupted',
        'in-flight run must survive async rotation and recover as interrupted',
      );
      const next = reopened.append({
        type: 'run/start',
        projectId,
        workspaceId,
        runId: 'run-post-rot',
        attemptId: 'att-post',
        createdAt: Date.now(),
        payload: { state: 'streaming' },
      });
      assert.ok(next.sequence > 160, `expected sequence > 160 after rotation, got ${next.sequence}`);
      await reopened.flush();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it('supports opt-in sync mode for immediate disk visibility', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-r7-events-sync-'));
    try {
      const filePath = path.join(dir, 'events.jsonl');
      const store = new EventStore({ filePath, projectId, workspaceId, sync: true });
      store.append({
        type: 'run/start',
        projectId,
        workspaceId,
        runId: 'run-sync',
        attemptId: 'att-sync',
        createdAt: Date.now(),
        payload: { state: 'streaming' },
      });
      const reopened = new EventStore({ filePath, projectId, workspaceId });
      assert.strictEqual(reopened.replay().length, 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });
});

describe('R7 HistoryManager in-process node:sqlite import (no python subprocess)', () => {
  it('reads a real SQLite Chrome History DB in-process with 64-bit WebKit timestamps and never spawns python', async () => {
    const fakeUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-r7-chrome-ud-'));
    const profDir = path.join(fakeUserData, 'Default');
    fs.mkdirSync(profDir, { recursive: true });
    const historyDbPath = path.join(profDir, 'History');

    // Populate a real Chrome-schema SQLite DB using DatabaseSync.
    const db = new DatabaseSync(historyDbPath);
    try {
      db.exec(`
        CREATE TABLE urls (
          id INTEGER PRIMARY KEY,
          url LONGVARCHAR,
          title LONGVARCHAR,
          visit_count INTEGER DEFAULT 0 NOT NULL,
          last_visit_time INTEGER NOT NULL
        );
      `);
      // Chrome WebKit epoch: microseconds since 1601-01-01 (> Number.MAX_SAFE_INTEGER!).
      const targetUnixMs = 1765526400000; // 2025-12-12T08:00:00.000Z
      const chromeMicros = (BigInt(targetUnixMs) + 11644473600000n) * 1000n;
      const insert = db.prepare('INSERT INTO urls (url, title, visit_count, last_visit_time) VALUES (?, ?, ?, ?)');
      insert.run('https://r7-sqlite-unique.example.test/docs', 'Tài liệu AntiFan R7', 7, chromeMicros);
      insert.run('http://r7-sqlite-http.example.test/page', 'HTTP Page', 2, chromeMicros - 60_000_000n);
      insert.run('chrome://settings/', 'Chrome Settings', 5, chromeMicros);
    } finally {
      db.close();
    }
    assert.ok(fs.statSync(historyDbPath).size >= 1024, 'real SQLite DB must be >= 1024 bytes');

    const mgr = HistoryManager.getInstance();
    const prevPath = (mgr as unknown as { chromeUserDataPath: string }).chromeUserDataPath;
    (mgr as unknown as { chromeUserDataPath: string }).chromeUserDataPath = fakeUserData;
    const beforeTempDirs = new Set(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith(CHROME_HISTORY_TEMP_PREFIX)));

    // Guard against any accidental child_process.execFile('python', ...) call.
    const childProcess = require('node:child_process') as typeof import('node:child_process');
    const execFileSpy = mock.method(childProcess, 'execFile', () => {
      throw new Error('HistoryManager must not spawn python or child_process.execFile');
    });

    try {
      const imported = await mgr.importChromeHistory('Default');
      assert.strictEqual(execFileSpy.mock.callCount(), 0, 'importChromeHistory must run in-process via node:sqlite');
      assert.strictEqual(imported, 2, 'should import only http/https URLs and ignore chrome:// URLs');

      const docsResults = mgr.search('r7-sqlite-unique.example.test', 5);
      assert.strictEqual(docsResults.length, 1);
      assert.strictEqual(docsResults[0]!.title, 'Tài liệu AntiFan R7');
      assert.strictEqual(docsResults[0]!.visitCount, 7);
      assert.strictEqual(docsResults[0]!.lastVisitTime, 1765526400000);

      const chromeResults = mgr.search('chrome://settings', 5);
      assert.strictEqual(chromeResults.length, 0);

      const leakedTempDirs = fs
        .readdirSync(os.tmpdir())
        .filter((n) => n.startsWith(CHROME_HISTORY_TEMP_PREFIX) && !beforeTempDirs.has(n));
      assert.deepStrictEqual(leakedTempDirs, [], 'temp directory must be cleaned up after import');
    } finally {
      execFileSpy.mock.restore();
      (mgr as unknown as { chromeUserDataPath: string }).chromeUserDataPath = prevPath;
      fs.rmSync(fakeUserData, { recursive: true, force: true });
    }
  });
});

describe('R7 RunStateService LRU eviction caps', () => {
  it('enforces LRU eviction and touch-refresh on workspaceRootCache and changesCache', () => {
    assert.strictEqual(WORKSPACE_ROOT_CACHE_MAX_ENTRIES, 256);
    assert.strictEqual(CHANGES_CACHE_MAX_ENTRIES, 128);

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-r7-runstate-'));
    try {
      const runsDir = path.join(root, 'runs');
      fs.mkdirSync(runsDir, { recursive: true });

      const workspaces: string[] = [];
      for (let i = 0; i < 4; i++) {
        const ws = path.join(root, `ws-${i}`);
        const guardDir = path.join(ws, '.antifan', 'edit-guard');
        fs.mkdirSync(guardDir, { recursive: true });
        fs.writeFileSync(
          path.join(guardDir, `sess-${i}.jsonl`),
          `${JSON.stringify({ runSeq: 1, decision: 'allow', path: `src/file-${i}.ts` })}\n`,
          'utf8',
        );
        workspaces.push(ws);
      }

      const svc = new RunStateService({
        runsDir,
        watch: false,
        workspaceRootCacheMax: 3,
        changesCacheMax: 3,
      });

      const wsCache = (svc as unknown as { workspaceRootCache: Map<string, string> }).workspaceRootCache;
      const chCache = (svc as unknown as { changesCache: Map<string, unknown> }).changesCache;

      // Populate 3 entries: ws-0 (oldest), ws-1, ws-2 (newest).
      assert.deepStrictEqual(svc.readChanges(workspaces[0], 'sess-0', 1), { files: ['src/file-0.ts'], fileCount: 1 });
      assert.deepStrictEqual(svc.readChanges(workspaces[1], 'sess-1', 1), { files: ['src/file-1.ts'], fileCount: 1 });
      assert.deepStrictEqual(svc.readChanges(workspaces[2], 'sess-2', 1), { files: ['src/file-2.ts'], fileCount: 1 });
      assert.strictEqual(wsCache.size, 3);
      assert.strictEqual(chCache.size, 3);

      // Touch ws-0 / sess-0 so ws-1 becomes the least-recently-used entry in both caches.
      assert.deepStrictEqual(svc.readChanges(workspaces[0], 'sess-0', 1), { files: ['src/file-0.ts'], fileCount: 1 });

      // Insert 4th entry: must evict ws-1 (LRU) while retaining ws-0 (recently touched), ws-2, ws-3.
      assert.deepStrictEqual(svc.readChanges(workspaces[3], 'sess-3', 1), { files: ['src/file-3.ts'], fileCount: 1 });
      assert.strictEqual(wsCache.size, 3);
      assert.strictEqual(chCache.size, 3);

      assert.strictEqual(wsCache.has(path.resolve(workspaces[1]!)), false, 'LRU workspaceRootCache entry ws-1 must be evicted');
      assert.strictEqual(wsCache.has(path.resolve(workspaces[0]!)), true, 'touched ws-0 must survive eviction');
      assert.strictEqual(wsCache.has(path.resolve(workspaces[2]!)), true);
      assert.strictEqual(wsCache.has(path.resolve(workspaces[3]!)), true);

      assert.strictEqual(chCache.has(`${workspaces[1]}\0sess-1`), false, 'LRU changesCache entry sess-1 must be evicted');
      assert.strictEqual(chCache.has(`${workspaces[0]}\0sess-0`), true, 'touched sess-0 must survive eviction');
      assert.strictEqual(chCache.has(`${workspaces[2]}\0sess-2`), true);
      assert.strictEqual(chCache.has(`${workspaces[3]}\0sess-3`), true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('R7 NativeTabHost navigationHistory hibernate/wake & QA report cap', () => {
  it('captures navigationHistory capped at 30 entries while preserving activeIndex in tail and middle', () => {
    assert.strictEqual(MAX_HIBERNATED_HISTORY_ENTRIES, 30);

    const entries50 = Array.from({ length: 50 }, (_, i) => ({
      url: `https://example.test/page-${i}`,
      title: `Page ${i}`,
    }));

    // Active at tip (index 49): keeps last 30 entries [20..49], activeIndex = 29.
    const tailSnap = captureHibernatedNavigationHistory({
      navigationHistory: {
        getAllEntries: () => entries50,
        getActiveIndex: () => 49,
      },
    });
    assert.ok(tailSnap);
    assert.strictEqual(tailSnap.entries.length, 30);
    assert.strictEqual(tailSnap.index, 29);
    assert.strictEqual(tailSnap.entries[tailSnap.index]!.url, 'https://example.test/page-49');
    assert.strictEqual(tailSnap.entries[0]!.url, 'https://example.test/page-20');

    // Active in middle (index 22): keeps 30 entries around index 22 so Back and Forward both survive.
    const midSnap = captureHibernatedNavigationHistory({
      navigationHistory: {
        getAllEntries: () => entries50,
        getActiveIndex: () => 22,
      },
    });
    assert.ok(midSnap);
    assert.strictEqual(midSnap.entries.length, 30);
    assert.strictEqual(midSnap.entries[midSnap.index]!.url, 'https://example.test/page-22');
    assert.ok(midSnap.index > 0 && midSnap.index < 29, 'middle active index keeps both back and forward history');

    // Missing or throwing navigationHistory safely returns undefined.
    assert.strictEqual(captureHibernatedNavigationHistory({}), undefined);
    assert.strictEqual(
      captureHibernatedNavigationHistory({
        navigationHistory: {
          getAllEntries: () => {
            throw new Error('destroyed');
          },
        },
      }),
      undefined,
    );
  });

  it('restores navigationHistory on wake and falls back to loadURL when restore fails or is unavailable', async () => {
    const saved = {
      entries: [
        { url: 'https://example.test/a', title: 'A' },
        { url: 'https://example.test/b', title: 'B' },
        { url: 'https://example.test/c', title: 'C' },
      ],
      index: 1,
    };

    // 1. Happy path: restore succeeds, loadURL is not called.
    const restoreCalls: Array<{ entries: Array<{ url: string; title: string }>; index?: number }> = [];
    const loadCalls1: string[] = [];
    await restoreHibernatedNavigationHistory(
      {
        navigationHistory: {
          restore: async (opts) => {
            restoreCalls.push(opts);
          },
        },
        loadURL: async (u) => {
          loadCalls1.push(u);
        },
      },
      saved,
      'https://example.test/b',
    );
    assert.strictEqual(restoreCalls.length, 1);
    assert.strictEqual(restoreCalls[0]!.index, 1);
    assert.strictEqual(restoreCalls[0]!.entries.length, 3);
    assert.deepStrictEqual(loadCalls1, []);

    // 2. Restore rejects: smoothly falls back to loadURL.
    const loadCalls2: string[] = [];
    await restoreHibernatedNavigationHistory(
      {
        navigationHistory: {
          restore: async () => {
            throw new Error('restore unsupported');
          },
        },
        loadURL: async (u) => {
          loadCalls2.push(u);
        },
      },
      saved,
      'https://example.test/b',
    );
    assert.deepStrictEqual(loadCalls2, ['https://example.test/b']);

    // 3. Restore unavailable: falls back to loadURL immediately.
    const loadCalls3: string[] = [];
    await restoreHibernatedNavigationHistory(
      {
        loadURL: async (u) => {
          loadCalls3.push(u);
        },
      },
      saved,
      'https://example.test/b',
    );
    assert.deepStrictEqual(loadCalls3, ['https://example.test/b']);

    // 4. Restore aborted (ERR_ABORTED / -3): does not clobber newer navigation with fallback loadURL.
    const loadCalls4: string[] = [];
    await restoreHibernatedNavigationHistory(
      {
        navigationHistory: {
          restore: async () => {
            const err = Object.assign(new Error('aborted'), { code: 'ERR_ABORTED', errno: -3 });
            throw err;
          },
        },
        loadURL: async (u) => {
          loadCalls4.push(u);
        },
      },
      saved,
      'https://example.test/b',
    );
    assert.deepStrictEqual(loadCalls4, []);
  });

  it('caps heavy QA report payloads to the 5 most recent tabs while preserving lightweight status/summary', () => {
    assert.strictEqual(MAX_TAB_THEME_QA_FULL_REPORTS, 5);
    const states = new Map<string, TabThemeQaState>();

    for (let i = 1; i <= 7; i++) {
      const tabId = `tab-${i}`;
      states.delete(tabId);
      states.set(tabId, {
        status: i % 2 === 0 ? 'fail' : 'pass',
        issueCount: i % 2 === 0 ? i : 0,
        reportArtifactId: `art-${i}`,
        report: { summary: { passed: i % 2 !== 0 }, heavyBlob: 'x'.repeat(1024) },
        updatedAt: 1000 + i,
      });
      evictOldestTabThemeQaReports(states, MAX_TAB_THEME_QA_FULL_REPORTS);
    }

    assert.strictEqual(states.size, 7, 'all 7 tabs keep their lightweight QA state rows');
    for (const evictedId of ['tab-1', 'tab-2']) {
      const row = states.get(evictedId)!;
      assert.strictEqual(row.report, undefined, `${evictedId} heavy report must be evicted`);
      assert.strictEqual(row.reportArtifactId, `art-${evictedId.split('-')[1]}`);
      assert.ok(row.status === 'pass' || row.status === 'fail');
    }
    for (const retainedId of ['tab-3', 'tab-4', 'tab-5', 'tab-6', 'tab-7']) {
      const row = states.get(retainedId)!;
      assert.ok(row.report !== undefined, `${retainedId} must retain full report`);
    }
  });
});
