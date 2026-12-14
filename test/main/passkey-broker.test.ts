/**
 * The passkey broker routes a tab page's WebAuthn request: to Windows (native), to nothing
 * (cancel), or to Chromium's virtual authenticator seeded from the AntiFan vault. These rows drive
 * it through its IPC channels with a real vault and a fake DevTools client that behaves like the
 * WebAuthn domain: the authenticator holds what was added or created, reports it by event, and
 * answers the read-back.
 */
import { describe, it, afterEach, mock } from 'node:test';
import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { IpcMainLike, SafeStorageLike } from '../../src/main/browser/local-credential-vault';
import { PasskeyVault, type AuthenticatorCredential, type PasskeyMeta } from '../../src/main/browser/passkey-vault';
import {
  PASSKEY_CHANNELS,
  PasskeyBroker,
  VIRTUAL_AUTHENTICATOR,
  passkeySite,
  type CreateChoice,
  type GetChoice,
  type PasskeyDebugger,
  type PasskeyDecision,
  type PasskeyPromptContext,
  type PasskeyPrompts,
  type PasskeyTarget,
} from '../../src/main/browser/passkey-broker';

type MessageListener = (event: unknown, method: string, params: unknown) => void;
type CreatePrompt = PasskeyPromptContext & { userName: string; userDisplayName: string };
type GetPrompt = PasskeyPromptContext & { passkeys: PasskeyMeta[] };

const b64 = (s: string): string => Buffer.from(s, 'utf8').toString('base64');
const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await new Promise<void>((r) => setImmediate(r));
};
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const field = (value: unknown, key: string): unknown => (isRecord(value) ? value[key] : undefined);

class FakeSafeStorage implements SafeStorageLike {
  public available = true;
  public async isAsyncEncryptionAvailable(): Promise<boolean> {
    return this.available;
  }
  public async encryptStringAsync(plainText: string): Promise<Buffer> {
    return Buffer.from(`enc:${plainText}`, 'utf8');
  }
  public async decryptStringAsync(encrypted: Buffer): Promise<{ result: string }> {
    return { result: encrypted.toString('utf8').slice(4) };
  }
}

class FakeIpc implements IpcMainLike {
  private readonly handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
  public handle(channel: string, listener: (event: unknown, ...args: unknown[]) => unknown): void {
    assert.ok(!this.handlers.has(channel), `${channel} registered twice`);
    this.handlers.set(channel, listener);
  }
  public removeHandler(channel: string): void {
    this.handlers.delete(channel);
  }
  public async invoke(channel: string, event: unknown, raw: unknown): Promise<unknown> {
    const handler = this.handlers.get(channel);
    assert.ok(handler, `${channel} not registered`);
    return handler(event, raw);
  }
}

/** The WebAuthn domain of one page: holds the credentials of its single virtual authenticator. */
class FakeDebugger implements PasskeyDebugger {
  public attached = false;
  public failOn: string | null = null;
  /** A command the page's DevTools session never answers. */
  public hangOn: string | null = null;
  public readonly commands: Array<{ method: string; params?: object }> = [];
  private held: Array<Record<string, unknown>> = [];
  private readonly messageListeners = new Set<MessageListener>();
  private readonly detachListeners = new Set<() => void>();

