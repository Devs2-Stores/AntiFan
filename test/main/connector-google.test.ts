import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import Module from 'node:module';
import { test, type TestContext } from 'node:test';
import { callGoogle, discoverGoogle } from '../../src/main/connectors/google';

// jsdom ships no declarations. Only the document, isolated script and teardown are needed here.
const { JSDOM }: { JSDOM: new (html: string, options: { url: string; runScripts: string }) => {
  window: Window & typeof globalThis;
} } = require('jsdom');
const account = 'reader@example.test';
const id = 'aBCDef0123456789_-';
const drive = 'https://drive.google.com/drive/u/0/my-drive';
const row = (fileId: string, name: string) => `<tr role="row" data-id="${fileId}"><td role="gridcell">
  <div data-id="${fileId}" data-file-icon="icon"><strong class="DNoYtb">${name}</strong></div>
  <div class="kw6hUc">Other column</div></td></tr>`;
const csv = (value: string) => new Response(value, { headers: { 'Content-Type': 'text/csv; charset=utf-8' } });

// Replace only Electron's transport. The connector runs its own DOM probe, guards and CSV parser.
function fixture(t: TestContext) {
  const state = {
    label: 'Google Account: Reader (Reader@Example.test)', rows: '', redirect: false, hang: false, closed: 0,
    urls: [] as string[], requests: [] as Array<{ url: URL; init: RequestInit }>,
    respond: () => csv('"value"'),
  };
  const session = { fetch: async (url: string, init: RequestInit) => {
    state.requests.push({ url: new URL(url), init });
    return state.respond();
  } } as unknown as Electron.Session;
  class Contents extends EventEmitter {
    session = session;
    page?: Window & typeof globalThis;
    open?: () => { action: string };
    setWindowOpenHandler(handler: () => { action: string }) { this.open = handler; }
    getURL() { return this.page?.location.href; }
    async loadURL(url: string) {
      state.urls.push(url);
      if (state.hang) return Promise.withResolvers<void>().promise;
      if (state.redirect) {
        let prevented = false;
        this.emit('will-redirect', { url: 'https://accounts.google.com/ServiceLogin', isMainFrame: true,
          preventDefault: () => { prevented = true; } });
        if (!prevented) state.urls.push('external');
        throw new Error('navigation included a private URL');
      }
      this.page?.close();
      this.page = new JSDOM(`<header><div data-ogsr-up></div>
        <a href="https://accounts.google.com/SignOutOptions" aria-label="${state.label}"></a></header>
        <main role="main"><table>${state.rows}</table></main>`, { url, runScripts: 'outside-only' }).window;
      // The fixture DOM does not change while the probe waits for Drive to populate a view.
      Object.defineProperty(this.page, 'setTimeout', { value: queueMicrotask });
    }
    async executeJavaScriptInIsolatedWorld(world: number, scripts: Electron.WebSource[]) {
      assert.notEqual(world, 0);
      assert.equal(this.open?.().action, 'deny');
      return structuredClone(await this.page!.eval(scripts[0]!.code));
    }
  }
  class BrowserWindow {
    webContents = new Contents();
    constructor(opts: Electron.BrowserWindowConstructorOptions) {
      assert.equal(opts.show, false);
      assert.equal(opts.webPreferences?.session, session);
      assert.equal(opts.webPreferences?.sandbox, true);
      assert.equal(opts.webPreferences?.nodeIntegration, false);
      assert.equal(opts.webPreferences?.contextIsolation, true);
    }
    isDestroyed() { return false; }
    destroy() { this.webContents.page?.close(); state.closed++; }
  }
  const key = require.resolve('electron');
  const original = require.cache[key];
  const entry = new Module(key);
  entry.loaded = true;
  entry.exports = { BrowserWindow };
  require.cache[key] = entry;
  t.after(() => {
    if (original) require.cache[key] = original;
    else delete require.cache[key];
  });
  return { state, session };
}

test('Drive binds the signed-in header, not an earlier empty marker, and lists unique bounded file rows', async t => {
  const { state, session } = fixture(t);
  const discovered = await discoverGoogle(session);
  assert.equal(discovered.account, account);
  assert.deepEqual(discovered.tools.map(tool => [tool.name, tool.write]), [['drive.list', false], ['sheets.read', false]]);
  state.rows = row(id, 'A &amp; B') + row(id, 'duplicate') + row('other_0123456789', 'Second') + row('third_0123456789', 'Third');
  assert.deepEqual(await callGoogle(session, account, 'drive.list', { limit: 2 }), { files: [
    { id, name: 'A & B', link: `https://drive.google.com/open?id=${id}` },
    { id: 'other_0123456789', name: 'Second', link: 'https://drive.google.com/open?id=other_0123456789' },
  ] });
  assert.deepEqual(state.urls, [drive, drive]);
  assert.equal(state.closed, 2);
});

