#!/usr/bin/env node
/**
 * Context Hygiene Gate (R1-R9): mechanical enforcement of instruction budgets,
 * stale-rule removal, Safety Allowlist anchors, non-dangling doc links, secret
 * leak hygiene, worker template contracts, IPC security boundaries,
 * managed skill floor/frontmatter contracts, and runtime/bootstrap guards.
 *
 * Usage:
 *   node scripts/check-context-hygiene.mjs [--root <dir>] [--learned-path <file>] [--json]
 */

import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const CONTEXT_BUDGETS = Object.freeze({
  'AGENTS.md': 4500,
  'CLAUDE.md': 1000,
  'README.md': 8000,
  'CHANGELOG.md': 30000,
  'docs/README.md': 4000,
  'docs/mcp-advertised-schema-enforcement.md': 5000,
  'docs/operations.md': 35000,
  'docs/ui-architecture.md': 25000,
  'scripts/leader/templates/worker-header.md': 18000,
  'scripts/leader/templates/worker-header-adhoc.md': 8000,
  'skills/antifan-leader/SKILL.md': 18000,
});

export const LEARNED_MD_MAX_CHARS = 15000;
export const ANTIFAN_LEADER_MIN_BYTES = 155000;
export const TEMPLATE_DUPLICATION_WINDOW = 800;

export const BANNED_STALE_RULE_FILES = Object.freeze([
  '.cursor/rules/development-rules.md',
  '.cursor/rules/testing-rules.md',
  '.cursor/rules/theme-rules.md',
]);

export const REQUIRED_SAFETY_FILES = Object.freeze([
  'docs/security-model.md',
  'AGENTS.md',
  'src/omp-hooks/theme-push-policy.ts',
  'src/omp-hooks/app-restart-policy.ts',
  'scripts/antifan-restart.ps1',
  'scripts/leader/templates/worker-header.md',
]);

export const REQUIRED_SAFETY_ANCHORS = Object.freeze({
  'docs/security-model.md': [
    'contextIsolation',
    'sandbox',
    'nodeIntegration:false',
    'WORKSPACE_MISMATCH',
    'CapabilityBroker',
  ],
  'AGENTS.md': [
    'theme-push-policy.ts',
    'antifan-restart.ps1',
    'app-restart-policy.ts',
    'REFUSED_APP_RESTART',
    'anti.telemetry.record_fallback',
  ],
  'scripts/leader/templates/worker-header.md': [
    'APPROVAL_TOKEN',
    'STATUS: NEEDS_INPUT',
    '--nodelete',
    'config/settings_data.json',
    'backup/manifest.json',
    'otp-fetch.mjs',
    'otp-inbox',
  ],
});

const WORKER_HEADER_PLACEHOLDERS = Object.freeze([
  '{{JOB}}',
  '{{ROUND}}',
  '{{ISSUE_ID}}',
  '{{HOST}}',
  '{{SHOP}}',
  '{{SHEET_ID}}',
  '{{GID}}',
  '{{COL_WORK}}',
  '{{COL_NOTE}}',
  '{{COL_DONE}}',
  '{{REPORT_PATH}}',
  '{{JOB_DIR}}',
  '{{KIND}}',
  '{{KEY}}',
]);

const WORKER_ADHOC_PLACEHOLDERS = Object.freeze([
  '{{JOB}}',
  '{{ROUND}}',
  '{{TITLE}}',
  '{{REPORT_PATH}}',
  '{{JOB_DIR}}',
  '{{KIND}}',
  '{{KEY}}',
]);

const RETIRED_TEMPLATE_FIELDS = Object.freeze([
  'filesChanged',
  'commentPosted',
  'stageSet',
  '"key": "<',
]);

const SECRET_PATTERNS = Object.freeze([
  { id: 'github_pat', re: /\bghp_[A-Za-z0-9]{20,}\b/g },
  { id: 'github_fine_pat', re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g },
  { id: 'openai_sk_key', re: /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{24,}\b/g },
  { id: 'google_api_key', re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { id: 'private_key_pem', re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/g },
  {
    id: 'bearer_token',
    re: /\bBearer\s+(?!<|[A-Za-z]*example|xxxx|token\b|placeholder)[A-Za-z0-9._-]{24,}\b/gi,
  },
  {
    id: 'antifan_secret_assign',
    re: /\bANTIFAN_SECRET_[A-Z0-9_]+\s*=\s*(?!<|example|xxxx)[A-Za-z0-9+\/_=-]{12,}/g,
  },
]);

function walkFiles(dir, predicate, out = []) {
  if (!fs.existsSync(dir)) return out;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === '.compiled') continue;
      walkFiles(full, predicate, out);
    } else if (entry.isFile() && predicate(full, entry.name)) {
      out.push(full);
    }
  }
  return out.sort();
}

