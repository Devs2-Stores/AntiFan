/**
 * A Leader terminal has full authority over the web tabs of the projects its workers live in, the
 * same way it already drives their terminals. A tab belongs to a Leader's workers when a worker
 * terminal owns it (created it or holds it in its session pool) or when the tab measures into the
 * project a worker terminal is filed under, so a tab the user opened in that project counts too.
 *
 * Pure decision logic: the composition root supplies the live facts, so this file touches no host.
 */
export interface LeaderTabAuthorityDeps {
  isLeader(terminalId: string): boolean;
  /** Terminal ids recorded as workers of the Leader. */
  workersOf(leaderId: string): string[];
  /** Terminals that own the tab: its creator and every session pool or affinity that holds it. */
  tabOwnerTerminals(tabId: string): string[];
  /** Project the tab measures into, when it measures into one. */
  tabProjectId(tabId: string): string | undefined;
  /** Project the terminal is filed under, when it is filed under one. */
  terminalProjectId(terminalId: string): string | undefined;
}

export interface LeaderTabAuthority {
  /** The terminal is a Leader and the tab belongs to one of its workers (or their projects). */
  leaderDrivesTab(terminalId: string, tabId: string): boolean;
  /**
   * The same decision keyed by the tab a session is bound to: true when a terminal that owns
   * `primaryTabId` is a Leader driving `requestedTabId`.
   */
  leaderDrivesViaPrimary(primaryTabId: string, requestedTabId: string): boolean;
}

export function createLeaderTabAuthority(deps: LeaderTabAuthorityDeps): LeaderTabAuthority {
  const leaderDrivesTab = (terminalId: string, tabId: string): boolean => {
    if (!terminalId || !tabId || !deps.isLeader(terminalId)) return false;
    const workers = deps.workersOf(terminalId);
    if (workers.length === 0) return false;
    const workerSet = new Set(workers);
    if (deps.tabOwnerTerminals(tabId).some((owner) => workerSet.has(owner))) return true;
    const tabProject = deps.tabProjectId(tabId);
    if (!tabProject) return false;
    return workers.some((worker) => deps.terminalProjectId(worker) === tabProject);
  };
  const leaderDrivesViaPrimary = (primaryTabId: string, requestedTabId: string): boolean => {
    if (!primaryTabId || !requestedTabId) return false;
    return deps.tabOwnerTerminals(primaryTabId).some((owner) => leaderDrivesTab(owner, requestedTabId));
  };
  return { leaderDrivesTab, leaderDrivesViaPrimary };
}
