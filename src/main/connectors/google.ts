import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, rename, rm, stat } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { GMAIL_CLIENT_SECRET_KEY, type GmailDesktopClient } from './gmail';
import {
  generatePkce,
  OAuthLoopbackError,
  openTrustedAuthorizationUrl,
  startLoopbackCallback,
  type ExternalUrlOpener,
} from './oauth-loopback';
import { ConnectorSecretError, type ConnectorSecretStore } from './secret-store';

/** One scope covers Drive files plus the Sheets and Docs APIs on those files. */
export const GOOGLE_DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive';

const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GOOGLE_APIS = {
  drive: 'https://www.googleapis.com/drive/v3',
  upload: 'https://www.googleapis.com/upload/drive/v3',
  sheets: 'https://sheets.googleapis.com/v4',
  docs: 'https://docs.googleapis.com/v1',
};
type Endpoints = typeof GOOGLE_APIS;

const HTTP_TIMEOUT_MS = 30_000;
// connector.call allows 60 s in total; a transfer must give up before the call does.
const TRANSFER_TIMEOUT_MS = 55_000;
const REFRESH_LEEWAY_MS = 60_000;
const MAX_JSON_BYTES = 16 * 1024 * 1024;
const MAX_SMALL_JSON_BYTES = 256 * 1024;
const MAX_TEXT_BYTES = 10 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
const MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024;
const WHOLE_TAB_CELL_LIMIT = 200_000;
const MAX_DIFFS = 20;
const MAX_COLUMN = 18_278; // ZZZ
const NO_CTRL = /^[^\x00-\x1f\x7f]*$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ID_RE = /^[A-Za-z0-9_-]{10,200}$/;
const A1_RE = /^([A-Za-z]{1,3})?([1-9]\d{0,7})?(?::([A-Za-z]{1,3})?([1-9]\d{0,7})?)?$/;

const FOLDER_MIME = 'application/vnd.google-apps.folder';
const DOC_MIME = 'application/vnd.google-apps.document';
const SHEET_MIME = 'application/vnd.google-apps.spreadsheet';
const SLIDE_MIME = 'application/vnd.google-apps.presentation';
const DRAWING_MIME = 'application/vnd.google-apps.drawing';
const FORM_MIME = 'application/vnd.google-apps.form';
const SHORTCUT_MIME = 'application/vnd.google-apps.shortcut';
const FILE_FIELDS = 'id,name,mimeType,modifiedTime,size,md5Checksum,webViewLink,parents,owners(emailAddress)';
const TEXT_MEDIA = /^(?:text\/|image\/svg\+xml$|application\/(?:json|xml|javascript|x-yaml|yaml|x-sh|sql|graphql|ld\+json|x-ndjson)$)/;

const KIND_BY_MIME: Record<string, string> = {
  [FOLDER_MIME]: 'folder',
  [DOC_MIME]: 'doc',
  [SHEET_MIME]: 'sheet',
  [SLIDE_MIME]: 'slide',
  [FORM_MIME]: 'form',
  [DRAWING_MIME]: 'drawing',
  [SHORTCUT_MIME]: 'shortcut',
  'application/pdf': 'pdf',
};

const TYPE_CLAUSE = {
  folder: `mimeType = '${FOLDER_MIME}'`,
  doc: `mimeType = '${DOC_MIME}'`,
  sheet: `mimeType = '${SHEET_MIME}'`,
  slide: `mimeType = '${SLIDE_MIME}'`,
  form: `mimeType = '${FORM_MIME}'`,
  pdf: "mimeType = 'application/pdf'",
  image: "mimeType contains 'image/'",
  video: "mimeType contains 'video/'",
} as const;

const OOXML = 'application/vnd.openxmlformats-officedocument';
const EXPORT_MIME: Record<string, Record<string, string>> = {
  [DOC_MIME]: {
    docx: `${OOXML}.wordprocessingml.document`, pdf: 'application/pdf', md: 'text/markdown', txt: 'text/plain',
    html: 'text/html', odt: 'application/vnd.oasis.opendocument.text', rtf: 'application/rtf', epub: 'application/epub+zip',
  },
  [SHEET_MIME]: {
    xlsx: `${OOXML}.spreadsheetml.sheet`, pdf: 'application/pdf', csv: 'text/csv', tsv: 'text/tab-separated-values',
    ods: 'application/vnd.oasis.opendocument.spreadsheet',
  },
  [SLIDE_MIME]: {
    pptx: `${OOXML}.presentationml.presentation`, pdf: 'application/pdf', txt: 'text/plain',
    odp: 'application/vnd.oasis.opendocument.presentation',
  },
  [DRAWING_MIME]: { png: 'image/png', jpg: 'image/jpeg', svg: 'image/svg+xml', pdf: 'application/pdf' },
};
const DEFAULT_EXPORT: Record<string, string> = { [DOC_MIME]: 'docx', [SHEET_MIME]: 'xlsx', [SLIDE_MIME]: 'pptx', [DRAWING_MIME]: 'png' };

const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
  '.svg': 'image/svg+xml', '.avif': 'image/avif', '.ico': 'image/x-icon', '.pdf': 'application/pdf',
  '.zip': 'application/zip', '.json': 'application/json', '.txt': 'text/plain', '.md': 'text/markdown',
  '.csv': 'text/csv', '.tsv': 'text/tab-separated-values', '.html': 'text/html', '.htm': 'text/html',
  '.xml': 'application/xml', '.rtf': 'application/rtf', '.docx': `${OOXML}.wordprocessingml.document`,
  '.doc': 'application/msword', '.odt': 'application/vnd.oasis.opendocument.text',
  '.xlsx': `${OOXML}.spreadsheetml.sheet`, '.xls': 'application/vnd.ms-excel',
  '.ods': 'application/vnd.oasis.opendocument.spreadsheet', '.pptx': `${OOXML}.presentationml.presentation`,
  '.ppt': 'application/vnd.ms-powerpoint', '.odp': 'application/vnd.oasis.opendocument.presentation',
  '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav', '.m4a': 'audio/mp4',
};
const CONVERT_BY_EXT: Record<string, string> = {
  '.docx': DOC_MIME, '.doc': DOC_MIME, '.odt': DOC_MIME, '.rtf': DOC_MIME, '.txt': DOC_MIME, '.md': DOC_MIME,
  '.html': DOC_MIME, '.htm': DOC_MIME, '.xlsx': SHEET_MIME, '.xls': SHEET_MIME, '.ods': SHEET_MIME,
  '.csv': SHEET_MIME, '.tsv': SHEET_MIME, '.pptx': SLIDE_MIME, '.ppt': SLIDE_MIME, '.odp': SLIDE_MIME,
};

/** Every failure carries its own code; the message tells an agent what to do next. */
export class GoogleError extends Error {
  readonly code: string;
  readonly details?: Record<string, unknown>;
  constructor(code: string, message: string = code, details?: Record<string, unknown>) {
    super(message);
    this.code = code;
    if (details) this.details = details;
  }
}

export interface GoogleSlotSecret {
  kind: 'google';
  email: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  scope: string;
}

export interface GoogleTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  write: boolean;
}

export interface GoogleProviderOptions {
  /** Internal test overrides only; never exposed via IPC or agents. */
  authUrlOverride?: string;
  tokenUrlOverride?: string;
  /** One origin serving /drive/v3, /upload/drive/v3, /sheets/v4 and /docs/v1. */
  apiBaseOverride?: string;
  openBrowser?: ExternalUrlOpener;
  oauthTimeoutMs?: number;
  httpTimeoutMs?: number;
}

interface Ctx {
  store: ConnectorSecretStore;
  slotKey: string;
  account: string;
  checkGrant: () => void;
  signal?: AbortSignal;
  options: GoogleProviderOptions;
  ep: Endpoints;
  token?: string;
}

interface HttpInit {
  method: 'GET' | 'POST' | 'PATCH' | 'PUT';
  headers?: Record<string, string>;
  body?: string | Buffer;
  timeoutMs?: number;
}

interface Target {
  account: string;
  what: string;
  write?: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function num(value: unknown): number | undefined {
  const n = typeof value === 'string' && value.trim() ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) ? n : undefined;
}

function invalid(message: string): GoogleError {
  return new GoogleError('GOOGLE_INVALID_ARGUMENT', `GOOGLE_INVALID_ARGUMENT: ${message}`);
}

function tooLarge(): GoogleError {
  return new GoogleError('GOOGLE_RESPONSE_LIMIT', 'GOOGLE_RESPONSE_LIMIT: the Google response is too large; narrow the request.');
}

function endpoints(options: GoogleProviderOptions): Endpoints {
  const base = options.apiBaseOverride?.replace(/\/+$/, '');
  return base
    ? { drive: `${base}/drive/v3`, upload: `${base}/upload/drive/v3`, sheets: `${base}/sheets/v4`, docs: `${base}/docs/v1` }
    : GOOGLE_APIS;
}

function transportError(err: unknown, signal: AbortSignal | undefined): GoogleError {
  if (err instanceof GoogleError) return err;
  if (signal?.aborted) return new GoogleError('GOOGLE_CANCELLED', 'GOOGLE_CANCELLED: the call was cancelled.');
  const name = typeof err === 'object' && err !== null && 'name' in err ? err.name : undefined;
  if (name === 'TimeoutError' || name === 'AbortError') {
    return new GoogleError('GOOGLE_TIMEOUT', 'GOOGLE_TIMEOUT: Google did not answer in time; retry.', { retryable: true });
  }
  return new GoogleError('GOOGLE_REQUEST_FAILED', 'GOOGLE_REQUEST_FAILED: could not reach Google; check the network and retry.', { retryable: true });
}

async function discard(res: Response): Promise<void> {
  await res.body?.cancel().catch(() => undefined);
}

