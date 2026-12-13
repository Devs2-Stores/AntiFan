import { lstatSync, readFileSync } from 'node:fs';
import { z } from 'zod';
import {
  generatePkce,
  OAuthLoopbackError,
  openTrustedAuthorizationUrl,
  startLoopbackCallback,
  type ExternalUrlOpener,
} from './oauth-loopback';
import { ConnectorSecretError, type ConnectorSecretStore } from './secret-store';

export const GMAIL_CLIENT_SECRET_KEY = 'gmail-desktop-client';
export const GMAIL_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';

const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GMAIL_API_BASE = 'https://gmail.googleapis.com/gmail/v1';

const MAX_CLIENT_FILE_BYTES = 64 * 1024;
const MAX_HTTP_BYTES = 2 * 1024 * 1024;
const HTTP_TIMEOUT_MS = 20_000;
const REFRESH_LEEWAY_MS = 60_000;
const NO_CTRL = /^[^\x00-\x1f\x7f]*$/;
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const SAFE_LABEL = /^[A-Za-z0-9_-]{1,64}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const FORBIDDEN_SCOPES = [
  'https://mail.google.com/',
  'https://www.googleapis.com/auth/gmail.modify',
  'https://www.googleapis.com/auth/gmail.compose',
  'https://www.googleapis.com/auth/gmail.send',
  'https://www.googleapis.com/auth/gmail.insert',
  'https://www.googleapis.com/auth/gmail.labels',
];

export class GmailError extends Error {
  readonly code: string;
  constructor(message: string, code: string = message) {
    super(message);
    this.code = code;
  }
}

export interface GmailDesktopClient {
  clientId: string;
  clientSecret?: string;
  projectId?: string;
  importedAt: number;
}

export interface GmailClientMeta {
  configured: boolean;
  clientIdHint?: string;
  projectId?: string;
}

export interface GmailSlotSecret {
  kind: 'gmail';
  email: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  scope: string;
}

export interface GmailTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  write: false;
}

export interface GmailProviderOptions {
  /** Internal test overrides only; never exposed via IPC or agents. */
  authUrlOverride?: string;
  tokenUrlOverride?: string;
  apiBaseOverride?: string;
  openBrowser?: ExternalUrlOpener;
  oauthTimeoutMs?: number;
  httpTimeoutMs?: number;
}

const profileArgsSchema = z.strictObject({});
const listArgsSchema = z.strictObject({
  query: z.string().max(200).regex(NO_CTRL).optional(),
  maxResults: z.number().int().min(1).max(20).optional(),
  labelIds: z.array(z.string().regex(SAFE_LABEL)).max(5).optional(),
  pageToken: z.string().min(1).max(256).regex(NO_CTRL).optional(),
});
const getMessageArgsSchema = z.strictObject({
  id: z.string().regex(SAFE_ID),
  format: z.enum(['metadata', 'full']).optional(),
  maxBodyChars: z.number().int().min(256).max(16_000).optional(),
});
const getThreadArgsSchema = z.strictObject({
  id: z.string().regex(SAFE_ID),
  format: z.enum(['metadata', 'full']).optional(),
  maxMessages: z.number().int().min(1).max(10).optional(),
  maxBodyChars: z.number().int().min(256).max(8_000).optional(),
});

export const GMAIL_TOOLS: GmailTool[] = [
  {
    name: 'gmail.get_profile',
    description: 'Read verified Gmail address, message count and thread count (read-only).',
    inputSchema: z.toJSONSchema(profileArgsSchema) as Record<string, unknown>,
    write: false,
  },
  {
    name: 'gmail.list_threads',
    description: 'List up to 20 Gmail threads with non-marking metadata headers (Subject, From, To, Date).',
    inputSchema: z.toJSONSchema(listArgsSchema) as Record<string, unknown>,
    write: false,
  },
  {
    name: 'gmail.search_messages',
    description: 'Search up to 20 Gmail messages with non-marking metadata headers.',
    inputSchema: z.toJSONSchema(listArgsSchema) as Record<string, unknown>,
    write: false,
  },
  {
    name: 'gmail.get_message',
    description: 'Read one Gmail message (metadata or bounded plain-text body) without changing read status.',
    inputSchema: z.toJSONSchema(getMessageArgsSchema) as Record<string, unknown>,
    write: false,
  },
  {
    name: 'gmail.get_thread',
    description: 'Read one Gmail thread (bounded messages and plain-text body) without changing read status.',
    inputSchema: z.toJSONSchema(getThreadArgsSchema) as Record<string, unknown>,
    write: false,
  },
];

