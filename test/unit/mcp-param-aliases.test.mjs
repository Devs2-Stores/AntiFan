import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
// Pure helpers only: `invoke` would dispatch to whatever bridge the ambient environment names.
const { definitions, normalizeParameterAliases, attachAliasApplied } = require(path.join(ROOT, 'scripts', 'antifan-omp-mcp.cjs'));

test('a wait carrying only timeoutMs is a plain timeout wait, and stays the bound beside a form', () => {
  // The advertised forms include the bare duration, so the gate lets the call through at all.
  const row = definitions.find(([name]) => name === 'browser.wait');
  const forms = row[4].anyOf.map((group) => group.required.join('+'));
  assert.ok(forms.includes('timeoutMs'), `the wait accepts a bare timeoutMs (forms: ${forms.join(' | ')})`);
  assert.equal(definitions.find(([name]) => name === 'anti.browser.wait'), undefined, 'deprecated anti.browser.wait is hidden from definitions');

  const given = { tabId: 't-1', timeoutMs: 3000 };
  const { params, aliasApplied } = normalizeParameterAliases('anti.browser.wait', given);
  assert.deepEqual(params, { tabId: 't-1', timeoutMs: 3000, timeout: 3000 }, 'the duration reaches the capability in the timeout form it infers from');
  assert.deepEqual(aliasApplied, [{ from: 'timeoutMs=3000', to: 'timeout=3000' }]);
  assert.deepEqual(given, { tabId: 't-1', timeoutMs: 3000 }, 'the caller object is not mutated');

  // Beside a target or another duration spelling, timeoutMs is only the bound of that wait.
  for (const other of [{ selector: '#a' }, { condition: 'network' }, { urlPattern: 'x' }, { minGeneration: 3 }, { ref: '@e1' }, { timeout: 500 }]) {
    const kept = normalizeParameterAliases('browser.wait', { ...other, timeoutMs: 3000 });
    assert.equal(kept.params.timeout, other.timeout, `${JSON.stringify(other)} keeps timeoutMs as a bound`);
    assert.deepEqual(kept.aliasApplied, [], JSON.stringify(other));
  }
  // A value that is not a finite number is not a duration.
  for (const timeoutMs of ['3000', null, Number.POSITIVE_INFINITY]) {
    assert.deepEqual(normalizeParameterAliases('browser.wait', { timeoutMs }).aliasApplied, [], String(timeoutMs));
  }
});

test('an alias never overrides a field the caller supplied', () => {
  const upload = normalizeParameterAliases('anti.agent.file_upload', { refOrSelector: '#real', selector: '#other', filePaths: ['a.txt'], files: ['b.txt'] });
  assert.equal(upload.params.refOrSelector, '#real');
  assert.deepEqual(upload.params.filePaths, ['a.txt']);
  assert.equal(upload.params.selector, '#other');
  assert.deepEqual(upload.params.files, ['b.txt']);
  assert.deepEqual(upload.aliasApplied, []);

  const control = normalizeParameterAliases('anti.agent.set_control', { selector: '#c', state: false, checked: true });
  assert.equal(control.params.state, false);
  assert.deepEqual(control.aliasApplied, []);
});

test('files is promoted as a non-empty string or non-empty array of strings; malformed values are not promoted', () => {
  const single = normalizeParameterAliases('anti.agent.file_upload', { selector: '#f', files: 'a.txt' });
  assert.deepEqual(single.params, { refOrSelector: '#f', filePaths: ['a.txt'] });
  assert.ok(single.aliasApplied.length > 0);
  for (const files of ['', '   ', ['a.txt', 3], [], { 0: 'a.txt' }]) {
    const { params, aliasApplied } = normalizeParameterAliases('anti.agent.file_upload', { selector: '#f', files });
    assert.equal(params.filePaths, undefined, JSON.stringify(files));
    assert.deepEqual(aliasApplied.map((a) => a.from), ['selector'], JSON.stringify(files));
  }
});

test('an empty or non-string value is not promoted into the target field', () => {
  assert.deepEqual(normalizeParameterAliases('anti.agent.file_upload', { selector: '', filePaths: ['a.txt'] }).aliasApplied, []);
  assert.deepEqual(normalizeParameterAliases('anti.agent.file_upload', { selector: 42, filePaths: ['a.txt'] }).aliasApplied, []);
  assert.deepEqual(normalizeParameterAliases('anti.agent.set_control', { selector: '#c', checked: '' }).aliasApplied, []);
  assert.deepEqual(normalizeParameterAliases('anti.agent.set_control', { selector: '#c', checked: 42 }).aliasApplied, []);
});

test('file_upload and drop accept files, selector and ref for filePaths and refOrSelector', () => {
  for (const name of ['anti.agent.file_upload', 'anti.agent.drop']) {
    const bySelector = normalizeParameterAliases(name, { selector: '#file', files: ['a.txt'] });
    assert.deepEqual(bySelector.params, { refOrSelector: '#file', filePaths: ['a.txt'] }, name);
    assert.deepEqual(bySelector.aliasApplied, [{ from: 'files', to: 'filePaths' }, { from: 'selector', to: 'refOrSelector' }], name);

    const byRef = normalizeParameterAliases(name, { ref: '@e12', filePaths: ['a.txt'] });
    assert.deepEqual(byRef.params, { refOrSelector: '@e12', filePaths: ['a.txt'] }, name);
  }
});

test('a tool without a declared alias is passed through untouched', () => {
  const given = { tabId: 't', text: 'x', selector: '#a' };
  const { params, aliasApplied } = normalizeParameterAliases('anti.agent.cursor.click', given);
  assert.deepEqual(params, given);
  assert.deepEqual(aliasApplied, []);
});

test('aliasApplied is attached to an object result and never invented for other results', () => {
  const applied = [{ from: 'text', to: 'input' }];
  assert.deepEqual(attachAliasApplied({ woke: false }, applied), { woke: false, aliasApplied: applied });
  assert.deepEqual(attachAliasApplied({ woke: false }, []), { woke: false });
  assert.equal(attachAliasApplied('plain', applied), 'plain');
  assert.deepEqual(attachAliasApplied([1, 2], applied), [1, 2]);
});
