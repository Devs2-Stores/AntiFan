import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  ANTIFAN_LEADER_MIN_BYTES,
  runContextHygieneCheck,
} from '../../scripts/check-context-hygiene.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT = path.join(REPO, 'scripts', 'check-context-hygiene.mjs');
const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), 'context-hygiene-gate-'));
after(() => fs.rmSync(TEMP, { recursive: true, force: true }));

function writeText(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
}

let fixtureSeq = 0;
function makeCleanFixture() {
  fixtureSeq += 1;
  const root = path.join(TEMP, `case-${fixtureSeq}`);
  fs.mkdirSync(root, { recursive: true });

  writeText(
    root,
    'AGENTS.md',
    [
      '# AntiFan repo rules',
      'Policy: `src/omp-hooks/theme-push-policy.ts`.',
      'Restart: `scripts/antifan-restart.ps1` and `src/omp-hooks/app-restart-policy.ts` (`REFUSED_APP_RESTART`).',
      'Telemetry: `anti.telemetry.record_fallback`.',
    ].join('\n'),
  );
  writeText(root, 'CLAUDE.md', '# AntiFan\n@AGENTS.md\nDocs: `docs/README.md`.\n');
  writeText(root, 'README.md', '# AntiFan\nSee [docs/README.md](docs/README.md).\n');
  writeText(root, 'CHANGELOG.md', '# Changelog\n## [v1.3.6]\n- Summary\n');

  writeText(
    root,
    'docs/README.md',
    '# Docs\n- [security-model.md](security-model.md)\n- [operations.md](operations.md)\n- [ui-architecture.md](ui-architecture.md)\n- [mcp-advertised-schema-enforcement.md](mcp-advertised-schema-enforcement.md)\n',
  );
  writeText(
    root,
    'docs/security-model.md',
    '# Security Model\ncontextIsolation, sandbox, nodeIntegration:false, WORKSPACE_MISMATCH, CapabilityBroker.\n',
  );
  writeText(root, 'docs/operations.md', '# Operations\n');
  writeText(root, 'docs/ui-architecture.md', '# UI Architecture\nSee `docs/security-model.md`.\n');
  writeText(root, 'docs/mcp-advertised-schema-enforcement.md', '# MCP Schema Enforcement\n');

  writeText(
    root,
    'src/main/security/security-policy.ts',
    'export function getSecureWebPreferences() { return { contextIsolation: true, sandbox: true, nodeIntegration: false, webSecurity: true }; }\n',
  );
  writeText(root, 'src/main/tools/sample-tool.ts', 'export function ok(ws: string) { return ws; }\n');
  writeText(root, 'src/omp-hooks/theme-push-policy.ts', 'export const POLICY = 1;\n');
  writeText(root, 'src/omp-hooks/app-restart-policy.ts', 'export const RESTART = 1;\n');
  writeText(root, 'scripts/antifan-restart.ps1', 'Write-Output "ok"\n');
  writeText(
    root,
    'scripts/antifan-omp-mcp.cjs',
    [
      'function rawBootstrapFromChannel() {',
      "  if (require.main !== module && process.env.ANTIFAN_MCP_FORCE_STDIN_BOOTSTRAP !== '1') return null;",
      '  return fs.readSync(0, Buffer.alloc(1), 0, 1, null);',
      '}',
    ].join('\n'),
  );
  writeText(
    root,
    'scripts/build-site-clone-if-stale.mjs',
    'export function siteCloneStaleReason() { return null; }\nexport function buildSiteCloneIfStale() { return false; }\n',
  );
  writeText(
    root,
    'package.json',
    JSON.stringify({
      name: 'antifan-fixture',
      scripts: {
        typecheck: 'node scripts/build-site-clone-if-stale.mjs && tsc --noEmit',
        compile: 'node scripts/build-super-core-if-stale.mjs && node scripts/build-site-clone-if-stale.mjs',
      },
    }),
  );

  writeText(
    root,
    'scripts/leader/templates/worker-header.md',
    [
      'Job {{JOB}} round {{ROUND}} issue {{ISSUE_ID}} host {{HOST}} shop {{SHOP}}',
      'Sheet {{SHEET_ID}} {{GID}} {{COL_WORK}} {{COL_NOTE}} {{COL_DONE}}',
      'Report {{REPORT_PATH}} dir {{JOB_DIR}} kind {{KIND}} key {{KEY}}',
      '<!-- if:sheet -->sheet<!-- endif -->',
      '<!-- if:haravan -->--nodelete config/settings_data.json backup/manifest.json otp-fetch.mjs otp-inbox<!-- endif -->',
      'APPROVAL_TOKEN STATUS: NEEDS_INPUT',
    ].join('\n'),
  );
  writeText(
    root,
    'scripts/leader/templates/worker-header-adhoc.md',
    'Adhoc {{JOB}} {{ROUND}} {{TITLE}} {{REPORT_PATH}} {{JOB_DIR}} {{KIND}} {{KEY}}\nSTATUS: NEEDS_INPUT\n',
  );
  writeText(root, 'scripts/leader/templates/close-followup.md', 'Close {{JOB}} {{ROUND}} APPROVAL_TOKEN\n');

  writeText(
    root,
    'skills/antifan-leader/SKILL.md',
    '---\nname: antifan-leader\ndescription: "leader"\n---\n# Leader\nSee `references/dispatch.md`.\n',
  );
  writeText(
    root,
    'skills/antifan-leader/references/dispatch.md',
    `# Dispatch\n${'d'.repeat(ANTIFAN_LEADER_MIN_BYTES)}\n`,
  );

  const learnedPath = path.join(root, '_learned.md');
  fs.writeFileSync(learnedPath, '# AntiFan Learned\n- Short curated technical note.\n', 'utf8');

  return { root, learnedPath };
}

