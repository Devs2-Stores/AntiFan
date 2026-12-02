// Shared DOM fixture of the Google Sheets editor (Name Box input + formula bar) for the sheet capability tests.
// Its fake host behaves like the sheet: Enter in the Name Box selects a cell, Enter in the formula bar commits
// the typed value, and GViz serves the stored grid as CSV.
import { mock } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import * as assert from 'node:assert';
import { CapabilityCatalogue } from '../../src/main/tools/capability-catalogue';
import { registerBrowserCapabilities } from '../../src/main/tools/browser-capabilities';
import { BrowserControlPort, BrowserHostPort } from '../../src/main/tools/browser-control-port';
// @ts-ignore jsdom ships no type declarations (same as mcp-agent-surface-fidelity.test.ts)
import { JSDOM } from 'jsdom';
import { BrowserTarget, CapabilityError, issueRuntimeLease, makeControlPlaneId } from '../../src/shared/control-plane-contracts';

export const SHEET_URL = 'https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOp/edit#gid=0';

export interface SheetOptions {
  url?: string;
  grid?: Record<string, string>;
  /** The Name Box shows this instead of the typed cell after Enter (a selection that did not take). */
  nameBoxShowsAfterEnter?: string;
  /** Initial selected cell in the Name Box (defaults to 'A1'). */
  initialSelected?: string;
  /** First N attempts to select via Name Box leave the Name Box unchanged (simulates Name Box focus drop). */
  nameBoxFocusFailCount?: number;
  /** First Name Box type appends to the previous Name Box value instead of replacing (simulates A1B2 trap). */
  nameBoxAppendsOnce?: boolean;
  /** First Enter in Name Box is dropped so Name Box stays focused even though its input holds the typed cell text. */
  nameBoxStaysFocusedOnce?: boolean;
  /** After Enter in Name Box, Name Box lags for N readState() evals before showing the newly selected cell. */
  nameBoxSettleLagReads?: number;
  /** Merged cell ranges (e.g. ['B2:C2']). Selecting any cell in a range shows the range in Name Box; edits write to the top-left anchor. */
  mergedRanges?: string[];
  /** Starts with an inline cell editor open (#waffle-rich-text-editor visible); blocks Name Box until Escape closes it. */
  openEditFrame?: boolean;
  /** Changes the page URL hash gid after Enter in Name Box (simulates switching to wrong sheet tab). */
  switchHashGidAfterEnter?: string;
  /** After Enter in Name Box, Sheets moves selection to this unrelated cell (with Name Box unfocused). */
  nameBoxJumpsToCell?: string;
  /** Simulates real Chromium contenteditable formula bar where Alt+Enter inserts <br> instead of \n text nodes. */
  formulaBarHtmlMultiline?: boolean;
  /** After post-commit re-select, formula bar lags showing the previous value for N reads before updating. */
  formulaBarSettleLagReads?: number;
  /** Sequence of GViz grids served on successive post-commit reads (falls back to live grid once exhausted). */
  gvizReadSequence?: Array<Record<string, string>>;
  /** Makes post-commit re-selection fail (Name Box stays on another cell) while the commit itself already landed. */
  postCommitReselectFails?: boolean;
  /** Artificial async yield on Name Box / formula bar steps to expose concurrent write interleaving. */
  asyncStepDelayMs?: number;
  /** What the sheet stores when the typed value is committed. */
  commitTransform?: (typed: string, cell: string) => string;
  nameBoxDisabled?: boolean;
  withoutFormulaBar?: boolean;
  /** Enter in the formula bar leaves the draft in the editor and never stores it (the commit did not take). */
  draftSticksInFormulaBar?: boolean;
  /** Like draftSticksInFormulaBar, for these cells only. */
  draftSticksCells?: string[];
  /** Committing one of these cells makes the sheet raise a protected-range dialog and store nothing. */
  protectedCells?: string[];
  /** Text of that dialog (defaults to the English Sheets message). */
  protectedDialogText?: string;
  /** A dialog that is open from the start and does not mention protection. */
  unrelatedDialogText?: string;
  /** document.visibilityState reported to the page. */
  visibilityState?: 'visible' | 'hidden';
  /** GViz answers with this HTTP status instead of CSV. */
  gvizStatus?: number;
  /** GViz serves the pre-commit grid for this many reads (autosave lag). */
  gvizLagReads?: number;
  /** GViz always serves exactly this grid (another writer's value, or a stale snapshot that never moves). */
  gvizAlways?: Record<string, string>;
  /** GViz serves the stored grid until the formula bar commits, then exactly this grid (another writer saved a different value meanwhile). */
  gvizAfterCommit?: Record<string, string>;
  /** Alt+Enter in the formula bar inserts nothing: the editor swallowed the line break. */
  altEnterIgnored?: boolean;
  /** Runs while a value is being typed into the formula bar. */
  onFormulaBarType?: () => void;
}

