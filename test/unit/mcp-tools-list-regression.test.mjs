import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PROXY_PATH = path.join(ROOT, 'scripts', 'antifan-omp-mcp.cjs');
const BASELINE_PATH = path.join(ROOT, 'scripts', 'mcp-tools-list-baseline.json');

const ENV_KEYS = [
  'ANTIFAN_FIXER_SESSION',
  'ANTIFAN_ALLOWED_CAPABILITIES',
  'ANTIFAN_ALLOWED_CAPABILITY_NAMES',
  'ANTIFAN_FORBIDDEN_CAPABILITIES',
  'ANTIFAN_FORBIDDEN_CAPABILITY_NAMES',
  'ANTIFAN_TOOL_PROFILE',
  'ANTIFAN_MCP_TOOL_NAMING',
  'SUPER_CORE_DB',
];

const STRUCTURAL_DIGESTS = Object.freeze({
  full: '99d659ca6830172d8e224f1981ee5fc4c9fb58d007163ba543f991ebd5f4b73a',
  qa: 'f0790cd9a84c33d397367b171f14fd80dd48f3b997d6a1f50e9e0323f1693e0d',
  leader: '4fb4b37d8a273334b99ef22aae21573d8c22fa138d0fb354beeab84cdfb2f749',
  'core-admin': '170a1afe40897e0b2cc877c9823c36abbe10d9ab713c9b1e1b3862f971ffb22c',
  device: 'decccb7c2212040e097afba623bf8088e5933a38b56f3b2c4520f446d09e765d',
  rawDefs: '5059416878ce54fe5fe11d15cf47ceee7a16e48815e057499078a9de3f3a7558',
});

const REDUCTION_CEILINGS = Object.freeze({
  full: 66487,
  qa: 46707,
});