describe('context-hygiene gate (Giỏ 2 — 2-way tests per rule)', () => {
  test('R1 CONTEXT_BUDGET_EXCEEDED: catches over-budget repo file and learned.md (RED), passes under budget (GREEN)', () => {
    const clean = makeCleanFixture();
    const ok = runContextHygieneCheck({ repoRoot: clean.root, learnedPath: clean.learnedPath });
    assert.equal(ok.ok, true, JSON.stringify(ok.violations));

    const overDoc = makeCleanFixture();
    writeText(overDoc.root, 'CLAUDE.md', 'x'.repeat(1001));
    const redDoc = runContextHygieneCheck({ repoRoot: overDoc.root, learnedPath: overDoc.learnedPath });
    assert.equal(redDoc.ok, false);
    assert.ok(redDoc.violations.some((v) => v.rule === 'R1' && v.code === 'CONTEXT_BUDGET_EXCEEDED' && v.file === 'CLAUDE.md'));

    const overLearned = makeCleanFixture();
    fs.writeFileSync(overLearned.learnedPath, 'l'.repeat(15001), 'utf8');
    const redLearned = runContextHygieneCheck({ repoRoot: overLearned.root, learnedPath: overLearned.learnedPath });
    assert.equal(redLearned.ok, false);
    assert.ok(redLearned.violations.some((v) => v.rule === 'R1' && v.code === 'CONTEXT_BUDGET_EXCEEDED' && v.file === overLearned.learnedPath));
  });

  test('R2 STALE_RULE_CONTRADICTION: catches .cursor/rules or blanket theme-CLI ban (RED), passes clean (GREEN)', () => {
    const clean = makeCleanFixture();
    assert.equal(runContextHygieneCheck({ repoRoot: clean.root }).ok, true);

    const staleFile = makeCleanFixture();
    writeText(staleFile.root, '.cursor/rules/theme-rules.md', '# stale');
    const red1 = runContextHygieneCheck({ repoRoot: staleFile.root });
    assert.equal(red1.ok, false);
    assert.ok(red1.violations.some((v) => v.rule === 'R2' && v.code === 'STALE_RULE_CONTRADICTION'));

    const contradiction = makeCleanFixture();
    const origAgents = fs.readFileSync(path.join(contradiction.root, 'AGENTS.md'), 'utf8');
    writeText(contradiction.root, 'AGENTS.md', `${origAgents}\nNEVER auto-run live theme deployment (hrv *).\n`);
    const red2 = runContextHygieneCheck({ repoRoot: contradiction.root });
    assert.equal(red2.ok, false);
    assert.ok(red2.violations.some((v) => v.rule === 'R2' && v.code === 'STALE_RULE_CONTRADICTION' && v.file === 'AGENTS.md'));
  });

  test('R3 SAFETY_ALLOWLIST_MISSING: catches a deleted safety-allowlisted file or stripped anchor (RED), passes intact (GREEN)', () => {
    const clean = makeCleanFixture();
    assert.equal(runContextHygieneCheck({ repoRoot: clean.root }).ok, true);

    const missingFile = makeCleanFixture();
    fs.rmSync(path.join(missingFile.root, 'src/omp-hooks/theme-push-policy.ts'));
    const red1 = runContextHygieneCheck({ repoRoot: missingFile.root });
    assert.equal(red1.ok, false);
    assert.ok(red1.violations.some((v) => v.rule === 'R3' && v.code === 'SAFETY_ALLOWLIST_MISSING'));

    const strippedAnchor = makeCleanFixture();
    writeText(strippedAnchor.root, 'docs/security-model.md', '# Security Model\n');
    const red2 = runContextHygieneCheck({ repoRoot: strippedAnchor.root });
    assert.equal(red2.ok, false);
    assert.ok(red2.violations.some((v) => v.rule === 'R3' && v.code === 'SAFETY_ALLOWLIST_MISSING' && v.file === 'docs/security-model.md'));
  });

  test('R4 DANGLING_DOC_REF: catches broken link/doc ref in md or src/main/*.ts (RED), passes valid refs (GREEN)', () => {
    const clean = makeCleanFixture();
    assert.equal(runContextHygieneCheck({ repoRoot: clean.root }).ok, true);

    const badMdLink = makeCleanFixture();
    writeText(badMdLink.root, 'docs/README.md', '# Docs\n- [missing](superpowers/specs/old.md)\n');
    const red1 = runContextHygieneCheck({ repoRoot: badMdLink.root });
    assert.equal(red1.ok, false);
    assert.ok(red1.violations.some((v) => v.rule === 'R4' && v.code === 'DANGLING_DOC_REF' && v.file === 'docs/README.md'));

    const badTsRef = makeCleanFixture();
    writeText(badTsRef.root, 'src/main/bridge/bridge-health.ts', '// Implements docs/superpowers/specs/2026-09-28-missing.md\n');
    const red2 = runContextHygieneCheck({ repoRoot: badTsRef.root });
    assert.equal(red2.ok, false);
    assert.ok(red2.violations.some((v) => v.rule === 'R4' && v.code === 'DANGLING_DOC_REF' && v.file === 'src/main/bridge/bridge-health.ts'));
  });

  test('R5 SECRET_LEAK_PATTERN: catches token/key in docs or learned.md (RED), passes sanitized docs (GREEN)', () => {
    const clean = makeCleanFixture();
    assert.equal(runContextHygieneCheck({ repoRoot: clean.root, learnedPath: clean.learnedPath }).ok, true);

    const leaked = makeCleanFixture();
    const fakePat = ['ghp_', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ123456'].join('');
    writeText(leaked.root, 'docs/operations.md', `# Operations\nDebug token ${fakePat}\n`);
    const red = runContextHygieneCheck({ repoRoot: leaked.root });
    assert.equal(red.ok, false);
    assert.ok(red.violations.some((v) => v.rule === 'R5' && v.code === 'SECRET_LEAK_PATTERN' && v.file === 'docs/operations.md'));
  });

  test('R6 TEMPLATE_CONTRACT_BROKEN: catches unbalanced if/endif, retired field, or 800-char duplication (RED), passes clean (GREEN)', () => {
    const clean = makeCleanFixture();
    assert.equal(runContextHygieneCheck({ repoRoot: clean.root }).ok, true);

    const unbalanced = makeCleanFixture();
    writeText(unbalanced.root, 'scripts/leader/templates/close-followup.md', '<!-- if:sheet -->unclosed\n');
    const red1 = runContextHygieneCheck({ repoRoot: unbalanced.root });
    assert.equal(red1.ok, false);
    assert.ok(red1.violations.some((v) => v.rule === 'R6' && v.code === 'TEMPLATE_CONTRACT_BROKEN'));

    const duplicated = makeCleanFixture();
    const sharedChunk = 'Shared Haravan OTP guidance block. '.repeat(28);
    assert.ok(sharedChunk.length >= 800);
    const h = fs.readFileSync(path.join(duplicated.root, 'scripts/leader/templates/worker-header.md'), 'utf8');
    const a = fs.readFileSync(path.join(duplicated.root, 'scripts/leader/templates/worker-header-adhoc.md'), 'utf8');
    writeText(duplicated.root, 'scripts/leader/templates/worker-header.md', `${h}\n${sharedChunk}\n`);
    writeText(duplicated.root, 'scripts/leader/templates/worker-header-adhoc.md', `${a}\n${sharedChunk}\n`);
    const red2 = runContextHygieneCheck({ repoRoot: duplicated.root });
    assert.equal(red2.ok, false);
    assert.ok(red2.violations.some((v) => v.rule === 'R6' && v.code === 'TEMPLATE_CONTRACT_BROKEN' && v.file === 'scripts/leader/templates/worker-header-adhoc.md'));
  });

  test('R7 IPC_SECURITY_BOUNDARY_VIOLATION: catches nodeIntegration:true and tool || process.cwd() fallback (RED), passes hardened (GREEN)', () => {
    const clean = makeCleanFixture();
    assert.equal(runContextHygieneCheck({ repoRoot: clean.root }).ok, true);

    const unsafeIpc = makeCleanFixture();
    writeText(unsafeIpc.root, 'src/main/browser/bad-window.ts', 'const prefs = { nodeIntegration: true };\n');
    const red1 = runContextHygieneCheck({ repoRoot: unsafeIpc.root });
    assert.equal(red1.ok, false);
    assert.ok(red1.violations.some((v) => v.rule === 'R7' && v.code === 'IPC_SECURITY_BOUNDARY_VIOLATION'));

    const unsafeCwd = makeCleanFixture();
    writeText(unsafeCwd.root, 'src/main/tools/bad-tool.ts', 'export const root = input.workspaceRoot || process.cwd();\n');
    const red2 = runContextHygieneCheck({ repoRoot: unsafeCwd.root });
    assert.equal(red2.ok, false);
    assert.ok(red2.violations.some((v) => v.rule === 'R7' && v.code === 'IPC_SECURITY_BOUNDARY_VIOLATION' && v.file === 'src/main/tools/bad-tool.ts'));
  });

  test('R8 SKILL_CONTRACT_VIOLATION: catches frontmatter name mismatch or undersized antifan-leader (RED), passes valid skill (GREEN)', () => {
    const clean = makeCleanFixture();
    assert.equal(runContextHygieneCheck({ repoRoot: clean.root }).ok, true);

    const badFm = makeCleanFixture();
    writeText(badFm.root, 'skills/antifan-leader/SKILL.md', '---\nname: wrong-name\n---\n');
    const red1 = runContextHygieneCheck({ repoRoot: badFm.root });
    assert.equal(red1.ok, false);
    assert.ok(red1.violations.some((v) => v.rule === 'R8' && v.code === 'SKILL_CONTRACT_VIOLATION'));

    const tooSmall = makeCleanFixture();
    writeText(tooSmall.root, 'skills/antifan-leader/references/dispatch.md', 'too small\n');
    const red2 = runContextHygieneCheck({ repoRoot: tooSmall.root });
    assert.equal(red2.ok, false);
    assert.ok(red2.violations.some((v) => v.rule === 'R8' && v.code === 'SKILL_CONTRACT_VIOLATION'));
  });

  test('R9 MCP_BOOTSTRAP_LIBRARY_STDIN_GUARD: catches unguarded fs.readSync(0) or missing site-clone auto-build wiring (RED), passes guarded (GREEN)', () => {
    const clean = makeCleanFixture();
    assert.equal(runContextHygieneCheck({ repoRoot: clean.root }).ok, true);

    const unguardedMcp = makeCleanFixture();
    writeText(
      unguardedMcp.root,
      'scripts/antifan-omp-mcp.cjs',
      'function rawBootstrapFromChannel() {\n  return fs.readSync(0, Buffer.alloc(1), 0, 1, null);\n}\n',
    );
    const red1 = runContextHygieneCheck({ repoRoot: unguardedMcp.root });
    assert.equal(red1.ok, false);
    assert.ok(
      red1.violations.some(
        (v) => v.rule === 'R9' && v.code === 'MCP_BOOTSTRAP_LIBRARY_STDIN_GUARD' && v.file === 'scripts/antifan-omp-mcp.cjs',
      ),
    );

    const missingScript = makeCleanFixture();
    fs.rmSync(path.join(missingScript.root, 'scripts/build-site-clone-if-stale.mjs'));
    const red2 = runContextHygieneCheck({ repoRoot: missingScript.root });
    assert.equal(red2.ok, false);
    assert.ok(
      red2.violations.some(
        (v) => v.rule === 'R9' && v.code === 'MCP_BOOTSTRAP_LIBRARY_STDIN_GUARD' && v.file === 'scripts/build-site-clone-if-stale.mjs',
      ),
    );

    const unwiredPkg = makeCleanFixture();
    writeText(unwiredPkg.root, 'package.json', JSON.stringify({ name: 'x', scripts: { typecheck: 'tsc --noEmit', compile: 'tsc' } }));
    const red3 = runContextHygieneCheck({ repoRoot: unwiredPkg.root });
    assert.equal(red3.ok, false);
    assert.ok(
      red3.violations.some((v) => v.rule === 'R9' && v.code === 'MCP_BOOTSTRAP_LIBRARY_STDIN_GUARD' && v.file === 'package.json'),
    );

    const lateDirectTypecheck = makeCleanFixture();
    writeText(
      lateDirectTypecheck.root,
      'package.json',
      JSON.stringify({
        name: 'x',
        scripts: {
          typecheck: 'tsc --noEmit && node scripts/build-site-clone-if-stale.mjs',
          compile: 'node scripts/build-site-clone-if-stale.mjs && node scripts/tsc-gate.mjs -p ./',
        },
      }),
    );
    const red4 = runContextHygieneCheck({ repoRoot: lateDirectTypecheck.root });
    assert.equal(red4.ok, false);
    assert.ok(
      red4.violations.some((v) => v.rule === 'R9' && v.code === 'MCP_BOOTSTRAP_LIBRARY_STDIN_GUARD' && v.file === 'package.json'),
    );
  });

  test('R9 delegated compile-pipeline: verifies actual --dry wave ordering before tsc-gate (GREEN/RED)', () => {
    const delegatedOk = makeCleanFixture();
    writeText(
      delegatedOk.root,
      'package.json',
      JSON.stringify({
        name: 'antifan-fixture',
        scripts: {
          typecheck: 'node scripts/build-site-clone-if-stale.mjs && node scripts/tsc-gate.mjs -p ./ --noEmit',
          compile: 'node scripts/compile-pipeline.mjs',
          'compile:app': 'node scripts/compile-pipeline.mjs --app',
        },
      }),
    );
    writeText(
      delegatedOk.root,
      'scripts/compile-pipeline.mjs',
      [
        "const appOnly = process.argv.includes('--app');",
        "if (process.argv.includes('--dry')) {",
        "  console.log(`[compile] mode=${appOnly ? 'app' : 'full'} (dry-run)`);",
        "  console.log('  waveA (parallel):');",
        "  console.log('    node scripts/build-site-clone-if-stale.mjs');",
        "  console.log('  waveB (sequential):');",
        "  console.log(`    node scripts/tsc-gate.mjs -p ${appOnly ? 'tsconfig.app.json' : './'}`);",
        '}',
      ].join('\n'),
    );
    const okRes = runContextHygieneCheck({ repoRoot: delegatedOk.root });
    assert.equal(okRes.ok, true, JSON.stringify(okRes.violations));

    // RED 1: delegated script missing
    const missingPipeline = makeCleanFixture();
    writeText(
      missingPipeline.root,
      'package.json',
      JSON.stringify({
        name: 'antifan-fixture',
        scripts: {
          typecheck: 'node scripts/build-site-clone-if-stale.mjs && node scripts/tsc-gate.mjs -p ./ --noEmit',
          compile: 'node scripts/compile-pipeline.mjs',
        },
      }),
    );
    const redMissing = runContextHygieneCheck({ repoRoot: missingPipeline.root });
    assert.equal(redMissing.ok, false);
    assert.ok(
      redMissing.violations.some((v) => v.rule === 'R9' && v.file === 'package.json' && v.message.includes('missing pipeline')),
    );

    // RED 2: comment-only mention in compile-pipeline.mjs (not scheduled in --dry)
    const commentOnly = makeCleanFixture();
    writeText(
      commentOnly.root,
      'package.json',
      JSON.stringify({
        name: 'antifan-fixture',
        scripts: {
          typecheck: 'node scripts/build-site-clone-if-stale.mjs && node scripts/tsc-gate.mjs -p ./ --noEmit',
          compile: 'node scripts/compile-pipeline.mjs',
        },
      }),
    );
    writeText(
      commentOnly.root,
      'scripts/compile-pipeline.mjs',
      [
        '// scripts/build-site-clone-if-stale.mjs (commented out)',
        "console.log('  waveA (parallel):');",
        "console.log('    node scripts/build-super-core-if-stale.mjs');",
        "console.log('  waveB (sequential):');",
        "console.log('    node scripts/tsc-gate.mjs -p ./');",
      ].join('\n'),
    );
    const redComment = runContextHygieneCheck({ repoRoot: commentOnly.root });
    assert.equal(redComment.ok, false);
    assert.ok(
      redComment.violations.some((v) => v.rule === 'R9' && v.file === 'package.json' && v.message.includes('does not schedule')),
    );

    // RED 3: scheduled AFTER tsc-gate (waveC after waveB)
    const lateWave = makeCleanFixture();
    writeText(
      lateWave.root,
      'package.json',
      JSON.stringify({
        name: 'antifan-fixture',
        scripts: {
          typecheck: 'node scripts/build-site-clone-if-stale.mjs && node scripts/tsc-gate.mjs -p ./ --noEmit',
          compile: 'node scripts/compile-pipeline.mjs',
        },
      }),
    );
    writeText(
      lateWave.root,
      'scripts/compile-pipeline.mjs',
      [
        "console.log('  waveB (sequential):');",
        "console.log('    node scripts/tsc-gate.mjs -p ./');",
        "console.log('  waveC (parallel):');",
        "console.log('    node scripts/build-site-clone-if-stale.mjs');",
      ].join('\n'),
    );
    const redLate = runContextHygieneCheck({ repoRoot: lateWave.root });
    assert.equal(redLate.ok, false);
    assert.ok(
      redLate.violations.some((v) => v.rule === 'R9' && v.file === 'package.json' && v.message.includes('before tsc-gate')),
    );

    // RED 4: compile:app drops build-site-clone-if-stale while compile keeps it
    const appDrops = makeCleanFixture();
    writeText(
      appDrops.root,
      'package.json',
      JSON.stringify({
        name: 'antifan-fixture',
        scripts: {
          typecheck: 'node scripts/build-site-clone-if-stale.mjs && node scripts/tsc-gate.mjs -p ./ --noEmit',
          compile: 'node scripts/compile-pipeline.mjs',
          'compile:app': 'node scripts/compile-pipeline.mjs --app',
        },
      }),
    );
    writeText(
      appDrops.root,
      'scripts/compile-pipeline.mjs',
      [
        "const appOnly = process.argv.includes('--app');",
        "console.log('  waveA (parallel):');",
        "if (!appOnly) console.log('    node scripts/build-site-clone-if-stale.mjs');",
        "console.log('  waveB (sequential):');",
        "console.log('    node scripts/tsc-gate.mjs -p ./');",
      ].join('\n'),
    );
    const redApp = runContextHygieneCheck({ repoRoot: appDrops.root });
    assert.equal(redApp.ok, false);
    assert.ok(
      redApp.violations.some((v) => v.rule === 'R9' && v.file === 'package.json' && v.message.includes('compile:app')),
    );
  });

  test('CLI scripts/check-context-hygiene.mjs returns exit 0 on clean fixture and exit 1 on violating fixture', () => {
    const clean = makeCleanFixture();
    const okCli = spawnSync(process.execPath, [SCRIPT, '--root', clean.root, '--learned-path', clean.learnedPath, '--json'], {
      encoding: 'utf8',
    });
    assert.equal(okCli.status, 0, okCli.stdout || okCli.stderr);
    assert.equal(JSON.parse(okCli.stdout).ok, true);

    writeText(clean.root, '.cursor/rules/development-rules.md', '# stale');
    const redCli = spawnSync(process.execPath, [SCRIPT, '--root', clean.root, '--learned-path', clean.learnedPath, '--json'], {
      encoding: 'utf8',
    });
    assert.equal(redCli.status, 1);
    assert.equal(JSON.parse(redCli.stdout).ok, false);
  });

  test('real repository passes every context-hygiene gate (R1-R9)', () => {
    const res = runContextHygieneCheck({ repoRoot: REPO });
    assert.equal(res.ok, true, JSON.stringify(res.violations, null, 2));
  });
});
