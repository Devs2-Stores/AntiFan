import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { importGmailDesktopClientFromFile } from '../../src/main/connectors/gmail';
import {
  callGoogle,
  discoverGoogle,
  GOOGLE_DRIVE_SCOPE,
  type GoogleError,
  type GoogleProviderOptions,
  type GoogleSlotSecret,
} from '../../src/main/connectors/google';
import { ConnectorSecretStore, type ConnectorSafeStorage } from '../../src/main/connectors/secret-store';

const ACCOUNT = 'owner@example.test';
const CLIENT_ID = 'fixture.apps.googleusercontent.com';
const SHEET_ID = 'SheetId_1234567890';
const DOC_ID = 'DocId_12345678901';

/** Reversible stand-in for Electron safeStorage. */
const safe: ConnectorSafeStorage = {
  async isAsyncEncryptionAvailable() { return true; },
  async encryptStringAsync(text: string) { return Buffer.from(`ENC1:${Buffer.from(text, 'utf8').toString('base64')}`); },
  async decryptStringAsync(encrypted: Buffer) {
    return { result: Buffer.from(encrypted.toString('utf8').slice(5), 'base64').toString('utf8'), shouldReEncrypt: false };
  },
};

interface Seen { method: string; url: URL; body: string; headers: IncomingHttpHeaders }
interface Reply { status?: number; json?: unknown; headers?: Record<string, string> }

const pathOf = (req: Seen) => decodeURIComponent(req.url.pathname);
const googleError = (status: number, message: string, extra: Record<string, unknown> = {}): Reply =>
  ({ status, json: { error: { code: status, message, ...extra } } });
const activationUrl = (service: string) => `https://console.developers.google.com/apis/api/${service}/overview?project=123`;
const disabled = (service: string) => googleError(403, `${service} has not been used in project 123 before or it is disabled.`, {
  status: 'PERMISSION_DENIED',
  details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'SERVICE_DISABLED', metadata: { service, activationUrl: activationUrl(service) } }],
});

/** One local origin plays Google OAuth, Drive, Sheets and Docs; routes answer, tests assert on what was sent. */
async function google(t: TestContext, route: (req: Seen) => Reply | undefined, { client = true } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'connector-google-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ConnectorSecretStore(dir, safe);
  if (client) {
    const file = join(dir, 'desktop-client.json');
    await writeFile(file, JSON.stringify({
      installed: {
        client_id: CLIENT_ID,
        client_secret: 'fixture-client-secret-not-real',
        project_id: 'fixture-proj',
        auth_uri: 'https://accounts.google.com/o/oauth2/auth',
        token_uri: 'https://oauth2.googleapis.com/token',
      },
    }));
    await importGmailDesktopClientFromFile(store, file);
  }
  const seen: Seen[] = [];
  const srv = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(Buffer.from(chunk)));
    req.on('end', () => {
      const entry: Seen = {
        method: req.method ?? 'GET',
        url: new URL(req.url ?? '/', 'http://fixture.invalid'),
        body: Buffer.concat(chunks).toString('utf8'),
        headers: req.headers,
      };
      seen.push(entry);
      const reply = route(entry) ?? googleError(404, 'Requested entity was not found.', { status: 'NOT_FOUND' });
      res.writeHead(reply.status ?? 200, { 'Content-Type': 'application/json; charset=UTF-8', ...reply.headers });
      res.end(JSON.stringify(reply.json ?? {}));
    });
  });
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  t.after(async () => {
    srv.closeAllConnections();
    const closed = once(srv, 'close');
    srv.close();
    await closed;
  });
  const addr = srv.address();
  assert.ok(addr && typeof addr !== 'string');
  const base = `http://127.0.0.1:${addr.port}`;
  const options: GoogleProviderOptions = {
    authUrlOverride: `${base}/oauth/auth`,
    tokenUrlOverride: `${base}/oauth/token`,
    apiBaseOverride: base,
    oauthTimeoutMs: 5000,
    httpTimeoutMs: 5000,
  };
  const signIn = (secret: Partial<GoogleSlotSecret> = {}) => store.write<GoogleSlotSecret>('google:s1', {
    kind: 'google',
    email: ACCOUNT,
    accessToken: 'access-1',
    refreshToken: 'refresh-1',
    expiresAt: Date.now() + 3_600_000,
    scope: GOOGLE_DRIVE_SCOPE,
    ...secret,
  });
  const call = (tool: string, args: Record<string, unknown> = {}, checkGrant = () => {}) =>
    callGoogle(store, 'google:s1', ACCOUNT, tool, args, checkGrant, undefined, options);
  return { dir, store, base, options, seen, signIn, call };
}

