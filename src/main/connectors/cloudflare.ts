import { lstatSync, readFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  discoverOAuthServerInfo,
  refreshAuthorization,
  UnauthorizedError,
  type OAuthClientProvider,
} from '@modelcontextprotocol/sdk/client/auth.js';
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import { ListToolsResultSchema, type ListToolsResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import {
  generatePkce,
  OAuthLoopbackError,
  openTrustedAuthorizationUrl,
  startLoopbackCallback,
  type ExternalUrlOpener,
} from './oauth-loopback';
import { ConnectorSecretError, type ConnectorSecretStore } from './secret-store';

export const CLOUDFLARE_MCP_URL = 'https://mcp.cloudflare.com/mcp';
export const CLOUDFLARE_API_BASE = 'https://api.cloudflare.com/client/v4';

const TIMEOUT_MS = 20_000;
const MAX_REQUEST_BYTES = 64 * 1024;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_OUTPUT_CHARS = 32 * 1024;
const MAX_OUTPUT_BLOCKS = 20;
const MAX_TOKEN_FILE_BYTES = 16 * 1024;
const ACCOUNT_ID_RE = /^[a-f0-9]{32}$/i;
const NO_CTRL = /^[^\x00-\x1f\x7f]+$/;

/**
 * Positive allowlist for official Cloudflare MCP tools.
 * Explicitly blocks `execute` (Code Mode arbitrary JS) and `submit_feedback`,
 * as well as any future mutation or step-up tool.
 */
const ALLOWED_CF_MCP_TOOLS = new Set(['whoami', 'docs', 'search']);
const BLOCKED_CF_MCP_TOOLS = new Set(['execute', 'submit_feedback']);

const ALLOWED_CF_REST_TOOLS = new Set([
  'cf.whoami',
  'cf.list_zones',
  'cf.list_workers',
  'cf.list_pages',
  'cf.list_d1',
]);

export class CloudflareError extends Error {
  readonly code: string;
  constructor(message: string, code: string = message) {
    super(message);
    this.code = code;
  }
}

export interface CloudflareTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  write: false;
}

export interface CloudflareAccountChoice {
  id: string;
  name: string;
}

export type CloudflareSlotSecret =
  | {
    kind: 'cloudflare';
    authMode: 'oauth-mcp';
    account: string;
    accountId?: string;
    tokens: OAuthTokens;
    clientInformation?: OAuthClientInformationMixed;
  }
  | {
    kind: 'cloudflare';
    authMode: 'api-token';
    account: string;
    accountId: string;
    apiToken: string;
  };

export interface CloudflareDiscoveryResult {
  account: string;
  accountId?: string;
  accounts: CloudflareAccountChoice[];
  needsAccountSelection: boolean;
  authMode: 'oauth-mcp' | 'api-token';
  tools: CloudflareTool[];
  secretPayload: CloudflareSlotSecret;
}

export interface CloudflareProviderOptions {
  /** Internal test-only overrides; never exposed via IPC or agents. */
  mcpUrlOverride?: string;
  apiBaseOverride?: string;
  openBrowser?: ExternalUrlOpener;
  oauthTimeoutMs?: number;
  httpTimeoutMs?: number;
  selectedAccountId?: string;
}

const emptyArgsSchema = z.strictObject({});
const docsSearchArgsSchema = z.strictObject({
  query: z.string().trim().min(1).max(300).regex(NO_CTRL),
});

// Cloudflare search takes a function over its local OpenAPI spec, not a docs
// query. Only the JSON string literals vary; callers never supply program text.
function openApiSearchCode(query: string): string {
  const terms = JSON.stringify(query.toLowerCase().split(/\s+/));
  return `async () => {
    const terms = ${terms};
    const matches = [];
    for (const [path, operations] of Object.entries(spec.paths)) {
      for (const [verb, op] of Object.entries(operations)) {
        if (!op?.summary && !op?.operationId) continue;
        const text = [verb, path, op.summary, op.operationId, op.tags].join(' ').toLowerCase();
        if (!terms.every(term => text.includes(term))) continue;
        matches.push({ method: verb.toUpperCase(), path, summary: op.summary, operationId: op.operationId });
        if (matches.length === 30) return matches;
      }
    }
    return matches;
  }`;
}

const listZonesArgsSchema = z.strictObject({
  name: z.string().trim().min(1).max(120).regex(/^[A-Za-z0-9.-]+$/).optional(),
  perPage: z.number().int().min(1).max(50).optional(),
});
const listBoundedArgsSchema = z.strictObject({
  perPage: z.number().int().min(1).max(50).optional(),
});

const MCP_TOOL_SPECS: Record<string, CloudflareTool> = {
  whoami: {
    name: 'whoami',
    description: 'Read verified Cloudflare account identity from official Cloudflare MCP (read-only).',
    inputSchema: z.toJSONSchema(emptyArgsSchema) as Record<string, unknown>,
    write: false,
  },
  docs: {
    name: 'docs',
    description: 'Search official Cloudflare documentation via Cloudflare MCP (read-only, bounded).',
    inputSchema: z.toJSONSchema(docsSearchArgsSchema) as Record<string, unknown>,
    write: false,
  },
  search: {
    name: 'search',
    description: 'Search Cloudflare OpenAPI specifications via Cloudflare MCP (read-only, bounded).',
    inputSchema: z.toJSONSchema(docsSearchArgsSchema) as Record<string, unknown>,
    write: false,
  },
};

const REST_TOOL_SPECS: CloudflareTool[] = [
  {
    name: 'cf.whoami',
    description: 'Verify pinned Cloudflare account and read-only token status.',
    inputSchema: z.toJSONSchema(emptyArgsSchema) as Record<string, unknown>,
    write: false,
  },
  {
    name: 'cf.list_zones',
    description: 'List DNS zones belonging strictly to the pinned Cloudflare account (read-only).',
    inputSchema: z.toJSONSchema(listZonesArgsSchema) as Record<string, unknown>,
    write: false,
  },
  {
    name: 'cf.list_workers',
    description: 'List Worker scripts belonging strictly to the pinned Cloudflare account (read-only).',
    inputSchema: z.toJSONSchema(listBoundedArgsSchema) as Record<string, unknown>,
    write: false,
  },
  {
    name: 'cf.list_pages',
    description: 'List Cloudflare Pages projects belonging strictly to the pinned Cloudflare account (read-only).',
    inputSchema: z.toJSONSchema(listBoundedArgsSchema) as Record<string, unknown>,
    write: false,
  },
  {
    name: 'cf.list_d1',
    description: 'List D1 databases belonging strictly to the pinned Cloudflare account (read-only).',
    inputSchema: z.toJSONSchema(listBoundedArgsSchema) as Record<string, unknown>,
    write: false,
  },
];