const ALLOWED_GMAIL_TOOLS = new Set(GMAIL_TOOLS.map(t => t.name));

export function maskClientId(clientId: string): string {
  const clean = clientId.trim();
  if (clean.length <= 16) return '****';
  return `${clean.slice(0, 6)}…${clean.slice(-14)}`;
}

/**
 * Strictly validates a Google Cloud Desktop App OAuth client JSON file.
 * Rejects web clients, malformed JSON, and arbitrary auth/token endpoints.
 */
export function parseGoogleDesktopClientJson(raw: string): GmailDesktopClient {
  if (typeof raw !== 'string' || Buffer.byteLength(raw, 'utf8') > MAX_CLIENT_FILE_BYTES) {
    throw new GmailError('GMAIL_CLIENT_INVALID');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new GmailError('GMAIL_CLIENT_INVALID');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new GmailError('GMAIL_CLIENT_INVALID');
  }
  const installed = (parsed as { installed?: unknown }).installed;
  if (!installed || typeof installed !== 'object' || Array.isArray(installed)) {
    throw new GmailError('GMAIL_CLIENT_INVALID');
  }
  const rec = installed as Record<string, unknown>;
  const clientId = typeof rec.client_id === 'string' ? rec.client_id.trim() : '';
  if (!clientId || clientId.length > 256 || !clientId.endsWith('.apps.googleusercontent.com')) {
    throw new GmailError('GMAIL_CLIENT_INVALID');
  }
  const clientSecret = typeof rec.client_secret === 'string' && rec.client_secret.trim()
    ? rec.client_secret.trim()
    : undefined;
  if (clientSecret && clientSecret.length > 256) {
    throw new GmailError('GMAIL_CLIENT_INVALID');
  }
  const projectId = typeof rec.project_id === 'string' && /^[a-z0-9-]{4,64}$/.test(rec.project_id.trim())
    ? rec.project_id.trim()
    : undefined;

  if (typeof rec.auth_uri === 'string') {
    try {
      const u = new URL(rec.auth_uri);
      if (u.protocol !== 'https:' || u.hostname !== 'accounts.google.com') {
        throw new GmailError('GMAIL_CLIENT_INVALID');
      }
    } catch {
      throw new GmailError('GMAIL_CLIENT_INVALID');
    }
  }
  if (typeof rec.token_uri === 'string') {
    try {
      const u = new URL(rec.token_uri);
      const validTokenHost = u.hostname === 'oauth2.googleapis.com' || u.hostname === 'www.googleapis.com';
      if (u.protocol !== 'https:' || !validTokenHost) {
        throw new GmailError('GMAIL_CLIENT_INVALID');
      }
    } catch {
      throw new GmailError('GMAIL_CLIENT_INVALID');
    }
  }

  return { clientId, ...(clientSecret ? { clientSecret } : {}), ...(projectId ? { projectId } : {}), importedAt: Date.now() };
}

export async function importGmailDesktopClientFromFile(
  secretStore: ConnectorSecretStore,
  filePath: string,
): Promise<GmailClientMeta> {
  let st;
  try {
    st = lstatSync(filePath);
  } catch {
    throw new GmailError('GMAIL_CLIENT_INVALID');
  }
  if (st.isSymbolicLink() || !st.isFile() || st.size <= 0 || st.size > MAX_CLIENT_FILE_BYTES) {
    throw new GmailError('GMAIL_CLIENT_INVALID');
  }
  const raw = readFileSync(filePath, 'utf8');
  const client = parseGoogleDesktopClientJson(raw);
  await secretStore.write(GMAIL_CLIENT_SECRET_KEY, client);
  return {
    configured: true,
    clientIdHint: maskClientId(client.clientId),
    ...(client.projectId ? { projectId: client.projectId } : {}),
  };
}

