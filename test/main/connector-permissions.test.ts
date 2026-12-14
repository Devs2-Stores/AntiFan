import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppConnectors, type ConnectorBackend } from '../../src/main/connectors/app-connectors';
import { CapabilityCatalogue } from '../../src/main/tools/capability-catalogue';
import { registerConnectorCapabilities } from '../../src/main/tools/connector-capabilities';
import { makeControlPlaneId, type CapabilityRequestContext } from '../../src/shared/control-plane-contracts';

const a = makeControlPlaneId('project');
const b = makeControlPlaneId('project');
const endpoint = 'http://127.0.0.1:3100/mcp';
const tools = ['inspect', 'change'].map(name => ({name, description: name, write: true, inputSchema: {type:'object'}}));
const readTool = {name:'read', description:'Read', write:false, inputSchema:{type:'object'}};
const reader: ConnectorBackend = {
  discover: async () => ({account:'owner', tools:[readTool]}),
  call: async (binding, tool) => [binding.account, tool],
  approve: async () => false,
};

test('an old grant works across authenticated projects including a new one, but cannot return after disconnect', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'connector-import-'));
  t.after(() => rm(dir, {recursive:true,force:true}));
  const grant = {provider:'github', account:'owner', tools:[readTool]};
  await writeFile(join(dir, 'project-connectors.json'), JSON.stringify([{...grant,projectId:a}, {...grant,projectId:b}]));
  const manager = new AppConnectors(dir, reader);
  assert.deepEqual(await manager.admin({op:'status'}), [grant]);
  const catalogue = new CapabilityCatalogue({runtime:{mode:'standalone',lifecycle:'active'}, projectId:a, workspaceId:makeControlPlaneId('workspace'),runtimeId:'connectors',hostEpoch:1});
  registerConnectorCapabilities(catalogue, manager);
  for (const projectId of [a, b, makeControlPlaneId('project')]) {
    const context = {projectId, attachmentId:makeControlPlaneId('attachment')} as unknown as CapabilityRequestContext;
    assert.deepEqual(await catalogue.get('connector.list')!.execute({}, context), [{provider:'github',...readTool}]);
    assert.deepEqual(await catalogue.get('connector.call')!.execute({provider:'github',tool:'read'}, context), ['owner','read']);
  }
  await manager.admin({op:'disconnect', provider:'github'});
  assert.deepEqual(new AppConnectors(dir, reader).list(), []);
});

test('conflicting legacy accounts stay unavailable until the owner chooses an app grant', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'connector-conflict-'));
  t.after(() => rm(dir, {recursive:true,force:true}));
  const grant = {provider:'github', account:'owner', tools:[readTool]};
  await writeFile(join(dir, 'project-connectors.json'), JSON.stringify([
    {...grant,projectId:a}, {...grant,projectId:b,account:'other'}, {...grant,projectId:'third'},
  ]));
  const manager = new AppConnectors(dir, reader);
  assert.deepEqual(await manager.admin({op:'status'}), [{provider:'github',needsReconnect:true}]);
  assert.deepEqual(manager.list(), []);
  await assert.rejects(manager.call(a, {provider:'github',tool:'read'}), /CONNECTOR_RECONNECT_REQUIRED/);
  const draft = await manager.discover('github');
  await manager.save('github', draft.ticket, ['read']);
  assert.deepEqual(JSON.parse(await readFile(join(dir,'app-connectors.json'),'utf8')), [grant]);
  assert.deepEqual(await new AppConnectors(dir, reader).call(b, {provider:'github',tool:'read'}), ['owner','read']);
});

