// Regression tests for anti.agent.file_upload argument normalization, published schema
// relaxation, Windows path handling, and targeted INVALID_ARGUMENT diagnostics.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
process.env.SUPER_CORE_DB = ':memory:';
process.env.ANTIFAN_TERMINAL_SESSION_ID = 'file-upload-arg-test';

const proxy = require(path.join(ROOT, 'scripts', 'antifan-omp-mcp.cjs'));
const { tools } = await proxy.listTools();
const publishedUpload = tools.find((t) => t.name === 'anti.agent.file_upload');
assert.ok(publishedUpload, 'anti.agent.file_upload is published');

function typeMatches(type, value) {
  if (type === 'null') return value === null;
  if (type === 'integer') return Number.isInteger(value);
  if (type === 'array') return Array.isArray(value);
  if (type === 'object') return value !== null && typeof value === 'object' && !Array.isArray(value);
  return typeof value === type;
}

function schemaProblems(schema, value, at = '$') {
  if (!schema || Object.keys(schema).length === 0) return [];
  if (schema.anyOf && !schema.anyOf.some((alt) => schemaProblems(alt, value, at).length === 0)) {
    return [`${at}: no anyOf branch matches`];
  }
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => typeMatches(t, value))) return [`${at}: expected ${types.join('|')}`];
  }
  const out = [];
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const field of schema.required || []) {
      if (!(field in value)) out.push(`${at}.${field}: is required`);
    }
    for (const [key, spec] of Object.entries(schema.properties || {})) {
      if (key in value) out.push(...schemaProblems(spec, value[key], `${at}.${key}`));
    }
  }
  if (Array.isArray(value) && schema.items) {
    value.forEach((item, i) => out.push(...schemaProblems(schema.items, item, `${at}[${i}]`)));
  }
  return out;
}

test('published schema accepts single-string filePaths, files, paths, and singular aliases', () => {
  const shapes = [
    { refOrSelector: '#up', filePaths: 'E:/Work/a.png' },
    { refOrSelector: '#up', filePaths: 'E:\\Work\\a.png' },
    { selector: '#up', files: 'E:/Work/a.png' },
    { ref: '@e1', paths: 'E:\\Work\\a.png' },
    { selector: '#up', filePath: 'E:/Work/a.png' },
    { selector: '#up', path: 'E:/Work/a.png' },
    { ref: '@e2', file: 'E:/Work/a.png' },
    { refOrSelector: '#up', filePaths: ['E:/Work/a.png', 'E:\\Work\\b.png'], viaFileChooser: true },
  ];
  for (const args of shapes) {
    assert.deepEqual(
      schemaProblems(publishedUpload.inputSchema, args),
      [],
      `published schema must accept ${JSON.stringify(args)}`
    );
  }
});

test('normalizeParameterAliases normalizes single strings, aliases, and Windows paths', () => {
  const cases = [
    [
      { refOrSelector: '#up', filePaths: 'E:/Work/a.png' },
      { refOrSelector: '#up', filePaths: ['E:/Work/a.png'] },
    ],
    [
      { refOrSelector: '  #up  ', filePaths: '  E:\\Work\\sub\\a.png  ' },
      { refOrSelector: '#up', filePaths: ['E:/Work/sub/a.png'] },
    ],
    [
      { selector: '#up', files: 'E:\\Work\\a.png' },
      { refOrSelector: '#up', filePaths: ['E:/Work/a.png'] },
    ],
    [
      { ref: '@e4', paths: 'E:/Work/a.png' },
      { refOrSelector: '@e4', filePaths: ['E:/Work/a.png'] },
    ],
    [
      { selector: '#up', filePath: 'E:\\Work\\a.png' },
      { refOrSelector: '#up', filePaths: ['E:/Work/a.png'] },
    ],
    [
      { selector: '#up', path: 'E:/Work/a.png' },
      { refOrSelector: '#up', filePaths: ['E:/Work/a.png'] },
    ],
    [
      { ref: '@e5', file: 'E:\\Work\\a.png' },
      { refOrSelector: '@e5', filePaths: ['E:/Work/a.png'] },
    ],
    [
      { refOrSelector: '#up', filePaths: ['E:\\Work\\\\nested\\a.png', 'E:/Work/b.png'] },
      { refOrSelector: '#up', filePaths: ['E:/Work/nested/a.png', 'E:/Work/b.png'] },
    ],
    [
      { refOrSelector: '#up', filePaths: 'file:///E:/Work/my%20file.png' },
      { refOrSelector: '#up', filePaths: ['E:/Work/my file.png'] },
    ],
  ];
  for (const [given, expected] of cases) {
    const snapshot = JSON.parse(JSON.stringify(given));
    const { params, aliasApplied } = proxy.normalizeParameterAliases('anti.agent.file_upload', given);
    assert.deepEqual(params, expected, `normalize ${JSON.stringify(given)}`);
    assert.ok(aliasApplied.length > 0, `aliasApplied recorded for ${JSON.stringify(given)}`);
    assert.deepEqual(given, snapshot, 'input object is not mutated');
  }
});

test('proxy refuses malformed file_upload args with INVALID_ARGUMENT naming bad param and Example', async () => {
  const cases = [
    [{ filePaths: ['E:/a.png'] }, /refOrSelector/],
    [{ refOrSelector: 123, filePaths: ['E:/a.png'] }, /refOrSelector/],
    [{ refOrSelector: '#up' }, /filePaths/],
    [{ refOrSelector: '#up', filePaths: '' }, /filePaths/],
    [{ refOrSelector: '#up', filePaths: '   ' }, /filePaths/],
    [{ refOrSelector: '#up', filePaths: [] }, /filePaths/],
    [{ refOrSelector: '#up', filePaths: [''] }, /filePaths/],
    [{ refOrSelector: '#up', filePaths: ['E:/a.png', 42] }, /filePaths/],
    [{ refOrSelector: '#up', filePaths: { path: 'E:/a.png' } }, /filePaths/],
    [{ refOrSelector: '#up', filePaths: ['E:\temp\a.png'] }, /filePaths.*backslash|control character/i],
    [{ refOrSelector: '#up', filePaths: ['E:/a.png'], viaFileChooser: 'yes' }, /viaFileChooser/],
    [{ element: '#up', upload: 'E:/a.png' }, /Unrecognized field\(s\): element, upload/],
  ];
  for (const [badArgs, pattern] of cases) {
    await assert.rejects(
      () => proxy.invoke('anti.agent.file_upload', badArgs),
      (err) => {
        const body = JSON.parse(String(err.message));
        assert.equal(body.code, 'INVALID_ARGUMENT', `code for ${JSON.stringify(badArgs)}`);
        assert.match(body.message, pattern, `message for ${JSON.stringify(badArgs)}: ${body.message}`);
        assert.ok(
          body.message.endsWith(' Example: {"refOrSelector":"#main","filePaths":["C:/path/to/file.txt"]}'),
          `exact Example suffix for ${JSON.stringify(badArgs)}: ${body.message}`
        );
        assert.ok(!body.message.includes('Accepted fields:'), `no Accepted fields in: ${body.message}`);
        return true;
      }
    );
  }
});

test('resolveCanonicalToolName maps shortened file upload aliases to anti.agent.file_upload', () => {
  assert.equal(proxy.resolveCanonicalToolName('anti_agent_file_upload'), 'anti.agent.file_upload');
  assert.equal(proxy.resolveCanonicalToolName('anti_file_upload'), 'anti.agent.file_upload');
  assert.equal(proxy.resolveCanonicalToolName('anti.file_upload'), 'anti.agent.file_upload');
});