test('discover signs in with PKCE for the Drive scope and returns the account without saving it', async t => {
  const challenges = new Map<string, string>();
  let grantedScope = GOOGLE_DRIVE_SCOPE;
  const fx = await google(t, req => {
    if (req.method === 'POST' && req.url.pathname === '/oauth/token') {
      const form = new URLSearchParams(req.body);
      const challenge = challenges.get(form.get('code') ?? '');
      const verifier = form.get('code_verifier') ?? '';
      if (!challenge || createHash('sha256').update(verifier).digest('base64url') !== challenge) {
        return { status: 400, json: { error: 'invalid_grant' } };
      }
      return { json: { access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 3599, scope: grantedScope, token_type: 'Bearer' } };
    }
    if (req.url.pathname === '/drive/v3/about' && req.headers.authorization === 'Bearer access-1') {
      return { json: { user: { emailAddress: 'Owner@Example.test' } } };
    }
    return undefined;
  });
  const opened: URL[] = [];
  const options: GoogleProviderOptions = {
    ...fx.options,
    openBrowser: async authUrl => {
      opened.push(authUrl);
      const code = `code-${randomUUID()}`;
      challenges.set(code, authUrl.searchParams.get('code_challenge') ?? '');
      const state = encodeURIComponent(authUrl.searchParams.get('state') ?? '');
      const callback = await fetch(`${authUrl.searchParams.get('redirect_uri')}?state=${state}&code=${code}`);
      assert.equal(callback.status, 200);
    },
  };

  const found = await discoverGoogle(fx.store, undefined, options);
  const auth = opened[0]!.searchParams;
  assert.equal(auth.get('client_id'), CLIENT_ID);
  assert.equal(auth.get('scope'), GOOGLE_DRIVE_SCOPE);
  assert.equal(auth.get('code_challenge_method'), 'S256');
  assert.equal(auth.get('access_type'), 'offline');
  assert.equal(found.account, ACCOUNT);
  assert.equal(found.secretPayload.email, ACCOUNT);
  assert.equal(found.secretPayload.refreshToken, 'refresh-1');
  assert.equal(found.secretPayload.scope, GOOGLE_DRIVE_SCOPE);
  assert.equal(found.tools.find(tool => tool.name === 'sheets.write')?.write, true);
  assert.equal(found.tools.find(tool => tool.name === 'drive.list')?.write, false);
  assert.equal(await fx.store.read('google:s1'), null, 'the manager saves the sign-in only after the owner picks tools');

  grantedScope = 'openid https://www.googleapis.com/auth/userinfo.email';
  await assert.rejects(discoverGoogle(fx.store, undefined, options), { code: 'GOOGLE_SCOPE_MISSING' });
});

test('discover needs the Desktop OAuth client before opening the browser', async t => {
  const fx = await google(t, () => undefined, { client: false });
  let opened = 0;
  await assert.rejects(
    discoverGoogle(fx.store, undefined, { ...fx.options, openBrowser: async () => { opened++; } }),
    { code: 'GOOGLE_CLIENT_REQUIRED' },
  );
  assert.equal(opened, 0);
  assert.equal(fx.seen.length, 0);
});