function pinnedMcpUrl(override?: string): URL {
  const raw = override ?? CLOUDFLARE_MCP_URL;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new CloudflareError('CLOUDFLARE_ENDPOINT_INVALID');
  }
  if (!override) {
    if (parsed.href !== CLOUDFLARE_MCP_URL) throw new CloudflareError('CLOUDFLARE_ENDPOINT_INVALID');
    return parsed;
  }
  if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1') {
    throw new CloudflareError('CLOUDFLARE_ENDPOINT_INVALID');
  }
  return parsed;
}

function pinnedApiBase(override?: string): string {
  const raw = override ?? CLOUDFLARE_API_BASE;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new CloudflareError('CLOUDFLARE_ENDPOINT_INVALID');
  }
  if (!override) {
    if (parsed.href !== CLOUDFLARE_API_BASE) throw new CloudflareError('CLOUDFLARE_ENDPOINT_INVALID');
    return CLOUDFLARE_API_BASE;
  }
  if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1') {
    throw new CloudflareError('CLOUDFLARE_ENDPOINT_INVALID');
  }
  return parsed.href.replace(/\/$/, '');
}

function isAllowedCloudflareOrigin(candidate: URL, testOrigin?: string): boolean {
  if (testOrigin && candidate.origin === testOrigin) return true;
  if (candidate.protocol !== 'https:') return false;
  const host = candidate.hostname.toLowerCase();
  return host === 'cloudflare.com' || host.endsWith('.cloudflare.com');
}

function createGuardedFetch(operation: AbortController, testOrigin?: string, blockStepUp = false) {
  let remaining = MAX_RESPONSE_BYTES;
  return async (target: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const href = typeof target === 'string' ? target : target instanceof URL ? target.href : target.url;
    let url: URL;
    try {
      url = new URL(href);
    } catch {
      throw new CloudflareError('CLOUDFLARE_ENDPOINT_INVALID');
    }
    if (!isAllowedCloudflareOrigin(url, testOrigin)) {
      throw new CloudflareError('CLOUDFLARE_ENDPOINT_INVALID');
    }
    if (typeof init.body === 'string' && Buffer.byteLength(init.body, 'utf8') > MAX_REQUEST_BYTES) {
      throw new CloudflareError('CLOUDFLARE_REQUEST_LIMIT');
    }
    const signal = init.method === 'DELETE'
      ? AbortSignal.timeout(1500)
      : init.signal ? AbortSignal.any([operation.signal, init.signal]) : operation.signal;

    const response = await fetch(url.href, {
      method: init.method,
      headers: init.headers,
      body: init.body,
      redirect: 'manual',
      signal,
    });

    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      const err = new CloudflareError('CLOUDFLARE_REDIRECT_REFUSED');
      operation.abort(err);
      throw err;
    }

    if (blockStepUp && response.status === 403 && /insufficient_scope/i.test(response.headers.get('www-authenticate') ?? '')) {
      await response.body?.cancel().catch(() => undefined);
      const err = new CloudflareError('CLOUDFLARE_STEP_UP_BLOCKED');
      operation.abort(err);
      throw err;
    }

    if (init.method === 'DELETE' || !response.body) {
      await response.body?.cancel().catch(() => undefined);
      return new Response(null, { status: response.status, headers: response.headers });
    }

    const limited = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        remaining -= chunk.byteLength;
        if (remaining < 0) {
          const err = new CloudflareError('CLOUDFLARE_RESPONSE_LIMIT');
          operation.abort(err);
          throw err;
        }
        controller.enqueue(chunk);
      },
    }));
    return new Response(limited, { status: response.status, headers: response.headers });
  };
}

function boundMcpContent(raw: unknown): { content: Array<{ type: 'text'; text: string }>; truncated: boolean } {
  const items = Array.isArray(raw) ? raw : [];
  const out: Array<{ type: 'text'; text: string }> = [];
  let used = 0;
  let truncated = false;
  for (const item of items) {
    if (out.length >= MAX_OUTPUT_BLOCKS) { truncated = true; break; }
    if (!item || typeof item !== 'object' || (item as { type?: unknown }).type !== 'text') continue;
    const text = (item as { text?: unknown }).text;
    if (typeof text !== 'string') continue;
    const budget = MAX_OUTPUT_CHARS - used;
    if (budget <= 0) { truncated = true; break; }
    if (text.length > budget) {
      out.push({ type: 'text', text: text.slice(0, budget) });
      used = MAX_OUTPUT_CHARS;
      truncated = true;
      break;
    }
    out.push({ type: 'text', text });
    used += text.length;
  }
  return { content: out, truncated };
}

export function maskAccountId(id: string): string {
  const clean = id.trim().toLowerCase();
  if (clean.length < 10) return clean;
  return `${clean.slice(0, 4)}…${clean.slice(-4)}`;
}

export function formatCloudflareAccountLabel(name: string | undefined, accountId: string): string {
  const cleanName = (name ?? '').trim().slice(0, 80);
  return cleanName ? `${cleanName} (${maskAccountId(accountId)})` : `account:${maskAccountId(accountId)}`;
}

/**
 * Extracts verified user/account identity from Cloudflare MCP `whoami` response
 * (supports both structuredContent and JSON/text content blocks).
 */
