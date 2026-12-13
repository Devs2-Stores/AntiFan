import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ListToolsResultSchema, type ListToolsResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';

export const CONTEXT7_MCP_URL = 'https://mcp.context7.com/mcp';

const TIMEOUT_MS = 20_000;
const MAX_REQUEST_BYTES = 64 * 1024;
const MAX_RESPONSE_BYTES = 512 * 1024;
const MAX_OUTPUT_CHARS = 32 * 1024;
const MAX_OUTPUT_BLOCKS = 20;
const MAX_PAGES = 4;
const MAX_TOOLS = 32;

const ALLOWED_TOOLS = new Set(['resolve-library-id', 'query-docs']);

const NO_CTRL = /^[^\x00-\x1f\x7f]+$/;
const resolveArgsSchema = z.strictObject({
  libraryName: z.string().trim().min(1).max(120).regex(NO_CTRL),
  query: z.string().trim().min(1).max(300).regex(NO_CTRL),
});

const queryDocsArgsSchema = z.strictObject({
  libraryId: z.string().trim().min(1).max(200).regex(/^\/?[A-Za-z0-9._/@-]+$/),
  query: z.string().trim().min(1).max(500).regex(NO_CTRL),
  language: z.string().trim().min(1).max(40).regex(NO_CTRL).optional(),
  version: z.string().trim().min(1).max(40).regex(NO_CTRL).optional(),
});

export interface Context7Tool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  write: false;
}

export interface Context7Options {
  /** Internal test-only endpoint override; never exposed to IPC or agent callers. */
  endpointOverride?: string;
  timeoutMs?: number;
}

export class Context7Error extends Error {
  readonly code: string;
  constructor(message: string, code: string = message) {
    super(message);
    this.code = code;
  }
}

export const CONTEXT7_CATALOG: Context7Tool[] = [
  {
    name: 'resolve-library-id',
    description: 'Resolve a library or framework name into a Context7 library ID (read-only).',
    inputSchema: z.toJSONSchema(resolveArgsSchema) as Record<string, unknown>,
    write: false,
  },
  {
    name: 'query-docs',
    description: 'Query official documentation for a resolved Context7 library ID (read-only, bounded output).',
    inputSchema: z.toJSONSchema(queryDocsArgsSchema) as Record<string, unknown>,
    write: false,
  },
];

function pinnedUrl(override?: string): URL {
  const raw = override ?? CONTEXT7_MCP_URL;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Context7Error('CONTEXT7_ENDPOINT_INVALID');
  }
  if (!override) {
    if (parsed.href !== CONTEXT7_MCP_URL) throw new Context7Error('CONTEXT7_ENDPOINT_INVALID');
    return parsed;
  }
  if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1') {
    throw new Context7Error('CONTEXT7_ENDPOINT_INVALID');
  }
  return parsed;
}

function createPinnedTransport(url: URL, operation: AbortController): StreamableHTTPClientTransport {
  let remaining = MAX_RESPONSE_BYTES;
  return new StreamableHTTPClientTransport(url, {
    reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 0, maxReconnectionDelay: 0, reconnectionDelayGrowFactor: 1 },
    fetch: async (target, init = {}) => {
      const targetHref = typeof target === 'string' ? target : target.href;
      if (targetHref !== url.href || (init.body != null && typeof init.body !== 'string')) {
        throw new Context7Error('CONTEXT7_REQUEST_INVALID');
      }
      if (init.body && Buffer.byteLength(init.body, 'utf8') > MAX_REQUEST_BYTES) {
        throw new Context7Error('CONTEXT7_REQUEST_LIMIT');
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
        const err = new Context7Error('CONTEXT7_REDIRECT_REFUSED');
        operation.abort(err);
        throw err;
      }

      const headers = new Headers();
      for (const key of ['content-type', 'mcp-session-id']) {
        const value = response.headers.get(key);
        if (value) headers.set(key, value);
      }

      if (response.status !== 200 || init.method === 'DELETE' || !response.body) {
        await response.body?.cancel().catch(() => undefined);
        return new Response(null, { status: response.status, headers });
      }

      const limited = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          remaining -= chunk.byteLength;
          if (remaining < 0) {
            const err = new Context7Error('CONTEXT7_RESPONSE_LIMIT');
            operation.abort(err);
            throw err;
          }
          controller.enqueue(chunk);
        },
      }));
      return new Response(limited, { status: response.status, headers });
    },
  });
}

