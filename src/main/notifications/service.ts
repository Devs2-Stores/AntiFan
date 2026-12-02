import {
  DesktopNotifier,
  type DesktopNotificationDispatchResult,
  type DesktopNotificationTarget,
  type DesktopNotifierOptions,
} from './desktop-notifier';

let sharedNotifier: DesktopNotifier | null = null;

export function getDesktopNotifier(options?: DesktopNotifierOptions): DesktopNotifier {
  if (!sharedNotifier) {
    sharedNotifier = new DesktopNotifier(options);
  }
  return sharedNotifier;
}

export function disposeDesktopNotifier(): void {
  if (sharedNotifier) {
    sharedNotifier.dispose();
    sharedNotifier = null;
  }
}

export function setDesktopNotifierForTests(notifier: DesktopNotifier | null): void {
  sharedNotifier = notifier;
}

/**
 * Shared hook for RAM-gate spawn queue notifications (`orca-gap/spawn-ram-gate-queue`).
 * Safe to call even when notifications are disabled or Electron is absent.
 */
export function notifyRamGateQueued(params: {
  sourceId: string;
  label?: string;
  reason?: string;
  queuedCount?: number;
  availableMb?: number;
  target?: DesktopNotificationTarget;
}): DesktopNotificationDispatchResult {
  return getDesktopNotifier().notifyRamGateQueued(params);
}
