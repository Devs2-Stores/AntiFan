export interface DaemonVersionStatus {
  running?: string;
  staged?: string;
  outdated: boolean;
}

export function daemonVersionStatus(): DaemonVersionStatus {
  return { outdated: false };
}
