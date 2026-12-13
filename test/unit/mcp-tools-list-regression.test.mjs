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
  'ANTIFAN_TERMINAL_SESSION_ID',
  'ANTIFAN_TERMINAL_AFFINITY_SESSION_ID',
  'ANTIFAN_TERMINAL_PARENT_SESSION_ID',
  'ANTIFAN_MCP_BOOTSTRAP',
  'SUPER_CORE_DB',
];

const PROFILES = ['full', 'qa', 'leader', 'core-admin', 'device', 'browser-core', 'worker-lean'];

const STRUCTURAL_DIGESTS = Object.freeze({
  full: 'e1ec95b9e5ac002a5c0150413cdbecaa75476e80413a13d52b38fea969a28298',
  qa: 'bd3e0ac5d9ecec1247ffe286e7e767816424443eaafc38b2fb9a3cd4869d6a90',
  leader: '9bfb1902530b1a53da1e1c6fcbc5c5f7200ad0158b728a178e321da83836f3a7',
  'core-admin': '170a1afe40897e0b2cc877c9823c36abbe10d9ab713c9b1e1b3862f971ffb22c',
  device: 'decccb7c2212040e097afba623bf8088e5933a38b56f3b2c4520f446d09e765d',
  'browser-core': '273b91fefa3574d6427d9bbf459c210b7cabcb811ce5b7710169ed1e343b1075',
  'worker-lean': 'd86a4282a0d0132c1e31e1624a17e0ce549bec3723a125e939dc2e8bf2694eef',
  rawDefs: 'e1034c74e674187a0a87db0643a9fe1e7cb664c1c4216f25cb03de99c2c70207',
});

// The two existing connector rows add 389 bytes including separators. Keep
// the previous budgets for the rest of the QA and leader catalogues.
const CONNECTOR_PAIR_BYTES = 389;
const REDUCTION_CEILINGS = Object.freeze({
  full: 68700,
  qa: 44200 + CONNECTOR_PAIR_BYTES,
  leader: 7500 + CONNECTOR_PAIR_BYTES,
  'browser-core': 14000,
  'worker-lean': 18500,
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
  // Match scripts/check-mcp-budget-dominance.mjs so full/leader include terminal.* tools deterministically.
  process.env.ANTIFAN_TERMINAL_SESSION_ID = 'regression-gate';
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
    for (const profile of PROFILES) {
      const expected = baseline[profile];
      assert.ok(expected && typeof expected.bytes === 'number', `baseline missing profile ${profile}`);
      const first = await listForProfile(proxy, profile);
      const second = await listForProfile(proxy, profile);
      const firstBytes = Buffer.byteLength(JSON.stringify(first));
      const secondBytes = Buffer.byteLength(JSON.stringify(second));

      assert.equal(first.tools.length, expected.tools, `${profile} tool count`);
      assert.equal(firstBytes, secondBytes, `${profile} tools/list must be deterministic`);
      const maxAllowedBytes = Math.floor(expected.bytes * 1.02);
      const minAllowedBytes = Math.ceil(expected.bytes * 0.9);
      assert.ok(
        firstBytes >= minAllowedBytes && firstBytes <= maxAllowedBytes,
        `${profile} (${firstBytes}B) must stay within 2% growth / 10% ratchet of baseline (${expected.bytes}B)`
      );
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
  if (name === 'anti.agent.sequence') {
    const seqItems = props.actions?.items;
    assert.deepEqual(seqItems?.properties?.action, seqItems?.properties?.type, 'anti.agent.sequence action alias mirrors type enum');
    assert.deepEqual(seqItems?.anyOf, [{ required: ['type'] }, { required: ['action'] }], 'anti.agent.sequence step requires type or action');
    if (raw) {
      assert.deepEqual(props.steps, props.actions);
      props.steps = { type: 'array', items: { type: 'object' } };
    }
    delete seqItems.properties.action;
    delete seqItems.anyOf;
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
    for (const profile of PROFILES) {
      const { tools } = await listForProfile(proxy, profile);
      const structural = tools.map((tool) => ({
        name: tool.name,
        inputSchema: stripDescriptions(tool.inputSchema),
        annotations: tool.annotations ?? null,
      }));
      for (const tool of structural) checkExtensions(tool.name, tool.inputSchema.properties);
      assert.deepEqual(structural.splice(-2), [
        { name: 'connector.list', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
        { name: 'connector.call', inputSchema: { type: 'object', properties: {
          provider: { type: 'string' }, tool: { type: 'string' }, args: { type: 'object' },
        }, required: ['provider', 'tool'] }, annotations: null },
      ], `${profile} exposes the app connector pair`);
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