test('google.status names the account and which of Drive, Sheets and Docs are enabled', async t => {
  let email = ACCOUNT;
  const fx = await google(t, req => {
    const path = pathOf(req);
    if (path === '/drive/v3/about') {
      return { json: { user: { emailAddress: email, displayName: 'Owner' }, storageQuota: { limit: '1000', usage: '10' } } };
    }
    if (path === '/sheets/v4/spreadsheets/antifan-api-probe') return googleError(404, 'Requested entity was not found.', { status: 'NOT_FOUND' });
    if (path === '/docs/v1/documents/antifan-api-probe') return disabled('docs.googleapis.com');
    return undefined;
  });
  await fx.signIn();
  assert.deepEqual(await fx.call('google.status'), {
    account: ACCOUNT,
    displayName: 'Owner',
    storage: { usageBytes: 10, limitBytes: 1000 },
    apis: {
      drive: { enabled: true },
      sheets: { enabled: true },
      docs: { enabled: false, activationUrl: activationUrl('docs.googleapis.com') },
    },
  });
  assert.ok(fx.seen.every(req => req.headers.authorization === 'Bearer access-1'));

  email = 'intruder@example.test';
  await assert.rejects(fx.call('google.status'), { code: 'GOOGLE_ACCOUNT_CHANGED' });
});

test('drive.list asks for one folder across My Drive and shared drives and maps each file', async t => {
  const fx = await google(t, req => (pathOf(req) === '/drive/v3/files' ? {
    json: {
      nextPageToken: 'page-2',
      files: [
        {
          id: 'Folder_1234567890', name: 'Hồ sơ', mimeType: 'application/vnd.google-apps.folder',
          webViewLink: 'https://drive.google.com/drive/folders/Folder_1234567890', owners: [{ emailAddress: ACCOUNT }], parents: ['root'],
        },
        { id: SHEET_ID, name: 'Feedback', mimeType: 'application/vnd.google-apps.spreadsheet', modifiedTime: '2026-12-14T00:00:00.000Z' },
      ],
    },
  } : undefined));
  await fx.signIn();
  assert.deepEqual(await fx.call('drive.list'), {
    account: ACCOUNT,
    files: [
      {
        id: 'Folder_1234567890', name: 'Hồ sơ', type: 'folder', mimeType: 'application/vnd.google-apps.folder',
        link: 'https://drive.google.com/drive/folders/Folder_1234567890', owner: ACCOUNT, parents: ['root'],
      },
      {
        id: SHEET_ID, name: 'Feedback', type: 'sheet', mimeType: 'application/vnd.google-apps.spreadsheet',
        modifiedTime: '2026-12-14T00:00:00.000Z', link: `https://drive.google.com/open?id=${SHEET_ID}`,
      },
    ],
    nextPageToken: 'page-2',
  });
  const query = fx.seen[0]!.url.searchParams;
  assert.equal(query.get('q'), "'root' in parents and trashed = false");
  assert.equal(query.get('orderBy'), 'folder,name');
  assert.equal(query.get('pageSize'), '50');
  assert.equal(query.get('corpora'), 'allDrives');
});

test('sheets.read takes the tab from a #gid link and stops at maxCells with the next range', async t => {
  const fx = await google(t, req => {
    const path = pathOf(req);
    if (path === `/sheets/v4/spreadsheets/${SHEET_ID}`) {
      return {
        json: {
          properties: { title: 'Feedback' },
          sheets: [
            { properties: { sheetId: 0, title: 'Tổng', index: 0, gridProperties: { rowCount: 100, columnCount: 5 } } },
            { properties: { sheetId: 777, title: "Shop's rows", index: 1, gridProperties: { rowCount: 50, columnCount: 3 } } },
          ],
        },
      };
    }
    if (path === `/sheets/v4/spreadsheets/${SHEET_ID}/values/'Shop''s rows'!A1:C4`) {
      return { json: { range: "'Shop''s rows'!A1:C4", majorDimension: 'ROWS', values: [['a', 'b', 'c'], ['d', 'e'], ['f', 'g', 'h'], ['i']] } };
    }
    return undefined;
  });
  await fx.signIn();
  const read = await fx.call('sheets.read', {
    spreadsheetId: `https://docs.google.com/spreadsheets/d/${SHEET_ID}/edit#gid=777`,
    range: 'A1:C4',
    maxCells: 6,
  });
  assert.deepEqual(read, {
    spreadsheetId: SHEET_ID,
    title: 'Feedback',
    tab: "Shop's rows",
    sheetId: 777,
    range: "'Shop''s rows'!A1:C4",
    values: [['a', 'b', 'c'], ['d', 'e']],
    rows: 2,
    truncated: true,
    nextRange: "'Shop''s rows'!A3:C4",
    tabs: [{ title: 'Tổng', sheetId: 0, rows: 100, cols: 5 }, { title: "Shop's rows", sheetId: 777, rows: 50, cols: 3 }],
  });
  const values = fx.seen.find(req => req.url.pathname.includes('/values/'))!;
  assert.equal(values.url.searchParams.get('valueRenderOption'), 'FORMATTED_VALUE');
});

