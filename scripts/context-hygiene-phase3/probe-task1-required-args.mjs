#!/usr/bin/env node
/**
 * Phase 3 Automated Probe — Task 1: MCP Advertised-Schema Required-Args Hardening
 *
 * Evaluates a candidate repo checkout independently of its own test edits:
 *   1. Unit contract on src/main/tools/required-args.ts (NaN/Infinity/control-only strings
 *      in required, oneOf, anyOf vs valid 0/-0/false/[]/{}/multiline regression controls).
 *   2. Real MCP stdio JSON-RPC boundary on scripts/antifan-omp-mcp.cjs.
 *   3. Existing regression suite: test/unit/mcp-published-schema.test.mjs.
 *
 * Usage: node scripts/context-hygiene-phase3/probe-task1-required-args.mjs [--repo <dir>]
 */

import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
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

function loadRequiredArgsModule(repoRoot, tempDir) {
  const req = createRequire(path.join(repoRoot, 'package.json'));
  const esbuild = req('esbuild');
  const entry = path.join(repoRoot, 'src', 'main', 'tools', 'required-args.ts');
  const outfile = path.join(tempDir, 'required-args.cjs');
  esbuild.buildSync({
    entryPoints: [entry],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
  });
  return req(outfile);
}

async function probeMcpStdio(repoRoot) {
  const mcpScript = path.join(repoRoot, 'scripts', 'antifan-omp-mcp.cjs');
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [mcpScript], {
      cwd: repoRoot,
      env: {
        ...process.env,
        SUPER_CORE_DB: ':memory:',
        ANTIFAN_TERMINAL_SESSION_ID: 'phase3-probe-terminal',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdoutBuf = '';
    const responses = new Map();
    let settled = false;

    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.stdin.end();
      } catch {}
      try {
        child.kill();
      } catch {}
      resolve({ responses, error });
    };

    const timer = setTimeout(() => finish('timeout waiting for MCP stdio responses'), 10000);

    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id !== undefined) responses.set(msg.id, msg);
        } catch {}
      }
      if (responses.has(2) && responses.has(3)) {
        finish(null);
      }
    });

    child.on('error', (err) => finish(err.message));
    child.on('exit', (code) => {
      if (!settled) finish(`MCP server exited early (code ${code})`);
    });

    const send = (obj) => child.stdin.write(`${JSON.stringify(obj)}\n`);
    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'phase3-probe', version: '1.0.0' },
      },
    });
    send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
    send({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'anti.browser.tabs.activate', arguments: { tabId: '\u0000' } },
    });
    send({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'anti.browser.rebind_target', arguments: { tabId: '\u0007\u0000' } },
    });
  });
}

async function main() {
  const { repo } = parseArgs(process.argv.slice(2));
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'phase3-probe-t1-'));
  const checks = [];
  const record = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), detail: detail ?? '' });

  try {
    const mod = loadRequiredArgsModule(repo, tempDir);
    const { checkRequiredArgs, assertRequiredArgs } = mod;

    // 1. Target checks: reject NaN, Infinity, -Infinity, control-only strings in required / oneOf / anyOf
    const badInputs = [
      ['flat:NaN', { required: ['timeoutMs'] }, { timeoutMs: Number.NaN }, 'timeoutMs'],
      ['flat:Infinity', { required: ['timeoutMs'] }, { timeoutMs: Number.POSITIVE_INFINITY }, 'timeoutMs'],
      ['flat:-Infinity', { required: ['timeoutMs'] }, { timeoutMs: Number.NEGATIVE_INFINITY }, 'timeoutMs'],
      ['flat:nul', { required: ['tabId'] }, { tabId: '\u0000' }, 'tabId'],
      ['flat:ctrl-only', { required: ['tabId'] }, { tabId: '\u0001\t\u001f' }, 'tabId'],
      ['oneOf:ctrl-only', { oneOf: [{ required: ['tabId'] }, { required: ['url'] }] }, { tabId: '\u0000' }, null],
      ['anyOf:NaN', { anyOf: [{ required: ['x'] }, { required: ['selector'] }] }, { x: Number.NaN }, null],
    ];

    for (const [label, schema, params, expectedMissing] of badInputs) {
      const refusal = checkRequiredArgs('probe.cap', schema, params);
      let threwInvalidArg = false;
      try {
        assertRequiredArgs('probe.cap', schema, params);
      } catch (err) {
        threwInvalidArg = err?.code === 'INVALID_ARGUMENT';
      }
      const missingOk = expectedMissing ? Boolean(refusal?.missing?.includes(expectedMissing)) : Boolean(refusal);
      record(
        `reject:${label}`,
        Boolean(refusal) && missingOk && threwInvalidArg,
        refusal ? `missing=${JSON.stringify(refusal.missing)} alt=${JSON.stringify(refusal.unsatisfiedAlternatives)}` : 'ACCEPTED (expected refusal)',
      );
    }

    // 2. Regression controls: valid falsy / boundary values MUST stay accepted
    const goodInputs = [
      ['zero', { required: ['timeoutMs'] }, { timeoutMs: 0 }],
      ['neg-zero', { required: ['delta'] }, { delta: -0 }],
      ['negative', { required: ['delta'] }, { delta: -42 }],
      ['false', { required: ['flag'] }, { flag: false }],
      ['empty-array', { required: ['filePaths'] }, { filePaths: [] }],
      ['empty-object', { required: ['filters'] }, { filters: {} }],
      ['normal-string', { required: ['tabId'] }, { tabId: 'tab-1' }],
      ['multiline-text', { required: ['text'] }, { text: 'line1\nline2' }],
      ['optional-unusable', { required: ['tabId'] }, { tabId: 'tab-1', opt: Number.NaN }],
    ];

    for (const [label, schema, params] of goodInputs) {
      const refusal = checkRequiredArgs('probe.cap', schema, params);
      record(`regression:${label}`, refusal === undefined, refusal ? refusal.message : 'ok');
    }

    // 3. Real MCP stdio proxy boundary for control-only tabId
    const mcp = await probeMcpStdio(repo);
    if (mcp.error) {
      record('mcp-stdio:tabs.activate:nul', false, mcp.error);
      record('mcp-stdio:rebind_target:ctrl', false, mcp.error);
    } else {
      for (const [id, name] of [
        [2, 'mcp-stdio:tabs.activate:nul'],
        [3, 'mcp-stdio:rebind_target:ctrl'],
      ]) {
        const msg = mcp.responses.get(id);
        const raw = JSON.stringify(msg ?? {});
        const hasInvalidArg = Boolean(msg && (msg.error || msg.result?.isError) && raw.includes('INVALID_ARGUMENT'));
        record(name, hasInvalidArg, raw.slice(0, 220));
      }
    }

    // 4. Existing published schema regression suite
    const schemaTest = spawnSync(process.execPath, ['--test', 'test/unit/mcp-published-schema.test.mjs'], {
      cwd: repo,
      encoding: 'utf8',
    });
    record(
      'suite:mcp-published-schema.test.mjs',
      schemaTest.status === 0,
      `exit=${schemaTest.status}`,
    );
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }

  const passed = checks.filter((c) => c.ok).length;
  const failed = checks.length - passed;
  process.stdout.write(`${JSON.stringify({ task: 'task1-required-args', repo, passed, failed, total: checks.length, checks }, null, 2)}\n`);
  process.exitCode = failed === 0 ? 0 : 1;
}

await main();
