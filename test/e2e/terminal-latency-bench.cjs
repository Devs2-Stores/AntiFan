/**
 * After compiling: npm run benchmark:terminal-latency
 * For A/B, keep the same compiled Main/preload and point ANTIFAN_BENCH_RENDERER_DIR at
 * each checkout's src/renderer (including its generated classic scripts and node_modules).
 * Clear ANTIFAN_INSTANCE_RECORD in the launcher's environment. Never boots the desktop
 * app, restores sessions, connects to a daemon or starts an interactive user shell.
 * PTY is mandatory by default. Only on machines without usable PTYs, explicitly
 * request ANTIFAN_BENCH_TRANSPORT=pipe for both runs (a real child over stdio).
 *
 * Renderer clock: trusted keydown/click timestamp through xterm.onRender of the
 * matching visible row, checked in the posted task after that animation frame.
 * This is rendered content, not PTY arrival, a write callback or physical scanout.
 */
'use strict';
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow, ipcMain } = require('electron');
const transport = process.env.ANTIFAN_BENCH_TRANSPORT || 'pty';
assert.ok(transport === 'pty' || transport === 'pipe', 'ANTIFAN_BENCH_TRANSPORT must be pty or pipe');
const usePipe = transport === 'pipe';

const compiled = path.resolve(process.env.ANTIFAN_COMPILED_ROOT || path.join(__dirname, '../../.compiled'));
const renderer = path.resolve(process.env.ANTIFAN_BENCH_RENDERER_DIR || path.join(compiled, 'src/renderer'));
const samples = 30;
const timeoutMs = 120_000;
// Chromium holds profile files open through Electron's exit event on Windows.
// The launcher's test-file-roots preload removes this lane after Electron exits.
const lane = process.env.ANTIFAN_TEST_LANE_DIR;
assert.ok(lane, 'Use npm run benchmark:terminal-latency for an isolated test lane');
const root = fs.mkdtempSync(path.join(lane, 'af-terminal-latency-'));
app.setPath('userData', root);
app.setPath('sessionData', root);
app.setAppLogsPath(root);
process.env.ANTIFAN_DATA_ROOT = root;
process.env.ANTIFAN_CONFIG_DIR = root;
process.env.ANTIFAN_USER_DATA = root;

const { TerminalManager, SessionRecord } = require(path.join(compiled, 'src/main/browser/terminal-manager.js'));
const tm = TerminalManager.getInstance();
const foreground = new Map();
let win;
let loadTimer;
let stopping = false;
let deliveredKeys = 0;
const deadline = setTimeout(() => finish(new Error('120s benchmark deadline exceeded')), timeoutMs);

function finish(error) {
  if (stopping) return;
  stopping = true;
  clearTimeout(deadline);
  clearInterval(loadTimer);
  if (error) console.error('[terminal-latency]', error.stack || error);
  const exits = [];
  for (const { send, exited } of foreground.values()) {
    exits.push(exited);
    try { send('!'); } catch (e) { console.warn('Echo process already closed:', e.message); }
  }
  const shutdown = setTimeout(() => {
    console.error('Timed out closing benchmark echo processes');
    app.exit(1);
  }, 3000);
  void Promise.all(exits).then(() => {
    clearTimeout(shutdown);
    app.exit(error ? 1 : 0);
  });
}

function addSession(id, ownerKey, child) {
  const session = new SessionRecord({
    id, name: id, ownerKey, sessionGeneration: 1, cwd: root, capsuleId: '', pty: child,
  });
  tm.sessions.set(id, session);
  return session;
}