async function send(url: string, init: HttpInit, signal: AbortSignal | undefined, defaultTimeoutMs: number): Promise<Response> {
  const timeout = AbortSignal.timeout(init.timeoutMs ?? defaultTimeoutMs);
  let res: Response;
  try {
    res = await fetch(url, {
      method: init.method,
      headers: init.headers,
      body: init.body as RequestInit['body'],
      redirect: 'manual',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch (err) {
    throw transportError(err, signal);
  }
  if (res.status >= 300 && res.status < 400) {
    await discard(res);
    throw new GoogleError('GOOGLE_REDIRECT_REFUSED', 'GOOGLE_REDIRECT_REFUSED: Google answered with a redirect, which AntiFan never follows.');
  }
  return res;
}

async function readBounded(res: Response, maxBytes: number, signal: AbortSignal | undefined, limit: () => GoogleError): Promise<Buffer> {
  const declared = res.headers.get('content-length');
  if (declared !== null && Number(declared) > maxBytes) {
    await discard(res);
    throw limit();
  }
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw limit();
      }
      chunks.push(value);
    }
  } catch (err) {
    throw transportError(err, signal);
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}

function parseJson(bytes: Buffer): unknown {
  if (!bytes.length) return {};
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new GoogleError('GOOGLE_RESPONSE_INVALID', 'GOOGLE_RESPONSE_INVALID: Google returned an unreadable response; retry.', { retryable: true });
  }
}

function clean(text: string): string {
  return text.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 300);
}

interface ErrorInfo {
  message: string;
  reasons: Set<string>;
  activationUrl?: string;
  service?: string;
  retryAfterMs?: number;
}

async function errorInfo(res: Response, signal: AbortSignal | undefined): Promise<ErrorInfo> {
  const reasons = new Set<string>();
  let message = '';
  let activationUrl: string | undefined;
  let service: string | undefined;
  try {
    const body = parseJson(await readBounded(res, MAX_SMALL_JSON_BYTES, signal, tooLarge));
    const error = isRecord(body) && isRecord(body.error) ? body.error : undefined;
    if (error) {
      message = str(error.message);
      if (typeof error.status === 'string') reasons.add(error.status);
      for (const item of Array.isArray(error.errors) ? error.errors : []) {
        if (isRecord(item) && typeof item.reason === 'string') reasons.add(item.reason);
      }
      for (const item of Array.isArray(error.details) ? error.details : []) {
        if (!isRecord(item)) continue;
        if (typeof item.reason === 'string') reasons.add(item.reason);
        const meta = isRecord(item.metadata) ? item.metadata : undefined;
        if (typeof meta?.activationUrl === 'string') activationUrl = meta.activationUrl;
        if (typeof meta?.service === 'string') service = meta.service;
      }
    }
  } catch {
    // An unreadable error body still maps by status.
  }
  const fromMessage = /https:\/\/console\.(?:developers|cloud)\.google\.com\/apis\/api\/([a-z0-9.-]+)\/overview\?project=[0-9a-z-]+/i.exec(message);
  activationUrl ??= fromMessage?.[0];
  service ??= fromMessage?.[1];
  if (activationUrl && !/^https:\/\/console\.(?:developers|cloud)\.google\.com\/[^\s]*$/.test(activationUrl)) activationUrl = undefined;
  const retryAfter = res.headers.get('retry-after');
  const retrySeconds = retryAfter === null ? NaN : Number(retryAfter);
  return {
    message: clean(message),
    reasons,
    ...(activationUrl ? { activationUrl } : {}),
    ...(service ? { service: clean(service) } : {}),
    ...(Number.isFinite(retrySeconds) && retrySeconds >= 0 ? { retryAfterMs: Math.min(retrySeconds, 60) * 1000 } : {}),
  };
}

const OTHER_ACCOUNT_HINT = ' If another connected Google account has access (see connector.list), retry with provider "google:<slot>" or "google:<email>".';

async function failure(res: Response, target: Target, signal: AbortSignal | undefined): Promise<GoogleError> {
  const info = await errorInfo(res, signal);
  const said = info.message ? ` Google: ${info.message}` : '';
  const { status } = res;
  const has = (...names: string[]) => names.some(n => info.reasons.has(n));
  if (status === 401) {
    return new GoogleError('GOOGLE_UNAUTHORIZED', `GOOGLE_UNAUTHORIZED: Google rejected the saved sign-in of ${target.account}; reconnect it in AntiFan → Kết nối ứng dụng.`);
  }
  if (has('SERVICE_DISABLED', 'accessNotConfigured')) {
    const api = info.service ?? 'This Google API';
    return new GoogleError(
      'GOOGLE_API_DISABLED',
      `GOOGLE_API_DISABLED: ${api} is not enabled in the Google Cloud project of AntiFan's Desktop OAuth client.${info.activationUrl ? ` Enable it at ${info.activationUrl}` : ''} then retry.`,
      { ...(info.service ? { service: info.service } : {}), ...(info.activationUrl ? { activationUrl: info.activationUrl } : {}) },
    );
  }
  if (has('ACCESS_TOKEN_SCOPE_INSUFFICIENT', 'insufficientPermissions')) {
    return new GoogleError('GOOGLE_SCOPE_MISSING', `GOOGLE_SCOPE_MISSING: ${target.account} did not grant the Google Drive permission; reconnect it and allow Drive access.`);
  }
  if (status === 429 || has('rateLimitExceeded', 'userRateLimitExceeded', 'RATE_LIMIT_EXCEEDED', 'RESOURCE_EXHAUSTED')) {
    return new GoogleError('GOOGLE_RATE_LIMITED', `GOOGLE_RATE_LIMITED: Google is throttling ${target.account}; wait and retry.`, {
      retryable: true, retryAfterMs: info.retryAfterMs ?? 5000,
    });
  }
  if (has('storageQuotaExceeded')) {
    return new GoogleError('GOOGLE_STORAGE_FULL', `GOOGLE_STORAGE_FULL: the Google Drive of ${target.account} is full.`);
  }
  if (has('exportSizeLimitExceeded')) {
    return new GoogleError('GOOGLE_FILE_TOO_LARGE', `GOOGLE_FILE_TOO_LARGE: ${target.what} is too large for Google to export in this format.`);
  }
  if (status === 404) {
    return new GoogleError('GOOGLE_NOT_FOUND_OR_NO_ACCESS', `GOOGLE_NOT_FOUND_OR_NO_ACCESS: ${target.what} was not found or is not shared with ${target.account}.${OTHER_ACCOUNT_HINT}`);
  }
  if (status === 403) {
    return new GoogleError('GOOGLE_PERMISSION_DENIED', `GOOGLE_PERMISSION_DENIED: ${target.account} has no ${target.write ? 'edit' : 'read'} access to ${target.what}.${said}${OTHER_ACCOUNT_HINT}`);
  }
  if (status === 400 || status === 409 || status === 412) {
    return new GoogleError('GOOGLE_INVALID_REQUEST', `GOOGLE_INVALID_REQUEST: Google refused the request for ${target.what}.${said}`);
  }
  if (status >= 500) {
    return new GoogleError('GOOGLE_UNAVAILABLE', `GOOGLE_UNAVAILABLE: Google answered HTTP ${status}; retry shortly.`, { retryable: true });
  }
  return new GoogleError('GOOGLE_REQUEST_FAILED', `GOOGLE_REQUEST_FAILED: HTTP ${status} for ${target.what}.${said}`);
}

function grantedScopeOk(scope: unknown): boolean {
  // Google may omit `scope` on refresh; an explicit list must include Drive.
  if (typeof scope !== 'string' || !scope.trim()) return true;
  return scope.trim().split(/\s+/).includes(GOOGLE_DRIVE_SCOPE);
}

function scopeMissing(account: string): GoogleError {
  return new GoogleError('GOOGLE_SCOPE_MISSING', `GOOGLE_SCOPE_MISSING: ${account} did not grant the Google Drive permission; sign in again and tick the Drive checkbox.`);
}

async function postToken(signal: AbortSignal | undefined, options: GoogleProviderOptions, form: URLSearchParams) {
  const res = await send(options.tokenUrlOverride ?? GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: form.toString(),
  }, signal, options.httpTimeoutMs ?? HTTP_TIMEOUT_MS);
  let data: unknown = null;
  try {
    data = parseJson(await readBounded(res, MAX_SMALL_JSON_BYTES, signal, tooLarge));
  } catch (err) {
    if (err instanceof GoogleError && (err.code === 'GOOGLE_CANCELLED' || err.code === 'GOOGLE_TIMEOUT')) throw err;
  }
  return { status: res.status, data: isRecord(data) ? data : null };
}

function authRequired(account: string): GoogleError {
  return new GoogleError('GOOGLE_AUTH_REQUIRED', `GOOGLE_AUTH_REQUIRED: no saved Google sign-in for ${account}; reconnect it in AntiFan → Kết nối ứng dụng.`);
}

function clientRequired(): GoogleError {
  return new GoogleError('GOOGLE_CLIENT_REQUIRED', 'GOOGLE_CLIENT_REQUIRED: import the Google Desktop OAuth client (.json) in AntiFan → Kết nối ứng dụng first.');
}