export async function getGmailClientMeta(secretStore: ConnectorSecretStore): Promise<GmailClientMeta> {
  if (!await secretStore.isAvailable()) return { configured: false };
  try {
    const client = await secretStore.read<GmailDesktopClient>(GMAIL_CLIENT_SECRET_KEY);
    if (!client?.clientId) return { configured: false };
    return {
      configured: true,
      clientIdHint: maskClientId(client.clientId),
      ...(client.projectId ? { projectId: client.projectId } : {}),
    };
  } catch {
    return { configured: false };
  }
}

export async function clearGmailClient(secretStore: ConnectorSecretStore): Promise<void> {
  await secretStore.delete(GMAIL_CLIENT_SECRET_KEY);
}

async function readBoundedJson(response: Response, maxBytes: number): Promise<unknown> {
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new GmailError('GMAIL_RESPONSE_LIMIT');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const text = Buffer.concat(chunks).toString('utf8');
  try {
    return JSON.parse(text);
  } catch {
    throw new GmailError('GMAIL_RESPONSE_INVALID');
  }
}

async function fetchJson(
  url: string,
  init: { method: 'GET' | 'POST'; headers?: Record<string, string>; body?: string; signal?: AbortSignal; timeoutMs?: number },
): Promise<{ status: number; data: unknown }> {
  const timeout = AbortSignal.timeout(init.timeoutMs ?? HTTP_TIMEOUT_MS);
  const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  let response: Response;
  try {
    response = await fetch(url, {
      method: init.method,
      headers: init.headers,
      body: init.body,
      redirect: 'manual',
      signal,
    });
  } catch {
    if (init.signal?.aborted) throw new GmailError('GMAIL_CANCELLED', 'ABORTED');
    if (timeout.aborted) throw new GmailError('GMAIL_TIMEOUT', 'TIMEOUT');
    throw new GmailError('GMAIL_REQUEST_FAILED');
  }
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => undefined);
    throw new GmailError('GMAIL_REDIRECT_REFUSED');
  }
  const data = await readBoundedJson(response, MAX_HTTP_BYTES).catch(() => null);
  return { status: response.status, data };
}

function validateGrantedScope(scopeRaw: unknown): void {
  if (typeof scopeRaw !== 'string' || !scopeRaw.trim()) return;
  const parts = new Set(scopeRaw.trim().split(/\s+/));
  if (!parts.has(GMAIL_SCOPE)) throw new GmailError('GMAIL_SCOPE_MISMATCH');
  for (const forbidden of FORBIDDEN_SCOPES) {
    if (parts.has(forbidden)) throw new GmailError('GMAIL_SCOPE_MISMATCH');
  }
}

async function fetchProfile(apiBase: string, accessToken: string, signal?: AbortSignal, timeoutMs?: number) {
  const { status, data } = await fetchJson(`${apiBase}/users/me/profile`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
    signal,
    timeoutMs,
  });
  if (status === 401) throw new GmailError('GMAIL_UNAUTHORIZED');
  if (status === 403) throw new GmailError('GMAIL_FORBIDDEN');
  if (status !== 200 || !data || typeof data !== 'object') throw new GmailError('GMAIL_REQUEST_FAILED');
  const rec = data as Record<string, unknown>;
  const email = typeof rec.emailAddress === 'string' ? rec.emailAddress.trim().toLowerCase() : '';
  if (!email || email.length > 254 || !EMAIL_RE.test(email)) throw new GmailError('GMAIL_IDENTITY_INVALID');
  return {
    emailAddress: email,
    messagesTotal: typeof rec.messagesTotal === 'number' ? rec.messagesTotal : 0,
    threadsTotal: typeof rec.threadsTotal === 'number' ? rec.threadsTotal : 0,
    historyId: typeof rec.historyId === 'string' ? rec.historyId : undefined,
  };
}