export function parseWhoamiIdentity(result: { content?: unknown; structuredContent?: unknown }): {
  userLabel?: string;
  accounts: CloudflareAccountChoice[];
} {
  const accounts: CloudflareAccountChoice[] = [];
  const seen = new Set<string>();
  let userLabel: string | undefined;

  const pushAccount = (id: unknown, name: unknown) => {
    if (typeof id !== 'string' || !ACCOUNT_ID_RE.test(id.trim())) return;
    const norm = id.trim().toLowerCase();
    if (seen.has(norm)) return;
    seen.add(norm);
    accounts.push({ id: norm, name: typeof name === 'string' && name.trim() ? name.trim().slice(0, 80) : maskAccountId(norm) });
  };

  const inspectObject = (obj: unknown) => {
    if (!obj || typeof obj !== 'object') return;
    const rec = obj as Record<string, unknown>;
    if (!userLabel) {
      const email = typeof rec.email === 'string' ? rec.email.trim().toLowerCase() : '';
      const userObj = rec.user && typeof rec.user === 'object' ? rec.user as Record<string, unknown> : null;
      const userEmail = userObj && typeof userObj.email === 'string' ? userObj.email.trim().toLowerCase() : '';
      const userId = userObj && typeof userObj.id === 'string' ? userObj.id.trim() : (typeof rec.id === 'string' ? rec.id.trim() : '');
      if (email) userLabel = email;
      else if (userEmail) userLabel = userEmail;
      else if (userId && !ACCOUNT_ID_RE.test(userId)) userLabel = userId.slice(0, 120);
    }
    if (Array.isArray(rec.accounts)) {
      for (const acc of rec.accounts) {
        if (acc && typeof acc === 'object') {
          pushAccount((acc as Record<string, unknown>).id, (acc as Record<string, unknown>).name);
        }
      }
    }
    if (rec.account && typeof rec.account === 'object') {
      pushAccount((rec.account as Record<string, unknown>).id, (rec.account as Record<string, unknown>).name);
    }
    if (typeof rec.accountId === 'string') {
      pushAccount(rec.accountId, rec.accountName);
    }
  };

  inspectObject(result.structuredContent);

  const blocks = Array.isArray(result.content) ? result.content : [];
  for (const block of blocks) {
    if (!block || typeof block !== 'object' || (block as { type?: unknown }).type !== 'text') continue;
    const text = (block as { text?: unknown }).text;
    if (typeof text !== 'string') continue;
    const trimmed = text.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        inspectObject(JSON.parse(trimmed));
        continue;
      } catch {
        // Never scrape IDs from broken JSON or an opaque profile identifier.
        continue;
      }
    }
    if (!userLabel) {
      const emailMatch = /\b([a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,})\b/i.exec(trimmed);
      if (emailMatch?.[1]) userLabel = emailMatch[1].toLowerCase();
    }
    for (const line of trimmed.split(/\r?\n/)) {
      const account = /^\s*(?:[-*]\s*)?account(?:\s+id)?\s*[:=]\s*([a-f0-9]{32})\s*$/i.exec(line);
      if (account) pushAccount(account[1], undefined);
    }
  }

  return { userLabel, accounts };
}

/**
 * Cloudflare's OAuth whoami identifies the user, not their memberships. Use
 * only the fixed GET /accounts operation on the direct-tools endpoint. Never
 * expose it to callers or accept code, paths or arguments from an agent.
 */
async function readCloudflareIdentity(
  client: Client,
  mcpUrl: URL,
  auth: OAuthClientProvider,
  operation: AbortController,
  testOrigin?: string,
) {
  const { signal } = operation;
  const profile = await client.callTool({ name: 'whoami', arguments: {} }, undefined, { signal });
  if (profile.isError) throw new CloudflareError('CLOUDFLARE_IDENTITY_UNAVAILABLE');
  const identity = parseWhoamiIdentity({ content: profile.content, structuredContent: profile.structuredContent });
  if (identity.accounts.length || !identity.userLabel) return identity;

  // Use the token after any refresh performed by whoami, without starting
  // another interactive OAuth flow or allowing a scope challenge.
  const tokens = await auth.tokens();
  if (!tokens?.access_token) throw new CloudflareError('CLOUDFLARE_AUTH_REQUIRED');
  const directUrl = new URL(mcpUrl);
  directUrl.searchParams.set('codemode', 'false');
  const transport = new StreamableHTTPClientTransport(directUrl, {
    requestInit: { headers: { Authorization: `Bearer ${tokens.access_token}` } },
    fetch: createGuardedFetch(operation, testOrigin, true),
    reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 0, maxReconnectionDelay: 0, reconnectionDelayGrowFactor: 1 },
  });
  const direct = new Client({ name: 'antifan-cloudflare', version: '1.0' }, { enforceStrictCapabilities: true });
  try {
    await direct.connect(transport, { signal });
    const list = await direct.callTool({ name: 'accounts_list', arguments: { query: { per_page: 50 } } }, undefined, { signal });
    if (list.isError) throw new CloudflareError('CLOUDFLARE_ACCOUNT_UNAVAILABLE');
    const first = Array.isArray(list.content) ? list.content[0] : undefined;
    const data = list.structuredContent ?? (first?.type === 'text' ? JSON.parse(first.text) : null);
    if (data?.success !== true || !Array.isArray(data.result) || data.result_info?.total_count > data.result.length) {
      throw new CloudflareError('CLOUDFLARE_ACCOUNT_UNAVAILABLE');
    }
    const { accounts } = parseWhoamiIdentity({ structuredContent: { accounts: data.result } });
    if (!accounts.length || accounts.length !== data.result.length) throw new CloudflareError('CLOUDFLARE_ACCOUNT_UNAVAILABLE');
    return { userLabel: identity.userLabel, accounts };
  } catch (err) {
    if (signal.aborted) throw signal.reason;
    if (err instanceof CloudflareError) throw err;
    throw new CloudflareError('CLOUDFLARE_ACCOUNT_UNAVAILABLE');
  } finally {
    await transport.terminateSession().catch(() => undefined);
    await direct.close().catch(() => undefined);
  }
}

async function readBoundedRestJson(response: Response): Promise<unknown> {
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new CloudflareError('CLOUDFLARE_RESPONSE_LIMIT');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new CloudflareError('CLOUDFLARE_RESPONSE_INVALID');
  }
}

async function cfRestGet(
  apiBase: string,
  pathAndQuery: string,
  bearerToken: string,
  signal?: AbortSignal,
  timeoutMs = TIMEOUT_MS,
): Promise<{ status: number; data: Record<string, unknown> | null }> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let response: Response;
  try {
    response = await fetch(`${apiBase}${pathAndQuery}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${bearerToken}`, Accept: 'application/json' },
      redirect: 'manual',
      signal: combined,
    });
  } catch {
    if (signal?.aborted) throw new CloudflareError('CLOUDFLARE_CANCELLED', 'ABORTED');
    if (timeout.aborted) throw new CloudflareError('CLOUDFLARE_TIMEOUT', 'TIMEOUT');
    throw new CloudflareError('CLOUDFLARE_REQUEST_FAILED');
  }
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => undefined);
    throw new CloudflareError('CLOUDFLARE_REDIRECT_REFUSED');
  }
  const body = await readBoundedRestJson(response).catch(() => null);
  return {
    status: response.status,
    data: body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : null,
  };
}

async function probeAccountRestAccess(
  apiBase: string,
  accountId: string,
  bearerToken: string,
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    const res = await cfRestGet(apiBase, `/accounts/${accountId}`, bearerToken, signal, 5000);
    if (res.status !== 200 || res.data?.success !== true) return false;
    const result = res.data.result as Record<string, unknown> | undefined;
    return typeof result?.id === 'string' && result.id.toLowerCase() === accountId.toLowerCase();
  } catch {
    return false;
  }
}

