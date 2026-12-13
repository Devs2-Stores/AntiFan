(() => {
  'use strict';

  const services = { google: 'Google Drive / Sheets', github: 'GitHub (gh)', mcp: 'MCP cục bộ' };
  let active;

  // Registered before standalone.js's window capture shortcuts. Keep native editing,
  // select navigation, Tab and Escape intact, without sending keys to the terminal.
  window.addEventListener('keydown', event => {
    if (active?.open) event.stopImmediatePropagation();
  }, true);

  function el(tag, attrs, ...children) {
    const node = document.createElement(tag);
    for (const key in attrs) node.setAttribute(key, attrs[key]);
    node.append(...children);
    return node;
  }

  function field(label, input) {
    return el('div', { class: 'automations-field' },
      el('label', { class: 'automations-label', for: input.id }, label), input);
  }

  document.getElementById('btnConnectors')?.addEventListener('click', async () => {
    if (active?.open) return;
    active?.remove();
    const opener = document.activeElement;
    const api = window.antifanStandalone;
    const title = el('h2', { id: 'connectorsTitle', class: 'af-modal-title', tabindex: '-1', autofocus: '' }, 'Kết nối ứng dụng');
    const close = el('button', { id: 'connectorsClose', class: 'automations-btn' }, 'Đóng');
    const provider = el('select', { id: 'connectorsProvider', class: 'automations-input', disabled: '' });
    for (const [value, label] of Object.entries(services)) {
      provider.append(el('option', { value }, value === 'mcp' ? label : `${label} · chỉ đọc`));
    }
    const endpoint = el('input', {
      id: 'connectorsEndpoint', class: 'automations-input is-mono', type: 'url', autocomplete: 'off', spellcheck: 'false',
      placeholder: 'http://127.0.0.1:3000/mcp', 'aria-describedby': 'connectorsMcpNote',
    });
    const mcp = field('URL máy chủ MCP', endpoint);
    mcp.hidden = true;
    mcp.append(el('span', { id: 'connectorsMcpNote' }, 'Chỉ dùng HTTP tại 127.0.0.1. Không nhập thông tin đăng nhập. Chủ máy phải duyệt riêng từng lần gọi MCP.'));
    const status = el('section', { id: 'connectorsStatus', 'aria-label': 'Quyền đã cấp' });
    const tools = el('fieldset', { id: 'connectorsTools', hidden: '' });
    const message = el('div', { id: 'connectorsMessage', role: 'status', tabindex: '-1' });
    const discover = el('button', { id: 'connectorsDiscover', class: 'automations-btn is-primary', disabled: '' }, 'Tìm công cụ');
    const save = el('button', { id: 'connectorsSave', class: 'automations-btn', disabled: '' }, 'Lưu quyền');
    const dialog = el('dialog', { id: 'connectorsDialog', class: 'af-modal', 'aria-labelledby': title.id, 'aria-modal': 'true' },
      el('div', { class: 'af-modal-header' }, title, close),
      el('div', { class: 'af-modal-body' },
        el('p', { id: 'connectorsScope' }, 'Mọi dự án trong AntiFan dùng chung các quyền này.'),
        field('Dịch vụ', provider), status, mcp, tools),
      el('div', { class: 'automations-form-actions' }, message, discover, save));

    let version = 0;
    let draft = null;
    let writing = false;
    const current = request => dialog.open && version === request;

    function notice(text, error = false) {
      message.textContent = text;
      message.classList.toggle('is-error', error);
    }

    // A ticket belongs to one discovery, including the exact endpoint. Never carry
    // checkmarks across targets, even if the user switches away and back again.
    function resetDraft() {
      version++;
      draft = null;
      tools.hidden = true;
      tools.replaceChildren();
      save.disabled = true;
      save.classList.remove('is-primary');
      discover.classList.add('is-primary');
      discover.disabled = provider.disabled;
      endpoint.removeAttribute('aria-invalid');
      notice('');
      return version;
    }

    async function loadStatus(feedback = '') {
      status.replaceChildren();
      provider.disabled = endpoint.disabled = true;
      const request = resetDraft();
      notice('Đang tải quyền…');
      try {
        const rows = await api.connectors({ op: 'status' });
        if (!current(request)) return;
        status.append(el('strong', {}, rows.length ? 'Kết nối hiện tại' : 'Chưa có quyền nào được cấp.'));
        for (const row of rows) {
          const name = services[row.provider];
          if (row.needsReconnect) {
            status.append(el('p', { class: 'connector-conflict' }, `${name}: các dự án cũ có quyền khác nhau. Hãy chọn lại công cụ để dùng chung.`));
            continue;
          }
          const disconnect = el('button', {
            class: 'automations-btn is-danger', 'data-disconnect': row.provider, 'aria-label': `Ngắt kết nối ${name}`,
          }, 'Ngắt kết nối');
          disconnect.addEventListener('click', () => apply({ op: 'disconnect', provider: row.provider }));
          status.append(el('div', { class: 'connector-binding' },
            el('details', {}, el('summary', {}, `${name} · ${row.tools.length} công cụ`, el('bdi', {}, row.account)),
              el('code', {}, row.tools.map(tool => tool.name).join(', '))), disconnect));
        }
        discover.disabled = provider.disabled = endpoint.disabled = false;
        notice(feedback);
      } catch {
        if (current(request)) notice(`${feedback} Không tải được quyền. Đóng rồi mở lại để thử lại.`.trim(), true);
      }
    }

    function updateSelection() {
      const count = tools.querySelectorAll('input:checked').length;
      save.disabled = !draft || !count;
      notice(count ? `Đã chọn ${count} công cụ.` : 'Chọn ít nhất một công cụ.');
    }

    async function findTools() {
      if (discover.disabled) return;
      const request = resetDraft();
      const target = { provider: provider.value };
      if (target.provider === 'mcp') {
        const url = endpoint.value;
        // Check the literal host before URL parsing can normalize abbreviated IPv4.
        if (url.length > 2048 || !/^http:\/\/127\.0\.0\.1(?::[1-9]\d{0,4})?\/[^\s\\?#\x00-\x1f\x7f]*$/.test(url) || !URL.canParse(url)) {
          endpoint.setAttribute('aria-invalid', 'true');
          notice('Nhập URL như http://127.0.0.1:3000/mcp, không kèm ? hoặc #.', true);
          endpoint.focus();
          return;
        }
        target.endpoint = url;
      }
      notice('Đang tìm công cụ…');
      message.focus();
      discover.disabled = true;
      try {
        const result = await api.connectors({ op: 'discover', ...target });
        if (!current(request)) return;
        if (!result.tools.length) {
          notice('Dịch vụ không có công cụ nào.');
          return;
        }
        const legend = el('legend', { tabindex: '-1' }, target.provider === 'mcp' ? 'Máy chủ: ' : 'Tài khoản: ', el('bdi', {}, result.account));
        tools.append(legend);
        if (status.querySelector(`[data-disconnect="${target.provider}"]`)) {
          tools.append(el('p', {}, 'Khi lưu, lựa chọn mới sẽ thay thế quyền của dịch vụ này cho tất cả dự án.'));
        }
        for (const tool of result.tools) {
          const checkbox = el('input', { type: 'checkbox', name: 'allowed', value: tool.name });
          tools.append(el('label', {}, checkbox, el('span', {}, el('code', {}, tool.name),
            el('bdi', {}, tool.description))));
        }
        draft = { ...target, ticket: result.ticket };
        tools.hidden = false;
        discover.classList.remove('is-primary');
        save.classList.add('is-primary');
        updateSelection();
        if (document.activeElement === message) legend.focus();
      } catch {
        if (current(request)) notice(target.provider === 'mcp'
          ? 'Không tìm được công cụ. Kiểm tra máy chủ và URL MCP.'
          : 'Không tìm được công cụ. Kiểm tra đăng nhập rồi thử lại.', true);
      } finally {
        if (current(request)) {
          discover.disabled = false;
          if (document.activeElement === message) discover.focus();
        }
      }
    }

    async function apply(change) {
      if (writing || !dialog.open) return;
      const saving = change.op === 'save';
      const request = resetDraft();
      notice(saving ? 'Đang lưu quyền…' : 'Đang ngắt kết nối…');
      message.focus();
      writing = true;
      for (const control of dialog.querySelectorAll('select, input, button')) control.disabled = true;
      try {
        await api.connectors(change);
        if (current(request)) await loadStatus(saving ? 'Đã lưu quyền.' : 'Đã ngắt kết nối.');
      } catch {
        if (current(request)) {
          notice(saving ? 'Không lưu được quyền. Tìm lại công cụ rồi thử lại.' : 'Không ngắt được kết nối. Hãy thử lại.', true);
          provider.disabled = endpoint.disabled = discover.disabled = false;
          for (const button of status.querySelectorAll('button')) button.disabled = false;
        }
      } finally {
        writing = false;
        if (dialog.open) {
          close.disabled = false;
          if (document.activeElement === message) (provider.disabled ? close : provider).focus();
        }
      }
    }

    provider.addEventListener('change', () => {
      mcp.hidden = provider.value !== 'mcp';
      endpoint.value = '';
      resetDraft();
    });
    endpoint.addEventListener('input', resetDraft);
    tools.addEventListener('change', updateSelection);
    discover.addEventListener('click', findTools);
    save.addEventListener('click', () => {
      if (!draft || draft.provider !== provider.value ||
          (draft.provider === 'mcp' && draft.endpoint !== endpoint.value)) return;
      const allowed = Array.from(tools.querySelectorAll('input:checked'), input => input.value);
      if (allowed.length) void apply({ op: 'save', provider: draft.provider, ticket: draft.ticket, allowed });
    });
    close.addEventListener('click', () => dialog.close());
    dialog.addEventListener('cancel', event => { if (writing) event.preventDefault(); });
    dialog.addEventListener('close', () => {
      dialog.remove();
      if (active !== dialog) return;
      active = null;
      if (document.activeElement === document.body && opener?.isConnected) opener.focus({ preventScroll: true });
    }, { once: true });
    active = dialog;
    document.body.append(dialog);
    dialog.showModal();

    await loadStatus();
    if (dialog.open && !provider.disabled && document.activeElement === title) provider.focus();
  });
})();
