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

test('terminal.write accepts text for input and reports the alias', () => {
  const given = { sessionId: 'terminal-9', text: 'git status\r' };
  const { params, aliasApplied } = normalizeParameterAliases('terminal.write', given);
  assert.deepEqual(params, { sessionId: 'terminal-9', input: 'git status\r' });
  assert.deepEqual(aliasApplied, [{ from: 'text', to: 'input' }]);
  assert.deepEqual(given, { sessionId: 'terminal-9', text: 'git status\r' }, 'the caller object is not mutated');
});

test('an alias never overrides a field the caller supplied', () => {
  const { params, aliasApplied } = normalizeParameterAliases('terminal.write', { sessionId: 's', input: 'real', text: 'other' });
  assert.equal(params.input, 'real');
  assert.equal(params.text, 'other', 'the unused alias field is left for the capability to refuse');
  assert.deepEqual(aliasApplied, []);
});

test('text is not promoted when the call already carries another form of the exclusive input group', () => {
  for (const other of [{ key: 'enter' }, { keys: ['down', 'enter'] }]) {
    const given = { sessionId: 's', text: 'typed', ...other };
    const { params, aliasApplied } = normalizeParameterAliases('terminal.write', given);
    assert.deepEqual(params, given, 'typed text and keystrokes must not be merged into one PTY write');
    assert.deepEqual(aliasApplied, []);
  }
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
  assert.deepEqual(normalizeParameterAliases('terminal.write', { sessionId: 's', text: '' }).aliasApplied, []);
  assert.deepEqual(normalizeParameterAliases('terminal.write', { sessionId: 's', text: 42 }).aliasApplied, []);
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

test('terminal.write normalises extra sessionId/input aliases, key/keys shapes and trailing newline on message without promoting mixed forms', () => {
  for (const [given, expected] of [
    [{ session_id: 't-1', command: 'ls\r' }, { sessionId: 't-1', input: 'ls\r' }],
    [{ terminal_id: 't-2', cmd: 'pwd\r' }, { sessionId: 't-2', input: 'pwd\r' }],
    [{ paneId: 't-3', data: 'echo hi\r' }, { sessionId: 't-3', input: 'echo hi\r' }],
    [{ sessionId: '  t-4  ', message: 'chạy test\r\n' }, { sessionId: 't-4', message: 'chạy test' }],
    [{ sessionId: 't-5', keys: 'Return' }, { sessionId: 't-5', keys: ['enter'] }],
    [{ sessionId: 't-6', key: ['ArrowDown', 'Enter'] }, { sessionId: 't-6', keys: ['down', 'enter'] }],
  ]) {
    const { params, aliasApplied } = normalizeParameterAliases('terminal.write', given);
    assert.deepEqual(params, expected, JSON.stringify(given));
    assert.ok(aliasApplied.length > 0, JSON.stringify(given));
  }

  // Mixed input forms or blank-only message newline are left untouched so gates refuse them.
  for (const mixed of [
    { sessionId: 's', command: 'ls', key: 'enter' },
    { sessionId: 's', text: 'ls', key: ['down', 'enter'] },
    { sessionId: 's', key: 'esc', keys: 'enter' },
    { sessionId: 's', message: '\r\n' },
  ]) {
    const { params, aliasApplied } = normalizeParameterAliases('terminal.write', mixed);
    assert.deepEqual(params, mixed, JSON.stringify(mixed));
    assert.deepEqual(aliasApplied, [], JSON.stringify(mixed));
  }
});
