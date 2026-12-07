import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const proxy = require(path.resolve('scripts', 'antifan-omp-mcp.cjs'));

const row = (name) => proxy.definitions.find(([defName]) => defName === name);
const properties = (name) => {
  const found = row(name);
  assert.ok(found, `${name} is advertised by the proxy`);
  return found[2];
};

const NEW_TOOLS = [
  'anti.qa.variant_image_probe',
  'anti.qa.pdp_contract',
  'anti.qa.menu_depth',
  'anti.qa.page_structure',
  'anti.qa.pick_product',
  'theme.package_check',
  'anti.perf.lighthouse',
  'anti.perf.lighthouse_result',
  'anti.diagnostics.memory',
  'anti.browser.extract',
  'anti.automation.list',
  'anti.automation.runs',
  'anti.hrv.clean_login',
  'anti.project.list',
];

test('every new probe tool is advertised once and maps to its own bridge capability', () => {
  for (const name of NEW_TOOLS) {
    assert.equal(proxy.definitions.filter(([defName]) => defName === name).length, 1, `${name} has exactly one row`);
    assert.equal(proxy.CAPABILITY_MAP[name] ?? name, name, `${name} is not remapped`);
    assert.equal(typeof row(name)[1], 'string');
    assert.ok(row(name)[1].length > 40, `${name} carries a real description`);
  }
});

test('only the probes that never click or navigate are read-safe to replay', () => {
  for (const name of ['anti.qa.pdp_contract', 'anti.qa.page_structure', 'anti.qa.pick_product', 'theme.package_check', 'anti.diagnostics.memory', 'anti.automation.list', 'anti.automation.runs', 'anti.project.list']) {
    assert.equal(proxy.READ_SAFE_CAPABILITIES[name], true, `${name} is replay-safe`);
  }
  for (const name of ['anti.qa.variant_image_probe', 'anti.qa.menu_depth']) {
    assert.notEqual(proxy.READ_SAFE_CAPABILITIES[name], true, `${name} interacts with the page and must not be replayed`);
  }
});

test('the probe tools advertise the arguments their capability accepts', () => {
  assert.ok('maxValues' in properties('anti.qa.variant_image_probe'));
  assert.ok('expectedMaxDepth' in properties('anti.qa.menu_depth'));
  assert.ok('rules' in properties('anti.qa.page_structure'));
  assert.ok('strategy' in properties('anti.qa.pick_product'));
  assert.ok('zipPath' in properties('theme.package_check'));
  assert.ok('topN' in properties('anti.diagnostics.memory'));
  assert.ok('enabled' in properties('anti.automation.list'));
  assert.ok('automationId' in properties('anti.automation.runs'));
  assert.ok('status' in properties('anti.automation.runs'));
  assert.ok('limit' in properties('anti.automation.runs'));
  for (const key of ['query', 'workspacePath', 'shopHost', 'includeUnregistered']) {
    assert.ok(key in properties('anti.project.list'), `anti.project.list advertises ${key}`);
  }
});

test('cockpit_scan forwards the QA run knobs and the product pick strategy', () => {
  const props = properties('theme.cockpit_scan');
  for (const key of ['profile', 'thresholds', 'baselineViewports', 'multiBreakpoint', 'pick']) {
    assert.ok(key in props, `theme.cockpit_scan advertises ${key}`);
  }
});

test('qa_validate advertises extra viewports and the non-theme opt-out, while anti.theme.qa_validate is hidden', () => {
  const props = properties('theme.qa_validate');
  assert.ok('baselineViewports' in props, 'theme.qa_validate advertises baselineViewports');
  assert.ok(!('viewports' in props), 'theme.qa_validate no longer advertises the renamed viewports key');
  assert.ok('allowNonTheme' in props, 'theme.qa_validate advertises allowNonTheme');
  assert.equal(row('anti.theme.qa_validate'), undefined, 'deprecated anti.theme.qa_validate is hidden from definitions');
});

test('the audit-fix arguments are advertised on the rows that accept them', () => {
  const expected = {
    'anti.browser.tabs.list': ['fields', 'limit', 'urlContains'],
    'anti.browser.tabs.create': ['bind', 'workspacePath'],
    'anti.browser.navigate': ['waitUntil'],
    'anti.screenshot.viewport': ['saveTo'],
    'anti.screenshot.full_page': ['saveTo'],
    'anti.browser.set_viewport': ['hideScrollbar'],
    'anti.sheet.write_cell': ['confirmTimeoutMs', 'mode'],
  };
  assert.equal(row('browser.set-viewport'), undefined, 'deprecated browser.set-viewport is hidden from definitions');
  for (const [name, keys] of Object.entries(expected)) {
    const props = properties(name);
    for (const key of keys) assert.ok(key in props, `${name} advertises ${key}`);
  }
  assert.deepEqual(properties('anti.browser.navigate').waitUntil.enum, ['commit', 'domcontentloaded', 'load']);
  assert.deepEqual(properties('anti.sheet.write_cell').mode.enum, ['replace', 'append']);
  assert.equal(properties('anti.sheet.write_cell').confirmTimeoutMs.maximum, 90000);
});

