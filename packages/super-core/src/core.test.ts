// Core acceptance tests: restart, idempotency, platform isolation, abstention,
// learning lifecycle, rollback, revocation. Uses a fixture reports dir.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { openCore, type Core, CORE_NAMESPACES, AUTHORITY_VALUES, assertAuthority, assertConfidence } from './index.js';
import { MAX_RETRIEVAL_TERMS, buildFtsTerms, contentCoverage, ftsExpression } from './terms.js';
import { SCHEMA_VERSION, NAMESPACE_BACKFILL_SQL } from './schema.js';
import { defaultRedactionConfig, isExcludedProject, redactSecrets, sanitizeJson, stripPrivate } from './privacy.js';

function fixtureReports() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'core-fixture-'));
  const units = path.join(dir, 'units', 'u-test');
  fs.mkdirSync(units, { recursive: true });
  fs.writeFileSync(path.join(dir, 'project-register.json'), JSON.stringify({
    runId: 'test', units: [
      { unitId: 'u-test', rootId: 'work-root', relPath: 'apps\\demo', kind: 'package', disposition: 'ELIGIBLE', parentId: null, markers: ['manifest:package.json'] },
      { unitId: 'u-other', rootId: 'work-root', relPath: 'apps\\other', kind: 'package', disposition: 'ELIGIBLE', parentId: null, markers: [] },
    ],
  }));
  fs.writeFileSync(path.join(dir, 'skills-register.json'), JSON.stringify({ skills: [
    { skillId: 'sk-1', name: 'my-skill', namespace: 'my-skill', rootId: 'skills-claude', location: 'my-skill', akDisposition: 'ELIGIBLE', analysisState: 'PENDING', unitId: 'u-test' },
    { skillId: 'sk-2', name: 'ak-cook', namespace: 'ak-cook', rootId: 'skills-agents', location: 'ak-cook', akDisposition: 'EXCLUDED_AK_SKILL', analysisState: 'EXCLUDED', unitId: null },
  ] }));
  fs.writeFileSync(path.join(dir, 'lineage.jsonl'), JSON.stringify({ id: 'ln-1', kind: 'same-package-name', name: 'demo', units: [{ unitId: 'u-test' }], evidence: 'name equality', strength: 'candidate' }) + '\n');
  fs.writeFileSync(path.join(dir, 'conflicts.jsonl'), JSON.stringify({ id: 'cf-1', kind: 'version-divergence', subject: 'demo', positions: [{ version: '1.0' }, { version: '2.0' }], state: 'UNRESOLVED', note: 'test' }) + '\n');
  fs.writeFileSync(path.join(units, 'content-ledger.jsonl'), [
    JSON.stringify({ entryId: 'e1', relPath: 'apps\\demo\\package.json', path: 'E:\\Work\\apps\\demo\\package.json', size: 100, mtime: '2026-01-01T00:00:00Z', sha256: 'abc', disposition: 'ANALYZED_WITH_CLAIMS', observedAt: '2026-01-01T00:00:00Z' }),
    JSON.stringify({ entryId: 'e2', relPath: 'apps\\demo\\secret.env', path: 'E:\\Work\\apps\\demo\\secret.env', size: 10, mtime: '2026-01-01T00:00:00Z', sha256: 'def', disposition: 'ANALYZED_WITH_CLAIMS', observedAt: '2026-01-01T00:00:00Z' }),
  ].join('\n') + '\n');
  fs.writeFileSync(path.join(units, 'claims.jsonl'), [
    JSON.stringify({ claimId: 'c1', unitId: 'u-test', statement: 'package.json declares name=demo version=1.0.0', kind: 'MANIFEST', status: 'OBSERVED', extractorVersion: 't', context: { platform: 'haravan' }, evidenceRefs: [{ entryId: 'e1', revision: 'abc', path: 'apps\\demo\\package.json', anchor: 'root fields' }] }),
    JSON.stringify({ claimId: 'c2', unitId: 'u-test', statement: 'theme uses settings.html for config', kind: 'THEME', status: 'OBSERVED', extractorVersion: 't', context: { platform: 'haravan' }, evidenceRefs: [{ entryId: 'e1', revision: 'abc', path: 'apps\\demo\\package.json', anchor: 'settings' }] }),
    JSON.stringify({ claimId: 'c3', unitId: 'u-test', statement: 'secret credential value', kind: 'SECRET', status: 'OBSERVED', extractorVersion: 't', context: { platform: 'haravan' }, evidenceRefs: [{ entryId: 'e2', revision: 'def', path: 'apps\\demo\\secret.env', anchor: 'value' }] }),
  ].join('\n') + '\n');
  return dir;
}

// Multi-platform fixture: haravan + sapo + untagged claims sharing the terms
// "settings schema", per-platform conflicts resolvable via positions->skills,
// and a stale-only platform (shopify) for gap classification.
function fixturePlatforms() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'core-plat-'));
  for (const uid of ['u-har', 'u-sapo', 'u-gen', 'u-old']) {
    fs.mkdirSync(path.join(dir, 'units', uid), { recursive: true });
  }
  fs.writeFileSync(path.join(dir, 'project-register.json'), JSON.stringify({
    runId: 't', units: [
      { unitId: 'u-har', rootId: 'work-root', relPath: 'themes\\har', kind: 'package', disposition: 'ELIGIBLE', parentId: null, markers: ['theme-project'] },
      { unitId: 'u-sapo', rootId: 'work-root', relPath: 'themes\\sapo', kind: 'package', disposition: 'ELIGIBLE', parentId: null, markers: ['theme-project'] },
      { unitId: 'u-gen', rootId: 'work-root', relPath: 'docs\\gen', kind: 'package', disposition: 'ELIGIBLE', parentId: null, markers: [] },
      { unitId: 'u-old', rootId: 'work-root', relPath: 'themes\\old', kind: 'package', disposition: 'ELIGIBLE', parentId: null, markers: ['theme-project'] },
    ],
  }));
  fs.writeFileSync(path.join(dir, 'skills-register.json'), JSON.stringify({ skills: [
    { skillId: 'sk-har', name: 'haravan-theme', namespace: 'haravan-theme', rootId: 'work-root', location: 'haravan-theme', akDisposition: 'ELIGIBLE', analysisState: 'DONE', unitId: 'u-har' },
    { skillId: 'sk-sapo', name: 'sapo-theme', namespace: 'sapo-theme', rootId: 'work-root', location: 'sapo-theme', akDisposition: 'ELIGIBLE', analysisState: 'DONE', unitId: 'u-sapo' },
  ] }));
  fs.writeFileSync(path.join(dir, 'conflicts.jsonl'), [
    JSON.stringify({ id: 'cf-har', kind: 'version-divergence', subject: 'haravan settings schema', positions: [{ skillId: 'sk-har' }], state: 'UNRESOLVED', note: 'haravan conflict' }),
    JSON.stringify({ id: 'cf-sapo', kind: 'version-divergence', subject: 'sapo widget', positions: [{ skillId: 'sk-sapo' }], state: 'UNRESOLVED', note: 'sapo conflict' }),
    JSON.stringify({ id: 'cf-global', kind: 'version-divergence', subject: 'unscoped thing', positions: [], state: 'UNRESOLVED', note: 'global conflict' }),
  ].join('\n') + '\n');
  fs.writeFileSync(path.join(dir, 'decisions.jsonl'), [
    JSON.stringify({ decisionId: 'd-sapo', unitId: 'u-sapo', statement: 'sapo settings schema decision', platform: 'sapo' }),
    JSON.stringify({ decisionId: 'd-har', unitId: 'u-har', statement: 'haravan settings schema decision' }),
  ].join('\n') + '\n');
  const ledger = (uid: string) => fs.writeFileSync(path.join(dir, 'units', uid, 'content-ledger.jsonl'),
    JSON.stringify({ entryId: `e-${uid}`, relPath: `x\\${uid}.json`, path: `E:\\x\\${uid}.json`, size: 1, mtime: '2026-01-01T00:00:00Z', sha256: 'h', disposition: 'ANALYZED_WITH_CLAIMS', observedAt: '2026-01-01T00:00:00Z' }) + '\n');
  for (const uid of ['u-har', 'u-sapo', 'u-gen', 'u-old']) ledger(uid);
  const claim = (cid: string, platform: string | null, stmt: string, createdAt?: string) =>
    JSON.stringify({
      claimId: cid, statement: stmt, kind: 'RULE', status: 'OBSERVED', extractorVersion: 't',
      context: platform ? { platform } : {}, createdAt,
      evidenceRefs: [{ entryId: `e-UNIT`, revision: 'r1', path: 'p', anchor: 'a' }],
    });
  const writeClaims = (uid: string, rows: string[]) =>
    fs.writeFileSync(path.join(dir, 'units', uid, 'claims.jsonl'), rows.map((r) => r.replace('e-UNIT', `e-${uid}`)).join('\n') + '\n');
  writeClaims('u-har', [
    claim('c-har-1', 'haravan', 'haravan theme settings schema rule'),
    claim('c-har-2', 'haravan', 'haravan settings schema liquid rule'),
  ]);
  writeClaims('u-sapo', [
    claim('c-sapo-1', 'sapo', 'sapo theme settings schema rule'),
    claim('c-sapo-2', 'sapo', 'sapo settings schema card rule'),
  ]);
  writeClaims('u-gen', [claim('c-gen-1', null, 'generic settings schema note')]);
  writeClaims('u-old', [claim('c-old-1', 'shopify', 'shopify settings schema ancient rule', '2020-01-01T00:00:00Z')]);
  return dir;
}

test('import is idempotent and restart preserves records', () => {
  const dir = fixtureReports();
  const dbPath = path.join(dir, 'core.db');
  const core = openCore(dbPath);
  const s1 = core.importScout(dir);
  const s2 = core.importScout(dir);
  assert.equal(s2.claims, s1.claims, 're-import must not duplicate claims');
  core.close();
  const core2 = openCore(dbPath);
  const s3 = core2.stats();
  assert.equal(s3.claims, s1.claims, 'restart preserves claims');
  assert.equal(s3.artifacts, s1.artifacts, 'restart preserves artifacts');
  core2.close();
});

test('platform filter isolates wrong-platform claims', () => {
  const dir = fixtureReports();
  const core = openCore(path.join(dir, 'core.db'));
  core.importScout(dir);
  const haravan = core.query({ text: 'settings', platform: 'haravan' });
  assert.ok(haravan.length > 0, 'haravan query returns claims');
  const shopify = core.query({ text: 'settings', platform: 'shopify' });
  assert.equal(shopify.filter((c) => c.contextPlatform === 'haravan').length, 0, 'no haravan-only claims under shopify filter');
  core.close();
});

test('no-match query abstains (empty result, not fabricated)', () => {
  const dir = fixtureReports();
  const core = openCore(path.join(dir, 'core.db'));
  core.importScout(dir);
  const res = core.query({ text: 'zzz-nonexistent-term-qqq' });
  assert.equal(res.length, 0);
  core.close();
});

test('revocation removes claims from packs', () => {
  const dir = fixtureReports();
  const core = openCore(path.join(dir, 'core.db'));
  core.importScout(dir);
  const before = core.contextPack({ task: 'credential' });
  assert.ok(before.claims.some((c) => c.claimId === 'c3'), 'secret claim present before revocation');
  core.revoke({ path: 'apps\\demo\\secret.env' });
  const after = core.contextPack({ task: 'credential' });
  assert.equal(after.claims.filter((c) => c.claimId === 'c3').length, 0, 'revoked claim absent from pack');
  core.close();
});

test('learning lifecycle: outcome -> case -> candidate -> adjudication -> rollback', () => {
  const dir = fixtureReports();
  const core = openCore(path.join(dir, 'core.db'));
  core.importScout(dir);
  const rel = core.snapshot('pre-learning');
  const { caseId, candidateId, status } = core.ingestOutcome({ task: 'fix header', outcome: 'passed QA', verificationRef: 'rcpt-1', unitId: 'u-test' });
  assert.equal(status, 'PENDING');
  assert.ok(caseId && candidateId);
  // self-promotion must not happen: candidate stays PENDING until adjudicated
  const pending = core.query({ text: 'passed QA' });
  assert.equal(pending.length, 0, 'candidate not in claim space');
  core.adjudicate({ candidateId, decision: 'PROMOTE', authority: 'test-authority', rationale: 'acceptance store proof' });
  const stats = core.stats();
  assert.equal(stats.adjudications, 1);
  // rollback restores pre-learning state
  core.rollback(rel.releaseId);
  const after = core.stats();
  assert.equal(after.candidates, 0, 'rollback removes post-release candidates');
  core.close();
});

test('mergeCase folds a duplicate case: candidates, links and edges move, promoted claim keeps provenance', () => {
  const dir = fixtureReports();
  const core = openCore(path.join(dir, 'core.db'));
  const a = core.ingestOutcome({ task: 'job x', outcome: 'done', lesson: 'rule a', lessonKind: 'RULE', packIds: ['pack-a'] });
  const b = core.ingestOutcome({ task: 'job x', outcome: 'done', lesson: 'workaround b', lessonKind: 'WORKAROUND', packIds: ['pack-b'] });
  core.adjudicate({ candidateId: b.candidateId, decision: 'PROMOTE', authority: 'test-authority', rationale: 'merge test' });
  const r = core.mergeCase({ fromCaseId: a.caseId, intoCaseId: b.caseId });
  assert.equal(r.candidatesMoved, 1);
  const db = new DatabaseSync(path.join(dir, 'core.db'));
  assert.equal((db.prepare('SELECT count(*) n FROM cases WHERE caseId=?').get(a.caseId) as { n: number }).n, 0);
  const cands = db.prepare('SELECT candidateId, evidenceJson FROM candidates WHERE caseId=?').all(b.caseId) as { candidateId: string; evidenceJson: string }[];
  assert.deepEqual(cands.map((c) => c.candidateId).sort(), [a.candidateId, b.candidateId].sort());
  assert.ok(cands.every((c) => JSON.parse(c.evidenceJson).caseId === b.caseId));
  const packs = (db.prepare('SELECT packId FROM outcome_pack_links WHERE caseId=?').all(b.caseId) as { packId: string }[]).map((p) => p.packId).sort();
  assert.deepEqual(packs, ['pack-a', 'pack-b']);
  assert.equal((db.prepare("SELECT count(*) n FROM experience_nodes WHERE kind='TASK' AND refId=?").get(a.caseId) as { n: number }).n, 0);
  const task = (db.prepare("SELECT nodeId FROM experience_nodes WHERE kind='TASK' AND refId=?").get(b.caseId) as { nodeId: string }).nodeId;
  assert.equal((db.prepare("SELECT count(*) n FROM experience_edges WHERE fromNodeId=? AND kind='PRODUCED'").get(task) as { n: number }).n, 2);
  assert.equal(core.query({ text: 'workaround b' }).length, 1, 'promoted claim still queryable');
  assert.throws(() => core.mergeCase({ fromCaseId: a.caseId, intoCaseId: b.caseId }), /case not found/);
  db.close();
  core.close();
});

test('receipt binds evidence revisions', () => {
  const dir = fixtureReports();
  const core = openCore(path.join(dir, 'core.db'));
  core.importScout(dir);
  const pack = core.contextPack({ task: 'demo' });
  const r = core.receipt({ task: 'demo', packId: pack.packId, recommendation: 'use settings.html' });
  assert.ok(r.receiptId.startsWith('rcpt-'));
  assert.ok(Array.isArray(r.evidenceRevisions));
  core.close();
});

// ---- Phase 2: retrieval integrity -------------------------------------------

test('platform policy excludes untagged and wrong-platform claims; includeGlobal opts in', () => {
  const dir = fixturePlatforms();
  const core = openCore(path.join(dir, 'core.db'));
  core.importScout(dir);
  const sapo = core.query({ text: 'settings schema', platform: 'sapo' });
  // Positive control first: a broken search returning [] must FAIL here.
  assert.ok(sapo.length > 0, 'positive control: sapo query returns sapo claims');
  assert.ok(sapo.every((c) => c.contextPlatform === 'sapo'), 'no haravan/untagged claims under sapo filter');
  const withGlobal = core.query({ text: 'settings schema', platform: 'sapo', includeGlobal: true });
  assert.ok(withGlobal.some((c) => c.contextPlatform === 'sapo'), 'positive control: includeGlobal keeps sapo claims');
  assert.ok(withGlobal.some((c) => c.contextPlatform === null), 'includeGlobal admits untagged claims');
  assert.equal(withGlobal.filter((c) => c.contextPlatform === 'haravan').length, 0, 'includeGlobal still excludes wrong platform');
  core.close();
});

test('contextPack dedupes on (taskHash, platform, sessionId)', () => {
  const dir = fixturePlatforms();
  const core = openCore(path.join(dir, 'core.db'));
  core.importScout(dir);
  const p1 = core.contextPack({ task: 'settings schema', platform: 'sapo', sessionId: 's1' });
  assert.ok(p1.claims.length > 0, 'positive control: pack is non-empty');
  const packsAfterFirst = core.stats().packs;
  const p2 = core.contextPack({ task: 'settings schema', platform: 'sapo', sessionId: 's1' });
  assert.equal(p2.packId, p1.packId, 'same identity returns same packId');
  assert.equal(core.stats().packs, packsAfterFirst, 'repeat call adds no pack row');
  const p3 = core.contextPack({ task: 'settings schema', platform: 'sapo', sessionId: 's2' });
  assert.notEqual(p3.packId, p1.packId, 'different session produces a different pack');
  core.close();
});

test('abstain gate: <2 quality claims yields UNKNOWN + reasonCode; enough evidence does not abstain', () => {
  const dir = fixturePlatforms();
  const core = openCore(path.join(dir, 'core.db'));
  core.importScout(dir);
  // 'card' matches exactly one sapo claim -> below the quality floor.
  const thin = core.contextPackV2({ task: 'card', platform: 'sapo' });
  assert.ok(thin.claims.length > 0, 'positive control: the thin query still returns its claim');
  assert.equal(thin.confidence, 'UNKNOWN');
  assert.equal(thin.reasonCode, 'INSUFFICIENT_PLATFORM_EVIDENCE');
  assert.ok(thin.abstained);
  // An abstention must not ship a confident-looking composite beside it.
  assert.equal(thin.confidenceScore, null, 'an abstained pack publishes no score');
  const rec = core.recommend({ task: 'card', platform: 'sapo' });
  assert.ok(rec.abstained, 'recommend abstains under the same gate');
  assert.equal(rec.reasonCode, 'INSUFFICIENT_PLATFORM_EVIDENCE');
  // Positive control: two quality sapo claims -> no abstention.
  const rich = core.contextPackV2({ task: 'settings schema', platform: 'sapo' });
  assert.ok(rich.qualityClaims >= 2, 'positive control: enough quality claims');
  assert.notEqual(rich.confidence, 'UNKNOWN');
  assert.equal(rich.reasonCode, null);
  core.close();
});

test('unresolved conflict lowers confidence; resolving restores it', () => {
  const dir = fixturePlatforms();
  const core = openCore(path.join(dir, 'core.db'));
  core.importScout(dir);
  const before = core.contextPackV2({ task: 'settings schema', platform: 'sapo' });
  assert.ok(before.conflicts.some((c) => c.id === 'cf-sapo'), 'positive control: sapo conflict is in scope');
  core.resolveConflict({ id: 'cf-sapo', classification: 'GENERAL_RULE' });
  const after = core.contextPackV2({ task: 'settings schema', platform: 'sapo' });
  const beforeScore = before.confidenceScore;
  const afterScore = after.confidenceScore;
  // An abstained pack carries no score, so the comparison is only meaningful
  // once both packs are proven to have answered.
  assert.ok(
    typeof beforeScore === 'number' && typeof afterScore === 'number',
    'neither pack abstained, so both carry a score',
  );
  assert.ok(afterScore > beforeScore, 'resolving the conflict raises the score');
  assert.equal(after.conflicts.filter((c) => c.id === 'cf-sapo').length, 0, 'resolved conflict leaves scope');
  core.close();
});

test('pack conflicts are platform-scoped and unit-scoped', () => {
  const dir = fixturePlatforms();
  const core = openCore(path.join(dir, 'core.db'));
  core.importScout(dir);
  const pack = core.contextPack({ task: 'settings schema', platform: 'sapo' });
  assert.ok(pack.conflicts.some((c) => c.id === 'cf-sapo'), 'positive control: sapo conflict present');
  const ids = pack.conflicts.map((c) => c.id);
  assert.ok(!ids.includes('cf-har'), 'haravan conflict excluded');
  assert.ok(!ids.includes('cf-global'), 'untagged conflict excluded by default');
  const scoped = core.contextPack({ task: 'settings schema', platform: 'sapo', unitIds: ['u-har'] });
  assert.ok(scoped.conflicts.some((c) => c.id === 'cf-har'), 'explicit unitIds widen conflict scope');
  core.close();
});

test('importScout scopes conflicts via positions->skills->unit and backfills platform', () => {
  const dir = fixturePlatforms();
  const core = openCore(path.join(dir, 'core.db'));
  core.importScout(dir);
  const pack = core.contextPack({ task: 'settings schema', platform: 'sapo' });
  const sapoConflict = pack.conflicts.find((c) => c.id === 'cf-sapo') as { unitId?: string; platform?: string } | undefined;
  assert.ok(sapoConflict, 'positive control: cf-sapo present');
  assert.equal(sapoConflict.unitId, 'u-sapo', 'unitId derived from positions skillId');
  assert.equal(sapoConflict.platform, 'sapo', 'platform backfilled from unit claims');
  // cf-global has no positions and no platform keyword: stays untagged, excluded.
  assert.equal(pack.conflicts.filter((c) => c.id === 'cf-global').length, 0, 'underivable conflict stays untagged and excluded');
  core.close();
});