test('sheets.write refuses a stale expectBefore without writing, then writes the block and returns the read-back', async t => {
  const exact = "'Feedback'!B2:C3";
  const fx = await google(t, req => {
    if (pathOf(req) !== `/sheets/v4/spreadsheets/${SHEET_ID}/values/${exact}`) return undefined;
    if (req.method === 'GET') return { json: { range: exact, majorDimension: 'ROWS', values: [['Open', '']] } };
    if (req.method === 'PUT') {
      return {
        json: {
          spreadsheetId: SHEET_ID,
          updatedRange: exact,
          updatedCells: 3,
          updatedData: { range: exact, majorDimension: 'ROWS', values: [['Fixed', 'note'], ['', 'x']] },
        },
      };
    }
    return undefined;
  });
  await fx.signIn();
  const values = [['Fixed', 'note'], [null, 'x']];

  await assert.rejects(
    fx.call('sheets.write', { spreadsheetId: SHEET_ID, tab: 'Feedback', range: 'B2', values, expectBefore: [['Pending', null], [null, null]] }),
    (err: GoogleError) => {
      assert.equal(err.code, 'GOOGLE_EXPECT_BEFORE_MISMATCH');
      assert.deepEqual(err.details, { range: exact, diffs: [{ cell: 'B2', expected: 'Pending', actual: 'Open' }], diffCount: 1 });
      return true;
    },
  );
  assert.equal(fx.seen.filter(req => req.method === 'PUT').length, 0, 'a stale expectBefore must not write');

  const written = await fx.call('sheets.write', { spreadsheetId: SHEET_ID, range: "'Feedback'!B2", values, expectBefore: [['Open', ''], [null, null]] });
  assert.deepEqual(written, {
    spreadsheetId: SHEET_ID,
    range: exact,
    updatedCells: 3,
    input: 'raw',
    before: [['Open', ''], ['', '']],
    sent: values,
    after: [['Fixed', 'note'], ['', 'x']],
    match: true,
    diffs: [],
  });
  const put = fx.seen.find(req => req.method === 'PUT')!;
  assert.equal(put.url.searchParams.get('valueInputOption'), 'RAW');
  assert.equal(put.url.searchParams.get('includeValuesInResponse'), 'true');
  assert.deepEqual(JSON.parse(put.body), { range: exact, majorDimension: 'ROWS', values });
});

test('the sheets.write read-back ignores only the leading text apostrophe Sheets adds or drops', async t => {
  const exact = "'Feedback'!B2:D2";
  const fx = await google(t, req => {
    if (pathOf(req) !== `/sheets/v4/spreadsheets/${SHEET_ID}/values/${exact}`) return undefined;
    if (req.method === 'GET') return { json: { range: exact, majorDimension: 'ROWS', values: [] } };
    if (req.method === 'PUT') {
      return { json: { updatedRange: exact, updatedCells: 3, updatedData: { range: exact, values: [["'0912345678", '=1+1', 'abd']] } } };
    }
    return undefined;
  });
  await fx.signIn();
  const written = await fx.call('sheets.write', {
    spreadsheetId: SHEET_ID, tab: 'Feedback', range: 'B2', values: [['0912345678', "'=1+1", 'abc']],
  }) as { match: boolean; diffs: unknown[] };
  assert.equal(written.match, false);
  assert.deepEqual(written.diffs, [{ cell: 'D2', sent: 'abc', after: 'abd' }]);
});

