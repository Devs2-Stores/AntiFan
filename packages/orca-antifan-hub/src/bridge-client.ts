import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { WebSocket } from 'ws';
import type { BridgeHealth, BridgeStatusSummary, BridgeTabInfo } from './protocol';

export interface BridgeDiscoveryCandidate {
  file: string;
  host: string;
  port: number;
  pid: number | null;
  pidAlive: boolean | null;
  health: BridgeHealth;
  startedAt: number;
  isDev: boolean;
  /** Internal direct token when a bridge file provides one (never exposed in status or logs). */
  hasToken: boolean;
}

interface InternalBridgeCandidate extends BridgeDiscoveryCandidate {
  token: string;
}

export interface BridgeDiscoveryOptions {
  pidAliveCheck?: (pid: number) => boolean | null;
}

interface PairingSession {
  attachmentId: string;
  secret: string;
  authorityRevision: string;
  boundTabId: string | null;
}

const LOOPBACK_HOSTS = new Set([
  '127.0.0.1',
  'localhost',
  '::1',
  '[::1]',
  '::ffff:127.0.0.1',
]);

const TERMINAL_PAIRING_ERROR_CODES = new Set([
  'PAIRING_GRANT_UNKNOWN',
  'PAIRING_GRANT_CEILING_EXCEEDED',
  'PAIRING_CLIENT_CLASS_MISMATCH',
  'PAIRING_CLIENT_ID_MISMATCH',
  'PAIRING_CODE_REVOKED',
  'INVALID_PAIRING_REQUEST',
  'INVALID_CLIENT_CLASS',
  'LAN_ACCESS_FORBIDDEN',
  'SECRETS_IN_URL_FORBIDDEN',
  'PAYLOAD_TOO_LARGE',
  'FORBIDDEN',
]);

export function redactBridgeSecrets(input: string): string {
  if (!input) return '';
  return input
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]')
    .replace(/([?&](?:token|secret|code|attachmentSecret)=)[^&\s]+/gi, '$1[REDACTED]')
    .replace(/("(?:token|secret|attachmentSecret|code)"\s*:\s*")[^"]*(")/gi, '$1[REDACTED]$2');
}

export function isPidAlive(pid: unknown): boolean | null {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) {
    return null;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    return code === 'EPERM' ? true : false;
  }
}

function normalizeHost(rawHost: unknown): string | null {
  if (typeof rawHost !== 'string' || !rawHost.trim()) return '127.0.0.1';
  const trimmed = rawHost.trim().toLowerCase();
  if (!LOOPBACK_HOSTS.has(trimmed)) return null;
  return trimmed === '[::1]' ? '::1' : trimmed;
}

function normalizeHealth(rawHealth: unknown): BridgeHealth {
  if (rawHealth === 'listening' || rawHealth === 'degraded' || rawHealth === 'down') {
    return rawHealth;
  }
  return 'unknown';
}

function livenessRank(pidAlive: boolean | null): number {
  if (pidAlive === true) return 2;
  if (pidAlive === null) return 1;
  return 0;
}

function healthRank(health: BridgeHealth): number {
  switch (health) {
    case 'listening':
      return 3;
    case 'degraded':
      return 2;
    case 'unknown':
      return 1;
    case 'down':
      return 0;
  }
}

function compareBridgeCandidates(a: InternalBridgeCandidate, b: InternalBridgeCandidate): number {
  const liveDiff = livenessRank(b.pidAlive) - livenessRank(a.pidAlive);
  if (liveDiff !== 0) return liveDiff;

  const aNotDown = a.health !== 'down' ? 1 : 0;
  const bNotDown = b.health !== 'down' ? 1 : 0;
  if (bNotDown !== aNotDown) return bNotDown - aNotDown;

  const hDiff = healthRank(b.health) - healthRank(a.health);
  if (hDiff !== 0) return hDiff;

  const startedDiff = b.startedAt - a.startedAt;
  if (startedDiff !== 0) return startedDiff;

  return (b.isDev ? 1 : 0) - (a.isDev ? 1 : 0);
}

