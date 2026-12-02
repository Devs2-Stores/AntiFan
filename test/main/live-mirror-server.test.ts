import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as http from 'node:http';
import { EventEmitter } from 'node:events';
import { WebSocket } from 'ws';
import { LiveMirrorServer, type MirrorHost, type MirrorWebContents } from '../../src/main/live-mirror/live-mirror-server';
import { keyEventParams, normalizeTypedUrl, parseClientMessage } from '../../src/main/live-mirror/live-mirror-protocol';

class FakeDebugger extends EventEmitter {
  public readonly sent: Array<{ method: string; params?: Record<string, unknown> }> = [];
  public isAttached(): boolean { return true; }
  public async sendCommand(method: string, params?: Record<string, unknown>): Promise<unknown> {
    this.sent.push({ method, params });
    return {};
  }
}

function fakeWc(id: number): MirrorWebContents & { debugger: FakeDebugger } {
  return { id, isDestroyed: () => false, debugger: new FakeDebugger() };
}

function fakeHost(): MirrorHost & { cdpCalls: Array<{ wcId: number; method: string; params?: Record<string, unknown> }>; active: string; wcs: Map<string, ReturnType<typeof fakeWc>> } {
  const wcs = new Map([['t1', fakeWc(1)], ['t2', fakeWc(2)]]);
  const host = {
    key: 'project:demo',
    active: 't1',
    wcs,
    cdpCalls: [] as Array<{ wcId: number; method: string; params?: Record<string, unknown> }>,
    label: () => 'project:demo',
    listTabs: () => [
      { id: 't1', title: 'One', url: 'https://one.test/', isLoading: false, canGoBack: true, canGoForward: false },
      { id: 't2', title: 'Two', url: 'https://two.test/', isLoading: false, canGoBack: false, canGoForward: false },
    ],
    activeTabId: () => host.active,
    webContents: (tabId: string) => wcs.get(tabId) ?? null,
    inputScale: () => 2,
    activate: (tabId: string) => { host.active = tabId; return { ok: true }; },
    navigate: () => true,
    reload: () => true,
    goBack: () => true,
    goForward: () => true,
    closeTab: () => true,
    createTab: () => {},
    windowHidden: () => false,
    showWindow: () => {},
    cdp: async <T>(wc: MirrorWebContents, method: string, params?: Record<string, unknown>): Promise<T> => {
      host.cdpCalls.push({ wcId: wc.id, method, params });
      return {} as T;
    },
  };
  return host;
}

function get(port: number, pathName: string, headers: Record<string, string> = {}): Promise<http.IncomingMessage> {
  const { promise, resolve, reject } = Promise.withResolvers<http.IncomingMessage>();
  const req = http.get({ host: '127.0.0.1', port, path: pathName, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
    res.resume();
    resolve(res);
  });
  req.on('error', reject);
  return promise;
}

async function until(check: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function startServer(host: MirrorHost) {
  const writes: string[] = [];
  const server = new LiveMirrorServer({
    port: 0,
    hosts: () => [host],
    discoveryPath: 'unused-in-test.json',
    writeDiscovery: async (_p, content) => { writes.push(content); },
    tickMs: 20,
  });
  const port = await server.start();
  return { server, port, writes };
}

async function connectViewer(port: number, cookie: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { cookie, origin: `http://127.0.0.1:${port}` } });
  const messages: Array<Record<string, unknown>> = [];
  ws.on('message', (data) => messages.push(JSON.parse(data.toString())));
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  ws.once('open', () => resolve());
  ws.once('error', reject);
  await promise;
  return { ws, messages };
}

