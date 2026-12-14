import { app, BrowserWindow, dialog, safeStorage as electronSafeStorage } from 'electron';
import { slotKeyOf, type ConnectorBackend } from './app-connectors';
import { callGoogle, discoverGoogle } from './google';
import { callGithub, discoverGithub } from './github';
import { callMcp, discoverMcp } from './local-mcp';
import { callContext7, discoverContext7 } from './context7';
import {
  callGmail,
  clearGmailClient,
  discoverGmail,
  getGmailClientMeta,
  importGmailDesktopClientFromFile,
} from './gmail';
import {
  callCloudflare,
  discoverCloudflareApiTokenFromFile,
  discoverCloudflareOAuth,
  probeCloudflareRestToolsForDraft,
} from './cloudflare';
import { ConnectorSecretStore, type ConnectorSafeStorage } from './secret-store';

// Show exactly what is being authorized. Never truncate a tool name, host or argument.
function display(value: unknown) {
  return JSON.stringify(value, null, 2).replace(/[\u202a-\u202e\u2066-\u2069]/g, c => `\\u${c.charCodeAt(0).toString(16)}`);
}

async function pickJsonFile(title: string): Promise<string | null> {
  const parent = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
  const opts: Electron.OpenDialogOptions = {
    title,
    properties: ['openFile'],
    filters: [{ name: 'JSON', extensions: ['json'] }],
  };
  const res = parent ? await dialog.showOpenDialog(parent, opts) : await dialog.showOpenDialog(opts);
  if (res.canceled || !res.filePaths.length) return null;
  return res.filePaths[0] ?? null;
}

export interface ElectronConnectorsOptions {
  configDir?: string;
  safeStorage?: ConnectorSafeStorage;
}

export function electronConnectors(
  projectName: (id: string) => string,
  options: ElectronConnectorsOptions = {},
): ConnectorBackend {
  const secretStore = options.configDir
    ? new ConnectorSecretStore(options.configDir, options.safeStorage ?? electronSafeStorage)
    : undefined;

  if (secretStore && typeof app?.once === 'function') {
    app.once('will-quit', () => secretStore.close());
  }

  const requireStore = (): ConnectorSecretStore => {
    if (!secretStore) throw new Error('CONNECTOR_STORAGE_UNAVAILABLE');
    return secretStore;
  };

  return {
    discover(provider, endpoint, discoverOptions) {
      switch (provider) {
        case 'google': return discoverGoogle(requireStore(), discoverOptions?.signal);
        case 'github': return discoverGithub();
        case 'mcp': return discoverMcp(endpoint);
        case 'context7': return discoverContext7(discoverOptions?.signal);
        case 'gmail': return discoverGmail(requireStore(), discoverOptions?.signal);
        case 'cloudflare': return discoverCloudflareOAuth(requireStore(), discoverOptions?.signal, {
          selectedAccountId: discoverOptions?.accountId,
        });
      }
    },
    call(binding, name, args, checkGrant, signal) {
      switch (binding.provider) {
        case 'google': return callGoogle(
          requireStore(),
          slotKeyOf(binding.provider, binding.slot),
          binding.account,
          name,
          args,
          checkGrant,
          signal,
        );
        case 'github': return callGithub(binding.account, name, args);
        case 'mcp': return callMcp(binding.endpoint!, binding.account, name, args, checkGrant, signal);
        case 'context7': return callContext7(binding.account, name, args, checkGrant, signal);
        case 'gmail': return callGmail(
          requireStore(),
          slotKeyOf(binding.provider, binding.slot),
          binding.account,
          name,
          args,
          checkGrant,
          signal,
        );
        case 'cloudflare': return callCloudflare(
          requireStore(),
          slotKeyOf(binding.provider, binding.slot),
          { account: binding.account, accountId: binding.accountId, authMode: binding.authMode },
          name,
          args,
          checkGrant,
          signal,
        );
      }
    },
    async approve(projectId, binding, name, args) {
      const detail = display({ project: projectName(projectId), projectId, server: binding.endpoint, tool: name, args });
      if (detail.length > 2000) throw new Error('CONNECTOR_APPROVAL_TOO_LARGE');
      const decision = await dialog.showMessageBox({
        type: 'warning', title: 'AntiFan · Connector',
        message: 'Cho phép chạy một lần? Công cụ có thể thay đổi dữ liệu.', detail,
        buttons: ['Từ chối', 'Cho phép một lần'], defaultId: 0, cancelId: 0, noLink: true,
      });
      return decision.response === 1;
    },
    async saveSecret(slotKey, payload) {
      await requireStore().write(slotKey, payload);
    },
    async readSecret(slotKey) {
      return secretStore ? secretStore.read(slotKey) : null;
    },
    async deleteSecret(slotKey) {
      if (secretStore) await secretStore.delete(slotKey);
    },
    async probeCloudflareRestTools(accountId, secretPayload, signal) {
      return probeCloudflareRestToolsForDraft(secretPayload, accountId, signal);
    },
    async getMeta() {
      const store = secretStore;
      if (!store) return { safeStorageAvailable: false, gmailClient: { configured: false } };
      const [safeStorageAvailable, gmailClient] = await Promise.all([
        store.isAvailable(),
        getGmailClientMeta(store),
      ]);
      return { safeStorageAvailable, gmailClient };
    },
    async importGmailClient() {
      const file = await pickJsonFile('Chọn tệp Google Desktop OAuth (.json)');
      if (!file) return { cancelled: true };
      return importGmailDesktopClientFromFile(requireStore(), file);
    },
    async clearGmailClient() {
      await clearGmailClient(requireStore());
    },
    async importCloudflareToken(signal) {
      const file = await pickJsonFile('Chọn tệp Cloudflare Read-Only Token (.json)');
      if (!file) return { cancelled: true };
      return discoverCloudflareApiTokenFromFile(requireStore(), file, signal);
    },
  };
}
