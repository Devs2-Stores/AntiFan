/**
 * The chat surface: one ACP child process per open chat, its transcript, and the state
 * machine the renderer drives. The renderer keeps the composer local, so a keystroke never
 * waits on this module; a prompt is a separate, cancellable operation.
 *
 * Deliberately narrower than Orca's native-chat subsystem: text only, one session per chat,
 * no attachments, no history reload, no subagent tree.
 */

import { readAgentTextChunk } from './acp-client';

export type ChatStatus = 'starting' | 'ready' | 'busy' | 'error' | 'closed';

export interface ChatTurn {
  role: 'user' | 'assistant';
  text: string;
  at: number;
}

export interface ChatSnapshot {
  chatId: string;
  status: ChatStatus;
  sessionId: string | null;
  cwd: string;
  streaming: string;
  turns: ChatTurn[];
  error: string | null;
}

export type ChatEvent =
  | { type: 'status'; chatId: string; status: ChatStatus; error?: string }
  | { type: 'chunk'; chatId: string; kind: 'agent_message_chunk' | 'agent_thought_chunk'; text: string }
  | { type: 'turn'; chatId: string; turn: ChatTurn };

/** The slice of `AcpClient` this module needs, so tests can drive it without a child process. */
export interface ChatClientPort {
  initialize(): Promise<{ protocolVersion: number }>;
  newSession(params: { cwd: string }): Promise<{ sessionId: string }>;
  prompt(sessionId: string, text: string, timeoutMs?: number): Promise<{ stopReason: string }>;
  cancel(sessionId: string): void;
  dispose(): void;
}

export interface ChatSurfaceDeps {
  createClient: (options: {
    cwd: string;
    onNotification: (method: string, params: unknown) => void;
    onExit: (stderr: string) => void;
  }) => ChatClientPort;
  emit: (event: ChatEvent) => void;
  now?: () => number;
  promptTimeoutMs?: number;
}

export class ChatSurfaceError extends Error {
  readonly code: 'CHAT_UNKNOWN' | 'CHAT_BUSY' | 'CHAT_CLOSED' | 'CHAT_NOT_READY';
  constructor(code: ChatSurfaceError['code'], message: string) {
    super(message);
    this.name = 'ChatSurfaceError';
    this.code = code;
  }
}

interface ChatState {
  snapshot: ChatSnapshot;
  client: ChatClientPort | null;
  assistantBuffer: string;
}

const MAX_TURN_CHARS = 200_000;

export class ChatSurface {
  private readonly deps: ChatSurfaceDeps;
  private readonly chats = new Map<string, ChatState>();