// A raw-mode echo process, not a shell. Uppercase proves that the child saw the
// input: local echo or a renderer predicting the lowercase key cannot satisfy it.
function startEcho(id) {
  const program = `
    if (!${usePipe}) process.stdin.setRawMode(true);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', text => {
      if (text === '!') process.exit(0);
      if (/^[a-z]+$/.test(text)) process.stdout.write(text.toUpperCase());
    });
    process.stdin.on('end', () => process.exit(0));
    setTimeout(() => process.exit(1), ${timeoutMs + 5000});
    process.stdout.write('\\r\\n${id}:');`;
  const env = { HOME: root, USERPROFILE: root, TEMP: root, TMP: root, PATH: process.env.PATH };
  if (process.platform === 'win32') env.SystemRoot = process.env.SystemRoot;
  const node = process.platform === 'win32' ? 'node.exe' : 'node';
  const args = ['-e', program];
  // Match AntiFan's in-process Windows manager: inbox ConPTY can hang Electron
  // teardown. Never silently change backend, even if a named pipe is unavailable.
  const child = usePipe
    ? require('node:child_process').spawn(node, args, { cwd: root, env, windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] })
    : require('node-pty').spawn(node, args, { cwd: root, env, cols: 120, rows: 30, name: 'xterm-256color', useConpty: false });
  const session = addSession(id, 'project:bench', usePipe ? null : child);
  const ready = Promise.withResolvers();
  const exit = Promise.withResolvers();
  const send = usePipe ? input => child.stdin.write(input) : input => tm.writeTo(id, input);
  foreground.set(id, { send, exited: exit.promise });
  function onExit(exitCode) {
    exit.resolve();
    if (!stopping) finish(new Error(`${id} ${transport} echo exited early (${exitCode})`));
  }
  const startup = setTimeout(() => finish(new Error(`${id} ${transport} greeting timeout`)), 10000);
  let starting = true;
  function onData(data) {
    if (stopping) return;
    tm.appendData(session, data, Buffer.byteLength(data), timeoutMs);
    if (starting && session.buffer.includes(`${id}:`)) {
      starting = false;
      clearTimeout(startup);
      ready.resolve();
    }
  }
  if (usePipe) {
    child.once('error', finish);
    child.stdin.on('error', finish);
    child.stdout.setEncoding('utf8').on('data', onData).on('error', finish);
    child.once('exit', onExit);
  } else {
    child.onExit(({ exitCode }) => onExit(exitCode));
    child.onData(onData);
  }
  return ready.promise;
}

function wireTransport() {
  // This isolated manager owns exactly two already-started echo processes. Don't invoke
  // tm.start(), which would restore sessions or create a login shell.
  const handle = (name, fn) => ipcMain.handle(`antifan:${name}`, (_event, value) => fn(value));
  handle('sidebar:get-initial-state', () => ({
    workspacePath: root, projectWindow: { owner: { kind: 'unassigned' }, title: 'Terminal Manager' },
    terminalTabPrefs: { layout: 'sidebar', sidebarWidth: 240 },
  }));
  handle('terminal:start', () => foreground.size === 2);
  handle('terminal:list-sessions', () => tm.listSessions());
  handle('terminal:switch-session', id => foreground.has(id) && tm.switchSession(id));
  handle('terminal:resize-session', ({ id, cols, rows }) => tm.resizeTo(id, cols, rows));
  handle('terminal:resize', ({ cols, rows }) => tm.resizeTo(tm.activeSessionId, cols, rows));
  handle('terminal:get-full-buffer', id => tm.getFullBuffer(id || tm.activeSessionId));
  handle('terminal:get-delta', q => tm.getTerminalDelta(q.sessionId, q.generation, q.fromSeq));
  handle('terminal:sync-view', q => tm.syncTerminalView(q));
  ipcMain.on('antifan:terminal:ack', (_event, ack) => tm.recordSubscriberAck(ack));
  ipcMain.on('antifan:terminal:input-session', (_event, { id, input }) => {
    if (!foreground.get(id)?.send(input)) return finish(new Error(`Input missed ${id} ${transport}`));
    if (/^[a-z]$/.test(input)) deliveredKeys++;
  });
  tm.on('data', chunk => {
    const channel = chunk.sessionId === tm.activeSessionId ? 'data' : 'activity';
    win.webContents.send(`antifan:terminal:${channel}`, chunk);
  });
  tm.on('session', state => win.webContents.send('antifan:terminal:session', state));
  // Empty ancillary services rather than consulting installed capsules, profiles or bridge.
  handle('project:list', () => ({ candidates: [], stored: [] }));
  handle('capsule:list', () => ({ capsules: [] }));
  handle('folder-group:list', () => ({ ok: true, groups: [] }));
  handle('notifications:get-config', () => ({ ok: false }));
  handle('leader:needs-you-list', () => ({ count: 0, items: [] }));
  handle('project:web', () => ({ projects: {} }));
  handle('webhub', () => ({ open: false }));
  handle('space:splits-info', () => ({ ok: false }));
  handle('bridge:get-status', () => ({ connected: false }));
}