test('state_matrix names every close-probe outcome the report can carry', () => {
  const [, description] = row('anti.qa.state_matrix');
  for (const code of ['CLOSE_ESCAPE_FAILED', 'CLOSE_ESCAPE_UNMEASURED', 'CLOSE_ESCAPE_FLAKY']) {
    assert.match(description, new RegExp(code), `state_matrix describes ${code}`);
  }
});

test('the evaluate row states the real invocation deadline', () => {
  const [, description] = row('anti.browser.evaluate');
  assert.match(description, /30 s/);
  assert.doesNotMatch(description, />25s/);
});

test('listTools never emits a top-level oneOf/anyOf and states the alternatives in the description', async () => {
  const { tools } = await proxy.listTools();
  const withForms = proxy.definitions.filter(([, , , , forms]) => forms && (Array.isArray(forms) ? forms.length : Object.keys(forms).length));
  assert.ok(withForms.length > 0, 'the proxy still has alternative-argument rows');
  for (const tool of tools) {
    assert.ok(!('oneOf' in tool.inputSchema), `${tool.name} has no top-level oneOf`);
    assert.ok(!('anyOf' in tool.inputSchema), `${tool.name} has no top-level anyOf`);
  }
  const sequence = tools.find((tool) => tool.name === 'anti.agent.sequence');
  assert.match(sequence.description, /Provide exactly one of: actions \| steps\./);
  const wait = tools.find((tool) => tool.name === 'browser.wait');
  assert.match(wait.description, /Provide at least one of: condition \| type \| selector \| ref \| urlPattern \| url \| minGeneration \| timeout \| ms \| timeoutMs\./);
  const evaluate = tools.find((tool) => tool.name === 'anti.browser.evaluate');
  assert.match(evaluate.description, /Provide exactly one of: expression \| expressionFile\./);
});

test('a result whose body says the action did nothing is flagged as an error', () => {
  assert.equal(proxy.actionOutcomeFailed('anti.agent.cursor.click', { clicked: false, reason: 'covered' }), true);
  assert.equal(proxy.actionOutcomeFailed('anti.agent.cursor.click', { clicked: true }), false);
  assert.equal(proxy.actionOutcomeFailed('anti.agent.sequence', { success: false, completedSteps: 1 }), true);
  assert.equal(proxy.actionOutcomeFailed('anti.agent.sequence', { success: true }), false);
  assert.equal(proxy.actionOutcomeFailed('anti.inspect.dom', { success: false }), false, 'a read tool is never judged by an action flag');
  assert.equal(proxy.actionOutcomeFailed('anti.agent.cursor.click', 'text'), false);
});

test('the responsive sweep rows accept extra viewports', () => {
  for (const name of ['anti.inspect.responsive_matrix', 'anti.qa.batch_matrix']) {
    const viewports = properties(name).viewports;
    assert.equal(viewports?.type, 'array', `${name} advertises viewports`);
    assert.equal(viewports.maxItems, 5);
  }
});

test('await_cdn_sync names its expectContains and expectNotContains arguments', () => {
  const [, description, props] = row('anti.theme.await_cdn_sync');
  assert.match(description, /expectContains/);
  assert.ok('expectContains' in props);
  assert.ok('expectNotContains' in props);
  assert.equal(props.themeRoot?.type, 'string');
  assert.equal(props.cwd?.type, 'string');
});

test('await_cdn_sync proxy normalizes unambiguous asset field aliases and gives concrete examples on refusal', async () => {
  for (const [input, expected] of [
    [{ file: 'assets/theme.css' }, 'assets/theme.css'],
    [{ filePath: 'theme.css' }, 'theme.css'],
    [{ path: 'assets/home.css' }, 'assets/home.css'],
    [{ url: 'https://cdn.hstatic.net/themes/1/2/14/home.css?v=740' }, 'https://cdn.hstatic.net/themes/1/2/14/home.css?v=740'],
    [{ assetUrl: 'https://cdn.hstatic.net/themes/1/2/14/home.css?v=740' }, 'https://cdn.hstatic.net/themes/1/2/14/home.css?v=740'],
    [{ paths: ['assets/home.css'] }, 'assets/home.css'],
    [{ paths: '["assets/home.css"]' }, 'assets/home.css'],
  ]) {
    const { params, aliasApplied } = proxy.normalizeParameterAliases('anti.theme.await_cdn_sync', input);
    assert.equal(params.assetPath, expected, `expected assetPath for ${JSON.stringify(input)}`);
    assert.ok(aliasApplied.length >= 1, `expected aliasApplied for ${JSON.stringify(input)}`);
  }

  await assert.rejects(
    () => proxy.invoke('anti.theme.await_cdn_sync', { paths: ['assets/a.css', 'assets/b.css'] }),
    (err) => {
      const parsed = JSON.parse(err.message);
      return parsed.code === 'INVALID_ARGUMENT'
        && /one asset/i.test(parsed.message)
        && /assets\/theme\.css/.test(parsed.message);
    }
  );

  await assert.rejects(
    () => proxy.invoke('anti.theme.await_cdn_sync', {}),
    (err) => {
      const parsed = JSON.parse(err.message);
      return parsed.code === 'INVALID_ARGUMENT'
        && /"assetPath":"assets\/theme\.css"/.test(parsed.message);
    }
  );
});