function toPosixRel(root, filePath) {
  return path.relative(root, filePath).replace(/\\/g, '/');
}

function readUtf8IfExists(filePath) {
  if (!fs.existsSync(filePath)) return null;
  return fs.readFileSync(filePath, 'utf8');
}

function isCommentLine(line) {
  const trimmed = line.trim();
  return trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*');
}

function isInsideRoot(root, resolvedPath) {
  const rel = path.relative(root, resolvedPath);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function collectMarkdownFilesForDocCheck(repoRoot) {
  const files = [];
  for (const top of ['AGENTS.md', 'CLAUDE.md', 'README.md']) {
    const p = path.join(repoRoot, top);
    if (fs.existsSync(p)) files.push(p);
  }
  walkFiles(path.join(repoRoot, 'docs'), (_, name) => name.endsWith('.md'), files);
  walkFiles(path.join(repoRoot, 'scripts', 'leader', 'templates'), (_, name) => name.endsWith('.md'), files);
  walkFiles(path.join(repoRoot, 'skills'), (_, name) => name.endsWith('.md'), files);
  return [...new Set(files)].sort();
}

function checkR1Budgets(repoRoot, learnedPath, violations, stats) {
  stats.budgets = {};
  for (const [rel, maxChars] of Object.entries(CONTEXT_BUDGETS)) {
    const full = path.join(repoRoot, rel);
    const content = readUtf8IfExists(full);
    if (content === null) continue;
    const chars = content.length;
    stats.budgets[rel] = { chars, maxChars, over: chars > maxChars };
    if (chars > maxChars) {
      violations.push({
        rule: 'R1',
        code: 'CONTEXT_BUDGET_EXCEEDED',
        file: rel,
        message: `${rel} has ${chars} chars, exceeding budget ${maxChars}`,
      });
    }
  }
  if (learnedPath) {
    const learnedText = readUtf8IfExists(learnedPath);
    if (learnedText !== null) {
      const chars = learnedText.length;
      stats.budgets.learnedMd = { chars, maxChars: LEARNED_MD_MAX_CHARS, over: chars > LEARNED_MD_MAX_CHARS };
      if (chars > LEARNED_MD_MAX_CHARS) {
        violations.push({
          rule: 'R1',
          code: 'CONTEXT_BUDGET_EXCEEDED',
          file: learnedPath,
          message: `learned.md has ${chars} chars, exceeding budget ${LEARNED_MD_MAX_CHARS}`,
        });
      }
    }
  }
}

function checkR2StaleRules(repoRoot, violations) {
  for (const rel of BANNED_STALE_RULE_FILES) {
    if (fs.existsSync(path.join(repoRoot, rel))) {
      violations.push({
        rule: 'R2',
        code: 'STALE_RULE_CONTRADICTION',
        file: rel,
        message: `Stale duplicate rule file still exists: ${rel}`,
      });
    }
  }
  const contradictionRe = /NEVER[^.\n]{0,120}(?:hrv\s*\*|haravan\s+theme\s+push|auto-run\s+live\s+theme\s+deployment)/i;
  for (const rel of ['AGENTS.md', 'CLAUDE.md']) {
    const text = readUtf8IfExists(path.join(repoRoot, rel));
    if (text && contradictionRe.test(text)) {
      violations.push({
        rule: 'R2',
        code: 'STALE_RULE_CONTRADICTION',
        file: rel,
        message: `${rel} contains blanket theme-CLI ban contradicting theme-push-policy.ts`,
      });
    }
  }
}

function checkR3SafetyAllowlist(repoRoot, violations) {
  for (const rel of REQUIRED_SAFETY_FILES) {
    if (!fs.existsSync(path.join(repoRoot, rel))) {
      violations.push({
        rule: 'R3',
        code: 'SAFETY_ALLOWLIST_MISSING',
        file: rel,
        message: `Required Safety Allowlist file is missing: ${rel}`,
      });
    }
  }
  for (const [rel, anchors] of Object.entries(REQUIRED_SAFETY_ANCHORS)) {
    const text = readUtf8IfExists(path.join(repoRoot, rel));
    if (text === null) continue;
    for (const anchor of anchors) {
      if (!text.includes(anchor)) {
        violations.push({
          rule: 'R3',
          code: 'SAFETY_ALLOWLIST_MISSING',
          file: rel,
          message: `Safety Allowlist anchor '${anchor}' missing from ${rel}`,
        });
      }
    }
  }
}

function checkR4DanglingDocRefs(repoRoot, mdFiles, violations) {
  const skipTarget = (t) =>
    !t ||
    t.startsWith('#') ||
    /^(?:https?:|mailto:|skill:|file:)/i.test(t) ||
    /[*<>{}]/.test(t);

  for (const fullFile of mdFiles) {
    const relFile = toPosixRel(repoRoot, fullFile);
    const dir = path.dirname(fullFile);
    const text = fs.readFileSync(fullFile, 'utf8');
    const seen = new Set();

    // 1. Markdown links [label](target.md)
    const linkRe = /\[[^\]]*\]\(([^)\s]+)\)/g;
    for (const m of text.matchAll(linkRe)) {
      const clean = m[1].split('#')[0].split('?')[0].replace(/^\.\//, '');
      if (skipTarget(clean) || !clean.endsWith('.md')) continue;
      const fromDir = path.resolve(dir, clean);
      const fromRoot = path.resolve(repoRoot, clean);
      const exists =
        (isInsideRoot(repoRoot, fromDir) && fs.existsSync(fromDir)) ||
        (isInsideRoot(repoRoot, fromRoot) && fs.existsSync(fromRoot));
      if (!exists && !seen.has(`link:${clean}`)) {
        seen.add(`link:${clean}`);
        violations.push({
          rule: 'R4',
          code: 'DANGLING_DOC_REF',
          file: relFile,
          message: `Dangling markdown link target '${m[1]}' in ${relFile}`,
        });
      }
    }

    // 2. Explicit repo paths to docs/, .cursor/rules/, scripts/leader/templates/, or skill references/
    const explicitRe = /(^|[\s`'"(])((?:docs\/[A-Za-z0-9_./-]+|\.cursor\/rules\/[A-Za-z0-9_./-]+|scripts\/leader\/templates\/[A-Za-z0-9_.-]+|references\/[A-Za-z0-9_.-]+)\.md)\b/g;
    for (const m of text.matchAll(explicitRe)) {
      const prefix = m[1];
      const idx = m.index ?? 0;
      const before = text.slice(Math.max(0, idx - 24), idx + prefix.length);
      if (/plans\/|https?:\/\/|\.\.\//.test(before)) continue;
      const target = m[2];
      if (skipTarget(target)) continue;

      let resolved = null;
      if (target.startsWith('references/')) {
        if (!relFile.startsWith('skills/')) continue;
        const skillMatch = /^skills\/([^/]+)\//.exec(relFile);
        if (!skillMatch) continue;
        resolved = path.join(repoRoot, 'skills', skillMatch[1], target);
      } else {
        resolved = path.join(repoRoot, target);
      }
      if (resolved && !fs.existsSync(resolved) && !seen.has(`ref:${target}`)) {
        seen.add(`ref:${target}`);
        violations.push({
          rule: 'R4',
          code: 'DANGLING_DOC_REF',
          file: relFile,
          message: `Dangling explicit doc/rule reference '${target}' in ${relFile}`,
        });
      }
    }
  }

  // 3. References to docs/*.md or .cursor/rules/*.md inside src/main/**/*.ts
  const mainTsFiles = walkFiles(path.join(repoRoot, 'src', 'main'), (_, name) => name.endsWith('.ts'));
  const tsRefRe = /(^|[\s`'"])((?:docs\/[A-Za-z0-9_./-]+|\.cursor\/rules\/[A-Za-z0-9_./-]+)\.md)\b/g;
  for (const fullFile of mainTsFiles) {
    const relFile = toPosixRel(repoRoot, fullFile);
    const text = fs.readFileSync(fullFile, 'utf8');
    const seen = new Set();
    for (const m of text.matchAll(tsRefRe)) {
      const idx = m.index ?? 0;
      const before = text.slice(Math.max(0, idx - 24), idx + m[1].length);
      if (/plans\/|https?:\/\//.test(before)) continue;
      const target = m[2];
      if (skipTarget(target)) continue;
      if (!fs.existsSync(path.join(repoRoot, target)) && !seen.has(target)) {
        seen.add(target);
        violations.push({
          rule: 'R4',
          code: 'DANGLING_DOC_REF',
          file: relFile,
          message: `Dangling doc/rule reference '${target}' in ${relFile}`,
        });
      }
    }
  }
}

function checkR5SecretPatterns(repoRoot, mdFiles, learnedPath, violations) {
  const targets = mdFiles.map((full) => ({ rel: toPosixRel(repoRoot, full), full }));
  if (learnedPath && fs.existsSync(learnedPath)) {
    targets.push({ rel: learnedPath, full: learnedPath });
  }
  for (const { rel, full } of targets) {
    const text = fs.readFileSync(full, 'utf8');
    for (const { id, re } of SECRET_PATTERNS) {
      re.lastIndex = 0;
      if (re.test(text)) {
        violations.push({
          rule: 'R5',
          code: 'SECRET_LEAK_PATTERN',
          file: rel,
          message: `Potential secret pattern (${id}) detected in ${rel}`,
        });
      }
    }
  }
}

function checkR6TemplateContract(repoRoot, violations) {
  const tplDir = path.join(repoRoot, 'scripts', 'leader', 'templates');
  const headerRel = 'scripts/leader/templates/worker-header.md';
  const adhocRel = 'scripts/leader/templates/worker-header-adhoc.md';
  const headerText = readUtf8IfExists(path.join(repoRoot, headerRel));
  const adhocText = readUtf8IfExists(path.join(repoRoot, adhocRel));

  if (headerText !== null) {
    for (const ph of WORKER_HEADER_PLACEHOLDERS) {
      if (!headerText.includes(ph)) {
        violations.push({
          rule: 'R6',
          code: 'TEMPLATE_CONTRACT_BROKEN',
          file: headerRel,
          message: `Missing required placeholder ${ph} in ${headerRel}`,
        });
      }
    }
  }

  if (adhocText !== null) {
    for (const ph of WORKER_ADHOC_PLACEHOLDERS) {
      if (!adhocText.includes(ph)) {
        violations.push({
          rule: 'R6',
          code: 'TEMPLATE_CONTRACT_BROKEN',
          file: adhocRel,
          message: `Missing required placeholder ${ph} in ${adhocRel}`,
        });
      }
    }
  }

  const templateFiles = walkFiles(tplDir, (_, name) => name.endsWith('.md'));
  for (const fullFile of templateFiles) {
    const rel = toPosixRel(repoRoot, fullFile);
    const text = fs.readFileSync(fullFile, 'utf8');

    for (const stale of RETIRED_TEMPLATE_FIELDS) {
      if (text.includes(stale)) {
        violations.push({
          rule: 'R6',
          code: 'TEMPLATE_CONTRACT_BROKEN',
          file: rel,
          message: `Retired report field ${stale} referenced in ${rel}`,
        });
      }
    }

    let depth = 0;
    let unbalanced = false;
    const tagRe = /<!--\s*(if:[a-z0-9_-]+|endif)\s*-->/gi;
    for (const m of text.matchAll(tagRe)) {
      if (m[1].toLowerCase().startsWith('if:')) depth += 1;
      else {
        depth -= 1;
        if (depth < 0) {
          unbalanced = true;
          break;
        }
      }
    }
    if (unbalanced || depth !== 0) {
      violations.push({
        rule: 'R6',
        code: 'TEMPLATE_CONTRACT_BROKEN',
        file: rel,
        message: `Unbalanced <!-- if:... --> / <!-- endif --> blocks in ${rel}`,
      });
    }
  }

  if (headerText !== null && adhocText !== null) {
    const normHeader = headerText.replace(/\r\n/g, '\n');
    const normAdhoc = adhocText.replace(/\r\n/g, '\n');
    if (normHeader.length >= TEMPLATE_DUPLICATION_WINDOW && normAdhoc.length >= TEMPLATE_DUPLICATION_WINDOW) {
      for (let i = 0; i <= normAdhoc.length - TEMPLATE_DUPLICATION_WINDOW; i += 50) {
        const slice = normAdhoc.slice(i, i + TEMPLATE_DUPLICATION_WINDOW);
        if (normHeader.includes(slice)) {
          violations.push({
            rule: 'R6',
            code: 'TEMPLATE_CONTRACT_BROKEN',
            file: adhocRel,
            message: `worker-header-adhoc.md duplicates >= ${TEMPLATE_DUPLICATION_WINDOW} consecutive chars from worker-header.md`,
          });
          break;
        }
      }
    }
  }
}

function checkR7IpcSecurityBoundary(repoRoot, violations) {
  const mainTsFiles = walkFiles(
    path.join(repoRoot, 'src', 'main'),
    (_, name) => name.endsWith('.ts') && !name.endsWith('.test.ts'),
  );
  const unsafePrefsChecks = [
    { label: 'nodeIntegration: true', re: /\bnodeIntegration\s*:\s*true\b/ },
    { label: 'contextIsolation: false', re: /\bcontextIsolation\s*:\s*false\b/ },
    { label: 'webSecurity: false', re: /\bwebSecurity\s*:\s*false\b/ },
  ];

  for (const fullFile of mainTsFiles) {
    const rel = toPosixRel(repoRoot, fullFile);
    const lines = fs.readFileSync(fullFile, 'utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (isCommentLine(line)) continue;
      for (const { label, re } of unsafePrefsChecks) {
        if (re.test(line)) {
          violations.push({
            rule: 'R7',
            code: 'IPC_SECURITY_BOUNDARY_VIOLATION',
            file: rel,
            message: `Unsafe WebPreferences flag (${label}) at ${rel}:${i + 1}`,
          });
        }
      }
    }
  }

  const secPolicyRel = 'src/main/security/security-policy.ts';
  const secPolicyText = readUtf8IfExists(path.join(repoRoot, secPolicyRel));
  if (secPolicyText !== null) {
    for (const requiredFlag of [
      'contextIsolation: true',
      'sandbox: true',
      'nodeIntegration: false',
      'webSecurity: true',
    ]) {
      if (!secPolicyText.includes(requiredFlag)) {
        violations.push({
          rule: 'R7',
          code: 'IPC_SECURITY_BOUNDARY_VIOLATION',
          file: secPolicyRel,
          message: `getSecureWebPreferences in ${secPolicyRel} is missing '${requiredFlag}'`,
        });
      }
    }
  }

  const toolTsFiles = walkFiles(
    path.join(repoRoot, 'src', 'main', 'tools'),
    (_, name) => name.endsWith('.ts') && !name.endsWith('.test.ts'),
  );
  for (const fullFile of toolTsFiles) {
    const rel = toPosixRel(repoRoot, fullFile);
    const lines = fs.readFileSync(fullFile, 'utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (isCommentLine(line)) continue;
      if (/\|\|\s*process\.cwd\(\)/.test(line)) {
        violations.push({
          rule: 'R7',
          code: 'IPC_SECURITY_BOUNDARY_VIOLATION',
          file: rel,
          message: `Ambient cwd fallback '|| process.cwd()' in fail-closed tool module ${rel}:${i + 1}`,
        });
      }
    }
  }
}

function checkR8SkillContracts(repoRoot, violations, stats) {
  const skillsRoot = path.join(repoRoot, 'skills');
  if (!fs.existsSync(skillsRoot)) return;
  let dirs;
  try {
    dirs = fs.readdirSync(skillsRoot, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {
    return;
  }

  stats.skills = {};
  for (const d of dirs) {
    const skillDir = path.join(skillsRoot, d.name);
    const skillMdPath = path.join(skillDir, 'SKILL.md');
    if (!fs.existsSync(skillMdPath)) continue;
    const rel = `skills/${d.name}/SKILL.md`;
    const text = fs.readFileSync(skillMdPath, 'utf8');
    const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
    const nameMatch = fmMatch ? /^name:\s*(.+)$/m.exec(fmMatch[1]) : null;
    const declaredName = nameMatch ? nameMatch[1].trim().replace(/^["']|["']$/g, '') : null;
    if (declaredName !== d.name) {
      violations.push({
        rule: 'R8',
        code: 'SKILL_CONTRACT_VIOLATION',
        file: rel,
        message: `${rel} frontmatter name is ${JSON.stringify(declaredName)}, expected ${JSON.stringify(d.name)}`,
      });
    }
    const allFiles = walkFiles(skillDir, () => true);
    const totalBytes = allFiles.reduce((sum, f) => sum + fs.statSync(f).size, 0);
    stats.skills[d.name] = { files: allFiles.length, bytes: totalBytes };
    if (d.name === 'antifan-leader' && totalBytes < ANTIFAN_LEADER_MIN_BYTES) {
      violations.push({
        rule: 'R8',
        code: 'SKILL_CONTRACT_VIOLATION',
        file: 'skills/antifan-leader',
        message: `skills/antifan-leader total bytes ${totalBytes} is below floor ${ANTIFAN_LEADER_MIN_BYTES} (install size guard)`,
      });
    }
  }
}

function normalizeStepScript(scriptToken) {
  return scriptToken.replace(/\\/g, '/').replace(/^\.\//, '');
}

function isTscStepScript(scriptToken) {
  const norm = normalizeStepScript(scriptToken);
  return norm === 'scripts/tsc-gate.mjs' || norm === 'tsc' || /(?:^|\/)tsc(?:\.js)?$/.test(norm);
}

function parsePipelineDryRunWaves(stdout) {
  const waves = [];
  let currentWave = null;
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const waveMatch = /^\s{2}(wave\w+)\s+\((parallel|sequential)\):\s*$/.exec(rawLine);
    if (waveMatch) {
      currentWave = { name: waveMatch[1], mode: waveMatch[2], steps: [] };
      waves.push(currentWave);
      continue;
    }
    const stepMatch = /^\s{4}node\s+(\S+)(?:\s+(.*))?$/.exec(rawLine);
    if (stepMatch && currentWave) {
      currentWave.steps.push(normalizeStepScript(stepMatch[1]));
    }
  }
  return waves;
}

function verifySiteCloneWiringInCommand(repoRoot, scriptName, cmd) {
  if (typeof cmd !== 'string' || !cmd.trim()) {
    return { ok: false, reason: `scripts.${scriptName} is missing or empty` };
  }

  // Case 1: direct shell chain in package.json (e.g. `node scripts/build-site-clone-if-stale.mjs && ...`)
  if (cmd.includes('build-site-clone-if-stale.mjs')) {
    const segments = cmd.split(/&&|;/).map((s) => s.trim()).filter(Boolean);
    let siteCloneSeg = -1;
    let firstTscSeg = -1;
    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i];
      if (siteCloneSeg === -1 && /\bnode\s+(?:[^\s&|;]*\/)?build-site-clone-if-stale\.mjs\b/.test(seg)) {
        siteCloneSeg = i;
      }
      if (
        firstTscSeg === -1 &&
        (/(?:^|\s)(?:npx\s+)?tsc(?:\s|$)/.test(seg) || /\bscripts\/tsc-gate\.mjs\b/.test(seg))
      ) {
        firstTscSeg = i;
      }
    }
    if (siteCloneSeg === -1) {
      return { ok: false, reason: `scripts.${scriptName} does not execute scripts/build-site-clone-if-stale.mjs` };
    }
    if (firstTscSeg !== -1 && siteCloneSeg >= firstTscSeg) {
      return {
        ok: false,
        reason: `scripts.${scriptName} invokes scripts/build-site-clone-if-stale.mjs after tsc`,
      };
    }
    return { ok: true };
  }

  // Case 2: delegated build pipeline script under scripts/ (e.g. `node scripts/compile-pipeline.mjs [--app]`)
  const delegatedMatch = /^\s*node\s+((?:\.\/)?scripts\/[A-Za-z0-9_./-]+\.[cm]?js)(?:\s+([A-Za-z0-9_./=-]+(?:\s+[A-Za-z0-9_./=-]+)*))?\s*$/.exec(
    cmd,
  );
  if (!delegatedMatch) {
    return {
      ok: false,
      reason: `scripts.${scriptName} must invoke scripts/build-site-clone-if-stale.mjs directly or via a build pipeline script`,
    };
  }

  const relScript = normalizeStepScript(delegatedMatch[1]);
  const extraArgs = delegatedMatch[2] ? delegatedMatch[2].trim().split(/\s+/).filter(Boolean) : [];
  const fullScript = path.resolve(repoRoot, relScript);
  if (!isInsideRoot(repoRoot, fullScript) || !fs.existsSync(fullScript)) {
    return {
      ok: false,
      reason: `scripts.${scriptName} delegates to missing pipeline script ${relScript}`,
    };
  }

  const dryArgs = extraArgs.includes('--dry') ? extraArgs : [...extraArgs, '--dry'];
  const dryRun = spawnSync(process.execPath, [fullScript, ...dryArgs], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 10000,
    windowsHide: true,
  });
  if (dryRun.error || dryRun.status !== 0) {
    return {
      ok: false,
      reason: `scripts.${scriptName} pipeline ${relScript} --dry failed (exit ${dryRun.status ?? 'error'})`,
    };
  }

  const waves = parsePipelineDryRunWaves(dryRun.stdout);
  let siteClonePos = null;
  let firstTscPos = null;
  for (let w = 0; w < waves.length; w += 1) {
    const wave = waves[w];
    for (let s = 0; s < wave.steps.length; s += 1) {
      const stepScript = wave.steps[s];
      if (!siteClonePos && stepScript === 'scripts/build-site-clone-if-stale.mjs') {
        siteClonePos = { waveIdx: w, stepIdx: s, mode: wave.mode };
      }
      if (!firstTscPos && isTscStepScript(stepScript)) {
        firstTscPos = { waveIdx: w, stepIdx: s, mode: wave.mode };
      }
    }
  }

  if (!siteClonePos) {
    return {
      ok: false,
      reason: `scripts.${scriptName} pipeline ${relScript} --dry does not schedule scripts/build-site-clone-if-stale.mjs`,
    };
  }
  if (firstTscPos) {
    const orderedBeforeTsc =
      siteClonePos.waveIdx < firstTscPos.waveIdx ||
      (siteClonePos.waveIdx === firstTscPos.waveIdx &&
        siteClonePos.mode === 'sequential' &&
        siteClonePos.stepIdx < firstTscPos.stepIdx);
    if (!orderedBeforeTsc) {
      return {
        ok: false,
        reason: `scripts.${scriptName} pipeline ${relScript} must schedule scripts/build-site-clone-if-stale.mjs before tsc-gate`,
      };
    }
  }
  return { ok: true };
}

function checkR9RuntimeGuards(repoRoot, violations) {
  const mcpRel = 'scripts/antifan-omp-mcp.cjs';
  const mcpText = readUtf8IfExists(path.join(repoRoot, mcpRel));
  if (mcpText !== null) {
    const normalized = mcpText.replace(/\r\n/g, '\n');
    const fnMatch = /function rawBootstrapFromChannel\s*\([^)]*\)\s*\{([\s\S]*?)\n\}/.exec(normalized);
    if (!fnMatch) {
      if (normalized.includes('fs.readSync(0')) {
        violations.push({
          rule: 'R9',
          code: 'MCP_BOOTSTRAP_LIBRARY_STDIN_GUARD',
          file: mcpRel,
          message: `Cannot verify rawBootstrapFromChannel guard before fs.readSync(0) in ${mcpRel}`,
        });
      }
    } else {
      const body = fnMatch[1];
      const readIdx = body.indexOf('fs.readSync(0');
      if (readIdx !== -1) {
        const prefix = body.slice(0, readIdx);
        if (
          !prefix.includes('require.main !== module') ||
          !prefix.includes('ANTIFAN_MCP_FORCE_STDIN_BOOTSTRAP')
        ) {
          violations.push({
            rule: 'R9',
            code: 'MCP_BOOTSTRAP_LIBRARY_STDIN_GUARD',
            file: mcpRel,
            message: `${mcpRel} rawBootstrapFromChannel() must guard fs.readSync(0) with require.main !== module and ANTIFAN_MCP_FORCE_STDIN_BOOTSTRAP`,
          });
        }
      }
    }
  }

  const siteCloneRel = 'scripts/build-site-clone-if-stale.mjs';
  const siteCloneText = readUtf8IfExists(path.join(repoRoot, siteCloneRel));
  if (
    siteCloneText === null ||
    !siteCloneText.includes('siteCloneStaleReason') ||
    !siteCloneText.includes('buildSiteCloneIfStale')
  ) {
    violations.push({
      rule: 'R9',
      code: 'MCP_BOOTSTRAP_LIBRARY_STDIN_GUARD',
      file: siteCloneRel,
      message: `${siteCloneRel} must exist and define siteCloneStaleReason and buildSiteCloneIfStale`,
    });
  }

  const pkgRel = 'package.json';
  const pkgText = readUtf8IfExists(path.join(repoRoot, pkgRel));
  if (pkgText === null) {
    violations.push({
      rule: 'R9',
      code: 'MCP_BOOTSTRAP_LIBRARY_STDIN_GUARD',
      file: pkgRel,
      message: `${pkgRel} missing; cannot verify build-site-clone-if-stale wiring`,
    });
  } else {
    let pkg = null;
    try {
      pkg = JSON.parse(pkgText);
    } catch {
      pkg = null;
    }
    const requiredScripts = ['typecheck', 'compile'];
    if (typeof pkg?.scripts?.['compile:app'] === 'string') {
      requiredScripts.push('compile:app');
    }
    const failures = [];
    for (const scriptName of requiredScripts) {
      const check = verifySiteCloneWiringInCommand(repoRoot, scriptName, pkg?.scripts?.[scriptName]);
      if (!check.ok) failures.push(check.reason);
    }
    if (failures.length > 0) {
      violations.push({
        rule: 'R9',
        code: 'MCP_BOOTSTRAP_LIBRARY_STDIN_GUARD',
        file: pkgRel,
        message: `${pkgRel} build-site-clone-if-stale wiring failed: ${failures.join('; ')}`,
      });
    }
  }
}

export function runContextHygieneCheck({ repoRoot = process.cwd(), learnedPath = null } = {}) {
  const resolvedRoot = path.resolve(repoRoot);
  const resolvedLearned = learnedPath ? path.resolve(learnedPath) : null;
  const violations = [];
  const stats = { repoRoot: resolvedRoot, learnedPath: resolvedLearned };

  const mdFiles = collectMarkdownFilesForDocCheck(resolvedRoot);
  checkR1Budgets(resolvedRoot, resolvedLearned, violations, stats);
  checkR2StaleRules(resolvedRoot, violations);
  checkR3SafetyAllowlist(resolvedRoot, violations);
  checkR4DanglingDocRefs(resolvedRoot, mdFiles, violations);
  checkR5SecretPatterns(resolvedRoot, mdFiles, resolvedLearned, violations);
  checkR6TemplateContract(resolvedRoot, violations);
  checkR7IpcSecurityBoundary(resolvedRoot, violations);
  checkR8SkillContracts(resolvedRoot, violations, stats);
  checkR9RuntimeGuards(resolvedRoot, violations);

  return {
    ok: violations.length === 0,
    violations,
    stats,
  };
}

function parseCliArgs(argv) {
  const opts = {
    root: process.cwd(),
    learnedPath: process.env.ANTIFAN_LEARNED_MD_PATH || null,
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') opts.json = true;
    else if (arg === '--root') {
      const v = argv[i + 1];
      if (!v) throw new Error('--root requires a directory');
      opts.root = v;
      i += 1;
    } else if (arg.startsWith('--root=')) {
      opts.root = arg.slice('--root='.length);
    } else if (arg === '--learned-path') {
      const v = argv[i + 1];
      if (!v) throw new Error('--learned-path requires a file path');
      opts.learnedPath = v;
      i += 1;
    } else if (arg.startsWith('--learned-path=')) {
      opts.learnedPath = arg.slice('--learned-path='.length);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

const isCliEntry = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isCliEntry) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    const result = runContextHygieneCheck({ repoRoot: opts.root, learnedPath: opts.learnedPath });
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else if (result.ok) {
      process.stdout.write(`context-hygiene: OK (0 violations)\n`);
    } else {
      process.stdout.write(`context-hygiene: FAIL (${result.violations.length} violation(s))\n`);
      for (const v of result.violations) {
        process.stdout.write(`  [${v.rule} ${v.code}] ${v.file}: ${v.message}\n`);
      }
    }
    process.exitCode = result.ok ? 0 : 1;
  } catch (err) {
    process.stderr.write(`check-context-hygiene: ${err.message}\n`);
    process.exitCode = 2;
  }
}
