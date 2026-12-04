export interface LeaderJobRow {
  job: string;
  state: string;
  ageHours?: number;
  rounds?: number;
  blocking?: string;
  needsMe?: boolean;
  stale?: boolean;
  deadWhy?: string | null;
  round?: number | null;
  kind?: string | null;
  roundsUsed?: number;
  worker?: string | null;
  runState?: string | null;
  silentMin?: number | null;
  lastTool?: string | null;
  workerAlive?: boolean | null;
  reportStatus?: string | null;
  leader?: string | null;
}

export type LeaderJobsBoard = Record<string, LeaderJobRow[]>;
