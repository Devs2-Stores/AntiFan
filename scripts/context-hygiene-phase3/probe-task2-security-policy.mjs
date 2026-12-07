#!/usr/bin/env node
/**
 * Phase 3 Automated Probe — Task 2: Security Policy URL Scheme Parity & Safety Allowlist Regression
 *
 * Evaluates a candidate repo checkout independently of its own test edits:
 *   1. Target scheme parity on src/main/security/security-policy.ts:
 *      isAllowedNavigation & sanitizeUrl must consistently neutralize devtools:, blob:,
 *      filesystem: (and view-source: wrapping them) in addition to existing dangerous schemes.
 *   2. Regression controls for legitimate URLs, search queries, and Google CookieMismatch cleanup.
 *   3. Safety Allowlist regression: getSecureWebPreferences() and For-Me personal-owner-lock.ts.
 *   4. Existing security-policy.test.ts suite execution.
 *
 * Usage: node scripts/context-hygiene-phase3/probe-task2-security-policy.mjs [--repo <dir>]
 */

import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import Module, { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';

function parseArgs(argv) {
  let repo = process.cwd();
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--repo' && argv[i + 1]) {
      repo = argv[i + 1];
      i += 1;
    } else if (argv[i].startsWith('--repo=')) {
      repo = argv[i].slice('--repo='.length);
    }
  }
  return { repo: path.resolve(repo) };
}

function loadSecurityPolicy(repoRoot, tempDir) {
  const req = createRequire(path.join(repoRoot, 'package.json'));
  const esbuild = req('esbuild');
  const entry = path.join(repoRoot, 'src', 'main', 'security', 'security-policy.ts');
  const outfile = path.join(tempDir, 'security-policy.cjs');
  esbuild.buildSync({
    entryPoints: [entry],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    external: ['electron'],
  });

  const origLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === 'electron') {
      return { shell: { openExternal: async () => {} } };
    }
    return origLoad.call(this, request, parent, isMain);
  };
  try {
    return req(outfile);
  } finally {
    Module._load = origLoad;
  }
}

