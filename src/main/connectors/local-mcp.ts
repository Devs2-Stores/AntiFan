import { createHash } from 'node:crypto';
import { request, type IncomingMessage } from 'node:http';
import { Readable } from 'node:stream';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ListToolsResultSchema, type ListToolsResult } from '@modelcontextprotocol/sdk/types.js';

const MAX_TOOLS = 256;
const MAX_PAGES = 16;
const MAX_RPC_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 20_000;

interface LocalTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  write: boolean;
}

// Only locally constructed errors may cross the connector boundary. SDK and
// network exceptions can include HTTP bodies, session IDs and server messages.
class LocalError extends Error {
  // The settlement classifier reads `code`, never the message: without it a
  // post-dispatch timeout settles `failed` and invites a duplicate effect.
  readonly code: string;
  constructor(message: string, code: string = message) { super(message); this.code = code; }
}

function endpointUrl(endpoint: string): URL {
  // Check the raw authority first: URL normalizes integer, hex and abbreviated IPv4.
  if (typeof endpoint !== 'string' || endpoint.length > 2048 ||
      !/^http:\/\/127\.0\.0\.1(?::[1-9]\d{0,4})?\/[^\s\\?#\x00-\x1f\x7f]*$/.test(endpoint)) {
    throw new LocalError('MCP_ENDPOINT_INVALID');
  }
  try {
    return new URL(endpoint);
  } catch {
    throw new LocalError('MCP_ENDPOINT_INVALID');
  }
}

function localTransport(url: URL, operation: AbortController): StreamableHTTPClientTransport {
  let remaining = MAX_RPC_BYTES;
  return new StreamableHTTPClientTransport(url, {
    reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 0, maxReconnectionDelay: 0, reconnectionDelayGrowFactor: 1 },
    // Use a direct socket for *all* SDK requests, including the optional GET
    // stream. No environment proxy, ambient credentials or automatic redirects.
    fetch: async (target, init = {}) => {
      if (String(target) !== url.href || (init.body != null && typeof init.body !== 'string')) {
        throw new LocalError('MCP_REQUEST_INVALID');
      }
      if (init.body && Buffer.byteLength(init.body) > MAX_RPC_BYTES) throw new LocalError('MCP_REQUEST_LIMIT');
      const headers: Record<string, string> = {};
      new Headers(init.headers).forEach((value, key) => { headers[key] = value; });
      // A failed initialize may already have aborted the SDK transport. DELETE
      // still has to reach the server if it issued a session ID.
      const signal = init.method === 'DELETE' ? AbortSignal.timeout(1500) :
        init.signal ? AbortSignal.any([operation.signal, init.signal]) : operation.signal;
      const { promise, resolve, reject } = Promise.withResolvers<IncomingMessage>();
      const req = request(url, { method: init.method, headers, agent: false, signal });
      const closed = () => reject(new LocalError('MCP_REQUEST_FAILED'));
      req.once('error', reject).once('close', closed);
      req.once('response', incoming => {
        req.off('close', closed);
        resolve(incoming);
      });
      req.end(init.body ?? undefined);
      const response = await promise;
      const status = response.statusCode ?? 500;
      const responseHeaders = new Headers();
      for (const key of ['content-type', 'mcp-session-id']) {
        const value = response.headers[key];
        if (typeof value === 'string') responseHeaders.set(key, value);
      }
      if (status !== 200 || init.method === 'DELETE') {
        response.destroy();
        if (status >= 300 && status < 400) {
          const error = new LocalError('MCP_REDIRECT_REFUSED');
          operation.abort(error);
          throw error;
        }
        return new Response(null, { status, headers: responseHeaders });
      }
      const stream = Readable.toWeb(response, { strategy: { highWaterMark: 1 } }) as ReadableStream<Uint8Array>;
      const body = stream.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          remaining -= chunk.byteLength;
          if (remaining < 0) {
            // The server answered, so a dispatched write may already have landed; the
            // payload is discarded unread. Indeterminate, never a clean `failed`.
            const error = new LocalError('MCP_RESPONSE_LIMIT', 'EXECUTION_UNKNOWN');
            operation.abort(error);
            throw error;
          }
          controller.enqueue(chunk);
        },
      }));
      return new Response(body, { status, headers: responseHeaders });
    },
  });
}