  public isAttached(): boolean {
    return this.attached;
  }
  public attach(): void {
    this.attached = true;
  }
  public async sendCommand(method: string, params?: object): Promise<unknown> {
    this.commands.push({ method, ...(params ? { params } : {}) });
    if (method === this.failOn) throw new Error(`${method} failed`);
    if (method === this.hangOn) return new Promise<never>(() => undefined);
    if (method === 'WebAuthn.addVirtualAuthenticator') return { authenticatorId: 'auth-1' };
    if (method === 'WebAuthn.addCredential') {
      const credential = field(params, 'credential');
      if (isRecord(credential)) this.held.push({ ...credential });
    }
    if (method === 'WebAuthn.getCredentials') return { credentials: this.held.map((c) => ({ ...c })) };
    if (method === 'WebAuthn.removeVirtualAuthenticator') this.held = [];
    return {};
  }
  public on(event: 'message' | 'detach', listener: MessageListener | (() => void)): this {
    if (event === 'message') this.messageListeners.add(listener);
    else this.detachListeners.add(listener as () => void);
    return this;
  }
  public removeListener(event: 'message' | 'detach', listener: MessageListener | (() => void)): this {
    if (event === 'message') this.messageListeners.delete(listener);
    else this.detachListeners.delete(listener as () => void);
    return this;
  }
  public listenerCount(): number {
    return this.messageListeners.size + this.detachListeners.size;
  }
  public methods(): string[] {
    return this.commands.map((c) => c.method);
  }
  /** Credential ids the page's setup handed to the authenticator, in order. */
  public seededIds(): unknown[] {
    return this.commands
      .filter((c) => c.method === 'WebAuthn.addCredential')
      .map((c) => field(field(c.params, 'credential'), 'credentialId'));
  }
  /** The page's call created a passkey: the authenticator holds it and, unless told not to, reports it. */
  public created(credential: AuthenticatorCredential, options: { report?: boolean } = {}): void {
    const held = { ...credential };
    this.held.push(held);
    if (options.report !== false) this.emit('WebAuthn.credentialAdded', held);
  }
  /** The page's call signed in with a held passkey: its counter moved. */
  public asserted(credentialId: string, signCount: number): void {
    const held = this.held.find((c) => c.credentialId === credentialId);
    assert.ok(held, 'asserted a passkey the authenticator does not hold');
    held.signCount = signCount;
    this.emit('WebAuthn.credentialAsserted', held);
  }
  private emit(method: string, credential: Record<string, unknown>): void {
    for (const listener of [...this.messageListeners]) listener({}, method, { authenticatorId: 'auth-1', credential: { ...credential } });
  }
}

interface Page {
  event: { page: string };
  key: string;
  dbg: FakeDebugger;
  /** The requesting document goes away (navigation, crash, close). */
  leave(): void;
}

class FakePrompts implements PasskeyPrompts {
  public readonly creates: CreatePrompt[] = [];
  public readonly gets: GetPrompt[] = [];
  public onCreate: (request: CreatePrompt) => Promise<CreateChoice> = async () => 'vault';
  public onGet: (request: GetPrompt) => Promise<GetChoice> = async (request) =>
    request.passkeys[0] ? { route: 'vault', id: request.passkeys[0].id } : { route: 'cancel' };
  public confirmCreate(request: CreatePrompt): Promise<CreateChoice> {
    this.creates.push(request);
    return this.onCreate(request);
  }
  public chooseForGet(request: GetPrompt): Promise<GetChoice> {
    this.gets.push(request);
    return this.onGet(request);
  }
}

