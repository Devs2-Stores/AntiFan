import { dialog } from 'electron';
import type { ConnectorBackend } from './app-connectors';
import { callGoogle, discoverGoogle } from './google';
import { callGithub, discoverGithub } from './github';
import { callMcp, discoverMcp } from './local-mcp';

// Show exactly what is being authorized. Never truncate a tool name, host or argument.
function display(value: unknown) {
  return JSON.stringify(value, null, 2).replace(/[\u202a-\u202e\u2066-\u2069]/g, c => `\\u${c.charCodeAt(0).toString(16)}`);
}

export function electronConnectors(session: () => Electron.Session, projectName: (id: string) => string): ConnectorBackend {
  return {
    discover(provider, endpoint) {
      switch (provider) {
        case 'google': return discoverGoogle(session());
        case 'github': return discoverGithub();
        case 'mcp': return discoverMcp(endpoint);
      }
    },
    call(binding, name, args, checkGrant, signal) {
      switch (binding.provider) {
        case 'google': return callGoogle(session(), binding.account, name, args);
        case 'github': return callGithub(binding.account, name, args);
        case 'mcp': return callMcp(binding.endpoint!, binding.account, name, args, checkGrant, signal);
      }
    },
    async approve(projectId, binding, name, args) {
      const detail = display({project:projectName(projectId), projectId, server:binding.endpoint, tool:name, args});
      if (detail.length > 2000) throw new Error('CONNECTOR_APPROVAL_TOO_LARGE');
      const decision = await dialog.showMessageBox({
        type: 'warning', title: 'AntiFan · Connector',
        message: 'Cho phép chạy một lần? Công cụ có thể thay đổi dữ liệu.', detail,
        buttons: ['Từ chối', 'Cho phép một lần'], defaultId: 0, cancelId: 0, noLink: true,
      });
      return decision.response === 1;
    },
  };
}