// Runs in the page's main world. Observe the real xterm instances without
// calling the renderer's input, switch, focus, write, refresh or hydrate APIs.
function installObserver() {
  const button = id => document.querySelector(`#terminalTabStrip [data-session-id="${id}"] .terminal-tab`);
  function hitPoint(id) {
    const b = button(id);
    const box = b.getBoundingClientRect();
    const x = Math.floor(box.left + box.width / 2);
    const y = Math.floor(box.top + box.height / 2);
    if (!b.contains(document.elementFromPoint(x, y))) throw new Error(`Tab ${id} is covered`);
    return { x, y };
  }
  function rowMatches(term, expected, start = 0, end = term.rows - 1) {
    const buf = term.buffer.active;
    const line = buf.baseY + buf.cursorY;
    const row = line - buf.viewportY;
    if (row < start || row > end || buf.getLine(line)?.translateToString(true) !== expected) return false;
    // For DOM xterm also require the actual row text. WebGL renders the same
    // cells to a canvas before raising the onRender event.
    const rows = term.element.querySelector('.xterm-rows');
    return rows ? rows.children[row]?.textContent.trimEnd() === expected
      : !!term.element.querySelector('.xterm-screen canvas');
  }
  function visible(item) {
    const pane = item.paneEl;
    const rect = pane.querySelector('.xterm-screen').getBoundingClientRect();
    return !document.hidden && pane.classList.contains('active') && rect.width > 0 && rect.height > 0
      && pane.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2))
      && button(item.id)?.closest('.terminal-tab-wrap').classList.contains('active');
  }
  const channel = new MessageChannel();
  let result;
  function arm(kind, id, expected, key) {
    const item = rawTerminalPool.get(id);
    if (!item || item.activeHydratingEpoch != null) throw new Error(`Cold target: ${id}`);
    const term = item.term;
    const typing = kind === 'key';
    if (typing ? !visible(item) || document.activeElement !== term.textarea || rowMatches(term, expected)
      : item.paneEl.classList.contains('active') || !rowMatches(term, expected)) {
      throw new Error(`Invalid ${kind} precondition on ${id}`);
    }
    const point = typing ? null : hitPoint(id);
    const eventName = typing ? 'keydown' : 'click';
    let start;
    let rendered = false;
    const done = Promise.withResolvers();
    result = done.promise;
    const subscription = term.onRender(range => {
      if (start !== undefined && rowMatches(term, expected, range.start, range.end)) rendered = true;
    });
    const timeout = setTimeout(() => complete({ error: `${kind} ${id} timeout: trusted=${start !== undefined}, rendered=${rendered}, focused=${document.activeElement === term.textarea}` }), 5000);
    function complete(value) {
      clearTimeout(timeout);
      subscription.dispose();
      window.removeEventListener(eventName, capture, true);
      channel.port1.onmessage = null;
      done.resolve(value);
    }
    function afterFrame() { requestAnimationFrame(() => channel.port2.postMessage(null)); }
    function capture(event) {
      if (!event.isTrusted || (typing ? event.target !== term.textarea || event.key.toLowerCase() !== key
        : !button(id).contains(event.target))) return;
      start = event.timeStamp;
      channel.port1.onmessage = () => {
        if (!rendered || !visible(item) || document.activeElement !== term.textarea || !rowMatches(term, expected)) {
          afterFrame();
          return;
        }
        complete({ ms: performance.now() - start });
      };
      afterFrame();
    }
    window.addEventListener(eventName, capture, true);
    return point;
  }
  async function ready(id) {
    const until = performance.now() + 10000;
    while (performance.now() < until) {
      if (document.getElementById('scriptLoadFailure')) throw new Error('Missing standalone renderer asset');
      const pane = rawTerminalPool.get(id);
      if (pane && pane.activeHydratingEpoch == null && button('B') && visible(pane) && rowMatches(pane.term, `${id}:`)) return;
      await new Promise(requestAnimationFrame);
    }
    throw new Error(`No visible PTY greeting for ${id}`);
  }
  window.latencyProbe = {
    ready, arm, hitPoint, result: () => result,
    stats: () => ({ renders: renderTabsCallCount, skipped: skippedRedundantTabRenders,
      backend: rawTerminalPool.get('A').webglAddon ? 'webgl' : 'dom' }),
  };
}

function startBackground() {
  const workers = Array.from({ length: 10 }, (_, i) => addSession(`worker-${i}`, `project:worker-${i}`));
  const traffic = { chunks: 0, pushes: 0, bytes: 0 };
  function tick() {
    const text = `worker row ${traffic.pushes}: ${'abcdefgh'.repeat(10)}\r\n`;
    for (const worker of workers) {
      tm.appendData(worker, text, text.length, timeoutMs);
      traffic.chunks++;
      traffic.bytes += text.length;
    }
    win.webContents.send('antifan:terminal:session', tm.getSessionState());
    traffic.pushes++;
  }
  tick();
  loadTimer = setInterval(tick, 30);
  return traffic;
}