test('the stale-app signal fires once, and only for a digest the app does not answer', () => {
  const lines = [];
  const report = proxy.createStaleAppReporter((line) => lines.push(line));
  const digestMiss = Object.assign(new Error("Capability 'catalogue.digest' not found in catalogue"), { code: 'CAPABILITY_NOT_FOUND' });
  const otherMiss = Object.assign(new Error("Capability 'anti.theme.await_cdn_sync' not found in catalogue"), { code: 'CAPABILITY_NOT_FOUND' });
  assert.equal(report(otherMiss), false);
  assert.equal(report(Object.assign(new Error('Unknown capability: catalogue.digest'), { code: 'TARGET_STALE' })), false);
  assert.equal(report(digestMiss), true);
  assert.equal(report(digestMiss), false);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /restart AntiFan Desktop/);
  assert.match(lines[0], /catalogue\.digest/);
});

test('an auto-bind candidate is read from the typed details or the serialized diagnostic', () => {
  const typed = Object.assign(new Error('x'), { code: 'TARGET_REQUIRED', details: { autoBindCandidate: ' tab-7 ' } });
  assert.equal(proxy.autoBindCandidateOf(typed), 'tab-7');
  const serialized = Object.assign(new Error(JSON.stringify({ code: 'TARGET_MISMATCH', message: 'x', details: { autoBindCandidate: 'tab-9' } })), { code: 'TARGET_MISMATCH' });
  assert.equal(proxy.autoBindCandidateOf(serialized), 'tab-9');
  assert.equal(proxy.autoBindCandidateOf(Object.assign(new Error('x'), { code: 'TARGET_STALE', details: { autoBindCandidate: 'tab-1' } })), '');
  assert.equal(proxy.autoBindCandidateOf(Object.assign(new Error('x'), { code: 'TARGET_REQUIRED' })), '');
});

test('navigate advertises a bounded timeoutMs on top of its url and ambient tab', () => {
  const props = properties('anti.browser.navigate');
  assert.equal(props.timeoutMs?.type, 'number');
  assert.match(props.timeoutMs.description, /60000/);
  assert.deepEqual(row('anti.browser.navigate')[3], ['url']);
  assert.equal(proxy.ambientTargetFieldFor('anti.browser.navigate'), 'tabId');
});

test('evaluate keeps its in-page budget and degraded-surface knobs', () => {
  const props = properties('anti.browser.evaluate');
  assert.equal(props.timeoutMs?.type, 'number');
  assert.equal(props.allowDegradedSurface?.type, 'boolean');
});

test('the sequence row accepts actions or its steps alias and requires one of them', () => {
  const found = row('anti.agent.sequence');
  const props = found[2];
  assert.equal(props.actions.type, 'array');
  assert.equal(props.steps.type, 'array');
  assert.deepEqual(props.steps.items, props.actions.items, 'the alias shares the step schema');
  assert.deepEqual(found[3], [], 'neither form is individually required');
  assert.deepEqual(found[4], [{ required: ['actions'] }, { required: ['steps'] }]);
});

test('settings_check advertises the result filters it accepts', () => {
  const props = properties('theme.settings_check');
  assert.equal(props.files?.type, 'array');
  assert.equal(props.files.items.type, 'string');
  assert.deepEqual(props.changedSince?.type, ['string', 'number']);
  assert.ok('workspaceRoot' in props);
});

test('qa_validate rows declare the greenfield opt-in with a mandatory reason', () => {
  const greenfield = properties('theme.qa_validate').greenfield;
  assert.equal(greenfield?.type, 'object', 'theme.qa_validate advertises greenfield');
  assert.equal(greenfield.properties.reason.type, 'string');
  assert.deepEqual(greenfield.required, ['reason']);
});