function extractHeaders(headers: unknown): { subject: string; from: string; to: string; date: string; messageId?: string } {
  const out = { subject: '', from: '', to: '', date: '', messageId: undefined as string | undefined };
  if (!Array.isArray(headers)) return out;
  for (const item of headers) {
    if (!item || typeof item !== 'object') continue;
    const name = typeof (item as { name?: unknown }).name === 'string' ? (item as { name: string }).name.toLowerCase() : '';
    const value = typeof (item as { value?: unknown }).value === 'string' ? (item as { value: string }).value.slice(0, 512) : '';
    if (name === 'subject') out.subject = value;
    else if (name === 'from') out.from = value;
    else if (name === 'to') out.to = value;
    else if (name === 'date') out.date = value;
    else if (name === 'message-id') out.messageId = value;
  }
  return out;
}

function decodeBase64Url(input: string): string {
  try {
    return Buffer.from(input, 'base64url').toString('utf8');
  } catch {
    return '';
  }
}

function extractPlainBody(payload: unknown, maxChars: number): { text: string; truncated: boolean } {
  const collected: string[] = [];
  let remaining = maxChars;
  let truncated = false;

  const visit = (part: unknown, depth: number) => {
    if (depth > 8 || remaining <= 0 || !part || typeof part !== 'object') return;
    const rec = part as Record<string, unknown>;
    const mime = typeof rec.mimeType === 'string' ? rec.mimeType.toLowerCase() : '';
    const body = rec.body && typeof rec.body === 'object' ? rec.body as Record<string, unknown> : null;
    if (mime === 'text/plain' && body && typeof body.data === 'string') {
      const decoded = decodeBase64Url(body.data);
      if (decoded.length > remaining) {
        collected.push(decoded.slice(0, remaining));
        remaining = 0;
        truncated = true;
      } else {
        collected.push(decoded);
        remaining -= decoded.length;
      }
      return;
    }
    if (Array.isArray(rec.parts)) {
      for (const child of rec.parts) {
        if (remaining <= 0) { truncated = true; break; }
        visit(child, depth + 1);
      }
    }
  };
  visit(payload, 0);
  return { text: collected.join('\n').trim(), truncated };
}

function summarizeMessage(raw: unknown, format: 'metadata' | 'full', maxBodyChars: number) {
  const rec = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const payload = rec.payload && typeof rec.payload === 'object' ? rec.payload as Record<string, unknown> : {};
  const headers = extractHeaders(payload.headers);
  const labelIds = Array.isArray(rec.labelIds)
    ? rec.labelIds.filter((x): x is string => typeof x === 'string').slice(0, 20)
    : [];
  const base = {
    id: typeof rec.id === 'string' ? rec.id : '',
    threadId: typeof rec.threadId === 'string' ? rec.threadId : '',
    snippet: typeof rec.snippet === 'string' ? rec.snippet.slice(0, 240) : '',
    internalDate: typeof rec.internalDate === 'string' ? rec.internalDate : undefined,
    labelIds,
    subject: headers.subject,
    from: headers.from,
    to: headers.to,
    date: headers.date,
    ...(headers.messageId ? { messageId: headers.messageId } : {}),
  };
  if (format === 'full') {
    const body = extractPlainBody(payload, maxBodyChars);
    return { ...base, bodyText: body.text, bodyTruncated: body.truncated };
  }
  return base;
}

/**
 * Interactive Desktop OAuth 2.0 PKCE + loopback sign-in for one Gmail slot.
 * Never persists tokens directly — returns `secretPayload` for AppConnectors to
 * stage in the pending draft and persist ONLY after owner clicks Save.
 */