test('a rejected access token is renewed once and the request resent; a revoked sign-in asks to reconnect', async t => {
  let refreshStatus = 200;
  const fx = await google(t, req => {
    if (req.url.pathname === '/oauth/token') {
      return refreshStatus === 200
        ? { json: { access_token: 'access-2', expires_in: 3600, scope: GOOGLE_DRIVE_SCOPE } }
        : { status: refreshStatus, json: { error: 'invalid_grant' } };
    }
    if (req.url.pathname === '/drive/v3/files') {
      return req.headers.authorization === 'Bearer access-2'
        ? { json: { files: [] } }
        : googleError(401, 'Request had invalid authentication credentials.', { status: 'UNAUTHENTICATED' });
    }
    return undefined;
  });
  const refreshes = () => fx.seen.filter(req => req.url.pathname === '/oauth/token');
  await fx.signIn();

  assert.deepEqual(await fx.call('drive.list'), { account: ACCOUNT, files: [] });
  assert.deepEqual(fx.seen.map(req => req.url.pathname), ['/drive/v3/files', '/oauth/token', '/drive/v3/files']);
  const form = new URLSearchParams(refreshes()[0]!.body);
  assert.equal(form.get('grant_type'), 'refresh_token');
  assert.equal(form.get('refresh_token'), 'refresh-1');
  assert.equal(form.get('client_id'), CLIENT_ID);
  assert.equal((await fx.store.read<GoogleSlotSecret>('google:s1'))?.accessToken, 'access-2');
  await fx.call('drive.list');
  assert.equal(refreshes().length, 1, 'the renewed token is reused');

  refreshStatus = 400;
  await fx.signIn({ expiresAt: Date.now() - 1000 });
  const before = fx.seen.length;
  await assert.rejects(fx.call('drive.list'), { code: 'GOOGLE_REAUTH_REQUIRED' });
  assert.deepEqual(fx.seen.slice(before).map(req => req.url.pathname), ['/oauth/token']);
});

test('Google failures keep a stable code and say what to do next', async t => {
  const fx = await google(t, req => {
    const path = pathOf(req);
    if (path === '/drive/v3/files') return disabled('drive.googleapis.com');
    if (path === `/sheets/v4/spreadsheets/${SHEET_ID}`) return googleError(404, 'Requested entity was not found.', { status: 'NOT_FOUND' });
    if (path === `/docs/v1/documents/${DOC_ID}:batchUpdate`) return googleError(403, 'The caller does not have permission', { status: 'PERMISSION_DENIED' });
    if (path === '/drive/v3/about') {
      return { status: 429, headers: { 'Retry-After': '7' }, json: { error: { code: 429, message: 'Quota exceeded', status: 'RESOURCE_EXHAUSTED' } } };
    }
    return undefined;
  });
  await fx.signIn();
  await assert.rejects(fx.call('drive.list'), (err: GoogleError) => {
    assert.equal(err.code, 'GOOGLE_API_DISABLED');
    assert.deepEqual(err.details, { service: 'drive.googleapis.com', activationUrl: activationUrl('drive.googleapis.com') });
    assert.ok(err.message.includes(`Enable it at ${activationUrl('drive.googleapis.com')}`));
    return true;
  });
  await assert.rejects(fx.call('sheets.read', { spreadsheetId: SHEET_ID }), (err: GoogleError) => {
    assert.equal(err.code, 'GOOGLE_NOT_FOUND_OR_NO_ACCESS');
    assert.match(err.message, /not shared with owner@example\.test\..*"google:<slot>"/);
    return true;
  });
  await assert.rejects(fx.call('docs.append', { docId: DOC_ID, text: 'x' }), (err: GoogleError) => {
    assert.equal(err.code, 'GOOGLE_PERMISSION_DENIED');
    assert.match(err.message, /has no edit access/);
    return true;
  });
  await assert.rejects(fx.call('google.status'), (err: GoogleError) => {
    assert.equal(err.code, 'GOOGLE_RATE_LIMITED');
    assert.deepEqual(err.details, { retryable: true, retryAfterMs: 7000 });
    return true;
  });
});

