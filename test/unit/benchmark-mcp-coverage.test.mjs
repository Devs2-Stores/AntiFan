// Ensures every MCP tool advertised by antifan-omp-mcp.cjs is accounted for in benchmark-mcp-tools.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PROXY = path.join(ROOT, 'scripts', 'antifan-omp-mcp.cjs');

test('every advertised MCP tool is covered by benchmark plan, SKIPPED, CORE_WRITE, or LIFECYCLE', async (t) => {
  const { findUncoveredTools } = await import(pathToFileURL(path.join(ROOT, 'scripts', 'benchmark-mcp-tools.mjs')).href);
  const isolatedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-bench-cov-'));
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('ANTIFAN_') || key.startsWith('ORCA_')) delete env[key];
  }
  env.ANTIFAN_DATA_ROOT = isolatedRoot;
  env.ANTIFAN_CONFIG_DIR = path.join(isolatedRoot, 'config');
  env.ANTIFAN_DISABLE_CORE_PREWARM = '1';

  const child = spawn(process.execPath, [PROXY], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => {
    child.kill();
    fs.rmSync(isolatedRoot, { recursive: true, force: true });
  });

  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (c) => { stdout += c; });
  child.stderr.on('data', (c) => { stderr += c; });
  const send = (obj) => child.stdin.write(JSON.stringify(obj) + '\n');
  const waitReply = async (id) => {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      for (const line of stdout.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed);
          if (parsed.id === id) return parsed;
        } catch {}
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`Timed out waiting for id=${id}. stderr=${stderr}`);
  };

  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'bench-cov', version: '1' } } });
  await waitReply(1);
  send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  const listReply = await waitReply(2);
  const advertised = (listReply.result?.tools || []).map((tool) => tool.name);
  assert.ok(advertised.length > 150, `expected > 150 advertised tools, got ${advertised.length}`);

  const uncovered = findUncoveredTools(advertised);
  assert.deepStrictEqual(uncovered, [], `uncovered tools in benchmark plan: ${uncovered.join(', ')}`);
});