function stripDescriptions(node, parentKey = null) {
  if (!node || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map((item) => stripDescriptions(item, null));
  const out = {};
  for (const key of Object.keys(node)) {
    if (key === 'description' && parentKey !== 'properties' && typeof node[key] === 'string') continue;
    out[key] = stripDescriptions(node[key], key);
  }
  return out;
}

function sha256Json(value) {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

async function withCleanProxyEnv(fn) {
  const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.SUPER_CORE_DB = ':memory:';
  try {
    const proxy = require(PROXY_PATH);
    return await fn(proxy);
  } finally {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

async function listForProfile(proxy, profile) {
  if (profile && profile !== 'full') process.env.ANTIFAN_TOOL_PROFILE = profile;
  else delete process.env.ANTIFAN_TOOL_PROFILE;
  return proxy.listTools();
}

test('published tools/list honors byte ceilings and 15% reduction budget across profiles', async () => {
  const baseline = JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'));
  await withCleanProxyEnv(async (proxy) => {
    for (const profile of ['full', 'qa', 'leader', 'core-admin', 'device']) {
      const expected = baseline[profile];
      assert.ok(expected && typeof expected.bytes === 'number', `baseline missing profile ${profile}`);
      const first = await listForProfile(proxy, profile);
      const second = await listForProfile(proxy, profile);
      const firstBytes = Buffer.byteLength(JSON.stringify(first));
      const secondBytes = Buffer.byteLength(JSON.stringify(second));

      assert.equal(first.tools.length, expected.tools, `${profile} tool count`);
      assert.equal(firstBytes, secondBytes, `${profile} tools/list must be deterministic`);
      assert.equal(firstBytes, expected.bytes, `${profile} byte budget matches baseline`);
      if (REDUCTION_CEILINGS[profile] !== undefined) {
        assert.ok(
          firstBytes <= REDUCTION_CEILINGS[profile],
          `${profile} (${firstBytes}B) must stay <= ${REDUCTION_CEILINGS[profile]}B`
        );
      }
    }
  });
});

test('every published tool carries a clear non-empty description and unique name', async () => {
  await withCleanProxyEnv(async (proxy) => {
    const { tools } = await listForProfile(proxy, 'full');
    const seen = new Set();
    for (const tool of tools) {
      assert.equal(seen.has(tool.name), false, `duplicate tool name ${tool.name}`);
      seen.add(tool.name);
      assert.equal(typeof tool.description, 'string', `${tool.name} description is string`);
      assert.equal(tool.description, tool.description.trim(), `${tool.name} description has no outer whitespace`);
      assert.ok(tool.description.length >= 8, `${tool.name} description too short (${tool.description.length})`);
    }
  });
});

// Assert the additive contract explicitly, then check the original fingerprints
// so a new option cannot mask a change to an existing field or tool ordering.
function checkExtensions(name, props, raw = false) {
  if (raw && name === 'anti.agent.sequence') {
    assert.deepEqual(props.steps, props.actions);
    props.steps = { type: 'array', items: { type: 'object' } };
  }
  const selector = { type: 'string' };
  const flag = { type: 'boolean' };
  const milestones = ['commit', 'domcontentloaded', 'load'];
  const additions = {
    'anti.browser.tabs.create': { waitForSelector: selector, timeoutMs: { type: 'number' }, waitUntil: { type: 'string', enum: [...milestones, 'dom-stable'] } },
    'anti.browser.navigate': { waitForSelector: selector },
    'anti.screenshot.viewport': { skipQuiescence: flag },
    'anti.visual.compare': { ignoreSelectors: { type: 'array', items: selector }, freezeMedia: flag, isolateTrackers: flag },
  }[name];
  if (!additions) return;
  for (const [key, spec] of Object.entries(additions)) {
    assert.deepEqual(props[key], spec, name + '.' + key);
    delete props[key];
  }
  if (raw && name === 'anti.browser.navigate') {
    assert.deepEqual(props.waitUntil.enum, [...milestones, 'dom-stable']);
    props.waitUntil.enum = milestones;
  }
}

test('structural inputSchema, tool ordering, and annotations remain identical across all profiles', async () => {
  await withCleanProxyEnv(async (proxy) => {
    for (const profile of ['full', 'qa', 'leader', 'core-admin', 'device']) {
      const { tools } = await listForProfile(proxy, profile);
      const structural = tools.map((tool) => ({
        name: tool.name,
        inputSchema: stripDescriptions(tool.inputSchema),
        annotations: tool.annotations ?? null,
      }));
      for (const tool of structural) checkExtensions(tool.name, tool.inputSchema.properties);
      if (profile === 'full') {
        assert.deepEqual(structural.splice(-2), [
          { name: 'connector.list', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
          { name: 'connector.call', inputSchema: { type: 'object', properties: {
            provider: { type: 'string' }, tool: { type: 'string' }, args: { type: 'object' },
          }, required: ['provider', 'tool'] }, annotations: null },
        ]);
      }
      assert.equal(
        sha256Json(structural),
        STRUCTURAL_DIGESTS[profile],
        `${profile} structural schema or ordering diverged`
      );
    }
    const rawStructural = proxy.definitions.map(([name, _desc, props, req, forms, ambient]) => [
      name,
      stripDescriptions(props),
      req ?? null,
      forms ?? null,
      ambient ?? null,
    ]);
    for (const [name, props] of rawStructural) checkExtensions(name, props, true);
    assert.deepEqual(rawStructural.splice(-2), [
      ['connector.list', {}, null, null, null],
      ['connector.call', { provider: { type: 'string' }, tool: { type: 'string' }, args: { type: 'object' } }, ['provider', 'tool'], null, null],
    ]);
    assert.equal(sha256Json(rawStructural), STRUCTURAL_DIGESTS.rawDefs, 'definitions structural schema diverged');
  });
});

test('stripDescriptions preserves a property literally named description inside properties map', () => {
  const sample = {
    type: 'object',
    description: 'outer schema description',
    properties: {
      title: { type: 'string', description: 'title hint' },
      description: { type: 'string', description: 'actual description field' },
      nested: {
        type: 'object',
        description: 'nested schema description',
        properties: {
          description: { type: 'number', description: 'nested field named description' },
        },
      },
    },
  };
  assert.deepEqual(stripDescriptions(sample), {
    type: 'object',
    properties: {
      title: { type: 'string' },
      description: { type: 'string' },
      nested: {
        type: 'object',
        properties: {
          description: { type: 'number' },
        },
      },
    },
  });
});