/**
 * Probes read-only Cloudflare REST v4 access for an oauth-mcp draft after the owner pins
 * a specific account in a multi-account flow. Returns only account-scoped read tools
 * (never `execute` or `cf.whoami` duplicate).
 */
export async function probeCloudflareRestToolsForDraft(
  secretPayload: unknown,
  accountId: string,
  signal?: AbortSignal,
  options: CloudflareProviderOptions = {},
): Promise<CloudflareTool[]> {
  if (!ACCOUNT_ID_RE.test(accountId.trim())) return [];
  if (!secretPayload || typeof secretPayload !== 'object') return [];
  const rec = secretPayload as Partial<CloudflareSlotSecret>;
  if (rec.kind !== 'cloudflare' || rec.authMode !== 'oauth-mcp') return [];
  const token = (rec as Extract<CloudflareSlotSecret, { authMode: 'oauth-mcp' }>).tokens?.access_token;
  if (!token) return [];
  const apiBase = pinnedApiBase(options.apiBaseOverride);
  const ok = await probeAccountRestAccess(apiBase, accountId.trim().toLowerCase(), token, signal);
  return ok ? REST_TOOL_SPECS.filter(tool => tool.name !== 'cf.whoami') : [];
}

/**
 * Serialized, generation-fenced OAuth token refresh for Cloudflare REST calls on an
 * `oauth-mcp` slot. Concurrent 401 callers share the rotated token without double-refreshing,
 * and a concurrent disconnect/reconnect/close aborts persistence via `expectedGeneration`.
 */
async function refreshCloudflareOAuthTokens(
  secretStore: ConnectorSecretStore,
  slotKey: string,
  failedAccessToken: string,
  checkGrant: () => void,
  signal?: AbortSignal,
  options: CloudflareProviderOptions = {},
): Promise<string> {
  return secretStore.runSerialized(slotKey, async gen => {
    try { checkGrant(); } catch { throw new CloudflareError('CONNECTOR_REVOKED'); }
    const current = await secretStore.read<CloudflareSlotSecret>(slotKey);
    if (!current || current.kind !== 'cloudflare' || current.authMode !== 'oauth-mcp') {
      throw new CloudflareError('CLOUDFLARE_REAUTH_REQUIRED');
    }
    if (current.tokens.access_token && current.tokens.access_token !== failedAccessToken) {
      return current.tokens.access_token;
    }
    const refreshToken = current.tokens.refresh_token;
    const clientInfo = current.clientInformation;
    if (!refreshToken || !clientInfo) {
      throw new CloudflareError('CLOUDFLARE_REAUTH_REQUIRED');
    }
    const mcpUrl = pinnedMcpUrl(options.mcpUrlOverride);
    const testOrigin = options.mcpUrlOverride ? mcpUrl.origin : undefined;
    const operation = new AbortController();
    const forwardAbort = () => operation.abort(new CloudflareError('CLOUDFLARE_CANCELLED', 'ABORTED'));
    signal?.addEventListener('abort', forwardAbort, { once: true });
    const timer = setTimeout(
      () => operation.abort(new CloudflareError('CLOUDFLARE_TIMEOUT', 'TIMEOUT')),
      options.httpTimeoutMs ?? TIMEOUT_MS,
    );
    try {
      const guardedFetch = createGuardedFetch(operation, testOrigin, true);
      const serverInfo = await discoverOAuthServerInfo(mcpUrl, { fetchFn: guardedFetch });
      const refreshed = await refreshAuthorization(serverInfo.authorizationServerUrl, {
        metadata: serverInfo.authorizationServerMetadata,
        clientInformation: clientInfo,
        refreshToken,
        fetchFn: guardedFetch,
      });
      if (!refreshed.access_token) {
        throw new CloudflareError('CLOUDFLARE_REAUTH_REQUIRED');
      }
      try { checkGrant(); } catch { throw new CloudflareError('CONNECTOR_REVOKED'); }
      const next: Extract<CloudflareSlotSecret, { authMode: 'oauth-mcp' }> = {
        ...current,
        tokens: {
          ...refreshed,
          refresh_token: refreshed.refresh_token ?? current.tokens.refresh_token,
        },
      };
      await secretStore.write(slotKey, next, gen);
      return next.tokens.access_token;
    } catch (err) {
      if (err instanceof CloudflareError || err instanceof ConnectorSecretError) throw err;
      if (operation.signal.reason instanceof CloudflareError) throw operation.signal.reason;
      throw new CloudflareError('CLOUDFLARE_REAUTH_REQUIRED');
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', forwardAbort);
    }
  });
}

/**
 * Interactive OAuth 2.1 + PKCE + RFC 9728 discovery against official https://mcp.cloudflare.com/mcp
 * via `@modelcontextprotocol/sdk`. Never persists tokens during discovery — returns staged
 * `secretPayload` for AppConnectors to persist ONLY after explicit owner Save.
 */
