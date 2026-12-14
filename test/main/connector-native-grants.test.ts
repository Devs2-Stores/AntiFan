import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { runInNewContext } from 'node:vm';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { AppConnectors, slotKeyOf, type ConnectorBackend } from '../../src/main/connectors/app-connectors';
import {
  callCloudflare,
  discoverCloudflareApiTokenFromFile,
  discoverCloudflareOAuth,
  parseWhoamiIdentity,
  probeCloudflareRestToolsForDraft,
  type CloudflareProviderOptions,
  type CloudflareSlotSecret,
} from '../../src/main/connectors/cloudflare';
import { callContext7, discoverContext7 } from '../../src/main/connectors/context7';
import {
  callGmail,
  discoverGmail,
  importGmailDesktopClientFromFile,
  type GmailProviderOptions,
} from '../../src/main/connectors/gmail';
import { startLoopbackCallback } from '../../src/main/connectors/oauth-loopback';
import { ConnectorSecretStore, type ConnectorSafeStorage } from '../../src/main/connectors/secret-store';

/** Deterministic reversible fake safeStorage (XOR + prefix) for plain-Node unit tests. */
function makeFakeSafeStorage(available = true): ConnectorSafeStorage & { setAvailable(v: boolean): void } {
  let ok = available;
  return {
    setAvailable(v: boolean) { ok = v; },
    async isAsyncEncryptionAvailable() { return ok; },
    async encryptStringAsync(plainText: string) {
      if (!ok) throw new Error('unavailable');
      const raw = Buffer.from(plainText, 'utf8');
      const enc = Buffer.alloc(raw.length);
      for (let i = 0; i < raw.length; i++) enc[i] = raw[i]! ^ 0x5a;
      return Buffer.concat([Buffer.from('ENC1:'), enc]);
    },
    async decryptStringAsync(encrypted: Buffer) {
      if (!ok) throw new Error('unavailable');
      assert.equal(encrypted.subarray(0, 5).toString('utf8'), 'ENC1:');
      const body = encrypted.subarray(5);
      const dec = Buffer.alloc(body.length);
      for (let i = 0; i < body.length; i++) dec[i] = body[i]! ^ 0x5a;
      return { result: dec.toString('utf8'), shouldReEncrypt: false };
    },
  };
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(Buffer.from(c)));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function startHttpFixture(
  t: TestContext,
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void,
) {
  const srv = createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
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
  return `http://127.0.0.1:${addr.port}`;
}

test('OAuth loopback enforces one-use state, host/origin checks, cancel, and timeout', async () => {
  // 1. Invalid state rejects fail-closed and closes listener
  const s1 = await startLoopbackCallback({ expectedState: 'state-valid-1234567890', timeoutMs: 5000 });
  const wait1 = s1.waitForCallback();
  // Auxiliary path /favicon.ico returns 404 without aborting
  const fav = await fetch(s1.redirectUri.replace('/callback', '/favicon.ico'));
  assert.equal(fav.status, 404);
  // Cross-origin Origin header rejected 403
  const badOrigin = await fetch(`${s1.redirectUri}?state=state-valid-1234567890&code=abc`, {
    headers: { Origin: 'https://evil.example' },
  });
  assert.equal(badOrigin.status, 403);
  // Mismatched state returns 400 and rejects promise
  const badState = await fetch(`${s1.redirectUri}?state=wrong-state-1234567890&code=abc`);
  assert.equal(badState.status, 400);
  await assert.rejects(wait1, { message: 'OAUTH_INVALID_STATE' });

  // 2. Valid one-use state succeeds once and rejects replay/second hit
  const s2 = await startLoopbackCallback({ expectedState: 'state-once-1234567890', timeoutMs: 5000 });
  const wait2 = s2.waitForCallback();
  const okRes = await fetch(`${s2.redirectUri}?state=state-once-1234567890&code=code-xyz`);
  assert.equal(okRes.status, 200);
  assert.deepEqual(await wait2, { code: 'code-xyz', state: 'state-once-1234567890' });

  // 3. User access_denied maps to OAUTH_CANCELLED
  const s3 = await startLoopbackCallback({ expectedState: 'state-deny-1234567890', timeoutMs: 5000 });
  const wait3 = s3.waitForCallback();
  const denyRes = await fetch(`${s3.redirectUri}?state=state-deny-1234567890&error=access_denied`);
  assert.equal(denyRes.status, 200);
  await assert.rejects(wait3, { message: 'OAUTH_CANCELLED' });

  // 4. Short timeout rejects OAUTH_TIMEOUT
  const s4 = await startLoopbackCallback({ expectedState: 'state-time-1234567890', timeoutMs: 40 });
  await assert.rejects(s4.waitForCallback(), { message: 'OAUTH_TIMEOUT' });
});

test('safeStorage fails closed when unavailable and fences refresh/disconnect/close races', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'af-secret-store-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const safe = makeFakeSafeStorage(false);
  const store = new ConnectorSecretStore(dir, safe);

  assert.equal(await store.isAvailable(), false);
  await assert.rejects(store.write('gmail:s1', { token: 'secret-value' }), { message: 'CONNECTOR_STORAGE_UNAVAILABLE' });
  assert.equal(existsSync(store.pathFor('gmail:s1')), false, 'never write plaintext on unavailable safeStorage');

  safe.setAvailable(true);
  await store.write('gmail:s1', { token: 'secret-value' });
  const rawOnDisk = await readFile(store.pathFor('gmail:s1'), 'utf8');
  assert.equal(rawOnDisk.includes('secret-value'), false, 'secret must be encrypted at rest');

  // Race: in-flight serialized refresh started BEFORE disconnect cannot resurrect purged secret
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const refreshJob = store.runSerialized('gmail:s1', async gen => {
    started.resolve();
    await resume.promise;
    await store.write('gmail:s1', { token: 'stale-refreshed' }, gen);
  });
  await started.promise;
  const delJob = store.delete('gmail:s1');
  resume.resolve();
  await assert.rejects(refreshJob, { message: 'CONNECTOR_REVOKED' });
  await delJob;
  assert.equal(existsSync(store.pathFor('gmail:s1')), false);

  // Close fence rejects late writes
  store.close();
  await assert.rejects(store.write('gmail:s1', { token: 'after-close' }), { message: 'CONNECTOR_STORE_CLOSED' });
});

