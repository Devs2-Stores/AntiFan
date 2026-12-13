import type * as ElectronModule from 'electron';
import { chromeSessionUserAgent } from '../browser/google-auth-identity';

const MY_DRIVE = 'https://drive.google.com/drive/u/0/my-drive';
const ID = /^[A-Za-z0-9_-]{10,128}$/;
const A1 = /^([A-Za-z]{1,3})([1-9][0-9]{0,6}|10000000)(?::([A-Za-z]{1,3})([1-9][0-9]{0,6}|10000000))?$/;
const MAX_FILES = 20;
const MAX_CELLS = 1000;
const MAX_BYTES = 128 * 1024;

// Only connector-authored codes cross the boundary. Electron and fetch errors can contain private URLs.
class GoogleError extends Error {}

interface DriveSnapshot {
  account: string;
  files: Array<{ id: string; name: string }>;
}

interface SheetRequest {
  id: string;
  range: string;
  sheet?: string;
  rows: number;
  columns: number;
}

/** Serialized into an isolated world. No page globals, user scripts or secondary account menus. */
async function probeDrive(expected: string | null, limit: number): Promise<DriveSnapshot | null> {
  for (let attempt = 0; attempt <= 20; attempt++) {
    if (attempt) {
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 250);
      await promise;
    }
    const main = document.querySelector('main, [role="main"]');
    if (!main) continue;
    const addresses = new Set<string>();
    document.querySelectorAll<HTMLAnchorElement>('a[href*="SignOutOptions"], a[href*="AccountChooser"]').forEach(link => {
      if (main.contains(link) || link.origin !== 'https://accounts.google.com' || !/^\/(SignOutOptions|AccountChooser)$/.test(link.pathname)) return;
      const label = link.getAttribute('aria-label') || link.title;
      for (const email of label.match(/[a-z0-9._%+'-]+@[a-z0-9.-]+\.[a-z]{2,}/gi) ?? []) addresses.add(email.toLowerCase());
    });
    if (addresses.size !== 1) continue;
    const account = addresses.values().next().value!;
    const files: DriveSnapshot['files'] = [];
    if (!limit || account !== expected) return { account, files };

    // Drive repeats each data-id on the icon and other descendants. Never use whole-row text:
    // it includes the owner, dates and other metadata that this tool does not grant.
    const rows = main.querySelectorAll('[role="row"][data-id]');
    const seen = new Set<string>();
    for (let i = 0; i < rows.length && files.length < limit; i++) {
      const row = rows[i]!;
      const id = row.getAttribute('data-id');
      const name = row.querySelector('strong.DNoYtb')?.textContent?.trim();
      if (!id || !/^[A-Za-z0-9_-]{10,128}$/.test(id) || !name || seen.has(id)) continue;
      files.push({ id, name: name.slice(0, 256) });
      seen.add(id);
    }
    if (files.length || attempt === 20) return { account, files };
  }
  return null;
}

async function readDrive(contents: Electron.WebContents, expected: string | null, limit = 0): Promise<DriveSnapshot> {
  await contents.loadURL(MY_DRIVE, {
    userAgent: chromeSessionUserAgent(), extraHeaders: 'Cache-Control: no-cache\r\nPragma: no-cache\r\n',
  });
  if (contents.getURL() !== MY_DRIVE) throw new GoogleError('GOOGLE_SIGN_IN_REQUIRED');
  const code = `(${probeDrive.toString()})(${JSON.stringify(expected)}, ${limit})`;
  const snapshot: DriveSnapshot | null = await contents.executeJavaScriptInIsolatedWorld(1001, [{ code }]);
  if (contents.getURL() !== MY_DRIVE || typeof snapshot?.account !== 'string' || !snapshot.account || snapshot.account.length > 254) {
    throw new GoogleError('GOOGLE_SIGN_IN_REQUIRED');
  }
  if (expected !== null && snapshot.account !== expected) throw new GoogleError('GOOGLE_ACCOUNT_CHANGED');
  if (limit && (!Array.isArray(snapshot.files) || !snapshot.files.length || snapshot.files.length > limit ||
      snapshot.files.some(file => typeof file?.id !== 'string' || !ID.test(file.id) ||
        typeof file.name !== 'string' || !file.name || file.name.length > 256))) {
    throw new GoogleError('GOOGLE_DRIVE_LIST_UNAVAILABLE');
  }
  return snapshot;
}

async function withDrive<T>(session: Electron.Session, read: (contents: Electron.WebContents, signal: AbortSignal) => Promise<T>): Promise<T> {
  if (!session || typeof session.fetch !== 'function') throw new GoogleError('GOOGLE_SIGN_IN_REQUIRED');
  let blocked = false;
  try {
    // Keep this module importable by the plain Node controller/test process.
    const { BrowserWindow }: typeof ElectronModule = require('electron');
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const win = new BrowserWindow({
      show: false, focusable: false, skipTaskbar: true, width: 1280, height: 900,
      webPreferences: {
        session, sandbox: true, nodeIntegration: false, contextIsolation: true, webSecurity: true,
        devTools: false, disableDialogs: true, backgroundThrottling: false,
      },
    });
    try {
      const contents = win.webContents;
      if (contents.session !== session) throw new GoogleError('GOOGLE_SIGN_IN_REQUIRED');
      contents.setWindowOpenHandler(() => ({ action: 'deny' }));
      const guard = (event: Electron.Event<{ isMainFrame: boolean; url: string }>) => {
        if (!event.isMainFrame && (event.url === 'about:blank' || event.url.startsWith('https://drive.google.com/'))) return;
        event.preventDefault();
        if (event.isMainFrame) {
          blocked = true;
          controller.abort();
        }
      };
      contents.on('will-frame-navigate', guard);
      contents.on('will-redirect', guard);
      const { promise: deadline, reject } = Promise.withResolvers<never>();
      timer = setTimeout(() => reject(new GoogleError('GOOGLE_TIMEOUT')), 20_000);
      const result = await Promise.race([read(contents, controller.signal), deadline]);
      if (blocked) throw new GoogleError('GOOGLE_SIGN_IN_REQUIRED');
      return result;
    } finally {
      clearTimeout(timer);
      controller.abort();
      if (!win.isDestroyed()) win.destroy();
    }
  } catch (error) {
    if (blocked) throw new GoogleError('GOOGLE_SIGN_IN_REQUIRED');
    if (error instanceof GoogleError) throw error;
    throw new GoogleError('GOOGLE_UNAVAILABLE');
  }
}

function column(letters: string): number {
  let value = 0;
  for (const c of letters.toUpperCase()) value = value * 26 + c.charCodeAt(0) - 64;
  return value;
}

function sheetRequest(args: Record<string, unknown>): SheetRequest {
  const { id, range, sheet } = args;
  const match = typeof range === 'string' && range.length <= 23 && A1.exec(range);
  if (Object.keys(args).some(key => key !== 'id' && key !== 'range' && key !== 'sheet') ||
      typeof id !== 'string' || !ID.test(id) || !match ||
      (sheet !== undefined && (typeof sheet !== 'string' || sheet.length > 100 || !sheet.trim() || /[\x00-\x1f\x7f]/.test(sheet)))) {
    throw new GoogleError('GOOGLE_INVALID_ARGUMENT');
  }
  const columns = match[3] ? column(match[3]) - column(match[1]!) + 1 : 1;
  const rows = match[4] ? Number(match[4]) - Number(match[2]) + 1 : 1;
  if (columns < 1 || rows < 1 || columns * rows > MAX_CELLS) throw new GoogleError('GOOGLE_INVALID_ARGUMENT');
  return { id, range: match[0].toUpperCase(), sheet, columns, rows };
}

function parseCsv(text: string, rows: number, columns: number): string[][] {
  const values: string[][] = [];
  // Sticky: consume a complete cell and separator at the cursor, never skip malformed input.
  const cell = /(?:"((?:[^"]|"")*)"|([^",\r\n]*))(,|\r\n?|\n|$)/y;
  while (cell.lastIndex < text.length) {
    const row: string[] = [];
    let more: boolean;
    do {
      const part = cell.exec(text);
      if (!part || row.length >= columns || values.length >= rows) throw new GoogleError('GOOGLE_SHEET_READ_FAILED');
      row.push(part[1] === undefined ? part[2]! : part[1].replace(/""/g, '"'));
      more = part[3] === ',';
    } while (more);
    values.push(row);
  }
  return values;
}