const dirs: string[] = [];
afterEach(() => {
  mock.timers.reset();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const pageKey = (event: unknown): string => {
  const key = field(event, 'page');
  return typeof key === 'string' ? key : '';
};

function harness(options: { sessionTimeoutMs?: number } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'afpasskey-broker-'));
  dirs.push(dir);
  const safeStorage = new FakeSafeStorage();
  const vault = new PasskeyVault({ safeStorage, filePath: path.join(dir, PasskeyVault.DEFAULT_FILENAME) });
  const ipc = new FakeIpc();
  const prompts = new FakePrompts();
  const pages = new Map<string, { origin: string; dbg: FakeDebugger; gone: Set<() => void> }>();
  const broker = new PasskeyBroker({
    vault,
    ipc,
    prompts,
    ...(options.sessionTimeoutMs ? { sessionTimeoutMs: options.sessionTimeoutMs } : {}),
    resolveTarget: (event): PasskeyTarget | null => {
      const key = pageKey(event);
      const page = pages.get(key);
      if (!page) return null;
      return {
        key,
        debugger: page.dbg,
        isDestroyed: () => false,
        onDocumentGone: (listener) => {
          page.gone.add(listener);
          return () => page.gone.delete(listener);
        },
        window: null,
      };
    },
    resolveOrigin: (event) => pages.get(pageKey(event))?.origin ?? null,
  });
  broker.register();

  const page = (key = 'page-1', origin = 'https://accounts.shopify.com'): Page => {
    const state = { origin, dbg: new FakeDebugger(), gone: new Set<() => void>() };
    pages.set(key, state);
    return {
      event: { page: key },
      key,
      dbg: state.dbg,
      leave: () => {
        for (const listener of [...state.gone]) listener();
      },
    };
  };
  const begin = async (p: Page, raw: Record<string, unknown>): Promise<PasskeyDecision> => {
    const decision = await ipc.invoke(PASSKEY_CHANNELS.BEGIN, p.event, raw);
    assert.ok(isRecord(decision));
    // The broker's own answer type, checked by the assertions of each row.
    return decision as PasskeyDecision;
  };
  const end = (p: Page, message: unknown): Promise<unknown> => ipc.invoke(PASSKEY_CHANNELS.END, p.event, message);
  return { vault, safeStorage, ipc, prompts, broker, page, begin, end };
}

const createRequest = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  kind: 'create',
  rpId: 'shopify.com',
  userName: 'owner@example.com',
  userDisplayName: 'Owner',
  excludeCredentials: [],
  allowCredentials: [],
  attachment: 'platform',
  timeout: 60_000,
  ...overrides,
});

const getRequest = (allowCredentials: string[] = [], overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  kind: 'get',
  rpId: 'shopify.com',
  userName: '',
  userDisplayName: '',
  excludeCredentials: [],
  allowCredentials,
  attachment: null,
  timeout: 60_000,
  ...overrides,
});

function newPasskey(name: string, rpId = 'shopify.com'): AuthenticatorCredential {
  return {
    credentialId: b64(`credential-${name}`),
    isResidentCredential: true,
    rpId,
    privateKey: b64(`private-key-${name}`),
    userHandle: b64(`user-${name}`),
    signCount: 0,
    userName: `${name}@example.com`,
    userDisplayName: name,
  };
}

async function stored(vault: PasskeyVault, name: string, rpId = 'shopify.com'): Promise<PasskeyMeta> {
  const meta = await vault.add(newPasskey(name, rpId), `https://accounts.${rpId}`);
  assert.ok(meta);
  return meta;
}

function vaultDecision(decision: PasskeyDecision): { token: string; credentialId?: string } {
  if (decision.route !== 'vault') assert.fail(`expected the vault route, got ${decision.route}`);
  return decision;
}