export interface SheetCall {
  kind: 'click' | 'type' | 'key' | 'fetch';
  selector?: string;
  text?: string;
  key?: string;
  modifiers?: string[];
  clear?: boolean;
  init?: unknown;
}

export function makeSheet(options: SheetOptions = {}) {
  const html = `<!doctype html><html><body>
    <input id="t-name-box" value="${options.initialSelected ?? 'A1'}"${options.nameBoxDisabled ? ' disabled' : ''}>
    ${options.withoutFormulaBar ? '' : '<div id="t-formula-bar-input" contenteditable="true"></div>'}
    ${options.openEditFrame ? '<div id="waffle-rich-text-editor" contenteditable="true" style="display:block;visibility:visible;left:100px">stale draft</div>' : ''}
    ${options.unrelatedDialogText ? `<div role="dialog">${options.unrelatedDialogText}</div>` : ''}
  </body></html>`;
  const dom = new JSDOM(html, { url: options.url ?? SHEET_URL, runScripts: 'outside-only' });
  const doc = dom.window.document;
  if (options.visibilityState) Object.defineProperty(doc, 'visibilityState', { configurable: true, get: () => options.visibilityState });
  const grid: Record<string, string> = { ...(options.grid ?? {}) };
  const draft: Record<string, string> = {};
  let preCommitGrid: Record<string, string> = { ...grid };
  let gvizReadsAfterCommit = 0;
  let commitPressed = false;
  let selected = (options.initialSelected ?? 'A1').toUpperCase();
  let focusedSelector = '';
  let nameBoxFocusFailsLeft = options.nameBoxFocusFailCount ?? 0;
  let nameBoxAppendsLeft = options.nameBoxAppendsOnce ? 1 : 0;
  let nameBoxStaysFocusedLeft = options.nameBoxStaysFocusedOnce ? 1 : 0;
  let pendingNameBoxTarget: { display: string; cell: string; readsLeft: number } | null = null;
  let formulaBarLagLeft = 0;
  let formulaBarStaleValue = '';
  let inlineEditorOpen = options.openEditFrame === true;
  const calls: SheetCall[] = [];

  const parseCell = (ref: string): { col: number; row: number } | null => {
    const m = /^([A-Z]{1,3})([1-9][0-9]*)$/.exec(ref.trim().toUpperCase());
    if (!m) return null;
    let col = 0;
    for (const ch of m[1]!) col = col * 26 + (ch.charCodeAt(0) - 64);
    return { col, row: Number(m[2]) };
  };
  const findMergedRange = (cellRef: string): { range: string; anchor: string } | null => {
    const target = parseCell(cellRef);
    if (!target || !options.mergedRanges?.length) return null;
    for (const raw of options.mergedRanges) {
      const parts = raw.trim().toUpperCase().split(':');
      if (parts.length !== 2) continue;
      const start = parseCell(parts[0]!);
      const end = parseCell(parts[1]!);
      if (!start || !end) continue;
      if (target.col >= start.col && target.col <= end.col && target.row >= start.row && target.row <= end.row) {
        return { range: `${parts[0]}:${parts[1]}`, anchor: parts[0]! };
      }
    }
    return null;
  };
  const setFormulaBarText = (el: HTMLElement, text: string): void => {
    if (options.formulaBarHtmlMultiline) {
      const escaped = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      el.innerHTML = escaped.replace(/\n/g, '<br>');
    } else {
      el.textContent = text;
    }
  };
  const readFormulaBarText = (el: HTMLElement): string => {
    if (!options.formulaBarHtmlMultiline) return el.textContent ?? '';
    return (el.innerHTML || '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&');
  };

  const setText = (selector: string, text: string): void => {
    const el = doc.querySelector(selector) as (HTMLInputElement & HTMLElement) | null;
    if (!el) return;
    if (el.tagName === 'INPUT') el.value = text;
    else if (selector === '#t-formula-bar-input') setFormulaBarText(el, text);
    else el.textContent = text;
  };
  const showSelection = (overrideDisplay?: string): void => {
    const merged = findMergedRange(selected);
    const display = overrideDisplay ?? (merged ? merged.range : selected);
    const anchor = merged ? merged.anchor : selected;
    setText('#t-name-box', display);
    setText('#t-formula-bar-input', draft[anchor] ?? grid[anchor] ?? '');
  };
  showSelection();

  const csvOf = (cells: Record<string, string>): string => {
    const parsed = Object.entries(cells).map(([address, text]) => {
      const m = /^([A-Z]+)([0-9]+)$/.exec(address)!;
      let col = 0;
      for (const ch of m[1] ?? '') col = col * 26 + (ch.charCodeAt(0) - 64);
      return { row: Number(m[2]), col, text };
    });
    const maxRow = Math.max(1, ...parsed.map((p) => p.row));
    const maxCol = Math.max(1, ...parsed.map((p) => p.col));
    const quote = (text: string): string => (/[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text);
    const lines: string[] = [];
    for (let r = 1; r <= maxRow; r += 1) {
      const fields: string[] = [];
      for (let c = 1; c <= maxCol; c += 1) fields.push(quote(parsed.find((p) => p.row === r && p.col === c)?.text ?? ''));
      lines.push(fields.join(','));
    }
    return lines.join('\n');
  };
  (dom.window as unknown as { fetch: unknown }).fetch = async (url: string, init?: unknown) => {
    calls.push({ kind: 'fetch', text: String(url), init });
    if (commitPressed) gvizReadsAfterCommit += 1;
    if (options.gvizStatus !== undefined) return { ok: false, status: options.gvizStatus, text: async () => '' };
    const sequenceGrid = commitPressed && options.gvizReadSequence && gvizReadsAfterCommit <= options.gvizReadSequence.length
      ? options.gvizReadSequence[gvizReadsAfterCommit - 1]
      : undefined;
    const served = options.gvizAlways ?? sequenceGrid ?? (commitPressed && options.gvizAfterCommit ? options.gvizAfterCommit : gvizReadsAfterCommit <= (options.gvizLagReads ?? 0) && commitPressed ? preCommitGrid : grid);
    return { ok: true, status: 200, text: async () => csvOf(served) };
  };
  const stepDelay = async (): Promise<void> => {
    if (options.asyncStepDelayMs && options.asyncStepDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, options.asyncStepDelayMs));
    }
  };

  const host = {
    navigate: () => true,
    reload: () => true,
    getDom: async () => '<html></html>',
    captureScreenshot: async () => 'data:image/png;base64,mock',
    getTabList: () => [{ id: 'tab-sheet' }],
    hasTab: (id: string) => id === 'tab-sheet',
    evalJs: async (expr: string) => {
      if (pendingNameBoxTarget && expr.includes('t-name-box')) {
        if (pendingNameBoxTarget.readsLeft > 0) {
          pendingNameBoxTarget.readsLeft -= 1;
        } else {
          selected = pendingNameBoxTarget.cell;
          const display = pendingNameBoxTarget.display;
          pendingNameBoxTarget = null;
          showSelection(display);
        }
      }
      if (formulaBarLagLeft > 0 && expr.includes('t-formula-bar-input')) {
        formulaBarLagLeft -= 1;
        if (formulaBarLagLeft === 0) {
          const merged = findMergedRange(selected);
          const anchor = merged ? merged.anchor : selected;
          setText('#t-formula-bar-input', draft[anchor] ?? grid[anchor] ?? '');
        } else {
          setText('#t-formula-bar-input', formulaBarStaleValue);
        }
      }
      return JSON.parse(JSON.stringify(await dom.window.eval(expr)));
    },
    agentClick: async ({ selector }: { selector?: string }) => {
      await stepDelay();
      calls.push({ kind: 'click', selector });
      if (selector === '#t-name-box' && inlineEditorOpen) {
        // Clicking Name Box while inline editor is open fails to take focus cleanly.
        return true;
      }
      focusedSelector = selector ?? '';
      return true;
    },
    agentType: async ({ selector, text, clear }: { selector?: string; text: string; clear?: boolean }) => {
      await stepDelay();
      calls.push({ kind: 'type', selector, text, clear });
      const el = doc.querySelector(selector ?? '') as (HTMLInputElement & HTMLElement) | null;
      if (selector === '#t-name-box' && inlineEditorOpen) {
        return true;
      }
      if (selector === '#t-name-box' && nameBoxAppendsLeft > 0) {
        nameBoxAppendsLeft -= 1;
        const current = el ? el.value : '';
        setText(selector, current + text);
        return true;
      }
      const current = el ? (el.tagName === 'INPUT' ? el.value : readFormulaBarText(el)) : '';
      setText(selector ?? '', clear === false ? current + text : text);
      if (selector === '#t-formula-bar-input') options.onFormulaBarType?.();
      return true;
    },
    sendKeyboardPress: async ({ key, modifiers }: { key: string; modifiers?: string[] }) => {
      await stepDelay();
      calls.push({ kind: 'key', key, modifiers });
      if (key === 'Enter' && focusedSelector === '#t-name-box') {
        const boxVal = (doc.querySelector('#t-name-box') as HTMLInputElement).value.trim().toUpperCase();
        if (options.switchHashGidAfterEnter) {
          dom.reconfigure({ url: `${(options.url ?? SHEET_URL).split('#')[0]}#gid=${options.switchHashGidAfterEnter}` });
        }
        const nameBoxEl = doc.querySelector('#t-name-box') as HTMLInputElement | null;
        if (nameBoxStaysFocusedLeft > 0) {
          nameBoxStaysFocusedLeft -= 1;
          nameBoxEl?.focus();
        } else if (commitPressed && options.postCommitReselectFails) {
          nameBoxEl?.blur();
          setText('#t-name-box', 'Z99');
        } else if (nameBoxFocusFailsLeft > 0) {
          nameBoxFocusFailsLeft -= 1;
          nameBoxEl?.blur();
          showSelection();
        } else if (options.nameBoxJumpsToCell !== undefined) {
          nameBoxEl?.blur();
          selected = options.nameBoxJumpsToCell.toUpperCase();
          showSelection();
        } else if (!/^[A-Z]{1,3}[1-9][0-9]*$/.test(boxVal)) {
          // Invalid concatenated Name Box value (e.g. A1B2) stays in the Name Box without navigating.
          nameBoxEl?.blur();
          setText('#t-name-box', boxVal);
        } else if (options.nameBoxSettleLagReads && options.nameBoxSettleLagReads > 0) {
          nameBoxEl?.blur();
          const merged = findMergedRange(boxVal);
          const nextCell = merged ? merged.anchor : boxVal;
          const nextDisplay = merged ? merged.range : boxVal;
          pendingNameBoxTarget = { display: nextDisplay, cell: nextCell, readsLeft: options.nameBoxSettleLagReads };
          showSelection(); // Still shows old selection until lag reads finish
        } else {
          nameBoxEl?.blur();
          const merged = findMergedRange(boxVal);
          selected = merged ? merged.anchor : boxVal;
          showSelection(merged ? merged.range : undefined);
          if (commitPressed && options.formulaBarSettleLagReads && options.formulaBarSettleLagReads > 0) {
            formulaBarStaleValue = preCommitGrid[selected] ?? '';
            formulaBarLagLeft = options.formulaBarSettleLagReads + 1;
            setText('#t-formula-bar-input', formulaBarStaleValue);
          }
          if (options.nameBoxShowsAfterEnter !== undefined) setText('#t-name-box', options.nameBoxShowsAfterEnter);
        }
      } else if (key === 'Enter' && modifiers?.includes('Alt') && focusedSelector === '#t-formula-bar-input') {
        if (!options.altEnterIgnored) {
          const bar = doc.querySelector('#t-formula-bar-input') as HTMLElement;
          setFormulaBarText(bar, `${readFormulaBarText(bar)}\n`);
        }
      } else if (key === 'Enter' && focusedSelector === '#t-formula-bar-input') {
        const bar = doc.querySelector('#t-formula-bar-input') as HTMLElement;
        const typed = readFormulaBarText(bar);
        commitPressed = true;
        gvizReadsAfterCommit = 0;
        const merged = findMergedRange(selected);
        const anchor = merged ? merged.anchor : selected;
        if (options.protectedCells?.includes(anchor)) {
          const dialog = doc.createElement('div');
          dialog.setAttribute('role', 'dialog');
          dialog.textContent = options.protectedDialogText ?? 'You are trying to edit a protected cell or object. Contact the owner of the sheet.';
          doc.body.appendChild(dialog);
        } else if (options.draftSticksInFormulaBar || options.draftSticksCells?.includes(anchor)) {
          draft[anchor] = typed;
        } else {
          preCommitGrid = { ...grid };
          grid[anchor] = options.commitTransform ? options.commitTransform(typed, anchor) : typed;
        }
      } else if (key === 'Escape') {
        (doc.querySelector('#t-name-box') as HTMLElement | null)?.blur();
        for (const dialog of Array.from(doc.querySelectorAll('[role="dialog"]')) as Element[]) {
          if (!dialog.hasAttribute('data-persistent')) dialog.remove();
        }
        if (inlineEditorOpen) {
          inlineEditorOpen = false;
          const inlineEl = doc.querySelector('#waffle-rich-text-editor') as HTMLElement | null;
          if (inlineEl) inlineEl.style.display = 'none';
        }
        if (focusedSelector === '#t-formula-bar-input') {
          const merged = findMergedRange(selected);
          const anchor = merged ? merged.anchor : selected;
          setText('#t-formula-bar-input', draft[anchor] ?? grid[anchor] ?? '');
        }
      }
      return { success: true, key, modifiers: modifiers ?? [] };
    },
  } as unknown as BrowserHostPort;

  const projectId = makeControlPlaneId('project');
  const workspaceId = makeControlPlaneId('workspace');
  const lease = issueRuntimeLease(projectId, workspaceId, 30_000, 1);
  const target: BrowserTarget = { tabId: 'tab-sheet', browserEpoch: 1, documentGeneration: 1, runtimeId: lease.runtimeId, projectId, workspaceId };
  const catalogue = new CapabilityCatalogue({
    runtime: { mode: 'standalone', lifecycle: 'active' },
    projectId,
    workspaceId,
    runtimeId: lease.runtimeId,
    hostEpoch: 1,
    resolveTabId: (id) => (id === 'tab-sheet' ? 'tab-sheet' : undefined),
    isTabAllowed: () => true,
    getDocumentGeneration: () => 1,
  });
  const port = new BrowserControlPort(host);
  const keyPresses: Array<{ key: string; modifiers: string[]; signalAborted: boolean | undefined }> = [];
  const pressKey = port.keyboardPress.bind(port);
  port.keyboardPress = (args, keyTarget, keySignal) => {
    keyPresses.push({ key: args.key, modifiers: args.modifiers ?? [], signalAborted: keySignal?.aborted });
    return pressKey(args, keyTarget, keySignal);
  };
  registerBrowserCapabilities(catalogue, port);
  const call = (name: string, params: Record<string, unknown>, context: { signal?: AbortSignal } = {}) =>
    catalogue.dispatch(name, { tabId: 'tab-sheet', ...params }, { lease, leaseToken: lease.token, projectId, workspaceId, browserTarget: target, grant: 'write', ...context }) as Promise<Record<string, unknown>>;
  const write = (params: Record<string, unknown>, context: { signal?: AbortSignal } = {}) => call('anti.sheet.write_cell', params, context);
  const writeRange = (params: Record<string, unknown>, context: { signal?: AbortSignal } = {}) => call('anti.sheet.write_range', params, context);
  const findRows = (params: Record<string, unknown>, context: { signal?: AbortSignal } = {}) => call('anti.sheet.find_rows', params, context);
  const typedIntoFormulaBar = () => calls.filter((c) => c.kind === 'type' && c.selector === '#t-formula-bar-input');
  const fetchedUrls = () => calls.filter((c) => c.kind === 'fetch').map((c) => c.text as string);
  /** What reached the formula bar from the first click on it: the typed segments and the keys pressed. */
  const formulaBarSteps = (): string[] => {
    const from = calls.findIndex((c) => c.kind === 'click' && c.selector === '#t-formula-bar-input');
    return calls
      .slice(from + 1)
      .filter((c) => (c.kind === 'type' && c.selector === '#t-formula-bar-input') || c.kind === 'key')
      .map((c) => (c.kind === 'type' ? `type:${c.text}` : `${c.modifiers?.length ? `${c.modifiers.join('+')}+` : ''}${c.key}`));
  };
  return { catalogue, grid, calls, keyPresses, write, writeRange, findRows, typedIntoFormulaBar, fetchedUrls, formulaBarSteps };
}

export async function refusal(promise: Promise<unknown>): Promise<CapabilityError> {
  try {
    await promise;
  } catch (err) {
    assert.ok(err instanceof CapabilityError, `expected a CapabilityError, got ${String(err)}`);
    return err;
  }
  assert.fail('the call was expected to be refused');
}

/**
 * Runs `run` with fake timers and a fake clock, advancing both as the capability sleeps between GViz reads,
 * so a read-back window of many seconds costs no wall time.
 */
export async function withFakeTime<T>(run: () => Promise<T>): Promise<T> {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  try {
    let done = false;
    const result = run().finally(() => {
      done = true;
    });
    result.catch(() => undefined);
    while (!done) {
      await nextTurn();
      mock.timers.tick(250);
    }
    return await result;
  } finally {
    mock.timers.reset();
  }
}
