/**
 * Native chat pane: a real input box backed by an ACP agent in the main process.
 *
 * The composer is local — a keystroke appends to the textarea and never waits on the agent,
 * which is the whole point of this pane next to the PTY terminal. Only a submitted prompt
 * crosses IPC; the answer streams back as `chunk` events.
 *
 * Loaded before standalone.js; standalone.js calls `AntifanChatPane.mount({...})` once the
 * shell scope (workspace path, project id) is known.
 */
var exports = exports || {};
var module = { exports: exports };
'use strict';

(function () {
  const api = window.antifanStandalone;
  let mounted = false;
  let isOpen = false;
  let getScope = () => ({ chatId: 'default', cwd: '' });
  let hooks = { beforeOpen: null, afterClose: null };
  let activeChatId = '';
  let activeCwd = '';
  let busy = false;
  let unsubscribe = null;
  let streamingEl = null;

  const els = {};

  function el(id) {
    return document.getElementById(id);
  }

  function setStatus(text, tone) {
    if (!els.status) return;
    els.status.textContent = text || '';
    els.status.dataset.tone = tone || '';
  }

  function scrollToBottom() {
    if (!els.transcript) return;
    els.transcript.scrollTop = els.transcript.scrollHeight;
  }

  function appendBubble(role, text) {
    if (!els.transcript) return null;
    els.emptyRow?.remove();
    const row = document.createElement('div');
    row.className = 'chat-row is-' + role;
    const bubble = document.createElement('div');
    bubble.className = 'chat-bubble';
    bubble.textContent = text;
    row.appendChild(bubble);
    els.transcript.appendChild(row);
    scrollToBottom();
    return bubble;
  }

  function setBusy(next) {
    busy = next;
    if (els.send) els.send.disabled = next;
    if (els.cancel) els.cancel.disabled = !next;
    if (els.composer) els.composer.setAttribute('aria-busy', next ? 'true' : 'false');
  }

  function onChatEvent(event) {
    if (!event || typeof event !== 'object') return;
    if (event.chatId !== activeChatId) return;
    if (event.type === 'status') {
      if (event.status === 'busy') {
        setBusy(true);
        setStatus('Đang xử lý…', 'busy');
      } else if (event.status === 'ready') {
        setBusy(false);
        setStatus('Sẵn sàng', 'ready');
      } else if (event.status === 'starting') {
        setStatus('Đang khởi động agent…', 'busy');
      } else if (event.status === 'error') {
        setBusy(false);
        setStatus(event.error || 'Agent lỗi', 'error');
      } else if (event.status === 'closed') {
        setBusy(false);
        setStatus('Đã đóng', '');
      }
      return;
    }
    if (event.type === 'chunk') {
      if (event.kind !== 'agent_message_chunk') return;
      if (!streamingEl) streamingEl = appendBubble('assistant', '');
      if (streamingEl) {
        streamingEl.textContent += event.text;
        scrollToBottom();
      }
      return;
    }
    if (event.type === 'turn') {
      const turn = event.turn;
      if (!turn) return;
      if (turn.role === 'assistant') {
        if (streamingEl) {
          streamingEl.textContent = turn.text;
          streamingEl = null;
        } else {
          appendBubble('assistant', turn.text);
        }
        scrollToBottom();
      }
    }
  }

  function resetTranscript() {
    if (!els.transcript) return;
    els.transcript.textContent = '';
    streamingEl = null;
    const empty = document.createElement('div');
    empty.className = 'chat-empty';
    empty.id = 'chatEmpty';
    empty.textContent = 'Hỏi agent trực tiếp — phím gõ không đi qua terminal.';
    els.transcript.appendChild(empty);
    els.emptyRow = empty;
  }

  async function ensureSession() {
    const scope = getScope() || {};
    const chatId = String(scope.chatId || 'default');
    const cwd = String(scope.cwd || '');
    if (!cwd) {
      setStatus('Chưa có workspace — chọn thư mục trước.', 'error');
      return false;
    }
    if (chatId === activeChatId && cwd === activeCwd) return true;
    if (activeChatId) {
      try {
        await api?.chatClose?.(activeChatId);
      } catch {}
    }
    activeChatId = chatId;
    activeCwd = cwd;
    resetTranscript();
    setBusy(false);
    setStatus('Đang mở phiên chat…', 'busy');
    const reply = await api?.chatOpen?.(chatId, cwd);
    if (!reply || reply.ok !== true) {
      setStatus((reply && reply.message) || 'Không mở được phiên chat.', 'error');
      return false;
    }
    if (reply.snapshot?.status === 'ready') setStatus('Sẵn sàng', 'ready');
    return true;
  }

  async function submit() {
    if (!els.composer || busy) return;
    const text = els.composer.value.trim();
    if (!text) return;
    if (!(await ensureSession())) return;
    // Local echo first: the user line appears before the agent has been asked.
    els.composer.value = '';
    appendBubble('user', text);
    streamingEl = null;
    setStatus('Đang xử lý…', 'busy');
    const reply = await api?.chatSend?.(activeChatId, text);
    if (!reply || reply.ok !== true) {
      setBusy(false);
      setStatus((reply && reply.message) || 'Gửi thất bại', 'error');
      return;
    }
    if (reply.snapshot?.status === 'ready') setBusy(false);
  }

  async function cancel() {
    if (!busy || !activeChatId) return;
    await api?.chatCancel?.(activeChatId);
    setStatus('Đã yêu cầu dừng…', 'busy');
  }

  function mountDom() {
    els.panel = el('chatPanel');
    els.transcript = el('chatTranscript');
    els.composer = el('chatComposer');
    els.send = el('chatSend');
    els.cancel = el('chatCancel');
    els.status = el('chatStatus');
    els.button = el('btnChatTab');
    mounted = Boolean(els.panel && els.composer);
  }

  function open() {
    if (!mounted) return;
    if (isOpen) {
      els.composer?.focus();
      return;
    }
    if (typeof hooks.beforeOpen === 'function') hooks.beforeOpen();
    isOpen = true;
    els.panel.hidden = false;
    els.button?.classList.add('is-active');
    els.button?.setAttribute('aria-selected', 'true');
    setBusy(false);
    if (els.cancel) els.cancel.disabled = true;
    if (!els.transcript?.children.length) resetTranscript();
    void ensureSession();
    els.composer?.focus();
  }

  function close() {
    if (!mounted || !isOpen) return;
    isOpen = false;
    els.panel.hidden = true;
    els.button?.classList.remove('is-active');
    els.button?.setAttribute('aria-selected', 'false');
    if (typeof hooks.afterClose === 'function') hooks.afterClose();
  }

  function bind() {
    els.button?.addEventListener('click', () => {
      if (isOpen) close();
      else open();
    });
    el('chatClose')?.addEventListener('click', close);
    els.send?.addEventListener('click', () => void submit());
    el('chatComposerForm')?.addEventListener('submit', (event) => {
      event.preventDefault();
      void submit();
    });
    els.cancel?.addEventListener('click', () => void cancel());
    els.composer?.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        void submit();
      }
    });
    window.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && isOpen) {
        event.preventDefault();
        close();
      }
    });
    unsubscribe?.();
    unsubscribe = api?.onChatEvent ? api.onChatEvent(onChatEvent) : null;
  }

  window.AntifanChatPane = {
    /**
     * @param {{
     *   getScope?: () => ({ chatId?: string, cwd?: string }),
     *   beforeOpen?: () => void,
     *   afterClose?: () => void,
     * }} options
     */
    mount(options) {
      if (typeof options?.getScope === 'function') getScope = options.getScope;
      hooks = {
        beforeOpen: typeof options?.beforeOpen === 'function' ? options.beforeOpen : null,
        afterClose: typeof options?.afterClose === 'function' ? options.afterClose : null,
      };
      mountDom();
      if (!mounted) return false;
      bind();
      return true;
    },
    open,
    close,
    isOpen: () => isOpen,
  };
})();