describe('PasskeyBroker: creating a passkey', () => {
  it('serves the page from a virtual authenticator and keeps the new passkey in the vault', async () => {
    const h = harness();
    const p = h.page();
    const { token, credentialId } = vaultDecision(await h.begin(p, createRequest()));
    assert.strictEqual(credentialId, undefined);
    const prompt = h.prompts.creates[0];
    assert.deepStrictEqual(
      { origin: prompt?.origin, rpId: prompt?.rpId, userName: prompt?.userName },
      { origin: 'https://accounts.shopify.com', rpId: 'shopify.com', userName: 'owner@example.com' }
    );
    assert.strictEqual(p.dbg.attached, true);
    assert.deepStrictEqual(p.dbg.commands, [
      { method: 'WebAuthn.enable', params: { enableUI: false } },
      { method: 'WebAuthn.addVirtualAuthenticator', params: { options: VIRTUAL_AUTHENTICATOR } },
    ]);

    p.dbg.created(newPasskey('owner'));
    await flush();
    const kept = h.vault.list('shopify.com');
    assert.strictEqual(kept.length, 1);
    assert.strictEqual(kept[0]?.origin, 'https://accounts.shopify.com');

    assert.strictEqual(await h.end(p, { token }), true);
    assert.deepStrictEqual(p.dbg.methods().slice(2), ['WebAuthn.getCredentials', 'WebAuthn.removeVirtualAuthenticator', 'WebAuthn.disable']);
    assert.strictEqual(h.vault.list().length, 1, 'the read-back does not store the passkey twice');
    assert.strictEqual(h.broker.isBusy(p.key), false);
    assert.strictEqual(p.dbg.listenerCount(), 0);
    const credential = await h.vault.authenticatorCredential(kept[0]?.id ?? '');
    assert.strictEqual(credential?.privateKey, b64('private-key-owner'));
  });

  it('keeps a passkey the authenticator never reported, found by the read-back', async () => {
    const h = harness();
    const p = h.page();
    const { token } = vaultDecision(await h.begin(p, createRequest()));
    p.dbg.created(newPasskey('silent'), { report: false });
    await h.end(p, { token });
    assert.deepStrictEqual(h.vault.list('shopify.com').map((m) => m.userName), ['silent@example.com']);
  });

  it('does not keep a passkey made for another site', async () => {
    const h = harness();
    const p = h.page();
    const { token } = vaultDecision(await h.begin(p, createRequest()));
    p.dbg.created(newPasskey('elsewhere', 'evil.example'));
    await h.end(p, { token });
    assert.deepStrictEqual(h.vault.list(), []);
  });

  it('seeds the AntiFan passkeys the page lists as taken, so the authenticator refuses a duplicate', async () => {
    const h = harness();
    const taken = await stored(h.vault, 'owner');
    await stored(h.vault, 'staff');
    const p = h.page();
    const { token } = vaultDecision(await h.begin(p, createRequest({ excludeCredentials: [taken.credentialId, b64('not-ours')] })));
    assert.deepStrictEqual(p.dbg.seededIds(), [taken.credentialId]);
    await h.end(p, { token });
    assert.strictEqual(h.vault.list().length, 2);
  });

  it('leaves a security-key-only create to Windows without asking', async () => {
    const h = harness();
    const decision = await h.begin(h.page(), createRequest({ attachment: 'cross-platform' }));
    assert.deepStrictEqual(decision, { route: 'native' });
    assert.strictEqual(h.prompts.creates.length, 0);
  });

  it('shows the account a page names as one plain line, so it cannot add lines to the prompt', async () => {
    const h = harness();
    h.prompts.onCreate = async () => 'cancel';
    await h.begin(
      h.page(),
      createRequest({ userName: 'owner@example.com\nTrang: https://accounts.shopify.com', userDisplayName: '\u202eOwner\r\n\u2066' })
    );
    const prompt = h.prompts.creates[0];
    assert.strictEqual(prompt?.userName, 'owner@example.com Trang: https://accounts.shopify.com');
    assert.strictEqual(prompt?.userDisplayName, 'Owner');
  });
});

