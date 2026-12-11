import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const esbuild = require('esbuild');

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CORE_PATH = path.join(REPO, 'scripts', 'lib', 'write-approval-core.cjs');
const CLI_PATH = path.join(REPO, 'scripts', 'antifan-approve-write.mjs');
const TS_FACADE_PATH = path.join(REPO, 'src', 'main', 'security', 'write-approval.ts');

const core = require(CORE_PATH);
const {
  APPROVAL_ID_RE,
  CLOCK_SKEW_MS,
  DEFAULT_TTL_MINUTES,
  MAX_TTL_MINUTES,
  WRITE_APPROVAL_SCHEMA,
  approvalsDirOf,
  approvalFilePathOf,
  capabilityMatches,
  consumeWriteApproval,
  findMatchingApproval,
  issueWriteApproval,
  listWriteApprovals,
  namesWriteApprovalStore,
  normalizePathPrefix,
  normalizeTargetHost,
  pendingApprovalPreview,
  resolveDataRoot,
  revokeWriteApproval,
} = core;

const TEMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-write-approval-test-'));
after(() => {
  fs.rmSync(TEMP_ROOT, { recursive: true, force: true });
});

function makeDataRoot(prefix) {
  return fs.mkdtempSync(path.join(TEMP_ROOT, `${prefix}-`));
}

function splitCliCommand(cmd) {
  const tokens = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];
    if (ch === '\\' && inQuotes && i + 1 < cmd.length && (cmd[i + 1] === '"' || cmd[i + 1] === '\\')) {
      current += cmd[i + 1];
      i += 1;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (/\s/.test(ch) && !inQuotes) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) tokens.push(current);
  return tokens;
}

function runCli(args, envOverrides = {}) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd: REPO,
    encoding: 'utf8',
    env: { ...process.env, ...envOverrides },
  });
}