async function resolveAccessToken(ctx: Ctx, staleToken?: string): Promise<string> {
  const usable = (s: GoogleSlotSecret | null | undefined): s is GoogleSlotSecret =>
    !!s && s.kind === 'google' && typeof s.refreshToken === 'string' && !!s.refreshToken;
  const fresh = (s: GoogleSlotSecret) =>
    !!s.accessToken && s.accessToken !== staleToken && Date.now() < s.expiresAt - REFRESH_LEEWAY_MS;
  const existing = await ctx.store.read<GoogleSlotSecret>(ctx.slotKey);
  if (!usable(existing)) throw authRequired(ctx.account);
  if (fresh(existing)) return existing.accessToken;

  return ctx.store.runSerialized(ctx.slotKey, async gen => {
    ctx.checkGrant();
    const latest = await ctx.store.read<GoogleSlotSecret>(ctx.slotKey);
    if (!usable(latest)) throw authRequired(ctx.account);
    // Another call may have refreshed while this one waited for the slot.
    if (fresh(latest)) return latest.accessToken;
    const client = await ctx.store.read<GmailDesktopClient>(GMAIL_CLIENT_SECRET_KEY);
    if (!client?.clientId) throw clientRequired();
    const form = new URLSearchParams({ client_id: client.clientId, grant_type: 'refresh_token', refresh_token: latest.refreshToken });
    if (client.clientSecret) form.set('client_secret', client.clientSecret);
    const { status, data } = await postToken(ctx.signal, ctx.options, form);
    if (status === 400 || status === 401) {
      throw new GoogleError('GOOGLE_REAUTH_REQUIRED', `GOOGLE_REAUTH_REQUIRED: the Google sign-in of ${ctx.account} expired or was revoked; reconnect it in AntiFan → Kết nối ứng dụng.`);
    }
    const accessToken = str(data?.access_token);
    if (status !== 200 || !accessToken) {
      throw new GoogleError('GOOGLE_REFRESH_FAILED', 'GOOGLE_REFRESH_FAILED: could not renew the Google sign-in; retry.', { retryable: true });
    }
    if (!grantedScopeOk(data?.scope)) throw scopeMissing(ctx.account);
    const expiresIn = typeof data?.expires_in === 'number' && data.expires_in > 0 ? data.expires_in : 3600;
    const refreshToken = str(data?.refresh_token) || latest.refreshToken;
    ctx.checkGrant();
    await ctx.store.write(ctx.slotKey, { ...latest, accessToken, refreshToken, expiresAt: Date.now() + expiresIn * 1000 }, gen);
    return accessToken;
  });
}

function bearer(init: HttpInit, token: string): HttpInit {
  return { ...init, headers: { Accept: 'application/json', ...init.headers, Authorization: `Bearer ${token}` } };
}

/** Sends one authorized request; a 401 renews the token once and resends the same request. */
async function authed(ctx: Ctx, url: string, init: HttpInit): Promise<Response> {
  ctx.checkGrant();
  ctx.token ??= await resolveAccessToken(ctx);
  const timeoutMs = ctx.options.httpTimeoutMs ?? HTTP_TIMEOUT_MS;
  const first = await send(url, bearer(init, ctx.token), ctx.signal, timeoutMs);
  if (first.status !== 401) return first;
  await discard(first);
  ctx.token = await resolveAccessToken(ctx, ctx.token);
  ctx.checkGrant();
  return send(url, bearer(init, ctx.token), ctx.signal, timeoutMs);
}

async function api(ctx: Ctx, url: string, init: HttpInit, target: Omit<Target, 'account'>): Promise<Record<string, unknown>> {
  const res = await authed(ctx, url, init);
  if (!res.ok) throw await failure(res, { account: ctx.account, ...target }, ctx.signal);
  const data = parseJson(await readBounded(res, MAX_JSON_BYTES, ctx.signal, tooLarge));
  return isRecord(data) ? data : {};
}

function jsonBody(body: unknown): Pick<HttpInit, 'headers' | 'body'> {
  return { headers: { 'Content-Type': 'application/json; charset=UTF-8' }, body: JSON.stringify(body) };
}

const GET: HttpInit = { method: 'GET' };

function parseRef(value: string, label: string): { id: string; gid?: number } {
  const raw = value.trim();
  if (ID_RE.test(raw)) return { id: raw };
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw invalid(`${label} must be a Google file id or a docs.google.com / drive.google.com link`);
  }
  if (url.protocol !== 'https:' || (url.hostname !== 'docs.google.com' && url.hostname !== 'drive.google.com')) {
    throw invalid(`${label} must be a Google file id or a docs.google.com / drive.google.com link`);
  }
  const id = /\/(?:d|folders)\/([A-Za-z0-9_-]{10,200})(?:\/|$)/.exec(url.pathname)?.[1] ?? url.searchParams.get('id') ?? '';
  if (!ID_RE.test(id)) throw invalid(`${label} link does not contain a file id`);
  const gid = /(?:^#|[#&])gid=(\d{1,12})(?:&|$)/.exec(url.hash)?.[1] ?? url.searchParams.get('gid') ?? undefined;
  return { id, ...(gid && /^\d{1,12}$/.test(gid) ? { gid: Number(gid) } : {}) };
}

function folderRef(value: string): string {
  return value.trim() === 'root' ? 'root' : parseRef(value, 'folderId').id;
}

function absolutePath(value: string, label: string): string {
  if (!isAbsolute(value) || /^(?:\\\\|\/\/)/.test(value)) throw invalid(`${label} must be an absolute local path (not a network share)`);
  return value;
}

function quoteQ(value: string): string {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

function kindOf(mimeType: string): string {
  return KIND_BY_MIME[mimeType]
    ?? (mimeType.startsWith('image/') ? 'image' : mimeType.startsWith('video/') ? 'video' : mimeType.startsWith('audio/') ? 'audio' : 'file');
}

function fileView(raw: Record<string, unknown>) {
  const id = str(raw.id);
  const mimeType = str(raw.mimeType);
  const owners = Array.isArray(raw.owners) ? raw.owners : [];
  const owner = isRecord(owners[0]) && typeof owners[0].emailAddress === 'string' ? owners[0].emailAddress : undefined;
  const size = num(raw.size);
  const md5Checksum = typeof raw.md5Checksum === 'string' && raw.md5Checksum ? raw.md5Checksum : undefined;
  return {
    id,
    name: str(raw.name),
    type: kindOf(mimeType),
    mimeType,
    ...(typeof raw.modifiedTime === 'string' ? { modifiedTime: raw.modifiedTime } : {}),
    ...(size !== undefined ? { size } : {}),
    ...(md5Checksum ? { md5Checksum } : {}),
    link: str(raw.webViewLink) || `https://drive.google.com/open?id=${id}`,
    ...(owner ? { owner } : {}),
    ...(Array.isArray(raw.parents) ? { parents: raw.parents.filter((p): p is string => typeof p === 'string') } : {}),
  };
}

interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  link: string;
}

async function resolveFile(ctx: Ctx, ref: string, label = 'fileId'): Promise<DriveFile> {
  const read = async (id: string) => api(ctx, `${ctx.ep.drive}/files/${id}?${new URLSearchParams({
    fields: 'id,name,mimeType,webViewLink,shortcutDetails(targetId)', supportsAllDrives: 'true',
  })}`, GET, { what: `file ${id}` });
  const { id } = parseRef(ref, label);
  let meta = await read(id);
  // Follow one shortcut hop to the file it points at.
  if (meta.mimeType === SHORTCUT_MIME && isRecord(meta.shortcutDetails) && typeof meta.shortcutDetails.targetId === 'string'
      && ID_RE.test(meta.shortcutDetails.targetId)) {
    meta = await read(meta.shortcutDetails.targetId);
  }
  const fileId = str(meta.id) || id;
  return { id: fileId, name: str(meta.name), mimeType: str(meta.mimeType), link: str(meta.webViewLink) || `https://drive.google.com/open?id=${fileId}` };
}

async function listFiles(ctx: Ctx, query: { q: string; orderBy?: string; pageSize: number; pageToken?: string }, what: string) {
  const qs = new URLSearchParams({
    q: query.q,
    pageSize: String(query.pageSize),
    fields: `nextPageToken,incompleteSearch,files(${FILE_FIELDS})`,
    supportsAllDrives: 'true',
    includeItemsFromAllDrives: 'true',
    corpora: 'allDrives',
  });
  if (query.orderBy) qs.set('orderBy', query.orderBy);
  if (query.pageToken) qs.set('pageToken', query.pageToken);
  const data = await api(ctx, `${ctx.ep.drive}/files?${qs}`, GET, { what });
  return {
    account: ctx.account,
    files: (Array.isArray(data.files) ? data.files : []).filter(isRecord).map(fileView),
    ...(typeof data.nextPageToken === 'string' ? { nextPageToken: data.nextPageToken } : {}),
    ...(data.incompleteSearch === true ? { incompleteSearch: true } : {}),
  };
}

async function uploadResumable(
  ctx: Ctx,
  upload: { fileId?: string; metadata: Record<string, unknown>; body: Buffer; contentType: string; what: string },
): Promise<Record<string, unknown>> {
  const target = { account: ctx.account, what: upload.what, write: true };
  const qs = new URLSearchParams({ uploadType: 'resumable', supportsAllDrives: 'true', fields: FILE_FIELDS });
  const session = await authed(ctx, upload.fileId ? `${ctx.ep.upload}/files/${upload.fileId}?${qs}` : `${ctx.ep.upload}/files?${qs}`, {
    method: upload.fileId ? 'PATCH' : 'POST',
    headers: {
      'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Type': upload.contentType,
      'X-Upload-Content-Length': String(upload.body.byteLength),
    },
    body: JSON.stringify(upload.metadata),
  });
  if (!session.ok) throw await failure(session, target, ctx.signal);
  const location = session.headers.get('location') ?? '';
  await discard(session);
  let sessionUrl: URL | undefined;
  try {
    sessionUrl = new URL(location);
  } catch {
    sessionUrl = undefined;
  }
  // The bearer token only ever goes back to the upload origin it came from.
  if (!sessionUrl || sessionUrl.origin !== new URL(ctx.ep.upload).origin) {
    throw new GoogleError('GOOGLE_UPLOAD_FAILED', 'GOOGLE_UPLOAD_FAILED: Google did not open an upload session; retry.', { retryable: true });
  }
  const res = await authed(ctx, sessionUrl.href, {
    method: 'PUT', headers: { 'Content-Type': upload.contentType }, body: upload.body, timeoutMs: TRANSFER_TIMEOUT_MS,
  });
  if (!res.ok) throw await failure(res, target, ctx.signal);
  const data = parseJson(await readBounded(res, MAX_SMALL_JSON_BYTES, ctx.signal, tooLarge));
  return isRecord(data) ? data : {};
}

function safeFileName(name: string, ext: string): string {
  let base = name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '').slice(0, 180) || 'download';
  if (/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\..*)?$/i.test(base)) base = `_${base}`;
  return ext && !base.toLowerCase().endsWith(ext) ? `${base}${ext}` : base;
}