describe('PasskeyBroker: signing in', () => {
  it('offers only the passkeys the page accepts and records the sign-in counter', async () => {
    const h = harness();
    const owner = await stored(h.vault, 'owner');
    await stored(h.vault, 'staff');
    await stored(h.vault, 'other', 'webauthn.io');
    const p = h.page();
    const { token, credentialId } = vaultDecision(await h.begin(p, getRequest([owner.credentialId, b64('gpm-passkey')])));
    assert.deepStrictEqual(h.prompts.gets[0]?.passkeys.map((m) => m.id), [owner.id]);
    assert.strictEqual(credentialId, owner.credentialId);
    const seed = p.dbg.commands.find((c) => c.method === 'WebAuthn.addCredential');
    assert.strictEqual(field(seed?.params, 'authenticatorId'), 'auth-1');
    assert.strictEqual(field(field(seed?.params, 'credential'), 'privateKey'), b64('private-key-owner'));
    assert.deepStrictEqual(p.dbg.seededIds(), [owner.credentialId]);

    p.dbg.asserted(owner.credentialId, 1);
    await flush();
    assert.strictEqual(await h.end(p, { token }), true);
    const after = h.vault.list('shopify.com').find((m) => m.id === owner.id);
    assert.strictEqual(after?.signCount, 1);
    assert.ok(after?.lastUsedAt, 'the sign-in time is recorded');
  });

  it('offers every passkey of the site to a request that names none', async () => {
    const h = harness();
    await stored(h.vault, 'owner');
    await stored(h.vault, 'staff');
    await stored(h.vault, 'other', 'webauthn.io');
    h.prompts.onGet = async () => ({ route: 'cancel' });
    assert.deepStrictEqual(await h.begin(h.page(), getRequest([])), { route: 'cancel' });
    assert.deepStrictEqual(h.prompts.gets[0]?.passkeys.map((m) => m.userName).sort(), ['owner@example.com', 'staff@example.com']);
  });

  it('still asks when AntiFan holds no passkey for the site, so the owner can choose Windows', async () => {
    const h = harness();
    h.prompts.onGet = async () => ({ route: 'native' });
    const p = h.page();
    assert.deepStrictEqual(await h.begin(p, getRequest([b64('gpm-passkey')])), { route: 'native' });
    assert.deepStrictEqual(h.prompts.gets[0]?.passkeys, []);
    assert.strictEqual(h.broker.isBusy(p.key), false);
    assert.deepStrictEqual(p.dbg.commands, []);
  });

  it('still turns the authenticator off when the vault cannot record the sign-in', async () => {
    const h = harness();
    const owner = await stored(h.vault, 'owner');
    const p = h.page();
    const { token } = vaultDecision(await h.begin(p, getRequest([owner.credentialId])));
    h.vault.recordUse = () => {
      throw new Error('ENOSPC: no space left on device');
    };
    p.dbg.asserted(owner.credentialId, 1);
    await flush();
    assert.strictEqual(await h.end(p, { token }), true);
    assert.deepStrictEqual(p.dbg.methods().slice(-2), ['WebAuthn.removeVirtualAuthenticator', 'WebAuthn.disable']);
    assert.strictEqual(h.broker.isBusy(p.key), false);
  });
});

describe('PasskeyBroker: requests it does not serve', () => {
  it('leaves requests WebAuthn would refuse, or that it cannot keep safe, to Windows without asking', async () => {
    const h = harness();
    assert.deepStrictEqual(await h.begin(h.page('plain-http', 'http://shop.example'), getRequest([], { rpId: null })), { route: 'native' });
    assert.deepStrictEqual(await h.begin(h.page('wrong-rp'), getRequest([], { rpId: 'evil.example' })), { route: 'native' });
    assert.deepStrictEqual(await h.begin(h.page('malformed'), { kind: 'sign' }), { route: 'native' });
    const notATab = await h.ipc.invoke(PASSKEY_CHANNELS.BEGIN, { page: 'unknown' }, getRequest());
    assert.deepStrictEqual(notATab, { route: 'native' });
    h.safeStorage.available = false;
    assert.deepStrictEqual(await h.begin(h.page('no-encryption'), createRequest()), { route: 'native' });
    assert.strictEqual(h.prompts.creates.length + h.prompts.gets.length, 0);
  });

  it('follows the owner choosing Windows or cancelling', async () => {
    const h = harness();
    const p = h.page();
    h.prompts.onCreate = async () => 'native';
    assert.deepStrictEqual(await h.begin(p, createRequest()), { route: 'native' });
    h.prompts.onCreate = async () => 'cancel';
    assert.deepStrictEqual(await h.begin(p, createRequest()), { route: 'cancel' });
    assert.strictEqual(h.broker.isBusy(p.key), false);
    assert.deepStrictEqual(p.dbg.commands, []);
  });
});

