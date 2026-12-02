import * as fs from 'node:fs';
import * as http from 'node:http';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, WebSocket } from 'ws';
import {
  type FrameSize,
  type MirrorClientMessage,
  isAllowedHostHeader,
  isAllowedOrigin,
  keyEventParams,
  mouseEventParams,
  normalizeTypedUrl,
  parseClientMessage,
  readCookie,
  tokensEqual,
  wheelEventParams,
} from './live-mirror-protocol';
import { renderLiveMirrorHtml } from './live-mirror-page';

/**
 * Live mirror of AntiFan browser tabs for another app's browser tab (Orca).
 *
 * A loopback HTTP server serves one viewer page; its WebSocket streams the CDP screencast of
 * the active tab of one AntiFan window and forwards the viewer's mouse, wheel and keys back
 * as CDP `Input.*` commands. The mirror follows the window's active tab: picking another tab
 * in the viewer activates it in AntiFan (user plane), because a background tab is detached
 * from the window and paints no frames.
 *
 * Auth: loopback socket, Host header, same-origin WebSocket, and a random token. The token
 * reaches the viewer once in `/live?t=…`, is moved into an HttpOnly SameSite=Strict cookie,
 * and the URL is redirected clean. The discovery file (`live-mirror.json` in the config dir,
 * owner-only DACL) carries the URL with the token for the Orca plugin.
 */

/** The debugger surface the mirror uses; Electron's `WebContents` satisfies it. */
export interface MirrorWebContents {
  readonly id: number;
  isDestroyed(): boolean;
  readonly debugger: NodeJS.EventEmitter & {
    isAttached(): boolean;
    sendCommand(method: string, commandParams?: Record<string, unknown>, sessionId?: string): Promise<unknown>;
  };
}

export interface MirrorTabRow {
  id: string;
  title: string;
  url: string;
  favicon?: string;
  isLoading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
}

/** One AntiFan window, as the mirror sees it (adapted from `NativeTabHost`). */
export interface MirrorHost {
  key: string;
  label(): string;
  listTabs(): MirrorTabRow[];
  activeTabId(): string;
  webContents(tabId: string): MirrorWebContents | null;
  inputScale(wc: MirrorWebContents): number;
  activate(tabId: string): { ok: boolean; reason?: string };
  navigate(tabId: string, url: string): boolean;
  reload(tabId: string): boolean;
  goBack(tabId: string): boolean;
  goForward(tabId: string): boolean;
  closeTab(tabId: string): boolean;
  createTab(url: string): void;
  windowHidden(tabId: string): boolean;
  showWindow(tabId: string): void;
  /** Queued CDP command through the host's debugger owner (attaches lazily). */
  cdp<T = unknown>(wc: MirrorWebContents, method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<T>;
}

export interface LiveMirrorServerOptions {
  port: number;
  hosts: () => MirrorHost[];
  /** Where to publish `{port, url, token}` for the Orca plugin; omitted = not published. */
  discoveryPath?: string;
  writeDiscovery?: (filePath: string, content: string) => Promise<void>;
  log?: (message: string) => void;
  /** State poll period while a viewer is connected. */
  tickMs?: number;
}

const COOKIE = 'afm_live';
const MAX_FRAME_EDGE = 2560;
const BACKPRESSURE_BYTES = 4 * 1024 * 1024;
const TOKEN_RE = /^[0-9a-f]{64}$/;

interface Viewer {
  ws: WebSocket;
  w: number;
  h: number;
  dpr: number;
}

interface Stream {
  host: MirrorHost;
  tabId: string;
  wc: MirrorWebContents;
  maxWidth: number;
  maxHeight: number;
  onMessage: (event: unknown, method: string, params: ScreencastFrameParams, sessionId?: string) => void;
  onDetach: () => void;
  detached: boolean;
}

/** `Page.screencastFrame` event params (only read for that method). */
interface ScreencastFrameParams {
  data: string;
  sessionId: number;
  metadata?: { deviceWidth?: number; deviceHeight?: number };
}

export class LiveMirrorServer {
  private readonly opts: LiveMirrorServerOptions;
  private server: http.Server | null = null;
  private wss: WebSocketServer | null = null;
  private token = '';
  private boundPort = 0;
  private readonly viewers = new Set<Viewer>();
  private hostKey: string | null = null;
  private stream: Stream | null = null;
  private starting = false;
  private frame: FrameSize | null = null;
  private lastFrameMessage: string | null = null;
  private lastStateMessage = '';
  private notice = '';
  private timer: NodeJS.Timeout | null = null;
  private disposed = false;