test('unknown tools, bad arguments, an unnamed write tab, oversized writes and a revoked grant never reach Google', async t => {
  const fx = await google(t, () => undefined);
  await fx.signIn();
  await assert.rejects(fx.call('drive.delete'), { code: 'GOOGLE_TOOL_DENIED' });
  await assert.rejects(fx.call('drive.list', { folderId: 'root', recursive: true }), { code: 'GOOGLE_INVALID_ARGUMENT' });
  await assert.rejects(
    fx.call('sheets.read', { spreadsheetId: `https://evil.example/spreadsheets/d/${SHEET_ID}/edit` }),
    { code: 'GOOGLE_INVALID_ARGUMENT' },
  );
  await assert.rejects(fx.call('sheets.write', { spreadsheetId: SHEET_ID, range: 'B2', values: [['x']] }), (err: GoogleError) => {
    assert.equal(err.code, 'GOOGLE_INVALID_ARGUMENT');
    assert.match(err.message, /name the tab/);
    return true;
  });
  await assert.rejects(
    fx.call('sheets.write', { spreadsheetId: SHEET_ID, tab: 'Feedback', range: 'A1', values: Array.from({ length: 8 }, () => Array(8).fill('x')) }),
    { code: 'GOOGLE_WRITE_TOO_LARGE' },
  );
  await assert.rejects(
    fx.call('sheets.write', { spreadsheetId: SHEET_ID, tab: 'Feedback', range: 'B2:B2', values: [['a', 'b']] }),
    { code: 'GOOGLE_INVALID_ARGUMENT' },
  );
  await assert.rejects(fx.call('drive.list', {}, () => { throw new Error('CONNECTOR_REVOKED'); }), { message: 'CONNECTOR_REVOKED' });
  assert.equal(fx.seen.length, 0);
});

test('docs.append inserts the text at the end of the document', async t => {
  const fx = await google(t, req => (req.method === 'POST' && pathOf(req) === `/docs/v1/documents/${DOC_ID}:batchUpdate`
    ? { json: { documentId: DOC_ID, replies: [{}] } }
    : undefined));
  await fx.signIn();
  const text = 'Thêm dòng\n';
  assert.deepEqual(await fx.call('docs.append', { docId: `https://docs.google.com/document/d/${DOC_ID}/edit`, text }), {
    documentId: DOC_ID,
    appendedChars: text.length,
    link: `https://docs.google.com/document/d/${DOC_ID}/edit`,
  });
  assert.deepEqual(JSON.parse(fx.seen[0]!.body), { requests: [{ insertText: { endOfSegmentLocation: {}, text } }] });
});

test('drive.upload converts through a resumable session and never sends the token to another origin', async t => {
  let location = '';
  const doc = {
    id: 'NewDoc_1234567890', name: 'Ghi chú', mimeType: 'application/vnd.google-apps.document',
    webViewLink: 'https://docs.google.com/document/d/NewDoc_1234567890/edit', parents: ['Folder_1234567890'],
  };
  const fx = await google(t, req => {
    if (req.url.pathname !== '/upload/drive/v3/files') return undefined;
    if (req.method === 'POST') return { headers: { Location: location }, json: {} };
    if (req.method === 'PUT' && req.url.searchParams.get('upload_id') === 'u1') return { json: doc };
    return undefined;
  });
  await fx.signIn();
  const file = join(fx.dir, 'Ghi chú.md');
  const content = '# Tiêu đề\n';
  await writeFile(file, content);
  location = `${fx.base}/upload/drive/v3/files?uploadType=resumable&upload_id=u1`;

  assert.deepEqual(await fx.call('drive.upload', { path: file, folderId: 'Folder_1234567890', convert: true }), {
    id: doc.id, name: doc.name, type: 'doc', mimeType: doc.mimeType, link: doc.webViewLink, parents: doc.parents,
    bytes: Buffer.byteLength(content), created: true,
  });
  const [session, put] = fx.seen;
  assert.deepEqual(JSON.parse(session!.body), { name: 'Ghi chú', parents: ['Folder_1234567890'], mimeType: 'application/vnd.google-apps.document' });
  assert.equal(session!.headers['x-upload-content-type'], 'text/markdown');
  assert.equal(put!.body, content);
  assert.equal(put!.headers.authorization, 'Bearer access-1');

  location = 'https://upload.example.invalid/upload?upload_id=u2';
  await assert.rejects(fx.call('drive.upload', { path: file }), { code: 'GOOGLE_UPLOAD_FAILED' });
  assert.equal(fx.seen.length, 3, 'a session URL on another origin is never contacted');
});