export async function discoverCloudflareOAuth(
  secretStore: ConnectorSecretStore,
  signal?: AbortSignal,
  options: CloudflareProviderOptions = {},
): Promise<CloudflareDiscoveryResult> {
  if (!await secretStore.isAvailable()) {
    throw new ConnectorSecretError('CONNECTOR_STORAGE_UNAVAILABLE');
  }
  const mcpUrl = pinnedMcpUrl(options.mcpUrlOverride);
  const apiBase = pinnedApiBase(options.apiBaseOverride);
  const testOrigin = options.mcpUrlOverride ? mcpUrl.origin : undefined;

  const pkce = generatePkce();
  const loopback = await startLoopbackCallback({
    expectedState: pkce.state,
    callbackPath: '/callback',
    timeoutMs: options.oauthTimeoutMs ?? 120_000,
    signal,
  });

  // Staged in memory ONLY during discovery: if owner cancels or closes modal, nothing hits disk.
  let stagedClientInfo: OAuthClientInformationMixed | undefined;
  let stagedTokens: OAuthTokens | undefined;
  let stagedVerifier = pkce.verifier;

  const authProvider: OAuthClientProvider = {
    get redirectUrl() { return loopback.redirectUri; },
    get clientMetadata(): OAuthClientMetadata {
      return {
        client_name: 'AntiFan Desktop',
        redirect_uris: [loopback.redirectUri],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      };
    },
    state: () => pkce.state,
    clientInformation: () => stagedClientInfo,
    saveClientInformation: (info) => { stagedClientInfo = info; },
    tokens: () => stagedTokens,
    saveTokens: (tokens) => { stagedTokens = tokens; },
    saveCodeVerifier: (verifier) => { stagedVerifier = verifier; },
    codeVerifier: () => stagedVerifier,
    redirectToAuthorization: async (authUrl) => {
      await openTrustedAuthorizationUrl(
        authUrl,
        candidate => isAllowedCloudflareOrigin(candidate, testOrigin),
        options.openBrowser,
      );
    },
  };

  const operation = new AbortController();
  const forwardAbort = () => operation.abort(new CloudflareError('CLOUDFLARE_CANCELLED', 'ABORTED'));
  signal?.addEventListener('abort', forwardAbort, { once: true });

  const connectOnce = async () => {
    const transport = new StreamableHTTPClientTransport(mcpUrl, {
      authProvider,
      fetch: createGuardedFetch(operation, testOrigin),
      reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 0, maxReconnectionDelay: 0, reconnectionDelayGrowFactor: 1 },
    });
    const client = new Client({ name: 'antifan-cloudflare', version: '1.0' }, { enforceStrictCapabilities: true });
    return { transport, client };
  };

  try {
    // Phase 1: trigger OAuth challenge via SDK transport -> browser redirect -> loopback code -> finishAuth
    const first = await connectOnce();
    try {
      await first.client.connect(first.transport, { signal: operation.signal });
    } catch (err) {
      if (err instanceof UnauthorizedError) {
        const { code } = await loopback.waitForCallback();
        await first.transport.finishAuth(code);
      } else {
        throw err;
      }
    } finally {
      await first.transport.terminateSession().catch(() => undefined);
      await first.client.close().catch(() => undefined);
    }

    if (!stagedTokens?.access_token) {
      throw new CloudflareError('CLOUDFLARE_AUTH_FAILED');
    }

    // Phase 2: authenticated session -> list tools (hard-filtered) + verified whoami
    const second = await connectOnce();
    const timer = setTimeout(
      () => operation.abort(new CloudflareError('CLOUDFLARE_TIMEOUT', 'TIMEOUT')),
      options.httpTimeoutMs ?? TIMEOUT_MS,
    );
    try {
      await second.client.connect(second.transport, { signal: operation.signal });
      const listed: ListToolsResult = await second.client.request(
        { method: 'tools/list', params: {} },
        ListToolsResultSchema,
        { signal: operation.signal },
      );
      const safeTools: CloudflareTool[] = [];
      for (const remote of listed.tools) {
        if (BLOCKED_CF_MCP_TOOLS.has(remote.name) || !ALLOWED_CF_MCP_TOOLS.has(remote.name)) continue;
        const spec = MCP_TOOL_SPECS[remote.name];
        if (spec) safeTools.push(spec);
      }
      if (!safeTools.some(t => t.name === 'whoami')) {
        throw new CloudflareError('CLOUDFLARE_IDENTITY_UNAVAILABLE');
      }

      const identity = await readCloudflareIdentity(second.client, mcpUrl, authProvider, operation, testOrigin);

      let pinnedAccountId: string | undefined;
      let pinnedAccountLabel: string;
      let needsAccountSelection = false;

      if (identity.accounts.length === 1) {
        pinnedAccountId = identity.accounts[0]!.id;
        if (options.selectedAccountId && options.selectedAccountId.toLowerCase() !== pinnedAccountId) {
          throw new CloudflareError('CLOUDFLARE_ACCOUNT_INVALID');
        }
        pinnedAccountLabel = formatCloudflareAccountLabel(identity.accounts[0]!.name, pinnedAccountId);
      } else if (identity.accounts.length > 1) {
        const chosen = options.selectedAccountId
          ? identity.accounts.find(a => a.id.toLowerCase() === options.selectedAccountId!.toLowerCase())
          : undefined;
        if (chosen) {
          pinnedAccountId = chosen.id;
          pinnedAccountLabel = formatCloudflareAccountLabel(chosen.name, chosen.id);
        } else {
          needsAccountSelection = true;
          pinnedAccountLabel = identity.userLabel
            ? `${identity.userLabel} (chọn tài khoản)`
            : 'Cloudflare (chọn tài khoản)';
        }
      } else {
        throw new CloudflareError('CLOUDFLARE_IDENTITY_UNAVAILABLE');
      }

      // If an account is pinned and the OAuth token also supports fixed read-only REST v4,
      // expose verified account-scoped read tools without ever exposing MCP `execute`.
      if (pinnedAccountId && await probeAccountRestAccess(apiBase, pinnedAccountId, stagedTokens.access_token, operation.signal)) {
        for (const restTool of REST_TOOL_SPECS) {
          if (restTool.name !== 'cf.whoami') safeTools.push(restTool);
        }
      }

      return {
        account: pinnedAccountLabel,
        ...(pinnedAccountId ? { accountId: pinnedAccountId } : {}),
        accounts: identity.accounts,
        needsAccountSelection,
        authMode: 'oauth-mcp',
        tools: safeTools,
        secretPayload: {
          kind: 'cloudflare',
          authMode: 'oauth-mcp',
          account: pinnedAccountLabel,
          ...(pinnedAccountId ? { accountId: pinnedAccountId } : {}),
          tokens: stagedTokens,
          ...(stagedClientInfo ? { clientInformation: stagedClientInfo } : {}),
        },
      };
    } finally {
      clearTimeout(timer);
      await second.transport.terminateSession().catch(() => undefined);
      await second.client.close().catch(() => undefined);
    }
  } catch (err) {
    if (err instanceof CloudflareError || err instanceof OAuthLoopbackError || err instanceof ConnectorSecretError) {
      throw err;
    }
    if (operation.signal.reason instanceof CloudflareError) throw operation.signal.reason;
    throw new CloudflareError('CLOUDFLARE_AUTH_FAILED');
  } finally {
    signal?.removeEventListener('abort', forwardAbort);
    await loopback.cancel().catch(() => undefined);
  }
}

/**
 * Optional scoped read-only Cloudflare API Token discovery from a fenced local JSON file
 * picked in main process (never via renderer text input or agent).
 * Expected JSON: `{ "apiToken": "..." }` (or `{ "token": "..." }`, optional `"accountId": "..."`).
 */