async function streamToFile(res: Response, dest: string, signal: AbortSignal | undefined): Promise<number> {
  const fileTooLarge = () => new GoogleError('GOOGLE_FILE_TOO_LARGE', 'GOOGLE_FILE_TOO_LARGE: the file is over the 512 MB download limit.');
  const declared = res.headers.get('content-length');
  if (declared !== null && Number(declared) > MAX_DOWNLOAD_BYTES) {
    await discard(res);
    throw fileTooLarge();
  }
  const part = `${dest}.${randomUUID().slice(0, 8)}.part`;
  const handle = await open(part, 'wx');
  let bytes = 0;
  try {
    if (res.body) {
      const reader = res.body.getReader();
      try {
        for (;;) {
          let chunk: ReadableStreamReadResult<Uint8Array>;
          try {
            chunk = await reader.read();
          } catch (err) {
            throw transportError(err, signal);
          }
          if (chunk.done) break;
          bytes += chunk.value.byteLength;
          if (bytes > MAX_DOWNLOAD_BYTES) {
            await reader.cancel().catch(() => undefined);
            throw fileTooLarge();
          }
          await handle.write(chunk.value);
        }
      } finally {
        reader.releaseLock();
      }
    }
    await handle.close();
    await rename(part, dest);
    return bytes;
  } catch (err) {
    await handle.close().catch(() => undefined);
    await rm(part, { force: true }).catch(() => undefined);
    throw err;
  }
}

function columnNumber(letters: string): number {
  let n = 0;
  for (const ch of letters.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n;
}

function columnName(n: number): string {
  let out = '';
  for (let rest = n; rest > 0; rest = Math.floor((rest - 1) / 26)) out = String.fromCharCode(65 + ((rest - 1) % 26)) + out;
  return out;
}

function quoteTab(title: string): string {
  return `'${title.replace(/'/g, "''")}'`;
}

/** Splits `'My tab'!B2:C9` into its tab and A1 part; the A1 part never contains `!`. */
function splitTab(range: string): { tab?: string; a1: string } {
  const bang = range.lastIndexOf('!');
  if (bang === -1) return { a1: range };
  let tab = range.slice(0, bang);
  if (tab.length >= 2 && tab.startsWith("'") && tab.endsWith("'")) tab = tab.slice(1, -1).replace(/''/g, "'");
  return { tab, a1: range.slice(bang + 1) };
}

function parseA1(a1: string) {
  const m = A1_RE.exec(a1);
  if (!m || (!m[1] && !m[2])) return null;
  return {
    c1: m[1]?.toUpperCase(),
    r1: m[2] ? Number(m[2]) : undefined,
    c2: m[3]?.toUpperCase(),
    r2: m[4] ? Number(m[4]) : undefined,
    hasEnd: a1.includes(':'),
  };
}

interface TabInfo {
  title: string;
  sheetId: number;
  index: number;
  rows: number;
  cols: number;
  hidden: boolean;
}

async function spreadsheetMeta(ctx: Ctx, id: string): Promise<{ title: string; tabs: TabInfo[] }> {
  const fields = 'properties(title),sheets(properties(sheetId,title,index,hidden,gridProperties(rowCount,columnCount)))';
  const data = await api(ctx, `${ctx.ep.sheets}/spreadsheets/${id}?${new URLSearchParams({ fields })}`, GET, { what: `spreadsheet ${id}` });
  const tabs = (Array.isArray(data.sheets) ? data.sheets : []).flatMap((sheet): TabInfo[] => {
    const p = isRecord(sheet) && isRecord(sheet.properties) ? sheet.properties : undefined;
    if (!p || typeof p.title !== 'string') return [];
    const grid = isRecord(p.gridProperties) ? p.gridProperties : {};
    return [{
      title: p.title,
      sheetId: typeof p.sheetId === 'number' ? p.sheetId : 0,
      index: typeof p.index === 'number' ? p.index : 0,
      rows: typeof grid.rowCount === 'number' ? grid.rowCount : 0,
      cols: typeof grid.columnCount === 'number' ? grid.columnCount : 0,
      hidden: p.hidden === true,
    }];
  }).sort((a, b) => a.index - b.index);
  return { title: isRecord(data.properties) ? str(data.properties.title) : '', tabs };
}

function pickTab(tabs: TabInfo[], want: { title?: string; gid?: number }, spreadsheetId: string): TabInfo {
  const found = want.title !== undefined
    ? tabs.find(t => t.title === want.title)
    : want.gid !== undefined
      ? tabs.find(t => t.sheetId === want.gid)
      : tabs.find(t => !t.hidden) ?? tabs[0];
  if (!found) {
    const named = want.title !== undefined ? `tab "${want.title}"` : `gid ${want.gid}`;
    throw new GoogleError('GOOGLE_TAB_NOT_FOUND', `GOOGLE_TAB_NOT_FOUND: ${named} is not in spreadsheet ${spreadsheetId}; tabs: ${tabs.map(t => t.title).join(', ')}`, {
      tabs: tabs.map(t => t.title),
    });
  }
  return found;
}

type Render = 'FORMATTED_VALUE' | 'UNFORMATTED_VALUE' | 'FORMULA';

async function valuesGet(ctx: Ctx, id: string, range: string, render: Render): Promise<{ range: string; values: unknown[][] }> {
  const qs = new URLSearchParams({ majorDimension: 'ROWS', valueRenderOption: render });
  if (render !== 'FORMATTED_VALUE') qs.set('dateTimeRenderOption', 'FORMATTED_STRING');
  const data = await api(ctx, `${ctx.ep.sheets}/spreadsheets/${id}/values/${encodeURIComponent(range)}?${qs}`, GET, {
    what: `spreadsheet ${id} range ${range}`,
  });
  return {
    range: str(data.range) || range,
    values: (Array.isArray(data.values) ? data.values : []).map(row => (Array.isArray(row) ? row : [])),
  };
}

function boundRows(values: unknown[][], maxCells: number): { kept: unknown[][]; truncated: boolean } {
  const kept: unknown[][] = [];
  let cells = 0;
  for (const row of values) {
    const width = Math.max(1, row.length);
    if (cells + width > maxCells) {
      if (!kept.length) kept.push(row.slice(0, maxCells));
      return { kept, truncated: true };
    }
    kept.push(row);
    cells += width;
  }
  return { kept, truncated: false };
}

function grid(values: unknown, rows: number, cols: number): unknown[][] {
  const src = Array.isArray(values) ? values : [];
  return Array.from({ length: rows }, (_, r) => {
    const row = Array.isArray(src[r]) ? src[r] as unknown[] : [];
    return Array.from({ length: cols }, (_, c) => row[c] ?? '');
  });
}

function cellText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  return String(value);
}

function sameCell(a: unknown, b: unknown): boolean {
  const x = cellText(a);
  const y = cellText(b);
  if (x === y) return true;
  return x.trim() !== '' && y.trim() !== '' && Number.isFinite(Number(x)) && Number.isFinite(Number(y)) && Number(x) === Number(y);
}

/** A leading apostrophe only marks text in Sheets: a write may consume it and a FORMULA read-back may show it. */
function sameWritten(sent: unknown, after: unknown): boolean {
  if (sameCell(sent, after)) return true;
  const x = cellText(sent);
  const y = cellText(after);
  return x === `'${y}` || y === `'${x}`;
}

const NAME = z.string().min(1).max(255).regex(NO_CTRL);
const FILE_REF = z.string().min(10).max(2048).regex(NO_CTRL);
const FOLDER_REF = z.string().min(1).max(2048).regex(NO_CTRL).describe("Folder id or link; 'root' is My Drive.");
const LOCAL_PATH = z.string().min(3).max(1024).regex(NO_CTRL);
const TAB = z.string().min(1).max(100).regex(NO_CTRL);
const PAGE_TOKEN = z.string().min(1).max(1024).regex(NO_CTRL);
const ORDER = z.enum(['folder,name', 'name', 'modifiedTime desc', 'createdTime desc']);
const CELL = z.union([z.string().max(50_000), z.number(), z.boolean(), z.null()]);

