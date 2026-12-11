/**
 * Process-wide lazy accessor for the main-process AutomationStore and AutomationScheduler.
 * Shared across IPC routes, MCP read-only capabilities, and app lifecycle startup/shutdown.
 */

import { AutomationScheduler, type AutomationSchedulerOptions } from './scheduler';
import { AutomationStore } from './store';
import { getSharedSpawnQueue } from '../spawn/spawn-queue';

let sharedStore: AutomationStore | null = null;
let sharedScheduler: AutomationScheduler | null = null;

export function getAutomationStore(): AutomationStore {
  if (!sharedStore) {
    sharedStore = new AutomationStore();
  }
  return sharedStore;
}

export function getAutomationScheduler(options?: Partial<AutomationSchedulerOptions>): AutomationScheduler {
  if (!sharedScheduler) {
    sharedScheduler = new AutomationScheduler({
      store: getAutomationStore(),
      spawnQueue: getSharedSpawnQueue(),
      ...options,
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
}
