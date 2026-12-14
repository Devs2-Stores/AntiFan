/**
 * The tab preload wraps `navigator.credentials.create/get` in the page world so main can route a
 * passkey request to the AntiFan vault. The compiled preload runs unmodified in a JSDOM window
 * whose `electron` is a recorder. `executeInMainWorld` is emulated by evaluating the function's
 * source text inside the window, as Electron does, which also proves the function needs nothing
 * from the preload's own scope. JSDOM has no WebAuthn, so the native methods are fakes that record
 * each call and let the row settle it.
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vm from 'node:vm';
// @ts-ignore jsdom ships no type declarations (same as tab-preload-mutation-report.test.ts)
import { JSDOM } from 'jsdom';

const PRELOAD = path.join(__dirname, '..', '..', 'src', 'preload', 'tab-preload.js');

interface NativeCall {
  kind: 'get' | 'create';
  options: any;
  resolve(value: unknown): void;
  reject(reason: unknown): void;
}

let dom: { window: any; getInternalVMContext(): vm.Context };
let globalsBefore: Set<string>;
let nativeCalls: NativeCall[];
let beginRequests: unknown[];
let endMessages: unknown[];
let answerBegin: (request: unknown) => Promise<unknown>;

const b64 = (s: string): string => Buffer.from(s, 'utf8').toString('base64');
/** Page-realm values as plain test-realm data, so deepStrictEqual compares content only. */
const plain = (value: unknown): any => JSON.parse(JSON.stringify(value));
const pageEval = (code: string): any => vm.runInContext(code, dom.getInternalVMContext());
const pageBytes = (s: string): any => pageEval(`new Uint8Array(${JSON.stringify([...Buffer.from(s, 'utf8')])})`);
const container = (): any => new dom.window.CredentialsContainer();

/** Run every promise chain a row starts (IPC answers, the wrapper, the native fakes) to rest. */
async function settle(): Promise<void> {
  for (let round = 0; round < 20; round += 1) await new Promise<void>((r) => queueMicrotask(r));
}

function installPageFakes(window: any): void {
  const call = (kind: 'get' | 'create', options: unknown): Promise<unknown> =>
    new Promise((resolve, reject) => {
      nativeCalls.push({ kind, options, resolve, reject });
    });
  window.CredentialsContainer = class CredentialsContainer {
    get(options: unknown): Promise<unknown> {
      return call('get', options);
    }
    create(options: unknown): Promise<unknown> {
      return call('create', options);
    }
  };
  window.PublicKeyCredential = {
    isUserVerifyingPlatformAuthenticatorAvailable: (): Promise<boolean> => Promise.resolve(false),
    getClientCapabilities: (): Promise<Record<string, boolean>> =>
      Promise.resolve({ conditionalGet: true, userVerifyingPlatformAuthenticator: false }),
  };
}

function load(url: string): void {
  dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', { url, runScripts: 'outside-only' });
  // The preload's other sections schedule debounced work these rows do not exercise.
  dom.window.setTimeout = () => 0;
  dom.window.clearTimeout = () => undefined;
  installPageFakes(dom.window);
  globalsBefore = new Set(Object.getOwnPropertyNames(dom.window));
  const electron = {
    ipcRenderer: {
      send: () => undefined,
      on: () => undefined,
      invoke: async (channel: string, payload: unknown) => {
        if (channel === 'antifan:passkey:begin') {
          beginRequests.push(payload);
          return answerBegin(payload);
        }
        if (channel === 'antifan:passkey:end') {
          endMessages.push(payload);
          return true;
        }
        return undefined;
      },
    },
    contextBridge: {
      executeInMainWorld: ({ func, args }: { func: (...a: unknown[]) => unknown; args: unknown[] }) =>
        vm.runInContext(`(${func.toString()})`, dom.getInternalVMContext())(...args),
    },
  };
  const wrapped = vm.runInContext(`(function (require, exports, module) {\n${fs.readFileSync(PRELOAD, 'utf8')}\n})`, dom.getInternalVMContext());
  const mod = { exports: {} };
  wrapped((name: string) => {
    if (name === 'electron') return electron;
    throw new Error(`unexpected require: ${name}`);
  }, mod.exports, mod);
}