const statusArgs = z.strictObject({});
const listArgs = z.strictObject({
  folderId: FOLDER_REF.optional(),
  pageSize: z.number().int().min(1).max(200).optional(),
  pageToken: PAGE_TOKEN.optional(),
  orderBy: ORDER.optional(),
});
const searchArgs = z.strictObject({
  name: z.string().min(1).max(200).regex(NO_CTRL).optional().describe('Name contains this text.'),
  text: z.string().min(1).max(200).regex(NO_CTRL).optional().describe('Full text (content or name) contains this text.'),
  type: z.enum(['folder', 'doc', 'sheet', 'slide', 'form', 'pdf', 'image', 'video']).optional(),
  folderId: FOLDER_REF.optional(),
  sharedWithMe: z.boolean().optional(),
  q: z.string().min(1).max(500).regex(NO_CTRL).optional().describe('Extra raw Drive query, ANDed with the other filters.'),
  pageSize: z.number().int().min(1).max(200).optional(),
  pageToken: PAGE_TOKEN.optional(),
  orderBy: ORDER.optional(),
});
const getArgs = z.strictObject({
  fileId: FILE_REF.describe('File id or Drive/Docs link.'),
});
const readArgs = z.strictObject({
  fileId: FILE_REF.describe('File id or Drive/Docs link.'),
  format: z.enum(['markdown', 'text', 'html', 'csv']).optional().describe('Docs: markdown (default), text or html. Sheets: csv. Slides: text.'),
  offset: z.number().int().min(0).optional(),
  maxChars: z.number().int().min(100).max(200_000).optional(),
});
const downloadArgs = z.strictObject({
  fileId: FILE_REF,
  path: LOCAL_PATH.describe('Absolute local file path, or an existing folder to keep the Drive name.'),
  format: z.enum(['pdf', 'docx', 'xlsx', 'pptx', 'csv', 'tsv', 'md', 'txt', 'html', 'odt', 'ods', 'odp', 'rtf', 'epub', 'png', 'jpg', 'svg']).optional()
    .describe('Export format for Google Docs/Sheets/Slides/Drawings (default docx/xlsx/pptx/png).'),
  overwrite: z.boolean().optional(),
});
const uploadArgs = z.strictObject({
  path: LOCAL_PATH.describe('Absolute local file path (up to 50 MB).'),
  folderId: FOLDER_REF.optional(),
  name: NAME.optional(),
  convert: z.boolean().optional().describe('Convert .docx/.md/.txt/.html to a Google Doc, .xlsx/.csv to a Sheet, .pptx to Slides.'),
  mimeType: z.string().regex(/^[a-z]+\/[a-z0-9.+-]{1,100}$/i).optional(),
  replaceFileId: FILE_REF.optional().describe('Upload as a new version of this existing file instead of creating one.'),
});
const mkdirArgs = z.strictObject({
  name: NAME,
  parentId: FOLDER_REF.optional(),
  reuseExisting: z.boolean().optional().describe('Return an existing folder with the same name (default true).'),
});
const moveArgs = z.strictObject({
  fileId: FILE_REF,
  folderId: FOLDER_REF.optional(),
  name: NAME.optional().describe('New name.'),
});
const shareArgs = z.strictObject({
  fileId: FILE_REF,
  type: z.enum(['user', 'anyone']),
  email: z.string().max(254).regex(EMAIL_RE).optional(),
  role: z.enum(['reader', 'commenter', 'writer']),
  notify: z.boolean().optional().describe('Email the user (default false).'),
});
const sheetsReadArgs = z.strictObject({
  spreadsheetId: FILE_REF.describe('Spreadsheet id or link; a link with #gid= selects that tab.'),
  tab: TAB.optional(),
  range: z.string().min(1).max(300).regex(NO_CTRL).optional().describe("A1 range such as A1:D50, B:B or 'Tab'!A1:C9."),
  render: z.enum(['formatted', 'unformatted', 'formula']).optional(),
  maxCells: z.number().int().min(1).max(10_000).optional(),
});
const sheetsWriteArgs = z.strictObject({
  spreadsheetId: FILE_REF,
  range: z.string().min(2).max(300).regex(NO_CTRL).describe("Start cell or range, e.g. B5, B5:D9 or 'Tab'!B5."),
  tab: TAB.optional(),
  values: z.array(z.array(CELL).min(1).max(500)).min(1).max(2000).describe('Rows of cells; null leaves a cell unchanged.'),
  input: z.enum(['raw', 'user_entered']).optional().describe('raw (default) stores text as-is; user_entered parses formulas, numbers and dates.'),
  expectBefore: z.array(z.array(CELL).max(500)).max(2000).optional()
    .describe('Formatted values the cells must hold before writing; null skips a cell.'),
  maxCells: z.number().int().min(1).max(2000).optional(),
});
const addTabArgs = z.strictObject({
  spreadsheetId: FILE_REF,
  title: TAB,
  rows: z.number().int().min(1).max(100_000).optional(),
  cols: z.number().int().min(1).max(500).optional(),
});
const docsCreateArgs = z.strictObject({
  title: NAME,
  markdown: z.string().max(1_000_000).optional(),
  text: z.string().max(1_000_000).optional(),
  folderId: FOLDER_REF.optional(),
});
const docsReplaceArgs = z.strictObject({
  docId: FILE_REF,
  markdown: z.string().min(1).max(1_000_000),
});
const docsAppendArgs = z.strictObject({
  docId: FILE_REF,
  text: z.string().min(1).max(200_000),
});

async function probeApi(ctx: Ctx, url: string): Promise<{ enabled: boolean | null; activationUrl?: string }> {
  const res = await authed(ctx, url, GET);
  if (res.ok) {
    await discard(res);
    return { enabled: true };
  }
  const info = await errorInfo(res, ctx.signal);
  if (info.reasons.has('SERVICE_DISABLED') || info.reasons.has('accessNotConfigured')) {
    return { enabled: false, ...(info.activationUrl ? { activationUrl: info.activationUrl } : {}) };
  }
  // A made-up id is refused only after the API itself accepted the call.
  return { enabled: res.status === 400 || res.status === 404 ? true : null };
}

async function googleStatus(ctx: Ctx) {
  const about = await api(ctx, `${ctx.ep.drive}/about?${new URLSearchParams({
    fields: 'user(emailAddress,displayName),storageQuota(limit,usage)',
  })}`, GET, { what: 'Google Drive' });
  const user = isRecord(about.user) ? about.user : {};
  const email = str(user.emailAddress).trim().toLowerCase();
  if (email !== ctx.account) {
    throw new GoogleError('GOOGLE_ACCOUNT_CHANGED', `GOOGLE_ACCOUNT_CHANGED: this slot now signs in as ${email || 'an unknown account'}, not ${ctx.account}; reconnect it.`);
  }
  const [sheets, docs] = await Promise.all([
    probeApi(ctx, `${ctx.ep.sheets}/spreadsheets/antifan-api-probe?fields=spreadsheetId`),
    probeApi(ctx, `${ctx.ep.docs}/documents/antifan-api-probe?fields=documentId`),
  ]);
  const quota = isRecord(about.storageQuota) ? about.storageQuota : {};
  const usage = num(quota.usage);
  const limit = num(quota.limit);
  return {
    account: email,
    ...(typeof user.displayName === 'string' ? { displayName: user.displayName } : {}),
    storage: { ...(usage !== undefined ? { usageBytes: usage } : {}), ...(limit !== undefined ? { limitBytes: limit } : {}) },
    apis: { drive: { enabled: true }, sheets, docs },
  };
}

async function driveList(ctx: Ctx, args: z.infer<typeof listArgs>) {
  const folder = folderRef(args.folderId ?? 'root');
  return listFiles(ctx, {
    q: `${quoteQ(folder)} in parents and trashed = false`,
    orderBy: args.orderBy ?? 'folder,name',
    pageSize: args.pageSize ?? 50,
    pageToken: args.pageToken,
  }, `folder ${folder}`);
}

async function driveSearch(ctx: Ctx, args: z.infer<typeof searchArgs>) {
  const parts = ['trashed = false'];
  if (args.name) parts.push(`name contains ${quoteQ(args.name)}`);
  if (args.text) parts.push(`fullText contains ${quoteQ(args.text)}`);
  if (args.type) parts.push(TYPE_CLAUSE[args.type]);
  if (args.folderId) parts.push(`${quoteQ(folderRef(args.folderId))} in parents`);
  if (args.sharedWithMe) parts.push('sharedWithMe = true');
  if (args.q) parts.push(`(${args.q})`);
  return listFiles(ctx, {
    q: parts.join(' and '),
    // Drive ranks full-text matches by relevance and refuses another order.
    orderBy: args.text ? undefined : args.orderBy ?? 'modifiedTime desc',
    pageSize: args.pageSize ?? 25,
    pageToken: args.pageToken,
  }, 'Drive search');
}

async function driveGet(ctx: Ctx, args: z.infer<typeof getArgs>) {
  const read = async (id: string) => api(ctx, `${ctx.ep.drive}/files/${id}?${new URLSearchParams({
    fields: `${FILE_FIELDS},shortcutDetails(targetId)`, supportsAllDrives: 'true',
  })}`, GET, { what: `file ${id}` });
  const { id } = parseRef(args.fileId, 'fileId');
  let meta = await read(id);
  if (meta.mimeType === SHORTCUT_MIME && isRecord(meta.shortcutDetails) && typeof meta.shortcutDetails.targetId === 'string'
      && ID_RE.test(meta.shortcutDetails.targetId)) {
    meta = await read(meta.shortcutDetails.targetId);
  }
  return fileView(meta);
}

async function driveRead(ctx: Ctx, args: z.infer<typeof readArgs>) {
  const file = await resolveFile(ctx, args.fileId);
  const exportUrl = (mime: string) => `${ctx.ep.drive}/files/${file.id}/export?${new URLSearchParams({ mimeType: mime })}`;
  let url: string;
  let format: string;
  if (file.mimeType === DOC_MIME) {
    format = args.format ?? 'markdown';
    const mime = ({ markdown: 'text/markdown', text: 'text/plain', html: 'text/html' } as Record<string, string>)[format];
    if (!mime) throw invalid('a Google Doc reads as markdown, text or html');
    url = exportUrl(mime);
  } else if (file.mimeType === SHEET_MIME) {
    format = args.format ?? 'csv';
    if (format !== 'csv') throw invalid('a Google Sheet reads as csv here; use sheets.read for tabs and ranges');
    url = exportUrl('text/csv');
  } else if (file.mimeType === SLIDE_MIME) {
    format = args.format ?? 'text';
    if (format !== 'text') throw invalid('Google Slides read as text');
    url = exportUrl('text/plain');
  } else if (TEXT_MEDIA.test(file.mimeType)) {
    if (args.format) throw invalid('format applies to Google Docs, Sheets and Slides only');
    format = 'raw';
    url = `${ctx.ep.drive}/files/${file.id}?alt=media&supportsAllDrives=true`;
  } else {
    throw new GoogleError('GOOGLE_UNSUPPORTED_TYPE', `GOOGLE_UNSUPPORTED_TYPE: ${file.name} is ${file.mimeType || 'a binary file'}; use drive.download to save it locally.`);
  }
  const res = await authed(ctx, url, { method: 'GET', timeoutMs: TRANSFER_TIMEOUT_MS });
  if (!res.ok) throw await failure(res, { account: ctx.account, what: `file ${file.id}` }, ctx.signal);
  const bytes = await readBounded(res, MAX_TEXT_BYTES, ctx.signal, () => new GoogleError(
    'GOOGLE_FILE_TOO_LARGE', `GOOGLE_FILE_TOO_LARGE: ${file.name} is over 10 MB as text; use drive.download.`,
  ));
  const text = bytes.toString('utf8').replace(/^\uFEFF/, '');
  const offset = Math.min(args.offset ?? 0, text.length);
  const chunk = text.slice(offset, offset + (args.maxChars ?? 20_000));
  const end = offset + chunk.length;
  return {
    id: file.id,
    name: file.name,
    mimeType: file.mimeType,
    format,
    link: file.link,
    totalChars: text.length,
    offset,
    text: chunk,
    truncated: end < text.length,
    ...(end < text.length ? { nextOffset: end } : {}),
    ...(file.mimeType === SHEET_MIME ? { note: 'CSV of the first tab only; use sheets.read for other tabs and ranges.' } : {}),
  };
}