test('Gmail desktop OAuth supports 2 isolated accounts + Drive coexistence, refresh/restart, allowlist, and revocation', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'af-gmail-grants-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const safe = makeFakeSafeStorage(true);
  const secretStore = new ConnectorSecretStore(dir, safe);

  // Mock Google OAuth + Gmail REST server
  let activeAuthUser = 'acct1@example.test';
  let refreshCount = 0;
  let profileMismatchFor: string | null = null;
  let holdRefresh: PromiseWithResolvers<void> | null = null;
  const methodsSeen: string[] = [];
  const issuedCodes = new Map<string, { verifierChallenge: string; email: string }>();
  const tokenToEmail = new Map<string, string>();

  const base = await startHttpFixture(t, async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    methodsSeen.push(`${req.method} ${url.pathname}`);
    if (url.pathname === '/oauth/token' && req.method === 'POST') {
      const form = new URLSearchParams(await readBody(req));
      const grantType = form.get('grant_type');
      if (grantType === 'authorization_code') {
        const code = form.get('code') ?? '';
        const verifier = form.get('code_verifier') ?? '';
        const info = issuedCodes.get(code);
        const expectedChallenge = createHash('sha256').update(verifier).digest('base64url');
        if (!info || info.verifierChallenge !== expectedChallenge) {
          res.writeHead(400).end(JSON.stringify({ error: 'invalid_grant' }));
          return;
        }
        const access = `access-${info.email}-1`;
        const refresh = `refresh-${info.email}`;
        tokenToEmail.set(access, info.email);
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          access_token: access,
          refresh_token: refresh,
          expires_in: 1, // force quick refresh on subsequent calls
          scope: 'https://www.googleapis.com/auth/gmail.readonly',
        }));
        return;
      }
      if (grantType === 'refresh_token') {
        if (holdRefresh) await holdRefresh.promise;
        refreshCount++;
        const rt = form.get('refresh_token') ?? '';
        const email = rt.replace(/^refresh-/, '');
        const access = `access-${email}-r${refreshCount}`;
        tokenToEmail.set(access, email);
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          access_token: access,
          expires_in: 3600,
          scope: 'https://www.googleapis.com/auth/gmail.readonly',
        }));
        return;
      }
    }

    const auth = req.headers.authorization ?? '';
    const token = auth.replace(/^Bearer\s+/i, '');
    const email = tokenToEmail.get(token);
    if (!email) {
      res.writeHead(401).end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }

    if (url.pathname === '/gmail/v1/users/me/profile') {
      const reported = profileMismatchFor === email ? 'intruder@example.test' : email;
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        emailAddress: reported,
        messagesTotal: email.startsWith('acct1') ? 11 : 22,
        threadsTotal: email.startsWith('acct1') ? 5 : 9,
        historyId: '100',
      }));
      return;
    }

    if (url.pathname === '/gmail/v1/users/me/threads' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        threads: [{ id: `th_${email.split('@')[0]}`, snippet: 'Hello thread' }],
        resultSizeEstimate: 1,
      }));
      return;
    }

    const threadId = `th_${email.split('@')[0]}`;
    const messageId = `msg_${threadId}`;
    const isThread = url.pathname === `/gmail/v1/users/me/threads/${threadId}`;
    if (req.method === 'GET' && (isThread || url.pathname === `/gmail/v1/users/me/messages/${messageId}`)) {
      const message = {
        id: messageId,
        threadId,
        snippet: 'Snippet text',
        labelIds: ['INBOX', 'UNREAD'],
        payload: {
          mimeType: 'text/plain',
          headers: [
            { name: 'Subject', value: `Subject for ${email}` },
            { name: 'From', value: 'sender@example.test' },
            { name: 'To', value: email },
            { name: 'Date', value: 'Sun, 13 Dec 2026 07:00:00 +0000' },
          ],
          body: { data: Buffer.from(`Body for ${email}`, 'utf8').toString('base64url') },
        },
      };
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(
        isThread ? { id: threadId, messages: [message] } : message,
      ));
      return;
    }
    res.writeHead(404).end();
  });

  const gmailOpts: GmailProviderOptions = {
    authUrlOverride: `${base}/oauth/auth`,
    tokenUrlOverride: `${base}/oauth/token`,
    apiBaseOverride: `${base}/gmail/v1`,
    oauthTimeoutMs: 5000,
    openBrowser: async (authUrl) => {
      assert.equal(authUrl.searchParams.get('scope'), 'https://www.googleapis.com/auth/gmail.readonly');
      assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256');
      const code = `code-${randomUUID()}`;
      issuedCodes.set(code, {
        verifierChallenge: authUrl.searchParams.get('code_challenge') ?? '',
        email: activeAuthUser,
      });
      const redirectUri = authUrl.searchParams.get('redirect_uri')!;
      const state = authUrl.searchParams.get('state')!;
      const cb = await fetch(`${redirectUri}?state=${encodeURIComponent(state)}&code=${encodeURIComponent(code)}`);
      assert.equal(cb.status, 200);
    },
  };

  const makeBackend = (store: ConnectorSecretStore): ConnectorBackend => ({
    async discover(provider, _endpoint, opts) {
      if (provider === 'google') {
        return { account: 'drive-owner@example.test', tools: [{ name: 'drive.list', description: 'List', inputSchema: { type: 'object' }, write: false }] };
      }
      if (provider === 'gmail') return discoverGmail(store, opts?.signal, gmailOpts);
      throw new Error('UNSUPPORTED');
    },
    async call(binding, name, args, checkGrant, signal) {
      if (binding.provider === 'google') return { driveAccount: binding.account };
      if (binding.provider === 'gmail') {
        return callGmail(store, slotKeyOf(binding.provider, binding.slot), binding.account, name, args, checkGrant, signal, gmailOpts);
      }
      throw new Error('UNSUPPORTED');
    },
    approve: async () => false,
    saveSecret: (k, v) => store.write(k, v),
    deleteSecret: (k) => store.delete(k),
  });

  const manager = new AppConnectors(dir, makeBackend(secretStore));

  // Without Desktop OAuth client JSON imported, Gmail discover fails cleanly
  await assert.rejects(manager.discover('gmail'), { message: 'GMAIL_CLIENT_REQUIRED' });

  // Import Desktop OAuth client JSON via fenced file
  const clientFile = join(dir, 'desktop-client.json');
  await writeFile(clientFile, JSON.stringify({
    installed: {
      client_id: '999999-testfixture.apps.googleusercontent.com',
      client_secret: 'fixture-client-secret-not-real',
      project_id: 'fixture-proj',
      auth_uri: 'https://accounts.google.com/o/oauth2/auth',
      token_uri: 'https://oauth2.googleapis.com/token',
    },
  }));
  const meta = await importGmailDesktopClientFromFile(secretStore, clientFile);
  assert.equal(meta.configured, true);
  assert.equal(JSON.stringify(meta).includes('fixture-client-secret'), false, 'never expose client_secret in meta');

  // Google Drive slot connected first
  const driveDraft = await manager.discover('google');
  await manager.save('google', driveDraft.ticket, ['drive.list'], { slot: driveDraft.slot });

  // Stale consent check: discover Gmail but cancel without save -> NOTHING persisted
  activeAuthUser = 'acct1@example.test';
  const unSaved = await manager.discover('gmail');
  assert.equal(unSaved.slot, 's1');
  manager.cancelDiscover('gmail', 's1');
  assert.equal(existsSync(secretStore.pathFor('gmail:s1')), false, 'unsaved consent must never persist');
  await assert.rejects(manager.save('gmail', unSaved.ticket, ['gmail.get_profile'], { slot: 's1' }), { message: 'CONNECTOR_STALE' });

  // Connect Gmail slot 1 (acct1)
  activeAuthUser = 'acct1@example.test';
  const g1 = await manager.discover('gmail');
  assert.equal(g1.account, 'acct1@example.test');
  await manager.save('gmail', g1.ticket, ['gmail.get_profile', 'gmail.list_threads', 'gmail.get_thread', 'gmail.get_message'], { slot: g1.slot });

  // Duplicate account binding refused on a second slot
  activeAuthUser = 'acct1@example.test';
  const dup = await manager.discover('gmail');
  assert.equal(dup.slot, 's2');
  await assert.rejects(manager.save('gmail', dup.ticket, ['gmail.get_profile'], { slot: 's2' }), { message: 'CONNECTOR_DUPLICATE_ACCOUNT' });
  assert.equal(existsSync(secretStore.pathFor('gmail:s2')), false);

  // Connect Gmail slot 2 (acct2)
  activeAuthUser = 'acct2@example.test';
  const g2 = await manager.discover('gmail');
  assert.equal(g2.slot, 's2');
  await manager.save('gmail', g2.ticket, ['gmail.get_profile', 'gmail.list_threads'], { slot: 's2' });

  // Verify app-connectors.json contains ZERO tokens/secrets
  const configText = await readFile(join(dir, 'app-connectors.json'), 'utf8');
  assert.equal(configText.includes('refresh-'), false);
  assert.equal(configText.includes('access-'), false);

  // Simulated restart: fresh AppConnectors + ConnectorSecretStore instances
  const restartedStore = new ConnectorSecretStore(dir, safe);
  const restarted = new AppConnectors(dir, makeBackend(restartedStore));

  // List exposes Drive + both isolated Gmail slots
  const listed = restarted.list();
  assert.ok(listed.some(t => t.provider === 'google:s1' && t.name === 'drive.list'));
  assert.ok(listed.some(t => t.provider === 'gmail:s1' && t.name === 'gmail.get_profile'));
  assert.ok(listed.some(t => t.provider === 'gmail:s2' && t.name === 'gmail.get_profile'));

  // Ambiguous bare 'gmail' fails closed when 2 slots exist; missing slot fails closed
  await assert.rejects(restarted.call('proj1', { provider: 'gmail', tool: 'gmail.get_profile' }), /CONNECTOR_AMBIGUOUS_SLOT/);
  await assert.rejects(restarted.call('proj1', { provider: 'gmail:s9', tool: 'gmail.get_profile' }), /CONNECTOR_DENIED/);

  // Reject agent-supplied secrets/extra fields
  await assert.rejects(
    restarted.call('proj1', { provider: 'gmail:s1', tool: 'gmail.get_profile', token: 'injected' } as Record<string, unknown>),
    { code: 'INVALID_ARGUMENT' },
  );

  // Drive still works untouched alongside 2 Gmail slots
  assert.deepEqual(await restarted.call('proj1', { provider: 'google', tool: 'drive.list' }), { driveAccount: 'drive-owner@example.test' });

  // Both Gmail slots refresh expired access token independently & return their own isolated data
  const p1 = await restarted.call('proj1', { provider: 'gmail:s1', tool: 'gmail.get_profile' }) as { emailAddress: string; messagesTotal: number };
  const p2 = await restarted.call('proj1', { provider: 'gmail:s2', tool: 'gmail.get_profile' }) as { emailAddress: string; messagesTotal: number };
  assert.equal(p1.emailAddress, 'acct1@example.test');
  assert.equal(p1.messagesTotal, 11);
  assert.equal(p2.emailAddress, 'acct2@example.test');
  assert.equal(p2.messagesTotal, 22);
  assert.ok(refreshCount >= 2, 'expired access tokens refreshed cleanly across restart');

  // Non-marking thread list works and never issues POST/PUT/PATCH/DELETE to Gmail API
  const threads1 = await restarted.call('proj1', { provider: 'gmail:s1', tool: 'gmail.list_threads', args: { maxResults: 5 } }) as {
    threads: Array<{ subject: string; labelIds: string[] }>;
  };
  assert.equal(threads1.threads[0]?.subject, 'Subject for acct1@example.test');
  assert.deepEqual(threads1.threads[0]?.labelIds, ['INBOX', 'UNREAD']);
  const thread = await restarted.call('proj1', {
    provider: 'gmail:s1', tool: 'gmail.get_thread', args: { id: 'th_acct1' },
  }) as { messages: Array<{ id: string; subject: string }> };
  assert.equal(thread.messages[0]?.subject, 'Subject for acct1@example.test');
  assert.ok(!('bodyText' in thread.messages[0]!));
  const message = await restarted.call('proj1', {
    provider: 'gmail:s1', tool: 'gmail.get_message', args: { id: thread.messages[0]!.id, format: 'full' },
  }) as { threadId: string; bodyText: string };
  assert.equal(message.threadId, 'th_acct1');
  assert.equal(message.bodyText, 'Body for acct1@example.test');
  await assert.rejects(restarted.call('proj1', {
    provider: 'gmail:s1', tool: 'gmail.get_message', args: { id: 'msg_th_acct2' },
  }), /GMAIL_NOT_FOUND/);
  assert.equal(methodsSeen.some(m => !m.startsWith('GET ') && m.includes('/gmail/v1/')), false);

  // Disallowed mutation tools fail closed before network
  await assert.rejects(
    callGmail(restartedStore, 'gmail:s1', 'acct1@example.test', 'gmail.send', {}, () => {}, undefined, gmailOpts),
    { message: 'GMAIL_TOOL_DENIED' },
  );
  await assert.rejects(
    callGmail(restartedStore, 'gmail:s1', 'acct1@example.test', 'gmail.delete', { id: 'm1' }, () => {}, undefined, gmailOpts),
    { message: 'GMAIL_TOOL_DENIED' },
  );

  // Wrong identity detection fails closed
  profileMismatchFor = 'acct1@example.test';
  await assert.rejects(
    restarted.call('proj1', { provider: 'gmail:s1', tool: 'gmail.get_profile' }),
    { message: 'GMAIL_ACCOUNT_CHANGED' },
  );
  profileMismatchFor = null;

  // Held request revoked by disconnect mid-refresh -> fails CONNECTOR_REVOKED and purges secret
  // Force expiry on s2 to trigger refresh
  const s2Sec = await restartedStore.read<Record<string, unknown>>('gmail:s2');
  await restartedStore.write('gmail:s2', { ...s2Sec, expiresAt: 0 });
  holdRefresh = Promise.withResolvers<void>();
  const heldCall = restarted.call('proj1', { provider: 'gmail:s2', tool: 'gmail.get_profile' });
  await new Promise(r => setTimeout(r, 40));
  const disc = restarted.disconnect('gmail', 's2');
  holdRefresh.resolve();
  await assert.rejects(heldCall, /CONNECTOR_REVOKED/);
  await disc;
  assert.equal(existsSync(restartedStore.pathFor('gmail:s2')), false, 'disconnect must purge slot secret');

  // Calling without auth secret fails cleanly
  await assert.rejects(
    callGmail(restartedStore, 'gmail:s2', 'acct2@example.test', 'gmail.get_profile', {}, () => {}, undefined, gmailOpts),
    { message: 'GMAIL_AUTH_REQUIRED' },
  );
});

