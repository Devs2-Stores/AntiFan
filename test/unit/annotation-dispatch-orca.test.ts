import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import {
  DEFAULT_ORCA_CLI_PATH,
  DEFAULT_ORCA_SUBJECT,
  NO_DISPATCH_TARGET_ERROR,
  buildOrcaAnnotationBody,
  buildOrcaSendArgs,
  dispatchAnnotation,
  resolveOrcaCliCommand,
  sendAnnotationToOrca,
  type OrcaProcessRunResult,
  type OrcaProcessRunner,
} from '../../src/main/browser/annotation-dispatch';
import { TabDevToolsHost } from '../../src/main/browser/tab-devtools-host';
import { TerminalManager } from '../../src/main/browser/terminal-manager';
import { ELEMENT_PICKER_SCRIPT } from '../../src/main/browser/element-picker';
import type { AntiFanPickedElement } from '../../src/shared/contracts';

interface JsdomLike {
  window: Window & typeof globalThis & { eval: (src: string) => unknown; __antifanPickerCleanup?: () => void };
}
type JsdomCtor = new (html: string, options?: Record<string, unknown>) => JsdomLike;

function loadJsdom(): { JSDOM: JsdomCtor } {
  const req = createRequire(__filename);
  const searchPaths = process.env.ANTIFAN_JSDOM
    ? [process.env.ANTIFAN_JSDOM, path.dirname(__filename)]
    : [path.dirname(__filename)];
  const resolved = req.resolve('jsdom', { paths: searchPaths });
  const jsdomModule = req(resolved) as unknown as { JSDOM: JsdomCtor };
  return { JSDOM: jsdomModule.JSDOM };
}