async function driveDownload(ctx: Ctx, args: z.infer<typeof downloadArgs>) {
  const target = absolutePath(args.path, 'path');
  const file = await resolveFile(ctx, args.fileId);
  const exports = EXPORT_MIME[file.mimeType];
  let url: string;
  let format: string | undefined;
  if (exports) {
    format = args.format ?? DEFAULT_EXPORT[file.mimeType]!;
    const mime = exports[format];
    if (!mime) throw invalid(`${file.name} exports as ${Object.keys(exports).join(', ')}`);
    url = `${ctx.ep.drive}/files/${file.id}/export?${new URLSearchParams({ mimeType: mime })}`;
  } else if (file.mimeType.startsWith('application/vnd.google-apps.')) {
    throw new GoogleError('GOOGLE_UNSUPPORTED_TYPE', `GOOGLE_UNSUPPORTED_TYPE: ${file.name} (${file.mimeType}) cannot be downloaded.`);
  } else {
    if (args.format) throw invalid('format applies to Google Docs, Sheets, Slides and Drawings only');
    url = `${ctx.ep.drive}/files/${file.id}?alt=media&supportsAllDrives=true`;
  }
  const existing = await stat(target).catch(() => null);
  const dest = existing?.isDirectory() ? join(target, safeFileName(file.name, format ? `.${format}` : '')) : target;
  if (!existing?.isDirectory()) await mkdir(dirname(target), { recursive: true });
  if (!args.overwrite && await stat(dest).then(() => true, () => false)) {
    throw new GoogleError('GOOGLE_FILE_EXISTS', `GOOGLE_FILE_EXISTS: ${dest} already exists; pass overwrite: true to replace it.`);
  }
  const res = await authed(ctx, url, { method: 'GET', timeoutMs: TRANSFER_TIMEOUT_MS });
  if (!res.ok) throw await failure(res, { account: ctx.account, what: `file ${file.id}` }, ctx.signal);
  const bytes = await streamToFile(res, dest, ctx.signal);
  return { id: file.id, name: file.name, mimeType: file.mimeType, path: dest, bytes, ...(format ? { format } : {}) };
}

async function enrichBinaryUploadMetadata(
  ctx: Ctx,
  file: Record<string, unknown>,
  convertedToGoogleApp: boolean,
): Promise<Record<string, unknown>> {
  const id = str(file.id);
  const mimeType = str(file.mimeType);
  if (convertedToGoogleApp || !id || mimeType.startsWith('application/vnd.google-apps.')) {
    return file;
  }
  const hasMd5 = typeof file.md5Checksum === 'string' && file.md5Checksum.length > 0;
  const hasSize = num(file.size) !== undefined;
  if (hasMd5 && hasSize) return file;
  const fetched = await api(ctx, `${ctx.ep.drive}/files/${id}?${new URLSearchParams({
    fields: 'md5Checksum,size', supportsAllDrives: 'true',
  })}`, GET, { what: `file ${id}` });
  return {
    ...file,
    ...(typeof fetched.md5Checksum === 'string' && fetched.md5Checksum ? { md5Checksum: fetched.md5Checksum } : {}),
    ...(num(fetched.size) !== undefined ? { size: fetched.size } : {}),
  };
}

async function driveUpload(ctx: Ctx, args: z.infer<typeof uploadArgs>) {
  const source = absolutePath(args.path, 'path');
  const info = await lstat(source).catch(() => null);
  if (!info) throw invalid(`${source} does not exist`);
  if (info.isSymbolicLink() || !info.isFile()) throw invalid(`${source} is not a regular file`);
  if (info.size > MAX_UPLOAD_BYTES) {
    throw new GoogleError('GOOGLE_FILE_TOO_LARGE', `GOOGLE_FILE_TOO_LARGE: ${source} is over the 50 MB upload limit.`);
  }
  if (args.replaceFileId && args.folderId) throw invalid('replaceFileId keeps the file where it is; omit folderId');
  const ext = extname(source).toLowerCase();
  const googleMime = args.convert && !args.replaceFileId ? CONVERT_BY_EXT[ext] : undefined;
  if (args.convert && !args.replaceFileId && !googleMime) throw invalid(`${ext || 'this file'} cannot be converted to a Google Doc, Sheet or Slides`);
  const body = await readFile(source);
  if (body.byteLength > MAX_UPLOAD_BYTES) {
    throw new GoogleError('GOOGLE_FILE_TOO_LARGE', `GOOGLE_FILE_TOO_LARGE: ${source} is over the 50 MB upload limit.`);
  }
  const contentType = args.mimeType ?? MIME_BY_EXT[ext] ?? 'application/octet-stream';
  if (args.replaceFileId) {
    const { id } = parseRef(args.replaceFileId, 'replaceFileId');
    const uploaded = await uploadResumable(ctx, { fileId: id, metadata: args.name ? { name: args.name } : {}, body, contentType, what: `file ${id}` });
    const file = await enrichBinaryUploadMetadata(ctx, uploaded, false);
    return { ...fileView(file), bytes: body.byteLength, replaced: true };
  }
  const parent = folderRef(args.folderId ?? 'root');
  const name = args.name ?? (googleMime ? basename(source, extname(source)) : basename(source));
  const uploaded = await uploadResumable(ctx, {
    metadata: { name, parents: [parent], ...(googleMime ? { mimeType: googleMime } : {}) },
    body,
    contentType,
    what: `folder ${parent}`,
  });
  const file = await enrichBinaryUploadMetadata(ctx, uploaded, Boolean(googleMime));
  return { ...fileView(file), bytes: body.byteLength, created: true };
}

async function driveMkdir(ctx: Ctx, args: z.infer<typeof mkdirArgs>) {
  const parent = folderRef(args.parentId ?? 'root');
  if (args.reuseExisting !== false) {
    const found = await listFiles(ctx, {
      q: `name = ${quoteQ(args.name)} and mimeType = '${FOLDER_MIME}' and ${quoteQ(parent)} in parents and trashed = false`,
      pageSize: 1,
    }, `folder ${parent}`);
    if (found.files[0]) return { ...found.files[0], created: false };
  }
  const data = await api(ctx, `${ctx.ep.drive}/files?${new URLSearchParams({ supportsAllDrives: 'true', fields: FILE_FIELDS })}`, {
    method: 'POST', ...jsonBody({ name: args.name, mimeType: FOLDER_MIME, parents: [parent] }),
  }, { what: `folder ${parent}`, write: true });
  return { ...fileView(data), created: true };
}

async function driveMove(ctx: Ctx, args: z.infer<typeof moveArgs>) {
  if (!args.folderId && !args.name) throw invalid('pass folderId, name or both');
  const { id } = parseRef(args.fileId, 'fileId');
  const qs = new URLSearchParams({ supportsAllDrives: 'true', fields: FILE_FIELDS });
  if (args.folderId) {
    let folder = folderRef(args.folderId);
    // A file's parents list the real root id, never the 'root' alias.
    if (folder === 'root') {
      folder = str((await api(ctx, `${ctx.ep.drive}/files/root?fields=id`, GET, { what: 'My Drive' })).id) || 'root';
    }
    const current = await api(ctx, `${ctx.ep.drive}/files/${id}?${new URLSearchParams({ fields: 'parents', supportsAllDrives: 'true' })}`, GET, {
      what: `file ${id}`,
    });
    const parents = Array.isArray(current.parents) ? current.parents.filter((p): p is string => typeof p === 'string') : [];
    if (!parents.includes(folder)) qs.set('addParents', folder);
    const remove = parents.filter(p => p !== folder);
    if (remove.length) qs.set('removeParents', remove.join(','));
  }
  const data = await api(ctx, `${ctx.ep.drive}/files/${id}?${qs}`, {
    method: 'PATCH', ...jsonBody(args.name ? { name: args.name } : {}),
  }, { what: `file ${id}`, write: true });
  return fileView(data);
}

async function driveShare(ctx: Ctx, args: z.infer<typeof shareArgs>) {
  const { id } = parseRef(args.fileId, 'fileId');
  if (args.type === 'user' && !args.email) throw invalid('type user needs email');
  if (args.type === 'anyone' && args.email) throw invalid('type anyone takes no email');
  if (args.type === 'anyone' && args.role === 'writer') throw invalid('anyone with the link can be reader or commenter, never writer');
  const qs = new URLSearchParams({ supportsAllDrives: 'true', fields: 'id,type,role,emailAddress' });
  if (args.type === 'user') qs.set('sendNotificationEmail', String(args.notify === true));
  const permission = await api(ctx, `${ctx.ep.drive}/files/${id}/permissions?${qs}`, {
    method: 'POST',
    ...jsonBody(args.type === 'user'
      ? { type: 'user', role: args.role, emailAddress: args.email }
      : { type: 'anyone', role: args.role, allowFileDiscovery: false }),
  }, { what: `file ${id}`, write: true });
  const meta = await api(ctx, `${ctx.ep.drive}/files/${id}?${new URLSearchParams({ fields: 'id,name,webViewLink', supportsAllDrives: 'true' })}`, GET, {
    what: `file ${id}`,
  });
  return {
    id,
    name: str(meta.name),
    link: str(meta.webViewLink) || `https://drive.google.com/open?id=${id}`,
    permission: { id: str(permission.id), type: args.type, role: args.role, ...(args.email ? { email: args.email } : {}) },
  };
}

const RENDER: Record<'formatted' | 'unformatted' | 'formula', Render> = {
  formatted: 'FORMATTED_VALUE',
  unformatted: 'UNFORMATTED_VALUE',
  formula: 'FORMULA',
};