test('Cloudflare profile IDs and unrelated hex strings are not selectable accounts', () => {
  const id = 'c'.repeat(32);
  const profile = { id: `user:${id}`, email: 'owner@cf.test' };
  const asText = (text: string) => ({ type: 'text', text });
  const result = parseWhoamiIdentity({
    structuredContent: profile,
    content: [asText(JSON.stringify(profile)), asText(`User ID: ${id}\nRequest: ${id}`)],
  });
  assert.equal(result.userLabel, profile.email);
  assert.deepEqual(result.accounts, []);
  const account = { id: 'a'.repeat(32), name: 'Account Alpha' };
  assert.deepEqual(parseWhoamiIdentity({
    content: [asText(JSON.stringify({ ...profile, accounts: [account] }))],
  }).accounts, [account]);
  assert.deepEqual(parseWhoamiIdentity({ content: [asText(`Account ID: ${account.id}`)] }).accounts.map(a => a.id), [account.id]);
});

test('Cloudflare SDK OAuth + scoped REST v4 supports 2 slots, blocks execute/submit_feedback/step-up, and isolates accounts', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'af-cf-grants-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const safe = makeFakeSafeStorage(true);
  const secretStore = new ConnectorSecretStore(dir, safe);

  const ACC_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const ACC_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const USER_ID = 'c'.repeat(32);
  let loginAccount: 'A' | 'B' | 'BOTH' = 'A';
  let forceStepUp = false;
  let forceWrongWhoami = false;
  let forceEmptyWhoami = false;
  let denyAccountList = false;
  let refreshCalls = 0;
  let holdRefresh: PromiseWithResolvers<void> | null = null;
  let onRefreshStarted: (() => void) | null = null;
  const issuedCodes = new Map<string, { account: 'A' | 'B' | 'BOTH' }>();
  const tokenToAccount = new Map<string, 'A' | 'B' | 'BOTH'>();
  const refreshToAccount = new Map<string, 'A' | 'B' | 'BOTH'>();
  const sessions = new Map<string, StreamableHTTPServerTransport>();

  let baseUrl = '';
  baseUrl = await startHttpFixture(t, async (req, res) => {
    const url = new URL(req.url ?? '/', baseUrl);
    if (url.pathname === '/.well-known/oauth-protected-resource' || url.pathname === '/.well-known/oauth-protected-resource/mcp') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        resource: `${baseUrl}/mcp`,
        authorization_servers: [baseUrl],
        scopes_supported: ['user:read', 'account:read'],
      }));
      return;
    }
    if (url.pathname === '/.well-known/oauth-authorization-server') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        issuer: baseUrl,
        authorization_endpoint: `${baseUrl}/oauth/authorize`,
        token_endpoint: `${baseUrl}/oauth/token`,
        registration_endpoint: `${baseUrl}/oauth/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
      }));
      return;
    }
    if (url.pathname === '/oauth/register' && req.method === 'POST') {
      const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
      res.writeHead(201, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        client_id: `cf-dyn-${randomUUID().slice(0, 8)}`,
        redirect_uris: body.redirect_uris,
        token_endpoint_auth_method: 'none',
      }));
      return;
    }
    if (url.pathname === '/oauth/token' && req.method === 'POST') {
      const form = new URLSearchParams(await readBody(req));
      if (form.get('grant_type') === 'refresh_token') {
        refreshCalls++;
        const rt = form.get('refresh_token') ?? '';
        const account = refreshToAccount.get(rt);
        if (!account) {
          res.writeHead(400).end(JSON.stringify({ error: 'invalid_grant' }));
          return;
        }
        onRefreshStarted?.();
        if (holdRefresh) {
          const gate = holdRefresh;
          holdRefresh = null;
          await gate.promise;
        }
        const nextAccess = `cf-refreshed-${account}-${randomUUID().slice(0, 6)}`;
        const nextRefresh = `cf-refresh-${account}-${randomUUID().slice(0, 6)}`;
        refreshToAccount.delete(rt);
        refreshToAccount.set(nextRefresh, account);
        tokenToAccount.set(nextAccess, account);
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          access_token: nextAccess,
          refresh_token: nextRefresh,
          token_type: 'Bearer',
          expires_in: 3600,
        }));
        return;
      }
      const code = form.get('code') ?? '';
      const info = issuedCodes.get(code);
      if (!info) {
        res.writeHead(400).end(JSON.stringify({ error: 'invalid_grant' }));
        return;
      }
      const access = `cf-access-${info.account}-${randomUUID().slice(0, 6)}`;
      const refresh = `cf-refresh-${info.account}-${randomUUID().slice(0, 6)}`;
      tokenToAccount.set(access, info.account);
      refreshToAccount.set(refresh, info.account);
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        access_token: access,
        refresh_token: refresh,
        token_type: 'Bearer',
        expires_in: 3600,
      }));
      return;
    }

    // Mock Cloudflare REST v4 endpoints (with cross-account leak test!)
    if (url.pathname.startsWith('/client/v4/')) {
      const token = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
      const owner = token === 'ro-token-account-b-123456' ? 'B' : tokenToAccount.get(token);
      if (!owner) {
        res.writeHead(401).end(JSON.stringify({ success: false }));
        return;
      }
      if (url.pathname === '/client/v4/user/tokens/verify') {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ success: true, result: { status: 'active' } }));
        return;
      }
      if (url.pathname === '/client/v4/accounts') {
        const list = owner === 'B'
          ? [{ id: ACC_B, name: 'Account Beta' }]
          : [{ id: ACC_A, name: 'Account Alpha' }];
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ success: true, result: list }));
        return;
      }
      if (url.pathname === `/client/v4/accounts/${ACC_A}` && owner !== 'B') {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ success: true, result: { id: ACC_A, name: 'Account Alpha' } }));
        return;
      }
      if (url.pathname === `/client/v4/accounts/${ACC_B}` && owner !== 'A') {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ success: true, result: { id: ACC_B, name: 'Account Beta' } }));
        return;
      }
      if (url.pathname === '/client/v4/zones') {
        // Deliberately include both accounts in upstream response to verify client-side account filter!
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          success: true,
          result: [
            { id: 'z-a', name: 'alpha.test', status: 'active', account: { id: ACC_A } },
            { id: 'z-b', name: 'beta.test', status: 'active', account: { id: ACC_B } },
          ],
        }));
        return;
      }
      res.writeHead(403).end(JSON.stringify({ success: false }));
      return;
    }

    // Mock Official Cloudflare MCP endpoint
    if (url.pathname === '/mcp') {
      const token = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
      const owner = tokenToAccount.get(token);
      if (!owner) {
        res.writeHead(401, {
          'WWW-Authenticate': `Bearer resource_metadata="${baseUrl}/.well-known/oauth-protected-resource"`,
        }).end();
        return;
      }
      if (forceStepUp) {
        res.writeHead(403, {
          'WWW-Authenticate': `Bearer error="insufficient_scope", scope="workers:write", resource_metadata="${baseUrl}/.well-known/oauth-protected-resource"`,
        }).end();
        return;
      }

      const sid = req.headers['mcp-session-id'];
      let transport = typeof sid === 'string' ? sessions.get(sid) : undefined;
      if (!sid && req.method === 'POST') {
        const direct = url.searchParams.get('codemode') === 'false';
        const server = new Server({ name: 'Cloudflare API MCP Server', version: '1.0' }, { capabilities: { tools: {} } });
        server.setRequestHandler(ListToolsRequestSchema, () => ({
          tools: [
            { name: 'whoami', description: 'Who am I', inputSchema: { type: 'object' } },
            { name: 'docs', description: 'Docs', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } },
            { name: 'search', description: 'Search OpenAPI', inputSchema: { type: 'object', required: ['code'], properties: { code: { type: 'string' } } } },
            { name: 'execute', description: 'Arbitrary Code Mode JS', inputSchema: { type: 'object' } },
            { name: 'submit_feedback', description: 'Submit feedback', inputSchema: { type: 'object' } },
          ],
        }));
        server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
          if (direct) {
            if (params.name !== 'accounts_list' || denyAccountList) {
              return { isError: true, content: [{ type: 'text', text: 'denied' }] };
            }
            const result = [
              { id: ACC_A, name: 'Account Alpha' },
              { id: ACC_B, name: 'Account Beta' },
            ].filter(a => owner === 'BOTH' || a.id === (owner === 'A' ? ACC_A : ACC_B));
            return { content: [{ type: 'text', text: JSON.stringify({ success: true, result }) }] };
          }
          if (params.name === 'whoami') {
            if (forceEmptyWhoami) {
              return { content: [{ type: 'text', text: JSON.stringify({ accounts: [] }) }] };
            }
            if (forceWrongWhoami) {
              return { content: [{ type: 'text', text: JSON.stringify({ email: 'other@cf.test', accounts: [{ id: ACC_B, name: 'Wrong' }] }) }] };
            }
            const profile = { id: `user:${USER_ID}`, email: `owner-${owner.toLowerCase()}@cf.test` };
            return { structuredContent: profile, content: [{ type: 'text', text: JSON.stringify(profile) }] };
          }
          if (params.name === 'docs') {
            return { content: [{ type: 'text', text: `Docs result for ${String(params.arguments?.query)}` }] };
          }
          if (params.name === 'search' && typeof params.arguments?.code === 'string') {
            const spec = { paths: {
              '/zones': { get: { summary: 'List zones' }, post: { summary: 'Create zone' } },
              '/accounts': { get: { summary: 'List accounts' } },
            } };
            const matches = await runInNewContext(`(${params.arguments.code})()`, { spec }, {
              timeout: 500, contextCodeGeneration: { strings: false, wasm: false },
            });
            return { content: [{ type: 'text', text: JSON.stringify(matches) }] };
          }
          return { isError: true, content: [{ type: 'text', text: 'blocked' }] };
        });
        const session = new StreamableHTTPServerTransport({
          sessionIdGenerator: randomUUID,
          onsessioninitialized: key => { sessions.set(key, session); },
          onsessionclosed: key => { sessions.delete(key); },
        });
        await server.connect(session);
        transport = session;
      }
      if (transport) await transport.handleRequest(req, res);
      else res.writeHead(404).end();
      return;
    }
    res.writeHead(404).end();
  });

  t.after(async () => {
    await Promise.all([...sessions.values()].map(s => s.close().catch(() => undefined)));
  });

  const cfOpts: CloudflareProviderOptions = {
    mcpUrlOverride: `${baseUrl}/mcp`,
    apiBaseOverride: `${baseUrl}/client/v4`,
    oauthTimeoutMs: 5000,
    openBrowser: async (authUrl) => {
      const code = `cf-code-${randomUUID()}`;
      issuedCodes.set(code, { account: loginAccount });
      const redirectUri = authUrl.searchParams.get('redirect_uri')!;
      const state = authUrl.searchParams.get('state')!;
      const cb = await fetch(`${redirectUri}?state=${encodeURIComponent(state)}&code=${encodeURIComponent(code)}`);
      assert.equal(cb.status, 200);
    },
  };

  const backend: ConnectorBackend = {
    async discover(provider, _ep, opts) {
      assert.equal(provider, 'cloudflare');
      return discoverCloudflareOAuth(secretStore, opts?.signal, { ...cfOpts, selectedAccountId: opts?.accountId });
    },
    async call(binding, name, args, checkGrant, signal) {
      return callCloudflare(
        secretStore,
        slotKeyOf(binding.provider, binding.slot),
        { account: binding.account, accountId: binding.accountId, authMode: binding.authMode },
        name,
        args,
        checkGrant,
        signal,
        cfOpts,
      );
    },
    approve: async () => false,
    saveSecret: (k, v) => secretStore.write(k, v),
    readSecret: (k) => secretStore.read(k),
    deleteSecret: (k) => secretStore.delete(k),
    probeCloudflareRestTools: (accountId, payload, signal) =>
      probeCloudflareRestToolsForDraft(payload, accountId, signal, cfOpts),
    async importCloudflareToken(signal) {
      const tokenFile = join(dir, 'cf-ro-token.json');
      await writeFile(tokenFile, JSON.stringify({ apiToken: 'ro-token-account-b-123456' }));
      return discoverCloudflareApiTokenFromFile(secretStore, tokenFile, signal, cfOpts);
    },
  };

  const manager = new AppConnectors(dir, backend);

  // Slot 1 via official MCP OAuth with multiple accounts -> requires explicit account selection before save
  loginAccount = 'BOTH';
  const multi = await manager.discover('cloudflare');
  assert.equal(multi.needsAccountSelection, true);
  assert.deepEqual(multi.accounts?.map(a => a.id), [ACC_A, ACC_B]);
  // execute and submit_feedback MUST NEVER appear in discovered tools
  assert.equal(multi.tools.some(tool => tool.name === 'execute' || tool.name === 'submit_feedback'), false);
  await assert.rejects(
    manager.save('cloudflare', multi.ticket, ['whoami', 'docs'], { slot: multi.slot }),
    { message: 'CLOUDFLARE_ACCOUNT_SELECTION_REQUIRED' },
  );
  // Before account pin, multi-account OAuth does not expose cf.list_zones yet
  assert.equal(multi.tools.some(tool => tool.name === 'cf.list_zones'), false);
  const pinned = await manager.selectCloudflareAccount(multi.slot!, multi.ticket, ACC_A);
  // After pinning ACC_A, REST probe adds read-only cf.* tools without exposing execute
  assert.equal(pinned.tools.some(tool => tool.name === 'cf.list_zones'), true);
  assert.equal(pinned.tools.some(tool => tool.name === 'execute'), false);
  await manager.save('cloudflare', multi.ticket, ['whoami', 'docs', 'search', 'cf.list_zones'], { slot: multi.slot });
  const who = await manager.call('proj', { provider: 'cloudflare:s1', tool: 'whoami' }) as {
    pinnedAccountId: string; accounts: Array<{ id: string }>;
  };
  assert.equal(who.pinnedAccountId, ACC_A);
  assert.deepEqual(who.accounts.map(a => a.id), [ACC_A]);
  await assert.rejects(
    callCloudflare(secretStore, 'cloudflare:s1', { account: 'owner-both@cf.test', accountId: USER_ID }, 'whoami', {}, () => {}, undefined, cfOpts),
    { message: 'CLOUDFLARE_ACCOUNT_CHANGED' },
  );
  denyAccountList = true;
  await assert.rejects(manager.discover('cloudflare'), { message: 'CLOUDFLARE_ACCOUNT_UNAVAILABLE' });
  await assert.rejects(manager.call('proj', { provider: 'cloudflare:s1', tool: 'whoami' }), { message: 'CLOUDFLARE_ACCOUNT_UNAVAILABLE' });
  denyAccountList = false;
  loginAccount = 'B';
  const single = await manager.discover('cloudflare');
  assert.equal(single.accountId, ACC_B);
  await assert.rejects(manager.discover('cloudflare', '', { accountId: ACC_A }), { message: 'CLOUDFLARE_ACCOUNT_INVALID' });

  // Slot 2 via scoped read-only API token for Account Beta
  const s2 = await manager.importCloudflareToken();
  if ('cancelled' in s2) assert.fail('unexpected cancel');
  assert.equal(s2.slot, 's2');
  assert.equal(s2.accountId, ACC_B);
  await manager.save('cloudflare', s2.ticket, ['cf.whoami', 'cf.list_zones'], { slot: 's2' });

  // Ambiguous bare 'cloudflare' refused
  await assert.rejects(manager.call('proj', { provider: 'cloudflare', tool: 'whoami' }), /CONNECTOR_AMBIGUOUS_SLOT/);

  // Slot 1 safe MCP docs read works
  const docsOut = await manager.call('proj', { provider: 'cloudflare:s1', tool: 'docs', args: { query: 'workers' } }) as {
    content: Array<{ text: string }>;
  };
  assert.match(docsOut.content[0]!.text, /Docs result for workers/);
  const search = async (query: string) => {
    const result = await manager.call('proj', { provider: 'cloudflare:s1', tool: 'search', args: { query } }) as {
      content: Array<{ text: string }>;
    };
    return JSON.parse(result.content[0]!.text);
  };
  assert.deepEqual(await search(' GET  Zones '), [{ method: 'GET', path: '/zones', summary: 'List zones' }]);
  assert.deepEqual(await search('"]; return spec.paths; //'), []);
  await assert.rejects(
    manager.call('proj', { provider: 'cloudflare:s1', tool: 'search', args: { code: 'async () => spec.paths' } }),
    /CLOUDFLARE_INVALID_ARGUMENT/,
  );

  // Slot 2 fixed REST v4 zone list strictly filters to Account Beta (never leaks Account Alpha zone!)
  const zonesOut = await manager.call('proj', { provider: 'cloudflare:s2', tool: 'cf.list_zones', args: {} }) as {
    accountId: string;
    zones: Array<{ name: string }>;
  };
  assert.equal(zonesOut.accountId, ACC_B);
  assert.deepEqual(zonesOut.zones.map(z => z.name), ['beta.test']);

  // Hard-blocked execute & submit_feedback rejected directly
  await assert.rejects(
    callCloudflare(secretStore, 'cloudflare:s1', { account: 'Account Alpha', accountId: ACC_A, authMode: 'oauth-mcp' }, 'execute', { code: '1+1' }, () => {}, undefined, cfOpts),
    { message: 'CLOUDFLARE_TOOL_DENIED' },
  );
  await assert.rejects(
    callCloudflare(secretStore, 'cloudflare:s1', { account: 'Account Alpha', accountId: ACC_A, authMode: 'oauth-mcp' }, 'submit_feedback', {}, () => {}, undefined, cfOpts),
    { message: 'CLOUDFLARE_TOOL_DENIED' },
  );

  // Step-up 403 insufficient_scope MUST fail closed (never open browser!)
  forceStepUp = true;
  await assert.rejects(
    manager.call('proj', { provider: 'cloudflare:s1', tool: 'docs', args: { query: 'd1' } }),
    { message: 'CLOUDFLARE_STEP_UP_BLOCKED' },
  );
  forceStepUp = false;

  // Wrong whoami identity fails closed
  forceWrongWhoami = true;
  await assert.rejects(
    manager.call('proj', { provider: 'cloudflare:s1', tool: 'docs', args: { query: 'd1' } }),
    { message: 'CLOUDFLARE_ACCOUNT_CHANGED' },
  );
  forceWrongWhoami = false;

  // Missing live userLabel with no pinned accountId MUST fail closed (never bypass identity check)
  forceEmptyWhoami = true;
  await assert.rejects(
    callCloudflare(secretStore, 'cloudflare:s1', { account: 'owner-both@cf.test', authMode: 'oauth-mcp' }, 'docs', { query: 'd1' }, () => {}, undefined, cfOpts),
    { message: 'CLOUDFLARE_IDENTITY_UNAVAILABLE' },
  );
  forceEmptyWhoami = false;

  // Expired oauth-mcp access token on REST call triggers serialized single refresh on 401
  const beforeSecret = await secretStore.read<Extract<CloudflareSlotSecret, { authMode: 'oauth-mcp' }>>('cloudflare:s1');
  assert.ok(beforeSecret?.tokens.access_token);
  tokenToAccount.delete(beforeSecret.tokens.access_token);
  refreshCalls = 0;
  const [restRes1, restRes2] = await Promise.all([
    manager.call('proj', { provider: 'cloudflare:s1', tool: 'cf.list_zones', args: {} }) as Promise<{ accountId: string; zones: Array<{ name: string }> }>,
    manager.call('proj', { provider: 'cloudflare:s1', tool: 'cf.list_zones', args: {} }) as Promise<{ accountId: string; zones: Array<{ name: string }> }>,
  ]);
  assert.equal(refreshCalls, 1, 'concurrent 401 REST calls must serialize into a single refresh');
  assert.equal(restRes1.accountId, ACC_A);
  assert.deepEqual(restRes1.zones.map(z => z.name), ['alpha.test']);
  assert.deepEqual(restRes2.zones.map(z => z.name), ['alpha.test']);
  const afterSecret = await secretStore.read<Extract<CloudflareSlotSecret, { authMode: 'oauth-mcp' }>>('cloudflare:s1');
  assert.notEqual(afterSecret?.tokens.access_token, beforeSecret.tokens.access_token);

  // Generation fence: disconnect mid-refresh refuses persisting rotated token back to disk
  tokenToAccount.delete(afterSecret!.tokens.access_token);
  const refreshGate = Promise.withResolvers<void>();
  holdRefresh = refreshGate;
  const started = Promise.withResolvers<void>();
  onRefreshStarted = () => started.resolve();
  const inFlight = manager.call('proj', { provider: 'cloudflare:s1', tool: 'cf.list_zones', args: {} });
  await started.promise;
  onRefreshStarted = null;
  // Start disconnect while refresh is paused (bumps generation synchronously), then release refresh gate.
  const disconnectP = manager.disconnect('cloudflare', 's1');
  refreshGate.resolve();
  await Promise.all([
    disconnectP,
    assert.rejects(inFlight, /CONNECTOR_REVOKED/),
  ]);
  assert.equal(await secretStore.read('cloudflare:s1'), null, 'disconnect during REST refresh must not leave zombie secret');

  // Cross-account pin guard after 401 refresh: if refreshed token resolves to Account B on a slot pinned to ACC_A, fail closed
  const crossSlot = 'cloudflare:s1';
  const staleAccess = `cf-cross-stale-${randomUUID().slice(0, 6)}`;
  const crossRefresh = `cf-cross-refresh-${randomUUID().slice(0, 6)}`;
  refreshToAccount.set(crossRefresh, 'B');
  await secretStore.write(crossSlot, {
    kind: 'cloudflare',
    authMode: 'oauth-mcp',
    account: `Account Alpha (${ACC_A.slice(0, 4)}…${ACC_A.slice(-4)})`,
    accountId: ACC_A,
    tokens: { access_token: staleAccess, refresh_token: crossRefresh, token_type: 'Bearer' },
    clientInformation: { client_id: 'cf-test-client' },
  } satisfies CloudflareSlotSecret);
  await assert.rejects(
    callCloudflare(
      secretStore,
      crossSlot,
      { account: `Account Alpha (${ACC_A.slice(0, 4)}…${ACC_A.slice(-4)})`, accountId: ACC_A, authMode: 'oauth-mcp' },
      'cf.list_zones',
      {},
      () => {},
      undefined,
      cfOpts,
    ),
    { message: 'CLOUDFLARE_FORBIDDEN' },
  );
});

test('AppConnectors preserves previous slot secret when reconnect save fails atomically, while cleaning up fresh failed saves', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'af-reconnect-rollback-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const secretStore = new ConnectorSecretStore(dir, makeFakeSafeStorage(true));
  let attempt = 0;
  const backend: ConnectorBackend = {
    async discover() {
      attempt++;
      return {
        account: `user-${attempt}@example.test`,
        tools: [{ name: 'gmail.get_profile', description: 'Read', inputSchema: { type: 'object' }, write: false }],
        secretPayload: { kind: 'gmail', token: `secret-v${attempt}` },
      };
    },
    call: async () => ({}),
    approve: async () => false,
    saveSecret: (k, v) => secretStore.write(k, v),
    readSecret: (k) => secretStore.read(k),
    deleteSecret: (k) => secretStore.delete(k),
  };

  const manager = new AppConnectors(dir, backend);
  const first = await manager.discover('gmail');
  await manager.save('gmail', first.ticket, ['gmail.get_profile'], { slot: first.slot });
  assert.deepEqual(await secretStore.read('gmail:s1'), { kind: 'gmail', token: 'secret-v1' });

  // Reconnect existing slot s1, then block atomic rename on app-connectors.json with a non-empty directory
  const reconnect = await manager.discover('gmail', '', { slot: 's1' });
  const bindingsFile = join(dir, 'app-connectors.json');
  await rm(bindingsFile, { force: true });
  await mkdir(bindingsFile, { recursive: true });
  await writeFile(join(bindingsFile, 'blocker'), 'x');

  await assert.rejects(
    manager.save('gmail', reconnect.ticket, ['gmail.get_profile'], { slot: 's1' }),
    { message: 'CONNECTOR_SAVE_FAILED' },
  );
  // Existing slot secret MUST be restored to secret-v1 instead of deleted
  assert.deepEqual(await secretStore.read('gmail:s1'), { kind: 'gmail', token: 'secret-v1' });

  // Fresh slot s2 failed save MUST still clean up its newly written secret
  const fresh = await manager.discover('gmail', '', { slot: 's2' });
  await assert.rejects(
    manager.save('gmail', fresh.ticket, ['gmail.get_profile'], { slot: 's2' }),
    { message: 'CONNECTOR_SAVE_FAILED' },
  );
  assert.equal(await secretStore.read('gmail:s2'), null);
});

test('Context7 pins endpoint, refuses redirects & unknown tools, validates bounds, and runs through AppConnectors', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'af-c7-grants-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sessions = new Map<string, StreamableHTTPServerTransport>();

  const base = await startHttpFixture(t, async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/redirect') {
      res.writeHead(302, { Location: '/mcp' }).end();
      return;
    }
    if (url.pathname !== '/mcp') {
      res.writeHead(404).end();
      return;
    }
    const sid = req.headers['mcp-session-id'];
    let transport = typeof sid === 'string' ? sessions.get(sid) : undefined;
    if (!sid && req.method === 'POST') {
      const server = new Server({ name: 'Context7', version: '4.9.9' }, { capabilities: { tools: {} } });
      server.setRequestHandler(ListToolsRequestSchema, () => ({
        tools: [
          { name: 'resolve-library-id', description: 'Resolve', inputSchema: { type: 'object' } },
          { name: 'query-docs', description: 'Query', inputSchema: { type: 'object' } },
          { name: 'unexpected-admin-tool', description: 'Must be filtered', inputSchema: { type: 'object' } },
        ],
      }));
      server.setRequestHandler(CallToolRequestSchema, ({ params }) => {
        if (params.name === 'resolve-library-id') {
          return { content: [{ type: 'text', text: `/expressjs/express (${String(params.arguments?.libraryName)})` }] };
        }
        if (params.name === 'query-docs') {
          return { content: [{ type: 'text', text: 'D'.repeat(40_000) }] }; // exceeds 32KB output cap -> truncated
        }
        return { isError: true, content: [{ type: 'text', text: 'denied' }] };
      });
      const session = new StreamableHTTPServerTransport({
        sessionIdGenerator: randomUUID,
        onsessioninitialized: key => { sessions.set(key, session); },
        onsessionclosed: key => { sessions.delete(key); },
      });
      await server.connect(session);
      transport = session;
    }
    if (transport) await transport.handleRequest(req, res);
    else res.writeHead(404).end();
  });

  t.after(async () => {
    await Promise.all([...sessions.values()].map(s => s.close().catch(() => undefined)));
  });

  // Refuses redirects and non-loopback overrides
  await assert.rejects(discoverContext7(undefined, { endpointOverride: `${base}/redirect` }), { message: 'CONTEXT7_REDIRECT_REFUSED' });
  await assert.rejects(discoverContext7(undefined, { endpointOverride: 'https://evil.example/mcp' }), { message: 'CONTEXT7_ENDPOINT_INVALID' });

  const discovered = await discoverContext7(undefined, { endpointOverride: `${base}/mcp` });
  assert.deepEqual(discovered.tools.map(x => [x.name, x.write]), [
    ['resolve-library-id', false],
    ['query-docs', false],
  ]);

  // Rejects unknown tool & invalid arguments before network
  await assert.rejects(
    callContext7(discovered.account, 'unexpected-admin-tool', {}, () => {}, undefined, { endpointOverride: `${base}/mcp` }),
    { message: 'CONTEXT7_TOOL_DENIED' },
  );
  await assert.rejects(
    callContext7(discovered.account, 'query-docs', { libraryId: 'bad id with spaces', query: 'routing' }, () => {}, undefined, { endpointOverride: `${base}/mcp` }),
    { message: 'CONTEXT7_INVALID_ARGUMENT' },
  );

  // Bounded output truncation on oversized doc text
  const docs = await callContext7(
    discovered.account,
    'query-docs',
    { libraryId: '/expressjs/express', query: 'routing' },
    () => {},
    undefined,
    { endpointOverride: `${base}/mcp` },
  ) as { content: Array<{ text: string }>; truncated: boolean };
  assert.equal(docs.truncated, true);
  assert.equal(docs.content[0]!.text.length, 32 * 1024);
});
