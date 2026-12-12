import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProjectConnectors, type ConnectorBackend } from '../../src/main/connectors/project-connectors';
import { CapabilityCatalogue } from '../../src/main/tools/capability-catalogue';
import { registerConnectorCapabilities } from '../../src/main/tools/connector-capabilities';
import { makeControlPlaneId, type CapabilityRequestContext } from '../../src/shared/control-plane-contracts';

const a = makeControlPlaneId('project');
const b = makeControlPlaneId('project');
const endpoint = 'http://127.0.0.1:3100/mcp';
const tools = ['inspect', 'change'].map(name => ({name, description: name, write: true, inputSchema: {type:'object'}}));
const projects = () => [{projectId: a, name: 'First'}, {projectId: b, name: 'Second'}];

for (const scenario of ['refusal', 'disconnect', 'single approval']) {
  test(`a project grant cannot authorize another tool or project: ${scenario}`, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'connector-test-'));
    t.after(() => rm(dir, {recursive:true,force:true}));
    const file = join(dir, 'rights.json');
    const calls: unknown[] = [];
    const approval = Promise.withResolvers<boolean>();
    const requested = Promise.withResolvers<void>();
    const backend: ConnectorBackend = {
      discover: async () => ({account:'sample', tools}),
      call: async (binding, tool, args) => { calls.push([binding.endpoint,tool,args]); return {changed:args.id}; },
      approve: async () => { requested.resolve(); return approval.promise; },
    };
    const manager = new ProjectConnectors(file, projects, backend);
    const selected = {projectId:a, provider:'mcp'};
    const draft = await manager.discover(a, 'mcp', endpoint);
    await assert.rejects(manager.save(b, 'mcp', draft.ticket, ['change']), /STALE/);
    await assert.rejects(manager.save(a, 'mcp', draft.ticket, ['unknown']), /UNKNOWN_TOOL/);
    assert.deepEqual(manager.list(a), []);
    await manager.save(a, 'mcp', draft.ticket, ['change']);
    const saved = new ProjectConnectors(file, projects, backend);
    assert.deepEqual(saved.list(a).map(x=>x.name), ['change']);
    assert.deepEqual(saved.list(b), []);
    const params = {provider:'mcp', tool:'change', args:{id:42}};
    await assert.rejects(saved.call(b, params), /DENIED/);
    await assert.rejects(saved.call(a, {...params,projectId:b}), {code:'INVALID_ARGUMENT'});
    await assert.rejects(saved.call(a, {...params,tool:'inspect'}), /DENIED/);
    const pending = saved.call(a, params);
    await requested.promise;
    if (scenario === 'disconnect') await saved.admin({...selected,op:'disconnect'});
    approval.resolve(scenario !== 'refusal');
    if (scenario === 'single approval') {
      assert.deepEqual(await pending, {changed:42});
      assert.deepEqual(calls, [[endpoint,'change',{id:42}]]);
    } else {
      await assert.rejects(pending, /DENIED|REVOKED/);
      assert.deepEqual(calls, []);
    }
    if (scenario !== 'disconnect') await saved.admin({...selected,op:'disconnect'});
    await assert.rejects(saved.call(a, params), /DENIED/);
    assert.deepEqual(new ProjectConnectors(file, projects, backend).list(a), []);
  });
}

test('only the measured project can discover its approved tools through the catalogue', async () => {
  const catalogue = new CapabilityCatalogue({runtime:{mode:'standalone',lifecycle:'active'}, projectId:a, workspaceId:makeControlPlaneId('workspace'),runtimeId:'connectors',hostEpoch:1});
  const manager = new ProjectConnectors(join(tmpdir(), `connector-${a}.json`), projects, {
    discover: async () => ({account:'owner', tools}), call: async () => ({}), approve: async () => false,
  });
  registerConnectorCapabilities(catalogue, manager);
  const listing = catalogue.get('connector.list');
  assert.ok(listing);
  assert.equal(listing.risk, 'read');
  assert.equal(catalogue.get('connector.call')?.risk, 'eval');
  assert.equal(catalogue.get('connector.call')?.policy?.recordedVisibility, 'redacted', 'connector.call must record redacted receipts');
  await assert.rejects(async () => listing.execute({projectId:b}, {projectId:a, attachmentId:'local'} as any), /project|argument/i);
  await assert.rejects(async () => listing.execute({}, {projectId:a} as any), /attachment/i);
});

test('connector.call marks the effect as sent before the provider is invoked', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'connector-effect-'));
  t.after(() => rm(dir, {recursive:true,force:true}));
  const order: string[] = [];
  const signal = new AbortController().signal;
  const control = {
    signal,
    setEffectStage: (stage: string) => { order.push(stage); },
    acknowledgeCancellation: () => false,
  };
  const manager = new ProjectConnectors(join(dir, 'rights.json'), projects, {
    discover: async () => ({account:'sample', tools}),
    call: async () => { order.push('provider'); return {changed:1}; },
    approve: async () => true,
  });
  const draft = await manager.discover(a, 'mcp', endpoint);
  await manager.save(a, 'mcp', draft.ticket, ['change']);
  const catalogue = new CapabilityCatalogue({runtime:{mode:'standalone',lifecycle:'active'}, projectId:a, workspaceId:makeControlPlaneId('workspace'),runtimeId:'connectors',hostEpoch:1});
  registerConnectorCapabilities(catalogue, manager);
  const call = catalogue.get('connector.call');
  assert.ok(call);
  // Test double: the context needs only what connector.call reads.
  const context = {projectId:a, attachmentId:'local', signal, control} as unknown as CapabilityRequestContext;
  assert.deepEqual(await call.execute({provider:'mcp', tool:'change', args:{id:7}}, context), {changed:1});
  // A timeout after this point is 'unknown', not 'interrupted' (which invites a retry of a write).
  assert.deepEqual(order, ['effect-started', 'provider']);
});