async function sheetsRead(ctx: Ctx, args: z.infer<typeof sheetsReadArgs>) {
  const ref = parseRef(args.spreadsheetId, 'spreadsheetId');
  const split = args.range ? splitTab(args.range.trim()) : { a1: '' };
  if (split.tab !== undefined && args.tab !== undefined && split.tab !== args.tab) throw invalid('range names a different tab than tab');
  if (split.a1 && !parseA1(split.a1)) throw invalid(`range "${args.range}" is not A1 notation (e.g. A1:D20, B:B, 2:5)`);
  const meta = await spreadsheetMeta(ctx, ref.id);
  const wanted = split.tab ?? args.tab;
  const tab = pickTab(meta.tabs, wanted !== undefined ? { title: wanted } : ref.gid !== undefined ? { gid: ref.gid } : {}, ref.id);
  const maxCells = args.maxCells ?? 2000;
  const prefix = quoteTab(tab.title);
  let a1 = split.a1;
  let windowRows = 0;
  if (!a1 && tab.rows * tab.cols > WHOLE_TAB_CELL_LIMIT) {
    // A huge grid is read one bounded window at a time instead of all at once.
    windowRows = Math.max(1, Math.min(tab.rows, Math.floor(maxCells / Math.max(1, tab.cols))));
    a1 = `A1:${columnName(Math.max(1, tab.cols))}${windowRows}`;
  }
  const got = await valuesGet(ctx, ref.id, a1 ? `${prefix}!${a1}` : prefix, RENDER[args.render ?? 'formatted']);
  const { kept, truncated } = boundRows(got.values, maxCells);
  const span = parseA1(splitTab(got.range).a1);
  let nextRange: string | undefined;
  if (truncated && span) {
    nextRange = `${prefix}!${span.c1 ?? 'A'}${(span.r1 ?? 1) + kept.length}:${span.c2 ?? span.c1 ?? columnName(Math.max(1, tab.cols))}${span.r2 ?? ''}`;
  } else if (windowRows && windowRows < tab.rows) {
    nextRange = `${prefix}!A${windowRows + 1}:${columnName(Math.max(1, tab.cols))}${Math.min(tab.rows, windowRows * 2)}`;
  }
  return {
    spreadsheetId: ref.id,
    title: meta.title,
    tab: tab.title,
    sheetId: tab.sheetId,
    range: got.range,
    values: kept,
    rows: kept.length,
    truncated: nextRange !== undefined || truncated,
    ...(nextRange ? { nextRange } : {}),
    tabs: meta.tabs.map(t => ({ title: t.title, sheetId: t.sheetId, rows: t.rows, cols: t.cols, ...(t.hidden ? { hidden: true } : {}) })),
  };
}

async function sheetsWrite(ctx: Ctx, args: z.infer<typeof sheetsWriteArgs>) {
  const ref = parseRef(args.spreadsheetId, 'spreadsheetId');
  const split = splitTab(args.range.trim());
  if (split.tab !== undefined && args.tab !== undefined && split.tab !== args.tab) throw invalid('range names a different tab than tab');
  const span = parseA1(split.a1);
  if (!span?.c1 || !span.r1) throw invalid('range must start at a cell such as B5 or B5:D9');
  const rows = args.values.length;
  const cols = Math.max(...args.values.map(row => row.length));
  const maxCells = args.maxCells ?? 50;
  if (rows * cols > maxCells) {
    throw new GoogleError('GOOGLE_WRITE_TOO_LARGE', `GOOGLE_WRITE_TOO_LARGE: ${rows}×${cols} = ${rows * cols} cells exceeds maxCells ${maxCells}; raise maxCells (up to 2000) or split the write.`);
  }
  const startCol = columnNumber(span.c1);
  const startRow = span.r1;
  const endCol = startCol + cols - 1;
  const endRow = startRow + rows - 1;
  if (span.hasEnd && ((span.c2 && endCol > columnNumber(span.c2)) || (span.r2 && endRow > span.r2))) {
    throw invalid(`values are ${rows}×${cols} cells but range ${split.a1} is smaller`);
  }
  if (endCol > MAX_COLUMN) throw invalid('values run past the last column');
  if (args.expectBefore && args.expectBefore.length !== rows) throw invalid('expectBefore must have as many rows as values');
  let tabTitle = split.tab ?? args.tab;
  if (tabTitle === undefined) {
    if (ref.gid === undefined) throw invalid("name the tab: pass tab, prefix range with 'Tab'!, or give a spreadsheet link with #gid=");
    tabTitle = pickTab((await spreadsheetMeta(ctx, ref.id)).tabs, { gid: ref.gid }, ref.id).title;
  }
  const exact = `${quoteTab(tabTitle)}!${columnName(startCol)}${startRow}:${columnName(endCol)}${endRow}`;
  const cellName = (r: number, c: number) => `${columnName(startCol + c)}${startRow + r}`;

  const before = grid((await valuesGet(ctx, ref.id, exact, 'FORMATTED_VALUE')).values, rows, cols);
  if (args.expectBefore) {
    const mismatches: Array<{ cell: string; expected: string; actual: string }> = [];
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const expected = args.expectBefore[r]?.[c];
        if (expected === null) continue;
        if (!sameCell(expected ?? '', before[r]![c])) mismatches.push({ cell: cellName(r, c), expected: cellText(expected), actual: cellText(before[r]![c]) });
      }
    }
    if (mismatches.length) {
      const first = mismatches[0]!;
      throw new GoogleError(
        'GOOGLE_EXPECT_BEFORE_MISMATCH',
        `GOOGLE_EXPECT_BEFORE_MISMATCH: ${mismatches.length} cell(s) of ${exact} differ from expectBefore; nothing was written. First: ${first.cell} holds "${first.actual}", expected "${first.expected}".`,
        { range: exact, diffs: mismatches.slice(0, MAX_DIFFS), diffCount: mismatches.length },
      );
    }
  }

  const input = args.input ?? 'raw';
  const qs = new URLSearchParams({
    valueInputOption: input === 'user_entered' ? 'USER_ENTERED' : 'RAW',
    includeValuesInResponse: 'true',
    responseValueRenderOption: 'FORMULA',
    responseDateTimeRenderOption: 'FORMATTED_STRING',
  });
  const result = await api(ctx, `${ctx.ep.sheets}/spreadsheets/${ref.id}/values/${encodeURIComponent(exact)}?${qs}`, {
    method: 'PUT', ...jsonBody({ range: exact, majorDimension: 'ROWS', values: args.values }),
  }, { what: `spreadsheet ${ref.id} range ${exact}`, write: true });
  // Google echoes the stored cells after the write: this is the read-back.
  const updated = isRecord(result.updatedData) ? result.updatedData : {};
  const after = grid(updated.values, rows, cols);
  const diffs: Array<{ cell: string; sent: string; after: string }> = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const sent = args.values[r]![c];
      if (sent === null || sent === undefined) continue;
      if (!sameWritten(sent, after[r]![c])) diffs.push({ cell: cellName(r, c), sent: cellText(sent), after: cellText(after[r]![c]) });
    }
  }
  return {
    spreadsheetId: ref.id,
    range: str(result.updatedRange) || exact,
    updatedCells: typeof result.updatedCells === 'number' ? result.updatedCells : 0,
    input,
    before,
    sent: args.values,
    after,
    match: diffs.length === 0,
    diffs: diffs.slice(0, MAX_DIFFS),
    ...(diffs.length > MAX_DIFFS ? { diffCount: diffs.length } : {}),
  };
}

async function sheetsAddTab(ctx: Ctx, args: z.infer<typeof addTabArgs>) {
  const ref = parseRef(args.spreadsheetId, 'spreadsheetId');
  const existing = (await spreadsheetMeta(ctx, ref.id)).tabs.find(t => t.title === args.title);
  if (existing) return { spreadsheetId: ref.id, tab: existing.title, sheetId: existing.sheetId, created: false };
  const data = await api(ctx, `${ctx.ep.sheets}/spreadsheets/${ref.id}:batchUpdate`, {
    method: 'POST',
    ...jsonBody({ requests: [{ addSheet: { properties: { title: args.title, gridProperties: { rowCount: args.rows ?? 1000, columnCount: args.cols ?? 26 } } } }] }),
  }, { what: `spreadsheet ${ref.id}`, write: true });
  const reply = Array.isArray(data.replies) && isRecord(data.replies[0]) && isRecord(data.replies[0].addSheet)
    && isRecord(data.replies[0].addSheet.properties) ? data.replies[0].addSheet.properties : {};
  return {
    spreadsheetId: ref.id,
    tab: str(reply.title) || args.title,
    sheetId: typeof reply.sheetId === 'number' ? reply.sheetId : null,
    created: true,
  };
}

async function docsCreate(ctx: Ctx, args: z.infer<typeof docsCreateArgs>) {
  if (args.markdown !== undefined && args.text !== undefined) throw invalid('pass markdown or text, not both');
  const parent = folderRef(args.folderId ?? 'root');
  const metadata = { name: args.title, mimeType: DOC_MIME, parents: [parent] };
  const content = args.markdown ?? args.text;
  const file = content
    ? await uploadResumable(ctx, {
      metadata,
      body: Buffer.from(content, 'utf8'),
      contentType: args.markdown !== undefined ? 'text/markdown' : 'text/plain',
      what: `folder ${parent}`,
    })
    : await api(ctx, `${ctx.ep.drive}/files?${new URLSearchParams({ supportsAllDrives: 'true', fields: FILE_FIELDS })}`, {
      method: 'POST', ...jsonBody(metadata),
    }, { what: `folder ${parent}`, write: true });
  return { ...fileView(file), created: true };
}

async function docsReplace(ctx: Ctx, args: z.infer<typeof docsReplaceArgs>) {
  const file = await resolveFile(ctx, args.docId, 'docId');
  if (file.mimeType !== DOC_MIME) throw invalid(`${file.name} is not a Google Doc`);
  const data = await uploadResumable(ctx, {
    fileId: file.id, metadata: {}, body: Buffer.from(args.markdown, 'utf8'), contentType: 'text/markdown', what: `document ${file.id}`,
  });
  return { ...fileView(data), replaced: true, chars: args.markdown.length };
}