async function withContext7Client<T>(
  run: (client: Client, account: string, signal: AbortSignal) => Promise<T>,
  callerSignal?: AbortSignal,
  options: Context7Options = {},
): Promise<T> {
  const url = pinnedUrl(options.endpointOverride);
  if (callerSignal?.aborted) throw new Context7Error('CONTEXT7_CANCELLED', 'ABORTED');
  const operation = new AbortController();
  const forwardAbort = () => operation.abort(new Context7Error('CONTEXT7_CANCELLED', 'ABORTED'));
  callerSignal?.addEventListener('abort', forwardAbort, { once: true });
  const transport = createPinnedTransport(url, operation);
  const client = new Client({ name: 'antifan-context7', version: '1.0' }, { enforceStrictCapabilities: true });
  const timer = setTimeout(
    () => operation.abort(new Context7Error('CONTEXT7_TIMEOUT', 'TIMEOUT')),
    options.timeoutMs ?? TIMEOUT_MS,
  );
  try {
    await client.connect(transport, { signal: operation.signal });
    const info = client.getServerVersion();
    const serverName = info?.name?.trim();
    if (!serverName || serverName.length > 100) throw new Context7Error('CONTEXT7_IDENTITY_INVALID');
    return await run(client, `${url.host} (${serverName})`, operation.signal);
  } catch (error) {
    if (operation.signal.reason instanceof Context7Error) throw operation.signal.reason;
    if (error instanceof Context7Error) throw error;
    throw new Context7Error('CONTEXT7_REQUEST_FAILED');
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener('abort', forwardAbort);
    try {
      await transport.terminateSession();
    } catch {
      // Best-effort close; never turn a completed read into an error.
    } finally {
      await client.close().catch(() => undefined);
    }
  }
}

async function listRemoteToolNames(client: Client, signal: AbortSignal): Promise<Set<string>> {
  const names = new Set<string>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  let total = 0;
  for (let page = 0; page < MAX_PAGES; page++) {
    const result: ListToolsResult = await client.request(
      { method: 'tools/list', params: cursor ? { cursor } : {} },
      ListToolsResultSchema,
      { signal },
    );
    total += result.tools.length;
    if (total > MAX_TOOLS) throw new Context7Error('CONTEXT7_CATALOG_LIMIT');
    for (const tool of result.tools) {
      if (ALLOWED_TOOLS.has(tool.name)) names.add(tool.name);
    }
    cursor = result.nextCursor;
    if (cursor === undefined) return names;
    if (cursors.has(cursor)) throw new Context7Error('CONTEXT7_CATALOG_LIMIT');
    cursors.add(cursor);
  }
  throw new Context7Error('CONTEXT7_CATALOG_LIMIT');
}

function boundToolOutput(raw: unknown): { content: Array<{ type: 'text'; text: string }>; truncated: boolean } {
  const items = Array.isArray(raw) ? raw : [];
  const out: Array<{ type: 'text'; text: string }> = [];
  let usedChars = 0;
  let truncated = false;
  for (const item of items) {
    if (out.length >= MAX_OUTPUT_BLOCKS) {
      truncated = true;
      break;
    }
    if (!item || typeof item !== 'object' || (item as { type?: unknown }).type !== 'text') continue;
    const text = (item as { text?: unknown }).text;
    if (typeof text !== 'string') continue;
    const budget = MAX_OUTPUT_CHARS - usedChars;
    if (budget <= 0) {
      truncated = true;
      break;
    }
    if (text.length > budget) {
      out.push({ type: 'text', text: text.slice(0, budget) });
      usedChars = MAX_OUTPUT_CHARS;
      truncated = true;
      break;
    }
    out.push({ type: 'text', text });
    usedChars += text.length;
  }
  return { content: out, truncated };
}

export async function discoverContext7(
  callerSignal?: AbortSignal,
  options: Context7Options = {},
): Promise<{ account: string; tools: Context7Tool[] }> {
  return withContext7Client(async (client, account, signal) => {
    const available = await listRemoteToolNames(client, signal);
    const tools = CONTEXT7_CATALOG.filter(tool => available.has(tool.name));
    if (!tools.length) throw new Context7Error('CONTEXT7_CATALOG_INVALID');
    return { account, tools };
  }, callerSignal, options);
}

export async function callContext7(
  account: string,
  toolName: string,
  args: Record<string, unknown>,
  checkGrant: () => void,
  callerSignal?: AbortSignal,
  options: Context7Options = {},
): Promise<unknown> {
  if (!ALLOWED_TOOLS.has(toolName)) {
    throw new Context7Error('CONTEXT7_TOOL_DENIED');
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new Context7Error('CONTEXT7_INVALID_ARGUMENT');
  }
  const parsed = toolName === 'resolve-library-id'
    ? resolveArgsSchema.safeParse(args)
    : queryDocsArgsSchema.safeParse(args);
  if (!parsed.success) {
    throw new Context7Error('CONTEXT7_INVALID_ARGUMENT');
  }
  return withContext7Client(async (client, currentAccount, signal) => {
    if (currentAccount !== account) throw new Context7Error('CONTEXT7_ACCOUNT_CHANGED');
    try {
      checkGrant();
    } catch {
      throw new Context7Error('CONNECTOR_REVOKED');
    }
    const result = await client.callTool({ name: toolName, arguments: parsed.data }, undefined, { signal });
    if (result.isError) throw new Context7Error('CONTEXT7_TOOL_FAILED');
    try {
      checkGrant();
    } catch {
      throw new Context7Error('CONNECTOR_REVOKED');
    }
    return boundToolOutput(result.content);
  }, callerSignal, options);
}