test('Drive refuses missing rows, ambiguous identity and sign-in redirects, without disclosing the navigation error', async t => {
  const { state, session } = fixture(t);
  state.rows = '<tr><td data-id="unrelated">not a file row</td></tr>';
  await assert.rejects(callGoogle(session, account, 'drive.list', {}), { message: 'GOOGLE_DRIVE_LIST_UNAVAILABLE' });
  state.label = 'Guest';
  await assert.rejects(discoverGoogle(session), { message: 'GOOGLE_SIGN_IN_REQUIRED' });
  state.label = 'Google Account: reader@example.test (other@example.test)';
  await assert.rejects(discoverGoogle(session), { message: 'GOOGLE_SIGN_IN_REQUIRED' });
  state.redirect = true;
  await assert.rejects(discoverGoogle(session), { message: 'GOOGLE_SIGN_IN_REQUIRED' });
  assert.ok(state.urls.every(url => url === drive));
  assert.equal(state.closed, 4);
});

test('a stalled Drive navigation reaches the deadline and destroys the hidden window', async t => {
  const { state, session } = fixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  state.hang = true;
  const pending = discoverGoogle(session);
  t.mock.timers.runAll();
  await assert.rejects(pending, { message: 'GOOGLE_TIMEOUT' });
  assert.equal(state.closed, 1);
});

test('Sheets binds slot zero, encodes the sheet name and preserves quoted newlines, blank cells and whitespace', async t => {
  const { state, session } = fixture(t);
  state.respond = () => csv('"a,""b""","line\ntwo"\r\n,\r\n"  c  ",""');
  const sheet = 'Báo cáo &gid=9';
  assert.deepEqual(await callGoogle(session, account, 'sheets.read', { id, range: 'c7:d9', sheet }), {
    id, range: 'C7:D9', sheet, values: [['a,"b"', 'line\ntwo'], ['', ''], ['  c  ', '']],
  });
  const { url, init } = state.requests[0]!;
  assert.equal(url.origin + url.pathname, `https://docs.google.com/spreadsheets/u/0/d/${id}/gviz/tq`);
  assert.equal(url.searchParams.get('sheet'), sheet);
  assert.equal(url.searchParams.get('range'), 'C7:D9');
  assert.equal(url.searchParams.has('authuser'), false, 'GViz redirects requests containing authuser');
  assert.equal(url.searchParams.get('headers'), '0');
  assert.equal(url.searchParams.get('tqx'), 'out:csv');
  assert.equal(url.searchParams.has('gid'), false);
  assert.equal(init.credentials, 'include');
  assert.equal(init.redirect, 'error');
  assert.equal(state.closed, 1);
});

test('Sheets never reads under a stale account or returns a result after slot zero changes during the read', async t => {
  const { state, session } = fixture(t);
  const read = () => callGoogle(session, account, 'sheets.read', { id, range: 'A1' });
  state.label = 'Other (other@example.test)';
  await assert.rejects(read(), { message: 'GOOGLE_ACCOUNT_CHANGED' });
  assert.equal(state.requests.length, 0);
  state.label = account;
  state.respond = () => { state.label = 'other@example.test'; return csv('"private"'); };
  await assert.rejects(read(), { message: 'GOOGLE_ACCOUNT_CHANGED' });
  assert.equal(state.requests[0]!.url.searchParams.has('sheet'), false);
  assert.equal(state.closed, 2);
});

test('Sheets rejects login HTML, invalid CSV, ignored range and oversized bodies instead of exposing their contents', async t => {
  const { state, session } = fixture(t);
  for (const respond of [() => new Response('<html>login</html>'), () => csv('<html>login</html>'), () => csv('"unfinished'),
    () => csv('"first","outside"'), () => csv('"first"\n"outside"'), () => csv('x'.repeat(256 * 1024)),
    () => { throw new Error('private response details'); }]) {
    state.respond = respond;
    await assert.rejects(callGoogle(session, account, 'sheets.read', { id, range: 'A1' }), { message: /^GOOGLE_[A-Z_]+$/ });
  }
  assert.equal(state.closed, 7);
});

test('rejects unknown tools, input URLs, unbounded or reversed ranges and oversized lists before opening Google', async t => {
  const { state, session } = fixture(t);
  for (const range of ['A:A', 'A1:B', 'B2:A1', 'A1:A100000', 'A0', 'Budget!A1', 'A1&gid=9']) {
    await assert.rejects(callGoogle(session, account, 'sheets.read', { id, range }), { message: 'GOOGLE_INVALID_ARGUMENT' });
  }
  for (const args of [{ id: '../private/1234', range: 'A1' }, { id, range: 'A1', sheet: '' }, { id, range: 'A1', gid: 4 }]) {
    await assert.rejects(callGoogle(session, account, 'sheets.read', args), { message: 'GOOGLE_INVALID_ARGUMENT' });
  }
  for (const limit of [0, -1, 1.5, 9999, '1']) {
    await assert.rejects(callGoogle(session, account, 'drive.list', { limit }), { message: 'GOOGLE_INVALID_ARGUMENT' });
  }
  await assert.rejects(callGoogle(session, account, 'drive.delete', { id }), { message: 'GOOGLE_TOOL_UNKNOWN' });
  assert.deepEqual(state.urls, []);
});