export async function discoverGmail(
  secretStore: ConnectorSecretStore,
  signal?: AbortSignal,
  options: GmailProviderOptions = {},
): Promise<{ account: string; tools: GmailTool[]; secretPayload: GmailSlotSecret }> {
  if (!await secretStore.isAvailable()) {
    throw new ConnectorSecretError('CONNECTOR_STORAGE_UNAVAILABLE');
  }
  const client = await secretStore.read<GmailDesktopClient>(GMAIL_CLIENT_SECRET_KEY);
  if (!client?.clientId) {
    throw new GmailError('GMAIL_CLIENT_REQUIRED');
  }

  const pkce = generatePkce();
  const loopback = await startLoopbackCallback({
    expectedState: pkce.state,
    callbackPath: '/callback',
    timeoutMs: options.oauthTimeoutMs ?? 120_000,
    signal,
  });

  const authBase = options.authUrlOverride ?? GOOGLE_AUTH_URL;
  const tokenUrl = options.tokenUrlOverride ?? GOOGLE_TOKEN_URL;
  const apiBase = options.apiBaseOverride ?? GMAIL_API_BASE;

  try {
    const authUrl = new URL(authBase);
    authUrl.searchParams.set('client_id', client.clientId);
    authUrl.searchParams.set('redirect_uri', loopback.redirectUri);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('scope', GMAIL_SCOPE);
    authUrl.searchParams.set('code_challenge', pkce.challenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');
    authUrl.searchParams.set('state', pkce.state);
    authUrl.searchParams.set('access_type', 'offline');
    authUrl.searchParams.set('prompt', 'consent select_account');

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

    const tokenRes = await fetchJson(tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: form.toString(),
      signal,
      timeoutMs: options.httpTimeoutMs,
    });
    if (tokenRes.status !== 200 || !tokenRes.data || typeof tokenRes.data !== 'object') {
      throw new GmailError('GMAIL_TOKEN_EXCHANGE_FAILED');
    }
    const tokenObj = tokenRes.data as Record<string, unknown>;
    const accessToken = typeof tokenObj.access_token === 'string' ? tokenObj.access_token : '';
    const refreshToken = typeof tokenObj.refresh_token === 'string' ? tokenObj.refresh_token : '';
    const expiresIn = typeof tokenObj.expires_in === 'number' && tokenObj.expires_in > 0 ? tokenObj.expires_in : 3600;
    if (!accessToken || !refreshToken) {
      throw new GmailError('GMAIL_REFRESH_TOKEN_MISSING');
    }
    validateGrantedScope(tokenObj.scope);

    const profile = await fetchProfile(apiBase, accessToken, signal, options.httpTimeoutMs);
    return {
      account: profile.emailAddress,
      tools: GMAIL_TOOLS,
      secretPayload: {
        kind: 'gmail',
        email: profile.emailAddress,
        accessToken,
        refreshToken,
        expiresAt: Date.now() + expiresIn * 1000,
        scope: GMAIL_SCOPE,
      },
    };
  } catch (err) {
    if (err instanceof GmailError || err instanceof OAuthLoopbackError || err instanceof ConnectorSecretError) {
      throw err;
    }
    throw new GmailError('GMAIL_REQUEST_FAILED');
  } finally {
    await loopback.cancel().catch(() => undefined);
  }
}