export async function discoverCloudflareApiTokenFromFile(
  secretStore: ConnectorSecretStore,
  filePath: string,
  signal?: AbortSignal,
  options: CloudflareProviderOptions = {},
): Promise<CloudflareDiscoveryResult> {
  if (!await secretStore.isAvailable()) {
    throw new ConnectorSecretError('CONNECTOR_STORAGE_UNAVAILABLE');
  }
  let st;
  try {
    st = lstatSync(filePath);
  } catch {
    throw new CloudflareError('CLOUDFLARE_TOKEN_INVALID');
  }
  if (st.isSymbolicLink() || !st.isFile() || st.size <= 0 || st.size > MAX_TOKEN_FILE_BYTES) {
    throw new CloudflareError('CLOUDFLARE_TOKEN_INVALID');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    throw new CloudflareError('CLOUDFLARE_TOKEN_INVALID');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CloudflareError('CLOUDFLARE_TOKEN_INVALID');
  }
  const rec = parsed as Record<string, unknown>;
  const apiToken = typeof rec.apiToken === 'string' ? rec.apiToken.trim()
    : typeof rec.token === 'string' ? rec.token.trim() : '';
  if (!apiToken || apiToken.length < 16 || apiToken.length > 256 || /\s/.test(apiToken)) {
    throw new CloudflareError('CLOUDFLARE_TOKEN_INVALID');
  }
  const requestedAccountId = options.selectedAccountId
    ?? (typeof rec.accountId === 'string' && ACCOUNT_ID_RE.test(rec.accountId.trim()) ? rec.accountId.trim().toLowerCase() : undefined);

  const apiBase = pinnedApiBase(options.apiBaseOverride);
  const verify = await cfRestGet(apiBase, '/user/tokens/verify', apiToken, signal, options.httpTimeoutMs);
  if (verify.status !== 200 || verify.data?.success !== true) {
    throw new CloudflareError('CLOUDFLARE_TOKEN_INVALID');
  }
  const verifyResult = verify.data.result as Record<string, unknown> | undefined;
  if (verifyResult?.status && verifyResult.status !== 'active') {
    throw new CloudflareError('CLOUDFLARE_TOKEN_INVALID');
  }

  const accRes = await cfRestGet(apiBase, '/accounts?per_page=50', apiToken, signal, options.httpTimeoutMs);
  if (accRes.status !== 200 || accRes.data?.success !== true || !Array.isArray(accRes.data.result)) {
    throw new CloudflareError('CLOUDFLARE_ACCOUNT_UNAVAILABLE');
  }
  const accounts: CloudflareAccountChoice[] = [];
  for (const row of accRes.data.result) {
    if (!row || typeof row !== 'object') continue;
    const r = row as Record<string, unknown>;
    if (typeof r.id === 'string' && ACCOUNT_ID_RE.test(r.id)) {
      accounts.push({
        id: r.id.toLowerCase(),
        name: typeof r.name === 'string' && r.name.trim() ? r.name.trim().slice(0, 80) : maskAccountId(r.id),
      });
    }
  }
  if (!accounts.length) throw new CloudflareError('CLOUDFLARE_ACCOUNT_UNAVAILABLE');

  let chosen: CloudflareAccountChoice | undefined;
  if (accounts.length === 1) {
    chosen = accounts[0];
  } else if (requestedAccountId) {
    chosen = accounts.find(a => a.id === requestedAccountId.toLowerCase());
  }

  const needsAccountSelection = !chosen;
  const accountId = chosen?.id ?? accounts[0]!.id;
  const account = chosen
    ? formatCloudflareAccountLabel(chosen.name, chosen.id)
    : 'Cloudflare (chọn tài khoản)';

  return {
    account,
    ...(chosen ? { accountId: chosen.id } : {}),
    accounts,
    needsAccountSelection,
    authMode: 'api-token',
    tools: REST_TOOL_SPECS,
    secretPayload: {
      kind: 'cloudflare',
      authMode: 'api-token',
      account,
      accountId,
      apiToken,
    },
  };
}

