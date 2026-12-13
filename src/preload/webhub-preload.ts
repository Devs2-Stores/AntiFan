import { contextBridge, ipcRenderer } from 'electron';
import { PROJECT_WINDOW_CHANNELS } from '../shared/contracts';
import type { WebHubRequest, WebHubState } from '../shared/contracts';

/**
 * The one Web Hub window talks to Main through a single op channel: it never touches a tab,
 * a shell or another window directly, so a hub page that reconnects cannot address a window
 * it does not own.
 */
contextBridge.exposeInMainWorld('webhub', {
  op: (request: WebHubRequest): Promise<WebHubState> => ipcRenderer.invoke(PROJECT_WINDOW_CHANNELS.WEBHUB, request),
  onEvent: (listener: (state: WebHubState) => void): (() => void) => {
    const handler = (_event: unknown, state: WebHubState): void => listener(state);
    ipcRenderer.on(PROJECT_WINDOW_CHANNELS.WEBHUB_EVENT, handler);
    return () => ipcRenderer.removeListener(PROJECT_WINDOW_CHANNELS.WEBHUB_EVENT, handler);
  },
});