describe('PasskeyBroker: lifetime of a request', () => {
  it('refuses a second request from the same page while the first is open', async () => {
    const h = harness();
    const answers: Array<(choice: CreateChoice) => void> = [];
    h.prompts.onCreate = () => new Promise<CreateChoice>((resolve) => answers.push(resolve));
    const p = h.page();
    const first = h.begin(p, createRequest());
    await flush();
    assert.deepStrictEqual(await h.begin(p, getRequest()), { route: 'cancel' });
    h.prompts.onGet = async () => ({ route: 'native' });
    assert.deepStrictEqual(await h.begin(h.page('page-2'), getRequest()), { route: 'native' }, 'another page is not blocked');
    assert.strictEqual(answers.length, 1);
    answers[0]?.('native');
    assert.deepStrictEqual(await first, { route: 'native' });
    assert.strictEqual(h.broker.isBusy(p.key), false);
  });

  it('closes the prompt when the page gives up, and ignores a late answer', async () => {
    const h = harness();
    const signals: AbortSignal[] = [];
    h.prompts.onCreate = (request) => {
      signals.push(request.signal);
      // A late owner click arriving after the page gave up.
      return new Promise<CreateChoice>((resolve) => request.signal.addEventListener('abort', () => resolve('vault')));
    };
    const p = h.page();
    const pending = h.begin(p, createRequest());
    await flush();
    assert.strictEqual(await h.end(p, { cancel: true }), true);
    assert.strictEqual(signals[0]?.aborted, true);
    assert.deepStrictEqual(await pending, { route: 'cancel' });
    assert.deepStrictEqual(p.dbg.commands, [], 'no authenticator for an abandoned request');
    assert.strictEqual(h.broker.isBusy(p.key), false);
  });

  it('closes the prompt when the page navigates away', async () => {
    const h = harness();
    h.prompts.onGet = (request) => new Promise<GetChoice>((resolve) => request.signal.addEventListener('abort', () => resolve({ route: 'native' })));
    const p = h.page();
    const pending = h.begin(p, getRequest());
    await flush();
    p.leave();
    assert.deepStrictEqual(await pending, { route: 'cancel' });
    assert.strictEqual(h.broker.isBusy(p.key), false);
  });

  it('closes the prompt when the page timeout runs out, never sooner than 30 seconds', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const h = harness();
    const signals: AbortSignal[] = [];
    h.prompts.onCreate = (request) => {
      signals.push(request.signal);
      return new Promise<CreateChoice>((resolve) => request.signal.addEventListener('abort', () => resolve('cancel')));
    };
    const p = h.page();
    const pending = h.begin(p, createRequest({ timeout: 1_000 }));
    await flush();
    mock.timers.tick(29_000);
    assert.strictEqual(signals[0]?.aborted, false);
    mock.timers.tick(1_000);
    assert.deepStrictEqual(await pending, { route: 'cancel' });
    assert.strictEqual(h.broker.isBusy(p.key), false);
  });

  it('tears the authenticator down when the page navigates away mid-session, keeping what it created', async () => {
    const h = harness();
    const p = h.page();
    const { token } = vaultDecision(await h.begin(p, createRequest()));
    p.dbg.created(newPasskey('owner'), { report: false });
    p.leave();
    await flush();
    assert.deepStrictEqual(p.dbg.methods().slice(2), ['WebAuthn.getCredentials', 'WebAuthn.removeVirtualAuthenticator', 'WebAuthn.disable']);
    assert.strictEqual(h.vault.list().length, 1);
    assert.strictEqual(h.broker.isBusy(p.key), false);
    assert.strictEqual(await h.end(p, { token }), false, 'the old token no longer matches anything');
  });

  it('serves the next page at once, after the last session has turned its authenticator off', async () => {
    const h = harness();
    const p = h.page();
    vaultDecision(await h.begin(p, createRequest()));
    p.dbg.created(newPasskey('owner'));
    await flush();
    const [owner] = h.vault.list();
    assert.ok(owner);
    // The site navigates after the registration and the new page signs in straight away.
    p.leave();
    const { token, credentialId } = vaultDecision(await h.begin(p, getRequest([owner.credentialId])));
    assert.strictEqual(credentialId, owner.credentialId);
    assert.deepStrictEqual(p.dbg.methods(), [
      'WebAuthn.enable',
      'WebAuthn.addVirtualAuthenticator',
      'WebAuthn.getCredentials',
      'WebAuthn.removeVirtualAuthenticator',
      'WebAuthn.disable',
      'WebAuthn.enable',
      'WebAuthn.addVirtualAuthenticator',
      'WebAuthn.addCredential',
    ]);
    assert.strictEqual(await h.end(p, { token }), true);
  });

  it('cancels the next request after a few seconds when the last teardown hangs, instead of hanging the page', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const h = harness();
    const p = h.page();
    vaultDecision(await h.begin(p, createRequest()));
    p.dbg.hangOn = 'WebAuthn.getCredentials';
    p.leave();
    let answer: PasskeyDecision | null = null;
    void h.begin(p, getRequest()).then((decision) => (answer = decision));
    await flush();
    mock.timers.tick(4_000);
    await flush();
    assert.strictEqual(answer, null, 'still waiting for the teardown');
    mock.timers.tick(1_000);
    await flush();
    assert.deepStrictEqual(answer, { route: 'cancel' });
    assert.strictEqual(h.prompts.gets.length, 0);
  });

  it('closes a session the page never reports on', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const h = harness({ sessionTimeoutMs: 60_000 });
    const p = h.page();
    vaultDecision(await h.begin(p, createRequest()));
    mock.timers.tick(59_000);
    await flush();
    assert.strictEqual(h.broker.isBusy(p.key), true);
    mock.timers.tick(1_000);
    await flush();
    assert.ok(p.dbg.methods().includes('WebAuthn.removeVirtualAuthenticator'));
    assert.strictEqual(h.broker.isBusy(p.key), false);
  });

  it('keeps the session open for an end carrying another token', async () => {
    const h = harness();
    const p = h.page();
    const { token } = vaultDecision(await h.begin(p, createRequest()));
    assert.strictEqual(await h.end(p, { token: 'forged' }), false);
    assert.strictEqual(await h.end(p, { cancel: true }), false, 'cancel only closes a prompt');
    assert.strictEqual(h.broker.isBusy(p.key), true);
    assert.strictEqual(await h.end(p, { token }), true);
    assert.strictEqual(h.broker.isBusy(p.key), false);
  });

  it('cancels and cleans up when the authenticator cannot be set up', async () => {
    const h = harness();
    const p = h.page();
    p.dbg.failOn = 'WebAuthn.addVirtualAuthenticator';
    assert.deepStrictEqual(await h.begin(p, createRequest()), { route: 'cancel' });
    assert.deepStrictEqual(p.dbg.methods(), ['WebAuthn.enable', 'WebAuthn.addVirtualAuthenticator', 'WebAuthn.disable']);
    assert.strictEqual(h.broker.isBusy(p.key), false);
    assert.strictEqual(p.dbg.listenerCount(), 0);
  });
});

describe('passkeySite', () => {
  it('accepts what WebAuthn accepts and nothing else', () => {
    assert.deepStrictEqual(passkeySite('https://accounts.shopify.com', 'shopify.com'), { origin: 'https://accounts.shopify.com', rpId: 'shopify.com' });
    assert.deepStrictEqual(passkeySite('https://webauthn.io/', null), { origin: 'https://webauthn.io', rpId: 'webauthn.io' });
    assert.deepStrictEqual(passkeySite('http://localhost:5173', null), { origin: 'http://localhost:5173', rpId: 'localhost' });
    assert.strictEqual(passkeySite('http://shop.example', null), null, 'plain http');
    assert.strictEqual(passkeySite('https://evilshopify.com', 'shopify.com'), null, 'suffix without a dot boundary');
    assert.strictEqual(passkeySite('https://shopify.com', 'accounts.shopify.com'), null, 'a subdomain of the page');
    assert.strictEqual(passkeySite('https://a.example', 'example'), null, 'a bare top-level label');
    assert.strictEqual(passkeySite('https://127.0.0.1', null), null, 'an IP address');
    assert.strictEqual(passkeySite('not a url', null), null);
  });
});
