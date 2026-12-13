// Host-side tab identity helpers shared by the bridge, the control-plane runtime and index.ts.
// Pure lookups: no ownership policy beyond "what does this host say about this tab".

export interface HostTabLookupPort<TClosed = unknown, TSession = unknown> {
  resolveTargetTabId?: (tabId?: string | null) => string | undefined;
  getTabList?: () => Array<{ id: string; title?: string; url?: string; projectId?: string; capsuleId?: string }>;
  getTabSession?: (tabId: string) => TSession;
  getClosedTabInfo?: (tabId: string) => TClosed | undefined;
}

export interface TabOwnershipResolution {
  canonicalTabId: string;
  projectId?: string;
  workspaceId?: string;
  capsuleId?: string;
  partition?: string;
}

export interface TabDisplayHint {
  tabTitle?: string;
  tabUrl?: string;
}

export function resolveCanonicalHostTabId(host: HostTabLookupPort<unknown, unknown> | undefined, tabId: string): string {
  if (!host || typeof host.resolveTargetTabId !== 'function') return tabId;
  return host.resolveTargetTabId(tabId) ?? tabId;
}

export function resolveTabOwnershipFromHost<TSession = unknown>(
  tabId: string,
  host: HostTabLookupPort<unknown, TSession> | undefined,
  deps: {
    measuredTabAffiliation?: (canonicalTabId: string) => { projectId?: string; workspaceId?: string; capsuleId?: string } | undefined;
  } = {},
): TabOwnershipResolution | undefined {
  if (!host) return undefined;
  const canonicalTabId = resolveCanonicalHostTabId(host, tabId);
  const row = host.getTabList?.().find((t) => t?.id === canonicalTabId);
  const aff = deps.measuredTabAffiliation?.(canonicalTabId);
  const projectId = aff?.projectId ?? row?.projectId;
  const workspaceId = aff?.workspaceId;
  const capsuleId = aff?.capsuleId ?? row?.capsuleId;
  return {
    canonicalTabId,
    ...(projectId ? { projectId } : {}),
    ...(workspaceId ? { workspaceId } : {}),
    ...(capsuleId ? { capsuleId } : {}),
  };
}

export function resolveTabDisplayHintFromHost(
  tabId: string,
  host: HostTabLookupPort<unknown, unknown> | undefined,
): TabDisplayHint | undefined {
  if (!host) return undefined;
  const canonicalTabId = resolveCanonicalHostTabId(host, tabId);
  const row = host.getTabList?.().find((t) => t?.id === canonicalTabId);
  return row ? { tabTitle: row.title, tabUrl: row.url } : undefined;
}

export function describeClosedTabAcrossHosts<T>(
  tabId: string,
  hosts: Iterable<HostTabLookupPort<T, unknown>>,
): T | undefined {
  for (const host of hosts) {
    const canonicalTabId = resolveCanonicalHostTabId(host, tabId);
    const info = host.getClosedTabInfo?.(canonicalTabId) ?? host.getClosedTabInfo?.(tabId);
    if (info) return info;
  }
  return undefined;
}
