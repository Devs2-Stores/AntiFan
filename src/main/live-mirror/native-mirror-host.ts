import type { NativeTabHost } from '../browser/native-tab-host';
import type { MirrorHost, MirrorWebContents } from './live-mirror-server';

const adapters = new WeakMap<NativeTabHost, MirrorHost>();

/** The live mirror's view of one AntiFan window; one stable adapter per window. */
export function toMirrorHost(host: NativeTabHost): MirrorHost {
  const cached = adapters.get(host);
  if (cached) return cached;
  // Every MirrorWebContents this adapter hands out is the host's own Electron WebContents,
  // so handing one back to the host is the identity, not a reinterpretation.
  const electronWc = (wc: MirrorWebContents) => wc as unknown as Electron.WebContents;
  const adapter: MirrorHost = {
    key: host.windowOwnerKey(),
    label: () => host.windowOwnerKey(),
    listTabs: () => host.getTabList(),
    activeTabId: () => host.getActiveTabId(),
    webContents: (tabId) => host.getTabWebContents(tabId),
    inputScale: (wc) => host.getInputScale(electronWc(wc)),
    activate: (tabId) => host.trySwitchTab(tabId, { plane: 'user' }),
    navigate: (tabId, url) => host.navigate(tabId, url),
    reload: (tabId) => host.reload(tabId),
    goBack: (tabId) => host.goBack(tabId),
    goForward: (tabId) => host.goForward(tabId),
    closeTab: (tabId) => host.closeTab(tabId, 'live-mirror'),
    createTab: (url) => {
      host.createTab(url, true);
    },
    windowHidden: (tabId) => host.getHostWindowPresentation(tabId)?.hostWindowHidden ?? false,
    showWindow: (tabId) => {
      host.restoreHostWindowUnfocused(tabId);
    },
    cdp: (wc, method, params, timeoutMs) => host.sendCdpCommand(electronWc(wc), method, params, timeoutMs),
  };
  adapters.set(host, adapter);
  return adapter;
}