for (const scenario of ['refusal', 'disconnect', 'single approval']) {
  test(`an app grant still checks the exact tool, caller and one-shot approval: ${scenario}`, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'connector-test-'));
    t.after(() => rm(dir, {recursive:true,force:true}));
    const approvals: string[] = [];
    const calls: unknown[] = [];
    const approval = Promise.withResolvers<boolean>();
    const requested = Promise.withResolvers<void>();
    const backend: ConnectorBackend = {
      discover: async () => ({account:'sample', tools}),
      call: async (binding, tool, args) => { calls.push([binding.endpoint,tool,args]); return {changed:args.id}; },
      approve: async caller => { approvals.push(caller); requested.resolve(); return approval.promise; },
    };
    const manager = new AppConnectors(dir, backend);
    const selected = {provider:'mcp'};
    const stale = await manager.discover('mcp', endpoint);
    const draft = await manager.discover('mcp', endpoint);
    await assert.rejects(manager.save('mcp', stale.ticket, ['change']), /STALE/);
    await assert.rejects(manager.save('mcp', draft.ticket, ['unknown']), /UNKNOWN_TOOL/);
    assert.deepEqual(manager.list(), []);
    await manager.save('mcp', draft.ticket, ['change']);
    const saved = new AppConnectors(dir, backend);
    assert.deepEqual(saved.list().map(x=>x.name), ['change']);
    const params = {provider:'mcp', tool:'change', args:{id:42}};
    await assert.rejects(saved.admin({op:'disconnect', ...selected, projectId:a}), /INVALID_ARGUMENT/);
    await assert.rejects(saved.call(a, {...params,projectId:b}), {code:'INVALID_ARGUMENT'});
    await assert.rejects(saved.call(a, {...params,tool:'inspect'}), /DENIED/);
    const pending = saved.call(b, params);
    await requested.promise;
    assert.deepEqual(approvals, [b]);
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
    assert.deepEqual(new AppConnectors(dir, backend).list(), []);
  });
}

test('the app catalogue requires an attachment and refuses caller-supplied scope', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'connector-auth-'));
  t.after(() => rm(dir, {recursive:true,force:true}));
  const catalogue = new CapabilityCatalogue({runtime:{mode:'standalone',lifecycle:'active'}, projectId:a, workspaceId:makeControlPlaneId('workspace'),runtimeId:'connectors',hostEpoch:1});
  const manager = new AppConnectors(dir, reader);
  registerConnectorCapabilities(catalogue, manager);
  const listing = catalogue.get('connector.list');
  assert.ok(listing);
  assert.equal(listing.risk, 'read');
  assert.equal(catalogue.get('connector.call')?.risk, 'eval');
  assert.equal(catalogue.get('connector.call')?.policy?.recordedVisibility, 'redacted', 'connector.call must record redacted receipts');
  const attached = {projectId:a, attachmentId:'local'} as unknown as CapabilityRequestContext;
  const detached = {projectId:a} as CapabilityRequestContext;
  await assert.rejects(async () => listing.execute({projectId:b}, attached), /argument/i);
  await assert.rejects(async () => listing.execute({}, detached), /attachment/i);
  await assert.rejects(async () => catalogue.get('connector.call')!.execute({provider:'google',tool:'read'}, detached), /attachment/i);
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
  const manager = new AppConnectors(dir, {
    discover: async () => ({account:'sample', tools}),
    call: async () => { order.push('provider'); return {changed:1}; },
    approve: async () => true,
  });
  const draft = await manager.discover('mcp', endpoint);
  await manager.save('mcp', draft.ticket, ['change']);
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