test('write_cell is an advertised mutating tool, never read-safe, with an ambient tab', () => {
  const found = row('anti.sheet.write_cell');
  assert.ok(found, 'anti.sheet.write_cell is advertised by the proxy');
  for (const key of ['tabId', 'cell', 'value', 'expectedPrevious', 'gid', 'allowHeader']) {
    assert.ok(key in found[2], `write_cell advertises ${key}`);
  }
  assert.deepEqual([...found[3]].sort(), ['cell', 'value']);
  assert.equal(proxy.ambientTargetFieldFor('anti.sheet.write_cell'), 'tabId');
  assert.equal(proxy.READ_SAFE_CAPABILITIES['anti.sheet.write_cell'], undefined, 'a cell write is never replayed after a possible execution');
});

test('write_range is a mutating tool and find_rows a read-safe one, both with an ambient tab', () => {
  for (const key of ['tabId', 'cell', 'values']) {
    assert.ok(key in properties('anti.sheet.write_range'), `write_range advertises ${key}`);
  }
  assert.deepEqual([...row('anti.sheet.write_range')[3]].sort(), ['cell', 'values']);
  assert.equal(proxy.ambientTargetFieldFor('anti.sheet.write_range'), 'tabId');
  assert.equal(proxy.READ_SAFE_CAPABILITIES['anti.sheet.write_range'], undefined, 'a range write is never replayed');
  assert.deepEqual([...row('anti.sheet.find_rows')[3]], ['query']);
  assert.equal(proxy.ambientTargetFieldFor('anti.sheet.find_rows'), 'tabId');
  assert.equal(proxy.READ_SAFE_CAPABILITIES['anti.sheet.find_rows'], true);
});

test('network inspection is read-safe, set_control and cart_contract are not', () => {
  assert.ok(row('anti.inspect.network'), 'anti.inspect.network is advertised');
  assert.equal(proxy.READ_SAFE_CAPABILITIES['anti.inspect.network'], true);
  for (const name of ['anti.agent.set_control', 'anti.qa.cart_contract']) {
    assert.ok(row(name), `${name} is advertised`);
    assert.equal(proxy.READ_SAFE_CAPABILITIES[name], undefined, `${name} may click, so it is never replayed`);
  }
  assert.ok('locator' in properties('anti.agent.set_control'));
  assert.equal(proxy.actionOutcomeFailed('anti.agent.set_control', { applied: false }), true);
});

test('retired terminal.* tools are absent from definitions and READ_SAFE_CAPABILITIES, and await_sync_and_reload drops terminal.list guidance', () => {
  for (const name of ['terminal.write', 'terminal.resize', 'terminal.wait', 'terminal.list', 'terminal.create', 'terminal.close']) {
    assert.equal(row(name), undefined, `${name} is retired from definitions`);
    assert.equal(proxy.READ_SAFE_CAPABILITIES[name], undefined, `${name} is retired from READ_SAFE_CAPABILITIES`);
  }
  const awaitSyncDesc = row('theme.transaction.await_sync_and_reload')[1];
  assert.doesNotMatch(awaitSyncDesc, /terminal\.list/);
  assert.match(awaitSyncDesc, /orca terminal/i);
});

test('anti.browser.extract is read-safe, uses ambient tabId, and requires one extraction target via anyOf', () => {
  const found = row('anti.browser.extract');
  assert.ok(found, 'anti.browser.extract is advertised');
  assert.equal(proxy.READ_SAFE_CAPABILITIES['anti.browser.extract'], true);
  assert.equal(proxy.ambientTargetFieldFor('anti.browser.extract'), 'tabId');
  const props = found[2];
  for (const key of ['fields', 'list', 'table', 'fetchJson', 'strict', 'maxBytes', 'timeoutMs', 'tabId', 'paneId']) {
    assert.ok(key in props, `anti.browser.extract advertises ${key}`);
  }
  assert.deepEqual(found[3], []);
  assert.deepEqual(found[4], {
    anyOf: [
      { required: ['fields'] },
      { required: ['list'] },
      { required: ['table'] },
      { required: ['fetchJson'] },
    ],
  });
});

test('anti.hrv.clean_login is never read-safe, requires job, and exposes only whitelisted fields', () => {
  const found = row('anti.hrv.clean_login');
  assert.ok(found, 'anti.hrv.clean_login is advertised');
  assert.equal(proxy.READ_SAFE_CAPABILITIES['anti.hrv.clean_login'], undefined, 'clean_login has login side-effects and must never be replay-safe');
  assert.equal(proxy.ambientTargetFieldFor('anti.hrv.clean_login'), undefined);
  assert.deepEqual(found[3], ['job']);
  const props = found[2];
  for (const key of ['job', 'account', 'org', 'cwd', 'timeoutSec', 'turnstileWaitSec', 'waitHuman', 'dryRun']) {
    assert.ok(key in props, `anti.hrv.clean_login advertises ${key}`);
  }
  assert.ok(!('chromePath' in props), 'must not accept arbitrary chromePath');
  assert.ok(!('noChrome' in props), 'must not accept noChrome');
});