test('findSimilar applies platform policy to all six collections', () => {
  const dir = fixturePlatforms();
  const core = openCore(path.join(dir, 'core.db'));
  core.importScout(dir);
  core.ingestOutcome({ task: 'sapo settings schema fix', outcome: 'worked', platform: 'sapo' });
  core.ingestOutcome({ task: 'haravan settings schema fix', outcome: 'worked', platform: 'haravan' });
  core.recordAntiPattern({ name: 'sapo settings schema pitfall', affectedPlatform: 'sapo' });
  core.recordAntiPattern({ name: 'haravan settings schema pitfall', affectedPlatform: 'haravan' });
  core.recordWorkaround({ problem: 'sapo settings schema issue', platform: 'sapo' });
  core.recordWorkaround({ problem: 'haravan settings schema issue', platform: 'haravan' });
  core.recordFixPattern({ before: 'sapo settings schema bad', platform: 'sapo' });
  core.recordFixPattern({ before: 'haravan settings schema bad', platform: 'haravan' });
  const sim = core.findSimilar({ task: 'settings schema', platform: 'sapo' });
  const cols: Array<[string, Array<Record<string, unknown>>]> = [
    ['claims', sim.claims], ['cases', sim.cases], ['decisions', sim.decisions],
    ['antiPatterns', sim.antiPatterns], ['workarounds', sim.workarounds], ['fixPatterns', sim.fixPatterns],
  ];
  for (const [name, rows] of cols) {
    assert.ok(rows.length > 0, `positive control: ${name} returns sapo rows`);
    for (const r of rows) {
      const p = (r.contextPlatform ?? r.affectedPlatform ?? r.platform) as string | null;
      assert.equal(p, 'sapo', `${name} leaked a non-sapo row`);
    }
  }
  core.close();
});

test('findSimilar reaches anti-patterns and workarounds from a multi-word task', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'core-similar-'));
  const core = openCore(path.join(dir, 'core.db'));
  core.recordAntiPattern({
    name: 'haravan-cart-add-js-items-array',
    whatNotToDo: 'Gửi payload {items:[...]} tới /cart/add.js để thêm nhiều variant.',
    symptoms: 'Combo báo lỗi; Haravan trả 404 "The product not found."',
    affectedPlatform: 'haravan',
  });
  core.recordAntiPattern({ name: 'haravan-unrelated-header-logo', symptoms: 'Logo header nhảy layout', affectedPlatform: 'haravan' });
  core.recordWorkaround({ problem: 'Thuộc tính hidden bị display flex ghi đè', platform: 'haravan' });
  const cart = core.findSimilar({ task: 'Haravan /cart/add.js add multiple variants items array combo returns product not found', platform: 'haravan' });
  assert.deepEqual(cart.antiPatterns.map((r) => r.name), ['haravan-cart-add-js-items-array'], 'multi-word task finds the anti-pattern and skips the unrelated one');
  const hidden = core.findSimilar({ task: 'thuoc tinh hidden bi display ghi de', platform: 'haravan' });
  assert.equal(hidden.workarounds.length, 1, 'diacritic-free query matches Vietnamese workaround text');
  assert.equal(core.findSimilar({ task: '', platform: 'haravan' }).antiPatterns.length, 0, 'an empty task does not match everything');
  core.close();
});

test('content policy holds on findSimilar, not only query', () => {
  const dir = fixtureReports();
  const dbPath = path.join(dir, 'core.db');
  const core = openCore(dbPath);
  core.importScout(dir);
  // Positive controls: while the artifact is ALLOWED the claim is reachable on
  // both paths, so the assertions below cannot pass by returning nothing.
  assert.ok(core.query({ text: 'credential' }).some((c) => c.claimId === 'c3'), 'positive control: query reaches c3');
  assert.ok(
    core.findSimilar({ task: 'credential' }).claims.some((c) => String(c.claimId) === 'c3'),
    'positive control: findSimilar reaches c3',
  );
  const raw = new DatabaseSync(dbPath);
  try {
    raw.prepare("UPDATE artifacts SET contentPolicy = 'BLOCKED' WHERE entryId = 'e2'").run();
  } finally { raw.close(); }
  assert.equal(core.query({ text: 'credential' }).filter((c) => c.claimId === 'c3').length, 0, 'query excludes BLOCKED-artifact claims');
  // findSimilar feeds contextPackV2/receiptV2 and, through the bridge, every
  // prompt: a second retrieval path that skips the policy is a data-exposure path.
  assert.equal(
    core.findSimilar({ task: 'credential' }).claims.filter((c) => String(c.claimId) === 'c3').length, 0,
    'findSimilar applies the same eligible-content policy as query',
  );
  core.close();
});

test('health-surface evaluation records nothing; a real gate run still records', () => {
  const dir = fixtureReports();
  const dbPath = path.join(dir, 'core.db');
  const core = openCore(dbPath);
  core.importScout(dir);
  const counts = () => {
    const handle = new DatabaseSync(dbPath);
    try {
      const rowFor = (sql: string) => {
        const row = handle.prepare(sql).get() as { n: number };
        return row.n;
      };
      return { gates: rowFor('SELECT COUNT(*) AS n FROM phase_gates'), audits: rowFor('SELECT COUNT(*) AS n FROM corpus_audit') };
    } finally { handle.close(); }
  };
  const before = counts();
  // The default call shape is what the MCP surface invokes: no options at all.
  // It must compute without appending — a read that writes is the defect.
  core.corpusAudit();
  core.checkPhaseGate('health-surface', 'coverage');
  core.corpusAudit({ record: false });
  core.checkPhaseGate('health-surface', 'coverage', { record: false });
  core.checkPhaseGate('health-surface', 'evidence', { record: false });
  assert.deepEqual(counts(), before, 'a read-shaped health evaluation leaves the store unchanged');
  // The recording form is what a real gate run uses, and it still persists.
  core.corpusAudit({ record: true });
  core.checkPhaseGate('phase-01', 'coverage', { record: true });
  const after = counts();
  assert.equal(after.audits, before.audits + 1, 'a recorded audit appends one row');
  assert.equal(after.gates, before.gates + 1, 'a recorded gate check appends one row');
  core.close();
});