  constructor(deps: ChatSurfaceDeps) {
    this.deps = deps;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** Opens a chat, or answers the existing one. Start failures land in `status:'error'`. */
  async open(params: { chatId: string; cwd: string }): Promise<ChatSnapshot> {
    const existing = this.chats.get(params.chatId);
    if (existing && existing.snapshot.status !== 'closed' && existing.snapshot.status !== 'error') {
      return this.snapshot(params.chatId);
    }
    if (existing) this.close(params.chatId);

    const state: ChatState = {
      snapshot: {
        chatId: params.chatId,
        status: 'starting',
        sessionId: null,
        cwd: params.cwd,
        streaming: '',
        turns: [],
        error: null,
      },
      client: null,
      assistantBuffer: '',
    };
    this.chats.set(params.chatId, state);
    this.emitStatus(state);

    const client = this.deps.createClient({
      cwd: params.cwd,
      onNotification: (method, notificationParams) => this.onNotification(state, method, notificationParams),
      onExit: (stderr) => this.onExit(state, stderr),
    });
    state.client = client;

    try {
      await client.initialize();
      const session = await client.newSession({ cwd: params.cwd });
      state.snapshot.sessionId = session.sessionId;
      state.snapshot.status = 'ready';
      this.emitStatus(state);
    } catch (error) {
      this.fail(state, error instanceof Error ? error.message : String(error));
    }
    return this.snapshot(params.chatId);
  }

  snapshot(chatId: string): ChatSnapshot {
    const state = this.require(chatId);
    return {
      ...state.snapshot,
      streaming: state.snapshot.streaming,
      turns: [...state.snapshot.turns],
    };
  }

  /**
   * Sends a prompt. The turn is recorded immediately so the transcript shows the user line
   * before any model latency; the promise settles when the agent finishes the turn.
   */
  async send(chatId: string, text: string): Promise<ChatSnapshot> {
    const state = this.require(chatId);
    if (state.snapshot.status === 'closed') throw new ChatSurfaceError('CHAT_CLOSED', `Chat ${chatId} is closed`);
    if (state.snapshot.status === 'starting') {
      throw new ChatSurfaceError('CHAT_NOT_READY', `Chat ${chatId} is still starting`);
    }
    if (state.snapshot.status === 'busy') throw new ChatSurfaceError('CHAT_BUSY', `Chat ${chatId} is busy`);
    if (state.snapshot.status === 'error') throw new ChatSurfaceError('CHAT_NOT_READY', `Chat ${chatId} failed: ${state.snapshot.error ?? 'unknown'}`);
    const sessionId = state.snapshot.sessionId;
    const client = state.client;
    if (!sessionId || !client) throw new ChatSurfaceError('CHAT_NOT_READY', `Chat ${chatId} has no ACP session`);

    const turn: ChatTurn = { role: 'user', text, at: this.now() };
    state.snapshot.turns.push(turn);
    state.snapshot.status = 'busy';
    state.snapshot.streaming = '';
    state.assistantBuffer = '';
    this.deps.emit({ type: 'turn', chatId, turn });
    this.emitStatus(state);

    try {
      await client.prompt(sessionId, text, this.deps.promptTimeoutMs);
      this.finishTurn(state);
    } catch (error) {
      this.fail(state, error instanceof Error ? error.message : String(error));
    }
    return this.snapshot(chatId);
  }

  cancel(chatId: string): void {
    const state = this.chats.get(chatId);
    if (!state || !state.snapshot.sessionId || !state.client) return;
    state.client.cancel(state.snapshot.sessionId);
  }

  close(chatId: string): void {
    const state = this.chats.get(chatId);
    if (!state) return;
    state.client?.dispose();
    state.client = null;
    if (state.snapshot.status !== 'closed') {
      state.snapshot.status = 'closed';
      this.emitStatus(state);
    }
  }

  closeAll(): void {
    for (const chatId of [...this.chats.keys()]) this.close(chatId);
  }

  list(): readonly ChatSnapshot[] {
    return [...this.chats.values()].map((state) => this.snapshot(state.snapshot.chatId));
  }

  private require(chatId: string): ChatState {
    const state = this.chats.get(chatId);
    if (!state) throw new ChatSurfaceError('CHAT_UNKNOWN', `Unknown chat: ${chatId}`);
    return state;
  }

  private onNotification(state: ChatState, method: string, params: unknown): void {
    if (method !== 'session/update') return;
    const chunk = readAgentTextChunk(params);
    if (!chunk) return;
    if (chunk.kind === 'agent_message_chunk') {
      state.assistantBuffer = (state.assistantBuffer + chunk.text).slice(-MAX_TURN_CHARS);
      state.snapshot.streaming = state.assistantBuffer;
    }
    this.deps.emit({ type: 'chunk', chatId: state.snapshot.chatId, kind: chunk.kind, text: chunk.text });
  }

  private finishTurn(state: ChatState): void {
    const text = state.assistantBuffer.trim();
    if (text.length > 0) {
      const turn: ChatTurn = { role: 'assistant', text, at: this.now() };
      state.snapshot.turns.push(turn);
      this.deps.emit({ type: 'turn', chatId: state.snapshot.chatId, turn });
    }
    state.assistantBuffer = '';
    state.snapshot.streaming = '';
    state.snapshot.status = 'ready';
    this.emitStatus(state);
  }

  private fail(state: ChatState, message: string): void {
    state.snapshot.status = 'error';
    state.snapshot.error = message;
    state.snapshot.streaming = '';
    state.assistantBuffer = '';
    this.emitStatus(state, message);
  }

  private onExit(state: ChatState, stderr: string): void {
    if (state.snapshot.status === 'closed') return;
    const detail = stderr.trim().slice(-400);
    this.fail(state, detail.length > 0 ? `ACP agent exited: ${detail}` : 'ACP agent exited');
  }

  private emitStatus(state: ChatState, error?: string): void {
    this.deps.emit({
      type: 'status',
      chatId: state.snapshot.chatId,
      status: state.snapshot.status,
      ...(error === undefined ? {} : { error }),
    });
  }
}