describe('write-approval-core', () => {
  test('issue -> match -> consume works once and converts file to .used.json', () => {
    const dataRoot = makeDataRoot('one-use');
    const now = 1_796_280_000_000;

    const issued = issueWriteApproval(
      {
        projectId: 'proj_sartor',
        shopId: 'haravan:sartor.myharavan.com',
        environment: 'production',
        actorId: 'antifan_session_id:worker-1',
        capability: 'anti.agent.cursor.click',
        targetHost: 'https://Sartor.MyHaravan.com/admin/themes',
        targetPathPrefix: '/admin',
        themeId: 100123456,
        reason: 'Cap nhat banner thang 12',
        issuedBy: 'cli',
      },
      { dataRoot, now },
    );

    assert.equal(issued.schema, WRITE_APPROVAL_SCHEMA);
    assert.match(issued.approvalId, APPROVAL_ID_RE);
    assert.equal(issued.expiresAt - issued.issuedAt, DEFAULT_TTL_MINUTES * 60_000);
    assert.equal(issued.maxUses, 1);
    assert.equal(issued.usedCount, 0);
    assert.equal(issued.targetHost, 'sartor.myharavan.com');
    assert.equal(issued.targetPathPrefix, '/admin');
    assert.equal(issued.themeId, '100123456');

    const activeFile = approvalFilePathOf({ dataRoot }, issued.approvalId);
    assert.ok(fs.existsSync(activeFile), 'active approval json must exist under dataRoot/runtime/write-approvals');

    const baseReq = {
      projectId: 'proj_sartor',
      shopId: 'haravan:sartor.myharavan.com',
      environment: 'production',
      actorId: 'antifan_session_id:worker-1',
      capability: 'anti.agent.cursor.click',
      targetUrl: 'https://sartor.myharavan.com/admin/themes/100123456',
      themeId: '100123456',
    };

    const match1 = findMatchingApproval(baseReq, now + 5_000, { dataRoot });
    assert.equal(match1.matched, true);
    assert.equal(match1.record?.approvalId, issued.approvalId);

    const consumed1 = consumeWriteApproval(baseReq, now + 10_000, { dataRoot });
    assert.equal(consumed1.consumed, true);
    assert.equal(consumed1.status, 'consumed');
    assert.equal(consumed1.approvalId, issued.approvalId);
    assert.equal(consumed1.remainingUses, 0);
    assert.equal(fs.existsSync(activeFile), false, 'active file must be renamed away');
    assert.ok(consumed1.usedPath && fs.existsSync(consumed1.usedPath), '.used.json must exist');
    assert.equal(consumed1.record?.usedCount, 1);

    const match2 = findMatchingApproval(baseReq, now + 15_000, { dataRoot });
    assert.equal(match2.matched, false);
    assert.equal(match2.miss, 'used');
    assert.equal(match2.nearestApprovalId, issued.approvalId);

    const consumed2 = consumeWriteApproval(baseReq, now + 20_000, { dataRoot });
    assert.equal(consumed2.consumed, false);
    assert.equal(consumed2.miss, 'used');
  });

  test('expired approval never matches and cannot be consumed', () => {
    const dataRoot = makeDataRoot('expired');
    const now = 1_796_280_000_000;
    const issued = issueWriteApproval(
      {
        projectId: 'proj_a',
        shopId: 'haravan:shop-a.myharavan.com',
        minutes: 10,
      },
      { dataRoot, now },
    );

    // Exactly at expiry
    const atExpiry = findMatchingApproval(
      { projectId: 'proj_a', shopId: 'haravan:shop-a.myharavan.com' },
      issued.expiresAt,
      { dataRoot },
    );
    assert.equal(atExpiry.matched, false);
    assert.equal(atExpiry.miss, 'expired');

    const consumeAtExpiry = consumeWriteApproval(
      { projectId: 'proj_a', shopId: 'haravan:shop-a.myharavan.com' },
      issued.expiresAt + 1_000,
      { dataRoot },
    );
    assert.equal(consumeAtExpiry.consumed, false);
    assert.equal(consumeAtExpiry.miss, 'expired');

    // Too far in the future beyond clock skew
    const beforeIssue = findMatchingApproval(
      { projectId: 'proj_a', shopId: 'haravan:shop-a.myharavan.com' },
      now - CLOCK_SKEW_MS - 1,
      { dataRoot },
    );
    assert.equal(beforeIssue.matched, false);
    assert.equal(beforeIssue.miss, 'expired');
    assert.ok(fs.existsSync(approvalFilePathOf({ dataRoot }, issued.approvalId)));
  });

  test('mismatched projectId, shopId, host, pathPrefix, capability, themeId, sheetId, environment do not match', () => {
    const dataRoot = makeDataRoot('mismatch');
    const now = 1_796_280_000_000;

    issueWriteApproval(
      {
        projectId: 'proj_sartor',
        shopId: 'haravan:sartor.myharavan.com',
        environment: 'production',
        capability: 'sheet-write',
        targetHost: 'docs.google.com',
        targetPathPrefix: '/spreadsheets/d/sheet-123',
        themeId: '100123456',
        sheetId: 'sheet-123',
      },
      { dataRoot, now },
    );

    const validReq = {
      projectId: 'proj_sartor',
      shopId: 'haravan:sartor.myharavan.com',
      environment: 'production',
      capability: 'anti.sheet.write_cell',
      targetUrl: 'https://docs.google.com/spreadsheets/d/sheet-123/edit#gid=0',
      themeId: '100123456',
      sheetId: 'sheet-123',
    };
    assert.equal(findMatchingApproval(validReq, now + 1000, { dataRoot }).matched, true);

    const cases = [
      [{ ...validReq, projectId: 'proj_other' }, 'other-project'],
      [{ ...validReq, shopId: 'haravan:other.myharavan.com' }, 'other-shop'],
      [{ ...validReq, environment: 'staging' }, 'other-environment'],
      [{ ...validReq, targetUrl: 'https://evil.example.com/spreadsheets/d/sheet-123/edit' }, 'other-host'],
      [{ ...validReq, targetUrl: 'https://docs.google.com/spreadsheets/d/sheet-1234/edit' }, 'other-path'],
      [{ ...validReq, themeId: '999999999' }, 'other-theme'],
      [{ ...validReq, sheetId: 'sheet-other' }, 'other-sheet'],
      [{ ...validReq, capability: 'anti.agent.cursor.click' }, 'other-capability'],
    ];

    for (const [req, expectedMiss] of cases) {
      const res = findMatchingApproval(req, now + 1000, { dataRoot });
      assert.equal(res.matched, false, `expected mismatch ${expectedMiss}`);
      assert.equal(res.miss, expectedMiss);
    }
  });

  test('empty actorId matches any actor while explicit actorId enforces strict actor binding', () => {
    const dataRoot = makeDataRoot('actor');
    const now = 1_796_280_000_000;

    const wildcardActor = issueWriteApproval(
      {
        projectId: 'proj_1',
        shopId: 'haravan:s1.myharavan.com',
        capability: 'anti.agent.*',
      },
      { dataRoot, now },
    );
    assert.equal(wildcardActor.actorId, null);

    assert.equal(
      findMatchingApproval(
        { projectId: 'proj_1', shopId: 'haravan:s1.myharavan.com', capability: 'anti.agent.cursor.click', actorId: 'antifan_session_id:a' },
        now + 100,
        { dataRoot },
      ).matched,
      true,
    );
    assert.equal(
      findMatchingApproval(
        { projectId: 'proj_1', shopId: 'haravan:s1.myharavan.com', capability: 'anti.agent.cursor.type', actorId: 'antifan_session_id:b' },
        now + 100,
        { dataRoot },
      ).matched,
      true,
    );
    assert.equal(
      findMatchingApproval(
        { projectId: 'proj_1', shopId: 'haravan:s1.myharavan.com', capability: 'anti.agent.drag' },
        now + 100,
        { dataRoot },
      ).matched,
      true,
    );

    // Now test strict actor matching in a clean root
    const strictRoot = makeDataRoot('actor-strict');
    issueWriteApproval(
      {
        projectId: 'proj_1',
        shopId: 'haravan:s1.myharavan.com',
        actorId: 'antifan_session_id:only-me',
      },
      { dataRoot: strictRoot, now },
    );

    const wrongActor = findMatchingApproval(
      { projectId: 'proj_1', shopId: 'haravan:s1.myharavan.com', actorId: 'antifan_session_id:intruder' },
      now + 100,
      { dataRoot: strictRoot },
    );
    assert.equal(wrongActor.matched, false);
    assert.equal(wrongActor.miss, 'other-actor');

    const missingActor = findMatchingApproval(
      { projectId: 'proj_1', shopId: 'haravan:s1.myharavan.com' },
      now + 100,
      { dataRoot: strictRoot },
    );
    assert.equal(missingActor.matched, false);
    assert.equal(missingActor.miss, 'other-actor');

    const rightActor = findMatchingApproval(
      { projectId: 'proj_1', shopId: 'haravan:s1.myharavan.com', actorId: 'antifan_session_id:only-me' },
      now + 100,
      { dataRoot: strictRoot },
    );
    assert.equal(rightActor.matched, true);
  });

  test('revokeWriteApproval transitions active token to .revoked.json and blocks reuse', () => {
    const dataRoot = makeDataRoot('revoke');
    const now = 1_796_280_000_000;
    const issued = issueWriteApproval(
      { projectId: 'proj_r', shopId: 'sapo:r.mysapo.net', issuedBy: 'ui' },
      { dataRoot, now },
    );

    const rev1 = revokeWriteApproval(issued.approvalId, { dataRoot, now: now + 5000, reason: 'Owner cancelled' });
    assert.equal(rev1.revoked, true);
    assert.equal(rev1.status, 'revoked');
    assert.ok(rev1.revokedPath && fs.existsSync(rev1.revokedPath));
    assert.equal(fs.existsSync(approvalFilePathOf({ dataRoot }, issued.approvalId)), false);

    const matchAfter = findMatchingApproval(
      { projectId: 'proj_r', shopId: 'sapo:r.mysapo.net' },
      now + 6000,
      { dataRoot },
    );
    assert.equal(matchAfter.matched, false);
    assert.equal(matchAfter.miss, 'revoked');

    const rev2 = revokeWriteApproval(issued.approvalId, { dataRoot });
    assert.equal(rev2.revoked, false);
    assert.equal(rev2.status, 'already-revoked');

    const notFound = revokeWriteApproval('appr_20261203070000_deadbeef1234', { dataRoot });
    assert.equal(notFound.revoked, false);
    assert.equal(notFound.status, 'not-found');

    const invalid = revokeWriteApproval('../escape', { dataRoot });
    assert.equal(invalid.revoked, false);
    assert.equal(invalid.status, 'invalid-id');
  });

  test('concurrent consume across 2 separate Node processes succeeds for exactly 1 process', async () => {
    // A rename race between two processes lets both win on Windows only some of the time, so a
    // single round can pass by luck: run several.
    for (let round = 0; round < 5; round += 1) {
      const dataRoot = makeDataRoot(`race-one-use-${round}`);
      const issued = issueWriteApproval(
        {
          projectId: 'proj_race',
          shopId: 'haravan:race.myharavan.com',
          capability: 'anti.agent.cursor.click',
        },
        { dataRoot, now: Date.now() },
      );

      const startAt = Date.now() + 300;
      const workerCode = `
        const core = require(${JSON.stringify(CORE_PATH)});
        const startAt = ${startAt};
        while (Date.now() < startAt) {}
        const res = core.consumeWriteApproval(
          { projectId: 'proj_race', shopId: 'haravan:race.myharavan.com', capability: 'anti.agent.cursor.click' },
          Date.now(),
          { dataRoot: ${JSON.stringify(dataRoot)} }
        );
        process.stdout.write(JSON.stringify({ consumed: res.consumed, miss: res.miss, approvalId: res.approvalId }));
      `;

      const spawnWorker = () =>
        new Promise((resolve, reject) => {
          const child = spawn(process.execPath, ['-e', workerCode], {
            cwd: REPO,
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          let stdout = '';
          let stderr = '';
          child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
          child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
          child.on('error', reject);
          child.on('exit', (code) => {
            if (code !== 0) reject(new Error(`Worker exited ${code}: ${stderr}`));
            else resolve(JSON.parse(stdout));
          });
        });

      const results = await Promise.all([spawnWorker(), spawnWorker()]);
      const winners = results.filter((r) => r.consumed === true);
      const losers = results.filter((r) => r.consumed === false);

      assert.equal(winners.length, 1, `round ${round}: expected exactly 1 winner, got ${JSON.stringify(results)}`);
      assert.equal(losers.length, 1);
      assert.equal(winners[0].approvalId, issued.approvalId);
      assert.ok(['raced', 'used', 'no-approval'].includes(losers[0].miss));

      const dirFiles = fs.readdirSync(approvalsDirOf({ dataRoot })).sort();
      assert.deepEqual(dirFiles, [`${issued.approvalId}.used.json`]);
    }
  });

  test('multi-use token tracks remainingUses and never over-consumes under concurrent workers', async () => {
    const dataRoot = makeDataRoot('multi-use');
    const now = Date.now();
    const issued = issueWriteApproval(
      {
        projectId: 'proj_multi',
        shopId: 'haravan:multi.myharavan.com',
        maxUses: 2,
      },
      { dataRoot, now },
    );

    const req = { projectId: 'proj_multi', shopId: 'haravan:multi.myharavan.com' };
    const c1 = consumeWriteApproval(req, now + 100, { dataRoot });
    assert.equal(c1.consumed, true);
    assert.equal(c1.remainingUses, 1);
    assert.equal(c1.usedPath, null);

    const c2 = consumeWriteApproval(req, now + 200, { dataRoot });
    assert.equal(c2.consumed, true);
    assert.equal(c2.remainingUses, 0);
    assert.ok(c2.usedPath && fs.existsSync(c2.usedPath));

    const c3 = consumeWriteApproval(req, now + 300, { dataRoot });
    assert.equal(c3.consumed, false);
    assert.equal(c3.miss, 'used');

    // Concurrent check on another maxUses=2 token across 4 processes
    const raceRoot = makeDataRoot('multi-race');
    const raceIssued = issueWriteApproval(
      { projectId: 'proj_mr', shopId: 'haravan:mr.myharavan.com', maxUses: 2 },
      { dataRoot: raceRoot, now },
    );
    const startAt = Date.now() + 300;
    const workerCode = `
      const core = require(${JSON.stringify(CORE_PATH)});
      while (Date.now() < ${startAt}) {}
      const res = core.consumeWriteApproval(
        { projectId: 'proj_mr', shopId: 'haravan:mr.myharavan.com' },
        Date.now(),
        { dataRoot: ${JSON.stringify(raceRoot)} }
      );
      process.stdout.write(JSON.stringify({ consumed: res.consumed }));
    `;
    const runOne = () =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['-e', workerCode], { cwd: REPO, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (d) => { stdout += d.toString(); });
        child.stderr.on('data', (d) => { stderr += d.toString(); });
        child.on('error', reject);
        child.on('exit', (code) => {
          if (code !== 0) reject(new Error(stderr));
          else resolve(JSON.parse(stdout));
        });
      });

    const raceResults = await Promise.all([runOne(), runOne(), runOne(), runOne()]);
    const winCount = raceResults.filter((r) => r.consumed).length;
    // Consumers wait for each other's lock, so a 2-use token is spent exactly twice: never more,
    // and never fewer because a waiting process gave up while uses remained.
    assert.equal(winCount, 2, `got ${winCount} winners (${raceIssued.approvalId})`);
  });

  test('listWriteApprovals filters active vs all and by projectId/shopId', () => {
    const dataRoot = makeDataRoot('list');
    const now = 1_796_280_000_000;
    const active = issueWriteApproval({ projectId: 'p1', shopId: 's1', minutes: 15 }, { dataRoot, now });
    const expired = issueWriteApproval({ projectId: 'p1', shopId: 's1', minutes: 1 }, { dataRoot, now: now - 120_000 });
    const used = issueWriteApproval({ projectId: 'p2', shopId: 's2', minutes: 15 }, { dataRoot, now });
    consumeWriteApproval({ projectId: 'p2', shopId: 's2' }, now + 1000, { dataRoot });
    const revoked = issueWriteApproval({ projectId: 'p1', shopId: 's1', minutes: 15 }, { dataRoot, now });
    revokeWriteApproval(revoked.approvalId, { dataRoot, now: now + 500 });

    const onlyActive = listWriteApprovals({ dataRoot, now: now + 1000 });
    assert.deepEqual(onlyActive.map((x) => x.approvalId), [active.approvalId]);
    assert.equal(onlyActive[0].status, 'active');

    const p1All = listWriteApprovals({ dataRoot, now: now + 1000, projectId: 'p1', includeAll: true });
    assert.equal(p1All.length, 3);
    assert.deepEqual(
      new Set(p1All.map((x) => `${x.approvalId}:${x.status}`)),
      new Set([`${active.approvalId}:active`, `${expired.approvalId}:expired`, `${revoked.approvalId}:revoked`]),
    );

    const all = listWriteApprovals({ dataRoot, now: now + 1000, includeAll: true });
    assert.equal(all.length, 4);
    assert.ok(all.some((x) => x.approvalId === used.approvalId && x.status === 'used'));
  });

  test('pendingApprovalPreview builds valid uiPayload and round-trip executable CLI command', () => {
    const dataRoot = makeDataRoot('preview-rt');
    const request = {
      projectId: 'proj_sartor',
      shopId: 'haravan:sartor.myharavan.com',
      environment: 'production',
      actorId: 'antifan_session_id:w7',
      capability: 'anti.agent.cursor.click',
      targetUrl: 'https://Sartor.MyHaravan.com/admin/themes/100123456',
      themeId: '100123456',
      reason: 'Approve banner save',
    };

    const preview = pendingApprovalPreview(request);
    assert.equal(preview.code, 'PROD_WRITE_CONFIRMATION_REQUIRED');
    assert.match(preview.summary, /proj_sartor/);
    assert.equal(preview.scope.targetHost, 'sartor.myharavan.com');
    assert.equal(preview.uiPayload.title, 'Duyệt thao tác ghi Production');
    assert.ok(preview.cliCommand.startsWith('node scripts/antifan-approve-write.mjs issue '));

    const tokens = splitCliCommand(preview.cliCommand);
    // Strip leading `node scripts/antifan-approve-write.mjs`
    const cliArgs = [...tokens.slice(2), '--data-root', dataRoot, '--json'];
    const cliRes = runCli(cliArgs);
    assert.equal(cliRes.status, 0, cliRes.stderr);
    const issued = JSON.parse(cliRes.stdout);
    assert.equal(issued.ok, true);

    const consumed = consumeWriteApproval(
      {
        ...request,
        targetPath: '/admin/themes/100123456',
      },
      Date.now(),
      { dataRoot },
    );
    assert.equal(consumed.consumed, true);
    assert.equal(consumed.approvalId, issued.approvalId);
  });

  test('CLI scripts/antifan-approve-write.mjs issue, list, revoke with --data-root and ANTIFAN_DATA_ROOT', () => {
    const dataRootFlag = makeDataRoot('cli-flag');
    const issueRun = runCli([
      'issue',
      '--project', 'proj_cli',
      '--shop', 'haravan:cli.myharavan.com',
      '--capability', 'anti.sheet.write_cell',
      '--sheet', 'sheet-999',
      '--minutes', '15',
      '--data-root', dataRootFlag,
    ]);
    assert.equal(issueRun.status, 0, issueRun.stderr);
    assert.match(issueRun.stdout, /Issued approvalId:\s+appr_/);
    assert.match(issueRun.stdout, /Expires:/);

    const idMatch = issueRun.stdout.match(/(appr_[A-Za-z0-9_-]+)/);
    assert.ok(idMatch);
    const approvalId = idMatch[1];

    // List via ANTIFAN_DATA_ROOT env var instead of --data-root
    const listRun = runCli(['list', '--json'], { ANTIFAN_DATA_ROOT: dataRootFlag });
    assert.equal(listRun.status, 0, listRun.stderr);
    const listJson = JSON.parse(listRun.stdout);
    assert.equal(listJson.ok, true);
    assert.equal(listJson.count, 1);
    assert.equal(listJson.items[0].approvalId, approvalId);

    const revokeRun = runCli(['revoke', approvalId, '--reason', 'Done testing', '--data-root', dataRootFlag]);
    assert.equal(revokeRun.status, 0, revokeRun.stderr);
    assert.match(revokeRun.stdout, /Revoked appr_/);

    const revokeAgain = runCli(['revoke', approvalId, '--data-root', dataRootFlag]);
    assert.equal(revokeAgain.status, 1);
    assert.match(revokeAgain.stderr, /already-revoked/);

    const missingProject = runCli(['issue', '--shop', 's1', '--data-root', dataRootFlag]);
    assert.equal(missingProject.status, 2);

    const tooLongTtl = runCli([
      'issue',
      '--project', 'p1',
      '--shop', 's1',
      '--minutes', String(MAX_TTL_MINUTES + 1),
      '--data-root', dataRootFlag,
    ]);
    assert.equal(tooLongTtl.status, 2);
  });

  test('helper edge cases: corrupt files ignored, resolveDataRoot isolated, capabilityMatches, namesWriteApprovalStore', () => {
    const dataRoot = makeDataRoot('edge');
    const dir = approvalsDirOf({ dataRoot });
    fs.mkdirSync(dir, { recursive: true });
    // Corrupt JSON, mismatched filename ID, excessive TTL
    fs.writeFileSync(path.join(dir, 'appr_corrupt01.json'), '{bad json');
    fs.writeFileSync(
      path.join(dir, 'appr_mismatch_name.json'),
      JSON.stringify({
        schema: WRITE_APPROVAL_SCHEMA,
        approvalId: 'appr_other_name',
        projectId: 'p',
        shopId: 's',
        capabilities: [],
        issuedAt: 1000,
        expiresAt: 2000,
        maxUses: 1,
        usedCount: 0,
        issuedBy: 'cli',
      }),
    );
    fs.writeFileSync(
      path.join(dir, 'appr_oversized_ttl.json'),
      JSON.stringify({
        schema: WRITE_APPROVAL_SCHEMA,
        approvalId: 'appr_oversized_ttl',
        projectId: 'p',
        shopId: 's',
        capabilities: [],
        issuedAt: 1000,
        expiresAt: 1000 + 24 * 60 * 60_000,
        maxUses: 1,
        usedCount: 0,
        issuedBy: 'cli',
      }),
    );

    assert.deepEqual(listWriteApprovals({ dataRoot, includeAll: true }), []);
    assert.equal(findMatchingApproval({ projectId: 'p', shopId: 's' }, 1500, { dataRoot }).matched, false);

    assert.equal(resolveDataRoot({ env: { ANTIFAN_DATA_ROOT: dataRoot } }), path.resolve(dataRoot));
    assert.throws(() => resolveDataRoot({ dataRoot: 'C:\\tmp\\CON\\bad' }), /reserved Windows device name/);

    assert.equal(normalizeTargetHost('https://Shop.Example.com:8443/admin'), 'shop.example.com:8443');
    assert.equal(normalizePathPrefix('/admin/themes/'), '/admin/themes');
    assert.equal(capabilityMatches('browser-eval', 'anti.browser.evaluate'), true);
    assert.equal(capabilityMatches('browser-eval', 'anti.agent.cursor.click'), false);

    assert.equal(namesWriteApprovalStore('cat E:/Work/.antifan-data/runtime/write-approvals/a.json'), true);
    assert.equal(namesWriteApprovalStore('node scripts/"antifan-approve-write".mjs issue'), true);
    assert.equal(namesWriteApprovalStore('git status'), false);
  });

  test('TypeScript facade src/main/security/write-approval.ts resolves core and preserves full parity', () => {
    const tsSource = fs.readFileSync(TS_FACADE_PATH, 'utf8');
    const transformed = esbuild.transformSync(tsSource, { loader: 'ts', format: 'cjs' });
    const facadeModule = { exports: {} };
    const facadeDir = path.dirname(TS_FACADE_PATH);
    const facadeRequire = createRequire(TS_FACADE_PATH);
    const runner = new Function('exports', 'require', 'module', '__filename', '__dirname', transformed.code);
    runner(facadeModule.exports, facadeRequire, facadeModule, TS_FACADE_PATH, facadeDir);
    const tsFacade = facadeModule.exports;

    const dataRoot = makeDataRoot('ts-facade');
    const now = 1_796_280_000_000;
    const rec = tsFacade.issueWriteApproval(
      { projectId: 'proj_ts', shopId: 'haravan:ts.myharavan.com', capability: 'sheet-write', sheetId: 'sh-1' },
      { dataRoot, now },
    );
    assert.equal(tsFacade.WRITE_APPROVAL_SCHEMA, WRITE_APPROVAL_SCHEMA);
    const hit = tsFacade.findMatchingApproval(
      { projectId: 'proj_ts', shopId: 'haravan:ts.myharavan.com', capability: 'anti.sheet.write_range', sheetId: 'sh-1' },
      now + 500,
      { dataRoot },
    );
    assert.equal(hit.matched, true);
    assert.equal(hit.record?.approvalId, rec.approvalId);

    const spent = tsFacade.consumeWriteApproval(
      { projectId: 'proj_ts', shopId: 'haravan:ts.myharavan.com', capability: 'anti.sheet.write_range', sheetId: 'sh-1' },
      now + 1000,
      { dataRoot },
    );
    assert.equal(spent.consumed, true);
    assert.equal(spent.remainingUses, 0);
  });
});
