/**
 * AntiFan Browser Desktop — Passkey wiring
 *
 * Connects the Electron-free passkey vault and broker to the app: the vault file in the config
 * directory encrypted with `safeStorage`, the IPC channels the tab preload calls, the native
 * prompts the owner answers, and the menu dialog that lists and deletes passkeys.
 */
import * as path from 'node:path';
import { BaseWindow, dialog, ipcMain, safeStorage, type MessageBoxOptions, type WebContents } from 'electron';
import { StorageLocations } from '../config/storage-locations';
import { recordLifecycleEvent } from '../diagnostics/main-lifecycle-log';
import { PasskeyVault, type PasskeyMeta } from './passkey-vault';
import { PasskeyBroker, displayLine, type PasskeyPrompts, type PasskeyTarget } from './passkey-broker';

export interface PasskeySupportOptions {
  /** The window presenting the AntiFan tab page `sender`, or null when `sender` is not a tab page. */
  tabWindowFor(sender: WebContents): BaseWindow | null;
}

const NATIVE_BUTTON = 'Dùng Windows Hello / khoá bảo mật USB\nHộp thoại Windows Security như trước';
/** Accounts listed in one dialog: command links beyond this no longer fit on screen. */
const MAX_LISTED = 8;

let broker: PasskeyBroker | null = null;

/** The app-wide passkey vault, created on first use. */
export function passkeyVault(): PasskeyVault {
  return PasskeyVault.getInstance({
    safeStorage,
    filePath: path.join(StorageLocations.getConfigDir(), PasskeyVault.DEFAULT_FILENAME),
  });
}

/** Answers the passkey requests of AntiFan tab pages. Idempotent. */
export function installPasskeySupport(options: PasskeySupportOptions): void {
  if (broker) return;
  broker = new PasskeyBroker({
    vault: passkeyVault(),
    ipc: ipcMain,
    resolveTarget: (event) => {
      const sender = senderOf(event);
      if (!sender || sender.isDestroyed()) return null;
      const window = options.tabWindowFor(sender);
      return window ? targetFor(sender, window) : null;
    },
    prompts,
    log: (event, fields) => recordLifecycleEvent(event, fields),
  });
  broker.register();
}

function senderOf(event: unknown): WebContents | null {
  if (event === null || typeof event !== 'object' || !('sender' in event)) return null;
  const { sender } = event;
  // An ipcMain event: its sender is the WebContents that sent it.
  return sender !== null && typeof sender === 'object' ? (sender as WebContents) : null;
}

function targetFor(sender: WebContents, window: BaseWindow): PasskeyTarget {
  return {
    key: String(sender.id),
    debugger: sender.debugger,
    isDestroyed: () => sender.isDestroyed(),
    onDocumentGone(listener) {
      const gone = (): void => listener();
      // `did-navigate` is main-frame, cross-document only: the requesting document was replaced.
      sender.on('did-navigate', gone);
      sender.on('render-process-gone', gone);
      sender.on('destroyed', gone);
      return () => {
        sender.removeListener('did-navigate', gone);
        sender.removeListener('render-process-gone', gone);
        sender.removeListener('destroyed', gone);
      };
    },
    window,
  };
}

/** The window a dialog should attach to: a hidden or minimised parent would hide the dialog too. */
function dialogParent(window: unknown): BaseWindow | null {
  return window instanceof BaseWindow && !window.isDestroyed() && window.isVisible() && !window.isMinimized()
    ? window
    : null;
}

async function ask(window: unknown, options: MessageBoxOptions): Promise<number> {
  const parent = dialogParent(window);
  const { response } = parent ? await dialog.showMessageBox(parent, options) : await dialog.showMessageBox(options);
  return response;
}

function accountLabel(userName: string, userDisplayName: string): string {
  // Stored names came from a page too: one plain line each.
  const name = displayLine(userName);
  const display = displayLine(userDisplayName);
  if (name && display && name !== display) return `${display} (${name})`;
  return name || display || '(không tên)';
}

function day(ms: number): string {
  return new Date(ms).toLocaleDateString('vi-VN');
}

function history(passkey: PasskeyMeta): string {
  return `Tạo ngày ${day(passkey.createdAt)}${passkey.lastUsedAt ? `, dùng lần cuối ${day(passkey.lastUsedAt)}` : ''}`;
}