function readInternalBridgeCandidates(
  dataRoot: string,
  options?: BridgeDiscoveryOptions,
): InternalBridgeCandidate[] {
  if (!dataRoot || typeof dataRoot !== 'string' || !dataRoot.trim()) {
    return [];
  }

  const configDir = path.join(dataRoot.trim(), 'config');
  const fileNames = ['bridge-dev.json', 'bridge.json'];
  const checkPid = options?.pidAliveCheck ?? isPidAlive;
  const candidates: InternalBridgeCandidate[] = [];

  for (const name of fileNames) {
    const filePath = path.join(configDir, name);
    let rawText: string;
    let statMtime = 0;
    try {
      const stat = fs.statSync(filePath);
      if (!stat.isFile() || stat.size === 0 || stat.size > 65_536) continue;
      statMtime = stat.mtimeMs || 0;
      rawText = fs.readFileSync(filePath, 'utf8');
    } catch {
      continue;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    const rec = parsed as Record<string, unknown>;

    const port = typeof rec.port === 'number' && Number.isInteger(rec.port) ? rec.port : -1;
    if (port <= 0 || port > 65_535) continue;

    const host = normalizeHost(rec.host);
    if (!host) continue;

    const pid = typeof rec.pid === 'number' && Number.isInteger(rec.pid) && rec.pid > 0 ? rec.pid : null;
    const pidAlive = pid !== null ? checkPid(pid) : null;
    const health = normalizeHealth(rec.health);
    const startedAt =
      typeof rec.startedAt === 'number' && Number.isFinite(rec.startedAt)
        ? rec.startedAt
        : statMtime;
    const isDev = typeof rec.isDev === 'boolean' ? rec.isDev : name === 'bridge-dev.json';
    const token = typeof rec.token === 'string' && rec.token.trim() ? rec.token.trim() : '';

    candidates.push({
      file: filePath,
      host,
      port,
      pid,
      pidAlive,
      health,
      startedAt,
      isDev,
      hasToken: token.length > 0,
      token,
    });
  }

  candidates.sort(compareBridgeCandidates);
  return candidates;
}

export function discoverBridgeCandidates(
  dataRoot: string,
  options?: BridgeDiscoveryOptions,
): BridgeDiscoveryCandidate[] {
  return readInternalBridgeCandidates(dataRoot, options).map(
    ({ token: _redacted, ...publicCandidate }) => {
      void _redacted;
      return publicCandidate;
    },
  );
}

export function pickLiveBridgeCandidate(
  dataRoot: string,
  options?: BridgeDiscoveryOptions,
): BridgeDiscoveryCandidate | null {
  const candidates = discoverBridgeCandidates(dataRoot, options);
  const live = candidates.find((c) => c.pidAlive === true && c.health !== 'down');
  return live ?? null;
}

export function isBridgeAlive(dataRoot: string, options?: BridgeDiscoveryOptions): boolean {
  return pickLiveBridgeCandidate(dataRoot, options) !== null;
}

export function validateWebHubUrl(rawUrl: string): { ok: true; url: string } | { ok: false; error: string } {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!trimmed) {
    return { ok: false, error: 'URL không được để trống.' };
  }

  let normalized = trimmed;
  const hostPortPattern = /^(?:localhost|127\.0\.0\.1|\[::1\]|[^\s/:]+\.[^\s/:]+):\d+(?:[/?#]|$)/i;
  if (hostPortPattern.test(normalized) || !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(normalized)) {
    if (/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:[/?#]|$)/i.test(normalized)) {
      normalized = `http://${normalized}`;
    } else if (/^[^\s/]+\.[^\s/]+/.test(normalized)) {
      normalized = `https://${normalized}`;
    } else {
      return { ok: false, error: `URL '${trimmed}' không hợp lệ.` };
    }
  }

  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    return { ok: false, error: `URL '${trimmed}' không đúng định dạng.` };
  }

  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    return { ok: true, url: parsed.toString() };
  }
  if (parsed.protocol === 'about:' && parsed.href === 'about:blank') {
    return { ok: true, url: 'about:blank' };
  }
  return {
    ok: false,
    error: `Chỉ hỗ trợ URL http://, https:// hoặc about:blank (không chấp nhận ${parsed.protocol}).`,
  };
}

export class BridgeRpcError extends Error {
  readonly code: string;
  readonly status?: number;
  readonly authorityRevision?: string;

  constructor(code: string, message: string, options?: { status?: number; authorityRevision?: string }) {
    super(redactBridgeSecrets(message));
    this.name = 'BridgeRpcError';
    this.code = code;
    this.status = options?.status;
    this.authorityRevision = options?.authorityRevision;
  }
}

function httpJsonRequest(
  host: string,
  port: number,
  method: 'GET' | 'POST',
  requestPath: string,
  options?: {
    body?: Record<string, unknown>;
    headers?: Record<string, string>;
    timeoutMs?: number;
  },
): Promise<Record<string, unknown>> {
  const timeoutMs = options?.timeoutMs ?? 6000;
  const serialized = options?.body !== undefined ? JSON.stringify(options.body) : '';
  const headers: Record<string, string> = {
    ...(options?.headers ?? {}),
  };
  if (method === 'POST') {
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = String(Buffer.byteLength(serialized, 'utf8'));
  }

  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: host,
        port,
        path: requestPath,
        method,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer | string) => {
          chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let parsed: Record<string, unknown> = {};
          try {
            const raw = text.trim() ? JSON.parse(text) : {};
            if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
              parsed = raw as Record<string, unknown>;
            }
          } catch {
            reject(
              new BridgeRpcError(
                'INVALID_JSON_RESPONSE',
                `Bridge trả về JSON không hợp lệ (HTTP ${res.statusCode ?? 0})`,
                { status: res.statusCode },
              ),
            );
            return;
          }
          const status = res.statusCode ?? 0;
          if (status >= 200 && status < 300) {
            resolve(parsed);
            return;
          }
          const code = typeof parsed.error === 'string' && parsed.error.trim()
            ? parsed.error.trim()
            : `HTTP_${status}`;
          const message =
            typeof parsed.message === 'string' && parsed.message.trim()
              ? parsed.message.trim()
              : typeof parsed.error === 'string' && parsed.error.trim()
                ? parsed.error.trim()
                : `HTTP ${status}`;
          reject(new BridgeRpcError(code, message, { status }));
        });
      },
    );

    req.setTimeout(timeoutMs, () => {
      req.destroy(new BridgeRpcError('BRIDGE_TIMEOUT', `Hết thời gian chờ HTTP ${method} ${requestPath}`));
    });
    req.on('error', (err) => {
      if (err instanceof BridgeRpcError) {
        reject(err);
        return;
      }
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'EHOSTUNREACH') {
        reject(new BridgeRpcError('BRIDGE_UNREACHABLE', err.message));
      } else {
        reject(new BridgeRpcError('BRIDGE_HTTP_ERROR', err.message));
      }
    });

    if (method === 'POST') {
      req.write(serialized);
    }
    req.end();
  });
}

