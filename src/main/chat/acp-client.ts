/**
 * Minimal ACP (Agent Client Protocol) client for AntiFan.
 *
 * Wire format: JSON-RPC 2.0 over the agent's stdio, one JSON object per line — the framing
 * Orca's `acp-json-rpc-peer` uses. `initialize` negotiates protocol version 1 and declares
 * that this client offers no filesystem or terminal capabilities, so an agent never routes a
 * tool through a surface AntiFan does not implement.
 *
 * The client owns exactly one child process. Inbound `session/update` lines go to
 * `onNotification`; a prompt call waits only for its own response, never for the stream.
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { z } from 'zod';

export const ACP_PROTOCOL_VERSION = 1;

const DEFAULT_REQUEST_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_MAX_LINE_BYTES = 16 * 1024 * 1024;
const STDERR_TAIL_BYTES = 8 * 1024;

const EnvelopeSchema = z.object({
  id: z.union([z.number(), z.string()]).optional(),
  method: z.string().optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
  error: z.object({ code: z.number(), message: z.string() }).optional(),
});
type Envelope = z.infer<typeof EnvelopeSchema>;

const InitializeResultSchema = z.object({
  protocolVersion: z.number(),
  agentCapabilities: z.record(z.string(), z.unknown()).optional(),
  authMethods: z.array(z.object({ id: z.string(), name: z.string().optional() })).optional(),
  agentInfo: z.object({ name: z.string().optional(), version: z.string().optional() }).optional(),
});
export type AcpInitializeResult = z.infer<typeof InitializeResultSchema>;

const NewSessionResultSchema = z.object({
  sessionId: z.string().min(1),
  models: z.unknown().optional(),
});
export type AcpNewSessionResult = z.infer<typeof NewSessionResultSchema>;

const PromptResultSchema = z.object({ stopReason: z.string() });
export type AcpPromptResult = z.infer<typeof PromptResultSchema>;

const SessionUpdateSchema = z.object({
  sessionId: z.string(),
  update: z.object({
    sessionUpdate: z.string(),
    content: z.object({ type: z.string(), text: z.string().optional() }).optional(),
  }),
});
export type AcpSessionUpdate = z.infer<typeof SessionUpdateSchema>['update'];

export interface AcpClientOptions {
  /** Executable that speaks ACP on stdio, e.g. `omp` with `['acp']`. */
  command: string;
  args: readonly string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** Inbound agent notifications (`session/update`, `session/request_permission`, ...). */
  onNotification?: (method: string, params: unknown) => void;
  /** Called once when the child exits, carrying the stderr tail kept for diagnostics. */
  onExit?: (info: AcpExitInfo) => void;
  requestTimeoutMs?: number;
  maxLineBytes?: number;
}

export interface AcpExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
  stderr: string;
}

export interface AcpAgentTextChunk {
  sessionId: string;
  /** `agent_message_chunk` or `agent_thought_chunk`. */
  kind: 'agent_message_chunk' | 'agent_thought_chunk';
  text: string;
}

type PendingCall = {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout | null;
};

export class AcpProtocolError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.name = 'AcpProtocolError';
    this.code = code;
  }
}

/**
 * Reads the streamed text out of a `session/update` notification. Content blocks with no
 * text (tool calls, plans, mode changes) answer null so callers keep one code path.
 */
export function readAgentTextChunk(params: unknown): AcpAgentTextChunk | null {
  const parsed = SessionUpdateSchema.safeParse(params);
  if (!parsed.success) return null;
  const { sessionId, update } = parsed.data;
  const kind = update.sessionUpdate;
  if (kind !== 'agent_message_chunk' && kind !== 'agent_thought_chunk') return null;
  const content = update.content;
  if (!content || content.type !== 'text' || typeof content.text !== 'string') return null;
  return { sessionId, kind, text: content.text };
}

/** `{sessionId, prompt:[{type:'text', text}]}` — the request shape `session/prompt` takes. */
export function buildPromptRequest(
  sessionId: string,
  text: string,
): { sessionId: string; prompt: { type: 'text'; text: string }[] } {
  return { sessionId, prompt: [{ type: 'text', text }] };
}

export class AcpClient {
  private readonly options: AcpClientOptions;
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, PendingCall>();
  private readonly maxLineBytes: number;
  private nextId = 1;
  private buffer = '';
  private stderrTail = '';
  private exitReported = false;
  private disposed = false;
  private initialized: Promise<AcpInitializeResult> | null = null;

