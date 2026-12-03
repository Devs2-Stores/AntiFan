/**
 * Process-wide chat surface. One `ChatSurface` owns every open ACP chat; this module supplies
 * the real client factory, the renderer fan-out, and the shutdown hook, so the IPC layer stays
 * a thin translation of the state machine.
 *
 * No child process is spawned until the renderer opens a chat, so a session that never uses
 * chat pays nothing.
 */

import { app, type WebContents } from 'electron';
import { CHAT_CHANNELS } from '../../shared/contracts';
import { safeSendWebContents } from '../browser/web-contents-guard';
import { AcpClient } from './acp-client';
import { ChatSurface, type ChatClientPort, type ChatEvent } from './chat-surface';

/** A user prompt can legitimately run for a long time; only a dead agent should hit this. */
const PROMPT_TIMEOUT_MS = 60 * 60_000;

const subscribers = new Set<WebContents>();
let surface: ChatSurface | null = null;

function broadcast(event: ChatEvent): void {
  for (const contents of subscribers) {
    if (contents.isDestroyed()) {
      subscribers.delete(contents);
      continue;
    }
    safeSendWebContents(contents, CHAT_CHANNELS.EVENT, event);
  }
}

/** The window that opened a chat receives its events; nothing else in the app does. */
export function subscribeChatEvents(contents: WebContents | undefined): void {
  if (!contents || contents.isDestroyed()) return;
  subscribers.add(contents);
}

function createClient(options: {
  cwd: string;
  onNotification: (method: string, params: unknown) => void;
  onExit: (stderr: string) => void;
}): ChatClientPort {
  const client = new AcpClient({
    command: 'omp',
    args: ['acp'],
    cwd: options.cwd,
    onNotification: options.onNotification,
    onExit: (info) => options.onExit(info.stderr),
  });
  return {
    initialize: () => client.initialize(),
    newSession: (params) => client.newSession(params),
    prompt: (sessionId, text) => client.prompt(sessionId, text, PROMPT_TIMEOUT_MS),
    cancel: (sessionId) => client.cancel(sessionId),
    dispose: () => client.dispose(),
  };
}

export function getChatSurface(): ChatSurface {
  if (surface) return surface;
  surface = new ChatSurface({ createClient, emit: broadcast, promptTimeoutMs: PROMPT_TIMEOUT_MS });
  // An ACP child would otherwise outlive the app as an orphan `omp acp` process.
  app.on('before-quit', () => {
    surface?.closeAll();
    subscribers.clear();
  });
  return surface;
}
