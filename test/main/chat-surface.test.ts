import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  ChatSurface,
  ChatSurfaceError,
  type ChatClientPort,
  type ChatEvent,
} from '../../src/main/chat/chat-surface';

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void; reject: (error: Error) => void };

function deferred<T>(): Deferred<T> {
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  return { promise, resolve, reject };
}

class FakeClient implements ChatClientPort {
  disposed = false;
  cancelled: string[] = [];
  prompts: string[] = [];
  nextPrompt: Deferred<{ stopReason: string }> | null = null;
  notify: ((method: string, params: unknown) => void) | null = null;
  failInitialize: Error | null = null;

  async initialize(): Promise<{ protocolVersion: number }> {
    if (this.failInitialize) throw this.failInitialize;
    return { protocolVersion: 1 };
  }

  async newSession(): Promise<{ sessionId: string }> {
    return { sessionId: 'sess-1' };
  }

  prompt(_sessionId: string, text: string): Promise<{ stopReason: string }> {
    this.prompts.push(text);
    const pending = deferred<{ stopReason: string }>();
    this.nextPrompt = pending;
    return pending.promise;
  }

  cancel(sessionId: string): void {
    this.cancelled.push(sessionId);
  }

  dispose(): void {
    this.disposed = true;
  }
}

function makeSurface(initializeError?: Error) {
  const clients: FakeClient[] = [];
  const events: ChatEvent[] = [];
  let exitHandler: ((stderr: string) => void) | null = null;
  const surface = new ChatSurface({
    createClient: (options) => {
      const client = new FakeClient();
      client.failInitialize = initializeError ?? null;
      client.notify = options.onNotification;
      exitHandler = options.onExit;
      clients.push(client);
      return client;
    },
    emit: (event) => events.push(event),
    now: () => 1_000,
  });
  return { surface, clients, events, exit: (stderr = '') => exitHandler?.(stderr) };
}

const chunk = (text: string, kind = 'agent_message_chunk') => ({
  sessionId: 'sess-1',
  update: { sessionUpdate: kind, content: { type: 'text', text } },
});

describe('ChatSurface', () => {
  it('opens a chat through initialize + session/new and reports ready', async () => {
    const { surface, events } = makeSurface();
    const snapshot = await surface.open({ chatId: 'c1', cwd: 'E:/Work' });
    assert.equal(snapshot.status, 'ready');
    assert.equal(snapshot.sessionId, 'sess-1');
    assert.deepEqual(
      events.map((event) => (event.type === 'status' ? event.status : event.type)),
      ['starting', 'ready'],
    );
    surface.closeAll();
  });

  it('records the user turn before the agent answers and accumulates streamed text', async () => {
    const { surface, clients, events } = makeSurface();
    await surface.open({ chatId: 'c1', cwd: 'E:/Work' });
    const client = clients[0]!;

    const pending = surface.send('c1', 'hello');
    assert.equal(surface.snapshot('c1').status, 'busy');
    assert.deepEqual(
      surface.snapshot('c1').turns.map((turn) => [turn.role, turn.text]),
      [['user', 'hello']],
    );

    client.notify?.('session/update', chunk('Hi'));
    client.notify?.('session/update', chunk(' there'));
    assert.equal(surface.snapshot('c1').streaming, 'Hi there');
    client.notify?.('session/update', chunk('ignored thought', 'agent_thought_chunk'));
    assert.equal(surface.snapshot('c1').streaming, 'Hi there');

    client.nextPrompt!.resolve({ stopReason: 'end_turn' });
    const done = await pending;
    assert.equal(done.status, 'ready');
    assert.equal(done.streaming, '');
    assert.deepEqual(
      done.turns.map((turn) => [turn.role, turn.text]),
      [
        ['user', 'hello'],
        ['assistant', 'Hi there'],
      ],
    );
    const assistantTurn = events.find((event) => event.type === 'turn' && event.turn.role === 'assistant');
    assert.ok(assistantTurn, 'assistant turn event is emitted once the prompt settles');
    surface.closeAll();
  });

  it('rejects a second prompt while a turn is running and unknown chats', async () => {
    const { surface, clients } = makeSurface();
    await surface.open({ chatId: 'c1', cwd: 'E:/Work' });
    const pending = surface.send('c1', 'first');
    await assert.rejects(() => surface.send('c1', 'second'), (error: unknown) => {
      return error instanceof ChatSurfaceError && error.code === 'CHAT_BUSY';
    });
    await assert.rejects(() => surface.send('nope', 'x'), (error: unknown) => {
      return error instanceof ChatSurfaceError && error.code === 'CHAT_UNKNOWN';
    });
    clients[0]!.nextPrompt!.resolve({ stopReason: 'end_turn' });
    await pending;
    surface.closeAll();
  });

  it('forwards cancel to the ACP session', async () => {
    const { surface, clients } = makeSurface();
    await surface.open({ chatId: 'c1', cwd: 'E:/Work' });
    surface.send('c1', 'long task');
    surface.cancel('c1');
    assert.deepEqual(clients[0]!.cancelled, ['sess-1']);
    clients[0]!.nextPrompt!.resolve({ stopReason: 'cancelled' });
    surface.closeAll();
  });

  it('reports a start failure and refuses to send', async () => {
    const { surface } = makeSurface(new Error('no auth'));
    const snapshot = await surface.open({ chatId: 'c1', cwd: 'E:/Work' });
    assert.equal(snapshot.status, 'error');
    assert.match(snapshot.error ?? '', /no auth/);
    await assert.rejects(() => surface.send('c1', 'x'), (error: unknown) => {
      return error instanceof ChatSurfaceError && error.code === 'CHAT_NOT_READY';
    });
    surface.closeAll();
  });

  it('turns an agent exit into an error carrying the stderr tail', async () => {
    const { surface, exit } = makeSurface();
    await surface.open({ chatId: 'c1', cwd: 'E:/Work' });
    exit('boom: process exploded');
    const snapshot = surface.snapshot('c1');
    assert.equal(snapshot.status, 'error');
    assert.match(snapshot.error ?? '', /boom: process exploded/);
    surface.closeAll();
  });

  it('disposes the child on close and refuses later prompts', async () => {
    const { surface, clients } = makeSurface();
    await surface.open({ chatId: 'c1', cwd: 'E:/Work' });
    surface.close('c1');
    assert.equal(clients[0]!.disposed, true);
    assert.equal(surface.snapshot('c1').status, 'closed');
    await assert.rejects(() => surface.send('c1', 'x'), (error: unknown) => {
      return error instanceof ChatSurfaceError && error.code === 'CHAT_CLOSED';
    });
  });
});