async function readSheet(session: Electron.Session, request: SheetRequest, signal: AbortSignal) {
  const { id, range, sheet, rows, columns } = request;
  // Pin the same slot as My Drive in the path. GViz redirects authuser=0
  // away from the explicit selection, and this request must not follow redirects.
  const url = new URL(`https://docs.google.com/spreadsheets/u/0/d/${id}/gviz/tq`);
  url.search = new URLSearchParams({ tqx: 'out:csv', headers: '0', range }).toString();
  if (sheet !== undefined) url.searchParams.set('sheet', sheet);
  const response = await session.fetch(url.href, {
    method: 'GET', credentials: 'include', cache: 'no-store', redirect: 'error', signal,
  });
  if (response.status !== 200 || response.redirected || !response.body ||
      !/^text\/csv(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) {
    throw new GoogleError('GOOGLE_SHEET_READ_FAILED');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let csv = '';
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    bytes += chunk.value.byteLength;
    if (bytes > MAX_BYTES) {
      await reader.cancel();
      throw new GoogleError('GOOGLE_SHEET_TOO_LARGE');
    }
    csv += decoder.decode(chunk.value, { stream: true });
  }
  csv += decoder.decode();
  if (/^\s*(?:<(!doctype|html)|\/\*O_o\*\/|google\.visualization\.Query\.setResponse)/i.test(csv)) {
    throw new GoogleError('GOOGLE_SHEET_READ_FAILED');
  }
  return { id, range, ...(sheet === undefined ? {} : { sheet }), values: parseCsv(csv, rows, columns) };
}

export async function discoverGoogle(session: Electron.Session): Promise<{
  account: string;
  tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown>; write: boolean }>;
}> {
  const { account } = await withDrive(session, contents => readDrive(contents, null));
  return { account, tools: [
    {
      name: 'drive.list', write: false,
      description: 'List rendered My Drive files and folders (name, id and link). Names are limited to 256 characters.',
      inputSchema: { type: 'object', additionalProperties: false, properties: {
        limit: { type: 'integer', minimum: 1, maximum: MAX_FILES, default: 10 },
      } },
    },
    {
      name: 'sheets.read', write: false,
      description: `Read displayed values from a bounded A1 range (e.g. A1:C10, up to ${MAX_CELLS} cells, ${MAX_BYTES} CSV bytes). Omit sheet for the first worksheet.`,
      inputSchema: { type: 'object', additionalProperties: false, required: ['id', 'range'], properties: {
        id: { type: 'string', pattern: ID.source, description: 'Spreadsheet ID, not a URL' },
        range: { type: 'string', pattern: A1.source },
        sheet: { type: 'string', minLength: 1, maxLength: 100, description: 'Worksheet name' },
      } },
    },
  ] };
}

export async function callGoogle(session: Electron.Session, account: string, name: string, args: Record<string, unknown>): Promise<unknown> {
  if (name !== 'drive.list' && name !== 'sheets.read') throw new GoogleError('GOOGLE_TOOL_UNKNOWN');
  if (typeof account !== 'string' || !account || account.length > 254) throw new GoogleError('GOOGLE_SIGN_IN_REQUIRED');
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new GoogleError('GOOGLE_INVALID_ARGUMENT');
  if (name === 'drive.list') {
    const limit = args.limit === undefined ? 10 : args.limit;
    if (Object.keys(args).some(key => key !== 'limit') || typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > MAX_FILES) {
      throw new GoogleError('GOOGLE_INVALID_ARGUMENT');
    }
    return withDrive(session, async contents => {
      const { files } = await readDrive(contents, account, limit);
      return { files: files.map(({ id, name }) => ({ id, name, link: `https://drive.google.com/open?id=${id}` })) };
    });
  }
  const request = sheetRequest(args);
  return withDrive(session, async (contents, signal) => {
    await readDrive(contents, account);
    const result = await readSheet(session, request, signal);
    // Slot zero can change while the authenticated request is in flight. Don't release stale data.
    await readDrive(contents, account);
    return result;
  });
}