function buildWsUrl(host: string, port: number): string {
  const formattedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `ws://${formattedHost}:${port}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeTabRow(raw: unknown): BridgeTabInfo | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const id = typeof rec.id === 'string' ? rec.id : typeof rec.tabId === 'string' ? rec.tabId : '';
  if (!id.trim()) return null;
  return {
    id: id.trim(),
    title: typeof rec.title === 'string' && rec.title.trim() ? rec.title.trim() : '(Chưa có tiêu đề)',
    url: typeof rec.url === 'string' ? rec.url : 'about:blank',
    active: Boolean(rec.active || rec.isBoundTab),
    ...(typeof rec.ephemeral === 'boolean' ? { ephemeral: rec.ephemeral } : {}),
    ...(typeof rec.projectId === 'string' || rec.projectId === null ? { projectId: rec.projectId } : {}),
    ...(typeof rec.cookieJar === 'string' || rec.cookieJar === null ? { cookieJar: rec.cookieJar } : {}),
    ...(typeof rec.muted === 'boolean' ? { muted: rec.muted } : {}),
  };
}

export interface BridgeClientOptions {
  dataRoot?: string;
  cwd?: string;
  timeoutMs?: number;
  pidAliveCheck?: (pid: number) => boolean | null;
}

export class BridgeClient {
  private dataRoot: string;
  private cwd: string | undefined;
  private readonly timeoutMs: number;
  private readonly pidAliveCheck?: (pid: number) => boolean | null;

  private ws: WebSocket | null = null;
  private activeCandidate: InternalBridgeCandidate | null = null;
  private pairingSession: PairingSession | null = null;
  private connectInFlight: Promise<void> | null = null;
  private connectionEpoch = 0;
  private disposed = false;
  private readonly pendingRpcs = new Map<string, (err: Error) => void>();
  private readonly connectingWs = new Set<WebSocket>();

  constructor(options?: BridgeClientOptions) {
    this.dataRoot = options?.dataRoot?.trim() || 'E:/Work/.antifan-data';
    this.cwd = options?.cwd?.trim() || undefined;
    this.timeoutMs = options?.timeoutMs ?? 8000;
    this.pidAliveCheck = options?.pidAliveCheck;
  }

  public setDataRoot(dataRoot: string): void {
    const trimmed = dataRoot.trim();
    if (trimmed && trimmed !== this.dataRoot) {
      this.dataRoot = trimmed;
      this.resetConnection();
    }
  }

  public setCwd(cwd: string | null | undefined): void {
    const next = cwd?.trim() || undefined;
    if (next !== this.cwd) {
      this.cwd = next;
    }
  }

  public getDataRoot(): string {
    return this.dataRoot;
  }

  public isAlive(): boolean {
    return isBridgeAlive(this.dataRoot, { pidAliveCheck: this.pidAliveCheck });
  }

  public readOfflineSummary(): BridgeStatusSummary {
    const candidates = readInternalBridgeCandidates(this.dataRoot, {
      pidAliveCheck: this.pidAliveCheck,
    });
    const bestLive = candidates.find((c) => c.pidAlive === true && c.health !== 'down');
    const selected = bestLive ?? candidates[0] ?? null;

    if (!selected || !bestLive) {
      return {
        alive: false,
        health: selected?.health ?? 'down',
        port: selected?.port ?? null,
        host: selected?.host ?? null,
        pid: selected?.pid ?? null,
        isDev: selected?.isDev ?? false,
        activeTabId: null,
        tabCount: 0,
        inspecting: false,
        mode: 'offline',
        error: null,
      };
    }

    return {
      alive: true,
      health: bestLive.health,
      port: bestLive.port,
      host: bestLive.host,
      pid: bestLive.pid,
      isDev: bestLive.isDev,
      activeTabId: this.pairingSession?.boundTabId ?? null,
      tabCount: 0,
      inspecting: false,
      mode: bestLive.token ? 'direct-token' : 'pairing',
      error: null,
    };
  }

  private closeSocketSafely(sock: WebSocket): void {
    const noopError = () => {};
    try {
      // Attach an error sink before closing so CONNECTING/late close errors never crash the worker.
      sock.on('error', noopError);
      if (sock.readyState === WebSocket.OPEN || sock.readyState === WebSocket.CONNECTING) {
        sock.once('close', () => {
          try {
            sock.removeAllListeners();
            sock.on('error', noopError);
          } catch {
            // Ignore cleanup errors after close.
          }
        });
        sock.close();
      } else {
        sock.removeAllListeners();
        sock.on('error', noopError);
      }
    } catch {
      // Ignore close errors during reset.
    }
  }

  public resetConnection(): void {
    this.connectionEpoch += 1;
    const sock = this.ws;
    this.ws = null;
    this.activeCandidate = null;
    this.pairingSession = null;

    const pending = [...this.pendingRpcs.values()];
    this.pendingRpcs.clear();
    for (const rejectRpc of pending) {
      rejectRpc(new BridgeRpcError('WS_CLOSED', 'WS_CLOSED: connection reset'));
    }

    if (sock) {
      this.closeSocketSafely(sock);
    }
    for (const connecting of this.connectingWs) {
      if (connecting !== sock) {
        this.closeSocketSafely(connecting);
      }
    }
    this.connectingWs.clear();
  }

  public dispose(): void {
    this.disposed = true;
    this.resetConnection();
    this.connectInFlight = null;
  }

  private async performPairing(
    candidate: InternalBridgeCandidate,
    isCancelled?: () => boolean,
  ): Promise<PairingSession> {
    let lastError: unknown = null;
    const maxAttempts = 3;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (isCancelled?.()) {
        throw new BridgeRpcError('WS_CLOSED', 'WS_CLOSED: connection reset');
      }
      if (attempt > 0) {
        await sleep(150 * attempt);
        if (isCancelled?.()) {
          throw new BridgeRpcError('WS_CLOSED', 'WS_CLOSED: connection reset');
        }
      }
      try {
        const challenge = await httpJsonRequest(
          candidate.host,
          candidate.port,
          'POST',
          '/api/pairing/challenge',
          { body: {}, timeoutMs: this.timeoutMs },
        );
        if (isCancelled?.()) {
          throw new BridgeRpcError('WS_CLOSED', 'WS_CLOSED: connection reset');
        }
        const code = typeof challenge.code === 'string' ? challenge.code.trim() : '';
        if (!challenge.success || !code) {
          throw new BridgeRpcError('PAIRING_CHALLENGE_FAILED', 'Bridge không cấp mã ghép cặp.');
        }

        const exchange = await httpJsonRequest(
          candidate.host,
          candidate.port,
          'POST',
          '/api/pairing/exchange',
          {
            body: {
              code,
              clientClass: 'mcp',
              requestedGrant: 'write',
              ...(this.cwd ? { cwd: this.cwd } : {}),
            },
            timeoutMs: this.timeoutMs,
          },
        );
        if (isCancelled?.()) {
          throw new BridgeRpcError('WS_CLOSED', 'WS_CLOSED: connection reset');
        }
        const attachmentId = typeof exchange.attachmentId === 'string' ? exchange.attachmentId : '';
        const secret = typeof exchange.secret === 'string' ? exchange.secret : '';
        const authorityRevision =
          typeof exchange.authorityRevision === 'string' ? exchange.authorityRevision : '';
        if (!exchange.success || !attachmentId || !secret || !authorityRevision) {
          throw new BridgeRpcError('PAIRING_EXCHANGE_FAILED', 'Bridge không trả về phiên gắn hợp lệ.');
        }
        return {
          attachmentId,
          secret,
          authorityRevision,
          boundTabId: null,
        };
      } catch (err) {
        if (isCancelled?.()) {
          throw err instanceof Error
            ? err
            : new BridgeRpcError('WS_CLOSED', 'WS_CLOSED: connection reset');
        }
        lastError = err;
        const code = err instanceof BridgeRpcError ? err.code : '';
        if (code === 'BRIDGE_UNREACHABLE' || TERMINAL_PAIRING_ERROR_CODES.has(code)) {
          throw err;
        }
      }
    }

    if (lastError instanceof Error) throw lastError;
    throw new BridgeRpcError('PAIRING_UNAVAILABLE', 'Không thể ghép cặp với AntiFan Bridge.');
  }

  private openWebSocket(wsUrl: string, headers: Record<string, string>): Promise<WebSocket> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl, { headers });
      ws.on('error', () => {});
      this.connectingWs.add(ws);
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          this.connectingWs.delete(ws);
          this.closeSocketSafely(ws);
          reject(new BridgeRpcError('BRIDGE_TIMEOUT', `Kết nối WebSocket quá hạn tới ${wsUrl}`));
        }
      }, this.timeoutMs);

      ws.once('open', () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          this.connectingWs.delete(ws);
          resolve(ws);
        }
      });
      ws.once('error', (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          this.connectingWs.delete(ws);
          const code = (err as NodeJS.ErrnoException)?.code;
          reject(
            new BridgeRpcError(
              code === 'ECONNREFUSED' ? 'BRIDGE_UNREACHABLE' : 'WS_CONNECT_ERROR',
              err.message,
            ),
          );
        }
      });
      ws.once('close', (code, reason) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          this.connectingWs.delete(ws);
          reject(
            new BridgeRpcError(
              code === 4001 || code === 4003 ? 'WS_AUTH_REFUSED' : 'WS_CLOSED',
              `WebSocket đóng sớm (${code}): ${reason?.toString() || 'Unauthorized'}`,
            ),
          );
        }
      });
    });
  }

  private async ensureConnected(): Promise<{
    ws: WebSocket;
    candidate: InternalBridgeCandidate;
    session: PairingSession | null;
  }> {
    if (this.disposed) {
      throw new BridgeRpcError('WS_CLOSED', 'BridgeClient đã bị dispose.');
    }

    const candidates = readInternalBridgeCandidates(this.dataRoot, {
      pidAliveCheck: this.pidAliveCheck,
    }).filter((c) => c.pidAlive === true && c.health !== 'down');

    if (candidates.length === 0) {
      this.resetConnection();
      throw new BridgeRpcError('MCP_BRIDGE_OFFLINE', 'AntiFan Web Hub Bridge đang tắt.');
    }

    const preferred = candidates[0]!;
    if (
      this.ws &&
      this.ws.readyState === WebSocket.OPEN &&
      this.activeCandidate &&
      this.activeCandidate.host === preferred.host &&
      this.activeCandidate.port === preferred.port &&
      this.activeCandidate.pid === preferred.pid &&
      this.activeCandidate.token === preferred.token
    ) {
      return {
        ws: this.ws,
        candidate: this.activeCandidate,
        session: this.pairingSession,
      };
    }

    if (this.connectInFlight) {
      await this.connectInFlight;
      if (this.disposed) {
        throw new BridgeRpcError('WS_CLOSED', 'BridgeClient đã bị dispose.');
      }
      if (this.ws && this.ws.readyState === WebSocket.OPEN && this.activeCandidate) {
        return {
          ws: this.ws,
          candidate: this.activeCandidate,
          session: this.pairingSession,
        };
      }
    }

    const flight = (async () => {
      this.resetConnection();
      const epoch = this.connectionEpoch;
      const isStale = () => this.disposed || epoch !== this.connectionEpoch;
      const assertStillCurrent = (openedWs?: WebSocket) => {
        if (isStale()) {
          if (openedWs) this.closeSocketSafely(openedWs);
          throw new BridgeRpcError('WS_CLOSED', 'WS_CLOSED: connection reset');
        }
      };

      let lastErr: unknown = null;

      for (const candidate of candidates) {
        assertStillCurrent();
        try {
          const wsUrl = buildWsUrl(candidate.host, candidate.port);
          let session: PairingSession | null = null;
          let headers: Record<string, string>;

          if (candidate.token) {
            headers = { Authorization: `Bearer ${candidate.token}` };
          } else {
            session = await this.performPairing(candidate, isStale);
            assertStillCurrent();
            headers = {
              Authorization: `Bearer ${session.secret}`,
              'x-antifan-attachment-secret': session.secret,
            };
          }

          const ws = await this.openWebSocket(wsUrl, headers);
          assertStillCurrent(ws);

          ws.on('close', () => {
            if (this.ws === ws) {
              this.ws = null;
            }
          });
          ws.on('error', () => {
            if (this.ws === ws) {
              this.ws = null;
            }
          });

          this.ws = ws;
          this.activeCandidate = candidate;
          this.pairingSession = session;
          return;
        } catch (err) {
          if (isStale()) throw err;
          lastErr = err;
        }
      }

      if (lastErr instanceof Error) throw lastErr;
      throw new BridgeRpcError('BRIDGE_UNREACHABLE', 'Không thể kết nối tới AntiFan Web Hub Bridge.');
    })();

    this.connectInFlight = flight;
    try {
      await flight;
    } finally {
      if (this.connectInFlight === flight) {
        this.connectInFlight = null;
      }
    }

    if (this.disposed || !this.ws || !this.activeCandidate) {
      throw new BridgeRpcError('MCP_BRIDGE_OFFLINE', 'Không thể thiết lập phiên WebSocket với Bridge.');
    }

    return {
      ws: this.ws,
      candidate: this.activeCandidate,
      session: this.pairingSession,
    };
  }

  private sendWsRpc(ws: WebSocket, method: string, params: Record<string, unknown>): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const id = `wh_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
      let settled = false;

      const cleanup = () => {
        clearTimeout(timer);
        this.pendingRpcs.delete(id);
        ws.off('message', onMessage);
        ws.off('close', onClose);
      };

      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const timer = setTimeout(() => {
        fail(new BridgeRpcError('RPC_TIMEOUT', `Hết thời gian chờ RPC '${method}'.`));
      }, this.timeoutMs);

      const onClose = () => {
        fail(new BridgeRpcError('WS_CLOSED', `Kết nối Bridge bị đóng khi đang gọi '${method}'.`));
      };

      const onMessage = (raw: WebSocket.RawData) => {
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(raw.toString()) as Record<string, unknown>;
        } catch {
          return;
        }
        if (parsed.id !== id) return;
        if (settled) return;
        settled = true;
        cleanup();

        if (parsed.success === true) {
          resolve(parsed.data);
          return;
        }

        const dataObj =
          parsed.data && typeof parsed.data === 'object' && !Array.isArray(parsed.data)
            ? (parsed.data as Record<string, unknown>)
            : undefined;
        const errText =
          typeof parsed.error === 'string' && parsed.error.trim()
            ? parsed.error.trim()
            : typeof dataObj?.message === 'string'
              ? dataObj.message
              : `RPC '${method}' thất bại`;
        const leadingCodeMatch = /^([A-Z][A-Z0-9_]{2,}):/.exec(errText);
        let code =
          typeof dataObj?.code === 'string' && dataObj.code.trim()
            ? dataObj.code.trim()
            : leadingCodeMatch?.[1];
        if (!code) {
          code = /^Unknown\s+(?:bridge\s+)?method\b/i.test(errText)
            ? 'UNKNOWN_METHOD'
            : 'BRIDGE_RPC_FAILED';
        }
        const nextRev =
          typeof dataObj?.replacementAuthorityRevision === 'string'
            ? dataObj.replacementAuthorityRevision
            : typeof dataObj?.authorityRevision === 'string'
              ? dataObj.authorityRevision
              : undefined;

        reject(new BridgeRpcError(code, errText, { authorityRevision: nextRev }));
      };

      this.pendingRpcs.set(id, fail);
      ws.on('message', onMessage);
      ws.on('close', onClose);
      try {
        ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        fail(
          new BridgeRpcError(
            'WS_SEND_FAILED',
            err instanceof Error ? err.message : String(err),
          ),
        );
      }
    });
  }

  private async dispatchCapability(
    capabilityName: string,
    params: Record<string, unknown>,
    retried = false,
  ): Promise<unknown> {
    const conn = await this.ensureConnected();
    const session = conn.session;
    if (!session) {
      throw new BridgeRpcError('SESSION_MISSING', 'Không có phiên pairing để gọi capability.');
    }

    try {
      const resp = (await this.sendWsRpc(conn.ws, 'antifan.capability.dispatch', {
        name: capabilityName,
        params,
        attachmentId: session.attachmentId,
        attachmentSecret: session.secret,
        authorityRevision: session.authorityRevision,
        requestId: `req_${crypto.randomBytes(6).toString('hex')}`,
        idempotencyKey: `idem_${crypto.randomBytes(6).toString('hex')}`,
      })) as Record<string, unknown> | undefined;

      const nextRev =
        typeof resp?.replacementAuthorityRevision === 'string'
          ? resp.replacementAuthorityRevision
          : typeof resp?.authorityRevision === 'string'
            ? resp.authorityRevision
            : undefined;
      if (nextRev) {
        session.authorityRevision = nextRev;
      }
      return resp?.data ?? resp;
    } catch (err) {
      if (err instanceof BridgeRpcError) {
        if (err.authorityRevision) {
          session.authorityRevision = err.authorityRevision;
        }
        if (
          !retried &&
          (err.code === 'AUTHORITY_STALE' ||
            err.code === 'ATTACHMENT_INVALID' ||
            err.code === 'WS_CLOSED' ||
            err.code === 'WS_SEND_FAILED')
        ) {
          this.resetConnection();
          return this.dispatchCapability(capabilityName, params, true);
        }
      }
      throw err;
    }
  }

  private async ensureTargetTabBound(tabId: string): Promise<void> {
    if (!this.pairingSession || this.pairingSession.boundTabId === tabId) return;
    await this.dispatchCapability('browser.rebind-target', { tabId });
    if (this.pairingSession) {
      this.pairingSession.boundTabId = tabId;
    }
  }

  public async listTabs(): Promise<{ tabs: BridgeTabInfo[]; activeTabId: string | null }> {
    const conn = await this.ensureConnected();
    if (!conn.session) {
      const resp = (await this.sendWsRpc(conn.ws, 'antifan.getTabs', {})) as
        | { tabs?: unknown[]; activeTabId?: string | null }
        | undefined;
      const rawTabs = Array.isArray(resp?.tabs) ? resp.tabs : [];
      const activeTabId = typeof resp?.activeTabId === 'string' ? resp.activeTabId : null;
      const tabs = rawTabs
        .map((row) => normalizeTabRow(row))
        .filter((t): t is BridgeTabInfo => t !== null)
        .map((t) => ({ ...t, active: activeTabId ? t.id === activeTabId : t.active }));
      return { tabs, activeTabId: activeTabId ?? tabs.find((t) => t.active)?.id ?? null };
    }

    const result = await this.dispatchCapability('browser.list-tabs', { all: true });
    const rawList = Array.isArray(result)
      ? result
      : result && typeof result === 'object' && Array.isArray((result as { tabs?: unknown[] }).tabs)
        ? (result as { tabs: unknown[] }).tabs
        : [];
    const tabs = rawList
      .map((row) => normalizeTabRow(row))
      .filter((t): t is BridgeTabInfo => t !== null);
    const activeTabId = tabs.find((t) => t.active)?.id ?? null;
    return { tabs, activeTabId };
  }

  public async openUrl(
    rawUrl: string,
    options?: { activate?: boolean },
  ): Promise<{ ok: true; url: string; tabId: string | null }> {
    const validated = validateWebHubUrl(rawUrl);
    if (!validated.ok) {
      throw new BridgeRpcError('INVALID_URL', validated.error);
    }
    const activate = options?.activate ?? true;
    const conn = await this.ensureConnected();

    if (!conn.session) {
      const resp = (await this.sendWsRpc(conn.ws, 'antifan.openTab', {
        url: validated.url,
        activate,
        userFacing: true,
      })) as { tabId?: string } | undefined;
      return {
        ok: true,
        url: validated.url,
        tabId: typeof resp?.tabId === 'string' ? resp.tabId : null,
      };
    }

    const resp = (await this.dispatchCapability('browser.open-tab', {
      url: validated.url,
      activate,
      userFacing: true,
      bind: false,
    })) as { tabId?: string } | undefined;
    return {
      ok: true,
      url: validated.url,
      tabId: typeof resp?.tabId === 'string' ? resp.tabId : null,
    };
  }

  public async switchTab(tabId: string): Promise<{ ok: boolean; tabId: string }> {
    const trimmed = typeof tabId === 'string' ? tabId.trim() : '';
    if (!trimmed) {
      throw new BridgeRpcError('INVALID_ARGUMENT', 'Thiếu tabId để chuyển tab.');
    }
    const conn = await this.ensureConnected();
    if (!conn.session) {
      const resp = (await this.sendWsRpc(conn.ws, 'antifan.switchTab', { tabId: trimmed })) as
        | { switched?: boolean }
        | undefined;
      return { ok: resp?.switched !== false, tabId: trimmed };
    }

    await this.ensureTargetTabBound(trimmed);
    try {
      const resp = (await this.dispatchCapability('browser.switch-tab', {
        tabId: trimmed,
        restoreWindow: true,
      })) as { switched?: boolean } | undefined;
      return { ok: resp?.switched !== false, tabId: trimmed };
    } catch (err) {
      if (
        err instanceof BridgeRpcError &&
        (err.code === 'TARGET_REQUIRED' || err.code === 'TARGET_STALE' || err.code === 'CROSS_TAB_TARGET')
      ) {
        if (this.pairingSession) this.pairingSession.boundTabId = null;
        await this.ensureTargetTabBound(trimmed);
        const resp = (await this.dispatchCapability('browser.switch-tab', {
          tabId: trimmed,
          restoreWindow: true,
        })) as { switched?: boolean } | undefined;
        return { ok: resp?.switched !== false, tabId: trimmed };
      }
      throw err;
    }
  }

  public async reloadTab(tabId?: string): Promise<{ ok: boolean; tabId: string | null }> {
    const trimmed = typeof tabId === 'string' && tabId.trim() ? tabId.trim() : undefined;
    const conn = await this.ensureConnected();
    if (!conn.session) {
      const resp = (await this.sendWsRpc(
        conn.ws,
        'antifan.reload',
        trimmed ? { tabId: trimmed } : {},
      )) as { reloaded?: boolean } | undefined;
      return { ok: resp?.reloaded !== false, tabId: trimmed ?? null };
    }

    let targetTabId = trimmed;
    if (!targetTabId) {
      const { tabs, activeTabId } = await this.listTabs();
      targetTabId = activeTabId ?? tabs[0]?.id;
    }
    if (!targetTabId) {
      throw new BridgeRpcError('TARGET_REQUIRED', 'Không có tab nào đang mở để tải lại.');
    }

    await this.ensureTargetTabBound(targetTabId);
    try {
      const resp = (await this.dispatchCapability('browser.reload', { tabId: targetTabId })) as
        | { reloaded?: boolean }
        | undefined;
      return { ok: resp?.reloaded !== false, tabId: targetTabId };
    } catch (err) {
      if (
        err instanceof BridgeRpcError &&
        (err.code === 'TARGET_REQUIRED' || err.code === 'TARGET_STALE' || err.code === 'CROSS_TAB_TARGET')
      ) {
        if (this.pairingSession) this.pairingSession.boundTabId = null;
        await this.ensureTargetTabBound(targetTabId);
        const resp = (await this.dispatchCapability('browser.reload', { tabId: targetTabId })) as
          | { reloaded?: boolean }
          | undefined;
        return { ok: resp?.reloaded !== false, tabId: targetTabId };
      }
      throw err;
    }
  }

  public async setProjectAppearance(
    input: { projectId: string; orcaTarget: string | null },
    retried = false,
  ): Promise<{
    ok: boolean;
    projectId: string;
    orcaTarget?: string;
    appearance?: Record<string, unknown>;
  }> {
    const projectId = typeof input?.projectId === 'string' ? input.projectId.trim() : '';
    if (!projectId) {
      throw new BridgeRpcError('INVALID_ARGUMENT', 'Thiếu projectId để cập nhật appearance.');
    }
    const orcaTarget =
      input.orcaTarget === null
        ? null
        : typeof input.orcaTarget === 'string'
          ? input.orcaTarget.trim()
          : null;

    const conn = await this.ensureConnected();
    try {
      const rawResp = await this.sendWsRpc(conn.ws, 'antifan.project.setAppearance', {
        projectId,
        orcaTarget,
      });
      const rec =
        rawResp && typeof rawResp === 'object' && !Array.isArray(rawResp)
          ? (rawResp as Record<string, unknown>)
          : {};
      const status = typeof rec.status === 'string' ? rec.status : undefined;
      const ok = rec.ok !== false && status !== 'FAILED' && status !== 'UNKNOWN_PROJECT';
      const resolvedProjectId =
        typeof rec.projectId === 'string' && rec.projectId.trim()
          ? rec.projectId.trim()
          : projectId;

      let appearance: Record<string, unknown> | undefined;
      if (rec.appearance && typeof rec.appearance === 'object' && !Array.isArray(rec.appearance)) {
        appearance = { ...(rec.appearance as Record<string, unknown>) };
      } else if (
        typeof rec.color === 'string' ||
        typeof rec.starred === 'boolean' ||
        typeof rec.orcaTarget === 'string'
      ) {
        appearance = {
          ...(typeof rec.color === 'string' ? { color: rec.color } : {}),
          ...(typeof rec.starred === 'boolean' ? { starred: rec.starred } : {}),
          ...(typeof rec.orcaTarget === 'string' ? { orcaTarget: rec.orcaTarget } : {}),
        };
      }

      const resolvedOrcaTarget =
        typeof rec.orcaTarget === 'string'
          ? rec.orcaTarget
          : typeof appearance?.orcaTarget === 'string'
            ? appearance.orcaTarget
            : undefined;

      if (!ok) {
        const reason =
          typeof rec.reason === 'string' && rec.reason.trim()
            ? rec.reason.trim()
            : typeof rec.error === 'string' && rec.error.trim()
              ? rec.error.trim()
              : status === 'UNKNOWN_PROJECT'
                ? 'UNKNOWN_PROJECT'
                : 'BRIDGE_RPC_FAILED';
        throw new BridgeRpcError(reason, `${reason}: Không thể cập nhật orcaTarget trên Bridge.`);
      }

      return {
        ok: true,
        projectId: resolvedProjectId,
        ...(resolvedOrcaTarget !== undefined ? { orcaTarget: resolvedOrcaTarget } : {}),
        ...(appearance ? { appearance } : {}),
      };
    } catch (err) {
      if (err instanceof BridgeRpcError) {
        if (err.authorityRevision && conn.session) {
          conn.session.authorityRevision = err.authorityRevision;
        }
        if (
          !retried &&
          (err.code === 'AUTHORITY_STALE' ||
            err.code === 'ATTACHMENT_INVALID' ||
            err.code === 'WS_CLOSED' ||
            err.code === 'WS_SEND_FAILED')
        ) {
          this.resetConnection();
          return this.setProjectAppearance({ projectId, orcaTarget }, true);
        }
      }
      throw err;
    }
  }

  public async toggleInspect(): Promise<{ ok: true; inspecting: boolean }> {
    const conn = await this.ensureConnected();
    if (!conn.session) {
      const resp = (await this.sendWsRpc(conn.ws, 'antifan.toggleInspect', {})) as
        | { inspecting?: boolean }
        | undefined;
      return { ok: true, inspecting: Boolean(resp?.inspecting) };
    }

    const resp = (await this.dispatchCapability('browser.toggle-inspect', {})) as
      | { inspecting?: boolean }
      | undefined;
    return { ok: true, inspecting: Boolean(resp?.inspecting) };
  }

  public async getLiveStatus(): Promise<BridgeStatusSummary> {
    const offlineSummary = this.readOfflineSummary();
    if (!offlineSummary.alive) return offlineSummary;

    const conn = await this.ensureConnected();
    const headers: Record<string, string> = conn.session
      ? {
          Authorization: `Bearer ${conn.session.secret}`,
          'x-antifan-attachment-secret': conn.session.secret,
        }
      : conn.candidate.token
        ? { Authorization: `Bearer ${conn.candidate.token}` }
        : {};

    let statusData: Record<string, unknown> | null = null;
    try {
      if (Object.keys(headers).length > 0) {
        statusData = await httpJsonRequest(conn.candidate.host, conn.candidate.port, 'GET', '/status', {
          headers,
          timeoutMs: this.timeoutMs,
        });
      }
    } catch {
      statusData = null;
    }

    if (!statusData && !conn.session) {
      try {
        statusData = (await this.sendWsRpc(conn.ws, 'antifan.getStatus', {})) as Record<string, unknown>;
      } catch {
        statusData = null;
      }
    }

    return {
      alive: true,
      health: normalizeHealth(statusData?.health ?? conn.candidate.health),
      port: conn.candidate.port,
      host: conn.candidate.host,
      pid: conn.candidate.pid,
      isDev: conn.candidate.isDev,
      activeTabId:
        typeof statusData?.activeTabId === 'string'
          ? statusData.activeTabId
          : offlineSummary.activeTabId,
      tabCount:
        typeof statusData?.tabCount === 'number' && Number.isFinite(statusData.tabCount)
          ? statusData.tabCount
          : offlineSummary.tabCount,
      inspecting: Boolean(statusData?.inspecting),
      mode: conn.session ? 'pairing' : 'direct-token',
      error: null,
    };
  }
}
