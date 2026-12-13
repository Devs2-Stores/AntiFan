/**
 * Process-wide lazy accessor for the main-process AutomationStore and AutomationScheduler.
 * Shared across IPC routes, MCP read-only capabilities, and app lifecycle startup/shutdown.
 */

import {
  AutomationScheduler,
  type AutomationRuntimeAdapters,
  type AutomationSchedulerOptions,
} from './scheduler';
import { AutomationStore } from './store';
import { getSharedSpawnQueue } from '../spawn/spawn-queue';

let sharedStore: AutomationStore | null = null;
let sharedScheduler: AutomationScheduler | null = null;
let pendingAdapters: AutomationRuntimeAdapters = {};

export function getAutomationStore(): AutomationStore {
  if (!sharedStore) {
    sharedStore = new AutomationStore();
  }
  return sharedStore;
}

/**
 * Registers runtime adapters (such as `deliverTerminalPrompt` wired to `TerminalManager`
 * in `src/main/index.ts`). Safe to call either before or after `getAutomationScheduler()`.
 */
export function configureAutomationAdapters(adapters: AutomationRuntimeAdapters): void {
  pendingAdapters = {
    ...pendingAdapters,
    ...(adapters.deliverTerminalPrompt !== undefined
      ? { deliverTerminalPrompt: adapters.deliverTerminalPrompt }
      : {}),
    ...(adapters.agentTurnExecutor !== undefined
      ? { agentTurnExecutor: adapters.agentTurnExecutor }
      : {}),
  };
  if (sharedScheduler) {
    sharedScheduler.setRuntimeAdapters(adapters);
  }
}

export function getAutomationScheduler(options?: Partial<AutomationSchedulerOptions>): AutomationScheduler {
  if (!sharedScheduler) {
    sharedScheduler = new AutomationScheduler({
      store: getAutomationStore(),
      spawnQueue: getSharedSpawnQueue(),
      ...pendingAdapters,
      ...options,
    });
  } else if (options?.deliverTerminalPrompt || options?.agentTurnExecutor) {
    sharedScheduler.setRuntimeAdapters({
      deliverTerminalPrompt: options.deliverTerminalPrompt,
      agentTurnExecutor: options.agentTurnExecutor,
    });
  }
  return sharedScheduler;
}

export function stopAutomationScheduler(): void {
  if (sharedScheduler) {
    sharedScheduler.stop();
  }
}

export async function disposeAutomationScheduler(): Promise<void> {
  if (sharedScheduler) {
    await sharedScheduler.dispose();
  }
}

export function setAutomationServiceForTests(store: AutomationStore | null, scheduler: AutomationScheduler | null): void {
  sharedStore = store;
  sharedScheduler = scheduler;
  pendingAdapters = {};
}
