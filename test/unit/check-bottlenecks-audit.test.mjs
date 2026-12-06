import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

test('check-bottlenecks passes at HEAD and verifies B27/B29 through run-post-emit-checks.mjs', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.match(pkg.scripts?.compile || '', /run-post-emit-checks|check-mcp-budget-dominance/);
  const postEmit = fs.readFileSync(path.join(ROOT, 'scripts', 'run-post-emit-checks.mjs'), 'utf8');
  assert.match(postEmit, /check-mcp-budget-dominance\.mjs/);

  const res = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'check-bottlenecks.mjs'), '--json'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, `audit failed:\n${res.stdout}\n${res.stderr}`);
  const report = JSON.parse(res.stdout);
  assert.deepEqual(report.errors, []);

  const byId = new Map(report.results.map((r) => [r.id, r]));
  assert.equal(byId.get('B27')?.verdict, 'CLOSED');
  assert.equal(byId.get('B29')?.verdict, 'CLOSED');
});
