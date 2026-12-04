#!/usr/bin/env node
// Checks are read-only and independent, so they run in parallel; tsc stays behind tsc-gate because it is the memory-heavy emit and the machine-wide semaphore bounds it.
// Usage: node scripts/run-post-emit-checks.mjs [--dry]   (--dry prints the plan without spawning)
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAX_CONCURRENCY = 3;

// Must run after tsc emit and copy-static; none of them writes an artifact.
const CHECKS = [
  'scripts/check-mcp-budget-dominance.mjs',
  'scripts/check-renderer-assets.mjs',
  'scripts/check-mcp-dispatch-payload.mjs',
];

function runCheck(script) {
  return new Promise((resolve) => {
    const chunks = [];
    const child = spawn(process.execPath, [script], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', (d) => chunks.push(d));
    child.stderr.on('data', (d) => chunks.push(d));
    child.on('error', (err) => resolve({ script, code: 1, output: `${err.message}\n` }));
    child.on('close', (code) => resolve({ script, code: code ?? 1, output: Buffer.concat(chunks).toString('utf8') }));
  });
}

async function main() {
  if (process.argv.includes('--dry')) {
    console.log(`post-emit checks (concurrency ${Math.min(MAX_CONCURRENCY, CHECKS.length)}):`);
    for (const script of CHECKS) console.log(`  node ${script}`);
    return 0;
  }
  const queue = [...CHECKS];
  const results = [];
  const worker = async () => {
    while (queue.length > 0) {
      const result = await runCheck(queue.shift());
      results.push(result);
      process.stdout.write(`${result.code === 0 ? 'ok  ' : 'FAIL'} ${result.script}\n${result.output}`);
    }
  };
  await Promise.all(Array.from({ length: Math.min(MAX_CONCURRENCY, CHECKS.length) }, worker));
  const failed = results.filter((r) => r.code !== 0);
  if (failed.length > 0) {
    console.error(`\n${failed.length} post-emit check(s) failed: ${failed.map((r) => r.script).join(', ')}`);
    return 1;
  }
  return 0;
}

process.exitCode = await main();