  constructor(opts: LiveMirrorServerOptions) {
    this.opts = opts;
  }

  public get port(): number {
    return this.boundPort;
  }

  /** Viewer URL carrying the token; the page trades it for a cookie on first load. */
  public get url(): string {
    return `http://127.0.0.1:${this.boundPort}/live?t=${this.token}`;
  }

  public async start(): Promise<number> {
    this.token = this.reuseToken() ?? randomBytes(32).toString('hex');
    const server = http.createServer((req, res) => this.handleHttp(req, res));
    const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
    server.on('upgrade', (req, socket, head) => {
      if (!this.authorizeUpgrade(req)) {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => this.onViewer(ws));
    });
    const listening = Promise.withResolvers<void>();
    server.once('error', listening.reject);
    server.listen(this.opts.port, '127.0.0.1', () => {
      server.off('error', listening.reject);
      listening.resolve();
    });
    await listening.promise;
    this.server = server;
    this.wss = wss;
    this.boundPort = (server.address() as AddressInfo).port;
    if (this.opts.discoveryPath && this.opts.writeDiscovery) {
      const record = { port: this.boundPort, host: '127.0.0.1', pid: process.pid, url: this.url, token: this.token, updatedAt: Date.now() };
      await this.opts.writeDiscovery(this.opts.discoveryPath, JSON.stringify(record, null, 2));
    }
    return this.boundPort;
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopTicking();
    this.stopStream();
    for (const viewer of this.viewers) viewer.ws.terminate();
    this.viewers.clear();
    this.wss?.close();
    this.server?.close();
    if (this.opts.discoveryPath) {
      try { fs.unlinkSync(this.opts.discoveryPath); } catch {}
    }
  }

  /** A restarted AntiFan keeps the token, so an Orca tab left open reconnects by itself. */
  private reuseToken(): string | null {
    if (!this.opts.discoveryPath) return null;
    try {
      const prior = JSON.parse(fs.readFileSync(this.opts.discoveryPath, 'utf8')) as { token?: unknown };
      return typeof prior.token === 'string' && TOKEN_RE.test(prior.token) ? prior.token : null;
    } catch {
      return null;
    }
  }

  // ─── HTTP ───

  private handleHttp(req: http.IncomingMessage, res: http.ServerResponse): void {
    if (!isAllowedHostHeader(req.headers.host, this.boundPort)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden host');
      return;
    }
    const url = new URL(req.url || '/', `http://127.0.0.1:${this.boundPort}`);
    if (req.method !== 'GET' || (url.pathname !== '/live' && url.pathname !== '/')) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    const queryToken = url.searchParams.get('t');
    if (queryToken !== null) {
      if (!tokensEqual(queryToken, this.token)) {
        this.unauthorized(res);
        return;
      }
      res.writeHead(302, {
        Location: '/live',
        'Set-Cookie': `${COOKIE}=${this.token}; HttpOnly; SameSite=Strict; Path=/`,
        'Cache-Control': 'no-store',
      });
      res.end();
      return;
    }
    if (!tokensEqual(readCookie(req.headers.cookie, COOKIE), this.token)) {
      this.unauthorized(res);
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': "default-src 'self'; img-src 'self' data: https: http:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'",
      'Referrer-Policy': 'no-referrer',
    });
    res.end(renderLiveMirrorHtml());
  }

  private unauthorized(res: http.ServerResponse): void {
    res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end('<!doctype html><meta charset="utf-8"><body style="background:#111;color:#ddd;font:14px system-ui;padding:24px">'
      + 'Phiên xem AntiFan đã hết hạn. Mở lại bằng lệnh <b>Mở AntiFan thành tab</b> trong Orca.</body>');
  }

  private authorizeUpgrade(req: http.IncomingMessage): boolean {
    const url = new URL(req.url || '/', `http://127.0.0.1:${this.boundPort}`);
    return url.pathname === '/ws'
      && isAllowedHostHeader(req.headers.host, this.boundPort)
      && isAllowedOrigin(req.headers.origin, this.boundPort)
      && tokensEqual(readCookie(req.headers.cookie, COOKIE), this.token);
  }

