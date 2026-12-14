/**
 * The passkey vault keeps what Chromium's virtual authenticator needs to use a passkey again after
 * a restart, with the private key encrypted by safeStorage before it reaches disk.
 */
import { describe, it, afterEach } from 'node:test';
import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { SafeStorageLike } from '../../src/main/browser/local-credential-vault';
import { PasskeyVault, parseAuthenticatorCredential, type AuthenticatorCredential } from '../../src/main/browser/passkey-vault';

const PREFIX = 'ENC:fake-dpapi:';

class FakeSafeStorage implements SafeStorageLike {
  public available = true;
  public readonly undecryptable = new Set<string>();

  public async isAsyncEncryptionAvailable(): Promise<boolean> {
    return this.available;
  }

  public async encryptStringAsync(plainText: string): Promise<Buffer> {
    // Reversed so the plaintext never appears verbatim in the ciphertext.
    return Buffer.from(`${PREFIX}${[...plainText].reverse().join('')}`, 'utf8');
  }

  public async decryptStringAsync(encrypted: Buffer): Promise<{ result: string }> {
    const text = encrypted.toString('utf8');
    if (!text.startsWith(PREFIX)) throw new Error('bad ciphertext');
    const result = [...text.slice(PREFIX.length)].reverse().join('');
    if (this.undecryptable.has(result)) throw new Error('bad ciphertext');
    return { result };
  }
}

const b64 = (s: string): string => Buffer.from(s, 'utf8').toString('base64');
const PRIVATE_KEY = b64('-----pkcs8 private key bytes of passkey one-----');

function credential(overrides: Partial<AuthenticatorCredential> = {}): AuthenticatorCredential {
  return {
    credentialId: b64('credential-one'),
    isResidentCredential: true,
    rpId: 'shopify.com',
    privateKey: PRIVATE_KEY,
    userHandle: b64('user-handle-1'),
    signCount: 0,
    userName: 'owner@example.com',
    userDisplayName: 'Owner',
    ...overrides,
  };
}