describe('Orca annotation dispatch', () => {
  it('routes to resolved AntiFan terminal first without invoking Orca runner', async () => {
    const terminalWrites: Array<{ id: string; input: string }> = [];
    let runnerCalls = 0;
    const runner: OrcaProcessRunner = async () => {
      runnerCalls += 1;
      return { exitCode: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
    };

    const result = await dispatchAnnotation({
      tm: { writeTo: (id, input) => terminalWrites.push({ id, input }) },
      resolvedSessionId: 'terminal-1',
      orcaTarget: 'orca_session_id:11111111-1111-4111-8111-111111111111',
      fullPrompt: '/queue [⚡Direct-Edit] sửa nút mua\nngay',
      orcaBody: 'should not be sent',
      env: { ORCA_CLI_COMMAND: 'fake-orca' },
      runner,
    });

    assert.deepEqual(result, { ok: true, channel: 'terminal', target: 'terminal-1' });
    assert.deepEqual(terminalWrites, [{ id: 'terminal-1', input: '/queue [⚡Direct-Edit] sửa nút mua ngay\r' }]);
    assert.equal(runnerCalls, 0);
  });

  it('dispatches via Orca CLI when no terminal session is resolved (session id or terminal handle)', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-orca-test-'));
    try {
      for (const target of ['orca_session_id:22222222-2222-4222-8222-222222222222', 'term_123456']) {
        const terminalWrites: Array<{ id: string; input: string }> = [];
        const calls: Array<{ command: string; args: readonly string[]; bodyFileContent: string; bodyFilePath: string }> = [];
        const runner: OrcaProcessRunner = async (command, args) => {
          const bodyFlagIdx = args.indexOf('--body-file');
          const bodyFilePath = bodyFlagIdx >= 0 ? (args[bodyFlagIdx + 1] ?? '') : '';
          const bodyFileContent = bodyFilePath && fs.existsSync(bodyFilePath) ? fs.readFileSync(bodyFilePath, 'utf8') : '';
          calls.push({ command, args, bodyFileContent, bodyFilePath });
          return { exitCode: 0, stdout: JSON.stringify({ ok: true, id: 'msg_1' }), stderr: '' };
        };

        const bodyText = buildOrcaAnnotationBody('/queue [⚡Direct-Edit] đổi màu nút cart @.antifan/annotations/a.md @.antifan/snapshots/b.png', {
          url: 'https://shop.example.com/products/ao',
          selector: 'button.add-to-cart',
          workspacePath: 'E:\\Work\\shop',
          markdownPath: 'E:\\Work\\shop\\.antifan\\annotations\\a.md',
          targetImagePath: 'E:\\Work\\shop\\.antifan\\snapshots\\b.png',
          capsuleBrief: {
            siteName: 'Shop Demo',
            storefrontUrl: 'https://shop.example.com',
            themeId: '100123',
            rules: ['Không sửa CSS generated'],
          },
        });

        const result = await dispatchAnnotation({
          tm: { writeTo: (id, input) => terminalWrites.push({ id, input }) },
          resolvedSessionId: 'auto',
          orcaTarget: target,
          fullPrompt: '/queue [⚡Direct-Edit] đổi màu nút cart @.antifan/annotations/a.md @.antifan/snapshots/b.png',
          orcaBody: bodyText,
          env: { ORCA_CLI_COMMAND: 'C:\\tools\\orca.exe' },
          runner,
          tempDir,
        });

        assert.equal(terminalWrites.length, 0);
        assert.equal(result.ok, true);
        assert.equal(result.channel, 'orca');
        assert.equal(result.target, target);
        assert.equal(calls.length, 1);

        const call = calls[0]!;
        assert.equal(call.command, 'C:\\tools\\orca.exe');
        assert.deepEqual(
          call.args,
          buildOrcaSendArgs({ target, subject: DEFAULT_ORCA_SUBJECT, bodyFilePath: call.bodyFilePath }),
        );
        for (const arg of call.args) {
          assert.equal(arg.includes('[⚡Direct-Edit]'), false);
          assert.equal(arg.includes('đổi màu nút cart'), false);
          assert.equal(arg.includes('button.add-to-cart'), false);
          assert.equal(arg.includes('Shop Demo'), false);
          assert.equal(arg.includes('Không sửa CSS generated'), false);
        }
        assert.ok(call.bodyFileContent.includes('[⚡Direct-Edit] đổi màu nút cart'));
        assert.ok(call.bodyFileContent.includes('button.add-to-cart'));
        assert.ok(call.bodyFileContent.includes('Shop Demo'));
        assert.equal(fs.existsSync(call.bodyFilePath), false);
      }
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('returns Vietnamese guidance naming Copy Prompt and Orca config when neither terminal nor Orca target exists', async () => {
    const terminalWrites: Array<{ id: string; input: string }> = [];
    let runnerCalls = 0;
    const result = await dispatchAnnotation({
      tm: { writeTo: (id, input) => terminalWrites.push({ id, input }) },
      resolvedSessionId: undefined,
      orcaTarget: '',
      fullPrompt: '/queue [⚡Direct-Edit] chỉnh khoảng cách',
      runner: async () => {
        runnerCalls += 1;
        return { exitCode: 0, stdout: '{}', stderr: '' };
      },
    });

    assert.equal(terminalWrites.length, 0);
    assert.equal(runnerCalls, 0);
    assert.deepEqual(result, {
      ok: false,
      channel: 'none',
      code: 'NO_TARGET',
      error: NO_DISPATCH_TARGET_ERROR,
    });
    assert.ok(NO_DISPATCH_TARGET_ERROR.includes('Copy Prompt'));
    assert.ok(NO_DISPATCH_TARGET_ERROR.includes('đích Orca'));
  });

  it('surfaces exact CLI error on ok:false without retrying and cleans up temp body file', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-orca-err-'));
    try {
      const cases: Array<{ stdout: string; stderr: string; expectedError: string }> = [
        {
          stdout: JSON.stringify({ ok: false, error: 'Recipient session not found: orca_session_id:missing' }),
          stderr: '',
          expectedError: 'Recipient session not found: orca_session_id:missing',
        },
        {
          stdout: JSON.stringify({ ok: false, message: 'No Orca desktop instance is running' }),
          stderr: '',
          expectedError: 'No Orca desktop instance is running',
        },
        {
          stdout: JSON.stringify({ ok: false, error: { message: 'Permission denied for target handle' } }),
          stderr: '',
          expectedError: 'Permission denied for target handle',
        },
      ];

      for (const c of cases) {
        let calls = 0;
        let capturedFile = '';
        const runner: OrcaProcessRunner = async (_cmd, args) => {
          calls += 1;
          capturedFile = args[args.indexOf('--body-file') + 1] ?? '';
          return { exitCode: 1, stdout: c.stdout, stderr: c.stderr };
        };

        const res = await sendAnnotationToOrca({
          target: 'orca_session_id:dead',
          body: 'annotation body',
          env: { ORCA_CLI_COMMAND: 'fake-orca' },
          runner,
          tempDir,
        });

        assert.equal(calls, 1);
        assert.equal(res.ok, false);
        assert.equal(res.code, 'CLI_ERROR');
        assert.equal(res.error, c.expectedError);
        assert.equal(fs.existsSync(capturedFile), false);
      }

      let invalidCalls = 0;
      const invalidRes = await sendAnnotationToOrca({
        target: 'orca_session_id:x',
        body: 'annotation body',
        env: { ORCA_CLI_COMMAND: 'fake-orca' },
        runner: async () => {
          invalidCalls += 1;
          return { exitCode: 0, stdout: 'not-json', stderr: '' };
        },
        tempDir,
      });
      assert.equal(invalidCalls, 1);
      assert.equal(invalidRes.ok, false);
      assert.equal(invalidRes.code, 'INVALID_RECEIPT');
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('resolves ORCA_CLI_COMMAND first, then DEFAULT_ORCA_CLI_PATH, and fails clearly when missing', async () => {
    assert.equal(resolveOrcaCliCommand({ ORCA_CLI_COMMAND: '  custom-orca.exe  ' }, () => false), 'custom-orca.exe');
    assert.equal(resolveOrcaCliCommand({}, (p) => p === DEFAULT_ORCA_CLI_PATH), DEFAULT_ORCA_CLI_PATH);
    assert.equal(resolveOrcaCliCommand({}, () => false), null);

    let runnerCalls = 0;
    const missingRes = await sendAnnotationToOrca({
      target: 'orca_session_id:abc',
      body: 'body',
      env: {},
      fileExists: () => false,
      runner: async () => {
        runnerCalls += 1;
        return { exitCode: 0, stdout: '{"ok":true}', stderr: '' };
      },
    });
    assert.equal(runnerCalls, 0);
    assert.equal(missingRes.ok, false);
    assert.equal(missingRes.code, 'CLI_NOT_FOUND');
    assert.ok(missingRes.error?.includes('ORCA_CLI_COMMAND'));

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-orca-enoent-'));
    try {
      let capturedPath = '';
      const enoentRes = await sendAnnotationToOrca({
        target: 'orca_session_id:abc',
        body: 'body',
        env: { ORCA_CLI_COMMAND: 'missing-orca.exe' },
        runner: async (_cmd, args): Promise<OrcaProcessRunResult> => {
          capturedPath = args[args.indexOf('--body-file') + 1] ?? '';
          return { exitCode: null, stdout: '', stderr: '', errorCode: 'ENOENT', errorMessage: 'spawn missing-orca.exe ENOENT' };
        },
        tempDir,
      });
      assert.equal(enoentRes.ok, false);
      assert.equal(enoentRes.code, 'CLI_NOT_FOUND');
      assert.ok(enoentRes.error?.includes('missing-orca.exe'));
      assert.equal(fs.existsSync(capturedPath), false);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('integrates with TabDevToolsHost.handleInspectPickResult for Orca success, failure, and copyOnly', async () => {
    const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-host-orca-ws-'));
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-host-orca-tmp-'));
    const previousTm = TerminalManager.getInstance();
    try {
      const terminalWrites: string[] = [];
      TerminalManager.setInstance({
        writeTo: (id: string, data: string) => {
          terminalWrites.push(`${id}:${data}`);
        },
      } as unknown as TerminalManager);

      let runnerMode: 'ok' | 'fail' = 'ok';
      let runnerCalls = 0;
      let lastBodyContent = '';
      const emittedToolbar: AntiFanPickedElement[] = [];
      const emittedPicked: AntiFanPickedElement[] = [];

      const mockTab = {
        id: 'tab-1',
        state: { url: 'https://shop.example.com/collections/all', splitMode: false, title: 'All' },
        view: { webContents: { isDestroyed: () => true } },
      };
      const mockWc = {
        isDestroyed: () => false,
        getURL: () => 'https://shop.example.com/collections/all',
        executeJavaScript: async () => undefined,
        capturePage: async () => ({ isEmpty: () => true, toPNG: () => Buffer.from(''), getSize: () => ({ width: 0, height: 0 }) }),
      };

      const host = new TabDevToolsHost({
        getTabWebContents: () => mockWc as never,
        getTabRecord: (id) => (id === 'tab-1' ? (mockTab as never) : undefined),
        getActiveTabId: () => 'tab-1',
        getAllTabs: () => [][Symbol.iterator](),
        broadcastState: () => {},
        getTabTerminalSession: () => undefined,
        visibleTerminalSessions: () => [],
        resolveTargetWorkspace: () => wsDir,
        resolveAnnotationWorkspace: () => wsDir,
        resolveProjectOrcaTarget: () => 'orca_session_id:99999999-9999-4999-8999-999999999999',
        resolveProjectWorkspace: () => wsDir,
        resolveProjectCapsuleBrief: () => ({ siteName: 'Storefront Test', themeId: '123456' }),
        orcaDispatchOptions: {
          env: { ORCA_CLI_COMMAND: 'fake-orca' },
          tempDir,
          runner: async (_cmd, args) => {
            runnerCalls += 1;
            const file = args[args.indexOf('--body-file') + 1] ?? '';
            lastBodyContent = fs.readFileSync(file, 'utf8');
            if (runnerMode === 'ok') {
              return { exitCode: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
            }
            return { exitCode: 1, stdout: JSON.stringify({ ok: false, error: 'Target offline' }), stderr: '' };
          },
        },
        createTab: () => 'tab-2',
        withTabAgentWorking: async (_t, action) => action(),
        emitElementPicked: (picked) => emittedPicked.push(picked),
        sendToolbarElementPicked: (picked) => emittedToolbar.push(picked),
      });

      const driver = host as unknown as {
        handleInspectPickResult: (tabId: string, wc: unknown, paneId: string, generation: number, rawResult: Record<string, unknown>) => Promise<void>;
      };

      await driver.handleInspectPickResult('tab-1', mockWc, 'desktop', 1, {
        selector: 'button.buy',
        userComment: '/queue [⚡Direct-Edit] sửa padding nút mua',
        tagName: 'button',
      });
      assert.equal(terminalWrites.length, 0);
      assert.equal(runnerCalls, 1);
      assert.ok(lastBodyContent.includes('[⚡Direct-Edit] sửa padding nút mua'));
      assert.ok(lastBodyContent.includes('Selector: button.buy'));
      assert.ok(lastBodyContent.includes('Storefront Test'));
      assert.deepEqual(emittedToolbar[0]?.dispatchOutcome, {
        ok: true,
        channel: 'orca',
        target: 'orca_session_id:99999999-9999-4999-8999-999999999999',
      });
      assert.deepEqual(emittedPicked[0]?.dispatchOutcome, emittedToolbar[0]?.dispatchOutcome);

      runnerMode = 'fail';
      await driver.handleInspectPickResult('tab-1', mockWc, 'desktop', 1, {
        selector: 'button.buy',
        userComment: '/queue [⚡Direct-Edit] thử lỗi',
        tagName: 'button',
      });
      assert.equal(runnerCalls, 2);
      assert.deepEqual(emittedToolbar[1]?.dispatchOutcome, {
        ok: false,
        channel: 'orca',
        target: 'orca_session_id:99999999-9999-4999-8999-999999999999',
        code: 'CLI_ERROR',
        error: 'Target offline',
      });

      await driver.handleInspectPickResult('tab-1', mockWc, 'desktop', 1, {
        selector: 'button.buy',
        userComment: '/queue [⚡Direct-Edit] chỉ copy',
        tagName: 'button',
        copyOnly: true,
      });
      assert.equal(runnerCalls, 2);
      assert.equal(emittedToolbar[2]?.dispatchOutcome, undefined);
    } finally {
      TerminalManager.setInstance(previousTm);
      fs.rmSync(wsDir, { recursive: true, force: true });
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('enables Element Picker Send button when sessions is empty but orcaTarget is configured', () => {
    const { JSDOM } = loadJsdom();
    const domWithOrca = new JSDOM('<!doctype html><html><body><div class="target">x</div></body></html>', {
      runScripts: 'outside-only',
      url: 'https://shop.example.com/',
    });
    const winWithOrca = domWithOrca.window as JsdomLike['window'];
    (winWithOrca as unknown as { __antifanTerminalContext: Record<string, unknown> }).__antifanTerminalContext = {
      sessions: [],
      selectedSessionId: '',
      orcaTarget: 'orca_session_id:agent-1',
    };
    winWithOrca.eval(ELEMENT_PICKER_SCRIPT);
    (winWithOrca.document.querySelector('.target') as HTMLElement).click();
    const sendWithOrca = winWithOrca.document.getElementById('btnModalSend') as HTMLButtonElement | null;
    const selectWithOrca = winWithOrca.document.getElementById('antifanTerminalSelect') as HTMLSelectElement | null;
    assert.ok(sendWithOrca);
    assert.equal(sendWithOrca.disabled, false);
    assert.ok(selectWithOrca?.options[0]?.textContent?.includes('orca_session_id:agent-1'));
    winWithOrca.__antifanPickerCleanup?.();
    winWithOrca.close();

    const domWithoutTarget = new JSDOM('<!doctype html><html><body><div class="target">x</div></body></html>', {
      runScripts: 'outside-only',
      url: 'https://shop.example.com/',
    });
    const winWithoutTarget = domWithoutTarget.window as JsdomLike['window'];
    (winWithoutTarget as unknown as { __antifanTerminalContext: Record<string, unknown> }).__antifanTerminalContext = {
      sessions: [],
      selectedSessionId: '',
    };
    winWithoutTarget.eval(ELEMENT_PICKER_SCRIPT);
    (winWithoutTarget.document.querySelector('.target') as HTMLElement).click();
    const sendWithoutTarget = winWithoutTarget.document.getElementById('btnModalSend') as HTMLButtonElement | null;
    const statusMsg = winWithoutTarget.document.getElementById('statusMsg') as HTMLElement | null;
    assert.ok(sendWithoutTarget);
    assert.equal(sendWithoutTarget.disabled, true);
    assert.ok(statusMsg?.textContent?.includes('Copy Prompt'));
    assert.ok(statusMsg?.textContent?.includes('đích Orca'));
    winWithoutTarget.__antifanPickerCleanup?.();
    winWithoutTarget.close();
  });
});
