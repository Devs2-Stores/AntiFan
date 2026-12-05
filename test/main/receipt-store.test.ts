import { describe, it } from 'node:test';
import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ReceiptStore } from '../../src/main/session/receipt-store';

describe('Authoritative receipt store', () => {
  it('accepts exact late reconciliation and rejects mismatched binding', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-receipts-'));
    try {
      const filePath = path.join(dir, 'receipts.jsonl');
      const store = new ReceiptStore({ filePath });
      const binding = { commandId: 'cmd-1', promptDigest: 'a'.repeat(64), projectId: 'project-12345678901234567890', workspaceId: 'workspace-12345678901234567890', canonicalWorkspace: 'c:/workspace', hostInstanceId: 'host-1', hostEpoch: 1, attemptId: 'attempt-12345678901234567890', backendSessionRef: 'session-1' };
      store.put(binding, 'unknown', 'unknown');
      const exact = store.reconcile(binding, { formatVersion: 1, id: 'receipt-late', binding, state: 'completed', deliveryState: 'accepted-exact', createdAt: Date.now() });
      assert.strictEqual(exact.state, 'completed');
      assert.throws(
        () => store.reconcile({ ...binding, promptDigest: 'b'.repeat(64) }, { formatVersion: 1, id: 'receipt-bad', binding: { ...binding, promptDigest: 'b'.repeat(64) }, state: 'completed', deliveryState: 'accepted-exact', createdAt: Date.now() }),
        /Receipt binding mismatch/,
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it('reloads valid multi-line stores and rejects oversized records before mutating memory', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-receipts-reload-'));
    try {
      const filePath = path.join(dir, 'receipts.jsonl');
      const s1 = new ReceiptStore({ filePath, maxReceiptBytes: 1024 });
      const b1 = { commandId: 'cmd-r1', promptDigest: 'a'.repeat(64), projectId: 'project-12345678901234567890', workspaceId: 'workspace-12345678901234567890', canonicalWorkspace: 'c:/workspace', hostInstanceId: 'host-1', hostEpoch: 1, attemptId: 'attempt-12345678901234567890', backendSessionRef: 'session-1' };
      s1.put(b1, 'completed', 'accepted-exact');

      const s2 = new ReceiptStore({ filePath, maxReceiptBytes: 1024 });
      assert.strictEqual(s2.getStats().receiptCount, 1);

      fs.appendFileSync(filePath, '\n' + JSON.stringify({ pad: 'x'.repeat(2048) }) + '\n', 'utf8');
      assert.throws(() => new ReceiptStore({ filePath, maxReceiptBytes: 1024 }), /byte persistence limit/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