const dirs: string[] = [];
function setup(now?: () => number): { filePath: string; safeStorage: FakeSafeStorage; open: () => PasskeyVault } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'afpasskey-'));
  dirs.push(dir);
  const filePath = path.join(dir, 'config', PasskeyVault.DEFAULT_FILENAME);
  const safeStorage = new FakeSafeStorage();
  return { filePath, safeStorage, open: () => new PasskeyVault({ safeStorage, filePath, ...(now ? { now } : {}) }) };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('PasskeyVault', () => {
  it('keeps the private key only as ciphertext and hands it back unchanged after a restart', async () => {
    const { filePath, open } = setup();
    const meta = await open().add(credential({ signCount: 3 }), 'https://accounts.shopify.com');
    assert.ok(meta);
    assert.strictEqual(meta.rpId, 'shopify.com');
    assert.ok(!('privateKey' in meta) && !('privateKeyEnc' in meta), 'metadata never carries key material');

    const onDisk = fs.readFileSync(filePath, 'utf8');
    assert.ok(!onDisk.includes(PRIVATE_KEY), 'no base64 private key on disk');
    assert.ok(!onDisk.includes('pkcs8 private key bytes'), 'no decoded private key on disk');
    assert.deepStrictEqual(fs.readdirSync(path.dirname(filePath)), [PasskeyVault.DEFAULT_FILENAME], 'no temp file left');

    const restarted = open();
    assert.deepStrictEqual(await restarted.authenticatorCredential(meta.id), {
      credentialId: b64('credential-one'),
      isResidentCredential: true,
      rpId: 'shopify.com',
      privateKey: PRIVATE_KEY,
      userHandle: b64('user-handle-1'),
      signCount: 3,
      userName: 'owner@example.com',
      userDisplayName: 'Owner',
    });
  });

  it('stores nothing while encryption is unavailable', async () => {
    const { filePath, safeStorage, open } = setup();
    safeStorage.available = false;
    const vault = open();
    assert.strictEqual(await vault.add(credential(), 'https://accounts.shopify.com'), null);
    assert.deepStrictEqual(vault.list(), []);
    assert.strictEqual(fs.existsSync(filePath), false);
  });

  it('replaces the passkey of the same account on the same site and keeps other accounts', async () => {
    const { open } = setup();
    const vault = open();
    await vault.add(credential(), 'https://accounts.shopify.com');
    await vault.add(credential({ credentialId: b64('credential-two'), userHandle: b64('user-handle-2'), userName: 'staff' }), 'https://accounts.shopify.com');
    await vault.add(credential({ credentialId: b64('credential-three') }), 'https://accounts.shopify.com');

    const ids = vault.list('shopify.com').map((p) => p.credentialId).sort();
    assert.deepStrictEqual(ids, [b64('credential-three'), b64('credential-two')].sort());
  });

  it('returns only the passkeys of the site the request names', async () => {
    const { open } = setup();
    const vault = open();
    await vault.add(credential(), 'https://accounts.shopify.com');
    await vault.add(credential({ credentialId: b64('other-site'), rpId: 'webauthn.io', userHandle: b64('u9') }), 'https://webauthn.io');

    const found = await vault.authenticatorCredentialsFor('Shopify.COM', [b64('credential-one'), b64('other-site')]);
    assert.deepStrictEqual(found.map((c) => c.credentialId), [b64('credential-one')]);
    assert.deepStrictEqual(await vault.authenticatorCredentialsFor('shopify.com', [b64('unknown')]), []);
  });

  it('records sign-ins without ever lowering the signature counter, across restarts', async () => {
    let clock = 1_000;
    const { open } = setup(() => clock);
    const vault = open();
    const first = await vault.add(credential({ signCount: 5 }), 'https://accounts.shopify.com');
    clock = 2_000;
    const second = await vault.add(credential({ credentialId: b64('credential-two'), userHandle: b64('u2') }), 'https://accounts.shopify.com');
    assert.ok(first && second);

    clock = 3_000;
    assert.strictEqual(vault.recordUse(b64('credential-one'), 4), true);
    assert.strictEqual(vault.recordUse(b64('unknown'), 9), false);

    const restarted = open();
    const listed = restarted.list('shopify.com');
    assert.deepStrictEqual(listed.map((p) => p.id), [first.id, second.id], 'most recently used first');
    assert.strictEqual(listed[0]?.signCount, 5, 'a lower counter is ignored');
    assert.strictEqual(listed[0]?.lastUsedAt, 3_000);

    restarted.recordUse(b64('credential-one'), 6);
    assert.strictEqual((await open().authenticatorCredential(first.id))?.signCount, 6);
  });

  it('answers null for a passkey it cannot decrypt instead of failing the request', async () => {
    const { safeStorage, open } = setup();
    const vault = open();
    const meta = await vault.add(credential(), 'https://accounts.shopify.com');
    assert.ok(meta);
    safeStorage.undecryptable.add(PRIVATE_KEY);
    assert.strictEqual(await vault.authenticatorCredential(meta.id), null);
    assert.deepStrictEqual(await vault.authenticatorCredentialsFor('shopify.com', [meta.credentialId]), []);
  });

  it('sets a corrupt store aside instead of overwriting it', async () => {
    const { filePath, open } = setup();
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, '{"version":1,"entries":[', 'utf8');
    const vault = open();
    assert.deepStrictEqual(vault.list(), []);
    const quarantined = fs.readdirSync(path.dirname(filePath)).filter((f) => f.includes('.corrupt-'));
    assert.strictEqual(quarantined.length, 1);
    assert.strictEqual(fs.readFileSync(path.join(path.dirname(filePath), quarantined[0]!), 'utf8'), '{"version":1,"entries":[');
  });

  it('sets aside a store in a format it does not know, and keeps the readable passkeys of a damaged one', async () => {
    const setAside = (dir: string): string[] =>
      fs
        .readdirSync(dir)
        .filter((f) => f.includes('.corrupt-'))
        .map((f) => fs.readFileSync(path.join(dir, f), 'utf8'));

    const newer = setup();
    const newerDir = path.dirname(newer.filePath);
    fs.mkdirSync(newerDir, { recursive: true });
    const future = JSON.stringify({ version: 2, passkeys: [{ id: 'for-a-newer-build' }] });
    fs.writeFileSync(newer.filePath, future, 'utf8');
    const vault = newer.open();
    assert.deepStrictEqual(vault.list(), []);
    assert.ok(await vault.add(credential(), 'https://accounts.shopify.com'));
    assert.deepStrictEqual(setAside(newerDir), [future], 'the newer store survives the next write');

    const damaged = setup();
    const good = await damaged.open().add(credential(), 'https://accounts.shopify.com');
    assert.ok(good);
    const store = JSON.parse(fs.readFileSync(damaged.filePath, 'utf8')) as { entries: unknown[] };
    store.entries.push({ id: 'broken', rpId: 'shopify.com' });
    const original = JSON.stringify(store);
    fs.writeFileSync(damaged.filePath, original, 'utf8');
    assert.deepStrictEqual(
      damaged
        .open()
        .list()
        .map((p) => p.id),
      [good.id]
    );
    assert.deepStrictEqual(setAside(path.dirname(damaged.filePath)), [original]);
    const rewritten = JSON.parse(fs.readFileSync(damaged.filePath, 'utf8')) as { entries: unknown[] };
    assert.strictEqual(rewritten.entries.length, 1);
  });

  it('never overwrites a store it can neither read nor move aside, and stores nothing meanwhile', async () => {
    const { filePath, open } = setup(() => 1_000);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const future = JSON.stringify({ version: 2, passkeys: [{ id: 'for-a-newer-build' }] });
    fs.writeFileSync(filePath, future, 'utf8');
    // A directory where the backup would go makes the move aside fail.
    fs.mkdirSync(path.join(`${filePath}.corrupt-1000`, 'occupied'), { recursive: true });
    const vault = open();
    assert.strictEqual(vault.isFrozen(), true);
    assert.strictEqual(await vault.canStore(), false);
    assert.strictEqual(await vault.add(credential(), 'https://accounts.shopify.com'), null);
    assert.deepStrictEqual(vault.list(), []);
    assert.strictEqual(fs.readFileSync(filePath, 'utf8'), future);
  });

  it('deletes one passkey or all of them, persistently', async () => {
    const { open } = setup();
    const vault = open();
    const one = await vault.add(credential(), 'https://accounts.shopify.com');
    await vault.add(credential({ credentialId: b64('credential-two'), userHandle: b64('u2') }), 'https://accounts.shopify.com');
    assert.ok(one);
    assert.strictEqual(vault.remove(one.id), true);
    assert.strictEqual(vault.remove(one.id), false);
    assert.strictEqual(await open().authenticatorCredential(one.id), null);
    assert.strictEqual(open().clear(), 1);
    assert.deepStrictEqual(open().list(), []);
  });
});

describe('parseAuthenticatorCredential', () => {
  it('accepts a CDP credential and rejects one without usable key material', () => {
    const parsed = parseAuthenticatorCredential({
      credentialId: b64('id'),
      isResidentCredential: true,
      rpId: 'webauthn.io',
      privateKey: PRIVATE_KEY,
      userHandle: b64('uh'),
      signCount: 1,
      largeBlob: 'ignored',
    });
    assert.deepStrictEqual(parsed, {
      credentialId: b64('id'),
      isResidentCredential: true,
      rpId: 'webauthn.io',
      privateKey: PRIVATE_KEY,
      userHandle: b64('uh'),
      signCount: 1,
    });
    assert.strictEqual(parseAuthenticatorCredential({ credentialId: b64('id'), privateKey: 'not base64!' }), null);
    assert.strictEqual(parseAuthenticatorCredential({ credentialId: '', privateKey: PRIVATE_KEY }), null);
    assert.strictEqual(parseAuthenticatorCredential(null), null);
  });
});