async function callCloudflareRestTool(
  apiBase: string,
  bearerToken: string,
  pinnedAccountId: string,
  toolName: string,
  args: Record<string, unknown>,
  checkGrant: () => void,
  signal?: AbortSignal,
  timeoutMs = TIMEOUT_MS,
): Promise<unknown> {
  if (!ACCOUNT_ID_RE.test(pinnedAccountId)) {
    throw new CloudflareError('CLOUDFLARE_ACCOUNT_REQUIRED');
  }
  // Always re-verify account identity strictly against the pinned accountId before releasing any data.
  const accCheck = await cfRestGet(apiBase, `/accounts/${pinnedAccountId}`, bearerToken, signal, timeoutMs);
  if (accCheck.status === 401) throw new CloudflareError('CLOUDFLARE_REAUTH_REQUIRED');
  if (accCheck.status === 403) throw new CloudflareError('CLOUDFLARE_FORBIDDEN');
  if (accCheck.status !== 200 || accCheck.data?.success !== true) throw new CloudflareError('CLOUDFLARE_ACCOUNT_CHANGED');
  const accResult = accCheck.data.result as Record<string, unknown> | undefined;
  if (typeof accResult?.id !== 'string' || accResult.id.toLowerCase() !== pinnedAccountId.toLowerCase()) {
    throw new CloudflareError('CLOUDFLARE_ACCOUNT_CHANGED');
  }
  try { checkGrant(); } catch { throw new CloudflareError('CONNECTOR_REVOKED'); }

  if (toolName === 'cf.whoami') {
    const parsed = emptyArgsSchema.safeParse(args);
    if (!parsed.success) throw new CloudflareError('CLOUDFLARE_INVALID_ARGUMENT');
    return {
      accountId: pinnedAccountId.toLowerCase(),
      accountName: typeof accResult.name === 'string' ? accResult.name.slice(0, 80) : maskAccountId(pinnedAccountId),
      verified: true,
    };
  }

  if (toolName === 'cf.list_zones') {
    const parsed = listZonesArgsSchema.safeParse(args);
    if (!parsed.success) throw new CloudflareError('CLOUDFLARE_INVALID_ARGUMENT');
    const qs = new URLSearchParams({
      'account.id': pinnedAccountId.toLowerCase(),
      per_page: String(parsed.data.perPage ?? 20),
    });
    if (parsed.data.name) qs.set('name', parsed.data.name);
    const res = await cfRestGet(apiBase, `/zones?${qs}`, bearerToken, signal, timeoutMs);
    if (res.status === 401) throw new CloudflareError('CLOUDFLARE_REAUTH_REQUIRED');
    if (res.status === 403) throw new CloudflareError('CLOUDFLARE_FORBIDDEN');
    if (res.status !== 200 || res.data?.success !== true || !Array.isArray(res.data.result)) {
      throw new CloudflareError('CLOUDFLARE_REQUEST_FAILED');
    }
    // Enforce account isolation even if upstream ignores query filter.
    const zones = res.data.result
      .filter((zRow): zRow is Record<string, unknown> => {
        if (!zRow || typeof zRow !== 'object') return false;
        const zAcc = (zRow as Record<string, unknown>).account as Record<string, unknown> | undefined;
        return typeof zAcc?.id === 'string' && zAcc.id.toLowerCase() === pinnedAccountId.toLowerCase();
      })
      .map(zRow => ({
        id: typeof zRow.id === 'string' ? zRow.id : '',
        name: typeof zRow.name === 'string' ? zRow.name : '',
        status: typeof zRow.status === 'string' ? zRow.status : '',
      }));
    return { accountId: pinnedAccountId.toLowerCase(), zones };
  }

  const bounded = listBoundedArgsSchema.safeParse(args);
  if (!bounded.success) throw new CloudflareError('CLOUDFLARE_INVALID_ARGUMENT');
  const limit = bounded.data.perPage ?? 20;

  if (toolName === 'cf.list_workers') {
    const res = await cfRestGet(apiBase, `/accounts/${pinnedAccountId}/workers/scripts`, bearerToken, signal, timeoutMs);
    if (res.status === 401) throw new CloudflareError('CLOUDFLARE_REAUTH_REQUIRED');
    if (res.status === 403) throw new CloudflareError('CLOUDFLARE_FORBIDDEN');
    if (res.status !== 200 || res.data?.success !== true || !Array.isArray(res.data.result)) {
      throw new CloudflareError('CLOUDFLARE_REQUEST_FAILED');
    }
    const workers = res.data.result.slice(0, limit).map(item => {
      const r = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
      return {
        id: typeof r.id === 'string' ? r.id : '',
        modifiedOn: typeof r.modified_on === 'string' ? r.modified_on : undefined,
      };
    });
    return { accountId: pinnedAccountId.toLowerCase(), workers };
  }

  if (toolName === 'cf.list_pages') {
    const res = await cfRestGet(apiBase, `/accounts/${pinnedAccountId}/pages/projects`, bearerToken, signal, timeoutMs);
    if (res.status === 401) throw new CloudflareError('CLOUDFLARE_REAUTH_REQUIRED');
    if (res.status === 403) throw new CloudflareError('CLOUDFLARE_FORBIDDEN');
    if (res.status !== 200 || res.data?.success !== true || !Array.isArray(res.data.result)) {
      throw new CloudflareError('CLOUDFLARE_REQUEST_FAILED');
    }
    const projects = res.data.result.slice(0, limit).map(item => {
      const r = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
      return {
        name: typeof r.name === 'string' ? r.name : '',
        subdomain: typeof r.subdomain === 'string' ? r.subdomain : undefined,
        productionBranch: typeof r.production_branch === 'string' ? r.production_branch : undefined,
      };
    });
    return { accountId: pinnedAccountId.toLowerCase(), projects };
  }

  const res = await cfRestGet(apiBase, `/accounts/${pinnedAccountId}/d1/database?per_page=${limit}`, bearerToken, signal, timeoutMs);
  if (res.status === 401) throw new CloudflareError('CLOUDFLARE_REAUTH_REQUIRED');
  if (res.status === 403) throw new CloudflareError('CLOUDFLARE_FORBIDDEN');
  if (res.status !== 200 || res.data?.success !== true || !Array.isArray(res.data.result)) {
    throw new CloudflareError('CLOUDFLARE_REQUEST_FAILED');
  }
  const databases = res.data.result.slice(0, limit).map(item => {
    const r = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
    return {
      uuid: typeof r.uuid === 'string' ? r.uuid : '',
      name: typeof r.name === 'string' ? r.name : '',
    };
  });
  return { accountId: pinnedAccountId.toLowerCase(), databases };
}

