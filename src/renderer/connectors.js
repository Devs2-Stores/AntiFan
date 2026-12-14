(() => {
  'use strict';

  const services = {
    google: 'Google Drive / Sheets / Docs (nhiều tài khoản)',
    gmail: 'Gmail (nhiều tài khoản)',
    cloudflare: 'Cloudflare (nhiều tài khoản)',
    context7: 'Context7 (tài liệu)',
    github: 'GitHub (gh)',
    mcp: 'MCP cục bộ',
  };
  const accessNotes = { google: 'đọc + ghi', gmail: 'chỉ đọc', cloudflare: 'chỉ đọc', context7: 'chỉ đọc', github: 'chỉ đọc' };
  const multiSlotServices = new Set(['google', 'gmail', 'cloudflare']);
  const oauthServices = new Set(['google', 'gmail', 'cloudflare']);
  // Google signs in with the same Desktop OAuth client file as Gmail.
  const desktopClientServices = new Set(['google', 'gmail']);

  const ERROR_MESSAGES = {
    GMAIL_CLIENT_REQUIRED: 'Cần chọn tệp Google Desktop OAuth (.json) trước khi đăng nhập Gmail.',
    GMAIL_CLIENT_INVALID: 'Tệp OAuth không hợp lệ. Cần tệp Desktop client JSON từ Google Cloud.',
    GMAIL_REFRESH_TOKEN_MISSING: 'Google không cấp refresh token. Hãy thử đăng nhập lại và chấp thuận quyền đọc.',
    GMAIL_SCOPE_MISMATCH: 'Phạm vi quyền Google không khớp gmail.readonly. Đã hủy để bảo vệ tài khoản.',
    GMAIL_TOKEN_EXCHANGE_FAILED: 'Không đổi được mã xác thực Gmail. Hãy thử đăng nhập lại.',
    GMAIL_ACCOUNT_CHANGED: 'Tài khoản Gmail đã thay đổi. Hãy kết nối lại khe này.',
    GMAIL_REAUTH_REQUIRED: 'Phiên đăng nhập Gmail đã hết hạn hoặc bị thu hồi. Hãy kết nối lại.',
    GOOGLE_CLIENT_REQUIRED: 'Cần chọn tệp Google Desktop OAuth (.json) trước khi đăng nhập Google.',
    GOOGLE_REFRESH_TOKEN_MISSING: 'Google không cấp refresh token. Hãy đăng nhập lại và chấp thuận quyền truy cập.',
    GOOGLE_SCOPE_MISSING: 'Chưa cấp quyền Google Drive. Hãy đăng nhập lại và tích ô quyền Drive.',
    GOOGLE_TOKEN_EXCHANGE_FAILED: 'Không đổi được mã xác thực Google. Hãy thử đăng nhập lại.',
    GOOGLE_API_DISABLED: 'Dự án Google Cloud của tệp OAuth chưa bật Google Drive API (hoặc Sheets/Docs API). Bật API rồi thử lại.',
    GOOGLE_IDENTITY_INVALID: 'Google không trả về email tài khoản hợp lệ.',
    GOOGLE_ACCOUNT_CHANGED: 'Tài khoản Google đã thay đổi. Hãy kết nối lại khe này.',
    GOOGLE_REAUTH_REQUIRED: 'Phiên đăng nhập Google đã hết hạn hoặc bị thu hồi. Hãy kết nối lại.',
    GOOGLE_TIMEOUT: 'Google phản hồi quá lâu. Hãy thử lại.',
    GOOGLE_REQUEST_FAILED: 'Không kết nối được tới Google. Kiểm tra mạng rồi thử lại.',
    CLOUDFLARE_AUTH_FAILED: 'Không xác thực được với Cloudflare MCP. Hãy thử lại.',
    CLOUDFLARE_TOKEN_INVALID: 'Tệp token Cloudflare không hợp lệ hoặc không còn hiệu lực.',
    CLOUDFLARE_ACCOUNT_UNAVAILABLE: 'Không đọc được danh sách tài khoản Cloudflare.',
    CLOUDFLARE_ACCOUNT_SELECTION_REQUIRED: 'Hãy chọn đúng tài khoản Cloudflare cần ghim trước khi lưu.',
    CLOUDFLARE_ACCOUNT_INVALID: 'Tài khoản Cloudflare đã chọn không khớp phiên xác thực.',
    CLOUDFLARE_IDENTITY_UNAVAILABLE: 'Không xác minh được danh tính Cloudflare (whoami).',
    CLOUDFLARE_STEP_UP_BLOCKED: 'Đã chặn yêu cầu nâng quyền không được phép từ Cloudflare.',
    CONTEXT7_REDIRECT_REFUSED: 'Đã chặn chuyển hướng không hợp lệ từ máy chủ Context7.',
    CONTEXT7_REQUEST_FAILED: 'Không kết nối được tới Context7. Kiểm tra mạng rồi thử lại.',
    CONTEXT7_CATALOG_INVALID: 'Danh mục công cụ Context7 không hợp lệ.',
    OAUTH_CANCELLED: 'Đã hủy xác thực. Chưa có quyền nào được lưu.',
    OAUTH_DENIED: 'Nhà cung cấp đã từ chối yêu cầu cấp quyền.',
    OAUTH_INVALID_STATE: 'Phiên xác thực không hợp lệ (state không khớp). Hãy thử lại.',
    OAUTH_MISSING_CODE: 'Không nhận được mã xác thực từ trình duyệt.',
    OAUTH_TIMEOUT: 'Hết thời gian chờ xác thực trên trình duyệt. Hãy thử lại.',
    OAUTH_URL_REFUSED: 'Địa chỉ xác thực không nằm trong danh sách tin cậy.',
    CONNECTOR_DUPLICATE_ACCOUNT: 'Tài khoản này đã được kết nối ở một khe khác. Hãy dùng Kết nối lại trên khe đó.',
    CONNECTOR_SLOT_LIMIT: 'Đã đạt giới hạn số tài khoản cho dịch vụ này.',
    CONNECTOR_STORAGE_UNAVAILABLE: 'Bộ mã hóa cục bộ (safeStorage) không khả dụng. Không thể lưu phiên đăng nhập.',
    CONNECTOR_STALE: 'Phiên tìm công cụ đã hết hạn. Hãy thực hiện lại.',
    CONNECTOR_UNKNOWN_TOOL: 'Danh sách công cụ đã chọn không hợp lệ.',
    CONNECTOR_EDIT_BUSY: 'Đang có thao tác lưu khác, hãy thử lại sau giây lát.',
  };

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

  function extractSafeCode(err) {
    const raw = typeof err?.code === 'string' && err.code
      ? err.code
      : (typeof err?.message === 'string' ? err.message : '');
    const match = /\b((?:CONNECTOR|GMAIL|CLOUDFLARE|CONTEXT7|OAUTH|GOOGLE|GITHUB|MCP)_[A-Z0-9_]+)\b/.exec(raw);
    return match ? match[1] : '';
  }

  function friendlyError(err, fallback) {
    const code = extractSafeCode(err);
    return (code && ERROR_MESSAGES[code]) || fallback;
  }

  function targetKeyOf(row) {
    return multiSlotServices.has(row.provider) && row.slot ? `${row.provider}:${row.slot}` : row.provider;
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
      provider.append(el('option', { value }, accessNotes[value] ? `${label} · ${accessNotes[value]}` : label));
    }

    const slotSelect = el('select', { id: 'connectorsSlot', class: 'automations-input', disabled: '' });
    const slotWrap = field('Khe tài khoản', slotSelect);
    slotWrap.hidden = true;

    const gmailClientInfo = el('span', { id: 'connectorsGmailClientInfo', class: 'connector-meta-text' }, 'Chưa nạp tệp Google Desktop OAuth (.json).');
    const gmailImportBtn = el('button', { id: 'connectorsImportGmailClient', class: 'automations-btn', type: 'button' }, 'Chọn tệp OAuth (.json)');
    const gmailClearBtn = el('button', { id: 'connectorsClearGmailClient', class: 'automations-btn is-danger', type: 'button', hidden: '' }, 'Xóa tệp OAuth');
    const googleNote = el('span', { id: 'connectorsGoogleNote', class: 'connector-meta-text', hidden: '' },
      'Dự án Google Cloud của tệp OAuth phải bật Google Drive API, Google Sheets API và Google Docs API. Công cụ có nhãn "ghi" chạy ngay khi đã được cấp, không hỏi lại từng lần; mỗi lần ghi được lưu vào nhật ký.');
    const gmailPanel = el('div', { id: 'connectorsGmailPanel', class: 'connector-subpanel', hidden: '' },
      gmailClientInfo,
      googleNote,
      el('div', { class: 'connector-inline-actions' }, gmailImportBtn, gmailClearBtn));

    const cfTokenBtn = el('button', { id: 'connectorsImportCfToken', class: 'automations-btn', type: 'button' }, 'Nhập token chỉ đọc (.json)');
    const cfPanel = el('div', { id: 'connectorsCloudflarePanel', class: 'connector-subpanel', hidden: '' },
      el('span', { class: 'connector-meta-text' }, 'Đăng nhập qua Cloudflare MCP OAuth (chỉ đọc; chặn execute và mọi thao tác ghi) hoặc chọn tệp token chỉ đọc (.json).'),
      el('div', { class: 'connector-inline-actions' }, cfTokenBtn));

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
    const cancelAuth = el('button', { id: 'connectorsCancelAuth', class: 'automations-btn is-danger', type: 'button', hidden: '' }, 'Hủy xác thực');
    const discover = el('button', { id: 'connectorsDiscover', class: 'automations-btn is-primary', disabled: '' }, 'Tìm công cụ');
    const save = el('button', { id: 'connectorsSave', class: 'automations-btn', disabled: '' }, 'Lưu quyền');

    const dialog = el('dialog', { id: 'connectorsDialog', class: 'af-modal', 'aria-labelledby': title.id, 'aria-modal': 'true' },
      el('div', { class: 'af-modal-header' }, title, close),
      el('div', { class: 'af-modal-body' },
        el('p', { id: 'connectorsScope' }, 'Mọi dự án trong AntiFan dùng chung các quyền này.'),
        field('Dịch vụ', provider),
        slotWrap,
        gmailPanel,
        cfPanel,
        status,
        mcp,
        tools),
      el('div', { class: 'automations-form-actions' }, message, cancelAuth, discover, save));

    let version = 0;
    let draft = null;
    let writing = false;
    let discovering = false;
    let currentRows = [];
    let currentMeta = { safeStorageAvailable: true, gmailClient: { configured: false } };
    const current = request => dialog.open && version === request;

    function notice(text, error = false) {
      message.textContent = text;
      message.classList.toggle('is-error', error);
    }

    function updateDiscoverLabel() {
      if (provider.value === 'google') discover.textContent = 'Đăng nhập Google (Drive/Sheets/Docs)';
      else if (provider.value === 'gmail') discover.textContent = 'Đăng nhập Gmail';
      else if (provider.value === 'cloudflare') discover.textContent = 'Đăng nhập Cloudflare (OAuth)';
      else discover.textContent = 'Tìm công cụ';
    }

    function syncSlotOptions(selectedSlot = '') {
      const p = provider.value;
      const isMulti = multiSlotServices.has(p);
      slotWrap.hidden = !isMulti;
      slotSelect.replaceChildren();
      if (!isMulti) return;
      slotSelect.append(el('option', { value: '' }, 'Thêm tài khoản mới'));
      for (const row of currentRows) {
        if (row.provider !== p || !row.slot) continue;
        const account = row.account ? ` · ${row.account}` : '';
        const label = row.needsReconnect ? `${row.slot}${account} (cần kết nối lại)` : `${row.slot}${account}`;
        slotSelect.append(el('option', { value: row.slot }, `Kết nối lại: ${label}`));
      }
      if (selectedSlot && Array.from(slotSelect.options).some(o => o.value === selectedSlot)) {
        slotSelect.value = selectedSlot;
      } else {
        slotSelect.value = '';
      }
    }

    function syncProviderPanels(selectedSlot = '') {
      const p = provider.value;
      mcp.hidden = p !== 'mcp';
      gmailPanel.hidden = !desktopClientServices.has(p);
      googleNote.hidden = p !== 'google';
      cfPanel.hidden = p !== 'cloudflare';
      syncSlotOptions(selectedSlot);
      updateDiscoverLabel();
      const gm = currentMeta?.gmailClient;
      if (gm?.configured) {
        const hint = gm.clientIdHint ? ` (${gm.clientIdHint})` : '';
        gmailClientInfo.textContent = `Đã nạp Google Desktop OAuth${hint}.`;
        gmailClearBtn.hidden = false;
      } else {
        gmailClientInfo.textContent = 'Chưa nạp tệp Google Desktop OAuth (.json). Chọn tệp 1 lần để đăng nhập Gmail và Google Drive/Sheets/Docs.';
        gmailClearBtn.hidden = true;
      }
    }

    // A ticket belongs to one discovery, including the exact slot/endpoint. Never carry
    // checkmarks across targets, even if the user switches away and back again.
    function resetDraft() {
      version++;
      draft = null;
      tools.hidden = true;
      tools.replaceChildren();
      cancelAuth.hidden = true;
      save.disabled = true;
      save.classList.remove('is-primary');
      discover.classList.add('is-primary');
      discover.disabled = provider.disabled;
      endpoint.removeAttribute('aria-invalid');
      notice('');
      return version;
    }

    async function refreshMeta() {
      try {
        const meta = await api.connectors({ op: 'meta' });
        if (meta && typeof meta === 'object') currentMeta = meta;
      } catch {
        // Older or minimal test backends may not implement `meta`.
      }
    }

    async function loadStatus(feedback = '') {
      status.replaceChildren();
      provider.disabled = endpoint.disabled = slotSelect.disabled = true;
      const request = resetDraft();
      notice('Đang tải quyền…');
      try {
        const rows = await api.connectors({ op: 'status' });
        if (!current(request)) return;
        currentRows = Array.isArray(rows) ? rows : [];
        await refreshMeta();
        if (!current(request)) return;

        status.append(el('strong', {}, currentRows.length ? 'Kết nối hiện tại' : 'Chưa có quyền nào được cấp.'));
        for (const row of currentRows) {
          const name = services[row.provider] || row.provider;
          const isSlot = multiSlotServices.has(row.provider) && Boolean(row.slot);
          const slotBadge = isSlot ? ` [${row.slot}]` : '';
          const key = targetKeyOf(row);
          if (row.needsReconnect && !isSlot) {
            status.append(el('p', { class: 'connector-conflict' }, `${name}: các dự án cũ có quyền khác nhau. Hãy chọn lại công cụ để dùng chung.`));
            continue;
          }
          const actions = [];
          if (isSlot) {
            const reconnect = el('button', {
              class: 'automations-btn', 'data-reconnect': key, 'aria-label': `Kết nối lại ${name}${slotBadge}`,
            }, 'Kết nối lại');
            reconnect.addEventListener('click', () => {
              provider.value = row.provider;
              syncProviderPanels(row.slot);
              void findTools();
            });
            actions.push(reconnect);
          }
          const disconnect = el('button', {
            class: 'automations-btn is-danger', 'data-disconnect': key, 'aria-label': `Ngắt kết nối ${name}${slotBadge}`,
          }, 'Ngắt kết nối');
          disconnect.addEventListener('click', () => apply({
            op: 'disconnect',
            provider: row.provider,
            ...(row.slot ? { slot: row.slot } : {}),
          }));
          actions.push(disconnect);

          const hint = row.provider === 'google'
            ? 'Google Drive/Sheets/Docs nay đăng nhập bằng OAuth riêng (đọc + ghi). Bấm Kết nối lại để đăng nhập.'
            : 'Bấm Kết nối lại để đăng nhập lại.';
          const summary = row.needsReconnect
            ? el('p', { class: 'connector-conflict', 'data-needs-reconnect': key },
              `${name}${slotBadge}`, ...(row.account ? [' · ', el('bdi', {}, row.account)] : []), `: cần kết nối lại. ${hint}`)
            : el('details', {},
              el('summary', {}, `${name}${slotBadge} · ${row.tools.length} công cụ`, el('bdi', {}, row.account)),
              el('code', {}, row.tools.map(tool => (tool.write ? `${tool.name} (ghi)` : tool.name)).join(', ')));
          status.append(el('div', { class: 'connector-binding' }, summary, el('div', { class: 'connector-row-actions' }, ...actions)));
        }
        discover.disabled = provider.disabled = endpoint.disabled = slotSelect.disabled = false;
        syncProviderPanels(slotSelect.value);
        notice(feedback);
      } catch {
        if (current(request)) notice(`${feedback} Không tải được quyền. Đóng rồi mở lại để thử lại.`.trim(), true);
      }
    }

    function updateSelection() {
      const count = tools.querySelectorAll('input[name="allowed"]:checked').length;
      const missingCfAccount = Boolean(draft?.needsAccountSelection);
      save.disabled = !draft || !count || missingCfAccount;
      if (missingCfAccount) {
        notice('Hãy chọn tài khoản Cloudflare cần ghim và chọn ít nhất một công cụ.');
      } else {
        notice(count ? `Đã chọn ${count} công cụ.` : 'Chọn ít nhất một công cụ.');
      }
    }

    function renderDiscoveryResult(target, result) {
      tools.replaceChildren();
      const slotTag = result.slot ? ` [${result.slot}]` : '';
      const legend = el('legend', { tabindex: '-1' },
        target.provider === 'mcp' ? 'Máy chủ: ' : `Tài khoản${slotTag}: `,
        el('bdi', {}, result.account));
      tools.append(legend);

      const existingKey = result.slot ? `${target.provider}:${result.slot}` : target.provider;
      if (status.querySelector(`[data-disconnect="${existingKey}"]`)) {
        tools.append(el('p', {}, 'Khi lưu, lựa chọn mới sẽ thay thế quyền của kết nối này cho tất cả dự án.'));
      }

      draft = {
        ...target,
        ...(result.slot ? { slot: result.slot } : {}),
        ticket: result.ticket,
        needsAccountSelection: Boolean(result.needsAccountSelection),
      };

      const toolsList = el('div', { class: 'connectors-tools-list' });
      function renderToolCheckboxes(toolSpecs) {
        const previouslyChecked = new Set(
          Array.from(toolsList.querySelectorAll('input[name="allowed"]:checked')).map(input => input.value),
        );
        toolsList.replaceChildren();
        for (const tool of Array.isArray(toolSpecs) ? toolSpecs : []) {
          const checkbox = el('input', { type: 'checkbox', name: 'allowed', value: tool.name });
          if (previouslyChecked.has(tool.name)) checkbox.checked = true;
          toolsList.append(el('label', {}, checkbox, el('span', {}, el('code', {}, tool.name),
            ...(tool.write ? [el('em', { class: 'connector-tool-write' }, 'ghi')] : []),
            el('bdi', {}, tool.description))));
        }
      }

      if (target.provider === 'cloudflare' && result.needsAccountSelection && Array.isArray(result.accounts) && result.accounts.length > 1) {
        const cfAccSelect = el('select', { id: 'connectorsCfAccount', class: 'automations-input' },
          el('option', { value: '' }, '— Chọn tài khoản Cloudflare cần ghim —'),
          ...result.accounts.map(acc => el('option', { value: acc.id }, `${acc.name} (${acc.id.slice(0, 4)}…${acc.id.slice(-4)})`)));
        cfAccSelect.addEventListener('change', async () => {
          const accountId = cfAccSelect.value;
          if (!accountId || !draft?.slot) {
            if (draft) draft.needsAccountSelection = true;
            updateSelection();
            return;
          }
          const activeTicket = draft.ticket;
          try {
            const pinned = await api.connectors({
              op: 'selectCloudflareAccount',
              slot: draft.slot,
              ticket: activeTicket,
              accountId,
            });
            if (!draft || draft.ticket !== activeTicket) return;
            draft.needsAccountSelection = false;
            legend.replaceChildren(`Tài khoản [${draft.slot}]: `, el('bdi', {}, pinned.account));
            if (Array.isArray(pinned.tools)) {
              renderToolCheckboxes(pinned.tools);
            }
            updateSelection();
          } catch (err) {
            notice(friendlyError(err, 'Không ghim được tài khoản Cloudflare.'), true);
          }
        });
        tools.append(field('Tài khoản Cloudflare cần ghim', cfAccSelect));
      }

      renderToolCheckboxes(result.tools);
      tools.append(toolsList);
      tools.hidden = false;
      discover.classList.remove('is-primary');
      save.classList.add('is-primary');
      updateSelection();
      if (document.activeElement === message) legend.focus();
    }

    async function findTools(mode = 'default') {
      if (discover.disabled || discovering) return;
      const request = resetDraft();
      const target = { provider: provider.value };
      if (multiSlotServices.has(target.provider) && slotSelect.value) {
        target.slot = slotSelect.value;
      }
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
      const isOAuth = mode === 'default' && oauthServices.has(target.provider);
      notice(isOAuth
        ? 'Đang mở trình duyệt hệ thống để xác nhận quyền… Bạn có thể bấm Hủy xác thực bất cứ lúc nào.'
        : 'Đang tìm công cụ…');
      message.focus();
      discovering = true;
      discover.disabled = true;
      cfTokenBtn.disabled = true;
      gmailImportBtn.disabled = true;
      if (isOAuth) cancelAuth.hidden = false;

      try {
        const result = mode === 'cf-token'
          ? await api.connectors({ op: 'importCloudflareToken', ...(target.slot ? { slot: target.slot } : {}) })
          : await api.connectors({ op: 'discover', ...target });
        if (!current(request)) return;
        if (result?.cancelled) {
          notice('Đã hủy chọn tệp.');
          return;
        }
        if (!result?.tools?.length) {
          notice('Dịch vụ không có công cụ nào.');
          return;
        }
        renderDiscoveryResult(target, result);
      } catch (err) {
        if (current(request)) {
          const fallback = target.provider === 'mcp'
            ? 'Không tìm được công cụ. Kiểm tra máy chủ và URL MCP.'
            : 'Không tìm được công cụ. Kiểm tra đăng nhập rồi thử lại.';
          notice(friendlyError(err, fallback), true);
        }
      } finally {
        discovering = false;
        if (current(request)) {
          cancelAuth.hidden = true;
          discover.disabled = false;
          cfTokenBtn.disabled = false;
          gmailImportBtn.disabled = false;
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
      } catch (err) {
        if (current(request)) {
          const fallback = saving
            ? 'Không lưu được quyền. Tìm lại công cụ rồi thử lại.'
            : 'Không ngắt được kết nối. Hãy thử lại.';
          notice(friendlyError(err, fallback), true);
          provider.disabled = endpoint.disabled = slotSelect.disabled = discover.disabled = false;
          gmailImportBtn.disabled = gmailClearBtn.disabled = cfTokenBtn.disabled = false;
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

    gmailImportBtn.addEventListener('click', async () => {
      if (writing || discovering) return;
      notice('Đang mở hộp thoại chọn tệp OAuth (.json)…');
      try {
        const res = await api.connectors({ op: 'importGmailClient' });
        if (!dialog.open) return;
        if (res?.cancelled) {
          notice('Đã hủy chọn tệp OAuth.');
          return;
        }
        await refreshMeta();
        syncProviderPanels(slotSelect.value);
        notice('Đã nạp tệp Google Desktop OAuth thành công.');
      } catch (err) {
        if (dialog.open) notice(friendlyError(err, 'Không nạp được tệp Google Desktop OAuth.'), true);
      }
    });

    gmailClearBtn.addEventListener('click', async () => {
      if (writing || discovering) return;
      try {
        await api.connectors({ op: 'clearGmailClient' });
        if (!dialog.open) return;
        await refreshMeta();
        syncProviderPanels(slotSelect.value);
        notice('Đã xóa tệp cấu hình OAuth Desktop.');
      } catch (err) {
        if (dialog.open) notice(friendlyError(err, 'Không xóa được tệp cấu hình OAuth.'), true);
      }
    });

    cfTokenBtn.addEventListener('click', () => {
      void findTools('cf-token');
    });

    cancelAuth.addEventListener('click', async () => {
      if (!discovering) return;
      cancelAuth.hidden = true;
      try {
        await api.connectors({
          op: 'cancelDiscover',
          provider: provider.value,
          ...(slotSelect.value ? { slot: slotSelect.value } : {}),
        });
      } catch {
        // ignore cancel races
      }
      resetDraft();
      notice('Đã hủy xác thực. Chưa có quyền nào được lưu.');
    });

    provider.addEventListener('change', () => {
      endpoint.value = '';
      syncProviderPanels('');
      resetDraft();
    });
    slotSelect.addEventListener('change', resetDraft);
    endpoint.addEventListener('input', resetDraft);
    tools.addEventListener('change', updateSelection);
    discover.addEventListener('click', () => { void findTools('default'); });
    save.addEventListener('click', () => {
      if (!draft || draft.provider !== provider.value || draft.needsAccountSelection ||
          (draft.provider === 'mcp' && draft.endpoint !== endpoint.value)) return;
      const allowed = Array.from(tools.querySelectorAll('input[name="allowed"]:checked'), input => input.value);
      if (allowed.length) {
        void apply({
          op: 'save',
          provider: draft.provider,
          ...(draft.slot ? { slot: draft.slot } : {}),
          ticket: draft.ticket,
          allowed,
        });
      }
    });
    close.addEventListener('click', () => dialog.close());
    dialog.addEventListener('cancel', event => { if (writing) event.preventDefault(); });
    dialog.addEventListener('close', () => {
      if (discovering) {
        void Promise.resolve(api.connectors({ op: 'cancelDiscover', provider: provider.value })).catch(() => undefined);
      }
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