async function resolveAccessToken(
  secretStore: ConnectorSecretStore,
  slotKey: string,
  checkGrant: () => void,
  forceRefresh: boolean,
  signal: AbortSignal | undefined,
  options: GmailProviderOptions,
): Promise<string> {
  const existing = await secretStore.read<GmailSlotSecret>(slotKey);
  if (!existing || existing.kind !== 'gmail' || !existing.refreshToken) {
    throw new GmailError('GMAIL_AUTH_REQUIRED');
  }
  if (!forceRefresh && existing.accessToken && Date.now() < existing.expiresAt - REFRESH_LEEWAY_MS) {
    return existing.accessToken;
  }

  return secretStore.runSerialized(slotKey, async gen => {
    try { checkGrant(); } catch { throw new GmailError('CONNECTOR_REVOKED'); }
    const latest = await secretStore.read<GmailSlotSecret>(slotKey);
    if (!latest || latest.kind !== 'gmail' || !latest.refreshToken) {
      throw new GmailError('GMAIL_AUTH_REQUIRED');
    }
    if (!forceRefresh && latest.accessToken && Date.now() < latest.expiresAt - REFRESH_LEEWAY_MS) {
      return latest.accessToken;
    }
    const client = await secretStore.read<GmailDesktopClient>(GMAIL_CLIENT_SECRET_KEY);
    if (!client?.clientId) {
      throw new GmailError('GMAIL_CLIENT_REQUIRED');
    }
    const form = new URLSearchParams({
      client_id: client.clientId,
      grant_type: 'refresh_token',
      refresh_token: latest.refreshToken,
    });
    if (client.clientSecret) form.set('client_secret', client.clientSecret);

    const tokenUrl = options.tokenUrlOverride ?? GOOGLE_TOKEN_URL;
    const tokenRes = await fetchJson(tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: form.toString(),
      signal,
      timeoutMs: options.httpTimeoutMs,
    });
    if (tokenRes.status === 400 || tokenRes.status === 401) {
      throw new GmailError('GMAIL_REAUTH_REQUIRED');
    }
    if (tokenRes.status !== 200 || !tokenRes.data || typeof tokenRes.data !== 'object') {
      throw new GmailError('GMAIL_REFRESH_FAILED');
    }
    const body = tokenRes.data as Record<string, unknown>;
    const accessToken = typeof body.access_token === 'string' ? body.access_token : '';
    const expiresIn = typeof body.expires_in === 'number' && body.expires_in > 0 ? body.expires_in : 3600;
    const refreshToken = typeof body.refresh_token === 'string' && body.refresh_token ? body.refresh_token : latest.refreshToken;
    if (!accessToken) throw new GmailError('GMAIL_REFRESH_FAILED');
    validateGrantedScope(body.scope);

    try { checkGrant(); } catch { throw new GmailError('CONNECTOR_REVOKED'); }
    const updated: GmailSlotSecret = {
      ...latest,
      accessToken,
      refreshToken,
      expiresAt: Date.now() + expiresIn * 1000,
    };
    await secretStore.write(slotKey, updated, gen);
    return accessToken;
  });
}

