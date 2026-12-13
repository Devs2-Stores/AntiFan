import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { once } from 'node:events';

export class OAuthLoopbackError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

export interface PkceBundle {
  verifier: string;
  challenge: string;
  method: 'S256';
  state: string;
}

export function generatePkce(): PkceBundle {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const state = randomBytes(32).toString('base64url');
  return { verifier, challenge, method: 'S256', state };
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function htmlPage(title: string, body: string): string {
  return `<!doctype html><html lang="vi"><head><meta charset="utf-8"><title>${title}</title>` +
    `<style>body{font-family:system-ui,sans-serif;background:#0f172a;color:#e2e8f0;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0;padding:24px}` +
    `.card{max-width:420px;background:#1e293b;border:1px solid #334155;border-radius:12px;padding:20px 24px;line-height:1.5}h1{font-size:17px;margin:0 0 8px}p{margin:0;color:#cbd5e1;font-size:14px}</style>` +
    `</head><body><div class="card"><h1>${title}</h1><p>${body}</p></div></body></html>`;
}

function sendHtml(res: ServerResponse, status: number, title: string, body: string): void {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Pragma': 'no-cache',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Connection': 'close',
  });
  res.end(htmlPage(title, body));
}

export interface LoopbackCallbackOptions {
  expectedState: string;
  callbackPath?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface LoopbackCallbackSession {
  readonly redirectUri: string;
  readonly port: number;
  waitForCallback(): Promise<{ code: string; state: string }>;
  cancel(): Promise<void>;
}

const DEFAULT_OAUTH_TIMEOUT_MS = 120_000;

/**
 * Starts a dedicated ephemeral loopback HTTP listener strictly on 127.0.0.1:<random>.
 * Enforces:
 * - GET method only
 * - exact Host header matching `127.0.0.1:<port>`
 * - absent, `null`, or exact same-origin Origin header
 * - exact callback path
 * - one-use constant-time state verification
 * - short timeout, AbortSignal forwarding, and complete socket teardown on exit.
 */
export async function startLoopbackCallback(options: LoopbackCallbackOptions): Promise<LoopbackCallbackSession> {
  const {
    expectedState,
    callbackPath = '/callback',
    timeoutMs = DEFAULT_OAUTH_TIMEOUT_MS,
    signal,
  } = options;
  if (!expectedState || expectedState.length < 16 || !callbackPath.startsWith('/')) {
    throw new OAuthLoopbackError('OAUTH_INVALID_STATE');
  }
  if (signal?.aborted) {
    throw new OAuthLoopbackError('OAUTH_CANCELLED');
  }

  let consumed = false;
  let closed = false;
  let timer: NodeJS.Timeout | undefined;
  let server: Server;
  const deferred = Promise.withResolvers<{ code: string; state: string }>();

  let expectedHost = '';
  let expectedOrigin = '';

  const closeServer = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
    signal?.removeEventListener('abort', onAbort);
    try {
      server.closeAllConnections();
    } catch {
      // ignore
    }
    await new Promise<void>(resolve => {
      try {
        server.close(() => resolve());
      } catch {
        resolve();
      }
    });
  };

  const settleError = (code: string) => {
    consumed = true;
    deferred.reject(new OAuthLoopbackError(code));
    void closeServer();
  };

  const onAbort = () => {
    if (!consumed) settleError('OAUTH_CANCELLED');
  };

