import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { setImmediate } from 'node:timers/promises';
import { AppConnectors } from '../../src/main/connectors/app-connectors';
import { RENDERER_DIR } from './standalone-harness';

test('the manager can grant and revoke a tool before a project exists', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'app-connector-dialog-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const service = new AppConnectors(dir, {
    discover: async () => ({account:'owner', tools:[{name:'read', description:'Read', inputSchema:{type:'object'}, write:false}]}),
    call: async binding => binding.account,
    approve: async () => false,
  });
  const req = createRequire(__filename);
  type DialogWindow = Window & typeof globalThis;
  const { JSDOM }: { JSDOM: new (source: string, options: {runScripts: string}) => {window: DialogWindow} } = req('jsdom');
  const dom = new JSDOM(readFileSync(join(RENDERER_DIR, 'standalone.html'), 'utf8'), {runScripts:'outside-only'});
  const win = dom.window;
  t.after(() => win.close());
  const doc = win.document;
  // jsdom has a dialog element but no native modal presentation.
  win.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  let settled = Promise.resolve<unknown>(undefined);
  Object.assign(win, {antifanStandalone: {connectors: (request: unknown) => settled = service.admin(request)}});
  win.eval(readFileSync(join(RENDERER_DIR, 'connectors.js'), 'utf8'));
  const click = async (selector: string) => {
    const button = doc.querySelector<HTMLElement>(selector);
    assert.ok(button, selector);
    button.click();
    await settled;
    await setImmediate();
  };
  await click('#btnConnectors');
  assert.match(doc.querySelector('#connectorsScope')!.textContent, /mọi dự án/i);
  await click('#connectorsDiscover');
  await click('#connectorsTools input[value="read"]');
  await click('#connectorsSave');
  assert.equal(await service.call('another-project', {provider:'google',tool:'read'}), 'owner');
  assert.match(doc.querySelector('#connectorsStatus')!.textContent, /owner/);
  await click('[data-disconnect="google:s1"]');
  await assert.rejects(service.call('another-project', {provider:'google',tool:'read'}), /DENIED/);
  assert.match(doc.querySelector('#connectorsStatus')!.textContent, /Chưa có quyền/);
});
