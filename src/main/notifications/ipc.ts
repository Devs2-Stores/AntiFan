import {
  NOTIFICATION_CHANNELS,
  type DesktopNotificationConfig,
} from '../../shared/contracts';
import type { IpcRoute } from '../browser/ipc-router';
import {
  DesktopNotifier,
  normalizeDesktopNotificationConfig,
} from './desktop-notifier';
import { getDesktopNotifier } from './service';

export interface NotificationIpcDeps {
  getNotifier: () => DesktopNotifier;
}

export type NotificationIpcResult<T> =
  | ({ ok: true } & T)
  | { ok: false; code: 'INVALID_PAYLOAD' | 'INTERNAL_ERROR'; message: string };

const NOTIFICATION_SURFACES = ['sidebar', 'terminalPopout', 'toolbar'] as const;

export function createNotificationIpcHandlers(
  deps: NotificationIpcDeps = { getNotifier: () => getDesktopNotifier() },
) {
  return {
    getConfig(): NotificationIpcResult<{ config: DesktopNotificationConfig }> {
      try {
        return { ok: true, config: deps.getNotifier().getConfig() };
      } catch (err) {
        return {
          ok: false,
          code: 'INTERNAL_ERROR',
          message: err instanceof Error ? err.message : String(err),
        };
      }
    },

    setConfig(rawPayload?: unknown): NotificationIpcResult<{ config: DesktopNotificationConfig }> {
      if (!rawPayload || typeof rawPayload !== 'object' || Array.isArray(rawPayload)) {
        return {
          ok: false,
          code: 'INVALID_PAYLOAD',
          message: 'Notification config patch must be a plain object',
        };
      }
      try {
        const notifier = deps.getNotifier();
        const sanitized = normalizeDesktopNotificationConfig(rawPayload, notifier.getConfig());
        const updated = notifier.updateConfig(sanitized);
        return { ok: true, config: updated };
      } catch (err) {
        return {
          ok: false,
          code: 'INTERNAL_ERROR',
          message: err instanceof Error ? err.message : String(err),
        };
      }
    },
  };
}

export function createNotificationIpcRoutes(
  deps: NotificationIpcDeps = { getNotifier: () => getDesktopNotifier() },
): readonly IpcRoute[] {
  const handlers = createNotificationIpcHandlers(deps);
  return [
    {
      channel: NOTIFICATION_CHANNELS.GET_CONFIG,
      surface: NOTIFICATION_SURFACES,
      kind: 'handle',
      run: () => handlers.getConfig(),
    },
    {
      channel: NOTIFICATION_CHANNELS.SET_CONFIG,
      surface: NOTIFICATION_SURFACES,
      kind: 'handle',
      run: (_target, _event, args) => handlers.setConfig(args[0]),
    },
  ];
}

export const NOTIFICATION_IPC_ROUTES: readonly IpcRoute[] = createNotificationIpcRoutes();
