import type {
  AutomationDefinition,
  AutomationRunRecord,
  AutomationRunStatus,
} from './types';

export interface ListRunsOptions {
  automationId?: string;
  status?: AutomationRunStatus;
  limit?: number;
}

export class AutomationStore {
  constructor(_customDataRoot?: string) {}

  public list(): AutomationDefinition[] {
    return [];
  }

  public get(_id: string): AutomationDefinition | null {
    return null;
  }

  public getLatestRunsByAutomation(): Map<string, AutomationRunRecord> {
    return new Map();
  }

  public listRuns(_options?: ListRunsOptions): AutomationRunRecord[] {
    return [];
  }
}
