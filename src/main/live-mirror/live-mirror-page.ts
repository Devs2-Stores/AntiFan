/**
 * Viewer page of the live tab mirror: tab strip, address bar and the streamed frame of the
 * mirrored AntiFan tab. Self-contained (no external resources) so it renders inside any
 * browser tab, Orca's included. Keys go through a hidden textarea so IME and Vietnamese
 * input methods (Unikey/Telex) deliver composed text.
 */
export function renderLiveMirrorHtml(): string {
  return `<!doctype html>
<html lang="vi">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>AntiFan</title>
<style>
  :root { color-scheme: dark; --bg:#0d0d0f; --bar:#17171a; --tab:#202024; --line:#2a2a30; --fg:#e6e6ea; --mut:#9a9aa3; --acc:#4f8cff; }
  * { box-sizing: border-box; }
  html, body { margin:0; height:100%; background:var(--bg); color:var(--fg); font:13px/1.3 "Segoe UI", system-ui, sans-serif; overflow:hidden; }
  #app { display:flex; flex-direction:column; height:100%; }
  #tabs { display:flex; align-items:stretch; gap:2px; padding:6px 6px 0; background:var(--bar); overflow-x:auto; scrollbar-width:none; flex:none; }
  #tabs::-webkit-scrollbar { display:none; }
  .tab { display:flex; align-items:center; gap:6px; min-width:0; max-width:220px; flex:0 1 220px; height:30px; padding:0 6px 0 10px; border-radius:8px 8px 0 0; color:var(--mut); cursor:default; user-select:none; }
  .tab:hover { background:#1d1d21; }
  .tab.on { background:var(--tab); color:var(--fg); }
  .tab img, .tab .dot { width:14px; height:14px; flex:none; border-radius:3px; }
  .tab .dot { background:#3a3a42; }
  .tab .dot.ld { background:var(--acc); animation:pl 1s infinite alternate; }
  @keyframes pl { to { opacity:.35; } }
  .tab .ttl { flex:1; min-width:0; overflow:hidden; white-space:nowrap; text-overflow:ellipsis; }
  .tab .x { width:18px; height:18px; flex:none; border:0; border-radius:4px; background:none; color:inherit; font-size:14px; line-height:18px; cursor:pointer; opacity:.6; }
  .tab .x:hover { background:#34343b; opacity:1; }
  #plus, #win { flex:none; align-self:center; }
  #plus { width:28px; height:28px; border:0; border-radius:6px; background:none; color:var(--mut); font-size:18px; cursor:pointer; }
  #plus:hover { background:#25252a; color:var(--fg); }
  #win { margin-right:6px; height:26px; background:#202024; color:var(--fg); border:1px solid var(--line); border-radius:6px; }
  #bar { display:flex; align-items:center; gap:4px; padding:6px 8px; background:var(--tab); border-bottom:1px solid var(--line); flex:none; }
  #bar button { width:30px; height:28px; border:0; border-radius:6px; background:none; color:var(--fg); font-size:15px; cursor:pointer; }
  #bar button:hover:not(:disabled) { background:#2c2c32; }
  #bar button:disabled { color:#55555c; cursor:default; }
  #url { flex:1; min-width:0; height:30px; padding:0 12px; border:1px solid transparent; border-radius:15px; background:#121215; color:var(--fg); font:inherit; outline:none; }
  #url:focus { border-color:var(--acc); }
  #live { flex:none; padding:0 8px; color:var(--mut); font-size:12px; white-space:nowrap; }
  #live::before { content:""; display:inline-block; width:7px; height:7px; margin-right:6px; border-radius:50%; background:#d14b4b; vertical-align:1px; }
  #live.on::before { background:#3fbf6f; }
  #note { display:none; padding:6px 12px; background:#3a2d12; color:#f3d08a; font-size:12px; flex:none; }
  #note button { margin-left:8px; padding:2px 10px; border:1px solid #8a6a2a; border-radius:5px; background:#4a3816; color:#f3d08a; cursor:pointer; }
  #stage { position:relative; flex:1; min-height:0; display:flex; align-items:center; justify-content:center; background:#000; }
  #screen { display:block; max-width:100%; max-height:100%; cursor:default; user-select:none; -webkit-user-drag:none; }
  #empty { position:absolute; color:var(--mut); }
  #kb { position:absolute; left:-9999px; top:0; width:1px; height:1px; opacity:0; }
</style>
</head>
<body>
<div id="app">
  <div id="tabs"><select id="win" hidden title="Cửa sổ AntiFan"></select><button id="plus" title="Tab mới">+</button></div>
  <div id="bar">
    <button id="back" title="Lùi">&#8592;</button>
    <button id="fwd" title="Tiến">&#8594;</button>
    <button id="reload" title="Tải lại">&#8635;</button>
    <input id="url" spellcheck="false" autocomplete="off" placeholder="Tìm kiếm hoặc nhập URL">
    <span id="live">AntiFan</span>
  </div>
  <div id="note"></div>
  <div id="stage">
    <img id="screen" alt="" draggable="false" hidden>
    <div id="empty">Đang kết nối AntiFan…</div>
    <textarea id="kb" autocomplete="off" spellcheck="false"></textarea>
  </div>
</div>
<script>
(() => {
  const $ = (id) => document.getElementById(id);
  const tabsEl = $('tabs'), plus = $('plus'), win = $('win'), url = $('url'), live = $('live');
  const note = $('note'), stage = $('stage'), screen = $('screen'), empty = $('empty'), kb = $('kb');
  let ws = null, state = null, pendingSrc = null, decoding = false, moveQueued = null, buttons = 0;

  function send(msg) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg)); }
  function mods(e) { return (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0); }

  function sendViewport() {
    send({ t: 'viewport', w: stage.clientWidth, h: stage.clientHeight, dpr: window.devicePixelRatio || 1 });
  }
  let resizeTimer = 0;
  new ResizeObserver(() => { clearTimeout(resizeTimer); resizeTimer = setTimeout(sendViewport, 200); }).observe(stage);

  function showFrame(src) {
    if (decoding) { pendingSrc = src; return; }
    decoding = true;
    screen.src = src;
  }
  screen.addEventListener('load', () => {
    decoding = false;
    screen.hidden = false;
    empty.hidden = true;
    if (pendingSrc) { const s = pendingSrc; pendingSrc = null; showFrame(s); }
  });
  screen.addEventListener('error', () => { decoding = false; });

  function renderState(s) {
    state = s;
    for (const el of [...tabsEl.querySelectorAll('.tab')]) el.remove();
    for (const t of s.tabs) {
      const el = document.createElement('div');
      el.className = 'tab' + (t.id === s.active ? ' on' : '');
      el.title = (t.title || t.url || '') + (t.url ? '\\n' + t.url : '');
      let icon;
      if (t.favicon && /^(https?:|data:image\\/)/.test(t.favicon) && !t.loading) {
        icon = document.createElement('img');
        icon.src = t.favicon;
      } else {
        icon = document.createElement('span');
        icon.className = 'dot' + (t.loading ? ' ld' : '');
      }
      const ttl = document.createElement('span');
      ttl.className = 'ttl';
      ttl.textContent = t.title || t.url || 'Tab mới';
      const x = document.createElement('button');
      x.className = 'x';
      x.textContent = '×';
      x.title = 'Đóng tab';
      x.addEventListener('click', (e) => { e.stopPropagation(); send({ t: 'close', id: t.id }); });
      el.append(icon, ttl, x);
      el.addEventListener('mousedown', (e) => { if (e.button === 0) send({ t: 'tab', id: t.id }); });
      el.addEventListener('auxclick', (e) => { if (e.button === 1) send({ t: 'close', id: t.id }); });
      tabsEl.insertBefore(el, plus);
    }
    win.hidden = s.hosts.length < 2;
    if (!win.hidden) {
      win.replaceChildren(...s.hosts.map((h) => { const o = document.createElement('option'); o.value = h.key; o.textContent = h.label; o.selected = h.key === s.host; return o; }));
    }
    if (document.activeElement !== url) url.value = s.url || '';
    $('back').disabled = !s.back;
    $('fwd').disabled = !s.fwd;
    const active = s.tabs.find((t) => t.id === s.active);
    document.title = active ? (active.title || active.url) + ' · AntiFan' : 'AntiFan';
    if (s.hidden) {
      note.replaceChildren('Cửa sổ AntiFan đang thu nhỏ hoặc ẩn nên tab không vẽ hình.');
      const b = document.createElement('button');
      b.textContent = 'Hiện cửa sổ (không lấy focus)';
      b.addEventListener('click', () => send({ t: 'show' }));
      note.append(b);
      note.style.display = 'block';
    } else if (s.notice) {
      note.textContent = s.notice;
      note.style.display = 'block';
    } else {
      note.style.display = 'none';
    }
    if (!s.active) { screen.hidden = true; empty.hidden = false; empty.textContent = 'Cửa sổ AntiFan chưa có tab nào.'; }
  }

  function connect() {
    ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws');
    ws.onopen = () => { live.className = 'on'; live.textContent = 'AntiFan · trực tiếp'; sendViewport(); };
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.t === 'frame') showFrame('data:image/jpeg;base64,' + msg.d);
      else if (msg.t === 'state') renderState(msg);
    };
    ws.onclose = () => {
      live.className = ''; live.textContent = 'Mất kết nối';
      empty.textContent = 'Mất kết nối AntiFan, đang thử lại…';
      setTimeout(connect, 1500);
    };
  }

  function point(e) {
    const r = screen.getBoundingClientRect();
    return { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height };
  }
  const BTN = ['left', 'middle', 'right'];
  screen.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    screen.setPointerCapture(e.pointerId);
    kb.focus({ preventScroll: true });
    buttons = e.buttons;
    const p = point(e);
    send({ t: 'm', e: 'down', x: p.x, y: p.y, b: BTN[e.button] || 'none', c: e.detail || 1, mod: mods(e), bs: e.buttons });
  });
  screen.addEventListener('pointerup', (e) => {
    buttons = e.buttons;
    const p = point(e);
    send({ t: 'm', e: 'up', x: p.x, y: p.y, b: BTN[e.button] || 'none', c: e.detail || 1, mod: mods(e), bs: e.buttons });
  });
  screen.addEventListener('pointermove', (e) => {
    const p = point(e);
    const first = moveQueued === null;
    moveQueued = { t: 'm', e: 'move', x: p.x, y: p.y, b: 'none', c: 0, mod: mods(e), bs: e.buttons };
    if (first) requestAnimationFrame(() => { send(moveQueued); moveQueued = null; });
  });
  screen.addEventListener('wheel', (e) => {
    e.preventDefault();
    const k = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? stage.clientHeight : 1;
    const p = point(e);
    send({ t: 'w', x: p.x, y: p.y, dx: e.deltaX * k, dy: e.deltaY * k, mod: mods(e) });
  }, { passive: false });
  screen.addEventListener('contextmenu', (e) => e.preventDefault());

  kb.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    send({ t: 'k', e: 'down', key: e.key, code: e.code, kc: e.keyCode, mod: mods(e), loc: e.location, rep: e.repeat });
  });
  kb.addEventListener('keyup', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    send({ t: 'k', e: 'up', key: e.key, code: e.code, kc: e.keyCode, mod: mods(e), loc: e.location, rep: false });
  });
  kb.addEventListener('compositionend', (e) => { if (e.data) send({ t: 'text', s: e.data }); kb.value = ''; });
  kb.addEventListener('input', (e) => { if (!e.isComposing) { if (e.data) send({ t: 'text', s: e.data }); kb.value = ''; } });
  kb.addEventListener('paste', (e) => { e.preventDefault(); });

  url.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && url.value.trim()) { send({ t: 'nav', url: url.value.trim() }); url.blur(); }
    else if (e.key === 'Escape') { url.value = state ? state.url : ''; url.blur(); }
  });
  url.addEventListener('focus', () => url.select());
  $('back').addEventListener('click', () => send({ t: 'back' }));
  $('fwd').addEventListener('click', () => send({ t: 'fwd' }));
  $('reload').addEventListener('click', () => send({ t: 'reload' }));
  plus.addEventListener('click', () => { send({ t: 'newtab', url: '' }); setTimeout(() => url.focus(), 300); });
  win.addEventListener('change', () => send({ t: 'host', key: win.value }));

  connect();
})();
</script>
</body>
</html>`;
}