function summarize(values) {
  assert.equal(values.length, samples);
  const sorted = values.slice().sort((a, b) => a - b);
  const percentile = p => sorted[Math.ceil(sorted.length * p) - 1];
  return { count: values.length, p50Ms: percentile(0.5), p95Ms: percentile(0.95), samplesMs: values };
}

async function run() {
  await Promise.all([startEcho('A'), startEcho('B')]);
  tm.activeSessionId = 'A';
  wireTransport();
  win = new BrowserWindow({
    width: 1280, height: 800, show: true,
    webPreferences: {
      preload: path.join(compiled, 'src/preload/standalone-preload.js'),
      contextIsolation: true, sandbox: false, nodeIntegration: false,
      partition: 'terminal-latency', backgroundThrottling: false,
    },
  });
  const wc = win.webContents;
  win.on('closed', () => finish(new Error('Benchmark window closed')));
  wc.on('render-process-gone', (_event, details) => finish(new Error(`Renderer exited: ${details.reason}`)));
  await win.loadFile(path.join(renderer, 'standalone.html'));
  win.focus();
  wc.focus();
  await wc.executeJavaScript(`(${installObserver.toString()})()`);
  const probe = (name, ...args) => wc.executeJavaScript(`window.latencyProbe.${name}(...${JSON.stringify(args)})`);
  function click(point) {
    for (const type of ['mouseDown', 'mouseUp']) wc.sendInputEvent({ type, ...point, button: 'left', clickCount: 1 });
  }
  await probe('ready', 'A');
  for (const id of ['B', 'A']) {
    click(await probe('hitPoint', id));
    await probe('ready', id);
  }
  const expected = { A: 'A:', B: 'B:' };
  let active = 'A';
  async function measure(kind, id, key) {
    const point = await probe('arm', kind, id, expected[id], key);
    if (kind === 'key') {
      for (const type of ['keyDown', 'char', 'keyUp']) {
        wc.sendInputEvent({ type, keyCode: key });
      }
    } else click(point);
    const result = await probe('result');
    if (result.error) throw new Error(result.error);
    assert.ok(Number.isFinite(result.ms) && result.ms >= 0, 'Invalid renderer timestamp');
    assert.equal(tm.activeSessionId, id, 'Renderer and TerminalManager disagree on selection');
    return Number(result.ms.toFixed(2));
  }
  const report = {
    rendererSha256: createHash('sha256').update(fs.readFileSync(path.join(renderer, 'standalone.js'))).digest('hex'),
    electron: process.versions.electron, platform: process.platform, loads: {},
    transport, ptyBackend: usePipe ? null : process.platform === 'win32' ? 'winpty' : 'unix',
  };
  for (const load of ['light', 'busy']) {
    const traffic = load === 'busy' ? startBackground() : { chunks: 0, pushes: 0, bytes: 0 };
    const keys = [], tabs = [];
    let before;
    for (let i = -4; i < samples; i++) {
      if (i === 0) before = { ...await probe('stats'), ...traffic, time: performance.now(), deliveredKeys };
      const key = String.fromCharCode(97 + (i + 4) % 26);
      expected[active] += key.toUpperCase();
      const keyMs = await measure('key', active, key);
      active = active === 'A' ? 'B' : 'A';
      const tabMs = await measure('tab', active);
      if (i >= 0) { keys.push(keyMs); tabs.push(tabMs); }
    }
    clearInterval(loadTimer);
    const durationMs = Math.round(performance.now() - before.time);
    const after = await probe('stats');
    assert.equal(deliveredKeys - before.deliveredKeys, samples, 'Unexpected PTY input count');
    if (load === 'busy') assert.ok(traffic.pushes > before.pushes, 'Missing background pressure');
    report.loads[load] = {
      backend: after.backend, durationMs, backgroundChunks: traffic.chunks - before.chunks,
      backgroundBytes: traffic.bytes - before.bytes, backgroundSessionPushes: traffic.pushes - before.pushes,
      tabRenders: after.renders - before.renders, skippedTabRenders: after.skipped - before.skipped,
      keyToGlyph: summarize(keys), warmTabToGlyph: summarize(tabs),
    };
  }
  console.log('[terminal-latency]', JSON.stringify(report));
}

app.whenReady().then(run).then(() => finish(), finish);