test('a Google grant from the old browser-session connector waits for an OAuth sign-in, which replaces it', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'connector-google-legacy-'));
  t.after(() => rm(dir, {recursive:true,force:true}));
  await writeFile(join(dir, 'app-connectors.json'), JSON.stringify([{provider:'google', account:'Owner@Example.test', tools:[readTool]}]));
  const savedSecrets: string[] = [];
  const deletedSecrets: string[] = [];
  const backend: ConnectorBackend = {
    discover: async () => ({account:'owner@example.test', tools:[readTool], secretPayload:{refreshToken:'fixture'}}),
    call: async (binding, tool) => [binding.slot, binding.account, tool],
    approve: async () => false,
    saveSecret: async key => { savedSecrets.push(key); },
    deleteSecret: async key => { deletedSecrets.push(key); },
  };
  const manager = new AppConnectors(dir, backend);
  assert.deepEqual(await manager.admin({op:'status'}), [{provider:'google', slot:'s1', account:'Owner@Example.test', needsReconnect:true}]);
  assert.deepEqual(manager.list(), []);
  for (const provider of ['google', 'google:s1', 'google:OWNER@example.test']) {
    await assert.rejects(manager.call(a, {provider, tool:'read'}), /CONNECTOR_RECONNECT_REQUIRED: google:s1/);
  }
  await assert.rejects(manager.call(a, {provider:'google:other@example.test', tool:'read'}), /CONNECTOR_DENIED/);

  // Signing the same account in as a new account supersedes the placeholder and its stale secret.
  const draft = await manager.discover('google');
  assert.equal(draft.slot, 's2');
  await manager.save('google', draft.ticket, ['read'], {slot: draft.slot});
  assert.deepEqual(savedSecrets, ['google:s2']);
  assert.deepEqual(deletedSecrets, ['google:s1']);
  assert.deepEqual(JSON.parse(await readFile(join(dir, 'app-connectors.json'), 'utf8')), [
    {provider:'google', slot:'s2', account:'owner@example.test', tools:[readTool]},
  ]);
  assert.deepEqual(await new AppConnectors(dir, backend).call(a, {provider:'google', tool:'read'}), ['s2', 'owner@example.test', 'read']);
});

test('with two Google accounts connected a call names the slot or the account', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'connector-google-slots-'));
  t.after(() => rm(dir, {recursive:true,force:true}));
  const accounts = ['a@example.test', 'B@Example.test'];
  const manager = new AppConnectors(dir, {
    discover: async () => ({account:accounts.shift()!, tools:[readTool]}),
    call: async (binding, tool) => [binding.slot, binding.account, tool],
    approve: async () => false,
  });
  for (let i = 0; i < 2; i++) {
    const draft = await manager.discover('google');
    await manager.save('google', draft.ticket, ['read'], {slot: draft.slot});
  }
  assert.deepEqual(
    manager.list().map(tool => ('account' in tool ? [tool.provider, tool.account] : [tool.provider])),
    [['google:s1', 'a@example.test'], ['google:s2', 'B@Example.test']],
  );
  await assert.rejects(manager.call(a, {provider:'google', tool:'read'}), /CONNECTOR_AMBIGUOUS_SLOT/);
  assert.deepEqual(await manager.call(a, {provider:'google:b@EXAMPLE.test', tool:'read'}), ['s2', 'B@Example.test', 'read']);
  assert.deepEqual(await manager.call(a, {provider:'google:s1', tool:'read'}), ['s1', 'a@example.test', 'read']);
  await assert.rejects(manager.call(a, {provider:'google:s3', tool:'read'}), /CONNECTOR_DENIED/);
});

test('a granted Google write runs without a per-call prompt while other write tools still ask the owner', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'connector-google-write-'));
  t.after(() => rm(dir, {recursive:true,force:true}));
  const approvals: string[] = [];
  const calls: unknown[] = [];
  const manager = new AppConnectors(dir, {
    discover: async () => ({account:'owner@example.test', tools}),
    call: async (binding, tool, args) => { calls.push([binding.provider, tool, args]); return {changed:args.id}; },
    approve: async (_caller, binding) => { approvals.push(binding.provider); return false; },
  });
  for (const provider of ['google', 'github'] as const) {
    const draft = await manager.discover(provider);
    await manager.save(provider, draft.ticket, ['change'], {slot: draft.slot});
  }
  assert.deepEqual(await manager.call(a, {provider:'google', tool:'change', args:{id:1}}), {changed:1});
  await assert.rejects(manager.call(a, {provider:'github', tool:'change', args:{id:2}}), /owner did not approve/);
  assert.deepEqual(approvals, ['github']);
  assert.deepEqual(calls, [['google', 'change', {id:1}]]);
});
