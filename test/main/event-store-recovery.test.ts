import { describe, it } from 'node:test';
import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EventStore } from '../../src/main/session/event-store';
import { RunRecovery } from '../../src/main/session/run-recovery';

describe('Event store and run recovery', () => {
  it('replays durable facts and marks in-flight runs interrupted after restart', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-events-'));
    try {
      const store = new EventStore({ filePath: path.join(dir, 'events.jsonl'), projectId: 'project-12345678901234567890', workspaceId: 'workspace-12345678901234567890' });
      store.append({ type: 'run/start', projectId: 'project-12345678901234567890', workspaceId: 'workspace-12345678901234567890', runId: 'run-12345678901234567890', attemptId: 'attempt-12345678901234567890', createdAt: Date.now(), payload: { state: 'streaming' } });
      await store.flush();
      const recovered = new RunRecovery().recover(new EventStore({ filePath: path.join(dir, 'events.jsonl'), projectId: 'project-12345678901234567890', workspaceId: 'workspace-12345678901234567890' }).replay());
      assert.strictEqual(recovered[0]?.state, 'interrupted');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it('uses single-pass readLines on custom fsSeam, repairs UTF-8 torn tails by byte offset, and preserves in-flight runs across bounded rotation', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-events-rot-'));
    try {
      const filePath = path.join(dir, 'events.jsonl');
      const projectId = 'project-12345678901234567890';
      const workspaceId = 'workspace-12345678901234567890';

      // 1. Custom fsSeam counts readFileSync calls === 1
      let readCalls = 0;
      const storeSeam = new EventStore({
        filePath,
        projectId,
        workspaceId,
        fsSeam: {
          existsSync: fs.existsSync,
          mkdirSync: fs.mkdirSync,
          readFileSync: ((...args: Parameters<typeof fs.readFileSync>) => {
            readCalls += 1;
            return fs.readFileSync(...args);
          }) as typeof fs.readFileSync,
          writeFileSync: fs.writeFileSync,
          appendFileSync: fs.appendFileSync,
          renameSync: fs.renameSync,
        },
      });
      storeSeam.append({ type: 'run/start', projectId, workspaceId, runId: 'run-seam', attemptId: 'att-1', createdAt: Date.now(), payload: { state: 'streaming', note: 'Tiếng Việt UTF-8 🚀' } });
      readCalls = 0;
      const storeSeam2 = new EventStore({
        filePath,
        projectId,
        workspaceId,
        fsSeam: {
          existsSync: fs.existsSync,
          mkdirSync: fs.mkdirSync,
          readFileSync: ((...args: Parameters<typeof fs.readFileSync>) => {
            readCalls += 1;
            return fs.readFileSync(...args);
          }) as typeof fs.readFileSync,
          writeFileSync: fs.writeFileSync,
          appendFileSync: fs.appendFileSync,
          renameSync: fs.renameSync,
        },
      });
      assert.strictEqual(readCalls, 1, 'custom fsSeam boot must call readFileSync exactly once');
      assert.strictEqual(storeSeam2.replay().length, 1);

      // 2. Torn tail with UTF-8 multibyte text repairs cleanly via exact byte offset
      fs.appendFileSync(filePath, '{"broken":"Tiếng Việt', 'utf8');
      const repairedStore = new EventStore({ filePath, projectId, workspaceId });
      assert.strictEqual(repairedStore.replay().length, 1);

      // 3. Rotation keeps in-flight runs (top-level runId even without payload.runId) and caps .bak archives
      const rotPath = path.join(dir, 'rot.jsonl');
      const rotStore = new EventStore({ filePath: rotPath, projectId, workspaceId, maxFileBytes: 4096, maxArchives: 2 });
      rotStore.append({ type: 'run/start', projectId, workspaceId, runId: 'run-inflight', attemptId: 'att-inf', createdAt: Date.now(), payload: { state: 'streaming' } });
      rotStore.append({ type: 'run/start', projectId, workspaceId, runId: 'run-inflight-top', attemptId: 'att-top', createdAt: Date.now(), payload: { state: 'streaming' } });
      for (let i = 0; i < 60; i++) {
        const rid = `run-done-${i}`;
        rotStore.append({ type: 'run/start', projectId, workspaceId, runId: rid, attemptId: `att-${i}`, createdAt: Date.now(), payload: { state: 'streaming', pad: 'x'.repeat(120) } });
        rotStore.append({ type: 'run/end', projectId, workspaceId, runId: rid, attemptId: `att-${i}`, createdAt: Date.now(), payload: { state: 'completed' } });
      }
      await rotStore.flush();
      const baks = fs.readdirSync(dir).filter((n) => n.startsWith('rot.jsonl.bak.'));
      assert.ok(baks.length >= 1 && baks.length <= 2, `expected 1..2 archives, got ${baks.length}`);

      const reopened = new EventStore({ filePath: rotPath, projectId, workspaceId, maxFileBytes: 4096, maxArchives: 2 });
      const recovered = new RunRecovery().recover(reopened.replay());
      assert.strictEqual(recovered.find((r) => r.runId === 'run-inflight')?.state, 'interrupted');
      assert.strictEqual(recovered.find((r) => r.runId === 'run-inflight-top')?.state, 'interrupted');
      const nextEvt = reopened.append({ type: 'run/start', projectId, workspaceId, runId: 'run-after', attemptId: 'att-after', createdAt: Date.now(), payload: { state: 'streaming' } });
      assert.ok(nextEvt.sequence > 120);
      await reopened.flush();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