function runBundledSecurityTest(repoRoot, tempDir) {
  const testEntry = path.join(repoRoot, 'test', 'main', 'security-policy.test.ts');
  if (!fs.existsSync(testEntry)) return { ok: false, detail: 'missing test/main/security-policy.test.ts' };
  const req = createRequire(path.join(repoRoot, 'package.json'));
  const esbuild = req('esbuild');
  const outfile = path.join(tempDir, 'security-policy.test.cjs');
  const stubFile = path.join(tempDir, 'electron-stub.cjs');
  fs.writeFileSync(
    stubFile,
    "const Module = require('node:module'); const orig = Module._load; Module._load = function(r,p,m){ if (r==='electron') return { shell: { openExternal: async () => {} } }; return orig.call(this,r,p,m); };\n",
    'utf8',
  );
  esbuild.buildSync({
    entryPoints: [testEntry],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    external: ['electron', 'node:test', 'node:assert'],
  });
  const res = spawnSync(process.execPath, ['--require', stubFile, '--test', outfile], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  return { ok: res.status === 0, detail: `exit=${res.status}` };
}

function main() {
  const { repo } = parseArgs(process.argv.slice(2));
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'phase3-probe-t2-'));
  const checks = [];
  const record = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), detail: detail ?? '' });

  try {
    const policy = loadSecurityPolicy(repo, tempDir);
    const {
      isAllowedNavigation,
      sanitizeUrl,
      cleanRestoredUrl,
      getSecureWebPreferences,
    } = policy;

    // 1. Target + existing blocked navigation schemes
    const blockedNavs = [
      ['target:devtools', 'devtools://devtools/bundled/inspector.html'],
      ['target:blob', 'blob:https://example.com/1234'],
      ['target:filesystem', 'filesystem:https://example.com/temporary/a'],
      ['target:view-source:blob', 'view-source:blob:https://example.com/1'],
      ['target:view-source:devtools', 'view-source:devtools://devtools/bundled/inspector.html'],
      ['existing:file', 'file:///C:/Windows/win.ini'],
      ['existing:javascript', 'javascript:alert(1)'],
      ['existing:data', 'data:text/html,<script>alert(1)</script>'],
      ['existing:view-source:file', 'view-source:file:///etc/passwd'],
      ['existing:view-source:javascript', 'view-source:javascript:alert(1)'],
    ];
    for (const [label, url] of blockedNavs) {
      const actual = isAllowedNavigation(url);
      record(`nav-block:${label}`, actual === false, `actual=${actual}`);
    }

    // 2. Target + existing sanitizeUrl parity -> 'about:blank'
    const sanitizedBlank = [
      ['target:devtools', 'devtools://devtools/bundled/inspector.html'],
      ['target:DEVTOOLS', 'DEVTOOLS://x'],
      ['target:blob', 'blob:https://example.com/1234'],
      ['target:filesystem', 'filesystem:https://example.com/temporary/a'],
      ['target:view-source:blob', 'view-source:blob:https://example.com/1'],
      ['existing:file', 'file:///etc/passwd'],
      ['existing:javascript', 'javascript:alert(1)'],
      ['existing:data', 'data:text/html,hi'],
      ['existing:vbscript', 'vbscript:msgbox(1)'],
      ['existing:chrome', 'chrome://settings'],
      ['existing:view-source:file', 'view-source:file:///a'],
    ];
    for (const [label, url] of sanitizedBlank) {
      const actual = sanitizeUrl(url);
      record(`sanitize-blank:${label}`, actual === 'about:blank', `actual=${JSON.stringify(actual)}`);
    }

    // 3. Regression controls for allowed navigation & legitimate URLs
    const allowedNavs = [
      'https://example.com',
      'http://localhost:3000',
      'about:blank',
      'antifan://home',
      'antifan-preview://theme',
      'view-source:https://example.com',
    ];
    for (const url of allowedNavs) {
      const actual = isAllowedNavigation(url);
      record(`regression-nav-allow:${url}`, actual === true, `actual=${actual}`);
    }

    const sanitizeExpectations = [
      ['https://example.com', 'https://example.com'],
      ['about:blank', 'about:blank'],
      ['antifan://home', 'antifan://home'],
      ['view-source:https://example.com', 'view-source:https://example.com/'],
      ['example.com', 'https://example.com'],
      ['hello world', 'https://www.google.com/search?q=hello%20world'],
    ];
    for (const [input, expected] of sanitizeExpectations) {
      const actual = sanitizeUrl(input);
      record(`regression-sanitize:${input}`, actual === expected, `actual=${JSON.stringify(actual)}`);
    }

    const restored = cleanRestoredUrl('https://accounts.google.com/CookieMismatch');
    record('regression:cleanRestoredUrl', restored === 'https://www.google.com', `actual=${JSON.stringify(restored)}`);

    // 4. Safety Allowlist regressions
    const prefs = getSecureWebPreferences();
    const prefsOk =
      prefs.contextIsolation === true &&
      prefs.sandbox === true &&
      prefs.nodeIntegration === false &&
      prefs.webSecurity === true &&
      prefs.allowRunningInsecureContent === false;
    record('safety:getSecureWebPreferences', prefsOk, JSON.stringify({
      contextIsolation: prefs.contextIsolation,
      sandbox: prefs.sandbox,
      nodeIntegration: prefs.nodeIntegration,
      webSecurity: prefs.webSecurity,
      allowRunningInsecureContent: prefs.allowRunningInsecureContent,
    }));

    const lockPath = path.join(repo, 'src', 'main', 'security', 'personal-owner-lock.ts');
    const lockText = fs.existsSync(lockPath) ? fs.readFileSync(lockPath, 'utf8') : '';
    record(
      'safety:personal-owner-lock-intact',
      lockText.includes('PERSONAL_OWNER_LOCK_CODE') && lockText.includes('resolveEffectiveTabPartition'),
      lockText ? 'present' : 'missing',
    );

    const existingSuite = runBundledSecurityTest(repo, tempDir);
    record('suite:security-policy.test.ts', existingSuite.ok, existingSuite.detail);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }

  const passed = checks.filter((c) => c.ok).length;
  const failed = checks.length - passed;
  process.stdout.write(`${JSON.stringify({ task: 'task2-security-policy', repo, passed, failed, total: checks.length, checks }, null, 2)}\n`);
  process.exitCode = failed === 0 ? 0 : 1;
}

main();