async function withClient<T>(endpoint: string, run: (client: Client, account: string, signal: AbortSignal) => Promise<T>, callerSignal?: AbortSignal): Promise<T> {
  const url = endpointUrl(endpoint);
  if (callerSignal?.aborted) throw new LocalError('MCP_CANCELLED', 'ABORTED');
  const operation = new AbortController();
  // Owner cancellation must reach the socket, or a dispatched write keeps running
  // after the caller gave up and the receipt claims a cancel that never happened.
  const forwardAbort = () => operation.abort(new LocalError('MCP_CANCELLED', 'ABORTED'));
  callerSignal?.addEventListener('abort', forwardAbort, { once: true });
  const transport = localTransport(url, operation);
  const client = new Client({ name: 'antifan-local', version: '1.0' }, { enforceStrictCapabilities: true });
  const timer = setTimeout(() => operation.abort(new LocalError('MCP_TIMEOUT', 'TIMEOUT')), TIMEOUT_MS);
  try {
    await client.connect(transport, { signal: operation.signal });
    const info = client.getServerVersion();
    if (!info?.name.trim() || !info.version.trim()) throw new LocalError('MCP_IDENTITY_INVALID');
    // Bind grants to the endpoint and advertised identity, never a transient
    // MCP session. Don't put the server-controlled name or path into the label.
    const id = createHash('sha256').update(JSON.stringify([url.href, info.name, info.version])).digest('hex');
    return await run(client, `${url.host}#${id.slice(0, 32)}`, operation.signal);
  } catch (error) {
    if (operation.signal.reason instanceof LocalError) throw operation.signal.reason;
    if (error instanceof LocalError) throw error;
    throw new Error('MCP_REQUEST_FAILED');
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener('abort', forwardAbort);
    // Teardown is best effort: a tool call that already ran must not be reported as
    // failed because the optional session close did, or the caller retries an effect
    // that already landed. A failed run keeps its own error, not this one.
    try {
      await transport.terminateSession();
    } catch {
      // ignore
    } finally {
      await client.close();
    }
  }
}

async function catalog(client: Client, signal: AbortSignal): Promise<LocalTool[]> {
  const tools: LocalTool[] = [];
  const names = new Set<string>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    // Parse the SDK wire schema without compiling server-provided outputSchema
    // into executable validators in Electron main (the listTools shortcut does).
    const result: ListToolsResult = await client.request({ method: 'tools/list', params: { cursor } }, ListToolsResultSchema, { signal });
    if (tools.length + result.tools.length > MAX_TOOLS) throw new LocalError('MCP_CATALOG_LIMIT');
    for (const tool of result.tools) {
      if (!/^[\w.-]{1,128}$/.test(tool.name) || names.has(tool.name)) throw new LocalError('MCP_CATALOG_INVALID');
      names.add(tool.name);
      tools.push({ name: tool.name, description: tool.description ?? '', inputSchema: tool.inputSchema, write: true });
    }
    cursor = result.nextCursor;
    if (cursor === undefined) return tools;
    if (cursors.has(cursor)) throw new LocalError('MCP_CATALOG_LIMIT');
    cursors.add(cursor);
  }
  throw new LocalError('MCP_CATALOG_LIMIT');
}

export async function discoverMcp(endpoint: string): Promise<{ account: string; tools: LocalTool[] }> {
  return withClient(endpoint, async (client, account, signal) => ({ account, tools: await catalog(client, signal) }));
}

export async function callMcp(endpoint: string, account: string, name: string, args: Record<string, unknown>, checkGrant: () => void, callerSignal?: AbortSignal): Promise<unknown> {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('MCP_ARGS_INVALID');
  return withClient(endpoint, async (client, current, signal) => {
    if (current !== account) throw new LocalError('MCP_ACCOUNT_CHANGED');
    const tools = await catalog(client, signal);
    if (!tools.some(tool => tool.name === name)) throw new LocalError('MCP_TOOL_NOT_FOUND');
    // A fresh handshake and paged discovery can outlive approval, cancellation or disconnect.
    try { checkGrant(); } catch { throw new LocalError('CONNECTOR_REVOKED'); }
    const result = await client.callTool({ name, arguments: args }, undefined, { signal });
    if (result.isError) throw new LocalError('MCP_TOOL_FAILED');
    const { content, structuredContent } = result;
    return structuredContent ? { content, structuredContent } : { content };
  }, callerSignal);
}
