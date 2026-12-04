import { describe, it, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { TabAutomationHost } from '../../src/main/browser/tab-automation-host';
import { SemanticRefRegistry } from '../../src/main/browser/semantic-ref-registry';
import { CapabilityError } from '../../src/shared/control-plane-contracts';
import { TabDevToolsHost } from '../../src/main/browser/tab-devtools-host';
import { normalizeFileUploadParams } from '../../src/main/tools/browser-capabilities';
import { validateAuthorizedWorkspaceRoot } from '../../src/main/browser/workspace-resolver';

describe('TabAutomationHost: Upload & Drag-Drop Automation Security & CDP Parity', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-upload-drop-'));
  const testFile1 = path.join(tmpRoot, 'photo.png');
  const testFile2 = path.join(tmpRoot, 'sub', 'doc.pdf');
  const outsideFile = path.join(os.tmpdir(), 'outside-secret.txt');

  before(() => {
    fs.mkdirSync(path.join(tmpRoot, 'sub'), { recursive: true });
    fs.writeFileSync(testFile1, 'fake-png-content');
    fs.writeFileSync(testFile2, 'fake-pdf-content');
    fs.writeFileSync(outsideFile, 'secret-data');
  });

  after(() => {
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
      fs.rmSync(outsideFile, { force: true });
    } catch {}
  });

  function createHarness(options?: {
    workspaceRoot?: string;
    hasDevTools?: boolean;
    cdpFail?: boolean;
    /** When set, the host exposes a window anchor resolver returning this value. */
    anchorWorkspace?: string;
  }) {
    const registry = new SemanticRefRegistry();
    const cdpCommandsSent: Array<{ method: string; params: unknown }> = [];

    const mockWc: any = {
      id: 42,
      isDestroyed: () => false,
      getURL: () => 'https://example.com/products/test',
      executeJavaScript: async (code: string) => {
        if (code.includes('>> nth=0')) {
          throw new Error("SyntaxError: Failed to execute 'querySelector' on 'Document': 'button >> nth=0' is not a valid selector.");
        }
        if (code.includes('zero-dim')) {
          return null;
        }
        if (code.includes('valid-drop-zone')) {
          return { x: 150, y: 250 };
        }
        return { ok: true, count: 1 };
      },
      mainFrame: {
        executeJavaScriptInIsolatedWorld: async (_worldId: number, scripts: Array<{ code: string }>) => {
          const code = scripts[0]?.code || '';
          return await mockWc.executeJavaScript(code);
        },
      },
    };

    const mockDevToolsHost: any = options?.hasDevTools !== false ? {
      sendCdpCommand: async (_wc: any, method: string, params: any) => {
        if (options?.cdpFail) {
          throw new Error('CDP Hardware Error: Target closed');
        }
        cdpCommandsSent.push({ method, params });
        if (method === 'Runtime.evaluate' && String(params?.expression || '').includes('>> nth=0')) {
          return {
            exceptionDetails: {
              text: 'Uncaught',
              exception: {
                className: 'SyntaxError',
                description: "SyntaxError: Failed to execute 'querySelector' on 'Document': 'button >> nth=0' is not a valid selector.",
              },
            },
          };
        }
        if (method === 'Runtime.evaluate' && String(params?.expression || '').includes('#missing-input')) {
          return { result: {} };
        }
        if (method === 'Runtime.evaluate') {
          return { result: { objectId: 'obj-file-input-42' } };
        }
        if (method === 'DOM.describeNode') {
          return 9901; // backendNodeId
        }
        return {};
      },
      describeNodeByObjectId: async (_wc: any, objectId: string) => {
        if (objectId === 'obj-file-input-42') return 9901;
        return undefined;
      },
      getOrCreateIsolatedWorldContext: async () => 1004,
    } : undefined;

    const tabRecord: any = {
      state: { id: 'tab-1', url: 'https://example.com/products/test' },
      terminalSessionId: 'sess-1',
    };

    const host = new TabAutomationHost({
      getTabWebContents: () => mockWc,
      getTabRecord: () => tabRecord,
      getAutomationTabId: () => 'tab-1',
      getActiveTabId: () => 'tab-1',
      getBrowserEpoch: () => 1,
      getSemanticDocumentGeneration: () => 1,
      semanticRefRegistry: registry,
      runTargetOperation: async (_tabId, _paneId, op) => op(),
      broadcastState: () => {},
      syncFrameBackdrop: () => {},
      getAllTabs: () => [][Symbol.iterator](),
      tabDevToolsHost: mockDevToolsHost,
      getTabTerminalSession: () => (options?.workspaceRoot ? 'sess-1' : undefined),
      resolveTargetWorkspace: (sessId) => (sessId === 'sess-1' && options?.workspaceRoot ? options.workspaceRoot : ''),
      ...(options && options.anchorWorkspace !== undefined ? { resolveAnchorWorkspace: () => options.anchorWorkspace || '' } : {}),
    });

    return { host, registry, cdpCommandsSent, mockWc };
  }

  it('1. Rejects upload/drop with WORKSPACE_UNBOUND when target tab has no bound workspace', async () => {
    const { host } = createHarness({ workspaceRoot: undefined });

    await assert.rejects(
      async () => host.uploadFileInput('input[type="file"]', [testFile1]),
      (err: unknown) => err instanceof CapabilityError && err.code === 'WORKSPACE_UNBOUND'
    );

    await assert.rejects(
      async () => host.dropFiles('#drop-area', [testFile1]),
      (err: unknown) => err instanceof CapabilityError && err.code === 'WORKSPACE_UNBOUND'
    );
  });

  it('1b. An anchor resolver with no workspace still leaves the target unbound (never the process cwd)', async () => {
    const { host } = createHarness({ workspaceRoot: undefined, anchorWorkspace: '' });

    await assert.rejects(
      async () => host.uploadFileInput('input[type="file"]', [testFile1]),
      (err: unknown) => err instanceof CapabilityError && err.code === 'WORKSPACE_UNBOUND'
    );
    await assert.rejects(
      async () => host.dropFiles('#drop-area', [testFile1]),
      (err: unknown) => err instanceof CapabilityError && err.code === 'WORKSPACE_UNBOUND'
    );
  });

  it('1c. A bound window anchor authorizes the upload', async () => {
    const { host } = createHarness({ workspaceRoot: undefined, anchorWorkspace: tmpRoot });
    const res = await host.uploadFileInput('input[type="file"]', [testFile1]);
    assert.strictEqual(res.success, true);
  });

  it('2. Accepts existing regular files outside the workspace root; rejects directories and non-existent files with INVALID_ARGUMENT', async () => {
    const { host, cdpCommandsSent } = createHarness({ workspaceRoot: tmpRoot });

    const uploadRes = await host.uploadFileInput('input[type="file"]', [outsideFile]);
    assert.strictEqual(uploadRes.success, true);
    assert.strictEqual(uploadRes.uploadedCount, 1);
    const setFilesCmd = cdpCommandsSent.find((c) => c.method === 'DOM.setFileInputFiles');
    assert.ok(setFilesCmd, 'Must issue DOM.setFileInputFiles CDP command for outside file');
    assert.deepStrictEqual(setFilesCmd.params, {
      files: [fs.realpathSync(outsideFile)],
      backendNodeId: 9901,
    });

    const dropRes = await host.dropFiles('.valid-drop-zone', [outsideFile]);
    assert.strictEqual(dropRes.success, true);
    assert.strictEqual(dropRes.droppedCount, 1);

    const subDir = path.join(tmpRoot, 'sub');
    await assert.rejects(
      async () => host.uploadFileInput('input[type="file"]', [subDir]),
      (err: unknown) => err instanceof CapabilityError && err.code === 'INVALID_ARGUMENT'
    );
    await assert.rejects(
      async () => host.dropFiles('#drop-area', [subDir]),
      (err: unknown) => err instanceof CapabilityError && err.code === 'INVALID_ARGUMENT'
    );

    const missingOutsideFile = path.join(os.tmpdir(), 'missing-outside-file.txt');
    await assert.rejects(
      async () => host.uploadFileInput('input[type="file"]', [missingOutsideFile]),
      (err: unknown) => err instanceof CapabilityError && err.code === 'INVALID_ARGUMENT'
    );
  });

  it('3. Rejects invalid arguments (non-existent file, empty array, empty ref)', async () => {
    const { host } = createHarness({ workspaceRoot: tmpRoot });

    await assert.rejects(
      async () => host.uploadFileInput('input[type="file"]', [path.join(tmpRoot, 'missing.txt')]),
      (err: unknown) => err instanceof CapabilityError && err.code === 'INVALID_ARGUMENT'
    );

    await assert.rejects(
      async () => host.dropFiles('', [testFile1]),
      (err: unknown) => err instanceof CapabilityError && err.code === 'INVALID_ARGUMENT'
    );
  });

  it('4. Successfully uploads file with DOM.setFileInputFiles and exact backendNodeId payload', async () => {
    const { host, cdpCommandsSent } = createHarness({ workspaceRoot: tmpRoot });

    const res = await host.uploadFileInput('input[type="file"]', [testFile1, testFile2]);
    assert.strictEqual(res.success, true);
    assert.strictEqual(res.uploadedCount, 2);

    const setFilesCmd = cdpCommandsSent.find((c) => c.method === 'DOM.setFileInputFiles');
    assert.ok(setFilesCmd, 'Must issue DOM.setFileInputFiles CDP command');
    assert.deepStrictEqual(setFilesCmd.params, {
      files: [fs.realpathSync(testFile1), fs.realpathSync(testFile2)],
      backendNodeId: 9901,
    });
  });

  it('5. Rejects missing semantic ref with REF_NOT_FOUND without throwing CSS syntax error', async () => {
    const { host } = createHarness({ workspaceRoot: tmpRoot });

    await assert.rejects(
      async () => host.uploadFileInput('@e999', [testFile1]),
      (err: unknown) => err instanceof CapabilityError && err.code === 'REF_NOT_FOUND'
    );

    await assert.rejects(
      async () => host.dropFiles('@e999', [testFile1]),
      (err: unknown) => err instanceof CapabilityError && err.code === 'REF_NOT_FOUND'
    );
  });

  it('5b. A selector that is not valid CSS is INVALID_SELECTOR with a hint, never a missing element', async () => {
    const { host, cdpCommandsSent } = createHarness({ workspaceRoot: tmpRoot });

    await assert.rejects(
      async () => host.uploadFileInput('button >> nth=0', [testFile1]),
      (err: unknown) => err instanceof CapabilityError
        && err.code === 'INVALID_SELECTOR'
        && err.details?.['selector'] === 'button >> nth=0'
        && typeof err.details?.['recovery'] === 'string'
        && /not valid CSS/.test(err.message)
    );
    assert.strictEqual(cdpCommandsSent.some((c) => c.method === 'DOM.setFileInputFiles'), false);

    await assert.rejects(
      async () => host.dropFiles('button >> nth=0', [testFile1]),
      (err: unknown) => err instanceof CapabilityError
        && err.code === 'INVALID_SELECTOR'
        && err.details?.['selector'] === 'button >> nth=0'
        && typeof err.details?.['recovery'] === 'string'
    );
    assert.strictEqual(cdpCommandsSent.some((c) => c.method === 'Input.dispatchDragEvent'), false);
  });

  it('6. Rejects zero-dimension drop target with REF_NOT_FOUND', async () => {
    const { host } = createHarness({ workspaceRoot: tmpRoot });

    await assert.rejects(
      async () => host.dropFiles('.zero-dim-target', [testFile1]),
      (err: unknown) => err instanceof CapabilityError && err.code === 'REF_NOT_FOUND'
    );
  });

  it('7. Dispatches valid CDP Input.dispatchDragEvent sequence for dropFiles', async () => {
    const { host, cdpCommandsSent } = createHarness({ workspaceRoot: tmpRoot });

    const res = await host.dropFiles('.valid-drop-zone', [testFile1]);
    assert.strictEqual(res.success, true);
    assert.strictEqual(res.droppedCount, 1);

    const dragEvents = cdpCommandsSent.filter((c) => c.method === 'Input.dispatchDragEvent');
    assert.strictEqual(dragEvents.length, 3);
    assert.strictEqual((dragEvents[0]?.params as any).type, 'dragEnter');
    assert.strictEqual((dragEvents[1]?.params as any).type, 'dragOver');
    assert.strictEqual((dragEvents[2]?.params as any).type, 'drop');
    assert.strictEqual((dragEvents[2]?.params as any).x, 150);
    assert.strictEqual((dragEvents[2]?.params as any).y, 250);
  });

  it('8. Propagates CDP drag failure fail-closed', async () => {
    const { host } = createHarness({ workspaceRoot: tmpRoot, cdpFail: true });

    await assert.rejects(
      async () => host.dropFiles('.valid-drop-zone', [testFile1]),
      (err: unknown) => err instanceof CapabilityError && err.code === 'CAPABILITY_NOT_FOUND'
    );
  });

  it('9. Resolves semantic ref descriptor-path (shadow/iframe) and invokes Runtime.callFunctionOn on exact objectId', async () => {
    const { host, registry, cdpCommandsSent } = createHarness({ workspaceRoot: tmpRoot });

    // Seed semantic ref @e1 into registry with path pointing to shadow DOM file input
    const collection = registry.beginCollection({
      tabId: 'tab-1',
      paneId: 'desktop',
      browserEpoch: 1,
      documentGeneration: 1,
      documentUrl: 'https://example.com/products/test',
    });

    registry.publishSnapshot({
      tabId: 'tab-1',
      paneId: 'desktop',
      nonce: collection.nonce,
      sequence: collection.sequence,
      browserEpoch: 1,
      documentGeneration: 1,
      documentUrl: 'https://example.com/products/test',
      rawDescriptors: [
        {
          id: 'shadow-file-input',
          role: 'textbox',
          label: 'Upload File',
          path: [
            { kind: 'dom', index: 0, tag: 'div', id: 'custom-widget' },
            { kind: 'shadow', index: 0, tag: 'shadow-root' },
            { kind: 'dom', index: 1, tag: 'input', id: 'shadow-file-input' },
          ],
          rect: { x: 10, y: 20, width: 100, height: 30, centerX: 60, centerY: 35 },
          fingerprint: { tag: 'input', id: 'shadow-file-input' },
        },
      ],
    });

    const res = await host.uploadFileInput('@e1', [testFile1]);
    assert.strictEqual(res.success, true);
    assert.strictEqual(res.uploadedCount, 1);

    // Verify DOM.setFileInputFiles called with backendNodeId
    const setFilesCmd = cdpCommandsSent.find((c) => c.method === 'DOM.setFileInputFiles');
    assert.ok(setFilesCmd);
    assert.strictEqual((setFilesCmd.params as any).backendNodeId, 9901);

    // Verify Runtime.callFunctionOn invoked on the resolved objectId
    const callFnCmd = cdpCommandsSent.find((c) => c.method === 'Runtime.callFunctionOn');
    assert.ok(callFnCmd, 'Must invoke Runtime.callFunctionOn on the exact resolved objectId');
    assert.strictEqual((callFnCmd.params as any).objectId, 'obj-file-input-42');
  });

  it('10. uploadFileInput accepts single-string filePaths, relative paths, Windows slashes and file:// URIs', async () => {
    const { host, cdpCommandsSent } = createHarness({ workspaceRoot: tmpRoot });

    const singleRes = await host.uploadFileInput({ refOrSelector: 'input[type="file"]', filePaths: testFile1 });
    assert.strictEqual(singleRes.success, true);
    assert.strictEqual(singleRes.uploadedCount, 1);

    const relRes = await host.uploadFileInput('input[type="file"]', ['sub/doc.pdf']);
    assert.strictEqual(relRes.success, true);
    assert.strictEqual(relRes.uploadedCount, 1);
    const relCmd = cdpCommandsSent.filter((c) => c.method === 'DOM.setFileInputFiles').at(-1);
    assert.deepStrictEqual((relCmd?.params as any).files, [fs.realpathSync(testFile2)]);

    const uriPath = `file:///${testFile1.replace(/\\/g, '/').replace(/^\/+/, '')}`;
    const uriRes = await host.uploadFileInput('input[type="file"]', [uriPath]);
    assert.strictEqual(uriRes.success, true);
    const uriCmd = cdpCommandsSent.filter((c) => c.method === 'DOM.setFileInputFiles').at(-1);
    assert.deepStrictEqual((uriCmd?.params as any).files, [fs.realpathSync(testFile1)]);

    await assert.rejects(
      async () => host.uploadFileInput('input[type="file"]', ['E:\temp\a.png']),
      (err: unknown) => err instanceof CapabilityError
        && err.code === 'INVALID_ARGUMENT'
        && /control character|backslash/i.test(err.message)
    );
  });

  it('11. REF_NOT_FOUND and REF_STALE on uploadFileInput guide caller to re-snapshot or use CSS/viaFileChooser', async () => {
    const { host, registry } = createHarness({ workspaceRoot: tmpRoot });

    // Missing semantic ref
    await assert.rejects(
      async () => host.uploadFileInput('@e999', [testFile1]),
      (err: unknown) => err instanceof CapabilityError
        && err.code === 'REF_NOT_FOUND'
        && /anti\.inspect\.snapshot/.test(err.message)
        && typeof err.details?.recovery === 'string'
    );

    // Missing CSS selector element
    await assert.rejects(
      async () => host.uploadFileInput('#missing-input', [testFile1]),
      (err: unknown) => err instanceof CapabilityError
        && err.code === 'REF_NOT_FOUND'
        && /anti\.inspect\.snapshot/.test(err.message)
        && /viaFileChooser/.test(err.message)
    );

    // Stale ref (snapshot taken on old generation 0, current generation is 1)
    const collection = registry.beginCollection({
      tabId: 'tab-1',
      paneId: 'desktop',
      browserEpoch: 1,
      documentGeneration: 0,
      documentUrl: 'https://example.com/products/test',
    });
    registry.publishSnapshot({
      tabId: 'tab-1',
      paneId: 'desktop',
      nonce: collection.nonce,
      sequence: collection.sequence,
      browserEpoch: 1,
      documentGeneration: 0,
      documentUrl: 'https://example.com/products/test',
      rawDescriptors: [{
        id: 'old-input',
        role: 'textbox',
        label: 'Old',
        path: [{ kind: 'dom', index: 0, tag: 'input', id: 'old-input' }],
        rect: { x: 0, y: 0, width: 10, height: 10, centerX: 5, centerY: 5 },
        fingerprint: { tag: 'input', id: 'old-input' },
      }],
    });
    await assert.rejects(
      async () => host.uploadFileInput('@e1', [testFile1]),
      (err: unknown) => err instanceof CapabilityError
        && err.code === 'REF_STALE'
        && /anti\.inspect\.snapshot/.test(err.message)
    );
  });

  it('12. Authoritative bound workspaceRoot succeeds outside AUTHORIZED_WORKSPACE_ROOTS; untrusted explicit workspaceRoot explains roots and recovery in message', async () => {
    const { host } = createHarness({ workspaceRoot: undefined });

    // Authoritative workspaceRoot (resolved from session workspaceRegistry) is trusted without false-positive OUTSIDE_WORKSPACE
    const authRes = await host.uploadFileInput({
      refOrSelector: 'input[type="file"]',
      filePaths: [testFile1],
      workspaceRoot: tmpRoot,
      workspaceRootAuthoritative: true,
    });
    assert.strictEqual(authRes.success, true);
    assert.strictEqual(authRes.uploadedCount, 1);

    // Untrusted caller-supplied workspaceRoot outside authorized roots is still refused with clear roots + recovery in message
    const authorizedDir = path.join(tmpRoot, 'sub');
    assert.throws(
      () => validateAuthorizedWorkspaceRoot(os.tmpdir(), [authorizedDir], { filePath: testFile1 }),
      (err: unknown) => err instanceof CapabilityError
        && err.code === 'OUTSIDE_WORKSPACE'
        && err.message.includes(authorizedDir)
        && /Omit workspaceRoot/.test(err.message)
        && /copy the file/.test(err.message)
    );
  });

  it('13. normalizeFileUploadParams handles aliases, single strings, Windows paths, and actionable INVALID_ARGUMENT errors', () => {
    assert.deepStrictEqual(
      normalizeFileUploadParams({ selector: ' #up ', file: 'E:\\Work\\\\img\\a.png', viaFileChooser: true }),
      { refOrSelector: '#up', filePaths: ['E:/Work/img/a.png'], viaFileChooser: true }
    );
    assert.deepStrictEqual(
      normalizeFileUploadParams({ ref: '@e3', paths: 'file:///E:/Work/my%20pic.png' }),
      { refOrSelector: '@e3', filePaths: ['E:/Work/my pic.png'] }
    );
    assert.throws(
      () => normalizeFileUploadParams({ refOrSelector: '#up', filePaths: ['E:\temp\a.png'] }),
      (err: unknown) => err instanceof CapabilityError && err.code === 'INVALID_ARGUMENT' && /backslash|control character/i.test(err.message) && /Example:/.test(err.message)
    );
    assert.throws(
      () => normalizeFileUploadParams({ refOrSelector: '#up', filePaths: ['E:/a.png'], viaFileChooser: 'yes' }),
      (err: unknown) => err instanceof CapabilityError && err.code === 'INVALID_ARGUMENT' && /viaFileChooser/.test(err.message) && /Example:/.test(err.message)
    );
    assert.throws(
      () => normalizeFileUploadParams({ refOrSelector: '#up', filePaths: ['E:\temp\a.png'] }),
      (err: unknown) => err instanceof CapabilityError && /field 'filePaths\[0\]'/.test(err.message) && /unescaped backslash/.test(err.message) && /Accepted keys/.test(err.message)
    );
    assert.throws(
      () => normalizeFileUploadParams({ refOrSelector: '#up' }),
      (err: unknown) => err instanceof CapabilityError && /'filePaths'/.test(err.message) && /'files' \| 'paths'/.test(err.message) && /Accepted keys/.test(err.message)
    );
  });
});
