# AntiFan passkey vault — plan

Status: implemented, tests green; isolated review, commit, live restart and live verification in progress (owner asleep; autonomous run under ak-atoz, owner instruction "tự làm tới khi xài được").

## Problem

Shopify (and any site) asking for a passkey inside an AntiFan tab gets only the Windows Security dialog
"Insert your security key". Electron on Windows routes WebAuthn exclusively to `webauthn.dll`
(Windows Hello + USB keys). Google Password Manager passkeys live in Chrome only and cannot be exported,
so no AntiFan code can make the owner's existing GPM passkey work. What AntiFan can do is hold its own
passkeys: a new passkey created inside AntiFan and stored on this machine.

## Approach (proven by a throwaway Electron spike)

- Tab preload installs a main-world shim (`contextBridge.executeInMainWorld`, closure-held bridge, no
  global) that wraps `CredentialsContainer.prototype.get/create`. Every `publicKey` request asks main
  first; conditional mediation, aborted signals and malformed options pass straight through. Skipped on
  Google properties (sign-in tamper checks).
- Main (`passkey-broker`) accepts requests from the top frame of any AntiFan tab (the owner's click in
  the native dialog gates every use, whoever drives the tab), derives the origin from the sender frame,
  requires https (or localhost) and an rpId equal to the host or a parent domain, then asks the owner
  in a native dialog: save to AntiFan / use Windows Hello or USB key / cancel; for sign-in it lists the
  AntiFan passkeys the request accepts, or explains how to add one.
- The vault route enables the CDP WebAuthn virtual authenticator on that tab only for the duration of
  the request, seeds only the chosen credential, captures `credentialAdded` (private key) and
  `credentialAsserted` (sign count), then disables it. Discoverable requests get the chosen credential
  id injected as `allowCredentials` (a raw discoverable request fails in Electron's default delegate).
- `passkey-vault` persists entries in `<configDir>/passkey-vault.json`; private keys are encrypted with
  `safeStorage` (DPAPI). Menu "Quản lý passkey (Passkey Vault)" lists and deletes entries.

## Done means

1. A live AntiFan tab registers and signs in on webauthn.io with an AntiFan passkey, no Windows dialog.
2. After an app restart the passkey still signs in and its sign count keeps increasing.
3. No plaintext private key on disk.
4. The menu lists passkeys and deletes one; a deleted passkey no longer signs in.
5. A sign-in with no AntiFan passkey explains what to do and still offers Windows Hello / USB key.
6. Compile and targeted tests pass, isolated review clean, pushed, live app on the new build.
7. Owner doc: how to move the Shopify login to an AntiFan passkey.

## Out of scope

Importing GPM passkeys (impossible); syncing passkeys between machines; the PRF and largeBlob
extensions; passkeys inside cross-origin iframes (they keep the native path).

## Files

- `src/main/browser/passkey-vault.ts` (new) + `test/main/passkey-vault.test.ts`
- `src/main/browser/passkey-broker.ts` (new) + `test/main/passkey-broker.test.ts`
- `src/main/browser/passkey-electron.ts` (new): vault file, IPC, native prompts, menu dialog
- `src/preload/tab-preload.ts` (section 9 shim) + `test/main/tab-preload-passkey-shim.test.ts`
- `src/main/index.ts` (`installPasskeySupport`, tab window lookup across every project host)
- `src/main/browser/app-menu.ts` (Tools → Quản lý passkey (Passkey Vault))
- `scripts/smoke-dual-plane-cutover-runner.cjs` (allow the closure-held `executeInMainWorld` only)
- `docs/passkeys.md` owner guide, `docs/security-model.md` Passkeys section, `docs/README.md` index row

## Risks

- The wrapped `get` prints `function () { [native code] }` (no name); a determined script can tell it is
  wrapped. Mitigated by skipping Google properties.
- If DevTools tooling detaches the tab debugger mid-request, that request fails; the owner retries.