const prompts: PasskeyPrompts = {
  async confirmCreate(request) {
    const response = await ask(request.window, {
      type: 'question',
      title: 'AntiFan — Tạo passkey',
      message: `${request.rpId} muốn tạo passkey`,
      detail:
        `Trang: ${request.origin}\nTài khoản: ${accountLabel(request.userName, request.userDisplayName)}\n\n` +
        'Passkey lưu trong AntiFan được Windows mã hoá (DPAPI) và chỉ nằm trên máy này. ' +
        'Lần sau trang này hỏi passkey, AntiFan hiện tài khoản để bạn bấm chọn, không cần khoá USB.',
      buttons: ['Lưu passkey trong AntiFan\nMã hoá, chỉ lưu trên máy này', NATIVE_BUTTON, 'Huỷ'],
      defaultId: 0,
      cancelId: 2,
      noLink: false,
      signal: request.signal,
    });
    return response === 0 ? 'vault' : response === 1 ? 'native' : 'cancel';
  },

  async chooseForGet(request) {
    if (request.passkeys.length === 0) {
      const response = await ask(request.window, {
        type: 'info',
        title: 'AntiFan — Passkey',
        message: `AntiFan chưa có passkey cho ${request.rpId}`,
        detail:
          'Passkey trong Google Password Manager (Chrome) hay trên điện thoại không dùng được trong AntiFan.\n\n' +
          'Cách làm: đăng nhập trang này bằng cách khác (mật khẩu, mã gửi qua email/SMS hoặc khôi phục tài khoản), ' +
          'vào phần bảo mật của tài khoản, tạo passkey mới rồi chọn "Lưu passkey trong AntiFan". ' +
          'Từ lần sau đăng nhập ở đây chỉ cần một cú bấm.',
        buttons: [NATIVE_BUTTON, 'Đóng'],
        defaultId: 1,
        cancelId: 1,
        noLink: false,
        signal: request.signal,
      });
      return response === 0 ? { route: 'native' } : { route: 'cancel' };
    }
    const listed = request.passkeys.slice(0, MAX_LISTED);
    const buttons = [
      ...listed.map((p) => `${accountLabel(p.userName, p.userDisplayName)}\n${history(p)}`),
      NATIVE_BUTTON,
      'Huỷ',
    ];
    const response = await ask(request.window, {
      type: 'question',
      title: 'AntiFan — Đăng nhập bằng passkey',
      message: `Đăng nhập ${request.rpId} bằng passkey của AntiFan`,
      detail: `Trang: ${request.origin}\nChọn tài khoản:`,
      buttons,
      defaultId: 0,
      cancelId: buttons.length - 1,
      noLink: false,
      signal: request.signal,
    });
    const chosen = listed[response];
    if (chosen) return { route: 'vault', id: chosen.id };
    return response === listed.length ? { route: 'native' } : { route: 'cancel' };
  },
};

/** Menu dialog: lists the passkeys AntiFan holds and deletes one or all of them after confirmation. */
export async function managePasskeyVault(window: BaseWindow | null): Promise<void> {
  const vault = passkeyVault();
  if (vault.isFrozen()) {
    await ask(window, {
      type: 'warning',
      title: 'Passkey Vault',
      message: 'AntiFan không đọc được kho passkey.',
      detail:
        `File ${vault.getFilePath()} bị hỏng hoặc đang bị khoá, và AntiFan không đổi tên được nó. ` +
        'AntiFan không ghi đè file này; trong lần chạy này mọi passkey đi đường Windows. Khởi động lại AntiFan để thử lại.',
      buttons: ['Đóng'],
    });
    return;
  }
  for (;;) {
    const passkeys = vault.list();
    if (passkeys.length === 0) {
      await ask(window, {
        type: 'info',
        title: 'Passkey Vault',
        message: 'AntiFan chưa lưu passkey nào.',
        detail:
          'Khi một trang web muốn tạo passkey, AntiFan hỏi bạn có lưu passkey trong AntiFan không. ' +
          'Passkey được Windows mã hoá (DPAPI) và chỉ nằm trên máy này.',
        buttons: ['Đóng'],
      });
      return;
    }
    const listed = passkeys.slice(0, MAX_LISTED);
    const buttons = [
      ...listed.map((p) => `${p.rpId}: ${accountLabel(p.userName, p.userDisplayName)}\n${history(p)}. Bấm để xoá`),
      'Xoá tất cả',
      'Đóng',
    ];
    const close = buttons.length - 1;
    const response = await ask(window, {
      type: 'info',
      title: `Passkey Vault (${passkeys.length} passkey)`,
      message: 'Passkey AntiFan đang giữ. Bấm một passkey để xoá nó.',
      detail:
        passkeys.length > listed.length
          ? `Đang hiện ${listed.length} passkey dùng gần nhất trong tổng số ${passkeys.length}.`
          : 'Passkey được Windows mã hoá (DPAPI), chỉ lưu trên máy này.',
      buttons,
      defaultId: close,
      cancelId: close,
      noLink: false,
    });
    if (response === close) return;
    if (response === listed.length) {
      const confirm = await ask(window, {
        type: 'warning',
        title: 'Xác nhận xoá',
        message: `Xoá toàn bộ ${passkeys.length} passkey?`,
        detail:
          'AntiFan sẽ không đăng nhập được bằng các passkey này nữa, kể cả khi trang web vẫn còn ghi nhận chúng. ' +
          'Hãy chắc rằng bạn còn cách đăng nhập khác.',
        buttons: ['Huỷ', 'Xoá tất cả'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      });
      if (confirm === 1) vault.clear();
      continue;
    }
    const chosen = listed[response];
    if (!chosen) return;
    const confirm = await ask(window, {
      type: 'warning',
      title: 'Xác nhận xoá',
      message: `Xoá passkey ${accountLabel(chosen.userName, chosen.userDisplayName)} của ${chosen.rpId}?`,
      detail:
        'AntiFan sẽ không đăng nhập trang này bằng passkey đó nữa. ' +
        'Nên xoá luôn passkey này trong phần bảo mật của tài khoản trên trang web.',
      buttons: ['Huỷ', 'Xoá'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    });
    if (confirm === 1) vault.remove(chosen.id);
  }
}