export async function callGmail(
  secretStore: ConnectorSecretStore,
  slotKey: string,
  boundAccount: string,
  toolName: string,
  args: Record<string, unknown>,
  checkGrant: () => void,
  signal?: AbortSignal,
  options: GmailProviderOptions = {},
): Promise<unknown> {
  if (!ALLOWED_GMAIL_TOOLS.has(toolName)) {
    throw new GmailError('GMAIL_TOOL_DENIED');
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new GmailError('GMAIL_INVALID_ARGUMENT');
  }
  if (typeof boundAccount !== 'string' || !EMAIL_RE.test(boundAccount)) {
    throw new GmailError('GMAIL_IDENTITY_INVALID');
  }

  let validatedArgs: Record<string, unknown>;
  if (toolName === 'gmail.get_profile') {
    const parsed = profileArgsSchema.safeParse(args);
    if (!parsed.success) throw new GmailError('GMAIL_INVALID_ARGUMENT');
    validatedArgs = parsed.data;
  } else if (toolName === 'gmail.list_threads' || toolName === 'gmail.search_messages') {
    const parsed = listArgsSchema.safeParse(args);
    if (!parsed.success) throw new GmailError('GMAIL_INVALID_ARGUMENT');
    validatedArgs = parsed.data;
  } else if (toolName === 'gmail.get_message') {
    const parsed = getMessageArgsSchema.safeParse(args);
    if (!parsed.success) throw new GmailError('GMAIL_INVALID_ARGUMENT');
    validatedArgs = parsed.data;
  } else {
    const parsed = getThreadArgsSchema.safeParse(args);
    if (!parsed.success) throw new GmailError('GMAIL_INVALID_ARGUMENT');
    validatedArgs = parsed.data;
  }

  const apiBase = options.apiBaseOverride ?? GMAIL_API_BASE;
  const runWithToken = async (accessToken: string) => {
    const profile = await fetchProfile(apiBase, accessToken, signal, options.httpTimeoutMs);
    if (profile.emailAddress.toLowerCase() !== boundAccount.toLowerCase()) {
      throw new GmailError('GMAIL_ACCOUNT_CHANGED');
    }
    try { checkGrant(); } catch { throw new GmailError('CONNECTOR_REVOKED'); }

    if (toolName === 'gmail.get_profile') {
      return profile;
    }

    const headers = { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' };
    if (toolName === 'gmail.list_threads') {
      const { query, maxResults = 10, labelIds, pageToken } = validatedArgs as z.infer<typeof listArgsSchema>;
      const qs = new URLSearchParams({ maxResults: String(maxResults) });
      if (query) qs.set('q', query);
      if (pageToken) qs.set('pageToken', pageToken);
      for (const label of labelIds ?? []) qs.append('labelIds', label);
      const listRes = await fetchJson(`${apiBase}/users/me/threads?${qs}`, {
        method: 'GET', headers, signal, timeoutMs: options.httpTimeoutMs,
      });
      if (listRes.status === 401) throw new GmailError('GMAIL_UNAUTHORIZED');
      if (listRes.status !== 200 || !listRes.data || typeof listRes.data !== 'object') {
        throw new GmailError('GMAIL_REQUEST_FAILED');
      }
      const listObj = listRes.data as Record<string, unknown>;
      const rawThreads = Array.isArray(listObj.threads) ? listObj.threads.slice(0, maxResults) : [];
      const threads = [];
      for (const item of rawThreads) {
        try { checkGrant(); } catch { throw new GmailError('CONNECTOR_REVOKED'); }
        const id = item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string'
          ? (item as { id: string }).id : '';
        if (!SAFE_ID.test(id)) continue;
        const metaQs = new URLSearchParams([
          ['format', 'metadata'],
          ['metadataHeaders', 'Subject'],
          ['metadataHeaders', 'From'],
          ['metadataHeaders', 'To'],
          ['metadataHeaders', 'Date'],
        ]);
        const detail = await fetchJson(`${apiBase}/users/me/threads/${id}?${metaQs}`, {
          method: 'GET', headers, signal, timeoutMs: options.httpTimeoutMs,
        });
        if (detail.status !== 200 || !detail.data || typeof detail.data !== 'object') continue;
        const dRec = detail.data as Record<string, unknown>;
        const msgs = Array.isArray(dRec.messages) ? dRec.messages : [];
        const latest = msgs.length ? summarizeMessage(msgs[msgs.length - 1], 'metadata', 0) : null;
        threads.push({
          id,
          snippet: typeof (item as { snippet?: unknown }).snippet === 'string'
            ? (item as { snippet: string }).snippet.slice(0, 240)
            : latest?.snippet ?? '',
          messageCount: msgs.length,
          subject: latest?.subject ?? '',
          from: latest?.from ?? '',
          to: latest?.to ?? '',
          date: latest?.date ?? '',
          labelIds: latest?.labelIds ?? [],
        });
      }
      return {
        threads,
        ...(typeof listObj.nextPageToken === 'string' ? { nextPageToken: listObj.nextPageToken } : {}),
        ...(typeof listObj.resultSizeEstimate === 'number' ? { resultSizeEstimate: listObj.resultSizeEstimate } : {}),
      };
    }

    if (toolName === 'gmail.search_messages') {
      const { query, maxResults = 10, labelIds, pageToken } = validatedArgs as z.infer<typeof listArgsSchema>;
      const qs = new URLSearchParams({ maxResults: String(maxResults) });
      if (query) qs.set('q', query);
      if (pageToken) qs.set('pageToken', pageToken);
      for (const label of labelIds ?? []) qs.append('labelIds', label);
      const listRes = await fetchJson(`${apiBase}/users/me/messages?${qs}`, {
        method: 'GET', headers, signal, timeoutMs: options.httpTimeoutMs,
      });
      if (listRes.status === 401) throw new GmailError('GMAIL_UNAUTHORIZED');
      if (listRes.status !== 200 || !listRes.data || typeof listRes.data !== 'object') {
        throw new GmailError('GMAIL_REQUEST_FAILED');
      }
      const listObj = listRes.data as Record<string, unknown>;
      const rawMsgs = Array.isArray(listObj.messages) ? listObj.messages.slice(0, maxResults) : [];
      const messages = [];
      for (const item of rawMsgs) {
        try { checkGrant(); } catch { throw new GmailError('CONNECTOR_REVOKED'); }
        const id = item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string'
          ? (item as { id: string }).id : '';
        if (!SAFE_ID.test(id)) continue;
        const metaQs = new URLSearchParams([
          ['format', 'metadata'],
          ['metadataHeaders', 'Subject'],
          ['metadataHeaders', 'From'],
          ['metadataHeaders', 'To'],
          ['metadataHeaders', 'Date'],
        ]);
        const detail = await fetchJson(`${apiBase}/users/me/messages/${id}?${metaQs}`, {
          method: 'GET', headers, signal, timeoutMs: options.httpTimeoutMs,
        });
        if (detail.status !== 200 || !detail.data) continue;
        messages.push(summarizeMessage(detail.data, 'metadata', 0));
      }
      return {
        messages,
        ...(typeof listObj.nextPageToken === 'string' ? { nextPageToken: listObj.nextPageToken } : {}),
        ...(typeof listObj.resultSizeEstimate === 'number' ? { resultSizeEstimate: listObj.resultSizeEstimate } : {}),
      };
    }

    if (toolName === 'gmail.get_message') {
      const { id, format = 'metadata', maxBodyChars = 4000 } = validatedArgs as z.infer<typeof getMessageArgsSchema>;
      const qs = format === 'full'
        ? new URLSearchParams({ format: 'full' })
        : new URLSearchParams([
          ['format', 'metadata'],
          ['metadataHeaders', 'Subject'],
          ['metadataHeaders', 'From'],
          ['metadataHeaders', 'To'],
          ['metadataHeaders', 'Date'],
          ['metadataHeaders', 'Message-ID'],
        ]);
      const res = await fetchJson(`${apiBase}/users/me/messages/${id}?${qs}`, {
        method: 'GET', headers, signal, timeoutMs: options.httpTimeoutMs,
      });
      if (res.status === 401) throw new GmailError('GMAIL_UNAUTHORIZED');
      if (res.status === 404) throw new GmailError('GMAIL_NOT_FOUND');
      if (res.status !== 200 || !res.data) throw new GmailError('GMAIL_REQUEST_FAILED');
      return summarizeMessage(res.data, format, maxBodyChars);
    }

    const { id, format = 'metadata', maxMessages = 10, maxBodyChars = 2000 } = validatedArgs as z.infer<typeof getThreadArgsSchema>;
    const qs = format === 'full'
      ? new URLSearchParams({ format: 'full' })
      : new URLSearchParams([
        ['format', 'metadata'],
        ['metadataHeaders', 'Subject'],
        ['metadataHeaders', 'From'],
        ['metadataHeaders', 'To'],
        ['metadataHeaders', 'Date'],
        ['metadataHeaders', 'Message-ID'],
      ]);
    const res = await fetchJson(`${apiBase}/users/me/threads/${id}?${qs}`, {
      method: 'GET', headers, signal, timeoutMs: options.httpTimeoutMs,
    });
    if (res.status === 401) throw new GmailError('GMAIL_UNAUTHORIZED');
    if (res.status === 404) throw new GmailError('GMAIL_NOT_FOUND');
    if (res.status !== 200 || !res.data || typeof res.data !== 'object') throw new GmailError('GMAIL_REQUEST_FAILED');
    const threadRec = res.data as Record<string, unknown>;
    const rawMessages = Array.isArray(threadRec.messages) ? threadRec.messages : [];
    const messages = rawMessages.slice(0, maxMessages).map(m => summarizeMessage(m, format, maxBodyChars));
    return {
      id: typeof threadRec.id === 'string' ? threadRec.id : id,
      messageCount: rawMessages.length,
      truncatedMessages: rawMessages.length > maxMessages,
      messages,
    };
  };

  let token = await resolveAccessToken(secretStore, slotKey, checkGrant, false, signal, options);
  try {
    const result = await runWithToken(token);
    try { checkGrant(); } catch { throw new GmailError('CONNECTOR_REVOKED'); }
    return result;
  } catch (err) {
    if (err instanceof GmailError && err.code === 'GMAIL_UNAUTHORIZED') {
      token = await resolveAccessToken(secretStore, slotKey, checkGrant, true, signal, options);
      const result = await runWithToken(token);
      try { checkGrant(); } catch { throw new GmailError('CONNECTOR_REVOKED'); }
      return result;
    }
    throw err;
  }
}