describe('live mirror server', () => {
  it('admits the viewer only through the token, and trades it for a cookie', async () => {
    const { server, port, writes } = await startServer(fakeHost());
    try {
      const record = JSON.parse(writes[0]!) as { url: string; token: string };
      assert.equal(record.url, `http://127.0.0.1:${port}/live?t=${record.token}`);

      assert.equal((await get(port, '/live')).statusCode, 401);
      assert.equal((await get(port, '/live?t=wrong')).statusCode, 401);
      assert.equal((await get(port, `/live?t=${record.token}`, { host: `evil.test:${port}` })).statusCode, 403);

      const exchange = await get(port, `/live?t=${record.token}`);
      assert.equal(exchange.statusCode, 302);
      assert.equal(exchange.headers.location, '/live');
      const cookie = String(exchange.headers['set-cookie']?.[0] ?? '').split(';')[0] ?? '';
      assert.match(String(exchange.headers['set-cookie']?.[0]), /HttpOnly; SameSite=Strict/);
      assert.equal((await get(port, '/live', { cookie })).statusCode, 200);

      const foreign = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { cookie, origin: 'https://evil.test' } });
      const refused = Promise.withResolvers<string>();
      foreign.once('error', (err) => refused.resolve(err.message));
      assert.match(await refused.promise, /401/);
    } finally {
      server.dispose();
    }
  });

  it('streams the active tab and maps viewer input onto its viewport', async () => {
    const host = fakeHost();
    const { server, port, writes } = await startServer(host);
    const token = (JSON.parse(writes[0]!) as { token: string }).token;
    const viewer = await connectViewer(port, `afm_live=${token}`);
    try {
      await until(() => host.cdpCalls.some((c) => c.method === 'Page.startScreencast' && c.wcId === 1), 'screencast start');
      await until(() => viewer.messages.some((m) => m.t === 'state'), 'state');
      const state = viewer.messages.find((m) => m.t === 'state')!;
      assert.equal(state.active, 't1');
      assert.equal(state.url, 'https://one.test/');
      assert.equal(state.back, true);

      const wc1 = host.wcs.get('t1')!;
      wc1.debugger.emit('message', {}, 'Page.screencastFrame', { data: 'QUJD', sessionId: 7, metadata: { deviceWidth: 1000, deviceHeight: 500 } });
      await until(() => viewer.messages.some((m) => m.t === 'frame'), 'frame');
      assert.deepEqual(viewer.messages.find((m) => m.t === 'frame'), { t: 'frame', w: 1000, h: 500, d: 'QUJD' });
      assert.deepEqual(wc1.debugger.sent.find((s) => s.method === 'Page.screencastFrameAck')?.params, { sessionId: 7 });

      viewer.ws.send(JSON.stringify({ t: 'm', e: 'down', x: 0.5, y: 0.25, b: 'left', c: 1, mod: 0, bs: 1 }));
      await until(() => host.cdpCalls.some((c) => c.method === 'Input.dispatchMouseEvent'), 'mouse');
      const mouse = host.cdpCalls.find((c) => c.method === 'Input.dispatchMouseEvent')!.params!;
      // 0.5 x 1000 CSS px, then the tab's input scale of 2.
      assert.equal(mouse.x, 1000);
      assert.equal(mouse.y, 250);
      assert.equal(mouse.type, 'mousePressed');
      assert.equal(mouse.button, 'left');

      // Picking another tab activates it and the stream follows to its webContents.
      viewer.ws.send(JSON.stringify({ t: 'tab', id: 't2' }));
      await until(() => host.cdpCalls.some((c) => c.method === 'Page.startScreencast' && c.wcId === 2), 'stream follows tab');
      assert.ok(wc1.debugger.sent.some((s) => s.method === 'Page.stopScreencast'));
      assert.equal(wc1.debugger.listenerCount('message'), 0);
    } finally {
      viewer.ws.close();
      server.dispose();
    }
  });
});

describe('live mirror protocol', () => {
  it('types printable keys and Enter, but sends shortcuts as raw presses', () => {
    const down = (key: string, mod = 0) => keyEventParams({ t: 'k', e: 'down', key, code: '', kc: 0, mod, loc: 0, rep: false });
    assert.equal(down('ệ').type, 'keyDown');
    assert.equal(down('ệ').text, 'ệ');
    assert.equal(down('Enter').text, '\r');
    assert.equal(down('a', 2).type, 'rawKeyDown');
    assert.equal(down('a', 2).text, undefined);
    assert.equal(down('@', 3).text, '@'); // AltGr = Ctrl+Alt still types
    assert.equal(down('Backspace').type, 'rawKeyDown');
  });

  it('drops malformed viewer messages and clamps pointer coordinates', () => {
    assert.equal(parseClientMessage('not json'), null);
    assert.equal(parseClientMessage(JSON.stringify({ t: 'm', e: 'teleport', x: 0, y: 0 })), null);
    assert.equal(parseClientMessage(JSON.stringify({ t: 'nav', url: '   ' })), null);
    const m = parseClientMessage(JSON.stringify({ t: 'm', e: 'move', x: 4, y: -1 }));
    assert.deepEqual(m && m.t === 'm' ? [m.x, m.y] : null, [1, 0]);
  });

  it('turns address-bar input into a navigable URL', () => {
    assert.equal(normalizeTypedUrl('localhost:5173/inbox'), 'http://localhost:5173/inbox');
    assert.equal(normalizeTypedUrl('haravan.com'), 'https://haravan.com');
    assert.equal(normalizeTypedUrl('https://x.test/a'), 'https://x.test/a');
    assert.equal(normalizeTypedUrl('áo thun nam'), 'https://www.google.com/search?q=%C3%A1o%20thun%20nam');
  });
});
