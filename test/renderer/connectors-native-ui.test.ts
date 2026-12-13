import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { setImmediate } from 'node:timers/promises';
import { AppConnectors, type ConnectorBackend } from '../../src/main/connectors/app-connectors';
import { RENDERER_DIR } from './standalone-harness';

test('connectors modal supports Gmail OAuth onboarding, 2 slots, Cloudflare account pinning, cancel, and error redaction without auto-connect', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'app-connector-native-ui-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  let gmailClientConfigured = false;
  let discoverCalls = 0;
  let gmailLoginIndex = 0;
  let holdGmailDiscover: PromiseWithResolvers<void> | null = null;
  let failWithSecretLeak = false;

  const ACC_1 = '11111111111111111111111111111111';
  const ACC_2 = '22222222222222222222222222222222';

  const backend: ConnectorBackend = {
    async discover(provider, _ep, opts) {
      discoverCalls++;
      if (failWithSecretLeak) {
        failWithSecretLeak = false;
        throw new Error('GMAIL_TOKEN_EXCHANGE_FAILED raw_secret=sk_live_SHOULD_NEVER_RENDER');
      }
      if (provider === 'gmail') {
        if (!gmailClientConfigured) throw new Error('GMAIL_CLIENT_REQUIRED');
        if (holdGmailDiscover) {
          const gate = holdGmailDiscover;
          holdGmailDiscover = null;
          await new Promise<void>((resolve, reject) => {
            opts?.signal?.addEventListener('abort', () => reject(new Error('OAUTH_CANCELLED')), { once: true });
            void gate.promise.then(resolve);
          });
        }
        gmailLoginIndex++;
        const email = gmailLoginIndex === 1 ? 'first@example.test' : 'second@example.test';
        return {
          account: email,
          tools: [
            { name: 'gmail.get_profile', description: 'Read profile', inputSchema: { type: 'object' }, write: false },
            { name: 'gmail.list_threads', description: 'List threads', inputSchema: { type: 'object' }, write: false },
          ],
        };
      }
      if (provider === 'cloudflare') {
        return {
          account: 'Cloudflare (chọn tài khoản)',
          needsAccountSelection: true,
          accounts: [
            { id: ACC_1, name: 'CF Account One' },
            { id: ACC_2, name: 'CF Account Two' },
          ],
          authMode: 'oauth-mcp',
          tools: [
            { name: 'whoami', description: 'Verify identity', inputSchema: { type: 'object' }, write: false },
            { name: 'docs', description: 'Search docs', inputSchema: { type: 'object' }, write: false },
          ],
        };
      }
      if (provider === 'context7') {
        return {
          account: 'mcp.context7.com (Context7)',
          tools: [
            { name: 'resolve-library-id', description: 'Resolve ID', inputSchema: { type: 'object' }, write: false },
            { name: 'query-docs', description: 'Query docs', inputSchema: { type: 'object' }, write: false },
          ],
        };
      }
      return { account: 'owner', tools: [{ name: 'read', description: 'Read', inputSchema: { type: 'object' }, write: false }] };
    },
    call: async binding => binding.account,
    approve: async () => false,
    async getMeta() {
      return {
        safeStorageAvailable: true,
        gmailClient: gmailClientConfigured
          ? { configured: true, clientIdHint: '123456…googleusercontent.com' }
          : { configured: false },
      };
    },
    async importGmailClient() {
      gmailClientConfigured = true;
      return { configured: true, clientIdHint: '123456…googleusercontent.com' };
    },
    async clearGmailClient() {
      gmailClientConfigured = false;
    },
    async probeCloudflareRestTools(accountId) {
      if (accountId.toLowerCase() === ACC_1) {
        return [
          { name: 'cf.list_zones', description: 'List pinned account zones', inputSchema: { type: 'object' }, write: false },
        ];
      }
      return [];
    },
  };

  const service = new AppConnectors(dir, backend);
  const req = createRequire(__filename);
  type DialogWindow = Window & typeof globalThis;
  const { JSDOM }: { JSDOM: new (source: string, options: { runScripts: string }) => { window: DialogWindow } } = req('jsdom');
  const dom = new JSDOM(readFileSync(join(RENDERER_DIR, 'standalone.html'), 'utf8'), { runScripts: 'outside-only' });
  const win = dom.window;
  t.after(() => win.close());
  const doc = win.document;
  win.HTMLDialogElement.prototype.showModal = function () { this.open = true; };

  let lastOp = Promise.resolve<unknown>(undefined);
  Object.assign(win, {
    antifanStandalone: {
      connectors: (request: unknown) => {
        const p = service.admin(request);
        lastOp = p.catch(() => undefined);
        return p;
      },
    },
  });
  win.eval(readFileSync(join(RENDERER_DIR, 'connectors.js'), 'utf8'));

  const flush = async () => {
    await lastOp;
    await setImmediate();
    await lastOp;
    await setImmediate();
  };

  // Open modal -> MUST NOT auto-connect
  doc.querySelector<HTMLElement>('#btnConnectors')!.click();
  await flush();
  assert.equal(discoverCalls, 0, 'opening modal must never auto-connect');

  // Switch to Gmail -> shows client setup panel, fails cleanly if client not imported
  const providerSelect = doc.querySelector<HTMLSelectElement>('#connectorsProvider')!;
  providerSelect.value = 'gmail';
  providerSelect.dispatchEvent(new win.Event('change'));
  await setImmediate();
  assert.equal(doc.querySelector<HTMLElement>('#connectorsGmailPanel')!.hidden, false);

  // Import Desktop OAuth client JSON
  doc.querySelector<HTMLElement>('#connectorsImportGmailClient')!.click();
  await flush();
  assert.match(doc.querySelector('#connectorsGmailClientInfo')!.textContent ?? '', /123456…googleusercontent\.com/);

  // Redact secrets even on errors
  failWithSecretLeak = true;
  doc.querySelector<HTMLElement>('#connectorsDiscover')!.click();
  await flush();
  const errText = doc.querySelector('#connectorsMessage')!.textContent ?? '';
  assert.equal(errText.includes('sk_live_SHOULD_NEVER_RENDER'), false, 'must redact secret text from error messages');
  assert.match(errText, /Không đổi được mã xác thực Gmail/i);

  // Consent cancel mid-OAuth leaves zero persisted grants
  holdGmailDiscover = Promise.withResolvers<void>();
  doc.querySelector<HTMLElement>('#connectorsDiscover')!.click();
  await setImmediate();
  assert.equal(doc.querySelector<HTMLElement>('#connectorsCancelAuth')!.hidden, false);
  doc.querySelector<HTMLElement>('#connectorsCancelAuth')!.click();
  await flush();
  assert.match(doc.querySelector('#connectorsMessage')!.textContent ?? '', /Đã hủy xác thực/i);
  assert.deepEqual(service.list(), []);

  // Connect Gmail slot 1 & slot 2
  doc.querySelector<HTMLElement>('#connectorsDiscover')!.click();
  await flush();
  doc.querySelector<HTMLInputElement>('#connectorsTools input[value="gmail.get_profile"]')!.click();
  doc.querySelector<HTMLElement>('#connectorsSave')!.click();
  await flush();

  doc.querySelector<HTMLElement>('#connectorsDiscover')!.click();
  await flush();
  doc.querySelector<HTMLInputElement>('#connectorsTools input[value="gmail.get_profile"]')!.click();
  doc.querySelector<HTMLElement>('#connectorsSave')!.click();
  await flush();

  const statusText = doc.querySelector('#connectorsStatus')!.textContent ?? '';
  assert.match(statusText, /first@example\.test/);
  assert.match(statusText, /second@example\.test/);
  assert.ok(doc.querySelector('[data-reconnect="gmail:s1"]'));
  assert.ok(doc.querySelector('[data-disconnect="gmail:s2"]'));

  // Disconnect slot 2 keeps slot 1 intact
  doc.querySelector<HTMLElement>('[data-disconnect="gmail:s2"]')!.click();
  await flush();
  assert.equal(await service.call('p1', { provider: 'gmail:s1', tool: 'gmail.get_profile' }), 'first@example.test');
  await assert.rejects(service.call('p1', { provider: 'gmail:s2', tool: 'gmail.get_profile' }), /DENIED/);

  // Cloudflare multi-account selection pins account, re-renders newly probed REST tools, and preserves checked tools
  providerSelect.value = 'cloudflare';
  providerSelect.dispatchEvent(new win.Event('change'));
  await setImmediate();
  doc.querySelector<HTMLElement>('#connectorsDiscover')!.click();
  await flush();
  assert.equal(doc.querySelector('#connectorsTools input[value="cf.list_zones"]'), null, 'REST tools hidden before account pin');
  doc.querySelector<HTMLInputElement>('#connectorsTools input[value="whoami"]')!.click();
  assert.equal(doc.querySelector<HTMLButtonElement>('#connectorsSave')!.disabled, true, 'Save must remain disabled until CF account is pinned');
  const cfAccSelect = doc.querySelector<HTMLSelectElement>('#connectorsCfAccount')!;
  assert.ok(cfAccSelect);
  cfAccSelect.value = ACC_1;
  cfAccSelect.dispatchEvent(new win.Event('change'));
  await flush();
  assert.equal(doc.querySelector<HTMLButtonElement>('#connectorsSave')!.disabled, false);
  const whoamiAfterPin = doc.querySelector<HTMLInputElement>('#connectorsTools input[value="whoami"]');
  const zonesAfterPin = doc.querySelector<HTMLInputElement>('#connectorsTools input[value="cf.list_zones"]');
  assert.ok(whoamiAfterPin?.checked, 'previously checked tool remains checked after re-render');
  assert.ok(zonesAfterPin, 'probed REST tool checkbox appears after pinning Cloudflare account');
  zonesAfterPin.click();
  doc.querySelector<HTMLElement>('#connectorsSave')!.click();
  await flush();
  assert.match(doc.querySelector('#connectorsStatus')!.textContent ?? '', /CF Account One/);
  assert.equal(await service.call('p1', { provider: 'cloudflare:s1', tool: 'cf.list_zones' }), `CF Account One (${ACC_1.slice(0, 4)}…${ACC_1.slice(-4)})`);
});