function signInOptions(extra: Record<string, unknown> = {}): any {
  return {
    publicKey: { challenge: pageBytes('challenge'), rpId: 'shop.example', allowCredentials: [], timeout: 60_000, userVerification: 'required', ...extra },
  };
}

beforeEach(() => {
  nativeCalls = [];
  beginRequests = [];
  endMessages = [];
  answerBegin = async () => ({ route: 'native' });
  load('https://shop.example/');
});

afterEach(() => {
  dom.window.close();
});

describe('tab preload passkey shim', () => {
  it('adds no page global, and the wrapped methods still read as native code to the page', () => {
    const added = Object.getOwnPropertyNames(dom.window).filter((name) => !globalsBefore.has(name));
    assert.deepStrictEqual(added, []);
    const proto = dom.window.CredentialsContainer.prototype;
    const pkc = dom.window.PublicKeyCredential;
    for (const method of [proto.get, proto.create, pkc.isUserVerifyingPlatformAuthenticatorAvailable, pkc.getClientCapabilities]) {
      assert.match(Function.prototype.toString.call(method), /\[native code\]/);
    }
    assert.deepStrictEqual([proto.get.name, proto.create.name], ['get', 'create']);
  });

  it('serves a sign-in the owner sends to the vault with the passkey the owner picked', async () => {
    answerBegin = async () => ({ route: 'vault', token: 't-1', credentialId: b64('credential-owner') });
    const options = signInOptions();
    const pending = container().get(options);
    await settle();
    assert.deepStrictEqual(plain(beginRequests), [
      { kind: 'get', rpId: 'shop.example', userName: '', userDisplayName: '', excludeCredentials: [], allowCredentials: [], attachment: null, timeout: 60_000 },
    ]);
    assert.strictEqual(nativeCalls.length, 1);
    const sent = nativeCalls[0]?.options.publicKey;
    assert.strictEqual(sent.challenge, options.publicKey.challenge);
    assert.strictEqual(sent.userVerification, 'required');
    assert.strictEqual(sent.allowCredentials.length, 1);
    assert.strictEqual(sent.allowCredentials[0].type, 'public-key');
    assert.strictEqual(Buffer.from(sent.allowCredentials[0].id).toString('utf8'), 'credential-owner');
    assert.strictEqual(options.publicKey.allowCredentials.length, 0, "the page's own options are not modified");
    assert.deepStrictEqual(endMessages, [], 'the session stays open until the call settles');

    nativeCalls[0]?.resolve({ id: 'assertion' });
    assert.deepStrictEqual(plain(await pending), { id: 'assertion' });
    await settle();
    assert.deepStrictEqual(plain(endMessages), [{ token: 't-1' }]);
  });

  it("keeps the page's own credential list for a sign-in that names one", async () => {
    answerBegin = async () => ({ route: 'vault', token: 't-1', credentialId: b64('owner') });
    const options = signInOptions({
      allowCredentials: [
        { type: 'public-key', id: pageBytes('gpm') },
        { type: 'public-key', id: pageBytes('owner') },
      ],
    });
    container().get(options);
    await settle();
    assert.deepStrictEqual(plain(beginRequests)[0]?.allowCredentials, [b64('gpm'), b64('owner')]);
    assert.strictEqual(nativeCalls[0]?.options, options);
  });

  it('creates through the vault without asking the authenticator for attestation', async () => {
    answerBegin = async () => ({ route: 'vault', token: 't-2' });
    const options = {
      publicKey: {
        rp: { id: 'shop.example', name: 'Shop' },
        user: { id: pageBytes('user-1'), name: 'owner@example.com', displayName: 'Owner' },
        challenge: pageBytes('challenge'),
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
        excludeCredentials: [{ type: 'public-key', id: pageEval('new Uint8Array([1, 2, 3]).buffer') }],
        authenticatorSelection: { authenticatorAttachment: 'platform', residentKey: 'required' },
        attestation: 'direct',
        timeout: 120_000,
      },
    };
    const pending = container().create(options);
    await settle();
    assert.deepStrictEqual(plain(beginRequests), [
      {
        kind: 'create',
        rpId: 'shop.example',
        userName: 'owner@example.com',
        userDisplayName: 'Owner',
        excludeCredentials: ['AQID'],
        allowCredentials: [],
        attachment: 'platform',
        timeout: 120_000,
      },
    ]);
    assert.strictEqual(nativeCalls[0]?.kind, 'create');
    const sent = nativeCalls[0]?.options.publicKey;
    assert.strictEqual(sent.attestation, 'none');
    assert.strictEqual(sent.user, options.publicKey.user);
    assert.strictEqual(options.publicKey.attestation, 'direct', "the page's own options are not modified");

    const duplicate = new dom.window.DOMException('The authenticator already holds this account.', 'InvalidStateError');
    nativeCalls[0]?.reject(duplicate);
    await assert.rejects(pending, (err: unknown) => err === duplicate);
    await settle();
    assert.deepStrictEqual(plain(endMessages), [{ token: 't-2' }], 'a failed call still closes the session');
  });

  it('hands Windows the untouched request when the owner chooses it or main does not answer', async () => {
    const chosen = signInOptions();
    container().get(chosen);
    await settle();
    assert.strictEqual(nativeCalls[0]?.options, chosen);

    answerBegin = async () => {
      throw new Error('No handler registered for antifan:passkey:begin');
    };
    const unanswered = signInOptions();
    container().get(unanswered);
    await settle();
    assert.strictEqual(nativeCalls[1]?.options, unanswered);
    assert.deepStrictEqual(endMessages, []);
  });

  it('fails with NotAllowedError when the owner cancels, without calling Windows', async () => {
    answerBegin = async () => ({ route: 'cancel' });
    await assert.rejects(container().get(signInOptions()), (err: any) => err instanceof dom.window.DOMException && err.name === 'NotAllowedError');
    assert.deepStrictEqual(nativeCalls, []);
    assert.deepStrictEqual(endMessages, []);
  });

  it('passes passkey autofill, aborted and non-passkey requests straight to the browser', async () => {
    const autofill = { ...signInOptions(), mediation: 'conditional' };
    container().get(autofill);
    const aborted = new dom.window.AbortController();
    aborted.abort();
    const alreadyAborted = { ...signInOptions(), signal: aborted.signal };
    container().get(alreadyAborted);
    const password = { password: true };
    container().get(password);
    await settle();
    assert.deepStrictEqual(beginRequests, []);
    assert.strictEqual(nativeCalls.length, 3);
    assert.strictEqual(nativeCalls[0]?.options, autofill);
    assert.strictEqual(nativeCalls[1]?.options, alreadyAborted);
    assert.strictEqual(nativeCalls[2]?.options, password);
  });

  it("gives up with the page's abort reason, closes the owner's prompt, and closes a session opened anyway", async () => {
    let decide: (decision: unknown) => void = () => undefined;
    answerBegin = () => new Promise((resolve) => (decide = resolve));
    const controller = new dom.window.AbortController();
    const pending = container().get({ ...signInOptions(), signal: controller.signal });
    await settle();
    const reason = new dom.window.DOMException('The user left the page.', 'AbortError');
    controller.abort(reason);
    await assert.rejects(pending, (err: unknown) => err === reason);
    await settle();
    assert.deepStrictEqual(plain(endMessages), [{ cancel: true }]);

    decide({ route: 'vault', token: 't-late' });
    await settle();
    assert.deepStrictEqual(plain(endMessages), [{ cancel: true }, { token: 't-late' }]);
    assert.deepStrictEqual(nativeCalls, []);
  });

  it('reports AntiFan as a platform authenticator, so sites offer to create a passkey', async () => {
    assert.strictEqual(await dom.window.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable(), true);
    assert.deepStrictEqual(plain(await dom.window.PublicKeyCredential.getClientCapabilities()), {
      conditionalGet: true,
      userVerifyingPlatformAuthenticator: true,
      passkeyPlatformAuthenticator: true,
    });
  });

  it('leaves Google sign-in pages untouched', async () => {
    dom.window.close();
    load('https://accounts.google.com/');
    const options = signInOptions();
    container().get(options);
    await settle();
    assert.deepStrictEqual(beginRequests, []);
    assert.strictEqual(nativeCalls[0]?.options, options);
    assert.strictEqual(await dom.window.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable(), false);
  });
});
