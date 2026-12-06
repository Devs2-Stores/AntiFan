import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { SPAWN_HEAVY_LANES } from '../../scripts/run-test-pipeline.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const RETIRED_LANES = ['check:rpc-surface', 'test:terminal-transport', 'test:terminal-rename'];

test('default test pipeline excludes retired terminal-daemon lanes and keeps SPAWN_HEAVY_LANES consistent', () => {
  const res = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'run-test-pipeline.mjs'), '--help'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, res.stderr);
  const knownMatch = res.stdout.match(/Known lanes:\s*([^\r\n]+)/);
  assert.ok(knownMatch, 'help output lists Known lanes');
  const known = knownMatch[1].split(',').map((s) => s.trim());
  for (const lane of RETIRED_LANES) {
    assert.equal(known.includes(lane), false, `${lane} must be retired from default known lanes`);
    assert.equal(SPAWN_HEAVY_LANES.has(lane), false, `${lane} must not remain in SPAWN_HEAVY_LANES`);
  }
});

test('probe-rpc-surface-coverage fails cleanly with explicit Web-Hub retirement notice when daemon-client.ts is absent', () => {
  const res = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'probe-rpc-surface-coverage.cjs'), '--static-only'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /RETIRED_DAEMON_SURFACE.*84810779/);
  assert.doesNotMatch(res.stderr, /Error: ENOENT/);
});

test('retired terminal e2e scripts guard missing SessionDeliveryJournal / SessionRecord exports before Electron UI work', () => {
  const transportText = fs.readFileSync(path.join(ROOT, 'test', 'e2e', 'terminal-transport-sync.cjs'), 'utf8');
  const renameText = fs.readFileSync(path.join(ROOT, 'test', 'e2e', 'terminal-rename-space.test.cjs'), 'utf8');
  assert.match(transportText, /typeof SessionDeliveryJournal !== 'function'[\s\S]*app\.exit\(1\)/);
  assert.match(renameText, /typeof SessionRecord !== 'function'[\s\S]*app\.exit\(1\)/);
});