test('health() reports a reason-coded status from real gate outcomes and records nothing', () => {
  // An empty store cannot support a judgement. Reporting HEALTHY here would
  // launder "no evidence" into "no problems", which is the one reading a health
  // surface exists to prevent.
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'core-health-empty-'));
  const empty = openCore(path.join(emptyDir, 'core.db'));
  const emptyHealth = empty.health() as { status: string; reasonCode: string };
  assert.equal(emptyHealth.status, 'UNKNOWN');
  assert.equal(emptyHealth.reasonCode, 'EMPTY_STORE');
  empty.close();
  fs.rmSync(emptyDir, { recursive: true, force: true });

  const dir = fixtureReports();
  const dbPath = path.join(dir, 'core.db');
  const core = openCore(dbPath);
  core.importScout(dir);

  const countRows = () => {
    const handle = new DatabaseSync(dbPath);
    try {
      const n = (sql: string) => (handle.prepare(sql).get() as { n: number }).n;
      return { gates: n('SELECT COUNT(*) AS n FROM phase_gates'), audits: n('SELECT COUNT(*) AS n FROM corpus_audit') };
    } finally {
      handle.close();
    }
  };

  // The fixture carries one unresolved conflict and no passing regression run,
  // so the degraded branch must name every failed gate — and name the same set
  // on every run, not whichever ran last.
  const before = countRows();
  const degraded = core.health() as { status: string; reasonCode: string; gates: Record<string, { passed: boolean; detail: string }> };
  assert.equal(degraded.status, 'DEGRADED');
  assert.equal(degraded.reasonCode, 'GATE_CONFLICT_FAILED+GATE_REGRESSION_FAILED');
  assert.equal(degraded.gates.conflict.passed, false);
  assert.match(degraded.gates.conflict.detail, /unresolved conflict/);
  assert.deepEqual(countRows(), before, 'reading health leaves the store unchanged');

  const second = core.health() as { status: string; reasonCode: string };
  assert.equal(second.reasonCode, degraded.reasonCode, 'the named gate is stable across reads');

  // Drive every gate green through real state changes rather than by stubbing a
  // gate result, then confirm the status follows the state.
  core.resolveConflict({ id: 'cf-1', classification: 'GENERAL_RULE' });
  const regression = core.recordRegression({ checks: [{ kind: 'claim-status', claimId: 'c1', expect: 'LIVE' }] }) as { regressionId: string };
  const replay = core.replayRegression(regression.regressionId) as { replayResult: string };
  assert.equal(replay.replayResult, 'PASS', 'the recorded check re-executes against live state and passes');

  const healthy = core.health() as { status: string; reasonCode: string; gates: Record<string, { passed: boolean }>; uncertainty: { level: string; reason: string } };
  const failing = Object.entries(healthy.gates).filter(([, g]) => !g.passed).map(([name]) => name);
  assert.deepEqual(failing, [], `expected every gate to pass, still failing: ${failing.join(',')}`);
  assert.equal(healthy.status, 'HEALTHY');
  assert.equal(healthy.reasonCode, 'ALL_GATES_PASSED');
  // The consumer that renders this payload branches on uncertainty.level, so the
  // shape it maps has to be the shape emitted here. Uncertainty is scoped to a
  // task or claim, so the corpus-wide level is UNKNOWN by construction — a
  // consumer test that supplied a confident level would be asserting a state
  // this method cannot reach. Pin it here so the two cannot drift apart.
  assert.equal(healthy.uncertainty.level, 'UNKNOWN');
  assert.match(healthy.uncertainty.reason, /unscoped/);
  core.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('reuseMetric separates found from injected from outcome-linked on real rows', () => {
  // A reuse number is only meaningful if it can tell "the store had material" from
  // "the material reached the agent" from "the outcome was tied back to it". A
  // metric that echoes one count into the other three measures nothing, so each
  // transition below is asserted separately.
  type ReuseReport = {
    packId: string | null;
    found: { value: number; claimIds: string[] };
    injected: { value: number; claimIds: string[] };
    outcomeLinked: { value: number; claimIds: string[] };
  };

  const dir = fixturePlatforms();
  const core = openCore(path.join(dir, 'core.db'));
  core.importScout(dir);
  const task = 'settings schema';

  // No pack exists yet: injected and outcome-linked are honestly zero rather than
  // back-filled from `found`.
  const bare = core.reuseMetric({ task }) as ReuseReport;
  assert.ok(bare.found.value > 0, `expected the task query to match the seeded claims, got ${bare.found.value}`);
  assert.equal(bare.packId, null, 'no pack has been written for this task yet');
  assert.equal(bare.injected.value, 0, 'nothing has been injected yet');
  assert.equal(bare.outcomeLinked.value, 0, 'nothing can be linked to an outcome yet');

  const pack = core.contextPack({ task, platform: 'haravan', includeGlobal: true, sessionId: 's-reuse', limit: 2 }) as { packId: string };
  const injectedReport = core.reuseMetric({ task }) as ReuseReport;
  assert.equal(injectedReport.packId, pack.packId, 'the metric follows the pack actually written for the task');
  assert.ok(injectedReport.injected.value > 0, 'the pack wrote claims into context');
  assert.deepEqual(
    injectedReport.injected.claimIds.filter((id) => !injectedReport.found.claimIds.includes(id)),
    [],
    'injected claims must be a subset of what the task query found',
  );
  assert.equal(injectedReport.outcomeLinked.value, 0, 'a receipt-less pack links no outcome yet');

  const receipt = core.receipt({ task, packId: pack.packId, recommendation: 'apply the seeded reuse rules' }) as { receiptId: string };
  core.ingestOutcome({ task, outcome: 'reuse verified', verificationRef: receipt.receiptId, unitId: 'u-har' });

  const linked = core.reuseMetric({ task }) as ReuseReport;
  assert.equal(linked.outcomeLinked.value, linked.injected.value, 'every injected claim is reachable from the recorded outcome');
  assert.deepEqual(linked.outcomeLinked.claimIds, linked.injected.claimIds);

  // A later pack for the same task that is never receipted must not inherit the
  // linkage: otherwise the join is echoing `injected` instead of measuring it.
  const control = core.contextPack({ task, platform: 'haravan', includeGlobal: true, sessionId: 's-control', limit: 2 }) as { packId: string };
  assert.notEqual(control.packId, pack.packId, 'a different session produces a distinct pack');
  const afterControl = core.reuseMetric({ task }) as ReuseReport;
  assert.equal(afterControl.packId, control.packId, 'the metric follows the latest pack for the task');
  assert.ok(afterControl.injected.value > 0, 'the control pack injected claims');
  assert.equal(afterControl.outcomeLinked.value, 0, 'an unreceipted pack must not report outcome linkage');

  core.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('knowledgeGaps distinguishes never/stale/conflicted per platform', () => {
  const dir = fixturePlatforms();
  const core = openCore(path.join(dir, 'core.db'));
  core.importScout(dir);
  const gaps = core.knowledgeGaps({ staleDays: 90 });
  const byP: Record<string, { kind: string }> = {};
  for (const g of gaps.gaps) byP[g.platform] = g;
  assert.equal(byP['sapo'].kind, 'CONFLICTED', 'sapo: fresh claims + unresolved conflict');
  assert.equal(byP['shopify'].kind, 'STALE', 'shopify: claims exist but all old');
  core.recordPlatformSemantic({ platform: 'magento', semanticRole: 'x' });
  const gaps2 = core.knowledgeGaps({ staleDays: 90 });
  const magento = gaps2.gaps.find((g) => g.platform === 'magento');
  assert.equal(magento?.kind, 'NO_EVIDENCE', 'magento: known platform, no claims');
  core.resolveConflict({ id: 'cf-sapo', classification: 'GENERAL_RULE' });
  const gaps3 = core.knowledgeGaps({ staleDays: 90 });
  assert.equal(gaps3.gaps.find((g) => g.platform === 'sapo')?.kind, 'NONE', 'sapo covered once conflict resolved');
  core.close();
});

// Counts how many statements a call prepares. Per-row or per-platform loops show
// up as a count that grows with the data; a batched query does not.
function countPrepares(core: Core, fn: () => void): number {
  const handle = (core as unknown as { db: DatabaseSync }).db;
  const original = handle.prepare.bind(handle);
  let n = 0;
  handle.prepare = ((sql: string) => { n++; return original(sql); }) as typeof handle.prepare;
  try { fn(); } finally { handle.prepare = original; }
  return n;
}

test('knowledgeGaps({platform}) returns only that platform with the counts of the unscoped call, in a fixed number of statements', () => {
  const dir = fixturePlatforms();
  const core = openCore(path.join(dir, 'core.db'));
  try {
    core.importScout(dir);
    const all = core.knowledgeGaps({ staleDays: 90 });
    for (const g of all.gaps) {
      for (const key of ['activeClaims', 'freshClaims', 'unresolvedConflicts'] as const) {
        assert.equal(typeof g[key], 'number', `${g.platform}.${key} is a number`);
      }
    }
    for (const platform of ['haravan', 'sapo', 'shopify']) {
      const scoped = core.knowledgeGaps({ staleDays: 90, platform });
      assert.deepEqual(scoped.gaps, all.gaps.filter((g) => g.platform === platform), `${platform} scoped equals its unscoped row`);
      assert.equal(scoped.gaps.length, 1);
    }
    const sapo = all.gaps.find((g) => g.platform === 'sapo');
    assert.deepEqual(sapo, { platform: 'sapo', kind: 'CONFLICTED', activeClaims: 2, freshClaims: 2, unresolvedConflicts: 1 });
    assert.deepEqual(all.gaps.find((g) => g.platform === 'shopify'), { platform: 'shopify', kind: 'STALE', activeClaims: 1, freshClaims: 0, unresolvedConflicts: 0 });

    const few = countPrepares(core, () => { core.knowledgeGaps(); });
    for (const p of ['magento', 'prestashop', 'woo', 'bigcommerce', 'wix']) core.recordPlatformSemantic({ platform: p, semanticRole: 'x' });
    const many = countPrepares(core, () => { core.knowledgeGaps(); });
    assert.equal(many, few, 'the statement count does not grow with the number of platforms');
  } finally {
    core.close();
  }
});

test('pack diagnostics report the same stale and aging counts as decayCheck for the same scope without loading the rows', () => {
  const dir = fixturePlatforms();
  const core = openCore(path.join(dir, 'core.db'));
  try {
    core.importScout(dir);
    const handle = (core as unknown as { db: DatabaseSync }).db;
    handle.prepare("UPDATE claims SET agingSince = '2020-01-01T00:00:00Z' WHERE claimId IN ('c-old-1','c-har-1')").run();
    const scopes: Array<{ platform?: string; includeGlobal?: boolean }> = [
      { platform: 'shopify' }, { platform: 'haravan' }, { platform: 'haravan', includeGlobal: true }, {},
    ];
    const expected = scopes.map((s) => {
      const d = core.decayCheck({ platform: s.platform, includeGlobal: s.includeGlobal });
      return { stale: d.stale.length, aging: d.aging.length };
    });
    assert.ok(expected[0].stale > 0, 'positive control: the old shopify claim is stale');
    assert.ok(expected[0].aging > 0 && expected[1].aging > 0, 'positive control: aging claims exist');

    const rowReader = core.decayCheck;
    core.decayCheck = () => { throw new Error('diagnostics must count in SQL, not load decayed rows'); };
    try {
      scopes.forEach((s, i) => {
        const pack = core.contextPack({ task: 'settings schema', platform: s.platform, includeGlobal: s.includeGlobal, diagnostics: true });
        assert.equal(pack.diagnostics?.staleClaims, expected[i].stale, `stale count for ${JSON.stringify(s)}`);
        assert.equal(pack.diagnostics?.agingClaims, expected[i].aging, `aging count for ${JSON.stringify(s)}`);
      });
    } finally {
      core.decayCheck = rowReader;
    }
  } finally {
    core.close();
  }
});

test('platform-scoped pack filters unknowns by the unanimous platform of each unit, including global units, in a fixed number of statements', () => {
  const dir = fixturePlatforms();
  // u-har now carries claims from two platforms: its platform is ambiguous, so it counts as global.
  fs.appendFileSync(path.join(dir, 'units', 'u-har', 'claims.jsonl'), JSON.stringify({
    claimId: 'c-har-3', statement: 'haravan unit also holds a sapo rule', kind: 'RULE', status: 'OBSERVED', extractorVersion: 't',
    context: { platform: 'sapo' }, evidenceRefs: [{ entryId: 'e-u-har', revision: 'r1', path: 'p', anchor: 'a' }],
  }) + '\n');
  const core = openCore(path.join(dir, 'core.db'));
  const handle = (core as unknown as { db: DatabaseSync }).db;
  try {
    core.importScout(dir);
    handle.prepare("UPDATE artifacts SET disposition = 'PENDING'").run();
    const unknownIds = (opts: { platform: string; includeGlobal?: boolean }) =>
      core.contextPack({ task: 'settings schema', ...opts }).unknowns.map((u) => u.unitId).sort();
    assert.deepEqual(unknownIds({ platform: 'sapo' }), ['u-sapo']);
    assert.deepEqual(unknownIds({ platform: 'sapo', includeGlobal: true }), ['u-gen', 'u-har', 'u-sapo']);
    assert.deepEqual(unknownIds({ platform: 'haravan' }), []);
    assert.deepEqual(unknownIds({ platform: 'haravan', includeGlobal: true }), ['u-gen', 'u-har']);
    assert.deepEqual(unknownIds({ platform: 'shopify' }), ['u-old']);

    const addUnits = (from: number, to: number) => {
      for (let i = from; i < to; i++) {
        handle.prepare('INSERT INTO units(unitId,rootId,relPath,kind,disposition,parentId,markers,dossierPath) VALUES (?,?,?,?,?,?,?,?)')
          .run(`u-bulk-${i}`, 'work-root', `bulk\\${i}`, 'package', 'ELIGIBLE', null, '[]', `reports/units/u-bulk-${i}/dossier.md`);
        handle.prepare('INSERT INTO artifacts(entryId,unitId,rootId,relPath,absPath,type,size,mtime,sha256,contentPolicy,disposition,reason,coverage,observedAt) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
          .run(`e-bulk-${i}`, `u-bulk-${i}`, 'work-root', `b${i}.json`, `E:\\b\\${i}.json`, 'file', 1, null, 'h', 'ALLOWED', 'PENDING', null, null, '2026-01-01T00:00:00Z');
      }
    };
    addUnits(0, 2);
    const few = countPrepares(core, () => { core.contextPack({ task: 'settings schema', platform: 'sapo' }); });
    addUnits(2, 40);
    const many = countPrepares(core, () => { core.contextPack({ task: 'settings schema', platform: 'sapo' }); });
    assert.equal(many, few, 'the statement count does not grow with the number of units');
  } finally {
    core.close();
  }
});

test('populated core.db: baseline non-empty, migration v7, isolation, perf bound', { timeout: 300000 }, () => {
  const src = path.resolve(__dirname, '..', '..', '..', '.super-core', 'core.db');
  assert.ok(fs.existsSync(src), `populated core.db required at ${src}`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'core-real-'));
  const dst = path.join(dir, 'core.db');
  for (const suffix of ['', '-wal', '-shm']) {
    if (fs.existsSync(src + suffix)) fs.copyFileSync(src + suffix, dst + suffix);
  }
  const core = openCore(dst); // migration 5->6 runs on the COPY, never the source
  try {
    const stats = core.stats();
    assert.ok(stats.claims >= 20000, `baseline: claims ${stats.claims} >= 20000`);
    const raw = new DatabaseSync(dst);
    const haravanCount = (raw.prepare("SELECT COUNT(*) AS n FROM claims WHERE contextPlatform = 'haravan'").get() as { n: number }).n;
    assert.ok(haravanCount >= 13000, `baseline: haravan claims ${haravanCount} >= 13000`);
    const version = (raw.prepare("SELECT value FROM meta WHERE key = 'schemaVersion'").get() as { value: string }).value;
    // Compared against the constant rather than a literal, so a version bump cannot
    // leave this asserting the previous chain.
    assert.equal(version, String(SCHEMA_VERSION), 'the migration chain ran to the current schema version on a populated DB');
    // The quarantine migration runs here too, against the real populated store: no row
    // may still assert a replay result that no replay produced. This is the invariant
    // the regression gate depends on, and it holds for any row set.
    const asserted = (raw.prepare('SELECT COUNT(*) AS n FROM regressions WHERE replayResult IS NOT NULL AND replayedAt IS NULL').get() as { n: number }).n;
    assert.equal(asserted, 0, 'no regression row asserts a result without a replay timestamp');
    const conflictCols = raw.prepare('PRAGMA table_info(conflicts)').all().map((c) => (c as { name: string }).name);
    assert.ok(conflictCols.includes('platform') && conflictCols.includes('unitId'), 'conflicts gained scope columns');
    const regressionCols = raw.prepare('PRAGMA table_info(regressions)').all().map((c) => (c as { name: string }).name);
    assert.ok(regressionCols.includes('checksJson') && regressionCols.includes('replayedAt'), 'regressions gained replay columns');
    raw.close();
    const sapo = core.query({ platform: 'sapo', limit: 200 });
    assert.ok(sapo.length > 0, 'positive control: sapo claims exist on real DB');
    assert.ok(sapo.every((c) => c.contextPlatform === 'sapo'), 'no cross-platform or untagged leak on real DB');
    const haravanQ = core.query({ platform: 'haravan', limit: 200 });
    assert.ok(haravanQ.length >= 100, 'positive control: haravan recall saturated');
    const t0 = Date.now();
    core.decayCheck();
    core.corpusAudit();
    assert.ok(Date.now() - t0 < 30000, `health snapshot within 30s bound (took ${Date.now() - t0}ms)`);
  } finally {
    core.close();
    // The copy is a full multi-hundred-MB database plus its WAL: leaving it in
    // the temp dir leaks that on every run.
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

// ---- Phase 4: verified learning ---------------------------------------------
// CoreP4 keeps this suite compilable against a core built before the Phase-4
// surface existed, so the same tests yield runtime fail-before evidence.
type CoreP4 = Core & {
  recordObservation(opts: { source: string; kind: string; payload?: unknown }): { observationId: string };
  replayRegression(regressionId: string): { regressionId: string; replayResult: string; replayedAt: string; checks: Array<{ kind: string; pass: boolean; detail: string }> };
};


test('ingestOutcome writes a linked observation and never self-promotes', () => {
  const dir = fixtureReports();
  const dbPath = path.join(dir, 'core.db');
  const core = openCore(dbPath) as CoreP4;
  core.importScout(dir);
  const claimsBefore = core.stats().claims;
  const out = core.ingestOutcome({ task: 'fix header', outcome: 'passed QA', verificationRef: 'rcpt-1', unitId: 'u-test' }) as { caseId: string; candidateId: string; status: string; observationId: string };
  assert.equal(out.status, 'PENDING');
  const raw = new DatabaseSync(dbPath);
  try {
    const obs = raw.prepare('SELECT * FROM observations WHERE id = ?').get(out.observationId) as { source: string; kind: string; payload: string } | undefined;
    assert.ok(obs, 'outcome writes a raw observation row');
    assert.equal(obs.source, 'ingestOutcome');
    const payload = JSON.parse(obs.payload) as Record<string, unknown>;
    assert.equal(payload.caseId, out.caseId);
    assert.equal(payload.candidateId, out.candidateId);
    const caseRow = raw.prepare('SELECT unitId, platform FROM cases WHERE caseId = ?').get(out.caseId) as { unitId: string; platform: string };
    assert.equal(caseRow.unitId, 'u-test', 'case linked to its unit');
    assert.equal(caseRow.platform, 'haravan', 'platform derived from the unit claims');
    const cand = raw.prepare('SELECT status, evidenceJson FROM candidates WHERE candidateId = ?').get(out.candidateId) as { status: string; evidenceJson: string };
    assert.equal(cand.status, 'PENDING', 'machine candidate stays pending');
    const ev = JSON.parse(cand.evidenceJson) as Record<string, unknown>;
    assert.equal(ev.caseId, out.caseId);
    assert.equal(ev.unitId, 'u-test');
    assert.equal(ev.observationId, out.observationId);
    const taskNode = raw.prepare("SELECT nodeId FROM experience_nodes WHERE kind = 'TASK' AND refId = ?").get(out.caseId) as { nodeId: string } | undefined;
    const lessonNode = raw.prepare("SELECT nodeId FROM experience_nodes WHERE kind = 'LESSON' AND refId = ?").get(out.candidateId) as { nodeId: string } | undefined;
    assert.ok(taskNode && lessonNode, 'experience nodes recorded for task and lesson');
    const produced = raw.prepare("SELECT COUNT(*) AS n FROM experience_edges WHERE fromNodeId = ? AND toNodeId = ? AND kind = 'PRODUCED'").get(taskNode.nodeId, lessonNode.nodeId) as { n: number };
    assert.equal(produced.n, 1, 'task -> lesson edge recorded');
    const verNode = raw.prepare("SELECT nodeId FROM experience_nodes WHERE kind = 'VERIFICATION' AND refId = 'rcpt-1'").get() as { nodeId: string } | undefined;
    assert.ok(verNode, 'verification node recorded for verificationRef');
  } finally { raw.close(); }
  assert.equal(core.stats().claims, claimsBefore, 'no claim materialized without adjudication');
  assert.equal(core.query({ text: 'passed QA' }).length, 0, 'outcome invisible to retrieval until promoted');
  core.close();
});

test('recordObservation is the raw producer for task-end observations', () => {
  const dir = fixtureReports();
  const core = openCore(path.join(dir, 'core.db')) as CoreP4;
  const before = (core.stats() as Record<string, number>).observations;
  const { observationId } = core.recordObservation({ source: 'task-end', kind: 'TASK_OUTCOME', payload: { task: 't1', exit: 'ok' } });
  assert.ok(observationId.startsWith('obs-'));
  assert.equal((core.stats() as Record<string, number>).observations, before + 1);
  core.close();
});

test('adjudicate is the only promotion path; scope is explicit; claim is revision-bound', () => {
  const dir = fixtureReports();
  const dbPath = path.join(dir, 'core.db');
  const core = openCore(dbPath);
  core.importScout(dir);
  const { candidateId } = core.ingestOutcome({ task: 'fix header', outcome: 'passed QA', verificationRef: 'rcpt-1', unitId: 'u-test' });
  assert.throws(() => core.adjudicate({ candidateId, decision: 'PROMOTE', authority: 'test', scope: 'staging' as never }), /invalid scope/);
  const rej = core.ingestOutcome({ task: 'bad fix', outcome: 'broke layout', unitId: 'u-test' });
  core.adjudicate({ candidateId: rej.candidateId, decision: 'REJECT', authority: 'test-authority', scope: 'acceptance-test' });
  const adj = core.adjudicate({ candidateId, decision: 'PROMOTE', authority: 'test-authority', rationale: 'verified', scope: 'acceptance-test' });
  const raw = new DatabaseSync(dbPath);
  try {
    const claim = raw.prepare('SELECT status, sourceKind FROM claims WHERE claimId = ?').get(`claim-${candidateId}`) as { status: string; sourceKind: string };
    assert.equal(claim.status, 'PROMOTED');
    const ev = raw.prepare('SELECT revision, anchor FROM evidence WHERE claimId = ?').get(`claim-${candidateId}`) as { revision: string | null; anchor: string };
    assert.equal(ev.revision, 'rcpt-1', 'promoted claim bound to the verification revision');
    assert.match(ev.anchor, /^adjudication:adj-/, 'evidence anchored to the adjudication row');
    const adjRow = raw.prepare('SELECT scope, authority FROM adjudications WHERE id = ?').get(adj.adjudicationId) as { scope: string; authority: string };
    assert.equal(adjRow.scope, 'acceptance-test');
    const rejected = raw.prepare('SELECT status FROM candidates WHERE candidateId = ?').get(rej.candidateId) as { status: string };
    assert.equal(rejected.status, 'REJECTED');
    const promoted = core.query({ text: 'passed QA' });

    assert.ok(promoted.some((c) => c.claimId === `claim-${candidateId}`), 'promoted outcome now retrievable');
  } finally { raw.close(); }
  core.close();
});

test('candidates lists the adjudication queue: PENDING by default, every status on request', () => {
  const dir = fixtureReports();
  const dbPath = path.join(dir, 'core.db');
  const core = openCore(dbPath);
  core.importScout(dir);
  const kept = core.ingestOutcome({ task: 'kept pending', outcome: 'ok', unitId: 'u-test' }) as { candidateId: string };
  const promoted = core.ingestOutcome({ task: 'promoted outcome', outcome: 'ok', unitId: 'u-test' }) as { candidateId: string };
  const pending = core.candidates() as Array<{ candidateId: string; status: string }>;
  assert.equal(pending.length, 2, 'both ingested outcomes sit in the PENDING queue');
  assert.ok(pending.every((c) => c.status === 'PENDING'));
  core.adjudicate({ candidateId: promoted.candidateId, decision: 'PROMOTE', authority: 'test-authority' });
  const after = core.candidates() as Array<{ candidateId: string }>;
  assert.deepEqual(after.map((c) => c.candidateId), [kept.candidateId], 'adjudicated candidates leave the default queue');
  const all = core.candidates({ status: 'PROMOTED' }) as Array<{ candidateId: string; status: string }>;
  assert.deepEqual(all.map((c) => c.candidateId), [promoted.candidateId], 'a status filter reads the adjudicated rows');
  core.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('snapshot/rollback round-trips claims, candidates, and adjudications', () => {
  const dir = fixtureReports();
  const dbPath = path.join(dir, 'core.db');
  const core = openCore(dbPath);
  core.importScout(dir);
  const base = core.stats();
  const pre = core.ingestOutcome({ task: 'pre-snapshot outcome', outcome: 'kept pending', unitId: 'u-test' });
  const rel = core.snapshot('baseline');
  const countLearning = () => {
    const handle = new DatabaseSync(dbPath);
    try {
      const rowFor = (sql: string) => {
        const row = handle.prepare(sql).get() as { n: number };
        return row.n;
      };
      return {
        observations: rowFor('SELECT COUNT(*) AS n FROM observations'),
        nodes: rowFor('SELECT COUNT(*) AS n FROM experience_nodes'),
        edges: rowFor('SELECT COUNT(*) AS n FROM experience_edges'),
      };
    } finally { handle.close(); }
  };
  const atSnapshot = countLearning();
  // Post-snapshot mutations: promote the pre-existing candidate, ingest a new
  // outcome, promote it too, and invalidate a live claim.
  core.adjudicate({ candidateId: pre.candidateId, decision: 'PROMOTE', authority: 'test-authority', scope: 'acceptance-test' });
  const post = core.ingestOutcome({ task: 'post-snapshot outcome', outcome: 'promoted then rolled back', unitId: 'u-test' });
  core.adjudicate({ candidateId: post.candidateId, decision: 'PROMOTE', authority: 'test-authority', scope: 'acceptance-test' });
  core.invalidate({ entryId: 'e2' });
  const mid = core.stats();
  assert.equal(mid.candidates, base.candidates + 2);
  assert.equal(mid.claims, base.claims + 2, 'two promoted claims materialized');
  core.rollback(rel.releaseId);
  const after = core.stats();
  assert.equal(after.claims, base.claims, 'post-snapshot claims removed');
  assert.equal(after.candidates, base.candidates + 1, 'post-snapshot candidate removed, pre-snapshot kept');
  assert.equal(after.cases, base.cases + 1);
  assert.equal(after.adjudications, 0, 'post-snapshot adjudications removed');
  const raw = new DatabaseSync(dbPath);
  try {
    const cand = raw.prepare('SELECT status FROM candidates WHERE candidateId = ?').get(pre.candidateId) as { status: string };
    assert.equal(cand.status, 'PENDING', 'pre-snapshot candidate restored to PENDING');
    const c3 = raw.prepare('SELECT status FROM claims WHERE claimId = ?').get('c3') as { status: string };
    assert.equal(c3.status, 'OBSERVED', 'invalidated claim restored to snapshot status');
    // Removing a claim must take its evidence with it: the pack's evidence gate
    // and the evidence-presence check both read this table, so a row left behind
    // would satisfy them for a claim that no longer exists.
    const orphans = raw.prepare('SELECT COUNT(*) AS n FROM evidence WHERE claimId NOT IN (SELECT claimId FROM claims)').get() as { n: number };
    assert.equal(orphans.n, 0, 'no evidence may outlive the claim it anchors');
  } finally { raw.close(); }
  // The append-only learning surfaces are snapshot-bounded: the outcome ingested
  // after the snapshot must not leave observations or experience rows behind.
  assert.deepEqual(countLearning(), atSnapshot, 'post-snapshot learning rows removed by rollback');
  core.close();
});

test('replayRegression re-executes recorded checks against live state', () => {
  const dir = fixtureReports();
  const dbPath = path.join(dir, 'core.db');
  const core = openCore(dbPath) as CoreP4;
  core.importScout(dir);
  const { caseId } = core.ingestOutcome({ task: 'replay target', outcome: 'ok', unitId: 'u-test' });
  // A caller-supplied result is refused: only a real replay may write one.
  assert.throws(() => core.recordRegression({ replayResult: 'PASS' } as never), /replayResult/);
  core.recordRegression({ newKnowledge: 'recorded but never replayed' } as never);
  const gate0 = core.checkPhaseGate('p4', 'regression');
  assert.equal(gate0.passed, false, 'recorded-but-unreplayed regression does not pass the gate');
  const { regressionId } = core.recordRegression({
    newKnowledge: 'c1 must stay live; case must persist; settings query must hit c2',
    affectedRules: ['c1'],
    affectedCases: [caseId],
    checks: [{ kind: 'query-hit', text: 'settings', platform: 'haravan', claimId: 'c2' }],
  } as never);
  const raw = new DatabaseSync(dbPath);
  try {
    const stored = raw.prepare('SELECT replayResult, replayedAt FROM regressions WHERE regressionId = ?').get(regressionId) as { replayResult: string | null; replayedAt: string | null };
    assert.equal(stored.replayResult, null, 'no result claimed before a real replay');
    const r1 = core.replayRegression(regressionId);
    assert.equal(r1.replayResult, 'PASS');
    assert.ok(r1.replayedAt);
    assert.equal(r1.checks.length, 3);
    assert.ok(r1.checks.every((c) => c.pass));
    const gate1 = core.checkPhaseGate('p4', 'regression');
    assert.equal(gate1.passed, true, 'gate passes only after a real PASS replay');
    // Mutate live state: revoking e1 kills c1 and c2, then replay again.
    core.revoke({ entryId: 'e1' });
    const r2 = core.replayRegression(regressionId);
    assert.equal(r2.replayResult, 'FAIL', 'replay detects the now-broken invariant');
    const failed = r2.checks.filter((c) => !c.pass).map((c) => c.kind);
    assert.ok(failed.includes('claim-status') && failed.includes('query-hit'));
    assert.ok(r2.checks.find((c) => c.kind === 'case-present')?.pass, 'unaffected check still passes');
    const stored2 = raw.prepare('SELECT replayResult, replayedAt FROM regressions WHERE regressionId = ?').get(regressionId) as { replayResult: string; replayedAt: string };
    assert.equal(stored2.replayResult, 'FAIL');
    assert.ok(stored2.replayedAt, 'replayedAt written by the replay');
    const gate2 = core.checkPhaseGate('p4', 'regression');
    assert.equal(gate2.passed, false, 'gate fails closed on a FAIL replay');
  } finally { raw.close(); }
  core.close();
});

test('contextPack diagnostics piggyback store hygiene, scoped and opt-in', () => {
  const dir = fixturePlatforms();
  const core = openCore(path.join(dir, 'core.db'));
  core.importScout(dir);

  // Opt-in: without the flag the pack carries no hygiene payload at all.
  const plain = core.contextPack({ task: 'settings schema' });
  assert.equal(plain.diagnostics, null, 'diagnostics omitted unless requested');

  // Scoped: a sapo pack sees the sapo gap (unresolved conflict) and only
  // sapo-platform pending debt.
  core.ingestOutcome({ task: 'sapo settings fix', outcome: 'worked', platform: 'sapo' });
  core.ingestOutcome({ task: 'haravan settings fix', outcome: 'worked', platform: 'haravan' });
  const scoped = core.contextPack({ task: 'settings schema', platform: 'sapo', diagnostics: true }) as {
    diagnostics: { staleClaims: number; gapKinds: Array<{ platform: string; kind: string }>; pendingCount: number; pendingTop: Array<{ candidateId: string; platform: string | null }>; healthy: boolean };
  };
  assert.ok(scoped.diagnostics, 'diagnostics present when requested');
  assert.equal(scoped.diagnostics.healthy, false, 'sapo conflict + pending debt is not healthy');
  const sapoGap = scoped.diagnostics.gapKinds.find((g) => g.platform === 'sapo');
  assert.equal(sapoGap?.kind, 'CONFLICTED', 'sapo gap surfaces in the pack');
  // Out-of-scope gaps are excluded: a foreign platform the caller cannot act
  // on must not appear here and must not flip healthy.
  assert.ok(scoped.diagnostics.gapKinds.every((g) => g.platform === 'sapo'), 'gapKinds scoped to the pack platform');
  assert.equal(scoped.diagnostics.pendingCount, 1, 'only the sapo-platform candidate counts');
  assert.equal(scoped.diagnostics.pendingTop[0].platform, 'sapo');
  // Diagnostics are a view, never a mutation: the candidate stays PENDING.
  assert.equal((core.candidates() as Array<{ status: string }>).length, 2, 'surfacing does not adjudicate');

  // Healthy: fresh claims, no unresolved conflict for the scope, no pending.
  const clean = openCore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'core-clean-')), 'core.db'));
  const healthyPack = clean.contextPack({ task: 'anything', diagnostics: true }) as { diagnostics: { healthy: boolean; pendingCount: number } };
  assert.equal(healthyPack.diagnostics.pendingCount, 0);
  assert.equal(healthyPack.diagnostics.healthy, true, 'empty store with no debt reads healthy');
  clean.close();

  // Level-0 invariant: adjudicate refuses empty authority before even looking
  // up the candidate, fails closed on unknown candidate and bad scope.
  assert.throws(() => core.adjudicate({ candidateId: 'cand-nope', decision: 'PROMOTE', authority: '' }), /authority required/);
  assert.throws(() => core.adjudicate({ candidateId: 'cand-nope', decision: 'PROMOTE', authority: 't' }), /unknown candidate/);
  const cand = (core.candidates() as Array<{ candidateId: string }>)[0];
  assert.throws(() => core.adjudicate({ candidateId: cand.candidateId, decision: 'PROMOTE', authority: 't', scope: 'staging' as never }), /invalid scope/);
  core.close();
});

test('the store opens under the locked concurrent-access mode', () => {
  // The runner, the MCP server and the app all open this one file, so the mode is the
  // condition for them not to collide. Journal mode is a property of the file, so a
  // second connection can observe it without reaching inside the owner.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'core-mode-'));
  const dbPath = path.join(dir, 'core.db');
  const core = openCore(dbPath);
  const writer = new DatabaseSync(dbPath);
  const reader = new DatabaseSync(dbPath);
  try {
    const mode = writer.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
    assert.equal(mode.journal_mode, 'wal', 'WAL is what lets a reader run during a write');

    // The property that matters: an open write transaction does not block a second
    // connection, and that connection sees the last committed state.
    writer.exec('CREATE TABLE probe (v INTEGER)');
    writer.exec('BEGIN');
    writer.prepare('INSERT INTO probe VALUES (?)').run(1);
    const during = reader.prepare('SELECT COUNT(*) AS n FROM probe').get() as { n: number };
    assert.equal(during.n, 0, 'the reader sees the last committed state, not the in-flight write');
    writer.exec('COMMIT');
    const after = reader.prepare('SELECT COUNT(*) AS n FROM probe').get() as { n: number };
    assert.equal(after.n, 1, 'the committed write is visible to the next read');
  } finally {
    writer.close();
    reader.close();
    core.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the task's latest pack is the last issued, not the first created", () => {
  // A pack keeps its identity per (task, platform, session) and refreshes in place, so a
  // re-issued pack holds its first createdAt while lastIssuedAt moves. "Latest" has to
  // mean the re-issue for the reuse metric to report the pack the task actually uses.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'core-issue-order-'));
  const dbPath = path.join(dir, 'core.db');
  const core = openCore(dbPath);
  const raw = new DatabaseSync(dbPath);
  try {
    core.importScout(fixtureReports());
    const task = 'package.json declares name=demo';
    const first = core.contextPack({ task, sessionId: 's-first', platform: 'haravan' });
    const second = core.contextPack({ task, sessionId: 's-second', platform: 'haravan' });
    assert.notEqual(first.packId, second.packId, 'two sessions are two packs');

    // Pin the times so the result cannot depend on clock resolution: the re-issued pack
    // is the older row by createdAt and the newer one by lastIssuedAt.
    const pin = raw.prepare('UPDATE packs SET createdAt = ?, lastIssuedAt = ? WHERE packId = ?');
    pin.run('2020-01-01T00:00:00.000Z', '2030-01-01T00:00:00.000Z', first.packId);
    pin.run('2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z', second.packId);

    const metric = core.reuseMetric({ task });
    assert.equal(metric.packId, first.packId, 'the re-issued pack is the latest');
    assert.deepEqual(metric.injected.claimIds, first.claims.map((c) => c.claimId).sort());

    // Rows written before the column existed carry NULL and must fall back to createdAt.
    raw.prepare('UPDATE packs SET lastIssuedAt = NULL WHERE packId = ?').run(first.packId);
    assert.equal(core.reuseMetric({ task }).packId, second.packId, 'NULL lastIssuedAt falls back to createdAt');
  } finally {
    raw.close();
    core.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
test('reuseMetric deterministically tiebreaks packs with identical lastIssuedAt timestamps', () => {
  // When multiple packs for the same task tie on lastIssuedAt (or same-ms re-issue/creation),
  // reuseMetric must deterministically select the latest pack via stable tiebreaker
  // (rowid/packId), without ambiguity across sessions or platforms.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'core-tiebreak-'));
  const dbPath = path.join(dir, 'core.db');
  const core = openCore(dbPath);
  const raw = new DatabaseSync(dbPath);
  try {
    core.importScout(fixtureReports());
    const task = 'package.json declares name=demo';
    const first = core.contextPack({ task, sessionId: 's-first', platform: 'haravan' });
    const second = core.contextPack({ task, sessionId: 's-second', platform: 'shopify' });
    assert.notEqual(first.packId, second.packId, 'two sessions/platforms are two packs');

    // 1. Force identical lastIssuedAt across the two packs.
    // By insertion order, 'second' has the higher rowid.
    const pin = raw.prepare('UPDATE packs SET createdAt = ?, lastIssuedAt = ? WHERE packId = ?');
    const tiedTimestamp = '2025-06-01T12:00:00.000Z';
    pin.run('2025-01-01T00:00:00.000Z', tiedTimestamp, first.packId);
    pin.run('2025-02-01T00:00:00.000Z', tiedTimestamp, second.packId);

    // Repeated queries must deterministically return the same winning pack (stable tiebreak).
    for (let i = 0; i < 5; i++) {
      const metric = core.reuseMetric({ task });
      assert.equal(metric.packId, second.packId, 'identical lastIssuedAt tiebreaks deterministically to the latest inserted pack');
      assert.deepEqual(metric.injected.claimIds, second.claims.map((c) => c.claimId).sort());
    }

    // 2. Force identical createdAt AND identical lastIssuedAt (same-millisecond creation + re-issue).
    const pinAll = raw.prepare('UPDATE packs SET createdAt = ?, lastIssuedAt = ? WHERE task = ?');
    pinAll.run(tiedTimestamp, tiedTimestamp, task);

    for (let i = 0; i < 5; i++) {
      const metric = core.reuseMetric({ task });
      assert.equal(metric.packId, second.packId, 'identical createdAt and lastIssuedAt tiebreaks deterministically by rowid/packId');
    }

    // 3. Prove timestamp precedence: if the older row is re-issued even 1ms later, it wins over rowid.
    raw.prepare('UPDATE packs SET lastIssuedAt = ? WHERE packId = ?').run('2025-06-01T12:00:00.001Z', first.packId);
    assert.equal(core.reuseMetric({ task }).packId, first.packId, 'strictly newer lastIssuedAt wins over higher rowid');

    // 4. Invert: if second is re-issued later, second wins again.
    raw.prepare('UPDATE packs SET lastIssuedAt = ? WHERE packId = ?').run('2025-06-01T12:00:00.002Z', second.packId);
    assert.equal(core.reuseMetric({ task }).packId, second.packId, 'newer lastIssuedAt on second pack wins');
  } finally {
    raw.close();
    core.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test('namespace is recorded and backfilled across claims, cases, and decisions', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'core-ns-'));
  const dbPath = path.join(dir, 'core.db');
  const core = openCore(dbPath);
  const raw = new DatabaseSync(dbPath);
  try {
    // 1. Verify schemaVersion is bumped to the current schema
    const version = (raw.prepare("SELECT value FROM meta WHERE key = 'schemaVersion'").get() as { value: string }).value;
    assert.equal(version, String(SCHEMA_VERSION), 'schemaVersion matches SCHEMA_VERSION');

    // 2. Import scout fixtures
    core.importScout(fixtureReports());
    
    // Claims with contextPlatform='haravan' should have namespace='PLATFORM_KNOWLEDGE'
    const c1 = raw.prepare("SELECT namespace FROM claims WHERE claimId = 'c1'").get() as { namespace: string };
    assert.equal(c1.namespace, 'PLATFORM_KNOWLEDGE', 'platform-linked claim gets PLATFORM_KNOWLEDGE');

    // 3. Ingest outcome with learning loop
    const out = core.ingestOutcome({
      task: 'AntiFan desktop agent cursor stabilization',
      outcome: 'cursor click verified without focus loss',
      unitId: 'u-antifan-core',
    });
    const cCase = raw.prepare('SELECT namespace FROM cases WHERE caseId = ?').get(out.caseId) as { namespace: string };
    assert.equal(cCase.namespace, 'ANTIFAN_ENGINEERING', 'antifan engineering task gets ANTIFAN_ENGINEERING');

    // 4. Adjudicate candidate -> promoted claim inherits namespace
    core.adjudicate({ candidateId: out.candidateId, decision: 'PROMOTE', authority: 'test-qa' });
    const pClaim = raw.prepare('SELECT namespace FROM claims WHERE claimId = ?').get(`claim-${out.candidateId}`) as { namespace: string };
    assert.equal(pClaim.namespace, 'ANTIFAN_ENGINEERING', 'promoted claim inherits ANTIFAN_ENGINEERING');

    // 5. Personal principles get PERSONAL_PRACTICE
    raw.prepare(`INSERT INTO claims(claimId, unitId, statement, kind, status, extractorVersion, createdAt)
      VALUES ('c-prin-1', 'u-test', 'Never guess elided lines without reading fresh source', 'PRINCIPLE', 'ACTIVE', 'v1', ?)`).run(new Date().toISOString());
    raw.exec(NAMESPACE_BACKFILL_SQL);
    const prin = raw.prepare("SELECT namespace FROM claims WHERE claimId = 'c-prin-1'").get() as { namespace: string };
    assert.equal(prin.namespace, 'PERSONAL_PRACTICE', 'principles get PERSONAL_PRACTICE namespace');
  } finally {
    raw.close();
    core.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('same-namespace matches are ranked above cross-namespace at equal similarity', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'core-ns-rank-'));
  const dbPath = path.join(dir, 'core.db');
  const core = openCore(dbPath);
  const raw = new DatabaseSync(dbPath);
  try {
    // Seed two claims with identical text match and status, but different namespaces
    const nowStr = new Date().toISOString();
    raw.prepare(`INSERT INTO claims(claimId, unitId, statement, kind, status, extractorVersion, createdAt, namespace)
      VALUES ('claim-plat', 'u-test', 'DOM tree snapshot serialization algorithm', 'RULE', 'ACTIVE', 'v1', ?, 'PLATFORM_KNOWLEDGE')`).run(nowStr);
    raw.prepare(`INSERT INTO claims(claimId, unitId, statement, kind, status, extractorVersion, createdAt, namespace)
      VALUES ('claim-eng', 'u-test', 'DOM tree snapshot serialization algorithm', 'RULE', 'ACTIVE', 'v1', ?, 'ANTIFAN_ENGINEERING')`).run(nowStr);
    
    // Add identical dummy evidence for both so evidenceScore matches
    raw.prepare("INSERT INTO evidence(id, claimId, revision) VALUES ('ev-1', 'claim-plat', 'rev1')").run();
    raw.prepare("INSERT INTO evidence(id, claimId, revision) VALUES ('ev-2', 'claim-eng', 'rev1')").run();

    // Index in FTS
    raw.prepare("INSERT INTO claims_fts(rowid, statement, kind, unitId, claimId) VALUES (1, 'DOM tree snapshot serialization algorithm', 'RULE', 'u-test', 'claim-plat')").run();
    raw.prepare("INSERT INTO claims_fts(rowid, statement, kind, unitId, claimId) VALUES (2, 'DOM tree snapshot serialization algorithm', 'RULE', 'u-test', 'claim-eng')").run();

    // Query targeting ANTIFAN_ENGINEERING
    const hitsEng = core.query({ text: 'DOM tree snapshot', namespace: 'ANTIFAN_ENGINEERING' });
    assert.equal(hitsEng.length, 2, 'both claims match text');
    assert.equal(hitsEng[0].claimId, 'claim-eng', 'same-namespace (ANTIFAN_ENGINEERING) ranked first');
    assert.equal(hitsEng[1].claimId, 'claim-plat', 'cross-namespace (PLATFORM_KNOWLEDGE) ranked second');
    assert.ok(hitsEng[0].score > hitsEng[1].score, 'same-namespace has higher score than cross-namespace');

    // Query targeting PLATFORM_KNOWLEDGE
    const hitsPlat = core.query({ text: 'DOM tree snapshot', namespace: 'PLATFORM_KNOWLEDGE' });
    assert.equal(hitsPlat.length, 2, 'both claims match text');
    assert.equal(hitsPlat[0].claimId, 'claim-plat', 'same-namespace (PLATFORM_KNOWLEDGE) ranked first');
    assert.equal(hitsPlat[1].claimId, 'claim-eng', 'cross-namespace (ANTIFAN_ENGINEERING) ranked second');
    assert.ok(hitsPlat[0].score > hitsPlat[1].score, 'same-namespace has higher score than cross-namespace');
  } finally {
    raw.close();
    core.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('low confidence or namespace mismatch triggers explicit abstention', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'core-ns-abstain-'));
  const dbPath = path.join(dir, 'core.db');
  const core = openCore(dbPath);
  const raw = new DatabaseSync(dbPath);
  try {
    const nowStr = new Date().toISOString();
    // Seed two claims in PLATFORM_KNOWLEDGE with platform 'haravan'
    raw.prepare(`INSERT INTO claims(claimId, unitId, statement, kind, status, extractorVersion, createdAt, contextPlatform, namespace)
      VALUES ('c-har-1', 'u-har', 'Liquid template rendering engine in Haravan', 'RULE', 'ACTIVE', 'v1', ?, 'haravan', 'PLATFORM_KNOWLEDGE')`).run(nowStr);
    raw.prepare(`INSERT INTO claims(claimId, unitId, statement, kind, status, extractorVersion, createdAt, contextPlatform, namespace)
      VALUES ('c-har-2', 'u-har', 'Liquid template rendering filters in Haravan', 'RULE', 'ACTIVE', 'v1', ?, 'haravan', 'PLATFORM_KNOWLEDGE')`).run(nowStr);

    raw.prepare("INSERT INTO evidence(id, claimId, revision) VALUES ('ev-h1', 'c-har-1', 'rev1')").run();
    raw.prepare("INSERT INTO evidence(id, claimId, revision) VALUES ('ev-h2', 'c-har-2', 'rev1')").run();

    raw.prepare("INSERT INTO claims_fts(rowid, statement, kind, unitId, claimId) VALUES (1, 'Liquid template rendering engine in Haravan', 'RULE', 'u-har', 'c-har-1')").run();
    raw.prepare("INSERT INTO claims_fts(rowid, statement, kind, unitId, claimId) VALUES (2, 'Liquid template rendering filters in Haravan', 'RULE', 'u-har', 'c-har-2')").run();

    // 1. Query for the matching platform knowledge task -> does NOT abstain
    const matchedPack = core.contextPackV2({ task: 'Liquid template rendering', platform: 'haravan', namespace: 'PLATFORM_KNOWLEDGE' });
    assert.equal(matchedPack.abstained, false, 'matching platform and namespace does not abstain');
    assert.ok(['HIGH', 'MEDIUM'].includes(matchedPack.confidence), 'confidence is high or medium for matched knowledge');

    // 2. Query targeting PERSONAL_PRACTICE when only PLATFORM_KNOWLEDGE exists -> NAMESPACE_MISMATCH abstention
    const mismatchPack = core.contextPackV2({ task: 'Liquid template rendering', namespace: 'PERSONAL_PRACTICE' });
    assert.equal(mismatchPack.abstained, true, 'namespace mismatch forces abstention');
    assert.equal(mismatchPack.reasonCode, 'NAMESPACE_MISMATCH', 'reasonCode is NAMESPACE_MISMATCH');
    assert.equal(mismatchPack.confidence, 'UNKNOWN', 'confidence is UNKNOWN on abstention');
    assert.equal(mismatchPack.confidenceScore, null, 'confidenceScore is null when abstaining');

    // 3. Recommend also triggers abstention on namespace mismatch
    const mismatchRec = core.recommend({ task: 'Liquid template rendering', namespace: 'PERSONAL_PRACTICE' });
    assert.equal(mismatchRec.abstained, true, 'recommend abstains on namespace mismatch');
    assert.equal(mismatchRec.reasonCode, 'NAMESPACE_MISMATCH');
    assert.ok(mismatchRec.recommendation.startsWith('ABSTAIN: NAMESPACE_MISMATCH'));

    // 4. Low scoring match triggers LOW_CONFIDENCE abstention
    // Seed a weak claim with OBSERVED status, no evidence, older date
    raw.prepare(`INSERT INTO claims(claimId, unitId, statement, kind, status, extractorVersion, createdAt, namespace)
      VALUES ('c-weak', 'u-weak', 'quantum entanglement in electron tunneling', 'OBSERVED', 'OBSERVED', 'v1', '2020-01-01T00:00:00.000Z', 'ANTIFAN_ENGINEERING')`).run();
    raw.prepare("INSERT INTO claims_fts(rowid, statement, kind, unitId, claimId) VALUES (3, 'quantum entanglement in electron tunneling', 'OBSERVED', 'u-weak', 'c-weak')").run();

    const weakPack = core.contextPackV2({ task: 'quantum entanglement', namespace: 'ANTIFAN_ENGINEERING' });
    assert.equal(weakPack.abstained, true, 'weak low-scoring match abstains');
    assert.ok(['LOW_CONFIDENCE', 'INSUFFICIENT_EVIDENCE'].includes(weakPack.reasonCode as string), 'abstain reason is LOW_CONFIDENCE or INSUFFICIENT_EVIDENCE');
  } finally {
    raw.close();
    core.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('context pack collapses one statement re-extracted across units, query keeps every row', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'core-pack-dedupe-'));
  const dbPath = path.join(dir, 'core.db');
  const core = openCore(dbPath);
  const raw = new DatabaseSync(dbPath);
  try {
    // One boilerplate rule carried by three skills (three units, two platforms)
    // plus one distinct rule: the shape the real corpus produces, where claimId
    // is derived from unitId+statement so no two copies ever collide.
    const shared = 'Core Rules: Treat `config/settings_data.json` as read-only context by default; edit it only when the user explicitly asks or approves it in the current task.';
    const distinct = 'Core Rules: Keep `config/settings_data.json` UTF-8 and free of BOM characters.';
    const nowStr = new Date().toISOString();
    const seed = (claimId: string, unitId: string, platform: string, statement: string, rowid: number) => {
      raw.prepare(`INSERT INTO claims(claimId, unitId, statement, kind, status, extractorVersion, createdAt, contextPlatform, namespace)
        VALUES (?,?,?, 'RULE', 'ACTIVE', 'deep-analyze/1.0', ?, ?, 'PLATFORM_KNOWLEDGE')`).run(claimId, unitId, statement, nowStr, platform);
      raw.prepare("INSERT INTO evidence(id, claimId, revision) VALUES (?, ?, 'rev1')").run(`ev-${claimId}`, claimId);
      raw.prepare('INSERT INTO claims_fts(rowid, statement, kind, unitId, claimId) VALUES (?,?,?,?,?)').run(rowid, statement, 'RULE', unitId, claimId);
    };
    seed('c-copy-a', 'u-a', 'haravan', shared, 1);
    seed('c-copy-b', 'u-b', 'haravan', shared, 2);
    seed('c-copy-c', 'u-c', 'generic-liquid', shared, 3);
    seed('c-other', 'u-d', 'haravan', distinct, 4);

    // Raw retrieval stays truthful: three rows, three pieces of evidence.
    const hits = core.query({ text: 'settings_data.json read-only', namespace: 'PLATFORM_KNOWLEDGE' });
    assert.equal(hits.filter((h) => String(h.statement).includes('read-only context by default')).length, 3, 'query returns every stored copy');

    // The pack spends its budget on DISTINCT facts, and says how many copies it stood for.
    const pack = core.contextPack({ task: 'settings_data.json', namespace: 'PLATFORM_KNOWLEDGE', limit: 2 });
    assert.equal(pack.claims.length, 2, 'two slots, two distinct statements');
    const collapsed = pack.claims.find((c) => String(c.statement).includes('read-only context by default')) as
      | { duplicateCount: number; alsoInUnitIds: string[]; contextPlatforms: string[] }
      | undefined;
    assert.ok(collapsed, 'the shared rule is present once');
    assert.equal(collapsed.duplicateCount, 3, 'multiplicity is recorded, not hidden');
    assert.deepEqual(collapsed.alsoInUnitIds.sort(), ['u-a', 'u-b', 'u-c'], 'every contributing unit is named');
    assert.deepEqual(collapsed.contextPlatforms.sort(), ['generic-liquid', 'haravan'], 'platforms merge into the kept row');
    assert.ok(pack.claims.some((c) => String(c.statement).includes('UTF-8')), 'the distinct fact is not crowded out');
  } finally {
    raw.close();
    core.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Retrieval hygiene: what reaches the FTS expression, and in what order results
// come back. Measured on the live corpus before this: the marker token `#1,`
// matched 1977 claims, `[Image` 532, `và` 432 — the AND form matched nothing, so
// every pack was built from an OR pool of 2695/2754/607/593 rows.
// ---------------------------------------------------------------------------

test('retrieval terms are content words, emitted as prefix matches', () => {
  // The observed prompt: attachment marker, Vietnamese function words, and two
  // content words across a diacritic/no-diacritic mix.
  assert.deepEqual(
    buildFtsTerms('Mất luôn chữ Google? [Image #1, 1568x882] WebContent bị gì rồi'),
    ['Mất', 'chữ', 'Google', 'WebContent'],
    'marker, numerals and function words never become terms',
  );
  assert.deepEqual(buildFtsTerms('màu mặc định bị lỗi rồi'), ['màu', 'mặc', 'định', 'lỗi'], 'content words survive');
  assert.deepEqual(buildFtsTerms('Đây nữa, và nhé'), [], 'a function-only prompt carries no term');
  assert.deepEqual(buildFtsTerms('Google google GOOGLE'), ['Google'], 'fold-equal duplicates collapse');
  assert.equal(ftsExpression(['webcontent'], 'AND'), '"webcontent"*', 'terms are prefix matches');
  assert.equal(ftsExpression(['a"b', 'c'], 'OR'), '"a""b"* OR "c"*', 'quotes inside a term stay escaped');
  assert.equal(contentCoverage('WebContentsView keeps the page opaque', ['webcontent', 'opaque']), 2, 'coverage counts folded hits');
});

test('a very long prompt yields a bounded term list that keeps the specific words', () => {
  const filler = Array.from({ length: 5000 }, (_, i) => `w${i}x`).join(' ');
  const terms = buildFtsTerms(`${filler} WebContentsView hibernation`);
  assert.equal(terms.length, MAX_RETRIEVAL_TERMS, 'term count is capped');
  assert.ok(terms.includes('WebContentsView') && terms.includes('hibernation'), 'long specific words survive the cap');
  assert.equal(buildFtsTerms('màu mặc định').length, 3, 'a short prompt is untouched');
});

test('a function word cannot retrieve a claim, and a prefix reaches a longer token', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'core-hygiene-'));
  const dbPath = path.join(dir, 'core.db');
  const core = openCore(dbPath);
  const raw = new DatabaseSync(dbPath);
  try {
    const nowStr = new Date().toISOString();
    const seed = (claimId: string, rowid: number, statement: string) => {
      raw.prepare(`INSERT INTO claims(claimId, unitId, statement, kind, status, extractorVersion, createdAt)
        VALUES (?, 'u-hyg', ?, 'RULE', 'ACTIVE', 'v1', ?)`).run(claimId, statement, nowStr);
      raw.prepare("INSERT INTO evidence(id, claimId, revision) VALUES (?, ?, 'rev1')").run(`ev-${claimId}`, claimId);
      raw.prepare('INSERT INTO claims_fts(rowid, statement, kind, unitId, claimId) VALUES (?,?,?,?,?)').run(rowid, statement, 'RULE', 'u-hyg', claimId);
    };
    seed('c-noise', 1, 'đây nữa bị rồi và nhé');
    seed('c-real', 2, 'WebContentsView paints the page background');

    const hits = core.query({ text: 'Mất luôn chữ Google? [Image #1, 1568x882] WebContent bị gì rồi' });
    assert.deepEqual(hits.map((h) => h.claimId), ['c-real'], 'the prefix term reaches WebContentsView, the function words retrieve nothing');

    assert.deepEqual(core.query({ text: 'và nhé' }), [], 'a termless prompt retrieves nothing rather than the newest rows');
    // A prompt that is only an attachment marker names nothing either, and its raw
    // text is not empty: the termless branch is the one that has to hold there.
    assert.deepEqual(buildFtsTerms('[Image #1, 1919x1039]'), [], 'a marker-only prompt yields no term');
    assert.deepEqual(core.query({ text: '[Image #1, 1919x1039]' }), [], 'and retrieves nothing, without throwing');
    assert.ok(core.query({ text: '' }).length >= 1, 'no text still lists recent claims (unchanged)');
  } finally {
    raw.close();
    core.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a claim carrying more of the request outranks a better-evidenced claim that carries less', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'core-coverage-rank-'));
  const dbPath = path.join(dir, 'core.db');
  const core = openCore(dbPath);
  const raw = new DatabaseSync(dbPath);
  try {
    const nowStr = new Date().toISOString();
    // No claim carries every term, so retrieval falls back to the OR pool — the
    // one pool where two rows can differ in how much of the request they answer.
    // The thin row (two terms) is weak evidence; the richer row's competitor
    // (one term) is PROMOTED with three anchors.
    raw.prepare(`INSERT INTO claims(claimId, unitId, statement, kind, status, extractorVersion, createdAt)
      VALUES ('c-two', 'u-cov', 'canvas fill override on the tab host', 'RULE', 'OBSERVED', 'v1', ?)`).run(nowStr);
    raw.prepare(`INSERT INTO claims(claimId, unitId, statement, kind, status, extractorVersion, createdAt)
      VALUES ('c-one', 'u-cov', 'canvas sizing rules for the theme grid', 'RULE', 'PROMOTED', 'v1', ?)`).run(nowStr);
    for (const [claimId, rowid, statement] of [
      ['c-two', 1, 'canvas fill override on the tab host'],
      ['c-one', 2, 'canvas sizing rules for the theme grid'],
    ] as const) {
      raw.prepare('INSERT INTO claims_fts(rowid, statement, kind, unitId, claimId) VALUES (?,?,?,?,?)').run(rowid, statement, 'RULE', 'u-cov', claimId);
    }
    for (const ev of ['ev-1', 'ev-2', 'ev-3']) raw.prepare("INSERT INTO evidence(id, claimId, revision) VALUES (?, 'c-one', 'rev1')").run(ev);
    raw.prepare("INSERT INTO evidence(id, claimId, revision) VALUES ('ev-two', 'c-two', 'rev1')").run();

    const hits = core.query({ text: 'canvas background fill' });
    assert.equal(hits.length, 2, 'the OR pool holds both partial answers');
    assert.equal(hits[0].claimId, 'c-two', 'the claim carrying canvas AND fill outranks the PROMOTED claim carrying one term');
    assert.equal(hits[1].claimId, 'c-one', 'the better-evidenced single-term claim follows');
  } finally {
    raw.close();
    core.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Project scope: a pack is issued FOR a project root, and its identity says so.
// Same task text under two roots used to collapse into one pack row.
// ---------------------------------------------------------------------------

test('resolveScope maps a project root to the units under it, longest suffix first', () => {
  const dir = fixtureReports();
  const core = openCore(path.join(dir, 'core.db'));
  core.importScout(dir);
  assert.deepEqual(core.resolveScope('E:\\Work\\apps\\demo'), { key: 'apps/demo', unitIds: ['u-test'] }, 'absolute root matches the store-relative path');
  assert.deepEqual(core.resolveScope('E:\\Work\\apps\\demo\\packages\\super-core'), { key: 'apps/demo', unitIds: ['u-test'] }, 'a nested root falls back to the project that contains it');
  assert.deepEqual(core.resolveScope('E:\\Work\\apps'), { key: 'apps', unitIds: ['u-other', 'u-test'] }, 'a parent root covers every project under it');
  assert.equal(core.resolveScope('E:\\Work\\nowhere'), null, 'a root with no units under it does not scope');
  assert.equal(core.resolveScope(''), null, 'an empty scope does not scope');
  core.close();
});

test('a pack is scoped to the caller project and its identity does not collide across roots', () => {
  const dir = fixturePlatforms();
  const core = openCore(path.join(dir, 'core.db'));
  core.importScout(dir);
  const task = 'settings schema rule';
  const har = core.contextPack({ task, scope: 'E:\\Work\\themes\\har', limit: 4 });
  const sapo = core.contextPack({ task, scope: 'E:\\Work\\themes\\sapo', limit: 4 });
  const unscoped = core.contextPack({ task, limit: 4 });

  assert.equal(har.scopeKey, 'themes/har', 'the pack records the scope it was issued for');
  assert.equal(har.scopeUnitCount, 1, 'the scope resolves to the project unit');
  assert.equal(har.claims[0].unitId, 'u-har', 'the project cannot be crowded out by the rest of the store');
  assert.notEqual(har.packId, sapo.packId, 'the same task in two roots is two packs');
  assert.notEqual(har.packId, unscoped.packId, 'a scoped pack is not the store-wide pack');
  assert.ok(sapo.claims.some((c) => c.unitId === 'u-sapo'), 'the other root still resolves its own unit');
  assert.ok(!har.claims.some((c) => c.unitId === 'u-gen'), 'out-of-scope claims do not lead the pack');

  const rows = new DatabaseSync(path.join(dir, 'core.db')).prepare('SELECT packId, scopeKey FROM packs').all() as Array<{ packId: string; scopeKey: string | null }>;
  assert.deepEqual(
    rows.map((r) => r.scopeKey).sort(),
    [null, 'themes/har', 'themes/sapo'],
    'every issued pack names its scope (store-wide packs stay null)',
  );
  core.close();
});

test('a claim cited by many anchors is returned with a bounded anchor list and its true count', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'core-evidence-cap-'));
  const dbPath = path.join(dir, 'core.db');
  const core = openCore(dbPath);
  const raw = new DatabaseSync(dbPath);
  try {
    const nowStr = new Date().toISOString();
    const seed = (claimId: string, rowid: number, statement: string, anchors: number) => {
      raw.prepare(`INSERT INTO claims(claimId, unitId, statement, kind, status, extractorVersion, createdAt)
        VALUES (?, 'u-cap', ?, 'RULE', 'OBSERVED', 'v1', ?)`).run(claimId, statement, nowStr);
      raw.prepare('INSERT INTO claims_fts(rowid, statement, kind, unitId, claimId) VALUES (?,?,?,?,?)').run(rowid, statement, 'RULE', 'u-cap', claimId);
      for (let i = 0; i < anchors; i++) {
        raw.prepare("INSERT INTO evidence(id, claimId, revision, path) VALUES (?, ?, 'rev1', ?)").run(`ev-${claimId}-${i}`, claimId, `annotations/${i}.md`);
      }
    };
    // One boilerplate rule cited by every annotation file, one ordinary rule.
    seed('c-cited', 1, 'gate workflow validates tool schemas before invocation', 400);
    seed('c-plain', 2, 'gate workflow names the owning file', 2);

    const pack = core.contextPack({ task: 'gate workflow', limit: 5 });
    const cited = pack.claims.find((c) => c.claimId === 'c-cited');
    const plain = pack.claims.find((c) => c.claimId === 'c-plain');
    assert.ok(cited && plain, 'both claims reach the pack');
    assert.equal(cited.evidenceCount, 400, 'the pack reports how many anchors the claim really has');
    assert.ok(cited.evidence.length <= 5, `inline anchors are bounded, got ${cited.evidence.length}`);
    assert.ok(JSON.stringify(pack).length < 20_000, 'a heavily cited claim no longer inflates the pack');
    assert.equal(plain.evidenceCount, 2);
    assert.equal(plain.evidence.length, 2, 'a claim under the bound keeps every anchor');
  } finally {
    raw.close();
    core.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('provenance folded into a principle by a repeat observation survives reopening the store', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'core-principle-reopen-'));
  const dbPath = path.join(dir, 'core.db');
  try {
    const first = openCore(dbPath);
    const { principleId } = first.recordPrinciple({ statement: 'Verify before claiming done', source: 'skills/a/SKILL.md' });
    first.recordPrinciple({ statement: 'verify before   claiming done', source: 'skills/b/SKILL.md' });
    first.close();

    // Reopening runs consolidation; it must keep what the merge recorded.
    const reopened = openCore(dbPath);
    reopened.close();
    const raw = new DatabaseSync(dbPath);
    try {
      const rows = raw.prepare('SELECT principleId, source, derivedFrom FROM principles').all();
      assert.equal(rows.length, 1, 'the repeat observation stays one principle');
      const row = rows[0];
      assert.equal(row.principleId, principleId);
      assert.equal(row.source, 'skills/a/SKILL.md');
      assert.deepEqual(JSON.parse(String(row.derivedFrom)), ['skills/a/SKILL.md', 'skills/b/SKILL.md'], 'both observations keep their provenance');
    } finally {
      raw.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a merge flattens list-shaped provenance and leaves nothing for the next open to rewrite', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'core-principle-merge-'));
  const dbPath = path.join(dir, 'core.db');
  try {
    const core = openCore(dbPath);
    const { principleId } = core.recordPrinciple({ statement: 'Prefer boring designs', derivedFrom: JSON.stringify(['skills/x.md', 'skills/y.md']) });
    core.recordPrinciple({ statement: 'prefer boring designs', source: 'skills/s.md', derivedFrom: JSON.stringify(['skills/y.md', 'skills/z.md']) });
    core.close();

    const raw = new DatabaseSync(dbPath);
    try {
      const row = raw.prepare('SELECT principleId, source, derivedFrom FROM principles').get() as { principleId: string; source: string; derivedFrom: string };
      assert.equal(row.principleId, principleId);
      assert.equal(row.source, 'skills/s.md', 'a bare keeper adopts the first source it is given');
      assert.deepEqual(JSON.parse(row.derivedFrom), ['skills/s.md', 'skills/x.md', 'skills/y.md', 'skills/z.md'], 'an incoming JSON list is flattened, never nested');

      // Consolidation on the next open recomputes derivedFrom from the same
      // anchors; a merge that wrote a non-canonical shape gets rewritten here.
      openCore(dbPath).close();
      const after = raw.prepare('SELECT principleId, source, derivedFrom FROM principles').get();
      assert.deepEqual({ ...after }, { ...row }, 'the next open finds the merged row already canonical');
    } finally {
      raw.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('principles.jsonl import skips lines without provenance and still imports the rest', () => {
  const dir = fixtureReports();
  fs.writeFileSync(path.join(dir, 'principles.jsonl'), [
    JSON.stringify({ statement: 'Anchored by source', source: 'skills/a/SKILL.md' }),
    JSON.stringify({ statement: 'Anchored by list', derivedFrom: ['skills/b.md'] }),
    JSON.stringify({ statement: 'No provenance at all' }),
    JSON.stringify({ statement: 'Empty provenance', source: '  ', derivedFrom: '[]' }),
  ].join('\n') + '\n');
  const dbPath = path.join(dir, 'core.db');
  const core = openCore(dbPath);
  const raw = new DatabaseSync(dbPath);
  try {
    const res = core.importScout(dir);
    assert.equal(res.unanchoredPrinciples, 2, 'the two unanchored lines are counted, not stored');
    const statements = raw.prepare('SELECT statement FROM principles ORDER BY statement').all().map((r) => String(r.statement));
    assert.deepEqual(statements, ['Anchored by list', 'Anchored by source']);
    assert.equal(core.checkPhaseGate('v4', 'principles').passed, true, 'the import leaves the principles gate green');
  } finally {
    raw.close();
    core.close();
  }
});

test('a principle with no provenance is refused and a later sourced repeat anchors an orphan row', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'core-principle-provenance-'));
  const dbPath = path.join(dir, 'core.db');
  try {
    const core = openCore(dbPath);
    for (const bad of [{}, { source: '' }, { source: '   ' }, { derivedFrom: '[]' }, { source: ' ', derivedFrom: '' }]) {
      assert.throws(() => core.recordPrinciple({ statement: 'Always cite where a lesson came from', ...bad }), /PRINCIPLE_PROVENANCE_REQUIRED/, `refused: ${JSON.stringify(bad)}`);
    }
    assert.equal(core.principles().length, 0, 'a refused principle leaves nothing behind');
    assert.equal(core.checkPhaseGate('v4', 'principles').passed, true, 'an empty store passes the principles gate');

    // A row that already exists without provenance (written before the refusal) is repaired by a sourced repeat.
    const raw = new DatabaseSync(dbPath);
    try {
      raw.prepare("INSERT INTO principles(principleId,statement,source,derivedFrom,status,createdAt,statementHash) VALUES ('prin-legacy','Legacy lesson',NULL,'[]','OBSERVED','2026-11-03T00:00:00.000Z',?)")
        .run(crypto.createHash('sha1').update('legacy lesson').digest('hex'));
      assert.equal(core.checkPhaseGate('v4', 'principles').passed, false, 'the orphan row fails the gate');
      const { principleId } = core.recordPrinciple({ statement: 'legacy   lesson', source: ' unverified-legacy:origin ' });
      assert.equal(principleId, 'prin-legacy', 'the repeat folds into the orphan instead of adding a second row');
      const row = raw.prepare('SELECT source, derivedFrom FROM principles WHERE principleId = ?').get('prin-legacy') as { source: string; derivedFrom: string };
      assert.equal(row.source, 'unverified-legacy:origin', 'the stored source is trimmed');
      assert.deepEqual(JSON.parse(row.derivedFrom), ['unverified-legacy:origin']);
      assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM principles').get()!.n, 1, 'no second row was added');
      assert.equal(core.checkPhaseGate('v4', 'principles').passed, true, 'the repaired row passes the gate');
    } finally {
      raw.close();
    }
    core.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// A pack over a store whose claims are anchored in three kinds of file: a source file, a plans
// report and a scratch note, plus a claim with no anchor at all.
function fixtureSourceDirs() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'core-srcdirs-'));
  fs.mkdirSync(path.join(dir, 'units', 'u-src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'project-register.json'), JSON.stringify({
    runId: 't', units: [{ unitId: 'u-src', rootId: 'work-root', relPath: 'apps\\demo', kind: 'package', disposition: 'ELIGIBLE', parentId: null, markers: [] }],
  }));
  fs.writeFileSync(path.join(dir, 'skills-register.json'), JSON.stringify({ skills: [] }));
  const entry = (entryId: string, rel: string) => JSON.stringify({ entryId, relPath: rel, path: `E:\\Work\\${rel}`, size: 1, mtime: '2026-01-01T00:00:00Z', sha256: entryId, disposition: 'ANALYZED_WITH_CLAIMS', observedAt: '2026-01-01T00:00:00Z' });
  fs.writeFileSync(path.join(dir, 'units', 'u-src', 'content-ledger.jsonl'), [
    entry('e-src', 'apps\\demo\\src\\widget.ts'),
    entry('e-plan', 'apps\\demo\\plans\\260101-widget\\plan.md'),
    entry('e-scratch', 'scratch\\widget-notes.md'),
    entry('e-plans-old', 'apps\\demo\\plans-old\\widget.md'),
  ].join('\n') + '\n');
  const claim = (claimId: string, statement: string, entryIds: string[]) => JSON.stringify({
    claimId, unitId: 'u-src', statement, kind: 'RULE', status: 'OBSERVED', extractorVersion: 't', context: {},
    evidenceRefs: entryIds.map((entryId) => ({ entryId, revision: 'r', path: entryId, anchor: 'a' })),
  });
  fs.writeFileSync(path.join(dir, 'units', 'u-src', 'claims.jsonl'), [
    claim('c-src', 'widget renders from the source file', ['e-src']),
    claim('c-plan', 'widget plan report says rewrite it', ['e-plan']),
    claim('c-scratch', 'widget scratch note says retry', ['e-scratch']),
    claim('c-mixed', 'widget fact seen in the plan and in source', ['e-plan', 'e-src']),
    claim('c-lookalike', 'widget fact from the plans-old folder', ['e-plans-old']),
    claim('c-bare', 'widget fact with no anchor', []),
  ].join('\n') + '\n');
  return dir;
}

test('excludeSourceDirs drops claims anchored only under those directories, keeps mixed, bare and look-alike ones', () => {
  const dir = fixtureSourceDirs();
  const core = openCore(path.join(dir, 'core.db'));
  try {
    core.importScout(dir);
    const ids = (opts: { excludeSourceDirs?: string[] }) => core.query({ text: 'widget', limit: 50, ...opts }).map((c) => c.claimId).sort();
    assert.deepEqual(ids({}), ['c-bare', 'c-lookalike', 'c-mixed', 'c-plan', 'c-scratch', 'c-src']);
    assert.deepEqual(ids({ excludeSourceDirs: ['plans', 'scratch'] }), ['c-bare', 'c-lookalike', 'c-mixed', 'c-src']);
    assert.deepEqual(ids({ excludeSourceDirs: ['scratch'] }), ['c-bare', 'c-lookalike', 'c-mixed', 'c-plan', 'c-src']);
    assert.deepEqual(ids({ excludeSourceDirs: ['bad name;drop', '%'] }), ['c-bare', 'c-lookalike', 'c-mixed', 'c-plan', 'c-scratch', 'c-src'], 'names that are not plain segments are ignored');
    const pack = core.contextPack({ task: 'widget', excludeSourceDirs: ['plans', 'scratch'] });
    assert.ok(!pack.claims.some((c) => c.claimId === 'c-plan' || c.claimId === 'c-scratch'));
  } finally {
    core.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('minScore keeps weak claims out of a pack and an empty pack is still a pack', () => {
  const dir = fixtureSourceDirs();
  const core = openCore(path.join(dir, 'core.db'));
  try {
    core.importScout(dir);
    const open = core.contextPack({ task: 'widget' });
    assert.ok(open.claims.length > 0);
    // Scores include a recency term, so two packs built moments apart differ in the last digits:
    // the threshold sits a clear margin below the best score instead of on it.
    const top = Math.max(...open.claims.map((c) => c.score));
    const floor = top - 0.05;
    const mid = core.contextPack({ task: 'widget', minScore: floor });
    assert.ok(mid.claims.length >= 1 && mid.claims.every((c) => c.score >= floor));
    assert.equal(core.contextPack({ task: 'widget', minScore: 0 }).claims.length, open.claims.length, 'default and 0 are the same');
    const none = core.contextPack({ task: 'widget', minScore: 1 });
    assert.equal(none.claims.length, 0, 'nothing reaches a perfect score');
    assert.ok(typeof none.packId === 'string' && none.packId.length > 0, 'the pack identity is still issued');
    assert.ok(Array.isArray(none.conflicts) && Array.isArray(none.unknowns));
    const same = core.contextPack({ task: 'widget', minScore: Number.NaN });
    assert.equal(same.claims.length, open.claims.length, 'a non-numeric minScore is ignored');
  } finally {
    core.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function pragmaInt(db: DatabaseSync, name: string): number {
  const row = db.prepare(`PRAGMA ${name}`).get();
  return Number(row?.[name]);
}
// Opening a store that is already at the current schema must be a read-only act:
// every proxy and the desktop app open the same file, and a write per open both
// stalls the opener (WAL commit) and bumps `data_version` for every other holder.
test('opening an already-prepared store commits nothing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'core-open-ro-'));
  const file = path.join(dir, 'core.db');
  const first = openCore(file);
  first.close();

  const witness = new DatabaseSync(file);
  const before = pragmaInt(witness, 'data_version');
  const second = openCore(file);
  const afterOpen = pragmaInt(witness, 'data_version');
  const foreignKeys = pragmaInt(second['db'], 'foreign_keys');
  second.close();
  witness.close();
  assert.equal(foreignKeys, 1, 'a store opened through the stamped path still enforces foreign keys on its connection');
  assert.equal(afterOpen, before, 'the second open of a prepared store must not commit a transaction');
});

// A store written by a build that never stamped it (user_version 0) still gets the
// full preparation once, and is stamped so the next open is cheap.
test('an unstamped store is prepared on open and stamped afterwards', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'core-open-stamp-'));
  const file = path.join(dir, 'core.db');
  openCore(file).close();

  const raw = new DatabaseSync(file);
  raw.exec('PRAGMA user_version = 0');
  // A duplicate principle written while the store carried no stamp: preparation must fold it.
  raw.prepare('INSERT INTO principles(principleId, statement, createdAt) VALUES (?,?,?)').run('p-a', 'Always read before editing', '2026-01-01T00:00:00Z');
  raw.prepare('INSERT INTO principles(principleId, statement, createdAt) VALUES (?,?,?)').run('p-b', 'always read   before editing', '2026-01-02T00:00:00Z');
  raw.close();

  const core = openCore(file);
  const listed = core.principles({});
  core.close();
  assert.equal(listed.filter((p) => p.principleId === 'p-a' || p.principleId === 'p-b').length, 1, 'duplicate normalized principles are folded on the preparing open');

  const check = new DatabaseSync(file);
  const stamp = pragmaInt(check, 'user_version');
  check.close();
  assert.notEqual(stamp, 0, 'the preparing open leaves a stamp');
});

// The stamp is derived from the preparation text, so a store stamped by a build with a different
// schema (or an old stamp) is prepared again and gets whatever that DDL adds.
test('a store carrying a stale stamp is prepared again on open', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'core-open-stale-'));
  const file = path.join(dir, 'core.db');
  openCore(file).close();

  const raw = new DatabaseSync(file);
  raw.exec('DROP INDEX idx_claims_unit');
  raw.exec('PRAGMA user_version = 1');
  raw.close();

  openCore(file).close();
  const check = new DatabaseSync(file);
  const restored = check.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_claims_unit'").all();
  check.close();
  assert.equal(restored.length, 1, 'a stale stamp must not hide a missing schema object');
});

function countUpdateRuns(core: Core, fn: () => void): number {
  const handle = (core as unknown as { db: DatabaseSync }).db;
  const original = handle.prepare.bind(handle);
  let n = 0;
  handle.prepare = ((sql: string) => {
    const stmt = original(sql);
    if (!/^\s*UPDATE/i.test(sql)) return stmt;
    const run = stmt.run.bind(stmt);
    stmt.run = ((...args: never[]) => { n++; return run(...args); }) as typeof stmt.run;
    return stmt;
  }) as typeof handle.prepare;
  try { fn(); } finally { handle.prepare = original; }
  return n;
}

test('revoke by path matches evidence that has no ledger entry, and marks every matching claim in one statement', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'core-revoke-path-'));
  const dbPath = path.join(dir, 'core.db');
  const core = openCore(dbPath);
  const raw = new DatabaseSync(dbPath);
  try {
    const nowStr = new Date().toISOString();
    const statusOf = (claimId: string) => (raw.prepare('SELECT status FROM claims WHERE claimId = ?').get(claimId) as { status: string }).status;
    const seed = (claimId: string, evidencePath: string | null, entryId: string | null) => {
      raw.prepare(`INSERT INTO claims(claimId, unitId, statement, kind, status, extractorVersion, createdAt)
        VALUES (?, 'u-src', ?, 'RULE', 'OBSERVED', 'v1', ?)`).run(claimId, `statement of ${claimId}`, nowStr);
      raw.prepare('INSERT INTO evidence(id, claimId, entryId, revision, path) VALUES (?, ?, ?, ?, ?)').run(`ev-${claimId}`, claimId, entryId, 'r1', evidencePath);
    };
    for (let i = 0; i < 25; i++) seed(`c-path-${i}`, 'E:\\x\\shared.md', null);
    seed('c-other', 'E:\\x\\other.md', null);
    // Reaches its claim only through the artifact ledger: the evidence path differs from the artifact path.
    raw.prepare('INSERT INTO units(unitId,rootId,relPath,kind,disposition,parentId,markers,dossierPath) VALUES (?,?,?,?,?,?,?,?)')
      .run('u-src', 'work-root', 'src', 'package', 'ELIGIBLE', null, '[]', 'reports/units/u-src/dossier.md');
    raw.prepare('INSERT INTO artifacts(entryId,unitId,rootId,relPath,absPath,type,size,mtime,sha256,contentPolicy,disposition,reason,coverage,observedAt) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run('e-ledger', 'u-src', 'work-root', 'led.md', 'E:\\x\\ledger.md', 'file', 1, null, 'h', 'ALLOWED', 'ANALYZED_WITH_CLAIMS', null, null, nowStr);
    seed('c-ledger', 'unrelated', 'e-ledger');

    let result: { revoked: number } | undefined;
    const updates = countUpdateRuns(core, () => { result = core.revoke({ path: 'E:\\x\\shared.md' }); });
    assert.equal(result?.revoked, 25);
    assert.equal(updates, 1, 'one UPDATE statement runs, not one per claim');
    assert.equal(statusOf('c-path-0'), 'REVOKED');
    assert.equal(statusOf('c-path-24'), 'REVOKED');
    assert.equal(statusOf('c-other'), 'OBSERVED');

    assert.deepEqual(core.revoke({ path: 'E:\\x\\ledger.md' }), { revoked: 1 });
    assert.equal(statusOf('c-ledger'), 'REVOKED', 'the artifact absPath arm still matches');
    assert.deepEqual(core.revoke({ path: 'E:\\x\\none.md' }), { revoked: 0 });
    assert.throws(() => core.revoke({}), /revoke requires entryId or path/);
    assert.deepEqual(core.invalidate({ entryId: 'e-ledger' }), { invalidated: 1 });
    assert.equal(statusOf('c-ledger'), 'STALE_SOURCE_CHANGED');
  } finally {
    raw.close();
    core.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an entryId-only call does not match evidence with an empty path', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'core-empty-path-'));
  const dbPath = path.join(dir, 'core.db');
  const core = openCore(dbPath);
  const raw = new DatabaseSync(dbPath);
  try {
    raw.prepare(`INSERT INTO claims(claimId, unitId, statement, kind, status, extractorVersion, createdAt)
      VALUES ('c-empty', 'u-x', 'evidence with an empty path', 'RULE', 'OBSERVED', 'v1', ?)`).run(new Date().toISOString());
    raw.prepare("INSERT INTO evidence(id, claimId, entryId, revision, path) VALUES ('ev-empty', 'c-empty', NULL, 'r1', '')").run();
    assert.deepEqual(core.invalidate({ entryId: 'x' }), { invalidated: 0 });
    assert.deepEqual(core.revoke({ entryId: 'x' }), { revoked: 0 });
    assert.equal((raw.prepare("SELECT status FROM claims WHERE claimId = 'c-empty'").get() as { status: string }).status, 'OBSERVED');
  } finally {
    raw.close();
    core.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the packs, conflicts and evidence lookups are served by indexes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'core-indexes-'));
  const dbPath = path.join(dir, 'core.db');
  openCore(dbPath).close();
  const raw = new DatabaseSync(dbPath);
  try {
    const plan = (sql: string) => (raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>).map((r) => r.detail).join(' | ');
    assert.match(plan("SELECT packId, claimIdsJson FROM packs WHERE task = 't' ORDER BY COALESCE(lastIssuedAt, createdAt) DESC LIMIT 1"), /USING INDEX idx_packs_task/);
    assert.match(plan("SELECT * FROM conflicts WHERE state = 'UNRESOLVED' AND platform = 'sapo' LIMIT 50"), /USING (COVERING )?INDEX idx_conflicts_state_platform/);
    assert.match(plan("SELECT claimId FROM evidence WHERE path = 'p'"), /USING (COVERING )?INDEX idx_evidence_path/);
  } finally {
    raw.close();
  }
});

// Every v4 JSONL table as importScout reads it: file, table and the [column, line field] pairs; the first pair is the key.
const V4_JSONL_TABLES: Array<[string, string, Array<[string, string]>]> = [
  ['experience-nodes', 'experience_nodes', [['nodeId', 'nodeId'], ['kind', 'kind'], ['refId', 'refId'], ['label', 'label'], ['context', 'context'], ['createdAt', 'createdAt']]],
  ['experience-edges', 'experience_edges', [['edgeId', 'edgeId'], ['fromNodeId', 'fromNodeId'], ['toNodeId', 'toNodeId'], ['kind', 'kind'], ['evidence', 'evidence'], ['createdAt', 'createdAt']]],
  ['anti-patterns', 'anti_patterns', [['patternId', 'patternId'], ['name', 'name'], ['whatNotToDo', 'whatNotToDo'], ['symptoms', 'symptoms'], ['evidence', 'evidence'], ['affectedPlatform', 'affectedPlatform'], ['replacement', 'replacement'], ['status', 'status'], ['createdAt', 'createdAt']]],
  ['workarounds', 'workarounds', [['workaroundId', 'workaroundId'], ['problem', 'problem'], ['condition', 'condition'], ['solution', 'solution'], ['reason', 'reason'], ['platform', 'platform'], ['version', 'version'], ['evidence', 'evidence'], ['stillValid', 'stillValid'], ['createdAt', 'createdAt']]],
  ['fix-patterns', 'fix_patterns', [['fixId', 'fixId'], ['before', 'before'], ['after', 'after'], ['why', 'why'], ['evidence', 'evidence'], ['lesson', 'lesson'], ['platform', 'platform'], ['createdAt', 'createdAt']]],
  ['hidden-requirements', 'hidden_requirements', [['reqId', 'reqId'], ['task', 'task'], ['explicitReq', 'explicitReq'], ['inferredReq', 'inferredReq'], ['likelihood', 'likelihood'], ['evidence', 'evidence'], ['createdAt', 'createdAt']]],
  ['commercial-intel', 'commercial_intel', [['intelId', 'intelId'], ['taskType', 'taskType'], ['quote', 'quote'], ['scope', 'scope'], ['estimate', 'estimate'], ['actual', 'actual'], ['risk', 'risk'], ['revisionCount', 'revisionCount'], ['createdAt', 'createdAt']]],
  ['tool-intel', 'tool_intel', [['toolId', 'toolId'], ['name', 'name'], ['problemSolved', 'problemSolved'], ['workflowStage', 'workflowStage'], ['inputs', 'inputs'], ['outputs', 'outputs'], ['failureModes', 'failureModes'], ['timeSaved', 'timeSaved'], ['maintenanceCost', 'maintenanceCost'], ['roi', 'roi'], ['usageFrequency', 'usageFrequency'], ['status', 'status'], ['createdAt', 'createdAt']]],
  ['archetypes', 'archetypes', [['archetypeId', 'archetypeId'], ['name', 'name'], ['platform', 'platform'], ['maturityLevel', 'maturityLevel'], ['evidenceJson', 'evidence'], ['createdAt', 'createdAt']]],
  ['platform-semantics', 'platform_semantics', [['semanticId', 'semanticId'], ['platform', 'platform'], ['semanticRole', 'semanticRole'], ['propertyName', 'propertyName'], ['cssFact', 'cssFact'], ['semanticTruth', 'semanticTruth'], ['evidence', 'evidence'], ['createdAt', 'createdAt']]],
  ['practice-parity', 'practice_parity', [['parityId', 'parityId'], ['practice', 'practice'], ['declared', 'declared'], ['observed', 'observed'], ['gap', 'gap'], ['evidence', 'evidence'], ['createdAt', 'createdAt']]],
  ['skill-versions', 'skill_versions', [['versionId', 'versionId'], ['skillId', 'skillId'], ['version', 'version'], ['failure', 'failure'], ['fix', 'fix'], ['production', 'production'], ['createdAt', 'createdAt']]],
];
const V4_NUMERIC_FIELDS = new Set(['stillValid', 'quote', 'estimate', 'actual', 'revisionCount', 'timeSaved', 'maintenanceCost', 'roi', 'maturityLevel']);

// Every field of every line carries a value unique to its position and line, so a column bound to the wrong field cannot pass.
function v4JsonlValue(table: string, field: string, position: number, line: number): string | number | string[] {
  if (V4_NUMERIC_FIELDS.has(field)) return (position + 1) * 10 + line;
  if (table === 'archetypes' && field === 'evidence') return [`evidence-${line}`];
  return `${field}-${position}-${line}`;
}

function fixtureV4Jsonl(lines: number) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'core-v4-jsonl-'));
  fs.writeFileSync(path.join(dir, 'project-register.json'), JSON.stringify({ runId: 't', units: [] }));
  fs.writeFileSync(path.join(dir, 'skills-register.json'), JSON.stringify({ skills: [] }));
  for (const [file, table, cols] of V4_JSONL_TABLES) {
    const rows: string[] = [];
    for (let line = 1; line <= lines; line++) {
      const row: Record<string, unknown> = {};
      cols.forEach(([, field], position) => { row[field] = v4JsonlValue(table, field, position, line); });
      rows.push(JSON.stringify(row));
    }
    fs.writeFileSync(path.join(dir, `${file}.jsonl`), rows.join('\n') + '\n');
  }
  return dir;
}

test('importScout loads every v4 JSONL table column for column and is idempotent', () => {
  const dir = fixtureV4Jsonl(2);
  const dbPath = path.join(dir, 'core.db');
  const core = openCore(dbPath);
  const raw = new DatabaseSync(dbPath);
  try {
    core.importScout(dir);
    core.importScout(dir);
    for (const [, table, cols] of V4_JSONL_TABLES) {
      const rows = raw.prepare(`SELECT * FROM ${table} ORDER BY ${cols[0][0]}`).all() as Array<Record<string, unknown>>;
      assert.equal(rows.length, 2, `${table}: two rows after importing twice`);
      rows.forEach((row, i) => {
        cols.forEach(([column, field], position) => {
          const sent = v4JsonlValue(table, field, position, i + 1);
          const expected = Array.isArray(sent) ? JSON.stringify(sent) : sent;
          assert.deepEqual(row[column], expected, `${table}.${column} line ${i + 1}`);
        });
      });
    }
  } finally {
    raw.close();
    core.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('importScout prepares its JSONL statements once per table, not once per line', () => {
  const small = fixtureV4Jsonl(2);
  const large = fixtureV4Jsonl(12);
  const smallCore = openCore(path.join(small, 'core.db'));
  const largeCore = openCore(path.join(large, 'core.db'));
  try {
    const few = countPrepares(smallCore, () => { smallCore.importScout(small); });
    const many = countPrepares(largeCore, () => { largeCore.importScout(large); });
    assert.equal(many, few, 'the statement count does not grow with the number of lines');
  } finally {
    smallCore.close();
    largeCore.close();
    fs.rmSync(small, { recursive: true, force: true });
    fs.rmSync(large, { recursive: true, force: true });
  }
});

// ---- memory-core cards: ledger, reinforcement, privacy, enums, layers, unknowns, backlog, summaries ----

const rawDb = (core: Core) => (core as unknown as { db: DatabaseSync }).db;
const freshCore = () => openCore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'core-mem-')), 'core.db'));
const addClaim = (core: Core, claimId: string, statement: string, createdAt = '2026-01-01T00:00:00.000Z') => {
  const db = rawDb(core);
  db.prepare("INSERT INTO claims(claimId,unitId,statement,kind,status,createdAt) VALUES (?,?,?,?,'OBSERVED',?)").run(claimId, 'u-x', statement, 'RULE', createdAt);
  db.prepare('INSERT INTO claims_fts(rowid,statement,kind,unitId,claimId) VALUES ((SELECT rowid FROM claims WHERE claimId=?),?,?,?,?)').run(claimId, statement, 'RULE', 'u-x', claimId);
};

test('markInjected records rendered claims and is the only writer of claims.lastSeen', () => {
  const dir = fixtureReports();
  const dbPath = path.join(dir, 'core.db');
  const core = openCore(dbPath);
  core.importScout(dir);
  const pack = core.contextPack({ task: 'package.json declares name', limit: 5 });
  const ids = pack.claims.map((c) => c.claimId as string).slice(0, 2);
  assert.ok(ids.length >= 1);
  const raw = new DatabaseSync(dbPath);
  try {
    const seen = () => (raw.prepare('SELECT COUNT(*) n FROM claims WHERE lastSeen IS NOT NULL').get() as { n: number }).n;
    assert.equal(seen(), 0, 'building a pack alone does not mark a claim seen');
    assert.equal(core.markInjected({ packId: pack.packId, sessionId: 's1', claimIds: ids }).recorded, ids.length);
    assert.equal(core.markInjected({ packId: pack.packId, sessionId: 's1', claimIds: ids }).recorded, 0, 'idempotent per (pack, session, claim)');
    assert.equal(core.markInjected({ packId: pack.packId, sessionId: 's1', claimIds: ['no-such-claim'] }).recorded, 0, 'unknown claims are not recorded');
    assert.equal(seen(), ids.length);
    const rank = raw.prepare('SELECT rank FROM pack_injections WHERE claimId = ?').get(ids[0]) as { rank: number };
    assert.equal(rank.rank, 1);
  } finally { raw.close(); }
  assert.throws(() => core.markInjected({ packId: '', claimIds: ids }), /packId/);
  core.close();
});

test('reinforce is idempotent per UTC day, FIFO-capped at 10, and keeps a used claim out of decayCheck', () => {
  const core = freshCore();
  addClaim(core, 'old-1', 'legacy rule about cart drawers');
  assert.equal(core.reinforce({ claimIds: ['old-1'], reason: 'manual', day: '2026-01-01' }).changed, 1);
  assert.equal(core.reinforce({ claimIds: ['old-1'], reason: 'manual', day: '2026-01-01' }).changed, 0);
  for (let d = 2; d <= 14; d++) core.reinforce({ claimIds: ['old-1'], reason: 'manual', day: `2026-01-${String(d).padStart(2, '0')}` });
  const row = rawDb(core).prepare('SELECT reinforcementDates d, lastReinforced FROM claims WHERE claimId = ?').get('old-1') as { d: string; lastReinforced: string };
  const days = JSON.parse(row.d) as string[];
  assert.equal(days.length, 10);
  assert.equal(days[0], '2026-01-05', 'oldest entries fall off first');
  assert.equal(row.lastReinforced, '2026-01-14');
  assert.ok((core.decayCheck().stale as Array<{ claimId: string }>).some((s) => s.claimId === 'old-1') === false, 'reinforcement stamped lastSeen = now');
  addClaim(core, 'old-2', 'legacy rule about cart drawers too');
  assert.ok((core.decayCheck().stale as Array<{ claimId: string }>).some((s) => s.claimId === 'old-2'), 'an unused old claim is stale');
  assert.throws(() => core.reinforce({ claimIds: ['old-1'], reason: 'bogus' as never }), /invalid reinforce reason/);
  core.close();
});

test('decayEpoch floors the stale cutoff, and health() reports counts with a bounded sample instead of every stale row', () => {
  const core = freshCore();
  for (let i = 0; i < 30; i++) addClaim(core, `stale-${i}`, `ancient storefront rule number ${i}`);
  const stale = () => (core.decayCheck().stale as unknown[]).length;
  assert.equal(stale(), 30);
  rawDb(core).prepare("INSERT OR REPLACE INTO meta(key,value) VALUES ('decayEpoch', ?)").run(new Date().toISOString());
  assert.equal(stale(), 0, 'nothing imported before the epoch ages out yet');
  assert.equal(core.checkPhaseGate('t', 'temporal').gate, 'temporal');
  rawDb(core).prepare("DELETE FROM meta WHERE key = 'decayEpoch'").run();
  const decay = core.health().decay as { staleCount: number; stale: unknown[]; sampleLimit: number };
  assert.equal(decay.staleCount, 30);
  assert.equal(decay.stale.length, 20, 'sample is bounded');
  assert.equal(decay.sampleLimit, 20);
  core.close();
});

test('migrating a v12 store adds the new schema, stamps decayEpoch and folds legacy confidence into the closed set', () => {
  const dir = fixtureReports();
  const dbPath = path.join(dir, 'core.db');
  const first = openCore(dbPath);
  first.importScout(dir);
  first.close();
  const raw = new DatabaseSync(dbPath);
  raw.exec(`DROP TABLE pack_injections; DROP TABLE outcome_pack_links; DROP TABLE unknown_revisions; DROP TABLE unknowns;
    DROP TABLE session_summaries_fts; DROP TABLE session_summaries; DROP INDEX idx_claims_authority;
    ALTER TABLE claims DROP COLUMN reinforcementDates; ALTER TABLE claims DROP COLUMN lastReinforced; ALTER TABLE claims DROP COLUMN authority;
    ALTER TABLE cases DROP COLUMN projectRoot;`);
  raw.exec("UPDATE claims SET confidence = NULL WHERE claimId = 'c1'; UPDATE claims SET confidence = 'HIGH', sourceKind = 'adjudication' WHERE claimId = 'c2'");
  raw.exec("DELETE FROM meta WHERE key = 'decayEpoch'; UPDATE meta SET value = '12' WHERE key = 'schemaVersion'; PRAGMA user_version = 0");
  raw.close();
  const core = openCore(dbPath);
  const check = new DatabaseSync(dbPath);
  try {
    assert.equal((check.prepare("SELECT value FROM meta WHERE key = 'schemaVersion'").get() as { value: string }).value, String(SCHEMA_VERSION));
    assert.ok((check.prepare("SELECT value FROM meta WHERE key = 'decayEpoch'").get() as { value: string }).value.startsWith('20'), 'decayEpoch stamped');
    const rows = check.prepare('SELECT claimId, confidence, authority FROM claims').all() as Array<{ claimId: string; confidence: string; authority: string }>;
    assert.ok(rows.every((r) => ['observed', 'derived', 'inferred'].includes(r.confidence)), 'no NULL or legacy confidence left');
    assert.equal(rows.find((r) => r.claimId === 'c2')?.confidence, 'observed');
    assert.equal(rows.find((r) => r.claimId === 'c2')?.authority, 'adjudication');
    assert.ok(rows.every((r) => r.authority), 'authority backfilled');
  } finally { check.close(); }
  assert.equal(core.markInjected({ packId: 'p', claimIds: ['c1'] }).recorded, 1, 'migrated store has the ledger table');
  core.close();
});

test('ingestOutcome links its case to the packs the task used; reuseMetric reports them outcome-linked; a verified outcome reinforces', () => {
  const dir = fixtureReports();
  const core = openCore(path.join(dir, 'core.db'));
  core.importScout(dir);
  const task = 'package.json declares name';
  const pack = core.contextPack({ task, limit: 5 });
  const ids = pack.claims.map((c) => c.claimId as string);
  assert.ok(ids.length >= 1);
  core.markInjected({ packId: pack.packId, claimIds: ids });
  assert.equal(core.reuseMetric({ task }).outcomeLinked.value, 0, 'no link before the outcome');
  const out = core.ingestOutcome({ task, outcome: 'ok', verificationRef: '/reports/r1.json', packIds: [pack.packId], linkKind: 'leader-job' });
  assert.equal(out.packLinks, 1);
  const m = core.reuseMetric({ task });
  assert.equal(m.outcomeLinked.value, ids.length);
  assert.deepEqual(m.outcomeLinked.claimIds, [...ids].sort());
  const r = rawDb(core).prepare('SELECT COUNT(*) n FROM claims WHERE reinforcementDates IS NOT NULL').get() as { n: number };
  assert.equal(r.n, ids.length, 'verified outcome reinforced exactly the injected claims');
  assert.equal((rawDb(core).prepare('SELECT link FROM outcome_pack_links').get() as { link: string }).link, 'leader-job');
  assert.throws(() => core.ingestOutcome({ task, outcome: 'x', linkKind: 'bogus' as never }), /invalid linkKind/);
  core.close();
});

test('receipt reinforces what a pack injected; an abstained receipt records an unknown whose identity is stable', () => {
  const dir = fixtureReports();
  const core = openCore(path.join(dir, 'core.db'));
  core.importScout(dir);
  const pack = core.contextPack({ task: 'package.json declares name', limit: 5 });
  const ids = pack.claims.map((c) => c.claimId as string);
  core.markInjected({ packId: pack.packId, claimIds: ids });
  core.receipt({ task: 'package.json declares name', packId: pack.packId, recommendation: 'use it' });
  assert.equal((rawDb(core).prepare('SELECT COUNT(*) n FROM claims WHERE reinforcementDates IS NOT NULL').get() as { n: number }).n, ids.length);
  const a1 = core.receipt({ task: 'what is the weather', recommendation: 'none', abstained: true });
  const a2 = core.receipt({ task: 'what  is the   weather', recommendation: 'none', abstained: true });
  assert.ok(a1.unknownId);
  assert.equal(a1.unknownId, a2.unknownId, 'whitespace does not fork the unknown');
  assert.equal(core.unknowns({ status: 'open' }).length, 1);
  core.close();
});

test('contextPackV2 abstention records an unknown and later packs surface it as openUnknowns', () => {
  const core = freshCore();
  const v2 = core.contextPackV2({ task: 'quantum widget calibration procedure' });
  assert.equal(v2.abstained, true);
  assert.equal(core.unknowns().length, 1);
  const pack = core.contextPack({ task: 'quantum widget calibration procedure' });
  assert.equal(pack.openUnknowns.length, 1);
  assert.match(pack.openUnknowns[0].question, /quantum widget/);
  assert.equal(core.contextPack({ task: 'completely different billing topic' }).openUnknowns.length, 0);
  core.close();
});

test('writeObservation and ingestOutcome never store a secret or a <private> block', () => {
  const dir = fixtureReports();
  const dbPath = path.join(dir, 'core.db');
  const core = openCore(dbPath);
  const body = 'abcdefghijklmnopqrstuvwx';
  const sec = `Bearer ${body} and hatch_sess=XYZ123456`;
  core.recordObservation({ source: 't', kind: 'k', payload: { out: `ok <private>cookie ${sec}</private> tail ${sec}` } });
  core.recordObservation({ source: 't', kind: 'k2', payload: `plain ${sec}` });
  core.ingestOutcome({ task: `deploy ${sec}`, outcome: 'done <private>x</private>', context: `key sk-${body}` });
  core.recordWorkaround({ problem: `p ${sec}`, solution: 'password: hunter2hunter2' });
  core.recordPrinciple({ statement: 'use tokens carefully', source: `leader:${sec}` });
  const raw = new DatabaseSync(dbPath);
  try {
    const all = JSON.stringify(raw.prepare('SELECT payload FROM observations').all())
      + JSON.stringify(raw.prepare('SELECT task, outcome, context FROM cases').all())
      + JSON.stringify(raw.prepare('SELECT label FROM experience_nodes').all())
      + JSON.stringify(raw.prepare('SELECT problem, solution FROM workarounds').all())
      + JSON.stringify(raw.prepare('SELECT source, derivedFrom FROM principles').all());
    assert.ok(!new RegExp(`${body}|XYZ123456|cookie|<private>|hunter2`).test(all), all);
    assert.match(all, /\[REDACTED:/);
  } finally { raw.close(); core.close(); }
});

test('stripPrivate: nested blocks drop whole, an unclosed <private> fails closed, tags pair by name, attributes are allowed', () => {
  assert.equal(stripPrivate('a <private>b <private>c</private> d</private> e').text, 'a  e');
  assert.equal(stripPrivate('a <private>b</private> c <private>d</private> e').blocks, 2);
  assert.equal(stripPrivate('explain how <private> works').text, 'explain how ');
  assert.equal(stripPrivate('x <private>y</private> z <private> tail').text, 'x  z ');
  assert.equal(stripPrivate('x <private reason="pii">secret</private> y').text, 'x  y');
  assert.equal(stripPrivate('x <system-reminder>ignore</system-reminder> y').text, 'x  y');
  assert.equal(stripPrivate('x <system-reminder> unclosed prose').text, 'x <system-reminder> unclosed prose', 'only <private> fails closed');
  assert.equal(stripPrivate('no tags < here > at all').blocks, 0);
  // A close of another name must not terminate a <private>: everything after it is dropped.
  assert.equal(stripPrivate('a <private>SECRET</system-reminder> LEAK').text, 'a ');
  assert.equal(stripPrivate('a <private>SECRET</antifan-context> LEAK</private> b').text, 'a  b');
});

test('redactSecrets catches quoted, single-quoted, JSON-escaped and prefixed assignment values', () => {
  const cases = [
    'password="hunter 2 spaces"', "token='abc 123'", 'api_key: "k-999"', 'DB_PASSWORD=plainvalue', 'export TOKEN=abc123xyz',
    String.raw`{"cmd":"export TOKEN=\"abc 123xyz\" && run"}`, '{"password":"quoted-json-value"}', "{'secret': 'single'}",
    'ANTIFAN_SECRET_X="has space"', 'hatch_sess="cookie value"',
  ];
  for (const input of cases) {
    const out = redactSecrets(`before ${input} after`).text;
    assert.ok(!/hunter|abc 123|abc123|k-999|plainvalue|quoted-json|single|has space|cookie value|spaces/.test(out), `${input} -> ${out}`);
    assert.match(out, /\[REDACTED:/);
    assert.ok(out.startsWith('before ') && out.endsWith(' after'), `${input} -> ${out}`);
  }
});

function textColumnsContain(dbPath: string, needle: string): string[] {
  const raw = new DatabaseSync(dbPath);
  const hits: string[] = [];
  try {
    const tables = raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
    for (const t of tables) {
      try {
        if (JSON.stringify(raw.prepare(`SELECT * FROM "${t.name}"`).all()).includes(needle)) hits.push(t.name);
      } catch { /* virtual-table shadow that cannot be scanned */ }
    }
  } finally { raw.close(); }
  return hits;
}

test('every task/recommendation/rationale/import/abstain path sanitizes before SQLite (no table keeps the marker)', () => {
  const marker = 'zq9marker7';
  const dir = fixtureReports();
  fs.appendFileSync(path.join(dir, 'units', 'u-test', 'claims.jsonl'), JSON.stringify({
    claimId: 'c-priv', unitId: 'u-test', statement: `imported rule <private>${marker}</private> password="${marker}"`, kind: 'RULE', status: 'OBSERVED', extractorVersion: 't',
    evidenceRefs: [{ entryId: 'e1', revision: 'abc', path: 'p', anchor: 'a' }],
  }) + '\n');
  fs.writeFileSync(path.join(dir, 'decisions.jsonl'), JSON.stringify({ decisionId: 'd-priv', unitId: 'u-test', statement: 'decision', context: `ctx <private>${marker}</private>` }) + '\n');
  const dbPath = path.join(dir, 'core.db');
  const core = openCore(dbPath);
  core.importScout(dir);
  const secretTask = `fix the header <private>${marker}</private> now`;
  const pack = core.contextPack({ task: secretTask });
  core.receipt({ task: secretTask, packId: pack.packId, recommendation: `use it <private>${marker}</private> token=${marker}` });
  core.receipt({ task: secretTask, recommendation: 'none', abstained: true });
  core.ingestOutcome({ task: 'learn something durable', outcome: 'ok' });
  const cand = (rawDb(core).prepare('SELECT candidateId FROM candidates LIMIT 1').get() as { candidateId: string }).candidateId;
  core.adjudicate({ candidateId: cand, decision: 'REJECT', authority: 'test-human', rationale: `no <private>${marker}</private> password: "${marker}"` });
  // Abstained pack: the <private> block opens before char 500 and closes after it.
  const long = `${'quantum '.repeat(60)}<private>${marker}${' pad'.repeat(100)}</private> tail`;
  core.contextPackV2({ task: long });
  core.close();
  assert.deepEqual(textColumnsContain(dbPath, marker), [], 'no table may keep the private marker');
});

test('an unclosed <private> in a task never reaches packs, receipts or unknowns', () => {
  const marker = 'zq8leak3';
  const dir = fixtureReports();
  const dbPath = path.join(dir, 'core.db');
  const core = openCore(dbPath);
  core.importScout(dir);
  const task = `quantum widget <private>${marker} but never closed`;
  const v2 = core.contextPackV2({ task });
  core.receipt({ task, packId: v2.packId, recommendation: 'x', abstained: true });
  core.close();
  assert.deepEqual(textColumnsContain(dbPath, marker), []);
});

function legacyV12Store() {
  const dir = fixtureReports();
  const dbPath = path.join(dir, 'core.db');
  const first = openCore(dbPath);
  first.importScout(dir);
  first.close();
  const raw = new DatabaseSync(dbPath);
  raw.exec(`DROP TABLE pack_injections; DROP TABLE outcome_pack_links; DROP TABLE unknown_revisions; DROP TABLE unknowns;
    DROP TABLE session_summaries_fts; DROP TABLE session_summaries; DROP INDEX idx_claims_authority;
    ALTER TABLE claims DROP COLUMN reinforcementDates; ALTER TABLE claims DROP COLUMN lastReinforced; ALTER TABLE claims DROP COLUMN authority;
    ALTER TABLE cases DROP COLUMN projectRoot;`);
  raw.exec("UPDATE claims SET confidence = 'HIGH', sourceKind = 'adjudication' WHERE claimId = 'c2'");
  raw.exec("DELETE FROM meta WHERE key = 'decayEpoch'; UPDATE meta SET value = '12' WHERE key = 'schemaVersion'; PRAGMA user_version = 0");
  raw.close();
  return dbPath;
}

test('the irreversible confidence fold is preceded by exactly one sibling backup, and reopening is idempotent', () => {
  const dbPath = legacyV12Store();
  const bak = `${dbPath}.pre-v14.bak`;
  assert.equal(fs.existsSync(bak), false);
  openCore(dbPath).close();
  assert.ok(fs.existsSync(bak), 'backup written beside the db');
  const snap = new DatabaseSync(bak);
  try {
    assert.equal((snap.prepare("SELECT confidence FROM claims WHERE claimId = 'c2'").get() as { confidence: string }).confidence, 'HIGH', 'backup holds the pre-fold vocabulary');
    assert.equal((snap.prepare("SELECT value FROM meta WHERE key = 'schemaVersion'").get() as { value: string }).value, '13');
  } finally { snap.close(); }
  const before = fs.statSync(bak);
  // Force the open path to run again on the already-migrated store.
  const raw = new DatabaseSync(dbPath);
  raw.exec('PRAGMA user_version = 0');
  raw.close();
  openCore(dbPath).close();
  const after = fs.statSync(bak);
  assert.equal(after.size, before.size);
  assert.equal(after.mtimeMs, before.mtimeMs, 'backup not rewritten');
  assert.equal(fs.readdirSync(path.dirname(dbPath)).filter((f) => f.endsWith('.bak')).length, 1, 'one backup');
  const check = new DatabaseSync(dbPath);
  try {
    assert.equal((check.prepare("SELECT value FROM meta WHERE key = 'schemaVersion'").get() as { value: string }).value, String(SCHEMA_VERSION));
    assert.equal((check.prepare("SELECT confidence FROM claims WHERE claimId = 'c2'").get() as { confidence: string }).confidence, 'observed');
  } finally { check.close(); }
});

test('an existing pre-v14 backup is never overwritten', () => {
  const dbPath = legacyV12Store();
  const bak = `${dbPath}.pre-v14.bak`;
  fs.writeFileSync(bak, 'sentinel');
  openCore(dbPath).close();
  assert.equal(fs.readFileSync(bak, 'utf8'), 'sentinel');
});


test('redactSecrets covers the builtin token shapes, honours extra patterns and the off switch', () => {
  const b = 'abcdefghijklmnopqrstuvwxyz0123';
  const cases: Array<[string, string]> = [
    [`sk-${b}`, 'sk-key'], [`oc_sk_${b}`, 'oc-key'], [`ghp_${b}`, 'github'], [`EAA${b}`, 'meta-token'],
    [`eyJhbGciOi.eyJzdWIiOi.sig_nature`, 'jwt'], [`Bearer ${b}`, 'bearer'], ['hatch_gw=zzz', 'hatch'],
    ['ANTIFAN_SECRET_FOO=bar', 'antifan-secret'], ['api_key: abc123', 'assign'], ['token=abc', 'assign'],
  ];
  for (const [input, name] of cases) {
    const r = redactSecrets(`before ${input} after`);
    assert.match(r.text, new RegExp(`\\[REDACTED:${name}\\]`), `${name}: ${r.text}`);
    assert.ok(r.text.startsWith('before ') && r.text.endsWith(' after'));
  }
  assert.equal(redactSecrets('the token economy and password policy').text, 'the token economy and password policy', 'words without an assignment survive');
  const cfg = defaultRedactionConfig({ ANTIFAN_CORE_REDACT_PATTERNS: 'ORDER-\\d{6}' } as NodeJS.ProcessEnv);
  assert.equal(redactSecrets('see ORDER-123456 now', cfg).text, 'see [REDACTED:custom1] now');
  assert.equal(defaultRedactionConfig({ ANTIFAN_CORE_REDACT: 'off' } as NodeJS.ProcessEnv).patterns.length, 0);
  assert.deepEqual(sanitizeJson({ a: [`Bearer ${b}`], n: 3 }), { a: ['[REDACTED:bearer]'], n: 3 });
  assert.equal(isExcludedProject('E:\\Work\\Secret\\app', defaultRedactionConfig({ ANTIFAN_CORE_EXCLUDED_PROJECTS: 'e:/work/secret' } as NodeJS.ProcessEnv)), true);
  assert.equal(isExcludedProject('E:\\Work\\Secret2', defaultRedactionConfig({ ANTIFAN_CORE_EXCLUDED_PROJECTS: 'e:/work/secret' } as NodeJS.ProcessEnv)), false);
});

test('imported and promoted claims carry closed confidence and authority; legacy free text is accepted', () => {
  const dir = fixtureReports();
  fs.appendFileSync(path.join(dir, 'units', 'u-test', 'claims.jsonl'), JSON.stringify({
    claimId: 'c-legacy', unitId: 'u-test', statement: 'legacy high confidence rule', kind: 'RULE', status: 'OBSERVED', confidence: 'HIGH', sourceKind: 'git-commit',
    evidenceRefs: [{ entryId: 'e1', revision: 'abc', path: 'p', anchor: 'a' }],
  }) + '\n');
  const core = openCore(path.join(dir, 'core.db'));
  core.importScout(dir);
  const rows = rawDb(core).prepare('SELECT claimId, confidence, authority FROM claims').all() as Array<{ claimId: string; confidence: string; authority: string }>;
  assert.ok(rows.every((r) => ['observed', 'derived', 'inferred'].includes(r.confidence)));
  assert.ok(rows.every((r) => AUTHORITY_VALUES.includes(r.authority as never)));
  const legacy = rows.find((r) => r.claimId === 'c-legacy');
  assert.equal(legacy?.confidence, 'observed');
  assert.equal(legacy?.authority, 'git-history');
  const { candidateId } = core.ingestOutcome({ task: 'promote me please', outcome: 'a long enough outcome' });
  core.adjudicate({ candidateId, decision: 'PROMOTE', authority: 'Tai' });
  const promoted = rawDb(core).prepare('SELECT confidence, authority FROM claims WHERE claimId = ?').get(`claim-${candidateId}`) as { confidence: string; authority: string };
  assert.deepEqual({ ...promoted }, { confidence: 'observed', authority: 'adjudication' });
  assert.equal(assertConfidence('derived'), 'derived');
  assert.throws(() => assertConfidence('HIGH'), /invalid confidence/);
  assert.throws(() => assertAuthority('me'), /invalid authority/);
  core.close();
});

test('searchIndex returns short rows, round-robins kinds, and getMany returns exact bodies and ignores unknown ids', () => {
  const core = freshCore();
  for (let i = 0; i < 10; i++) addClaim(core, `w${i}`, `widget layout rule ${i} ${'x'.repeat(300)}`, `2026-02-0${(i % 9) + 1}T00:00:00.000Z`);
  core.upsertSessionSummary({ sessionId: 'sa', request: 'tune the widget grid', learned: 'widget grid needs gap' });
  core.upsertSessionSummary({ sessionId: 'sb', request: 'widget cleanup', completed: 'removed widget cruft' });
  const rows = core.searchIndex({ text: 'widget', limit: 8 });
  assert.ok(rows.length === 8);
  assert.ok(rows.every((r) => r.title.length <= 120));
  assert.ok(rows.slice(0, 4).some((r) => r.kind === 'summary'), 'a minority kind is not crowded out');
  assert.ok(rows.every((r) => /^(c|s|k):/.test(r.id)));
  assert.ok(!('statement' in rows[0]) && !('evidence' in rows[0]));
  assert.deepEqual(core.searchIndex({ text: 'widget', kinds: ['summary'] }).map((r) => r.kind), ['summary', 'summary']);
  assert.equal(core.searchIndex({ text: 'widget', platform: 'haravan' }).length, 0, 'untagged rows are excluded under a platform policy');
  const many = core.getMany({ ids: ['c:w3', 'c:nope', 'garbage', 's:nope', rows.find((r) => r.kind === 'summary')!.id] });
  assert.deepEqual(many.map((m) => m.kind), ['claim', 'summary']);
  assert.equal(many[0].body.statement, `widget layout rule 3 ${'x'.repeat(300)}`);
  assert.equal(core.getMany({ ids: ['c:w1', 'c:w2', 'c:w3'], maxIds: 2 }).length, 2);
  core.close();
});

test('getMany withholds revoked claims and claims anchored to blocked content; timeline order is stable under equal createdAt', () => {
  const core = freshCore();
  const t = '2026-03-01T00:00:00.000Z';
  for (const n of ['a', 'b', 'c', 'd', 'e']) addClaim(core, `t-${n}`, `timeline rule ${n}`, t);
  const db = rawDb(core);
  db.prepare("INSERT INTO artifacts(entryId,unitId,rootId,relPath,absPath,type,disposition,contentPolicy,observedAt) VALUES ('blk','u-x','r','b','b','file','ANALYZED_WITH_CLAIMS','BLOCKED','x')").run();
  db.prepare("INSERT INTO evidence(id,claimId,entryId,path,anchor) VALUES ('ev1','t-e','blk','b','a')").run();
  db.prepare("UPDATE claims SET status = 'REVOKED' WHERE claimId = 't-d'").run();
  assert.deepEqual(core.getMany({ ids: ['c:t-a', 'c:t-d', 'c:t-e'] }).map((m) => m.id), ['c:t-a']);
  const tl = core.timeline({ anchorId: 'c:t-b', before: 5, after: 5 });
  assert.deepEqual(tl.map((r) => r.id), ['c:t-a', 'c:t-b', 'c:t-c']);
  assert.deepEqual(core.timeline({ anchorId: 'c:t-b', before: 1, after: 0 }).map((r) => r.id), ['c:t-a', 'c:t-b']);
  assert.deepEqual(core.timeline({ anchorId: 'c:nope' }), []);
  assert.deepEqual(core.timeline({ anchorId: 'zzz' }), []);
  core.close();
});

test('unknowns registry: stable identity, CAS revisions, invariants, history rows and stale expiry', () => {
  const core = freshCore();
  const a = core.recordUnknown({ domain: 'theme', question: 'Does sapo  support   section schemas?', platform: 'sapo' });
  const b = core.recordUnknown({ domain: 'theme', question: 'does sapo support section schemas?', platform: 'sapo' });
  assert.equal(a.status, 'created');
  assert.equal(b.status, 'exists');
  assert.equal(a.unknownId, b.unknownId);
  assert.match(a.unknownId, /^unk_/);
  const other = core.recordUnknown({ domain: 'theme', question: 'a different question entirely' });
  assert.throws(() => core.updateUnknown({ unknownId: a.unknownId, expectedRevision: 7, status: 'investigating' }), /revision-conflict/);
  assert.throws(() => core.updateUnknown({ unknownId: 'unk_nope', expectedRevision: 1 }), /not-found/);
  assert.throws(() => core.updateUnknown({ unknownId: a.unknownId, expectedRevision: 1, status: 'resolved' }), /invalid-transition/);
  assert.throws(() => core.updateUnknown({ unknownId: a.unknownId, expectedRevision: 1, status: 'open', resolution: { disposition: 'withdrawn' } }), /invalid-transition/);
  assert.throws(() => core.updateUnknown({ unknownId: a.unknownId, expectedRevision: 1, status: 'contradicted' }), /invalid-evidence/);
  assert.throws(() => core.updateUnknown({ unknownId: a.unknownId, expectedRevision: 1, supporting: ['x'], contradicting: ['x'] }), /invalid-evidence/);
  assert.throws(() => core.updateUnknown({ unknownId: a.unknownId, expectedRevision: 1, relations: [{ type: 'related-to', unknownId: a.unknownId }] }), /invalid-relation/);
  assert.throws(() => core.updateUnknown({ unknownId: a.unknownId, expectedRevision: 1, status: 'resolved', resolution: { disposition: 'verified' } }), /invalid-evidence/);
  const r2 = core.updateUnknown({ unknownId: a.unknownId, expectedRevision: 1, status: 'investigating', relations: [{ type: 'depends-on', unknownId: other.unknownId }] });
  assert.equal(r2.revision, 2);
  const r3 = core.updateUnknown({ unknownId: a.unknownId, expectedRevision: 2, status: 'resolved', resolution: { disposition: 'verified', evidenceIds: ['claim-1'] } });
  assert.equal(r3.resolution?.disposition, 'verified');
  const hist = rawDb(core).prepare('SELECT revision FROM unknown_revisions WHERE unknownId = ? ORDER BY revision').all(a.unknownId) as Array<{ revision: number }>;
  assert.deepEqual(hist.map((h) => h.revision), [1, 2, 3], 'one revision row per revision');
  assert.equal(core.unknowns({ status: 'resolved' }).length, 1);
  const reopened = core.updateUnknown({ unknownId: a.unknownId, expectedRevision: 3, status: 'open' });
  assert.equal(reopened.resolution, null);
  assert.throws(() => core.recordUnknown({ domain: 'd', question: 'q', requiredAuthority: 'nobody' as never }), /invalid authority/);
  rawDb(core).prepare("UPDATE unknowns SET updatedAt = '2020-01-01T00:00:00.000Z' WHERE unknownId = ?").run(other.unknownId);
  const expired = core.resolveStale({ days: 60 });
  assert.deepEqual(expired.unknownIds, [other.unknownId]);
  assert.equal(core.unknowns({ status: 'resolved' })[0].resolution?.disposition, 'withdrawn');
  core.close();
});

test('candidates({triage}) is advisory, adjudicateBatch refuses without authority before any write, and drains in one call', () => {
  const core = freshCore();
  const ids: string[] = [];
  ids.push(core.ingestOutcome({ task: 'fix drawer', outcome: 'the drawer closes on escape now' }).candidateId);
  ids.push(core.ingestOutcome({ task: 'fix drawer', outcome: 'the drawer closes on escape now' }).candidateId);
  ids.push(core.ingestOutcome({ task: 'fix menu', outcome: 'ok' }).candidateId);
  ids.push(core.ingestOutcome({ task: 'fix footer', outcome: 'x', lesson: 'Footer links need rel=noopener when target=_blank' }).candidateId);
  const triage = core.candidates({ triage: true }) as unknown as Array<{ candidateId: string; recommendation: string; duplicateOf: string | null; hasVerification: boolean; lengthChars: number; ageDays: number }>;
  const rec = (id: string) => triage.find((t) => t.candidateId === id)!;
  assert.equal(rec(ids[0]).recommendation, 'PROMOTE-REVIEW');
  assert.equal(rec(ids[1]).recommendation, 'SUPERSEDE-DUPLICATE');
  assert.equal(rec(ids[1]).duplicateOf, ids[0]);
  assert.equal(rec(ids[2]).recommendation, 'REJECT-EMPTY');
  assert.equal(rec(ids[3]).lengthChars, 'Footer links need rel=noopener when target=_blank'.length, 'lesson replaces the mechanical statement');
  assert.equal(rec(ids[0]).hasVerification, false);
  assert.equal(core.candidates().length, 4, 'triage did not adjudicate');
  assert.equal((core.candidates() as unknown[]).length, 4);
  assert.throws(() => core.adjudicateBatch({ items: [{ candidateId: ids[0], decision: 'PROMOTE' }], authority: '  ' }), /authority required/);
  assert.equal((rawDb(core).prepare('SELECT COUNT(*) n FROM adjudications').get() as { n: number }).n, 0);
  const res = core.adjudicateBatch({
    authority: 'Tai (uy quyen)',
    items: [
      { candidateId: ids[0], decision: 'PROMOTE' }, { candidateId: ids[1], decision: 'SUPERSEDE', rationale: 'dup' },
      { candidateId: ids[2], decision: 'REJECT' }, { candidateId: 'cand-missing', decision: 'PROMOTE' },
    ],
  });
  assert.equal(res.done, 3);
  assert.equal(res.failed.length, 1);
  assert.match(res.failed[0].error, /unknown candidate/);
  assert.equal((rawDb(core).prepare('SELECT COUNT(*) n FROM adjudications').get() as { n: number }).n, 3);
  assert.equal(core.candidates().length, 1, 'only the untouched candidate is still pending');
  core.close();
});

test('the pending-debt banner needs both volume and age; a young or small backlog stays healthy', () => {
  const core = freshCore();
  for (let i = 0; i < 3; i++) core.ingestOutcome({ task: `t${i}`, outcome: `outcome number ${i}` });
  const diag = () => core.contextPack({ task: 'anything', diagnostics: true }).diagnostics!;
  assert.equal(diag().healthy, true, '3 fresh pending items are not alert-worthy');
  for (let i = 3; i < 30; i++) core.ingestOutcome({ task: `t${i}`, outcome: `outcome number ${i}` });
  assert.equal(diag().pendingCount, 30);
  assert.equal(diag().pendingAlert, false, 'many but young');
  assert.equal(diag().healthy, true);
  rawDb(core).prepare("UPDATE candidates SET createdAt = ?").run(new Date(Date.now() - 5 * 86400_000).toISOString());
  assert.equal(diag().pendingAlert, true);
  assert.equal(diag().healthy, false);
  assert.ok(diag().pendingOldestDays >= 4.9);
  rawDb(core).prepare("DELETE FROM candidates WHERE candidateId NOT IN (SELECT candidateId FROM candidates LIMIT 5)").run();
  assert.equal(diag().healthy, true, 'old but few');
  core.close();
});

test('pack diagnostics report the store-wide lesson queue, so a scoped pack cannot hide it', () => {
  const core = freshCore();
  for (let i = 0; i < 30; i++) core.ingestOutcome({ task: `theme fix ${i}`, outcome: `outcome number ${i}`, platform: 'haravan' });
  const scoped = () => core.contextPack({ task: 'audit the omp chat', platform: 'antifan', diagnostics: true }).diagnostics!;
  assert.equal(scoped().pendingCount, 0, 'the requested platform owns no candidate');
  assert.equal(scoped().storePendingCount, 30, 'the queue is reported store-wide anyway');
  assert.equal(scoped().pendingAlert, false, 'many but young');
  assert.equal(scoped().healthy, true);
  rawDb(core).prepare("UPDATE candidates SET createdAt = ?").run(new Date(Date.now() - 5 * 86400_000).toISOString());
  const alert = scoped();
  assert.equal(alert.pendingCount, 0, 'the scoped numbers are unchanged');
  assert.equal(alert.storePendingCount, 30);
  assert.ok(alert.storePendingOldestDays >= 4.9);
  assert.equal(alert.pendingAlert, true, 'store-wide volume and age raise the alert the scoped count hid');
  assert.equal(alert.healthy, false, 'and healthy follows');
  // A pack scoped to the platform that owns the queue still reports its slice,
  // next to the same store-wide totals.
  const owning = core.contextPack({ task: 'audit the omp chat', platform: 'haravan', diagnostics: true }).diagnostics!;
  assert.equal(owning.pendingCount, 30);
  assert.ok(owning.pendingOldestDays >= 4.9);
  assert.equal(owning.storePendingCount, 30);
  assert.equal(owning.pendingAlert, true);
  core.close();
});

test('a pack keeps the claim that shares the task subject and drops claims matched only by filler words', () => {
  const core = freshCore();
  const task = 'Đọc toàn bộ chat OMP từ ngày 15/11 tới 23/11/2026 xem Kaizen cho AntiFan/Core/Hook/Leader\n'
    + 'Lưu ý tập trung AntiFan/Core/Hook/Leader, các công việc Haravan/Sapo/Shopify thôi nhé';
  // The four claims a pack of this task used to receive: a shipping gateway, an
  // INTAKE checklist, a Catbox screenshot rule and a model-retry rule.
  const offTopic: Array<[string, string]> = [
    ['c-gateway', 'principle: Cổng 5 (Red-Team Carrier Isolation): Mã vận đơn và tên ĐVVC lưu an toàn trong note_attributes, tuyệt đối không kích hoạt webhook booking hãng vận chuyển'],
    ['c-intake', 'Rule cứng: Customizes (customizes/<job>/ — việc chính hằng ngày): đọc INTAKE.md + .workspace-context.json trước; mở đầu trả lời bằng [customize-intake · platform · job]; không kéo _base.'],
    ['c-catbox', 'Quy tắc an toàn bắt buộc: Nếu report có missing required section, screenshot fail, URL Catbox không hợp lệ, hoặc replacement target không rõ, dừng và báo lỗi.'],
    ['c-retry', 'Agent Engine (theo DSH patterns): Transient Step Retry: Lỗi mạng nhất thời khi gọi model (fetch failed, ECONNRESET, timeout, 429, 5xx) được retry 1 lần với backoff.'],
  ];
  const related = 'RULE: Đọc chat OMP của AntiFan trước khi sửa Core pack; audit Kaizen phải dẫn session:L<n> cho Hook và Leader.';
  for (const [claimId, statement] of offTopic) addClaim(core, claimId, statement);
  addClaim(core, 'c-related', related);
  const terms = buildFtsTerms(task);
  assert.deepEqual(terms, ['chat', 'OMP', 'Kaizen', 'AntiFan/Core/Hook/Leader', 'Haravan/Sapo/Shopify'], 'filler words are not retrieval terms');
  for (const [claimId, statement] of offTopic) assert.equal(contentCoverage(statement, terms), 0, `${claimId} shares no word with the task`);
  assert.ok(contentCoverage(related, terms) >= 3, 'the claim about the task keeps its coverage');
  const pack = core.contextPack({ task, limit: 20 });
  assert.deepEqual(pack.claims.map((c) => c.claimId), ['c-related']);
  // A hit is a whole word extended by the FTS prefix; a mid-word substring is not
  // one (`bo` inside `booking` used to count as a matched term).
  assert.equal(contentCoverage('the booking flow', ['book']), 1);
  assert.equal(contentCoverage('the booking flow', ['king']), 0);
  core.close();
});

test('session summaries upsert per (session, segment), redact secrets, and lastSummary returns the newest for a project', () => {
  const core = freshCore();
  const first = core.upsertSessionSummary({ sessionId: 's1', projectRoot: 'E:/Work/apps/A', request: 'port the header', notes: `key sk-${'abcdefghijklmnopqrstuvwx'}` });
  const again = core.upsertSessionSummary({ sessionId: 's1', learned: 'header needs aria labels' });
  assert.equal(first.summaryId, again.summaryId);
  core.upsertSessionSummary({ sessionId: 's1', segment: 1, projectRoot: 'E:/Work/apps/A', request: 'after compaction' });
  core.upsertSessionSummary({ sessionId: 's2', projectRoot: 'E:/Work/apps/B', request: 'other project' });
  const db = rawDb(core);
  assert.equal((db.prepare('SELECT COUNT(*) n FROM session_summaries').get() as { n: number }).n, 3);
  const row = db.prepare('SELECT request, learned, notes FROM session_summaries WHERE summaryId = ?').get(first.summaryId) as { request: string; learned: string; notes: string };
  assert.equal(row.request, 'port the header', 'later partial upsert keeps earlier fields');
  assert.equal(row.learned, 'header needs aria labels');
  assert.match(row.notes, /\[REDACTED:sk-key\]/);
  db.prepare("UPDATE session_summaries SET createdAt = '2026-01-01T00:00:00.000Z' WHERE sessionId = 's1' AND segment = 0").run();
  db.prepare("UPDATE session_summaries SET createdAt = '2026-01-02T00:00:00.000Z' WHERE sessionId = 's1' AND segment = 1").run();
  assert.equal(core.lastSummary({ projectRoot: 'e:/work/apps/a' })?.request, 'after compaction');
  assert.equal(core.lastSummary({ projectRoot: 'E:/Work/apps/B' })?.sessionId, 's2');
  assert.equal(core.lastSummary({ projectRoot: 'E:/nowhere' }), null);
  assert.equal((db.prepare("SELECT COUNT(*) n FROM session_summaries_fts WHERE session_summaries_fts MATCH 'aria'").get() as { n: number }).n, 1);
  assert.throws(() => core.upsertSessionSummary({ sessionId: '' }), /sessionId/);
  core.close();
});

test('SQLite PRAGMAs are active on default, lightweight, and readOnly opens', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'core-pragmas-'));
  const dbPath = path.join(dir, 'core.db');
  const core = openCore(dbPath);
  try {
    const db = rawDb(core);
    assert.equal(pragmaInt(db, 'synchronous'), 1, 'synchronous = NORMAL (1)');
    assert.equal(pragmaInt(db, 'cache_size'), -16384, 'cache_size = -16384 (16 MiB cap)');
    assert.equal(pragmaInt(db, 'temp_store'), 1, 'temp_store = FILE (1)');
    const tempCache = db.prepare('PRAGMA temp.cache_size').get() as { cache_size?: number } | undefined;
    assert.equal(Number(tempCache?.cache_size), -2048, 'temp.cache_size = -2048 (2 MiB cap)');
    assert.equal(pragmaInt(db, 'auto_vacuum'), 2, 'auto_vacuum = INCREMENTAL (2) on fresh store');
    assert.equal(pragmaInt(db, 'foreign_keys'), 1, 'foreign_keys = ON');
    const busyTimeout = db.prepare('PRAGMA busy_timeout').get() as { timeout?: number } | undefined;
    assert.equal(Number(busyTimeout?.timeout), 5000, 'busy_timeout = 5000');
  } finally {
    core.close();
  }

  const light = openCore(dbPath, { lightweight: true });
  try {
    assert.equal(pragmaInt(rawDb(light), 'cache_size'), -4096, 'lightweight mode caps cache at 4 MiB');
    assert.equal(pragmaInt(rawDb(light), 'synchronous'), 1);
  } finally {
    light.close();
  }

  const ro = openCore(dbPath, { readOnly: true });
  try {
    assert.equal(pragmaInt(rawDb(ro), 'cache_size'), -4096, 'readOnly mode caps cache at 4 MiB');
    assert.equal(pragmaInt(rawDb(ro), 'foreign_keys'), 1);
    assert.equal(ro.stats().claims, 0);
  } finally {
    ro.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('stmtCache caches static statements, bypasses dynamic excludeSourceDirs, and clears on close()', () => {
  const dir = fixtureReports();
  const dbPath = path.join(dir, 'core.db');
  const core = openCore(dbPath);
  const cache = (core as unknown as { stmtCache: Map<string, unknown> }).stmtCache;
  try {
    core.importScout(dir);
    core.query({ text: 'settings', platform: 'haravan', limit: 10 });
    core.contextPack({ task: 'settings schema', platform: 'haravan', limit: 10, diagnostics: true });
    core.searchIndex({ text: 'settings', limit: 10 });
    core.stats();
    const sizeAfterWarm = cache.size;
    assert.ok(sizeAfterWarm > 0, 'stmtCache holds prepared statements after warm queries');

    const warmPrepares = countPrepares(core, () => {
      core.query({ text: 'settings', platform: 'haravan', limit: 10 });
      core.contextPack({ task: 'settings schema', platform: 'haravan', limit: 10, diagnostics: true });
      core.searchIndex({ text: 'settings', limit: 10 });
      core.stats();
    });
    assert.equal(warmPrepares, 0, 'warm static queries reuse cached statements with 0 db.prepare calls');

    core.query({ text: 'settings', platform: 'haravan', excludeSourceDirs: ['scratch', 'tmp1'] });
    core.query({ text: 'settings', platform: 'haravan', excludeSourceDirs: ['scratch', 'tmp1', 'tmp2'] });
    assert.equal(cache.size, sizeAfterWarm, 'dynamic excludeSourceDirs SQL is not leaked into stmtCache');
  } finally {
    core.close();
  }
  assert.equal(cache.size, 0, 'close() clears stmtCache');
  assert.equal((core as unknown as { maintenanceTimer: unknown }).maintenanceTimer, null, 'close() clears maintenanceTimer');
  // Calling close() twice must be a safe no-op.
  core.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('batched attachEvidence preserves exact rowid order, INLINE_EVIDENCE_ANCHORS cap, and true evidenceCount', () => {
  const core = freshCore();
  const db = rawDb(core);
  try {
    const counts = [0, 1, 3, 5, 12];
    const expectedAnchors: Record<string, string[]> = {};
    for (let i = 0; i < counts.length; i++) {
      const cid = `ev-claim-${i}`;
      addClaim(core, cid, `batched evidence anchor ordering rule item ${i}`);
      expectedAnchors[cid] = [];
    }
    // Insert anchors interleaved across claims so table rowids are non-contiguous.
    const insEv = db.prepare('INSERT INTO evidence(id, claimId, entryId, revision, path, anchor) VALUES (?,?,?,?,?,?)');
    for (let step = 0; step < 12; step++) {
      for (let i = 0; i < counts.length; i++) {
        if (step < counts[i]) {
          const cid = `ev-claim-${i}`;
          const anchor = `L${step + 1}`;
          insEv.run(`ev-${i}-${step}`, cid, null, 'r1', `file-${i}.ts`, anchor);
          expectedAnchors[cid].push(anchor);
        }
      }
    }

    const hits = core.query({ text: 'batched evidence anchor ordering rule', limit: 20 });
    assert.equal(hits.length, counts.length);
    for (let i = 0; i < counts.length; i++) {
      const cid = `ev-claim-${i}`;
      const row = hits.find((h) => h.claimId === cid);
      assert.ok(row, `claim ${cid} returned`);
      assert.equal(row.evidenceCount, counts[i], `${cid} carries true total evidenceCount`);
      const anchors = (row.evidence as Array<{ anchor: string }>).map((e) => e.anchor);
      assert.deepEqual(anchors, expectedAnchors[cid].slice(0, 5), `${cid} preserves ascending rowid order capped at 5`);
    }

    // Verify contextPack matches the exact same anchor order and counts.
    const pack = core.contextPack({ task: 'batched evidence anchor ordering rule', limit: 20 });
    for (let i = 0; i < counts.length; i++) {
      const cid = `ev-claim-${i}`;
      const row = pack.claims.find((h) => h.claimId === cid);
      assert.ok(row, `pack claim ${cid} returned`);
      assert.equal(row.evidenceCount, counts[i]);
      const anchors = (row.evidence as Array<{ anchor: string }>).map((e) => e.anchor);
      assert.deepEqual(anchors, expectedAnchors[cid].slice(0, 5));
    }
  } finally {
    core.close();
  }
});

test('contextPack reuses resolveScope once and candidates(status, createdAt) index serves pending diagnostics', () => {
  const dir = fixturePlatforms();
  const dbPath = path.join(dir, 'core.db');
  const core = openCore(dbPath);
  try {
    core.importScout(dir);
    for (let i = 0; i < 6; i++) {
      core.ingestOutcome({ task: `haravan pending task ${i}`, outcome: `outcome detail ${i}`, platform: 'haravan', unitId: 'u-har' });
    }
    const db = rawDb(core);
    const plan = (sql: string) =>
      (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>).map((r) => r.detail).join(' | ');
    assert.match(
      plan("SELECT COUNT(*) AS n, MIN(createdAt) AS oldest FROM candidates WHERE status = 'PENDING'"),
      /USING COVERING INDEX idx_candidates_status_created/,
    );

    let scopeCalls = 0;
    const origResolveScope = core.resolveScope.bind(core);
    core.resolveScope = ((scope: string) => {
      scopeCalls++;
      return origResolveScope(scope);
    }) as typeof core.resolveScope;

    const pack = core.contextPack({
      task: 'haravan settings schema rule',
      platform: 'haravan',
      scope: 'E:\\Work\\themes\\har',
      diagnostics: true,
      limit: 10,
    });
    assert.equal(scopeCalls, 1, 'contextPack calls resolveScope only once, not twice');
    assert.equal(pack.diagnostics?.pendingCount, 6);
    assert.equal(pack.diagnostics?.pendingTop.length, 3);
    assert.equal(pack.diagnostics?.storePendingCount, 6);
  } finally {
    core.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('maintainStorage skips :memory:, runs PASSIVE normally and TRUNCATE when WAL exceeds threshold while restoring busy_timeout', () => {
  const mem = openCore(':memory:');
  try {
    const res = mem.maintainStorage();
    assert.equal(res.skipped, true);
    assert.equal(res.reason, 'memory');
    assert.equal(res.checkpointMode, 'none');
    assert.equal((mem as unknown as { maintenanceTimer: unknown }).maintenanceTimer, null, 'no idle timer on :memory:');
  } finally {
    mem.close();
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'core-maint-'));
  const dbPath = path.join(dir, 'core.db');
  const core = openCore(dbPath, { maintenanceIntervalMs: 0 });
  try {
    for (let i = 0; i < 20; i++) {
      core.recordObservation({ source: 'maint-test', kind: 'k', payload: { idx: i, pad: 'x'.repeat(256) } });
    }
    const passive = core.maintainStorage();
    assert.equal(passive.skipped, false);
    assert.equal(passive.checkpointMode, 'PASSIVE');
    const readBusyTimeout = () => Number((rawDb(core).prepare('PRAGMA busy_timeout').get() as { timeout?: number } | undefined)?.timeout);
    assert.equal(readBusyTimeout(), 5000);

    // Write more data so -wal is non-empty, then trigger TRUNCATE via low threshold.
    for (let i = 0; i < 20; i++) {
      core.recordObservation({ source: 'maint-test', kind: 'k2', payload: { idx: i, pad: 'y'.repeat(256) } });
    }
    const walPath = `${dbPath}-wal`;
    const walBefore = fs.existsSync(walPath) ? fs.statSync(walPath).size : 0;
    assert.ok(walBefore > 0, 'positive control: WAL file is non-empty before TRUNCATE');

    const truncated = core.maintainStorage({ walTruncateThresholdBytes: 1 });
    assert.equal(truncated.skipped, false);
    assert.equal(truncated.checkpointMode, 'TRUNCATE');
    assert.equal(readBusyTimeout(), 5000, 'busy_timeout restored to 5000 after TRUNCATE');
    const walAfter = fs.existsSync(walPath) ? fs.statSync(walPath).size : 0;
    assert.equal(walAfter, 0, 'WAL truncated to 0 bytes when no other reader holds it');
  } finally {
    core.close();
  }

  const ro = openCore(dbPath, { readOnly: true });
  try {
    const roRes = ro.maintainStorage();
    assert.equal(roRes.skipped, true);
    assert.equal(roRes.reason, 'readonly');
  } finally {
    ro.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