  constructor(options: AcpClientOptions) {
    this.options = options;
    this.maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
    this.child = spawn(options.command, [...options.args], {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    }) as ChildProcessWithoutNullStreams;

    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk: string) => this.consume(chunk));
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk: string) => this.keepStderr(chunk));
    this.child.on('error', (error: Error) => {
      this.failAll(new Error(`ACP agent failed to start: ${error.message}`));
    });
    this.child.on('exit', (code, signal) => {
      this.reportExit(code, signal);
      this.failAll(new Error(`ACP agent exited (code ${code ?? 'null'}, signal ${signal ?? 'none'})`));
    });
  }

  get pid(): number | undefined {
    return this.child.pid ?? undefined;
  }

  get closed(): boolean {
    return this.disposed || this.child.exitCode !== null || this.child.signalCode !== null;
  }

  /** Negotiation is memoized; a rejected initialize clears so a retry can renegotiate. */
  initialize(): Promise<AcpInitializeResult> {
    this.initialized ??= this.request('initialize', {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'antifan', version: '1.0.0' },
    })
      .then((raw) => {
        const parsed = InitializeResultSchema.parse(raw);
        if (parsed.protocolVersion !== ACP_PROTOCOL_VERSION) {
          throw new AcpProtocolError(
            -32602,
            `Unsupported ACP protocol version: ${parsed.protocolVersion}`,
          );
        }
        return parsed;
      })
      .catch((error: Error) => {
        this.initialized = null;
        throw error;
      });
    return this.initialized;
  }

  async newSession(params: {
    cwd: string;
    mcpServers?: readonly unknown[];
  }): Promise<AcpNewSessionResult> {
    await this.initialize();
    const raw = await this.request('session/new', {
      cwd: params.cwd,
      mcpServers: params.mcpServers ?? [],
    });
    return NewSessionResultSchema.parse(raw);
  }

  async prompt(sessionId: string, text: string, timeoutMs?: number): Promise<AcpPromptResult> {
    const raw = await this.request('session/prompt', buildPromptRequest(sessionId, text), timeoutMs);
    return PromptResultSchema.parse(raw);
  }

  cancel(sessionId: string): void {
    this.notify('session/cancel', { sessionId });
  }

  request(method: string, params: unknown, timeoutMs?: number): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error(`ACP client is closed (${method})`));
    const id = this.nextId++;
    const limit = timeoutMs ?? this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    const timer =
      limit > 0
        ? setTimeout(() => {
            this.pending.delete(id);
            reject(new Error(`ACP request timed out after ${limit}ms: ${method}`));
          }, limit)
        : null;
    timer?.unref?.();
    this.pending.set(id, {
      method,
      resolve,
      reject,
      timer,
    });
    this.write({ jsonrpc: '2.0', id, method, params });
    return promise;
  }

  notify(method: string, params: unknown): void {
    if (this.closed) return;
    this.write({ jsonrpc: '2.0', method, params });
  }

  respond(id: number | string, result: unknown): void {
    this.write({ jsonrpc: '2.0', id, result });
  }

  respondError(id: number | string, code: number, message: string): void {
    this.write({ jsonrpc: '2.0', id, error: { code, message } });
  }

  /** Terminates the child. Pending calls reject with a disposal error, never hang. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.failAll(new Error('ACP client disposed'));
    this.reportExit(null, null);
    try {
      this.child.stdin.end();
    } catch {}
    try {
      this.child.kill();
    } catch {}
  }

  private write(message: Record<string, unknown>): void {
    try {
      this.child.stdin.write(`${JSON.stringify(message)}\n`);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.failAll(new Error(`ACP write failed: ${reason}`));
    }
  }

  private keepStderr(chunk: string): void {
    this.stderrTail = (this.stderrTail + chunk).slice(-STDERR_TAIL_BYTES);
  }

  private reportExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.exitReported) return;
    this.exitReported = true;
    this.options.onExit?.({ code, signal, stderr: this.stderrTail });
  }

  /** Splits the stream on newlines and drops oversized garbage without losing the next line. */
  private consume(chunk: string): void {
    this.buffer += chunk;
    let index = this.buffer.indexOf('\n');
    while (index >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (line.length > 0) this.handleLine(line);
      index = this.buffer.indexOf('\n');
    }
    if (this.buffer.length > this.maxLineBytes) this.buffer = '';
  }

  private handleLine(line: string): void {
    if (line.length > this.maxLineBytes) return;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      return;
    }
    const parsed = EnvelopeSchema.safeParse(raw);
    if (!parsed.success) return;
    const message: Envelope = parsed.data;

    if (typeof message.id === 'number' && message.method === undefined) {
      const call = this.pending.get(message.id);
      if (!call) return;
      this.pending.delete(message.id);
      clearTimeout(call.timer ?? undefined);
      if (message.error) {
        call.reject(new AcpProtocolError(message.error.code, `${call.method}: ${message.error.message}`));
      } else {
        call.resolve(message.result);
      }
      return;
    }

    if (message.method === undefined) return;
    if (message.id !== undefined) {
      this.answerInboundRequest(message.id, message.method);
      return;
    }
    this.options.onNotification?.(message.method, message.params);
  }

  /**
   * The agent asked this client for something. AntiFan grants nothing implicitly: a
   * permission request is answered `cancelled`, any other request is method-not-found, so
   * the agent falls back to its own tool surface instead of waiting forever.
   */
  private answerInboundRequest(id: number | string, method: string): void {
    if (method === 'session/request_permission') {
      this.respond(id, { outcome: { outcome: 'cancelled' } });
      return;
    }
    this.respondError(id, -32601, `AntiFan does not implement ${method}`);
  }

  private failAll(error: Error): void {
    for (const [, call] of this.pending) {
      clearTimeout(call.timer ?? undefined);
      call.reject(error);
    }
    this.pending.clear();
  }
}
