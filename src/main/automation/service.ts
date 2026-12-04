import { AutomationStore } from './store';

let sharedStore: AutomationStore | null = null;
const inertScheduler = {
  getInFlightIds(): ReadonlySet<string> {
    return new Set();
  },
};

export function getAutomationStore(): AutomationStore {
  if (!sharedStore) {
    sharedStore = new AutomationStore();
  }
  return sharedStore;
}

export function getAutomationScheduler(): { getInFlightIds(): ReadonlySet<string> } {
  return inertScheduler;
}
