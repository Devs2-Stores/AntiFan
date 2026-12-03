import type { NotificationSessionMeta } from './wiring';
import type { DesktopNotificationTarget } from './desktop-notifier';

export interface SessionProjectDeps {
  sessionName(sessionId: string): string | undefined;
  /** Project the terminal belongs to: `project:<id>` owner key, else its capsule's project. */
  projectIdForSession(sessionId: string): string | undefined;
  /** Human project name from the registry (not the id). */
  projectName(projectId: string): string | undefined;
}

/** Session meta for notifications: name, owning project id and its human name when one resolves. */
export function resolveNotificationSessionMeta(
  deps: SessionProjectDeps,
  sessionId: string,
): NotificationSessionMeta {
  const projectId = deps.projectIdForSession(sessionId);
  const projectName = projectId ? deps.projectName(projectId)?.trim() || undefined : undefined;
  return {
    name: deps.sessionName(sessionId) || sessionId,
    ...(projectId ? { projectId } : {}),
    ...(projectName ? { projectName } : {}),
  };
}

export interface NotificationClickDeps {
  /** Focus the project's own window (or its docked group in the manager). False when it has no live window. */
  focusProject(projectId: string): boolean;
  focusManager(): boolean;
  activateTerminal(sessionId: string): void;
  notifyRenderer(target: DesktopNotificationTarget): void;
}

/**
 * Click routing for a terminal notification: a known project always wins over the manager, and
 * the originating terminal is activated after the window is shown.
 */
export function routeTerminalNotificationClick(
  deps: NotificationClickDeps,
  target: DesktopNotificationTarget & { terminalSessionId: string },
): boolean {
  const focused =
    (target.projectId ? deps.focusProject(target.projectId) : false) || deps.focusManager();
  if (!focused) return false;
  deps.activateTerminal(target.terminalSessionId);
  deps.notifyRenderer(target);
  return true;
}