  // ─── Viewers ───

  private onViewer(ws: WebSocket): void {
    const viewer: Viewer = { ws, w: 1280, h: 800, dpr: 1 };
    this.viewers.add(viewer);
    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      const msg = parseClientMessage(data.toString());
      if (msg) this.handleMessage(viewer, msg).catch((err) => this.fail(err));
    });
    ws.on('close', () => {
      this.viewers.delete(viewer);
      if (this.viewers.size === 0) {
        this.stopTicking();
        this.stopStream();
        this.lastStateMessage = '';
      }
    });
    ws.on('error', () => {});
    this.lastStateMessage = '';
    if (this.lastFrameMessage) ws.send(this.lastFrameMessage);
    this.startTicking();
    void this.tick();
  }

  private send(message: string, skipWhenBusy = false): void {
    for (const viewer of this.viewers) {
      if (viewer.ws.readyState !== WebSocket.OPEN) continue;
      if (skipWhenBusy && viewer.ws.bufferedAmount > BACKPRESSURE_BYTES) continue;
      viewer.ws.send(message);
    }
  }

  private fail(err: unknown): void {
    this.notice = err instanceof Error ? err.message : String(err);
    this.opts.log?.(`[live-mirror] ${this.notice}`);
    this.lastStateMessage = '';
    void this.tick();
  }

  private startTicking(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), this.opts.tickMs ?? 400);
    this.timer.unref?.();
  }

  private stopTicking(): void {
    clearInterval(this.timer ?? undefined);
    this.timer = null;
  }

  private currentHost(): MirrorHost | null {
    const hosts = this.opts.hosts();
    return hosts.find((h) => h.key === this.hostKey) ?? hosts[0] ?? null;
  }

  /** Wanted frame size: the largest viewer, in device pixels, capped. */
  private wantedSize(): { maxWidth: number; maxHeight: number } {
    let maxWidth = 0;
    let maxHeight = 0;
    for (const v of this.viewers) {
      maxWidth = Math.max(maxWidth, Math.round(v.w * v.dpr));
      maxHeight = Math.max(maxHeight, Math.round(v.h * v.dpr));
    }
    return { maxWidth: Math.min(maxWidth || 1280, MAX_FRAME_EDGE), maxHeight: Math.min(maxHeight || 800, MAX_FRAME_EDGE) };
  }

  /** Reconcile the stream with the window's active tab, then publish state if it changed. */
  private async tick(): Promise<void> {
    if (this.disposed || this.viewers.size === 0) return;
    const hosts = this.opts.hosts();
    const host = this.currentHost();
    const tabId = host?.activeTabId() || '';
    const wc = host && tabId ? host.webContents(tabId) : null;
    const hidden = host && tabId ? host.windowHidden(tabId) : false;
    const size = this.wantedSize();
    const s = this.stream;
    if (s && (s.host !== host || s.tabId !== tabId || s.wc !== wc || s.detached || s.wc.isDestroyed()
      || s.maxWidth !== size.maxWidth || s.maxHeight !== size.maxHeight)) {
      this.stopStream();
    }
    if (!this.stream && !this.starting && host && wc && !wc.isDestroyed()) {
      await this.startStream(host, tabId, wc, size);
    }

    const tabs = host ? host.listTabs() : [];
    const active = tabs.find((t) => t.id === tabId);
    const state = JSON.stringify({
      t: 'state',
      hosts: hosts.map((h) => ({ key: h.key, label: h.label() })),
      host: host?.key ?? null,
      tabs: tabs.map((t) => ({ id: t.id, title: t.title, url: t.url, favicon: t.favicon, loading: t.isLoading })),
      active: tabId || null,
      url: active?.url ?? '',
      back: active?.canGoBack ?? false,
      fwd: active?.canGoForward ?? false,
      hidden,
      notice: this.notice,
    });
    if (state !== this.lastStateMessage) {
      this.lastStateMessage = state;
      this.send(state);
    }
  }

  private async startStream(host: MirrorHost, tabId: string, wc: MirrorWebContents, size: { maxWidth: number; maxHeight: number }): Promise<void> {
    this.starting = true;
    const stream: Stream = {
      host,
      tabId,
      wc,
      ...size,
      detached: false,
      onMessage: (_event, method, params, sessionId) => {
        if (method !== 'Page.screencastFrame' || sessionId || this.stream !== stream) return;
        wc.debugger.sendCommand('Page.screencastFrameAck', { sessionId: params.sessionId }).catch(() => {});
        const w = params.metadata?.deviceWidth ?? 0;
        const h = params.metadata?.deviceHeight ?? 0;
        if (w > 0 && h > 0) this.frame = { w, h };
        this.lastFrameMessage = `{"t":"frame","w":${this.frame?.w ?? 0},"h":${this.frame?.h ?? 0},"d":"${params.data}"}`;
        this.send(this.lastFrameMessage, true);
      },
      onDetach: () => {
        stream.detached = true;
      },
    };
    wc.debugger.on('message', stream.onMessage);
    wc.debugger.on('detach', stream.onDetach);
    this.stream = stream;
    try {
      await host.cdp(wc, 'Page.enable', {}, 4_000);
      await host.cdp(wc, 'Page.startScreencast', { format: 'jpeg', quality: 70, everyNthFrame: 1, ...size }, 4_000);
      this.notice = '';
    } catch (err) {
      if (this.stream === stream) this.stopStream();
      this.notice = `Không phát được hình tab: ${err instanceof Error ? err.message : String(err)}`;
    } finally {
      this.starting = false;
    }
  }

  private stopStream(): void {
    const s = this.stream;
    if (!s) return;
    this.stream = null;
    s.wc.debugger.removeListener('message', s.onMessage);
    s.wc.debugger.removeListener('detach', s.onDetach);
    if (!s.wc.isDestroyed() && s.wc.debugger.isAttached()) {
      s.wc.debugger.sendCommand('Page.stopScreencast').catch(() => {});
    }
  }

  // ─── Viewer commands ───

  private async handleMessage(viewer: Viewer, msg: MirrorClientMessage): Promise<void> {
    if (msg.t === 'viewport') {
      viewer.w = msg.w;
      viewer.h = msg.h;
      viewer.dpr = msg.dpr;
      return;
    }
    if (msg.t === 'host') {
      this.hostKey = msg.key;
      this.lastFrameMessage = null;
      return void this.tick();
    }
    const host = this.currentHost();
    if (!host) return;
    const tabId = host.activeTabId();
    switch (msg.t) {
      case 'tab': {
        const res = host.activate(msg.id);
        this.notice = res.ok ? '' : `AntiFan chưa chuyển tab (${res.reason ?? 'bị từ chối'}), thử lại sau giây lát.`;
        return void this.tick();
      }
      case 'close':
        host.closeTab(msg.id);
        return void this.tick();
      case 'newtab':
        host.createTab(normalizeTypedUrl(msg.url));
        return void this.tick();
      case 'show':
        if (tabId) host.showWindow(tabId);
        return void this.tick();
      case 'nav':
        if (tabId) host.navigate(tabId, normalizeTypedUrl(msg.url));
        return;
      case 'back':
        if (tabId) host.goBack(tabId);
        return;
      case 'fwd':
        if (tabId) host.goForward(tabId);
        return;
      case 'reload':
        if (tabId) host.reload(tabId);
        return;
      default:
        break;
    }

    const s = this.stream;
    if (!s || s.wc.isDestroyed()) return;
    if (msg.t === 'text') {
      await host.cdp(s.wc, 'Input.insertText', { text: msg.s });
      return;
    }
    if (msg.t === 'k') {
      await host.cdp(s.wc, 'Input.dispatchKeyEvent', keyEventParams(msg));
      return;
    }
    const frame = this.frame;
    if (!frame) return;
    if (msg.t === 'w') {
      await host.cdp(s.wc, 'Input.dispatchMouseEvent', wheelEventParams(msg, frame, host.inputScale(s.wc)));
      return;
    }
    if (msg.e === 'down') {
      // Focus emulation, never wc.focus(): the page must accept typing while the AntiFan
      // window stays behind Orca, without stealing the user's window focus.
      await host.cdp(s.wc, 'Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
    }
    await host.cdp(s.wc, 'Input.dispatchMouseEvent', mouseEventParams(msg, frame, host.inputScale(s.wc)));
  }
}
