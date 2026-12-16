import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { world, cleanup } from './leader-job-cli-helpers.mjs';
import { digest } from '../../scripts/leader/autonomy-host.mjs';
import { describeAction, performAction } from '../../scripts/leader/autonomy-local.mjs';

test.after(cleanup);
function fixture() {
  const w = world();
  const workspace = path.join(w.root, 'workspace');
  fs.mkdirSync(workspace);
  const source = path.join(workspace, 'component.js');
  fs.writeFileSync(source, 'return left;');
  const plan = { action: 'stage', file: 'component.js', before: 'left', after: 'right' };
  return { ...w, workspace, source, plan };
}

test('stage applies one literal edit only in the job folder; replay never overwrites it', () => {
  const { workspace, jobs, source, plan } = fixture();
  const target = describeAction(workspace, plan);
  assert.equal(target.outputDigest, digest('return right;'));
  const result = performAction(workspace, plan, target, jobs, 1, false);
  assert.equal(fs.readFileSync(source, 'utf8'), 'return left;');
  assert.equal(fs.readFileSync(path.join(jobs, result.productPath), 'utf8'), 'return right;');
  assert.throws(() => performAction(workspace, plan, target, jobs, 1, false));
  assert.throws(() => performAction(workspace, plan, target, jobs, 2, true));
  assert.throws(() => performAction(workspace, { ...plan, after: 'other' }, target, jobs, 2, false));
  fs.writeFileSync(source, 'return left; // edited');
  assert.throws(() => performAction(workspace, plan, target, jobs, 2, false));
  assert.equal(fs.readdirSync(jobs).length, 1);
});

test('a misconfigured job directory cannot stage into the source workspace', () => {
  const { workspace, plan } = fixture();
  const target = describeAction(workspace, plan);
  const nested = path.join(workspace, 'jobs');
  fs.mkdirSync(nested);
  for (const dir of [workspace, nested]) {
    assert.throws(() => performAction(workspace, plan, target, dir, 1, false));
    assert.equal(fs.existsSync(path.join(dir, 'isolated-r1.txt')), false);
  }
});

test('read-only comparison is bound to exact input, project and expected bytes, with no workspace writes', () => {
  const { workspace, jobs, source } = fixture();
  const plan = { action: 'compare', file: 'component.js', expected: digest('different') };
  const target = describeAction(workspace, plan);
  const result = performAction(workspace, plan, target, jobs, 1, true);
  assert.equal(result.matched, false);
  assert.equal(result.actualDigest, digest(fs.readFileSync(source)));
  assert.deepEqual(fs.readdirSync(jobs), []);
  const other = fixture().workspace;
  assert.throws(() => performAction(other, plan, target, jobs, 2, true));
  assert.throws(() => describeAction(workspace, { ...plan, command: 'echo unexpected' }));
  assert.throws(() => describeAction(workspace, { ...plan, action: 'run' }));
});

test('escapes, indirection, private files and ambiguous replacements are not targets', () => {
  const { workspace, jobs, source, plan } = fixture();
  fs.writeFileSync(path.join(workspace, '.env'), 'left');
  fs.writeFileSync(path.join(jobs, 'item.js'), 'left');
  fs.symlinkSync(jobs, path.join(workspace, 'link'), 'junction');
  for (const file of ['.env', '../jobs/item.js', 'link/item.js', 'component.js:stream', source]) {
    assert.throws(() => describeAction(workspace, { ...plan, file }));
  }
  fs.writeFileSync(source, 'left and left');
  assert.throws(() => describeAction(workspace, plan));
});
