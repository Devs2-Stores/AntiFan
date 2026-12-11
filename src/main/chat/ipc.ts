/**
 * Chat IPC: a thin translation of `ChatSurface` for the sidebar. Every handler answers the
 * `{ ok }` envelope the renderer already uses for automations, so a failure can name its code
 * instead of throwing across the bridge.
 */

import type { WebContents } from 'electron';
import { CHAT_CHANNELS } from '../../shared/contracts';
import type { IpcEvent, IpcRoute } from '../browser/ipc-router';
import { ChatSurfaceError, type ChatSnapshot, type ChatSurface } from './chat-surface';
import { getChatSurface, subscribeChatEvents } from './service';

export type ChatIpcResult<T> =
  | ({ ok: true } & T)
  | { ok: false; code: string; message: string };

/** Acknowledgement for the routes that answer without a snapshot. */
export type ChatIpcAck = ChatIpcResult<unknown>;

const CHAT_SURFACES = ['sidebar', 'terminalPopout'] as const;

function senderOf(event: IpcEvent): WebContents | undefined {
  return event && 'sender' in event ? event.sender : undefined;
}

function readChatId(value: unknown): string {
  const chatId = asRecord(value)?.chatId;
  return typeof chatId === 'string' ? chatId : '';
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function fail(error: unknown): { ok: false; code: string; message: string } {
  if (error instanceof ChatSurfaceError) return { ok: false, code: error.code, message: error.message };
  return { ok: false, code: 'INTERNAL_ERROR', message: error instanceof Error ? error.message : String(error) };
}

export function createChatIpcRoutes(surface: () => ChatSurface = getChatSurface): readonly IpcRoute[] {
  return [
    {
      channel: CHAT_CHANNELS.OPEN,
      surface: CHAT_SURFACES,
      kind: 'handle',
      run: async (_target, event, args): Promise<ChatIpcResult<{ snapshot: ChatSnapshot }>> => {
        const payload = asRecord(args[0]);
        const chatId = typeof payload?.chatId === 'string' ? payload.chatId : '';
        const cwd = typeof payload?.cwd === 'string' ? payload.cwd : '';
        if (!chatId || !cwd) return { ok: false, code: 'INVALID_PAYLOAD', message: 'chat open needs { chatId, cwd }' };
        subscribeChatEvents(senderOf(event));
        try {
          return { ok: true, snapshot: await surface().open({ chatId, cwd }) };
        } catch (error) {
          return fail(error);
        }
      },
    },
    {
      channel: CHAT_CHANNELS.SEND,
      surface: CHAT_SURFACES,
      kind: 'handle',
      run: async (_target, event, args): Promise<ChatIpcResult<{ snapshot: ChatSnapshot }>> => {
        const payload = asRecord(args[0]);
        const chatId = typeof payload?.chatId === 'string' ? payload.chatId : '';
        const text = typeof payload?.text === 'string' ? payload.text : '';
        if (!chatId || !text.trim()) return { ok: false, code: 'INVALID_PAYLOAD', message: 'chat send needs { chatId, text }' };
        subscribeChatEvents(senderOf(event));
        try {
          return { ok: true, snapshot: await surface().send(chatId, text) };
        } catch (error) {
          return fail(error);
        }
      },
    },
    {
      channel: CHAT_CHANNELS.CANCEL,
      surface: CHAT_SURFACES,
      kind: 'handle',
      run: (_target, _event, args): ChatIpcAck => {
        const chatId = readChatId(args[0]);
        if (!chatId) return { ok: false, code: 'INVALID_PAYLOAD', message: 'chat cancel needs { chatId }' };
        try {
          surface().cancel(chatId);
          return { ok: true };
        } catch (error) {
          return fail(error);
        }
      },
    },
    {
      channel: CHAT_CHANNELS.CLOSE,
      surface: CHAT_SURFACES,
      kind: 'handle',
      run: (_target, _event, args): ChatIpcAck => {
        const chatId = readChatId(args[0]);
        if (!chatId) return { ok: false, code: 'INVALID_PAYLOAD', message: 'chat close needs { chatId }' };
        try {
          surface().close(chatId);
          return { ok: true };
        } catch (error) {
          return fail(error);
        }
      },
    },
    {
      channel: CHAT_CHANNELS.LIST,
      surface: CHAT_SURFACES,
      kind: 'handle',
      run: (): ChatIpcResult<{ chats: readonly ChatSnapshot[] }> => {
        try {
          return { ok: true, chats: surface().list() };
        } catch (error) {
          return fail(error);
        }
      },
    },
  ];
}

export const CHAT_IPC_ROUTES: readonly IpcRoute[] = createChatIpcRoutes();