  const handleRequest = (req: IncomingMessage, res: ServerResponse) => {
    if (req.method !== 'GET') {
      sendHtml(res, 405, 'AntiFan', 'Phương thức không được hỗ trợ.');
      return;
    }
    const hostHeader = typeof req.headers.host === 'string' ? req.headers.host.toLowerCase() : '';
    if (hostHeader !== expectedHost) {
      sendHtml(res, 403, 'AntiFan', 'Địa chỉ máy chủ không hợp lệ.');
      return;
    }
    const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin.toLowerCase() : undefined;
    if (originHeader !== undefined && originHeader !== 'null' && originHeader !== expectedOrigin) {
      sendHtml(res, 403, 'AntiFan', 'Nguồn yêu cầu không được phép.');
      return;
    }

    let parsed: URL;
    try {
      parsed = new URL(req.url ?? '/', expectedOrigin);
    } catch {
      sendHtml(res, 400, 'AntiFan', 'Đường dẫn xác thực không hợp lệ.');
      return;
    }

    // Ignore browser auxiliary requests like /favicon.ico without aborting the flow.
    if (parsed.pathname !== callbackPath) {
      sendHtml(res, 404, 'AntiFan', 'Không tìm thấy đường dẫn.');
      return;
    }

    if (consumed) {
      sendHtml(res, 410, 'AntiFan', 'Phiên xác thực này đã được xử lý.');
      return;
    }

    const gotState = parsed.searchParams.get('state') ?? '';
    if (!gotState || !safeEqual(gotState, expectedState)) {
      sendHtml(res, 400, 'AntiFan · Xác thực thất bại', 'Mã trạng thái (state) không hợp lệ. Vui lòng thử lại từ AntiFan.');
      settleError('OAUTH_INVALID_STATE');
      return;
    }

    const oauthError = parsed.searchParams.get('error');
    if (oauthError) {
      if (oauthError === 'access_denied') {
        sendHtml(res, 200, 'AntiFan · Đã hủy', 'Bạn đã hủy cấp quyền. Có thể đóng tab này và quay lại AntiFan.');
        settleError('OAUTH_CANCELLED');
      } else {
        sendHtml(res, 400, 'AntiFan · Từ chối', 'Nhà cung cấp đã từ chối yêu cầu xác thực. Có thể đóng tab này.');
        settleError('OAUTH_DENIED');
      }
      return;
    }

    const code = parsed.searchParams.get('code') ?? '';
    if (!code || code.length > 2048 || /[\x00-\x1f\x7f]/.test(code)) {
      sendHtml(res, 400, 'AntiFan · Thiếu mã', 'Không nhận được mã xác thực hợp lệ.');
      settleError('OAUTH_MISSING_CODE');
      return;
    }

    consumed = true;
    sendHtml(res, 200, 'AntiFan · Đã nhận xác thực', 'Đã nhận xác thực thành công. Bạn có thể đóng tab này và quay lại AntiFan.');
    deferred.resolve({ code, state: gotState });
    void closeServer();
  };

  server = createServer(handleRequest);
  server.once('error', () => {
    if (!consumed) settleError('OAUTH_SERVER_FAILED');
  });

  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
  } catch {
    await closeServer();
    throw new OAuthLoopbackError('OAUTH_SERVER_FAILED');
  }

  const addr = server.address();
  if (!addr || typeof addr === 'string' || !addr.port) {
    await closeServer();
    throw new OAuthLoopbackError('OAUTH_SERVER_FAILED');
  }

  expectedHost = `127.0.0.1:${addr.port}`;
  expectedOrigin = `http://${expectedHost}`;
  const redirectUri = `${expectedOrigin}${callbackPath}`;

  timer = setTimeout(() => {
    if (!consumed) settleError('OAUTH_TIMEOUT');
  }, timeoutMs);
  timer.unref?.();
  signal?.addEventListener('abort', onAbort, { once: true });

  // Prevent unhandled rejection if caller cancels before awaiting waitForCallback.
  deferred.promise.catch(() => undefined);

  return {
    redirectUri,
    port: addr.port,
    waitForCallback: () => deferred.promise,
    cancel: async () => {
      if (!consumed) settleError('OAUTH_CANCELLED');
      await closeServer();
    },
  };
}

export type ExternalUrlOpener = (url: URL) => Promise<void>;

/**
 * Validates that an authorization URL uses HTTPS on an explicitly allowlisted host
 * (or exact loopback when explicitly permitted by test fixtures) before opening
 * in the owner's trusted system browser.
 */
export async function openTrustedAuthorizationUrl(
  url: URL,
  isAllowedUrl: (candidate: URL) => boolean,
  opener?: ExternalUrlOpener,
): Promise<void> {
  if (!isAllowedUrl(url)) {
    throw new OAuthLoopbackError('OAUTH_URL_REFUSED');
  }
  if (opener) {
    await opener(url);
    return;
  }
  const { shell }: typeof import('electron') = require('electron');
  await shell.openExternal(url.toString());
}