export async function callCloudflare(
  secretStore: ConnectorSecretStore,
  slotKey: string,
  bound: { account: string; accountId?: string; authMode?: 'oauth-mcp' | 'api-token' },
  toolName: string,
  args: Record<string, unknown>,
  checkGrant: () => void,
  signal?: AbortSignal,
  options: CloudflareProviderOptions = {},
): Promise<unknown> {
  if (BLOCKED_CF_MCP_TOOLS.has(toolName) || (!ALLOWED_CF_MCP_TOOLS.has(toolName) && !ALLOWED_CF_REST_TOOLS.has(toolName))) {
    throw new CloudflareError('CLOUDFLARE_TOOL_DENIED');
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new CloudflareError('CLOUDFLARE_INVALID_ARGUMENT');
  }

  // Validate MCP tool arguments before touching secrets or network.
  let mcpArgs: Record<string, unknown> | undefined;
  if (toolName === 'whoami') {
    if (!emptyArgsSchema.safeParse(args).success) throw new CloudflareError('CLOUDFLARE_INVALID_ARGUMENT');
  } else if (ALLOWED_CF_MCP_TOOLS.has(toolName)) {
    const parsed = docsSearchArgsSchema.safeParse(args);
    if (!parsed.success) throw new CloudflareError('CLOUDFLARE_INVALID_ARGUMENT');
    mcpArgs = toolName === 'search' ? { code: openApiSearchCode(parsed.data.query) } : parsed.data;
  }

  const secret = await secretStore.read<CloudflareSlotSecret>(slotKey);
  if (!secret || secret.kind !== 'cloudflare') {
    throw new CloudflareError('CLOUDFLARE_AUTH_REQUIRED');
  }

  const apiBase = pinnedApiBase(options.apiBaseOverride);
  if (ALLOWED_CF_REST_TOOLS.has(toolName)) {
    const pinnedId = bound.accountId ?? secret.accountId;
    if (!pinnedId) throw new CloudflareError('CLOUDFLARE_ACCOUNT_REQUIRED');
    const token = secret.authMode === 'api-token' ? secret.apiToken : secret.tokens.access_token;
    if (!token) throw new CloudflareError('CLOUDFLARE_AUTH_REQUIRED');
    const runRest = (bearer: string) =>
      callCloudflareRestTool(
        apiBase,
        bearer,
        pinnedId,
        toolName,
        args,
        checkGrant,
        signal,
        options.httpTimeoutMs ?? TIMEOUT_MS,
      );
    let result: unknown;
    try {
      result = await runRest(token);
    } catch (err) {
      if (
        secret.authMode === 'oauth-mcp' &&
        err instanceof CloudflareError &&
        err.code === 'CLOUDFLARE_REAUTH_REQUIRED' &&
        secret.tokens.refresh_token
      ) {
        const freshToken = await refreshCloudflareOAuthTokens(
          secretStore,
          slotKey,
          token,
          checkGrant,
          signal,
          options,
        );
        result = await runRest(freshToken);
      } else {
        throw err;
      }
    }
    try { checkGrant(); } catch { throw new CloudflareError('CONNECTOR_REVOKED'); }
    return result;
  }

  if (secret.authMode !== 'oauth-mcp') {
    throw new CloudflareError('CLOUDFLARE_TOOL_DENIED');
  }

  const mcpUrl = pinnedMcpUrl(options.mcpUrlOverride);
  const testOrigin = options.mcpUrlOverride ? mcpUrl.origin : undefined;
  const operation = new AbortController();
  const forwardAbort = () => operation.abort(new CloudflareError('CLOUDFLARE_CANCELLED', 'ABORTED'));
  signal?.addEventListener('abort', forwardAbort, { once: true });

  // Non-interactive runtime OAuthClientProvider: allows serialized token refresh,
  // but HARD-BLOCKS any step-up or interactive browser redirect during agent calls.
  let cachedSecret: Extract<CloudflareSlotSecret, { authMode: 'oauth-mcp' }> = secret;
  const authProvider: OAuthClientProvider = {
    get redirectUrl() { return undefined; },
    get clientMetadata(): OAuthClientMetadata {
      return {
        client_name: 'AntiFan Desktop',
        redirect_uris: [],
        grant_types: ['refresh_token'],
        response_types: [],
        token_endpoint_auth_method: 'none',
      };
    },
    clientInformation: () => cachedSecret.clientInformation,
    saveClientInformation: async (info) => {
      await secretStore.runSerialized(slotKey, async gen => {
        try { checkGrant(); } catch { throw new CloudflareError('CONNECTOR_REVOKED'); }
        const current = await secretStore.read<CloudflareSlotSecret>(slotKey);
        if (!current || current.kind !== 'cloudflare' || current.authMode !== 'oauth-mcp') {
          throw new CloudflareError('CLOUDFLARE_AUTH_REQUIRED');
        }
        const next: Extract<CloudflareSlotSecret, { authMode: 'oauth-mcp' }> = { ...current, clientInformation: info };
        await secretStore.write(slotKey, next, gen);
        cachedSecret = next;
      });
    },
    tokens: () => cachedSecret.tokens,
    saveTokens: async (tokens) => {
      await secretStore.runSerialized(slotKey, async gen => {
        try { checkGrant(); } catch { throw new CloudflareError('CONNECTOR_REVOKED'); }
        const current = await secretStore.read<CloudflareSlotSecret>(slotKey);
        if (!current || current.kind !== 'cloudflare' || current.authMode !== 'oauth-mcp') {
          throw new CloudflareError('CLOUDFLARE_AUTH_REQUIRED');
        }
        const next: Extract<CloudflareSlotSecret, { authMode: 'oauth-mcp' }> = {
          ...current,
          tokens: {
            ...tokens,
            refresh_token: tokens.refresh_token ?? current.tokens.refresh_token,
          },
        };
        await secretStore.write(slotKey, next, gen);
        cachedSecret = next;
      });
    },
    codeVerifier: () => { throw new CloudflareError('CLOUDFLARE_STEP_UP_BLOCKED'); },
    saveCodeVerifier: () => { throw new CloudflareError('CLOUDFLARE_STEP_UP_BLOCKED'); },
    redirectToAuthorization: () => { throw new CloudflareError('CLOUDFLARE_STEP_UP_BLOCKED'); },
    invalidateCredentials: async (scope) => {
      if (scope === 'tokens' || scope === 'all') {
        throw new CloudflareError('CLOUDFLARE_REAUTH_REQUIRED');
      }
    },
  };

  const transport = new StreamableHTTPClientTransport(mcpUrl, {
    authProvider,
    fetch: createGuardedFetch(operation, testOrigin, true),
    reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 0, maxReconnectionDelay: 0, reconnectionDelayGrowFactor: 1 },
  });
  const client = new Client({ name: 'antifan-cloudflare', version: '1.0' }, { enforceStrictCapabilities: true });
  const timer = setTimeout(
    () => operation.abort(new CloudflareError('CLOUDFLARE_TIMEOUT', 'TIMEOUT')),
    options.httpTimeoutMs ?? TIMEOUT_MS,
  );

  try {
    await client.connect(transport, { signal: operation.signal });
    // Always verify live whoami matches the slot's pinned identity before releasing data.
    const liveIdentity = await readCloudflareIdentity(client, mcpUrl, authProvider, operation, testOrigin);
    if (bound.accountId) {
      const hasPinned = liveIdentity.accounts.some(a => a.id.toLowerCase() === bound.accountId!.toLowerCase());
      if (!hasPinned) throw new CloudflareError('CLOUDFLARE_ACCOUNT_CHANGED');
    } else {
      // Fail closed when no accountId is pinned: live whoami MUST provide a matching userLabel.
      if (!liveIdentity.userLabel) throw new CloudflareError('CLOUDFLARE_IDENTITY_UNAVAILABLE');
      if (liveIdentity.userLabel.toLowerCase() !== bound.account.toLowerCase()) {
        throw new CloudflareError('CLOUDFLARE_ACCOUNT_CHANGED');
      }
    }

    try { checkGrant(); } catch { throw new CloudflareError('CONNECTOR_REVOKED'); }

    if (toolName === 'whoami') {
      return {
        pinnedAccount: bound.account,
        ...(bound.accountId ? { pinnedAccountId: bound.accountId } : {}),
        ...(liveIdentity.userLabel ? { user: liveIdentity.userLabel } : {}),
        accounts: bound.accountId
          ? liveIdentity.accounts.filter(a => a.id.toLowerCase() === bound.accountId!.toLowerCase())
          : liveIdentity.accounts,
      };
    }

    const result = await client.callTool({ name: toolName, arguments: mcpArgs }, undefined, { signal: operation.signal });
    if (result.isError) throw new CloudflareError('CLOUDFLARE_TOOL_FAILED');
    try { checkGrant(); } catch { throw new CloudflareError('CONNECTOR_REVOKED'); }
    return boundMcpContent(result.content);
  } catch (err) {
    if (err instanceof CloudflareError || err instanceof ConnectorSecretError) throw err;
    if (err instanceof UnauthorizedError) throw new CloudflareError('CLOUDFLARE_STEP_UP_BLOCKED');
    if (operation.signal.reason instanceof CloudflareError) throw operation.signal.reason;
    throw new CloudflareError('CLOUDFLARE_REQUEST_FAILED');
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', forwardAbort);
    await transport.terminateSession().catch(() => undefined);
    await client.close().catch(() => undefined);
  }
}