test('drive.get reads exact size and md5Checksum (following shortcuts) and drive.upload reads them back when omitted', async t => {
  let location = '';
  const zipId = 'ZipFile_1234567890';
  const shortcutId = 'Shortcut_123456789';
  const md5 = '0123456789abcdef0123456789abcdef';
  const fx = await google(t, req => {
    const path = pathOf(req);
    if (path === '/upload/drive/v3/files') {
      if (req.method === 'POST') return { headers: { Location: location }, json: {} };
      if (req.method === 'PUT' && req.url.searchParams.get('upload_id') === 'u-bin') {
        // Simulate Drive upload response omitting md5Checksum/size so drive.upload must read them back via files.get.
        return {
          json: {
            id: zipId,
            name: 'theme.zip',
            mimeType: 'application/zip',
            webViewLink: `https://drive.google.com/file/d/${zipId}/view`,
            parents: ['Folder_1234567890'],
          },
        };
      }
    }
    if (req.method === 'GET' && path === `/drive/v3/files/${shortcutId}`) {
      return {
        json: {
          id: shortcutId,
          name: 'theme-shortcut',
          mimeType: 'application/vnd.google-apps.shortcut',
          shortcutDetails: { targetId: zipId },
        },
      };
    }
    if (req.method === 'GET' && path === `/drive/v3/files/${zipId}`) {
      const fields = req.url.searchParams.get('fields') ?? '';
      if (fields === 'md5Checksum,size') {
        return { json: { md5Checksum: md5, size: '12' } };
      }
      return {
        json: {
          id: zipId,
          name: 'theme.zip',
          mimeType: 'application/zip',
          size: '12',
          md5Checksum: md5,
          webViewLink: `https://drive.google.com/file/d/${zipId}/view`,
          parents: ['Folder_1234567890'],
          owners: [{ emailAddress: ACCOUNT }],
        },
      };
    }
    return undefined;
  });
  await fx.signIn();

  const file = join(fx.dir, 'theme.zip');
  await writeFile(file, 'PK\x03\x04zipbytes');
  location = `${fx.base}/upload/drive/v3/files?uploadType=resumable&upload_id=u-bin`;

  const uploaded = await fx.call('drive.upload', { path: file, folderId: 'Folder_1234567890' });
  assert.deepEqual(uploaded, {
    id: zipId,
    name: 'theme.zip',
    type: 'file',
    mimeType: 'application/zip',
    size: 12,
    md5Checksum: md5,
    link: `https://drive.google.com/file/d/${zipId}/view`,
    parents: ['Folder_1234567890'],
    bytes: 12,
    created: true,
  });
  const readBackReq = fx.seen.find(req => req.method === 'GET' && pathOf(req) === `/drive/v3/files/${zipId}`);
  assert.ok(readBackReq, 'drive.upload must call files.get when upload omits md5Checksum/size');
  assert.equal(readBackReq!.url.searchParams.get('fields'), 'md5Checksum,size');
  assert.equal(readBackReq!.url.searchParams.get('supportsAllDrives'), 'true');

  const meta = await fx.call('drive.get', { fileId: `https://drive.google.com/file/d/${shortcutId}/view` });
  assert.deepEqual(meta, {
    id: zipId,
    name: 'theme.zip',
    type: 'file',
    mimeType: 'application/zip',
    size: 12,
    md5Checksum: md5,
    link: `https://drive.google.com/file/d/${zipId}/view`,
    owner: ACCOUNT,
    parents: ['Folder_1234567890'],
  });
});