async function docsAppend(ctx: Ctx, args: z.infer<typeof docsAppendArgs>) {
  const { id } = parseRef(args.docId, 'docId');
  await api(ctx, `${ctx.ep.docs}/documents/${id}:batchUpdate`, {
    method: 'POST', ...jsonBody({ requests: [{ insertText: { endOfSegmentLocation: {}, text: args.text } }] }),
  }, { what: `document ${id}`, write: true });
  return { documentId: id, appendedChars: args.text.length, link: `https://docs.google.com/document/d/${id}/edit` };
}

interface ToolDef {
  spec: GoogleTool;
  run: (ctx: Ctx, args: Record<string, unknown>) => Promise<unknown>;
}

function defineTool<S extends z.ZodType>(
  name: string,
  write: boolean,
  description: string,
  schema: S,
  run: (ctx: Ctx, args: z.infer<S>) => Promise<unknown>,
): ToolDef {
  return {
    spec: { name, description, write, inputSchema: z.toJSONSchema(schema) as Record<string, unknown> },
    async run(ctx, raw) {
      const parsed = schema.safeParse(raw);
      if (!parsed.success) {
        throw invalid(parsed.error.issues.slice(0, 3).map(i => `${i.path.join('.') || 'args'}: ${i.message}`).join('; '));
      }
      return run(ctx, parsed.data);
    },
  };
}

const TOOL_DEFS: ToolDef[] = [
  defineTool('google.status', false,
    'Show the connected Google account, Drive storage and whether the Drive, Sheets and Docs APIs are enabled.',
    statusArgs, ctx => googleStatus(ctx)),
  defineTool('drive.list', false,
    "List a Drive folder ('root' = My Drive, shared drives included): id, name, type, link, owner, modified time.",
    listArgs, driveList),
  defineTool('drive.search', false,
    'Search Drive by name, full text, type, folder or a raw Drive query (My Drive, shared with me and shared drives).',
    searchArgs, driveSearch),
  defineTool('drive.get', false,
    'Read exact Drive file metadata including size (bytes), md5Checksum, mimeType, modifiedTime, link, owner and parents.',
    getArgs, driveGet),
  defineTool('drive.read', false,
    'Read a file as text: Google Docs as markdown, Sheets as CSV of the first tab, Slides as text, plain text files as-is. Pages with offset/maxChars.',
    readArgs, driveRead),
  defineTool('drive.download', false,
    'Download a Drive file (Google files exported to docx/xlsx/pdf/…) to an absolute local path; never overwrites unless overwrite is true.',
    downloadArgs, driveDownload),
  defineTool('drive.upload', true,
    'Upload a local file (up to 50 MB) into a Drive folder, optionally converting to a Google Doc/Sheet/Slides, or as a new version of an existing file.',
    uploadArgs, driveUpload),
  defineTool('drive.mkdir', true,
    'Create a Drive folder, or return the existing folder with that name in the parent.',
    mkdirArgs, driveMkdir),
  defineTool('drive.move', true,
    'Move a Drive file or folder into another folder and/or rename it.',
    moveArgs, driveMove),
  defineTool('drive.share', true,
    'Share a Drive file with a user (reader/commenter/writer) or with anyone who has the link (reader/commenter). No email unless notify is true.',
    shareArgs, driveShare),
  defineTool('sheets.read', false,
    'Read cells from a Google Sheet by id or link (#gid= picks the tab). Without tab/range reads the first tab. Returns the tab list; large reads stop at maxCells with nextRange.',
    sheetsReadArgs, sheetsRead),
  defineTool('sheets.write', true,
    'Write a block of cells starting at a cell of a named tab. Reads the cells first (refuses if expectBefore differs), writes, and returns before/after with a read-back match.',
    sheetsWriteArgs, sheetsWrite),
  defineTool('sheets.add_tab', true,
    'Add a tab to a Google Sheet; returns the existing tab when the title is already there.',
    addTabArgs, sheetsAddTab),
  defineTool('docs.create', true,
    'Create a Google Doc from markdown or plain text in a Drive folder.',
    docsCreateArgs, docsCreate),
  defineTool('docs.replace', true,
    'Replace the whole content of a Google Doc with markdown.',
    docsReplaceArgs, docsReplace),
  defineTool('docs.append', true,
    'Append plain text at the end of a Google Doc.',
    docsAppendArgs, docsAppend),
];

export const GOOGLE_TOOLS: GoogleTool[] = TOOL_DEFS.map(def => def.spec);
const TOOLS_BY_NAME = new Map(TOOL_DEFS.map(def => [def.spec.name, def]));

/**
 * Interactive Desktop OAuth 2.0 PKCE + loopback sign-in for one Google slot.
 * Never persists tokens directly: the caller stages `secretPayload` and saves it
 * only after the owner confirms the tool selection.
 */
export async function discoverGoogle(
  store: ConnectorSecretStore,
  signal?: AbortSignal,
  options: GoogleProviderOptions = {},
): Promise<{ account: string; tools: GoogleTool[]; secretPayload: GoogleSlotSecret }> {
  if (!await store.isAvailable()) throw new ConnectorSecretError('CONNECTOR_STORAGE_UNAVAILABLE');
  const client = await store.read<GmailDesktopClient>(GMAIL_CLIENT_SECRET_KEY);
  if (!client?.clientId) throw clientRequired();

  const pkce = generatePkce();
  const loopback = await startLoopbackCallback({
    expectedState: pkce.state,
    callbackPath: '/callback',
    timeoutMs: options.oauthTimeoutMs ?? 120_000,
    signal,
  });
  try {
    const authUrl = new URL(options.authUrlOverride ?? GOOGLE_AUTH_URL);
    const params: Record<string, string> = {
      client_id: client.clientId,
      redirect_uri: loopback.redirectUri,
      response_type: 'code',
      scope: GOOGLE_DRIVE_SCOPE,
      code_challenge: pkce.challenge,
      code_challenge_method: 'S256',
      state: pkce.state,
      access_type: 'offline',
      prompt: 'consent select_account',
    };
    for (const [key, value] of Object.entries(params)) authUrl.searchParams.set(key, value);
    await openTrustedAuthorizationUrl(
      authUrl,
      candidate => options.authUrlOverride
        ? candidate.origin === new URL(options.authUrlOverride).origin
        : candidate.protocol === 'https:' && candidate.hostname === 'accounts.google.com',
      options.openBrowser,
    );

    const { code } = await loopback.waitForCallback();
    const form = new URLSearchParams({
      code,
      client_id: client.clientId,
      redirect_uri: loopback.redirectUri,
      grant_type: 'authorization_code',
      code_verifier: pkce.verifier,
    });
    if (client.clientSecret) form.set('client_secret', client.clientSecret);
    const { status, data } = await postToken(signal, options, form);
    if (status !== 200 || !data) {
      throw new GoogleError('GOOGLE_TOKEN_EXCHANGE_FAILED', 'GOOGLE_TOKEN_EXCHANGE_FAILED: Google refused the sign-in code; try again.');
    }
    const accessToken = str(data.access_token);
    const refreshToken = str(data.refresh_token);
    if (!accessToken || !refreshToken) {
      throw new GoogleError('GOOGLE_REFRESH_TOKEN_MISSING', 'GOOGLE_REFRESH_TOKEN_MISSING: Google did not grant offline access; sign in again and accept.');
    }
    if (!grantedScopeOk(data.scope)) throw scopeMissing('this Google account');
    const expiresIn = typeof data.expires_in === 'number' && data.expires_in > 0 ? data.expires_in : 3600;

    const res = await send(`${endpoints(options).drive}/about?${new URLSearchParams({ fields: 'user(emailAddress)' })}`, {
      method: 'GET', headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
    }, signal, options.httpTimeoutMs ?? HTTP_TIMEOUT_MS);
    if (!res.ok) throw await failure(res, { account: 'this Google account', what: 'Google Drive' }, signal);
    const about = parseJson(await readBounded(res, MAX_SMALL_JSON_BYTES, signal, tooLarge));
    const email = isRecord(about) && isRecord(about.user) ? str(about.user.emailAddress).trim().toLowerCase() : '';
    if (!email || email.length > 254 || !EMAIL_RE.test(email)) {
      throw new GoogleError('GOOGLE_IDENTITY_INVALID', 'GOOGLE_IDENTITY_INVALID: Google did not report a usable account email.');
    }
    return {
      account: email,
      tools: GOOGLE_TOOLS,
      secretPayload: {
        kind: 'google',
        email,
        accessToken,
        refreshToken,
        expiresAt: Date.now() + expiresIn * 1000,
        scope: GOOGLE_DRIVE_SCOPE,
      },
    };
  } catch (err) {
    if (err instanceof GoogleError || err instanceof OAuthLoopbackError || err instanceof ConnectorSecretError) throw err;
    throw new GoogleError('GOOGLE_REQUEST_FAILED', 'GOOGLE_REQUEST_FAILED: the Google sign-in did not complete; try again.');
  } finally {
    await loopback.cancel().catch(() => undefined);
  }
}

export async function callGoogle(
  store: ConnectorSecretStore,
  slotKey: string,
  boundAccount: string,
  toolName: string,
  args: Record<string, unknown>,
  checkGrant: () => void,
  signal?: AbortSignal,
  options: GoogleProviderOptions = {},
): Promise<unknown> {
  const def = TOOLS_BY_NAME.get(toolName);
  if (!def) throw new GoogleError('GOOGLE_TOOL_DENIED', `GOOGLE_TOOL_DENIED: ${toolName} is not a Google connector tool.`);
  if (!isRecord(args)) throw invalid('args must be an object');
  if (typeof boundAccount !== 'string' || !EMAIL_RE.test(boundAccount)) {
    throw new GoogleError('GOOGLE_IDENTITY_INVALID', 'GOOGLE_IDENTITY_INVALID: this Google slot has no account; reconnect it.');
  }
  const ctx: Ctx = { store, slotKey, account: boundAccount.toLowerCase(), checkGrant, signal, options, ep: endpoints(options) };
  const result = await def.run(ctx, args);
  checkGrant();
  return result;
}
