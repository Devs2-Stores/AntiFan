import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, describe, it } from 'node:test';
import {
  APPROVAL_ID_RE,
  DEFAULT_TTL_MS,
  WRITE_APPROVAL_SCHEMA,
  approvalFilePathOf,
  consumeWriteApproval,
  findMatchingApproval,
  issueWriteApproval,
  listWriteApprovals,
  pendingApprovalPreview,
  revokeWriteApproval,
} from '../../src/main/security/write-approval';

const TEMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-main-write-approval-'));

after(() => {
  fs.rmSync(TEMP_ROOT, { recursive: true, force: true });
});

describe('Main Security WriteApproval', () => {
  it('issues, matches, consumes once, lists, revokes, and previews safely', () => {
    const dataRoot = fs.mkdtempSync(path.join(TEMP_ROOT, 'case-'));
    const now = 1_796_280_000_000;

    const record = issueWriteApproval(
      {
        projectId: 'proj_main',
        shopId: 'haravan:main.myharavan.com',
        capability: 'browser-write',
        targetHost: 'main.myharavan.com',
        targetPathPrefix: '/admin',
        issuedBy: 'ui',
      },
      { dataRoot, now },
    );

    assert.equal(record.schema, WRITE_APPROVAL_SCHEMA);
    assert.match(record.approvalId, APPROVAL_ID_RE);
    assert.equal(record.expiresAt - record.issuedAt, DEFAULT_TTL_MS);
    assert.ok(fs.existsSync(approvalFilePathOf({ dataRoot }, record.approvalId)));

    const req = {
      projectId: 'proj_main',
      shopId: 'haravan:main.myharavan.com',
      capability: 'anti.agent.cursor.click',
      targetUrl: 'https://main.myharavan.com/admin/products',
      actorId: 'antifan_session_id:any',
    };

    const match = findMatchingApproval(req, now + 1000, { dataRoot });
    assert.equal(match.matched, true);
    assert.equal(match.record?.approvalId, record.approvalId);

    const consumed = consumeWriteApproval(req, now + 2000, { dataRoot });
    assert.equal(consumed.consumed, true);
    assert.equal(consumed.remainingUses, 0);

    const second = consumeWriteApproval(req, now + 3000, { dataRoot });
    assert.equal(second.consumed, false);
    assert.equal(second.miss, 'used');

    const secondIssued = issueWriteApproval(
      { projectId: 'proj_main', shopId: 'haravan:main.myharavan.com' },
      { dataRoot, now: now + 4000 },
    );
    assert.equal(listWriteApprovals({ dataRoot, now: now + 5000 }).length, 1);

    const revoked = revokeWriteApproval(secondIssued.approvalId, { dataRoot, now: now + 6000 });
    assert.equal(revoked.revoked, true);
    assert.equal(listWriteApprovals({ dataRoot, now: now + 7000 }).length, 0);
    assert.equal(listWriteApprovals({ dataRoot, now: now + 7000, includeAll: true }).length, 2);

    const preview = pendingApprovalPreview(req);
    assert.equal(preview.code, 'PROD_WRITE_CONFIRMATION_REQUIRED');
    assert.ok(preview.cliCommand.includes('--project proj_main'));
  });
});
