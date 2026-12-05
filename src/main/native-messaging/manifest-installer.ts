import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execFile } from 'child_process';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

export const HOST_NAME = 'com.antifan.bridge';
export const HOST_DESCRIPTION = 'AntiFan Browser Desktop Native Messaging Bridge';
export const COMPANION_EXTENSION_ID = 'khjcaadjohoclofjkkfblkbfbpmjjedp';
interface NativeHostManifest {
  name: string;
  description: string;
  path: string;
  type: 'stdio';
  allowed_origins: string[];
}

type SupportedBrowser = 'chrome' | 'edge' | 'brave';

export const WINDOWS_REGISTRY_KEYS: Record<SupportedBrowser, string> = {
  chrome: `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${HOST_NAME}`,
  edge: `HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\${HOST_NAME}`,
  brave: `HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\${HOST_NAME}`,
};

export function getDefaultManifestPath(): string {
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return path.join(localAppData, 'AntiFan', 'NativeMessagingHosts', `${HOST_NAME}.json`);
}

export function getDefaultHostBinaryPath(): string {
  // 1. If running inside packaged Electron, check sibling to process.execPath
  if (process.execPath && !process.execPath.endsWith('node.exe') && !process.execPath.endsWith('node')) {
    const appDir = path.dirname(process.execPath);
    const candidateExe = path.join(appDir, 'antifan-bridge-host.exe');
    if (fs.existsSync(candidateExe)) {
      return candidateExe;
    }
  }

  // 2. Check workspace dev bin directory
  const workspaceBin = path.join(process.cwd(), 'bin', 'antifan-bridge-host.exe');
  if (fs.existsSync(workspaceBin)) {
    return workspaceBin;
  }

  // 3. Fallback to LocalAppData
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return path.join(localAppData, 'AntiFan', 'bin', 'antifan-bridge-host.exe');
}
export function generateHostManifest(extensionId: string, hostBinaryPath?: string): NativeHostManifest {
  const binaryPath = hostBinaryPath || getDefaultHostBinaryPath();
  const cleanId = extensionId.trim().replace(/^chrome-extension:\/\/|\/$/g, '');

  return {
    name: HOST_NAME,
    description: HOST_DESCRIPTION,
    path: binaryPath,
    type: 'stdio',
    allowed_origins: [
      `chrome-extension://${cleanId}/`,
    ],
  };
}

export function writeManifestFile(manifest: NativeHostManifest, targetPath?: string): string {
  const manifestPath = targetPath || getDefaultManifestPath();
  const dir = path.dirname(manifestPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const nextContent = JSON.stringify(manifest, null, 2);
  try {
    if (fs.existsSync(manifestPath) && fs.readFileSync(manifestPath, 'utf8') === nextContent) {
      return manifestPath;
    }
  } catch {}
  fs.writeFileSync(manifestPath, nextContent, 'utf8');
  return manifestPath;
}

async function writeManifestFileAsync(manifest: NativeHostManifest, targetPath?: string): Promise<string> {
  const manifestPath = targetPath || getDefaultManifestPath();
  const dir = path.dirname(manifestPath);
  await fs.promises.mkdir(dir, { recursive: true });
  const nextContent = JSON.stringify(manifest, null, 2);
  try {
    const existing = await fs.promises.readFile(manifestPath, 'utf8');
    if (existing === nextContent) return manifestPath;
  } catch {}
  await fs.promises.writeFile(manifestPath, nextContent, 'utf8');
  return manifestPath;
}

async function registerWindowsRegistryKey(registryKey: string, manifestPath: string): Promise<boolean> {
  try {
    await execFileAsync('reg.exe', ['add', registryKey, '/ve', '/t', 'REG_SZ', '/d', manifestPath, '/f'], {
      windowsHide: true,
      timeout: 10_000,
    });
    return true;
  } catch (err) {
    console.error(`[NativeInstaller] Failed to write registry key ${registryKey}:`, err);
    return false;
  }
}

export async function unregisterWindowsRegistryKey(registryKey: string): Promise<boolean> {
  try {
    await execFileAsync('reg.exe', ['delete', registryKey, '/f'], {
      windowsHide: true,
      timeout: 10_000,
    });
    return true;
  } catch {
    return false;
  }
}

export interface InstallResult {
  success: boolean;
  manifestPath: string;
  registeredKeys: string[];
  failedKeys: string[];
}

export async function installNativeHost(
  extensionId: string,
  options: { hostBinaryPath?: string; manifestPath?: string; browsers?: SupportedBrowser[] } = {}
): Promise<InstallResult> {
  const manifest = generateHostManifest(extensionId, options.hostBinaryPath);
  const manifestPath = await writeManifestFileAsync(manifest, options.manifestPath);

  const browsers: SupportedBrowser[] = options.browsers || ['chrome', 'edge', 'brave'];
  const registeredKeys: string[] = [];
  const failedKeys: string[] = [];

  if (process.platform === 'win32') {
    const results = await Promise.all(browsers.map(async (browser) => {
      const regKey = WINDOWS_REGISTRY_KEYS[browser];
      const ok = await registerWindowsRegistryKey(regKey, manifestPath);
      return { regKey, ok };
    }));
    for (const { regKey, ok } of results) {
      if (ok) registeredKeys.push(regKey);
      else failedKeys.push(regKey);
    }
  }

  return {
    success: failedKeys.length === 0,
    manifestPath,
    registeredKeys,
    failedKeys,
  };
}
