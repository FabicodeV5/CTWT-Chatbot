(() => {
  const STORAGE_KEY = 'ctwt_inbox_session_v1';
  const ALERTS_KEY = 'ctwt_inbox_alerts_v1';
  const BASE_TITLE = 'CTWT Shared WhatsApp Inbox';
  const POLL_MS = 3000;

  const audioBlobCache = new Map();
  const imageBlobCache = new Map();
  const docBlobCache = new Map();

  const state = {
    session: null,
    conversations: [],
    selectedId: null,
    activeConversation: null,
    messages: [],
    filter: 'all',
    search: '',
    pollTimer: null,
    isSending: false,
    alertsEnabled: localStorage.getItem(ALERTS_KEY) === 'true',
    hasLoadedOnce: false,
    knownTimestamps: new Map(),
    audioCtx: null,
  };

  const els = {
    loginView: document.getElementById('login-view'),
    appView: document.getElementById('app-view'),
    loginForm: document.getElementById('login-form'),
    emailInput: document.getElementById('email-input'),
    passwordInput: document.getElementById('password-input'),
    loginError: document.getElementById('login-error'),
    loginBtn: document.getElementById('login-btn'),
    syncStatus: document.getElementById('sync-status'),
    alertsBtn: document.getElementById('alerts-btn'),
    staffBadge: document.getElementById('staff-badge'),
    logoutBtn: document.getElementById('logout-btn'),
    searchInput: document.getElementById('search-input'),
    filterBtns: Array.from(document.querySelectorAll('.filter-btn')),
    convList: document.getElementById('conversation-list'),
    emptyState: document.getElementById('empty-state'),
    chatContainer: document.getElementById('chat-container'),
    chatName: document.getElementById('chat-customer-name'),
    chatMeta: document.getElementById('chat-customer-meta'),
    chatModeBadge: document.getElementById('chat-mode-badge'),
    toggleModeBtn: document.getElementById('toggle-mode-btn'),
    messageList: document.getElementById('message-list'),
    replyForm: document.getElementById('reply-form'),
    pauseBotCheckbox: document.getElementById('pause-bot-checkbox'),
    replyStatus: document.getElementById('reply-status'),
    replyInput: document.getElementById('reply-input'),
    sendBtn: document.getElementById('send-btn'),
  };

  function ensureAudioContext() {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return null;
    if (!state.audioCtx) state.audioCtx = new AudioCtx();
    if (state.audioCtx.state === 'suspended') {
      state.audioCtx.resume().catch(() => {});
    }
    return state.audioCtx;
  }

  function playNotificationChime() {
    const ctx = ensureAudioContext();
    if (!ctx) return;
    const now = ctx.currentTime;
    const notes = [880, 1174.66];
    notes.forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, now + idx * 0.11);
      gain.gain.setValueAtTime(0.0001, now + idx * 0.11);
      gain.gain.exponentialRampToValueAtTime(0.14, now + idx * 0.11 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + idx * 0.11 + 0.16);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + idx * 0.11);
      osc.stop(now + idx * 0.11 + 0.18);
    });
  }

  function showDesktopNotification(conv) {
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    const title = conv.customer_name || conv.wa_user_id || 'New WhatsApp Message';
    const body = conv.last_message_preview || 'New incoming message';
    const notif = new Notification(title, {
      body,
      tag: `ctwt-${conv.id}`,
      renotify: true,
    });
    notif.onclick = () => {
      window.focus();
      selectConversation(conv.id);
      notif.close();
    };
  }

  function updateAlertsButton() {
    if (!els.alertsBtn) return;
    const blocked = 'Notification' in window && Notification.permission === 'denied';
    if (state.alertsEnabled) {
      els.alertsBtn.textContent = blocked ? 'Sound: On (Popups Blocked)' : 'Alerts: On';
      els.alertsBtn.classList.add('alerts-on');
    } else {
      els.alertsBtn.textContent = 'Alerts: Off';
      els.alertsBtn.classList.remove('alerts-on');
    }
  }

  function updateDocumentTitle() {
    const totalUnread = state.conversations.reduce((sum, c) => sum + (Number(c.unread_count) || 0), 0);
    document.title = totalUnread > 0 ? `(${totalUnread}) ${BASE_TITLE}` : BASE_TITLE;
  }

  function saveSession(session) {
    state.session = session;
    if (session) localStorage.setItem(STORAGE_KEY, JSON.stringify(session));
    else localStorage.removeItem(STORAGE_KEY);
  }

  function loadSession() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch { return null; }
  }

  async function refreshAccessToken() {
    if (!state.session?.refreshToken) return false;
    const res = await fetch('/auth/refresh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken: state.session.refreshToken }),
    });
    if (!res.ok) return false;
    const data = await res.json();
    saveSession({
      ...state.session,
      accessToken: data.accessToken,
      refreshToken: data.refreshToken || state.session.refreshToken,
      expiresAt: data.expiresAt ?? null,
    });
    return true;
  }

  async function apiFetch(path, options = {}, retried = false) {
    const headers = {
      ...(options.headers || {}),
      Authorization: `Bearer ${state.session?.accessToken || ''}`,
    };
    if (options.body && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
    const res = await fetch(path, { ...options, headers });
    if (res.status === 401 && !retried) {
      const refreshed = await refreshAccessToken();
      if (refreshed) return apiFetch(path, options, true);
      signOut();
      throw new Error('Session expired');
    }
    return res;
  }

  function formatTime(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const now = new Date();
    return d.toDateString() === now.toDateString()
      ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      : d.toLocaleDateString([], { month: 'short', day: 'numeric' });
  }

  function showLogin(errorMsg = '') {
    document.documentElement.classList.remove('has-session-token');
    stopPolling();
    document.title = BASE_TITLE;
    els.appView.classList.add('hidden');
    els.loginView.classList.remove('hidden');
    if (errorMsg) {
      els.loginError.textContent = errorMsg;
      els.loginError.classList.remove('hidden');
    } else {
      els.loginError.classList.add('hidden');
    }
  }

  function showApp() {
    els.loginView.classList.add('hidden');
    els.appView.classList.remove('hidden');
    const s = state.session?.staff;
    els.staffBadge.textContent = s ? `${s.fullName} (${s.role})` : '';
    updateAlertsButton();
    startPolling();
  }

  function signOut() {
    saveSession(null);
    state.conversations = [];
    state.selectedId = null;
    state.activeConversation = null;
    state.messages = [];
    state.hasLoadedOnce = false;
    state.knownTimestamps.clear();
    showLogin();
  }

  function renderConversations() {
    const list = els.convList;
    list.textContent = '';
    const filtered = state.conversations.filter((c) => {
      if (state.filter === 'unread' && !(c.unread_count > 0)) return false;
      if (state.filter === 'human' && c.mode !== 'human') return false;
      if (state.filter === 'bot' && c.mode === 'human') return false;
      return true;
    });
    if (filtered.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'conv-item';
      empty.textContent = 'No conversations match this filter.';
      list.appendChild(empty);
      return;
    }
    for (const c of filtered) {
      const item = document.createElement('div');
      item.className = `conv-item${c.id === state.selectedId ? ' active' : ''}`;
      item.addEventListener('click', () => selectConversation(c.id));

      const top = document.createElement('div');
      top.className = 'conv-top';
      const name = document.createElement('div');
      name.className = 'conv-name';
      name.textContent = c.customer_name || c.wa_user_id;
      const time = document.createElement('div');
      time.className = 'conv-time';
      time.textContent = formatTime(c.last_message_at || c.created_at);
      top.append(name, time);

      const previewRow = document.createElement('div');
      previewRow.className = 'conv-preview-row';
      const preview = document.createElement('div');
      preview.className = 'conv-preview';
      const prefix = c.last_message_sender === 'staff' ? 'Staff: ' : c.last_message_sender === 'bot' ? 'Bot: ' : '';
      preview.textContent = `${prefix}${c.last_message_preview || 'No messages yet'}`;
      previewRow.appendChild(preview);

      if (c.unread_count > 0) {
        const badge = document.createElement('span');
        badge.className = 'unread-badge';
        badge.textContent = String(c.unread_count);
        previewRow.appendChild(badge);
      }

      const tags = document.createElement('div');
      tags.className = 'conv-tags';
      const modeTag = document.createElement('span');
      const isHuman = c.mode === 'human';
      modeTag.className = `mini-pill ${isHuman ? 'human' : 'bot'}`;
      modeTag.textContent = isHuman ? 'Human' : 'Bot';
      tags.appendChild(modeTag);

      if (c.assigned_staff_name) {
        const agentTag = document.createElement('span');
        agentTag.className = 'mini-pill agent';
        agentTag.textContent = c.assigned_staff_name;
        tags.appendChild(agentTag);
      }

      item.append(top, previewRow, tags);
      list.appendChild(item);
    }
  }

  function renderChatHeader() {
    const c = state.activeConversation;
    if (!c) return;
    els.chatName.textContent = c.customer_name || c.wa_user_id;
    const assigned = c.assigned_staff_name ? ` • Last advisor: ${c.assigned_staff_name}` : '';
    els.chatMeta.textContent = `WhatsApp: ${c.wa_user_id}${assigned}`;
    const isHuman = c.mode === 'human';
    els.chatModeBadge.textContent = isHuman ? 'Human Mode (Bot Paused)' : 'AI Bot Active';
    els.chatModeBadge.className = `mode-pill ${isHuman ? 'human' : 'bot'}`;
    els.toggleModeBtn.textContent = isHuman ? 'Resume AI Bot' : 'Pause Bot (Take Over)';
  }

  function renderMessages(scrollToBottom = false) {
    const list = els.messageList;
    const wasNearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 80;
    const convId = String(state.activeConversation?.id || '');
    if (list.dataset.convId !== convId) {
      list.textContent = '';
      list.dataset.convId = convId;
    }
    const existingRows = new Map();
    for (const child of Array.from(list.children)) {
      if (child.dataset && child.dataset.msgKey) {
        existingRows.set(child.dataset.msgKey, child);
      }
    }
    const seenKeys = new Set();
    let cursorNode = list.firstElementChild;
    for (let idx = 0; idx < state.messages.length; idx++) {
      const m = state.messages[idx];
      const msgKey = String(
        m.id ||
        m.whatsapp_message_id ||
        `${m.created_at || ''}_${m.sender || ''}_${idx}`
      );
      const msgSig = `${m.body || m.content || ''}|${m.tool_calls?.transcript || ''}|${m.tool_calls?.mediaId || ''}`;
      seenKeys.add(msgKey);
      const prevRow = existingRows.get(msgKey);
      const activeAudio = prevRow ? prevRow.querySelector('audio') : null;
      if (prevRow && (prevRow.dataset.msgSig === msgSig || (activeAudio && !activeAudio.paused))) {
        if (prevRow === cursorNode) {
          cursorNode = cursorNode.nextElementSibling;
        } else {
          list.insertBefore(prevRow, cursorNode);
        }
        continue;
      }
      if (prevRow) {
        if (prevRow === cursorNode) {
          cursorNode = cursorNode.nextElementSibling;
        }
        if (prevRow.parentNode === list) {
          list.removeChild(prevRow);
        }
        existingRows.delete(msgKey);
      }
      const senderType = m.sender === 'customer' ? 'customer' : m.sender === 'bot' ? 'bot' : 'staff';
      const dir = m.direction === 'in' || senderType === 'customer' ? 'in' : 'out';
      const row = document.createElement('div');
      row.className = `msg-row ${dir} ${senderType}`;
      row.dataset.msgKey = msgKey;
      row.dataset.msgSig = msgSig;
      const meta = document.createElement('div');
      meta.className = 'msg-meta';
      const tag = document.createElement('span');
      tag.className = 'sender-tag';
      tag.textContent = senderType === 'customer'
        ? (state.activeConversation?.customer_name || 'Customer')
        : senderType === 'bot' ? 'AI Bot' : `Staff: ${m.staff_name || 'Advisor'}`;
      const time = document.createElement('span');
      time.textContent = formatTime(m.created_at);
      meta.append(tag, time);
      const bubble = document.createElement('div');
      bubble.className = 'msg-bubble';

      const mediaId = m.tool_calls?.mediaType === 'audio' ? m.tool_calls?.mediaId : null;
      if (mediaId) {
        const audioWrap = document.createElement('div');
        audioWrap.className = 'audio-msg-wrap';

        if (audioBlobCache.has(mediaId)) {
          const audioEl = document.createElement('audio');
          audioEl.controls = true;
          audioEl.preload = 'auto';
          audioEl.className = 'wa-audio-player';
          audioEl.src = audioBlobCache.get(mediaId);
          audioWrap.appendChild(audioEl);
        } else {
          const loadBtn = document.createElement('button');
          loadBtn.type = 'button';
          loadBtn.className = 'btn-audio-load';
          loadBtn.textContent = '▶ Play voice note';
          loadBtn.addEventListener('click', async () => {
            loadBtn.disabled = true;
            loadBtn.textContent = 'Loading audio...';
            try {
              const res = await apiFetch(`/crm/media/${encodeURIComponent(mediaId)}`);
              if (!res.ok) throw new Error('Audio unavailable');
              const arrayBuf = await res.arrayBuffer();
              const cleanMime = (res.headers.get('content-type') || 'audio/ogg').split(';')[0].trim();
              const blob = new Blob([arrayBuf], { type: cleanMime || 'audio/ogg' });
              const blobUrl = URL.createObjectURL(blob);
              audioBlobCache.set(mediaId, blobUrl);
              const audioEl = document.createElement('audio');
              audioEl.controls = true;
              audioEl.preload = 'auto';
              audioEl.className = 'wa-audio-player';
              audioEl.src = blobUrl;
              loadBtn.replaceWith(audioEl);
              audioEl.play().catch(() => {});
            } catch {
              loadBtn.disabled = false;
              loadBtn.textContent = 'Failed to load audio (retry)';
            }
          });
          audioWrap.appendChild(loadBtn);
        }
        if (m.tool_calls?.transcript) {
          const trEl = document.createElement('div');
          trEl.className = 'wa-image-caption';
          trEl.textContent = '📝 "' + m.tool_calls.transcript + '"';
          audioWrap.appendChild(trEl);
        }
        bubble.appendChild(audioWrap);
      } else if (m.tool_calls?.mediaType === 'image' && m.tool_calls?.mediaId) {
        const imgMediaId = m.tool_calls.mediaId;
        const imgWrap = document.createElement('div');
        imgWrap.className = 'image-msg-wrap';

        const renderImg = (blobUrl) => {
          imgWrap.textContent = '';
          const link = document.createElement('a');
          link.href = blobUrl;
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
          const img = document.createElement('img');
          img.src = blobUrl;
          img.alt = m.tool_calls?.caption || 'WhatsApp image';
          img.className = 'wa-image-preview';
          link.appendChild(img);
          imgWrap.appendChild(link);
          if (m.tool_calls?.caption) {
            const cap = document.createElement('div');
            cap.className = 'wa-image-caption';
            cap.textContent = m.tool_calls.caption;
            imgWrap.appendChild(cap);
          }
        };

        if (imageBlobCache.has(imgMediaId)) {
          renderImg(imageBlobCache.get(imgMediaId));
        } else {
          const placeholder = document.createElement('div');
          placeholder.className = 'wa-image-loading';
          placeholder.textContent = 'Loading image...';
          imgWrap.appendChild(placeholder);

          apiFetch(`/crm/media/${encodeURIComponent(imgMediaId)}`)
            .then((res) => {
              if (!res.ok) throw new Error('Image unavailable');
              return res.blob();
            })
            .then((blob) => {
              const blobUrl = URL.createObjectURL(blob);
              imageBlobCache.set(imgMediaId, blobUrl);
              renderImg(blobUrl);
            })
            .catch(() => {
              placeholder.textContent = 'Failed to load image';
            });
        }
        bubble.appendChild(imgWrap);
      } else if (m.tool_calls?.mediaType === 'document' && m.tool_calls?.mediaId) {
        const docMediaId = m.tool_calls.mediaId;
        const docFilename = m.tool_calls.filename || 'Document.pdf';
        const docMime = m.tool_calls.mimeType || 'application/pdf';

        const docWrap = document.createElement('div');
        docWrap.className = 'doc-msg-wrap';

        const card = document.createElement('div');
        card.className = 'doc-msg-card';

        const badge = document.createElement('div');
        badge.className = 'doc-msg-badge';
        badge.textContent = docFilename.toLowerCase().endsWith('.pdf') ? 'PDF' : 'DOC';

        const cardBody = document.createElement('div');
        cardBody.className = 'doc-msg-body';

        const titleEl = document.createElement('div');
        titleEl.className = 'doc-msg-title';
        titleEl.textContent = docFilename;

        const actionsEl = document.createElement('div');
        actionsEl.className = 'doc-msg-actions';

        const renderDocLinks = (blobUrl) => {
          actionsEl.textContent = '';
          const openLink = document.createElement('a');
          openLink.href = blobUrl;
          openLink.target = '_blank';
          openLink.rel = 'noopener noreferrer';
          openLink.className = 'doc-action-link';
          openLink.textContent = 'Open PDF';

          const dlLink = document.createElement('a');
          dlLink.href = blobUrl;
          dlLink.download = docFilename;
          dlLink.className = 'doc-action-link secondary';
          dlLink.textContent = 'Download';

          actionsEl.append(openLink, dlLink);
        };

        if (docBlobCache.has(docMediaId)) {
          renderDocLinks(docBlobCache.get(docMediaId));
        } else {
          const loadBtn = document.createElement('button');
          loadBtn.type = 'button';
          loadBtn.className = 'doc-action-btn';
          loadBtn.textContent = '📄 Load PDF';
          loadBtn.addEventListener('click', async () => {
            loadBtn.disabled = true;
            loadBtn.textContent = 'Loading PDF...';
            try {
              const res = await apiFetch(`/crm/media/${encodeURIComponent(docMediaId)}`);
              if (!res.ok) throw new Error('PDF unavailable');
              const buf = await res.arrayBuffer();
              const pdfBlob = new Blob([buf], { type: docMime });
              const blobUrl = URL.createObjectURL(pdfBlob);
              docBlobCache.set(docMediaId, blobUrl);
              renderDocLinks(blobUrl);
            } catch {
              loadBtn.disabled = false;
              loadBtn.textContent = 'Retry PDF';
            }
          });
          actionsEl.appendChild(loadBtn);
        }

        cardBody.append(titleEl, actionsEl);
        card.append(badge, cardBody);
        docWrap.appendChild(card);

        if (m.tool_calls?.caption) {
          const cap = document.createElement('div');
          cap.className = 'wa-image-caption';
          cap.textContent = m.tool_calls.caption;
          docWrap.appendChild(cap);
        }

        bubble.appendChild(docWrap);
      } else {
        bubble.textContent = m.body || '';
      }
      row.append(meta, bubble);
      list.insertBefore(row, cursorNode);
    }
    for (const [k, oldEl] of existingRows.entries()) {
      if (!seenKeys.has(k) && oldEl.parentNode === list) {
        list.removeChild(oldEl);
      }
    }
    if (scrollToBottom || wasNearBottom) list.scrollTop = list.scrollHeight;
  }

  function notifyForNewCustomerMessages(conversations) {
    const newlyArrived = [];
    for (const c of conversations) {
      const ts = c.last_message_at || c.created_at || '';
      const prevTs = state.knownTimestamps.get(c.id);
      if (state.hasLoadedOnce && c.last_message_sender === 'customer' && ts && ts !== prevTs) {
        newlyArrived.push(c);
      }
      if (ts) state.knownTimestamps.set(c.id, ts);
    }
    state.hasLoadedOnce = true;

    if (!state.alertsEnabled || newlyArrived.length === 0) return;

    playNotificationChime();
    for (const conv of newlyArrived) {
      if (document.hidden || conv.id !== state.selectedId) {
        showDesktopNotification(conv);
      }
    }
  }

  async function fetchConversations() {
    const q = state.search ? `&q=${encodeURIComponent(state.search)}` : '';
    const res = await apiFetch(`/crm/conversations?limit=60${q}`);
    if (!res.ok) return;
    const data = await res.json();
    state.conversations = data.conversations || [];
    if (!state.search) {
      notifyForNewCustomerMessages(state.conversations);
    }
    updateDocumentTitle();
    renderConversations();
  }

  async function fetchMessages(conversationId, scroll = false) {
    if (!conversationId) return;
    const res = await apiFetch(`/crm/conversations/${encodeURIComponent(conversationId)}/messages?limit=150`);
    if (!res.ok) return;
    const data = await res.json();
    if (state.selectedId !== conversationId) return;
    state.activeConversation = data.conversation;
    state.messages = data.messages || [];
    renderChatHeader();
    renderMessages(scroll);
  }

  async function selectConversation(conversationId) {
    state.selectedId = conversationId;
    els.emptyState.classList.add('hidden');
    els.chatContainer.classList.remove('hidden');
    renderConversations();
    await fetchMessages(conversationId, true);
    await fetchConversations();
  }

  async function pollOnce() {
    if (!state.session) return;
    try {
      await fetchConversations();
      if (state.selectedId && !document.hidden) {
        await fetchMessages(state.selectedId, false);
      }
      els.syncStatus.textContent = `Synced ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`;
    } catch {
      els.syncStatus.textContent = 'Reconnecting...';
    }
  }

  let pollInFlight = false;
  let visibilityBound = false;

  async function safePollTick(force = false) {
    if (pollInFlight) return;
    if (!force && document.hidden) return;
    pollInFlight = true;
    try {
      await pollOnce();
    } finally {
      pollInFlight = false;
    }
  }

  function startPolling() {
    stopPolling();
    if (!visibilityBound) {
      visibilityBound = true;
      document.addEventListener('visibilitychange', () => {
        if (!document.hidden && state.pollTimer) {
          safePollTick(true);
        }
      });
    }
    safePollTick(true);
    state.pollTimer = setInterval(() => safePollTick(false), POLL_MS);
  }

  function stopPolling() {
    if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; }
  }

  if (els.alertsBtn) {
    els.alertsBtn.addEventListener('click', async () => {
      if (state.alertsEnabled) {
        state.alertsEnabled = false;
        localStorage.setItem(ALERTS_KEY, 'false');
        updateAlertsButton();
        return;
      }
      state.alertsEnabled = true;
      localStorage.setItem(ALERTS_KEY, 'true');
      ensureAudioContext();
      if ('Notification' in window && Notification.permission === 'default') {
        await Notification.requestPermission().catch(() => {});
      }
      playNotificationChime();
      updateAlertsButton();
    });
  }

  els.loginForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    els.loginError.classList.add('hidden');
    els.loginBtn.disabled = true;
    els.loginBtn.textContent = 'Signing in...';
    try {
      const res = await fetch('/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: els.emailInput.value.trim(), password: els.passwordInput.value }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { showLogin(data.error || 'Login failed'); return; }
      saveSession(data);
      els.passwordInput.value = '';
      showApp();
    } catch {
      showLogin('Network error while signing in');
    } finally {
      els.loginBtn.disabled = false;
      els.loginBtn.textContent = 'Sign In';
    }
  });

  els.logoutBtn.addEventListener('click', signOut);
  els.searchInput.addEventListener('input', () => { state.search = els.searchInput.value.trim(); fetchConversations(); });
  els.filterBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      els.filterBtns.forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      state.filter = btn.dataset.filter || 'all';
      renderConversations();
    });
  });

  els.toggleModeBtn.addEventListener('click', async () => {
    if (!state.activeConversation) return;
    const nextMode = state.activeConversation.mode === 'human' ? 'bot' : 'human';
    els.toggleModeBtn.disabled = true;
    try {
      const res = await apiFetch(`/crm/conversations/${encodeURIComponent(state.activeConversation.id)}/mode`, {
        method: 'PATCH',
        body: JSON.stringify({ mode: nextMode, assignToSelf: nextMode === 'human' }),
      });
      if (res.ok) {
        const data = await res.json();
        state.activeConversation = { ...state.activeConversation, ...data.conversation };
        renderChatHeader();
        fetchConversations();
      }
    } finally { els.toggleModeBtn.disabled = false; }
  });

  els.replyInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); els.replyForm.requestSubmit(); }
  });

  els.replyForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!state.selectedId || state.isSending) return;
    const text = els.replyInput.value.trim();
    if (!text) return;
    state.isSending = true;
    els.sendBtn.disabled = true;
    els.replyStatus.textContent = 'Sending via WhatsApp...';
    try {
      const res = await apiFetch(`/crm/conversations/${encodeURIComponent(state.selectedId)}/reply`, {
        method: 'POST',
        body: JSON.stringify({ body: text, pauseBot: els.pauseBotCheckbox.checked }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { els.replyStatus.textContent = data.error || 'Failed to send reply'; return; }
      els.replyInput.value = '';
      els.replyStatus.textContent = `Sent as ${data.sentBy?.staffName || 'Staff'}`;
      await fetchMessages(state.selectedId, true);
      await fetchConversations();
    } catch {
      els.replyStatus.textContent = 'Network error sending reply';
    } finally {
      state.isSending = false;
      els.sendBtn.disabled = false;
    }
  });

  async function init() {
    const saved = loadSession();
    if (!saved?.accessToken) { showLogin(); return; }
    state.session = saved;
    try {
      const res = await apiFetch('/crm/me');
      if (!res.ok) { signOut(); return; }
      const data = await res.json();
      saveSession({ ...state.session, staff: data.staff });
      showApp();
    } catch { signOut(); }
  }


  // --- Admin Panel Logic ---
  const adminEls = {
    navTabs: document.getElementById('nav-tabs'),
    tabInbox: document.getElementById('tab-inbox'),
    tabAdmin: document.getElementById('tab-admin'),
    workspaceView: document.getElementById('workspace-view'),
    adminView: document.getElementById('admin-view'),
    refreshBtn: document.getElementById('refresh-admin-btn'),
    kpiOrders: document.getElementById('kpi-orders'),
    kpiUnits: document.getElementById('kpi-units'),
    kpiRevenue: document.getElementById('kpi-revenue'),
    advisorSalesBody: document.getElementById('advisor-sales-body'),
    recentSalesBody: document.getElementById('recent-sales-body'),
    addStaffForm: document.getElementById('add-staff-form'),
    staffFullName: document.getElementById('staff-fullname'),
    staffEmail: document.getElementById('staff-email'),
    staffPassword: document.getElementById('staff-password'),
    staffRole: document.getElementById('staff-role'),
    staffBranch: document.getElementById('staff-branch'),
    addStaffBtn: document.getElementById('add-staff-btn'),
    staffFormStatus: document.getElementById('staff-form-status'),
    staffTableBody: document.getElementById('staff-table-body'),
  };

  function formatMoney(amount, currency = 'GYD') {
    return `${currency} ${Number(amount || 0).toLocaleString()}`;
  }

  function switchTab(tab) {
    const isAdmin = tab === 'admin';
    adminEls.tabInbox?.classList.toggle('active', !isAdmin);
    adminEls.tabAdmin?.classList.toggle('active', isAdmin);
    adminEls.workspaceView?.classList.toggle('hidden', isAdmin);
    adminEls.adminView?.classList.toggle('hidden', !isAdmin);
    if (isAdmin) loadAdminData();
  }

  function renderStaffTable(staffRows) {
    const tbody = adminEls.staffTableBody;
    if (!tbody) return;
    tbody.textContent = '';
    if (!staffRows.length) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 5;
      td.textContent = 'No staff members found.';
      tr.appendChild(td);
      tbody.appendChild(tr);
      return;
    }
    for (const s of staffRows) {
      const tr = document.createElement('tr');
      const nameTd = document.createElement('td');
      const strong = document.createElement('strong');
      strong.textContent = s.full_name;
      const emailDiv = document.createElement('div');
      emailDiv.style.fontSize = '11px';
      emailDiv.style.color = '#64748b';
      emailDiv.textContent = s.email;
      nameTd.append(strong, emailDiv);

      const roleTd = document.createElement('td');
      roleTd.textContent = s.role;

      const branchTd = document.createElement('td');
      branchTd.textContent = s.branch || 'All';

      const statusTd = document.createElement('td');
      const pill = document.createElement('span');
      pill.className = `status-pill ${s.is_active ? 'active' : 'inactive'}`;
      pill.textContent = s.is_active ? 'Active' : 'Inactive';
      statusTd.appendChild(pill);

      const actionTd = document.createElement('td');
      const actionsWrap = document.createElement('div');
      actionsWrap.className = 'staff-actions';

      if (s.id === state.session?.staff?.id) {
        const youSpan = document.createElement('span');
        youSpan.className = 'you-badge';
        youSpan.textContent = 'You';
        const myPwdBtn = document.createElement('button');
        myPwdBtn.type = 'button';
        myPwdBtn.className = 'btn-xs';
        myPwdBtn.textContent = 'Password';
        myPwdBtn.addEventListener('click', () => openPasswordModal(null));
        actionsWrap.append(youSpan, myPwdBtn);
      } else {
        const toggleBtn = document.createElement('button');
        toggleBtn.type = 'button';
        toggleBtn.className = 'btn-xs';
        toggleBtn.textContent = s.is_active ? 'Deactivate' : 'Activate';
        toggleBtn.addEventListener('click', async () => {
          toggleBtn.disabled = true;
          const res = await apiFetch(`/crm/admin/staff/${encodeURIComponent(s.id)}`, {
            method: 'PATCH',
            body: JSON.stringify({ isActive: !s.is_active }),
          });
          if (res.ok) loadAdminData();
          else toggleBtn.disabled = false;
        });

        const pwdBtn = document.createElement('button');
        pwdBtn.type = 'button';
        pwdBtn.className = 'btn-xs';
        pwdBtn.textContent = 'Password';
        pwdBtn.addEventListener('click', () => openPasswordModal(s));

        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'btn-danger-xs';
        delBtn.textContent = 'Delete';
        delBtn.addEventListener('click', async () => {
          const ok = window.confirm(
            `Delete staff account for ${s.full_name} (${s.email})?\n\nThis removes their login access immediately while keeping their past chat messages and sales history.`
          );
          if (!ok) return;
          delBtn.disabled = true;
          delBtn.textContent = 'Deleting...';
          const res = await apiFetch(`/crm/admin/staff/${encodeURIComponent(s.id)}`, {
            method: 'DELETE',
          });
          const data = await res.json().catch(() => ({}));
          if (res.ok) {
            loadAdminData();
          } else {
            window.alert(data.error || 'Failed to delete staff account');
            delBtn.disabled = false;
            delBtn.textContent = 'Delete';
          }
        });

        actionsWrap.append(toggleBtn, pwdBtn, delBtn);
      }
      actionTd.appendChild(actionsWrap);

      tr.append(nameTd, roleTd, branchTd, statusTd, actionTd);
      tbody.appendChild(tr);
    }
  }

  function renderSalesSummary(data) {
    if (!data) return;
    const t = data.totals || {};
    if (adminEls.kpiOrders) adminEls.kpiOrders.textContent = String(t.salesCount || 0);
    if (adminEls.kpiUnits) adminEls.kpiUnits.textContent = String(t.totalUnits || 0);
    if (adminEls.kpiRevenue) adminEls.kpiRevenue.textContent = formatMoney(t.totalRevenue || 0, t.currency || 'GYD');

    const advBody = adminEls.advisorSalesBody;
    if (advBody) {
      advBody.textContent = '';
      const advisors = data.byAdvisor || [];
      if (!advisors.length) {
        const tr = document.createElement('tr');
        const td = document.createElement('td');
        td.colSpan = 5;
        td.textContent = 'No confirmed sales recorded yet.';
        tr.appendChild(td);
        advBody.appendChild(tr);
      } else {
        for (const a of advisors) {
          const tr = document.createElement('tr');
          [a.advisorName, a.soldByType, String(a.salesCount), String(a.totalUnits), formatMoney(a.totalRevenue, a.currency)].forEach((val) => {
            const td = document.createElement('td');
            td.textContent = val;
            tr.appendChild(td);
          });
          advBody.appendChild(tr);
        }
      }
    }

    const recBody = adminEls.recentSalesBody;
    if (recBody) {
      recBody.textContent = '';
      const recent = data.recentSales || [];
      if (!recent.length) {
        const tr = document.createElement('tr');
        const td = document.createElement('td');
        td.colSpan = 4;
        td.textContent = 'No recent sales.';
        tr.appendChild(td);
        recBody.appendChild(tr);
      } else {
        for (const r of recent) {
          const tr = document.createElement('tr');
          [r.customerName, `${r.productTitle} (x${r.quantity})`, r.advisorName, formatMoney(r.totalAmount, r.currency)].forEach((val) => {
            const td = document.createElement('td');
            td.textContent = val;
            tr.appendChild(td);
          });
          recBody.appendChild(tr);
        }
      }
    }
  }

  async function loadAdminData() {
    if (state.session?.staff?.role !== 'admin') return;
    try {
      const [staffRes, salesRes] = await Promise.all([
        apiFetch('/crm/admin/staff'),
        apiFetch(`/crm/admin/sales-summary?range=${encodeURIComponent(window.__salesByAdvisorRange || 'today')}`),
      ]);
      if (staffRes.ok) {
        const sData = await staffRes.json();
        renderStaffTable(sData.staff || []);
      }
      if (salesRes.ok) {
        const salesData = await salesRes.json();
        renderSalesSummary(salesData);
      }
    } catch {
      // Handled by apiFetch
    }
  }

  adminEls.tabInbox?.addEventListener('click', () => switchTab('inbox'));
  adminEls.tabAdmin?.addEventListener('click', () => switchTab('admin'));
  window.__reloadAdminSales = loadAdminData;
  adminEls.refreshBtn?.addEventListener('click', loadAdminData);

  adminEls.addStaffForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    adminEls.staffFormStatus.classList.remove('error');
    adminEls.staffFormStatus.textContent = 'Creating staff account...';
    adminEls.addStaffBtn.disabled = true;
    try {
      const res = await apiFetch('/crm/admin/staff', {
        method: 'POST',
        body: JSON.stringify({
          fullName: adminEls.staffFullName.value.trim(),
          email: adminEls.staffEmail.value.trim(),
          password: adminEls.staffPassword.value,
          role: adminEls.staffRole.value,
          branch: adminEls.staffBranch.value,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        adminEls.staffFormStatus.classList.add('error');
        adminEls.staffFormStatus.textContent = data.error || 'Failed to create staff member';
        return;
      }
      adminEls.addStaffForm.reset();
      adminEls.staffFormStatus.textContent = `Created ${data.staff.full_name} (${data.staff.email})`;
      await loadAdminData();
    } catch {
      adminEls.staffFormStatus.classList.add('error');
      adminEls.staffFormStatus.textContent = 'Network error creating staff member';
    } finally {
      adminEls.addStaffBtn.disabled = false;
    }
  });

  const _origShowApp = showApp;
  showApp = function () {
    _origShowApp();
    const isAdmin = state.session?.staff?.role === 'admin';
    adminEls.navTabs?.classList.toggle('hidden', !isAdmin);
    switchTab('inbox');
  };


  // --- Record Sale Modal Logic ---
  const saleEls = {
    openBtn: document.getElementById('record-sale-btn'),
    modal: document.getElementById('sale-modal'),
    closeBtn: document.getElementById('close-sale-modal'),
    cancelBtn: document.getElementById('cancel-sale-btn'),
    customerLabel: document.getElementById('sale-customer-label'),
    form: document.getElementById('record-sale-form'),
    product: document.getElementById('sale-product'),
    qty: document.getElementById('sale-qty'),
    unitPrice: document.getElementById('sale-unit-price'),
    currency: document.getElementById('sale-currency'),
    totalPreview: document.getElementById('sale-total-preview'),
    notes: document.getElementById('sale-notes'),
    status: document.getElementById('sale-form-status'),
    submitBtn: document.getElementById('submit-sale-btn'),
  };

  function updateSaleTotalPreview() {
    const qty = Math.max(1, Number(saleEls.qty?.value) || 1);
    const price = Math.max(0, Number(saleEls.unitPrice?.value) || 0);
    const cur = saleEls.currency?.value || 'GYD';
    if (saleEls.totalPreview) {
      saleEls.totalPreview.textContent = `${cur} ${(qty * price).toLocaleString()}`;
    }
  }

  function openSaleModal() {
    const c = state.activeConversation;
    if (!c || !saleEls.modal) return;
    saleEls.form?.reset();
    if (saleEls.qty) saleEls.qty.value = '1';
    if (saleEls.currency) saleEls.currency.value = 'GYD';
    if (saleEls.status) {
      saleEls.status.textContent = '';
      saleEls.status.classList.remove('error');
    }
    if (saleEls.customerLabel) {
      const advisor = state.session?.staff?.fullName || 'Staff';
      saleEls.customerLabel.textContent = `Customer: ${c.customer_name || c.wa_user_id} (${c.wa_user_id}) • Advisor: ${advisor}`;
    }
    updateSaleTotalPreview();
    saleEls.modal.classList.remove('hidden');
    saleEls.product?.focus();
  }

  function closeSaleModal() {
    saleEls.modal?.classList.add('hidden');
  }

  saleEls.openBtn?.addEventListener('click', openSaleModal);
  saleEls.closeBtn?.addEventListener('click', closeSaleModal);
  saleEls.cancelBtn?.addEventListener('click', closeSaleModal);
  saleEls.modal?.addEventListener('click', (e) => {
    if (e.target === saleEls.modal) closeSaleModal();
  });
  saleEls.qty?.addEventListener('input', updateSaleTotalPreview);
  saleEls.unitPrice?.addEventListener('input', updateSaleTotalPreview);
  saleEls.currency?.addEventListener('change', updateSaleTotalPreview);

  saleEls.form?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const c = state.activeConversation;
    if (!c) return;

    const quantity = Math.max(1, Number(saleEls.qty.value) || 1);
    const unitPrice = Math.max(0, Number(saleEls.unitPrice.value) || 0);
    const totalAmount = Number((quantity * unitPrice).toFixed(2));
    const currency = saleEls.currency.value || 'GYD';

    saleEls.submitBtn.disabled = true;
    saleEls.status.classList.remove('error');
    saleEls.status.textContent = 'Saving sale...';

    try {
      const res = await apiFetch('/crm/sales', {
        method: 'POST',
        body: JSON.stringify({
          phone: c.wa_user_id,
          customerName: c.customer_name || undefined,
          conversationId: c.id,
          productTitle: saleEls.product.value.trim(),
          quantity,
          unitPrice,
          totalAmount,
          currency,
          soldByType: 'human',
          source: 'whatsapp_human',
          status: 'confirmed',
          notes: saleEls.notes.value.trim() || undefined,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        saleEls.status.classList.add('error');
        saleEls.status.textContent = data.error || 'Failed to save sale';
        return;
      }
      els.replyStatus.textContent = `Sale recorded: ${currency} ${totalAmount.toLocaleString()}`;
      closeSaleModal();
    } catch {
      saleEls.status.classList.add('error');
      saleEls.status.textContent = 'Network error saving sale';
    } finally {
      saleEls.submitBtn.disabled = false;
    }
  });


  // --- Mobile Master-Detail Navigation ---
  const workspaceEl = document.getElementById('workspace-view');
  let mobileBackBtn = document.getElementById('mobile-back-btn');

  if (!mobileBackBtn && els.chatContainer) {
    mobileBackBtn = document.createElement('button');
    mobileBackBtn.id = 'mobile-back-btn';
    mobileBackBtn.type = 'button';
    mobileBackBtn.className = 'mobile-back-btn';
    mobileBackBtn.textContent = '← Chats';
    const headerEl = els.chatContainer.firstElementChild;
    if (headerEl) {
      headerEl.insertBefore(mobileBackBtn, headerEl.firstChild);
    }
  }

  function isMobileViewport() {
    return window.matchMedia('(max-width: 768px)').matches;
  }

  function updateMobileBackBadge() {
    if (!mobileBackBtn) return;
    const otherUnread = state.conversations.reduce((sum, c) => {
      if (c.id === state.selectedId) return sum;
      return sum + (Number(c.unread_count) || 0);
    }, 0);
    mobileBackBtn.textContent = otherUnread > 0 ? `← Chats (${otherUnread})` : '← Chats';
  }

  function closeMobileChat(fromPopState = false) {
    workspaceEl?.classList.remove('mobile-chat-open');
    if (!fromPopState && history.state?.ctwtMobileChat) {
      history.back();
    }
  }

  mobileBackBtn?.addEventListener('click', () => {
    closeMobileChat(false);
  });

  window.addEventListener('popstate', () => {
    if (workspaceEl?.classList.contains('mobile-chat-open')) {
      closeMobileChat(true);
    }
  });

  const _origSelectConversation = selectConversation;
  selectConversation = async function (conversationId) {
    if (isMobileViewport()) {
      const alreadyOpen = workspaceEl?.classList.contains('mobile-chat-open');
      workspaceEl?.classList.add('mobile-chat-open');
      if (!alreadyOpen && !history.state?.ctwtMobileChat) {
        history.pushState({ ctwtMobileChat: true }, '');
      }
    }
    await _origSelectConversation(conversationId);
    updateMobileBackBadge();
  };

  const _origRenderConversations = renderConversations;
  renderConversations = function () {
    _origRenderConversations();
    updateMobileBackBadge();
  };

  adminEls.tabInbox?.addEventListener('click', () => {
    if (isMobileViewport()) {
      closeMobileChat(false);
    }
  });

  els.replyInput?.addEventListener('focus', () => {
    if (isMobileViewport()) {
      setTimeout(() => {
        if (els.messageList) els.messageList.scrollTop = els.messageList.scrollHeight;
      }, 250);
    }
  });


  // --- Web Push (Service Worker) Integration ---
  let swRegistration = null;
  let activePushSub = null;
  let pendingDeepLinkConvId = new URLSearchParams(window.location.search).get('conv');

  const pushBtn = document.createElement('button');
  pushBtn.id = 'push-btn';
  pushBtn.type = 'button';
  pushBtn.className = 'push-btn';
  pushBtn.textContent = '🔔 Enable Push';

  const logoutBtnEl = document.getElementById('change-pwd-btn') || document.getElementById('logout-btn');
  if (logoutBtnEl?.parentElement) {
    logoutBtnEl.parentElement.insertBefore(pushBtn, logoutBtnEl);
  } else {
    document.querySelector('.topbar')?.appendChild(pushBtn);
  }

  function urlBase64ToUint8Array(base64String) {
    const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
    const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
    const rawData = window.atob(base64);
    const outputArray = new Uint8Array(rawData.length);
    for (let i = 0; i < rawData.length; ++i) {
      outputArray[i] = rawData.charCodeAt(i);
    }
    return outputArray;
  }

  function isIosBrowserNotInstalled() {
    const ua = window.navigator.userAgent || '';
    const isIOS = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    const isStandalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
    return isIOS && !isStandalone;
  }

  function renderPushBtnState() {
    if (activePushSub) {
      pushBtn.classList.add('enabled');
      pushBtn.textContent = '🔔 Push On';
      pushBtn.title = 'Tap to send a lock-screen test notification';
    } else {
      pushBtn.classList.remove('enabled');
      pushBtn.textContent = '🔔 Enable Push';
      pushBtn.title = 'Receive notifications even when the app is closed';
    }
  }

  async function syncSubWithBackend(sub) {
    if (!sub || !state.session?.accessToken) return;
    const subJson = sub.toJSON();
    await apiFetch('/crm/push/subscribe', {
      method: 'POST',
      body: JSON.stringify({
        endpoint: subJson.endpoint,
        keys: subJson.keys,
      }),
    });
  }

  async function setupWebPush() {
    if (!('serviceWorker' in navigator)) {
      pushBtn.classList.add('hidden');
      return;
    }
    try {
      swRegistration = await navigator.serviceWorker.register('/dashboard/sw.js', {
        scope: '/dashboard/',
      });
      if ('PushManager' in window) {
        activePushSub = await swRegistration.pushManager.getSubscription();
        renderPushBtnState();
        if (activePushSub && state.session?.accessToken) {
          syncSubWithBackend(activePushSub).catch(() => {});
        }
      }
    } catch (err) {
      console.warn('SW registration failed:', err);
    }
  }

  pushBtn.addEventListener('click', async () => {
    if (isIosBrowserNotInstalled() && !('PushManager' in window)) {
      window.alert(
        'On iPhone/iPad: tap Safari Share → "Add to Home Screen", open CTWT Inbox from your home screen, and tap "Enable Push".'
      );
      return;
    }

    if (!('PushManager' in window) || !('Notification' in window)) {
      window.alert('This browser does not support background Web Push notifications.');
      return;
    }

    if (activePushSub) {
      const sendTest = window.confirm(
        'Push notifications are active on this device.\n\nSend a test notification in 4 seconds? (Tap OK and lock your phone screen to test it).'
      );
      if (sendTest) {
        const subJson = activePushSub.toJSON();
        await apiFetch('/crm/push/test', {
          method: 'POST',
          body: JSON.stringify({ delayMs: 4000, endpoint: subJson.endpoint }),
        });
      }
      return;
    }

    pushBtn.disabled = true;
    pushBtn.textContent = 'Enabling...';

    try {
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') {
        window.alert('Please allow browser notifications to enable Push.');
        return;
      }

      if (!swRegistration) {
        swRegistration = await navigator.serviceWorker.register('/dashboard/sw.js', {
          scope: '/dashboard/',
        });
      }
      await navigator.serviceWorker.ready;

      const keyRes = await apiFetch('/crm/push/vapid-public-key');
      const keyData = await keyRes.json();
      if (!keyRes.ok || !keyData.publicKey) {
        throw new Error('Could not load VAPID key');
      }

      activePushSub = await swRegistration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(keyData.publicKey),
      });

      await syncSubWithBackend(activePushSub);
      renderPushBtnState();

      await apiFetch('/crm/push/test', {
        method: 'POST',
        body: JSON.stringify({ delayMs: 3500, endpoint: activePushSub.endpoint }),
      });
      window.alert('Push enabled! Minimize the browser or lock your phone now — you will receive a test notification in 3 seconds.');
    } catch (err) {
      console.error('Push subscribe error:', err);
      window.alert('Could not enable Web Push. Please verify the push tables were created in Supabase.');
    } finally {
      pushBtn.disabled = false;
      renderPushBtnState();
    }
  });

  navigator.serviceWorker?.addEventListener('message', (event) => {
    if (event.data?.type === 'OPEN_CONVERSATION' && event.data.conversationId) {
      switchTab('inbox');
      selectConversation(event.data.conversationId);
    }
  });

  const _prevShowAppForPush = showApp;
  showApp = function () {
    _prevShowAppForPush();
    setupWebPush();
  };

  const _prevRenderConvsForPush = renderConversations;
  renderConversations = function () {
    _prevRenderConvsForPush();
    if (pendingDeepLinkConvId && state.conversations.some((c) => c.id === pendingDeepLinkConvId)) {
      const targetId = pendingDeepLinkConvId;
      pendingDeepLinkConvId = null;
      history.replaceState({}, '', '/dashboard/');
      selectConversation(targetId);
    }
  };


  // --- Password Visibility Toggle & Change Password Modal ---
  function resetPasswordToggle(inputId) {
    const input = document.getElementById(inputId);
    const btn = document.querySelector(`[data-toggle-pwd="${inputId}"]`);
    if (input) input.type = 'password';
    if (btn) btn.textContent = 'Show';
  }

  document.querySelectorAll('[data-toggle-pwd]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const targetId = btn.getAttribute('data-toggle-pwd');
      const input = targetId ? document.getElementById(targetId) : null;
      if (!input) return;
      const makeVisible = input.type === 'password';
      input.type = makeVisible ? 'text' : 'password';
      btn.textContent = makeVisible ? 'Hide' : 'Show';
    });
  });

  const pwdEls = {
    openSelfBtn: document.getElementById('change-pwd-btn'),
    modal: document.getElementById('password-modal'),
    closeBtn: document.getElementById('close-pwd-modal'),
    cancelBtn: document.getElementById('cancel-pwd-btn'),
    title: document.getElementById('pwd-modal-title'),
    subtitle: document.getElementById('pwd-modal-subtitle'),
    form: document.getElementById('change-pwd-form'),
    newInput: document.getElementById('new-password-input'),
    confirmInput: document.getElementById('confirm-password-input'),
    status: document.getElementById('pwd-form-status'),
    submitBtn: document.getElementById('submit-pwd-btn'),
  };

  let pwdTargetStaff = null;

  function openPasswordModal(staffMember = null) {
    pwdTargetStaff = staffMember;
    pwdEls.form?.reset();
    resetPasswordToggle('new-password-input');
    resetPasswordToggle('confirm-password-input');
    if (pwdEls.status) {
      pwdEls.status.textContent = '';
      pwdEls.status.classList.remove('error');
    }
    if (staffMember) {
      if (pwdEls.title) pwdEls.title.textContent = 'Reset Staff Password';
      if (pwdEls.subtitle) {
        pwdEls.subtitle.textContent = `Set a new password for ${staffMember.full_name} (${staffMember.email}).`;
      }
    } else {
      const me = state.session?.staff;
      if (pwdEls.title) pwdEls.title.textContent = 'Change My Password';
      if (pwdEls.subtitle) {
        pwdEls.subtitle.textContent = me ? `Account: ${me.fullName} (${me.email})` : 'Enter your new account password.';
      }
    }
    pwdEls.modal?.classList.remove('hidden');
    pwdEls.newInput?.focus();
  }

  function closePasswordModal() {
    pwdEls.modal?.classList.add('hidden');
    pwdEls.form?.reset();
    resetPasswordToggle('new-password-input');
    resetPasswordToggle('confirm-password-input');
    pwdTargetStaff = null;
  }

  pwdEls.openSelfBtn?.addEventListener('click', () => openPasswordModal(null));
  pwdEls.closeBtn?.addEventListener('click', closePasswordModal);
  pwdEls.cancelBtn?.addEventListener('click', closePasswordModal);
  pwdEls.modal?.addEventListener('click', (e) => {
    if (e.target === pwdEls.modal) closePasswordModal();
  });

  pwdEls.form?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const newPassword = pwdEls.newInput?.value || '';
    const confirmPassword = pwdEls.confirmInput?.value || '';

    pwdEls.status?.classList.remove('error');
    if (newPassword.length < 6) {
      pwdEls.status?.classList.add('error');
      if (pwdEls.status) pwdEls.status.textContent = 'Password must be at least 6 characters.';
      return;
    }
    if (newPassword !== confirmPassword) {
      pwdEls.status?.classList.add('error');
      if (pwdEls.status) pwdEls.status.textContent = 'Passwords do not match.';
      return;
    }

    if (pwdEls.submitBtn) pwdEls.submitBtn.disabled = true;
    if (pwdEls.status) pwdEls.status.textContent = 'Updating password...';

    const endpoint = pwdTargetStaff
      ? `/crm/admin/staff/${encodeURIComponent(pwdTargetStaff.id)}/password`
      : '/crm/me/password';

    try {
      const res = await apiFetch(endpoint, {
        method: 'POST',
        body: JSON.stringify({ password: newPassword }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        pwdEls.status?.classList.add('error');
        if (pwdEls.status) pwdEls.status.textContent = data.error || 'Failed to update password.';
        return;
      }
      if (pwdEls.status) pwdEls.status.textContent = 'Password updated successfully!';
      setTimeout(() => closePasswordModal(), 700);
    } catch {
      pwdEls.status?.classList.add('error');
      if (pwdEls.status) pwdEls.status.textContent = 'Network error updating password.';
    } finally {
      if (pwdEls.submitBtn) pwdEls.submitBtn.disabled = false;
    }
  });


  // --- Outbound Image Attachment & Compression ---
  const attachEls = {
    fileInput: document.getElementById('image-file-input'),
    attachBtn: document.getElementById('attach-image-btn'),
    previewWrap: document.getElementById('image-attach-preview'),
    thumb: document.getElementById('image-attach-thumb'),
    name: document.getElementById('image-attach-name'),
    meta: document.getElementById('image-attach-meta'),
    removeBtn: document.getElementById('remove-image-btn'),
  };

  let pendingImage = null; // { blob, previewUrl, name, mimeType }
  const defaultReplyPlaceholder = els.replyInput?.getAttribute('placeholder') || 'Type a WhatsApp reply...';

  function formatBytes(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  function clearPendingImage() {
    if (pendingImage?.previewUrl) {
      URL.revokeObjectURL(pendingImage.previewUrl);
    }
    pendingImage = null;
    if (attachEls.fileInput) attachEls.fileInput.value = '';
    attachEls.previewWrap?.classList.add('hidden');
    if (attachEls.thumb) attachEls.thumb.removeAttribute('src');
    if (els.replyInput) els.replyInput.placeholder = defaultReplyPlaceholder;
  }

  function prepareWhatsAppImage(file) {
    return new Promise((resolve, reject) => {
      if (file.type === 'image/png' && file.size <= 1.5 * 1024 * 1024) {
        resolve({ blob: file, mimeType: 'image/png' });
        return;
      }

      const objectUrl = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(objectUrl);
        const maxDim = 1600;
        let width = img.naturalWidth || img.width;
        let height = img.naturalHeight || img.height;

        if (width > maxDim || height > maxDim) {
          if (width >= height) {
            height = Math.round((height * maxDim) / width);
            width = maxDim;
          } else {
            width = Math.round((width * maxDim) / height);
            height = maxDim;
          }
        }

        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          reject(new Error('Canvas context unavailable'));
          return;
        }
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, width, height);
        ctx.drawImage(img, 0, 0, width, height);

        canvas.toBlob(
          (blob) => {
            if (!blob) {
              reject(new Error('Could not encode image'));
              return;
            }
            resolve({ blob, mimeType: 'image/jpeg' });
          },
          'image/jpeg',
          0.85
        );
      };
      img.onerror = () => {
        URL.revokeObjectURL(objectUrl);
        reject(new Error('Unsupported image file'));
      };
      img.src = objectUrl;
    });
  }

  async function selectImageFile(file) {
    if (!file || !file.type.startsWith('image/')) {
      window.alert('Please select a valid image file.');
      return;
    }
    try {
      els.replyStatus.textContent = 'Preparing image...';
      const { blob, mimeType } = await prepareWhatsAppImage(file);
      if (blob.size > 5 * 1024 * 1024) {
        els.replyStatus.textContent = '';
        window.alert('Image is larger than WhatsApp 5 MB limit. Please pick a smaller image.');
        return;
      }

      clearPendingImage();
      const previewUrl = URL.createObjectURL(blob);
      const cleanName = file.name || (mimeType === 'image/png' ? 'screenshot.png' : 'photo.jpg');
      pendingImage = { blob, previewUrl, name: cleanName, mimeType };

      if (attachEls.thumb) attachEls.thumb.src = previewUrl;
      if (attachEls.name) attachEls.name.textContent = cleanName;
      if (attachEls.meta) attachEls.meta.textContent = `${formatBytes(blob.size)} • Ready to send`;
      attachEls.previewWrap?.classList.remove('hidden');
      if (els.replyInput) {
        els.replyInput.placeholder = 'Add an optional caption... (Enter or Send to deliver photo)';
        els.replyInput.focus();
      }
      els.replyStatus.textContent = '';
    } catch {
      els.replyStatus.textContent = '';
      window.alert('Could not process this image format. Please try a JPG or PNG photo.');
    }
  }

  attachEls.attachBtn?.addEventListener('click', () => {
    if (state.isSending) return;
    attachEls.fileInput?.click();
  });

  attachEls.fileInput?.addEventListener('change', () => {
    const file = attachEls.fileInput.files?.[0];
    if (file) selectImageFile(file);
  });

  attachEls.removeBtn?.addEventListener('click', () => {
    clearPendingImage();
  });

  // Soporte para pegar capturas de pantalla con Ctrl+V directo en el chat
  els.replyInput?.addEventListener('paste', (e) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (const item of items) {
      if (item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) {
          e.preventDefault();
          selectImageFile(file);
          break;
        }
      }
    }
  });

  async function sendPendingImage() {
    if (!pendingImage || !state.selectedId || state.isSending) return;
    state.isSending = true;
    els.sendBtn.disabled = true;
    if (attachEls.attachBtn) attachEls.attachBtn.disabled = true;
    els.replyStatus.textContent = 'Uploading photo to WhatsApp...';

    const caption = els.replyInput?.value.trim() || '';
    const pauseBot = els.pauseBotCheckbox?.checked ? 'true' : 'false';

    try {
      const token = state.session?.accessToken || '';
      const sendAttempt = async (bearer) =>
        fetch(`/crm/conversations/${encodeURIComponent(state.selectedId)}/image?pauseBot=${pauseBot}`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${bearer}`,
            'Content-Type': pendingImage.mimeType,
            ...(caption ? { 'X-Image-Caption': encodeURIComponent(caption) } : {}),
          },
          body: pendingImage.blob,
        });

      let res = await sendAttempt(token);
      if (res.status === 401 && typeof refreshAccessToken === 'function') {
        const refreshed = await refreshAccessToken();
        if (refreshed) {
          res = await sendAttempt(state.session?.accessToken || '');
        }
      }

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        els.replyStatus.textContent = data.error || 'Failed to send photo';
        return;
      }

      if (data.mediaId) {
        const cachedCopyUrl = URL.createObjectURL(pendingImage.blob);
        imageBlobCache.set(data.mediaId, cachedCopyUrl);
      }

      clearPendingImage();
      if (els.replyInput) els.replyInput.value = '';
      els.replyStatus.textContent = `Photo sent as ${data.sentBy?.staffName || 'Staff'}`;
      await fetchMessages(state.selectedId, true);
      await fetchConversations();
    } catch {
      els.replyStatus.textContent = 'Network error sending photo';
    } finally {
      state.isSending = false;
      els.sendBtn.disabled = false;
      if (attachEls.attachBtn) attachEls.attachBtn.disabled = false;
    }
  }

  // Interceptar envío del formulario cuando hay una imagen adjunta (incluso sin texto)
  els.replyForm?.addEventListener(
    'submit',
    (e) => {
      if (!pendingImage) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      sendPendingImage();
    },
    true
  );

  els.replyInput?.addEventListener(
    'keydown',
    (e) => {
      if (e.key === 'Enter' && !e.shiftKey && pendingImage) {
        e.preventDefault();
        e.stopImmediatePropagation();
        sendPendingImage();
      }
    },
    true
  );

  const _prevSelectConvForImg = selectConversation;
  selectConversation = async function (conversationId) {
    if (conversationId !== state.selectedId) {
      clearPendingImage();
    }
    return _prevSelectConvForImg(conversationId);
  };


  // --- Outbound PDF Quote & Invoice Attachment ---
  const docAttachEls = {
    fileInput: document.getElementById('pdf-file-input'),
    attachBtn: document.getElementById('attach-pdf-btn'),
    previewWrap: document.getElementById('doc-attach-preview'),
    name: document.getElementById('doc-attach-name'),
    meta: document.getElementById('doc-attach-meta'),
    removeBtn: document.getElementById('remove-doc-btn'),
  };

  let pendingDoc = null; // { file, name, size }

  function clearPendingDoc() {
    pendingDoc = null;
    if (docAttachEls.fileInput) docAttachEls.fileInput.value = '';
    docAttachEls.previewWrap?.classList.add('hidden');
    if (els.replyInput && !pendingImage) {
      els.replyInput.placeholder = defaultReplyPlaceholder;
    }
  }

  function selectPdfFile(file) {
    if (!file) return;
    const isPdf =
      file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');
    if (!isPdf) {
      window.alert('Please select a PDF document (.pdf).');
      return;
    }
    if (file.size > 20 * 1024 * 1024) {
      window.alert('PDF is larger than the 20 MB limit.');
      return;
    }

    // Limpiar imagen pendiente si hubiera una seleccionada
    if (typeof clearPendingImage === 'function') {
      clearPendingImage();
    }

    const cleanName = file.name || 'Document.pdf';
    pendingDoc = { file, name: cleanName, size: file.size };

    if (docAttachEls.name) docAttachEls.name.textContent = cleanName;
    if (docAttachEls.meta) docAttachEls.meta.textContent = `${formatBytes(file.size)} • Ready to send`;
    docAttachEls.previewWrap?.classList.remove('hidden');

    if (els.replyInput) {
      els.replyInput.placeholder = 'Add an optional note for this PDF... (Enter or Send to deliver)';
      els.replyInput.focus();
    }
  }

  docAttachEls.attachBtn?.addEventListener('click', () => {
    if (state.isSending) return;
    docAttachEls.fileInput?.click();
  });

  docAttachEls.fileInput?.addEventListener('change', () => {
    const file = docAttachEls.fileInput.files?.[0];
    if (file) selectPdfFile(file);
  });

  docAttachEls.removeBtn?.addEventListener('click', () => {
    clearPendingDoc();
  });

  // Si el usuario elige una foto mientras hay un PDF pendiente, limpiar el PDF
  attachEls.fileInput?.addEventListener('change', () => {
    if (attachEls.fileInput.files?.length) {
      clearPendingDoc();
    }
  });

  // Soporte para arrastrar y soltar (Drag & Drop) PDFs o fotos directo al chat
  els.chatContainer?.addEventListener('dragover', (e) => {
    e.preventDefault();
    els.chatContainer.classList.add('drag-over');
  });

  els.chatContainer?.addEventListener('dragleave', (e) => {
    if (!els.chatContainer.contains(e.relatedTarget)) {
      els.chatContainer.classList.remove('drag-over');
    }
  });

  els.chatContainer?.addEventListener('drop', (e) => {
    e.preventDefault();
    els.chatContainer.classList.remove('drag-over');
    if (state.isSending || !state.selectedId) return;
    const file = e.dataTransfer?.files?.[0];
    if (!file) return;
    if (file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf')) {
      selectPdfFile(file);
    } else if (file.type.startsWith('image/')) {
      clearPendingDoc();
      selectImageFile(file);
    } else {
      window.alert('Only PDF documents and images are supported.');
    }
  });

  async function sendPendingDocument() {
    if (!pendingDoc || !state.selectedId || state.isSending) return;
    state.isSending = true;
    els.sendBtn.disabled = true;
    if (docAttachEls.attachBtn) docAttachEls.attachBtn.disabled = true;
    if (attachEls.attachBtn) attachEls.attachBtn.disabled = true;
    els.replyStatus.textContent = 'Uploading PDF to WhatsApp...';

    const caption = els.replyInput?.value.trim() || '';
    const pauseBot = els.pauseBotCheckbox?.checked ? 'true' : 'false';

    try {
      const token = state.session?.accessToken || '';
      const sendAttempt = async (bearer) =>
        fetch(`/crm/conversations/${encodeURIComponent(state.selectedId)}/document?pauseBot=${pauseBot}`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${bearer}`,
            'Content-Type': 'application/pdf',
            'X-Document-Filename': encodeURIComponent(pendingDoc.name),
            ...(caption ? { 'X-Document-Caption': encodeURIComponent(caption) } : {}),
          },
          body: pendingDoc.file,
        });

      let res = await sendAttempt(token);
      if (res.status === 401 && typeof refreshAccessToken === 'function') {
        const refreshed = await refreshAccessToken();
        if (refreshed) {
          res = await sendAttempt(state.session?.accessToken || '');
        }
      }

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        els.replyStatus.textContent = data.error || 'Failed to send PDF';
        return;
      }

      if (data.mediaId) {
        const cachedPdfUrl = URL.createObjectURL(
          new Blob([pendingDoc.file], { type: 'application/pdf' })
        );
        docBlobCache.set(data.mediaId, cachedPdfUrl);
      }

      clearPendingDoc();
      if (els.replyInput) els.replyInput.value = '';
      els.replyStatus.textContent = `PDF sent as ${data.sentBy?.staffName || 'Staff'}`;
      await fetchMessages(state.selectedId, true);
      await fetchConversations();
    } catch {
      els.replyStatus.textContent = 'Network error sending PDF';
    } finally {
      state.isSending = false;
      els.sendBtn.disabled = false;
      if (docAttachEls.attachBtn) docAttachEls.attachBtn.disabled = false;
      if (attachEls.attachBtn) attachEls.attachBtn.disabled = false;
    }
  }

  els.replyForm?.addEventListener(
    'submit',
    (e) => {
      if (!pendingDoc) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      sendPendingDocument();
    },
    true
  );

  els.replyInput?.addEventListener(
    'keydown',
    (e) => {
      if (e.key === 'Enter' && !e.shiftKey && pendingDoc) {
        e.preventDefault();
        e.stopImmediatePropagation();
        sendPendingDocument();
      }
    },
    true
  );

  const _prevSelectConvForDoc = selectConversation;
  selectConversation = async function (conversationId) {
    if (conversationId !== state.selectedId) {
      clearPendingDoc();
    }
    return _prevSelectConvForDoc(conversationId);
  };


// --- Native CTWT Official Quotation PDF Generator & Modal ---
  let cachedLogoJpeg = null;

  async function loadCtwtLogoForPdf() {
    if (cachedLogoJpeg) return cachedLogoJpeg;
    try {
      const img = await new Promise((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = reject;
        el.src = "/dashboard/logo.png";
      });
      const w = img.naturalWidth || img.width || 300;
      const h = img.naturalHeight || img.height || 100;
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(img, 0, 0, w, h);

      const blob = await new Promise((res) => canvas.toBlob(res, "image/jpeg", 0.94));
      if (!blob) return null;
      const bytes = new Uint8Array(await blob.arrayBuffer());
      cachedLogoJpeg = { bytes, width: w, height: h };
      return cachedLogoJpeg;
    } catch {
      return null;
    }
  }

  function pdfEscapeWinAnsi(text) {
    const str = String(text == null ? "" : text);
    let out = "";
    for (let i = 0; i < str.length; i++) {
      const code = str.charCodeAt(i);
      let ch = str[i];
      if (code === 0x2022 || code === 0x2013 || code === 0x2014) ch = "-";
      else if (code === 0x2018 || code === 0x2019) ch = "'";
      else if (code === 0x201c || code === 0x201d) ch = '"';
      else if (code > 255 || code < 32) ch = " ";

      if (ch === "\\" || ch === "(" || ch === ")") {
        out += "\\" + ch;
      } else {
        out += ch;
      }
    }
    return out;
  }

  function wrapPdfText(text, maxChars) {
    const words = String(text || "").trim().split(/\s+/).filter(Boolean);
    if (!words.length) return [""];
    const lines = [];
    let current = words[0];
    for (let i = 1; i < words.length; i++) {
      if ((current + " " + words[i]).length <= maxChars) {
        current += " " + words[i];
      } else {
        lines.push(current);
        current = words[i];
      }
    }
    lines.push(current);
    return lines;
  }

  function formatQuoteCurrency(amount, currency) {
    const num = Number(amount || 0);
    return currency + " " + num.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function roundQuote2(n) {
    return Math.round((Number(n || 0) + Number.EPSILON) * 100) / 100;
  }

  function formatD1364FullDate(dateStr, fallbackOffsetDays) {
    const months = [
      "January", "February", "March", "April", "May", "June",
      "July", "August", "September", "October", "November", "December"
    ];
    if (dateStr) {
      const parsed = new Date(dateStr);
      if (!Number.isNaN(parsed.getTime())) {
        return months[parsed.getMonth()] + " " + parsed.getDate() + ", " + parsed.getFullYear();
      }
    }
    const ms = Date.now() - 4 * 60 * 60 * 1000 + (fallbackOffsetDays || 0) * 86400 * 1000;
    const d = new Date(ms);
    return months[d.getUTCMonth()] + " " + d.getUTCDate() + ", " + d.getUTCFullYear();
  }

  function measureHelveticaWidth(text, fontSize, bold) {
    const s = String(text == null ? "" : text);
    let units = 0;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if ("ilI.,:;!|'` ".includes(ch)) units += bold ? 290 : 260;
      else if ("()-[]{}/\"tfjr".includes(ch)) units += bold ? 350 : 320;
      else if ("MW@#%&".includes(ch)) units += bold ? 870 : 830;
      else if (ch >= "A" && ch <= "Z") units += bold ? 700 : 670;
      else if (ch >= "0" && ch <= "9") units += 556;
      else units += bold ? 575 : 535;
    }
    return (units / 1000) * fontSize;
  }

  async function buildCtwtQuotePdfBlob(q) {
    const logo = await loadCtwtLogoForPdf();
    const W = 612;
    const H = 792;
    const TAX_RATE = 0.14;
    const currency = q.currency || "GYD";
    const quoteNumber = String(q.quoteNumber || "QT1001");
    const orderRef = "#" + quoteNumber.replace(/^QT-?/i, "Q").slice(-6);
    const issueDate = formatD1364FullDate(q.issueDate, 0);
    const validUntil = formatD1364FullDate(q.validUntil, 7);

    const RETURN_POLICY_TEXT =
      "In order to ascertain the source of the defect, all returns must undergo 24-48-hour testing. and is limited to 180-day manufacturing warranty. Item(s) returned within 7 days (with original packaging and showing no marks of abuse) are subject to a 15% restocking fee. All returns must be accompanied by an original receipt.";
    const NON_RETURNABLE_TEXT =
      "Items that are damaged or abused (except manufactured defect) *Items that are missing accessories such as Cords, Cables, Buttons, Power supply, etc.";

    const rawItems = Array.isArray(q.items) ? q.items : [];
    const rawGrossSum = rawItems.reduce((acc, it) => {
      const qty = Math.max(1, Math.round(Number(it.qty) || 1));
      const up = Math.max(0, Number(it.unitPrice) || 0);
      const grossUnit = q.includeVat ? roundQuote2(up * (1 + TAX_RATE)) : up;
      return acc + grossUnit * qty;
    }, 0);

    const rawDiscount = Math.max(0, Number(q.discount) || 0);
    const discRatio = rawGrossSum > 0 ? Math.min(1, rawDiscount / rawGrossSum) : 0;
    const discPctText = Math.round(discRatio * 100) + "%";

    const computedItems = rawItems.map((it) => {
      const qty = Math.max(1, Math.round(Number(it.qty) || 1));
      const enteredUnit = Math.max(0, Number(it.unitPrice) || 0);

      const grossUnitBeforeDisc = q.includeVat ? roundQuote2(enteredUnit * (1 + TAX_RATE)) : enteredUnit;
      const unitExclBeforeDisc = q.includeVat ? roundQuote2(enteredUnit) : roundQuote2(enteredUnit / (1 + TAX_RATE));

      const grossLineAfterDisc = roundQuote2(grossUnitBeforeDisc * qty * (1 - discRatio));
      const netUnitExcl = roundQuote2(unitExclBeforeDisc * (1 - discRatio));
      const lineNetExcl = roundQuote2(grossLineAfterDisc / (1 + TAX_RATE));
      const lineTax = roundQuote2(grossLineAfterDisc - lineNetExcl);

      return {
        description: String(it.description || "Product").trim(),
        sku: String(it.sku || "").trim(),
        qty,
        unitPriceExcl: unitExclBeforeDisc,
        netPriceExcl: netUnitExcl,
        discText: discPctText,
        taxPctText: "14.00%",
        taxAmount: lineTax,
        lineTotalExcl: lineNetExcl,
      };
    });

    const totalQty = computedItems.reduce((acc, it) => acc + it.qty, 0);
    const subtotalExcl = roundQuote2(computedItems.reduce((acc, it) => acc + it.lineTotalExcl, 0));
    const vatAmount = roundQuote2(computedItems.reduce((acc, it) => acc + it.taxAmount, 0));
    const grandTotal = roundQuote2(subtotalExcl + vatAmount);

    const pages = [];
    let ops = [];

    const yPt = (top) => (H - top).toFixed(2);
    const fillRgb = (r, g, b) => ops.push((r / 255).toFixed(3) + " " + (g / 255).toFixed(3) + " " + (b / 255).toFixed(3) + " rg");
    const strokeRgb = (r, g, b) => ops.push((r / 255).toFixed(3) + " " + (g / 255).toFixed(3) + " " + (b / 255).toFixed(3) + " RG");
    const rectFill = (x, top, w, h) => ops.push(x.toFixed(2) + " " + (H - top - h).toFixed(2) + " " + w.toFixed(2) + " " + h.toFixed(2) + " re f");
    const drawLine = (x1, top1, x2, top2, lw) => {
      const lineW = lw == null ? 0.6 : lw;
      ops.push(lineW + " w " + x1.toFixed(2) + " " + yPt(top1) + " m " + x2.toFixed(2) + " " + yPt(top2) + " l S");
    };
    const drawText = (txt, x, top, size, bold) => {
      const sz = size == null ? 8.5 : size;
      const font = bold ? "/F2" : "/F1";
      ops.push("BT " + font + " " + sz + " Tf " + x.toFixed(2) + " " + yPt(top) + " Td (" + pdfEscapeWinAnsi(txt) + ") Tj ET");
    };
    const drawTextRight = (txt, rightX, top, size, bold) => {
      const sz = size == null ? 8.5 : size;
      const s = String(txt == null ? "" : txt);
      const exactW = measureHelveticaWidth(s, sz, Boolean(bold));
      drawText(s, Math.max(36, rightX - exactW), top, sz, bold);
    };

    const drawPageHeader = (isContinuation) => {
      fillRgb(17, 24, 39);
      drawText("Quotation", 40, 48, 22, true);

      fillRgb(107, 114, 128);
      drawText("Quotation", 40, 72, 7.8, true);
      drawText("Order", 124, 72, 7.8, true);
      drawText("Issue Date", 194, 72, 7.8, true);
      drawText("Valid Until", 292, 72, 7.8, true);

      strokeRgb(229, 231, 235);
      drawLine(116, 63, 116, 90, 0.6);
      drawLine(186, 63, 186, 90, 0.6);
      drawLine(284, 63, 284, 90, 0.6);

      fillRgb(17, 24, 39);
      drawText(quoteNumber, 40, 86, 8.5, false);
      drawText(orderRef, 124, 86, 8.5, false);
      drawText(issueDate, 194, 86, 8.5, false);
      drawText(validUntil, 292, 86, 8.5, false);

      if (logo) {
        const maxH = 54;
        const maxW = 175;
        let drawW = (logo.width / logo.height) * maxH;
        let drawH = maxH;
        if (drawW > maxW) {
          drawW = maxW;
          drawH = (logo.height / logo.width) * maxW;
        }
        const logoX = 572 - drawW;
        ops.push("q " + drawW.toFixed(2) + " 0 0 " + drawH.toFixed(2) + " " + logoX.toFixed(2) + " " + (H - 26 - drawH).toFixed(2) + " cm /Im1 Do Q");
      } else {
        fillRgb(30, 58, 138);
        drawTextRight("CT WILLIAMS TECHNOLOGIES Inc.", 572, 46, 11, true);
        fillRgb(71, 85, 105);
        drawTextRight('"Shaping the future today"', 572, 60, 8.5, false);
      }

      if (isContinuation) {
        strokeRgb(229, 231, 235);
        drawLine(40, 102, 572, 102, 0.6);
        return 112;
      }

      strokeRgb(229, 231, 235);
      drawLine(40, 104, 572, 104, 0.6);

      const addrTop = 120;
      fillRgb(17, 24, 39);
      drawText("Supplier", 40, addrTop, 8.8, true);
      const supplierLines = [
        "CT Williams Technologies Inc",
        q.branch && !String(q.branch).toLowerCase().includes("mandela") ? String(q.branch) : "Lot 4 Mandela Avenue",
        "Georgetown",
        "shopify@ctwtech.com",
        "592 2239666"
      ];
      fillRgb(55, 65, 81);
      supplierLines.forEach((l, i) => {
        drawText(l, 40, addrTop + 14 + i * 11.5, 8.2, false);
      });

      const custLines = [
        String(q.customerName || "Valued Customer").slice(0, 34),
        q.customerCompany ? String(q.customerCompany).slice(0, 34) : "",
        "Georgetown",
        "Guyana",
        String(q.customerPhone || "").slice(0, 34)
      ].filter(Boolean);

      fillRgb(17, 24, 39);
      drawText("Ship To", 222, addrTop, 8.8, true);
      fillRgb(55, 65, 81);
      custLines.forEach((l, i) => {
        drawText(l, 222, addrTop + 14 + i * 11.5, 8.2, false);
      });

      fillRgb(17, 24, 39);
      drawText("Bill To", 404, addrTop, 8.8, true);
      fillRgb(55, 65, 81);
      custLines.forEach((l, i) => {
        drawText(l, 404, addrTop + 14 + i * 11.5, 8.2, false);
      });

      return 204;
    };

    const drawTableHeader = (topY) => {
      fillRgb(243, 244, 246);
      rectFill(40, topY, 532, 20);
      strokeRgb(209, 213, 219);
      drawLine(40, topY, 572, topY, 0.7);
      drawLine(40, topY + 20, 572, topY + 20, 0.7);

      const bl = topY + 13.5;
      fillRgb(17, 24, 39);
      drawText("Item", 44, bl, 7.6, true);
      drawTextRight("Unit Price", 254, bl, 7.6, true);
      drawTextRight("Net Price", 320, bl, 7.6, true);
      drawTextRight("Disc.", 354, bl, 7.6, true);
      drawTextRight("TAX %", 398, bl, 7.6, true);
      drawTextRight("TAX Amount", 466, bl, 7.6, true);
      drawTextRight("Qty.", 496, bl, 7.6, true);
      drawTextRight("Total", 568, bl, 7.6, true);
      return topY + 20;
    };

    const drawFooter = (pageNum, totalPagesCount) => {
      strokeRgb(229, 231, 235);
      drawLine(40, 744, 572, 744, 0.6);
      fillRgb(107, 114, 128);
      drawText("Quotation " + quoteNumber + ", Page " + pageNum + "/" + totalPagesCount, 40, 758, 7.8, false);
    };

    let curY = drawPageHeader(false);
    curY = drawTableHeader(curY);

    computedItems.forEach((item) => {
      const descLines = wrapPdfText(item.description, 32).slice(0, 4);
      const rowH = Math.max(30, 12 + descLines.length * 10.5 + 11);

      if (curY + rowH > 540) {
        pages.push(ops);
        ops = [];
        curY = drawPageHeader(true);
        curY = drawTableHeader(curY);
      }

      fillRgb(17, 24, 39);
      descLines.forEach((line, lIdx) => {
        drawText(line, 44, curY + 13 + lIdx * 10.5, 8, false);
      });
      const skuTop = curY + 13 + descLines.length * 10.5 + 1;
      fillRgb(107, 114, 128);
      drawText("SKU: " + item.sku, 44, skuTop, 7.2, false);

      const numY = curY + 13;
      fillRgb(17, 24, 39);
      drawTextRight(formatQuoteCurrency(item.unitPriceExcl, currency), 254, numY, 7.6, false);
      drawTextRight(formatQuoteCurrency(item.netPriceExcl, currency), 320, numY, 7.6, false);
      drawTextRight(item.discText, 354, numY, 7.6, false);
      drawTextRight(item.taxPctText, 398, numY, 7.6, false);
      drawTextRight(formatQuoteCurrency(item.taxAmount, currency), 466, numY, 7.6, false);
      drawTextRight(String(item.qty), 496, numY, 7.6, false);
      drawTextRight(formatQuoteCurrency(item.lineTotalExcl, currency), 568, numY, 7.6, false);

      curY += rowH;
      strokeRgb(229, 231, 235);
      drawLine(40, curY, 572, curY, 0.6);
    });

    if (curY + 210 > 735) {
      pages.push(ops);
      ops = [];
      curY = drawPageHeader(true) + 6;
    }

    const sumTop = curY + 14;
    fillRgb(55, 65, 81);
    drawText("Total Quantity", 44, sumTop + 10, 8.2, false);
    fillRgb(17, 24, 39);
    drawTextRight(String(totalQty), 210, sumTop + 10, 8.2, false);
    strokeRgb(243, 244, 246);
    drawLine(40, sumTop + 16, 214, sumTop + 16, 0.6);

    fillRgb(55, 65, 81);
    drawText("Total Paid", 44, sumTop + 28, 8.2, false);
    fillRgb(17, 24, 39);
    drawTextRight(formatQuoteCurrency(0, currency), 210, sumTop + 28, 8.2, false);
    strokeRgb(243, 244, 246);
    drawLine(40, sumTop + 34, 214, sumTop + 34, 0.6);

    if (q.notes) {
      fillRgb(55, 65, 81);
      drawText("NOTES", 44, sumTop + 50, 7.5, true);
      fillRgb(75, 85, 99);
      wrapPdfText(q.notes, 44).slice(0, 3).forEach((nl, idx) => {
        drawText(nl, 44, sumTop + 61 + idx * 10, 7.5, false);
      });
    }

    let rY = sumTop;
    const summaryRows = [
      { label: "SHIPPING", value: formatQuoteCurrency(0, currency) },
      { label: "SUBTOTAL", value: formatQuoteCurrency(subtotalExcl, currency) },
      { label: "SUBTOTAL (excl. tax)", value: formatQuoteCurrency(subtotalExcl, currency) },
      { label: "GST 14%", value: formatQuoteCurrency(vatAmount, currency) },
      { label: "TOTAL", value: formatQuoteCurrency(grandTotal, currency), bold: true, shaded: true },
      { label: "Amount Due", value: formatQuoteCurrency(grandTotal, currency), bold: true }
    ];

    summaryRows.forEach((row) => {
      const rowH = row.shaded ? 20 : 17;
      if (row.shaded) {
        fillRgb(243, 244, 246);
        rectFill(336, rY, 236, rowH);
      }
      const bl = rY + (row.shaded ? 13.5 : 11.5);
      fillRgb(17, 24, 39);
      drawText(row.label, 342, bl, row.bold ? 8.8 : 8, Boolean(row.bold));
      drawTextRight(row.value, 568, bl, row.bold ? 9 : 8.2, Boolean(row.bold));
      strokeRgb(229, 231, 235);
      drawLine(336, rY + rowH, 572, rY + rowH, 0.5);
      rY += rowH;
    });

    const policyTop = Math.max(rY + 18, 646);
    strokeRgb(229, 231, 235);
    drawLine(40, policyTop - 8, 572, policyTop - 8, 0.6);

    fillRgb(17, 24, 39);
    drawText("RETURN POLICY", 40, policyTop + 4, 7.8, true);
    fillRgb(75, 85, 99);
    const rpLines = wrapPdfText(RETURN_POLICY_TEXT, 112);
    rpLines.forEach((line, idx) => {
      drawText(line, 40, policyTop + 15 + idx * 9.5, 7.2, false);
    });

    const nrTop = policyTop + 15 + rpLines.length * 9.5 + 8;
    fillRgb(17, 24, 39);
    drawText("NON-RETURNABLE ITEMS", 40, nrTop, 7.8, true);
    fillRgb(75, 85, 99);
    const nrLines = wrapPdfText(NON_RETURNABLE_TEXT, 112);
    nrLines.forEach((line, idx) => {
      drawText(line, 40, nrTop + 11 + idx * 9.5, 7.2, false);
    });

    pages.push(ops);

    const totalPages = pages.length;
    pages.forEach((pageOps, idx) => {
      ops = pageOps;
      drawFooter(idx + 1, totalPages);
    });

    const chunks = [];
    let byteLen = 0;
    const offsets = {};

    const strToLatin1Bytes = (s) => {
      const arr = new Uint8Array(s.length);
      for (let i = 0; i < s.length; i++) arr[i] = s.charCodeAt(i) & 0xff;
      return arr;
    };
    const pushStr = (s) => {
      const b = strToLatin1Bytes(s);
      chunks.push(b);
      byteLen += b.length;
    };
    const pushBytes = (b) => {
      chunks.push(b);
      byteLen += b.length;
    };

    pushStr("%PDF-1.4\r\n%\xE2\xE3\xCF\xD3\r\n");

    let nextId = 1;
    const catalogId = nextId++;
    const pagesRootId = nextId++;
    const fontRegularId = nextId++;
    const fontBoldId = nextId++;
    const logoObjId = logo ? nextId++ : null;

    const pageEntries = pages.map((pOps) => ({
      pageId: nextId++,
      contentId: nextId++,
      streamText: pOps.join("\n"),
    }));

    const startObj = (id) => {
      offsets[id] = byteLen;
      pushStr(id + " 0 obj\r\n");
    };
    const endObj = () => pushStr("\r\nendobj\r\n");

    startObj(catalogId);
    pushStr("<< /Type /Catalog /Pages " + pagesRootId + " 0 R >>");
    endObj();

    startObj(pagesRootId);
    const kidsRef = pageEntries.map((p) => p.pageId + " 0 R").join(" ");
    pushStr("<< /Type /Pages /Kids [ " + kidsRef + " ] /Count " + pageEntries.length + " >>");
    endObj();

    startObj(fontRegularId);
    pushStr("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
    endObj();

    startObj(fontBoldId);
    pushStr("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>");
    endObj();

    if (logo && logoObjId) {
      startObj(logoObjId);
      pushStr(
        "<< /Type /XObject /Subtype /Image /Width " +
          logo.width +
          " /Height " +
          logo.height +
          " /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length " +
          logo.bytes.length +
          " >>\r\nstream\r\n"
      );
      pushBytes(logo.bytes);
      pushStr("\r\nendstream");
      endObj();
    }

    const xObjDict = logoObjId ? " /XObject << /Im1 " + logoObjId + " 0 R >>" : "";
    for (const p of pageEntries) {
      const contentBytes = strToLatin1Bytes(p.streamText);

      startObj(p.contentId);
      pushStr("<< /Length " + contentBytes.length + " >>\r\nstream\r\n");
      pushBytes(contentBytes);
      pushStr("\r\nendstream");
      endObj();

      startObj(p.pageId);
      pushStr(
        "<< /Type /Page /Parent " +
          pagesRootId +
          " 0 R /MediaBox [0 0 " +
          W +
          " " +
          H +
          "] /Resources << /Font << /F1 " +
          fontRegularId +
          " 0 R /F2 " +
          fontBoldId +
          " 0 R >>" +
          xObjDict +
          " >> /Contents " +
          p.contentId +
          " 0 R >>"
      );
      endObj();
    }

    const maxObjId = nextId - 1;
    const xrefStart = byteLen;
    pushStr("xref\r\n0 " + (maxObjId + 1) + "\r\n0000000000 65535 f \r\n");
    for (let id = 1; id <= maxObjId; id++) {
      pushStr(String(offsets[id] || 0).padStart(10, "0") + " 00000 n \r\n");
    }
    pushStr(
      "trailer\r\n<< /Size " +
        (maxObjId + 1) +
        " /Root " +
        catalogId +
        " 0 R >>\r\nstartxref\r\n" +
        xrefStart +
        "\r\n%%EOF"
    );

    return new Blob(chunks, { type: "application/pdf" });
  }

  const quoteEls = {
    openBtn: document.getElementById("open-quote-btn"),
    modal: document.getElementById("quote-modal"),
    closeBtn: document.getElementById("close-quote-modal"),
    cancelBtn: document.getElementById("cancel-quote-btn"),
    advisorLabel: document.getElementById("quote-advisor-label"),
    form: document.getElementById("quote-form"),
    customerName: document.getElementById("quote-customer-name"),
    customerCompany: document.getElementById("quote-customer-company"),
    quoteNumber: document.getElementById("quote-number"),
    validDays: document.getElementById("quote-valid-days"),
    currency: document.getElementById("quote-currency"),
    branch: document.getElementById("quote-branch"),
    itemsList: document.getElementById("quote-items-list"),
    addItemBtn: document.getElementById("add-quote-item-btn"),
    vatCheckbox: document.getElementById("quote-vat-checkbox"),
    discountInput: document.getElementById("quote-discount"),
    subtotalText: document.getElementById("quote-subtotal-text"),
    totalPreview: document.getElementById("quote-total-preview"),
    notes: document.getElementById("quote-notes"),
    status: document.getElementById("quote-form-status"),
    previewBtn: document.getElementById("preview-quote-btn"),
    attachBtn: document.getElementById("attach-quote-btn"),
    sendBtn: document.getElementById("send-quote-btn"),
  };

  function generateNextQuoteNumber() {
    const now = new Date();
    const yy = String(now.getFullYear()).slice(-2);
    const mm = String(now.getMonth() + 1).padStart(2, "0");
    const dd = String(now.getDate()).padStart(2, "0");
    const rnd = String(Math.floor(100 + Math.random() * 900));
    return "QT-" + yy + mm + dd + "-" + rnd;
  }

  function addQuoteItemRow(initial) {
    const init = initial || { description: "", qty: 1, unitPrice: "" };
    if (!quoteEls.itemsList) return null;
    const row = document.createElement("div");
    row.className = "quote-item-row";

    const descInput = document.createElement("input");
    descInput.type = "text";
    descInput.required = true;
    descInput.className = "q-desc";
    descInput.placeholder = "Product / Service (e.g. Hikvision 8CH IP Kit)";
    descInput.value = init.description || "";

    const qtyInput = document.createElement("input");
    qtyInput.type = "number";
    qtyInput.min = "1";
    qtyInput.step = "1";
    qtyInput.required = true;
    qtyInput.className = "q-qty";
    qtyInput.value = String(init.qty || 1);

    const priceInput = document.createElement("input");
    priceInput.type = "number";
    priceInput.min = "0";
    priceInput.step = "0.01";
    priceInput.required = true;
    priceInput.className = "q-price";
    priceInput.placeholder = "Unit Price";
    priceInput.value = init.unitPrice !== "" && init.unitPrice != null ? String(init.unitPrice) : "";

    const lineTotalEl = document.createElement("div");
    lineTotalEl.className = "quote-item-total";
    lineTotalEl.textContent = "0.00";

    const removeBtn = document.createElement("button");
    removeBtn.type = "button";
    removeBtn.className = "btn-danger-xs";
    removeBtn.textContent = "X";
    removeBtn.title = "Remove item";
    removeBtn.addEventListener("click", () => {
      if (quoteEls.itemsList.children.length <= 1) return;
      row.remove();
      recalcQuoteTotals();
    });

    [descInput, qtyInput, priceInput].forEach((inp) =>
      inp.addEventListener("input", recalcQuoteTotals)
    );

    row.append(descInput, qtyInput, priceInput, lineTotalEl, removeBtn);
    quoteEls.itemsList.appendChild(row);
    recalcQuoteTotals();
    return descInput;
  }

  function collectQuoteData() {
    const currency = quoteEls.currency?.value || "GYD";
    const rows = Array.from(quoteEls.itemsList?.querySelectorAll(".quote-item-row") || []);
    let subtotal = 0;

    const items = rows.map((row) => {
      const description = row.querySelector(".q-desc")?.value.trim() || "";
      const qty = Math.max(1, Number(row.querySelector(".q-qty")?.value) || 1);
      const unitPrice = Math.max(0, Number(row.querySelector(".q-price")?.value) || 0);
      const lineTotal = qty * unitPrice;
      subtotal += lineTotal;

      const totalEl = row.querySelector(".quote-item-total");
      if (totalEl) totalEl.textContent = formatQuoteCurrency(lineTotal, currency);

      return { description, qty, unitPrice, lineTotal };
    });

    const discount = Math.min(subtotal, Math.max(0, Number(quoteEls.discountInput?.value) || 0));
    const taxable = Math.max(0, subtotal - discount);
    const includeVat = Boolean(quoteEls.vatCheckbox?.checked);
    const vatAmount = includeVat ? taxable * 0.14 : 0;
    const grandTotal = taxable + vatAmount;

    const now = new Date();
    const validDays = Number(quoteEls.validDays?.value) || 7;
    const validDate = new Date(now.getTime() + validDays * 86400000);
    const fmtDate = (d) =>
      d.toLocaleDateString("en-US", { year: "numeric", month: "short", day: "2-digit" });

    const staff = state.session?.staff;
    const conv = state.activeConversation;

    return {
      quoteNumber: quoteEls.quoteNumber?.value.trim() || generateNextQuoteNumber(),
      issueDate: fmtDate(now),
      validUntil: fmtDate(validDate),
      currency,
      branch: quoteEls.branch?.value || "Lot 4 Mandela Ave, Georgetown",
      customerName: quoteEls.customerName?.value.trim() || conv?.customer_name || "Valued Customer",
      customerPhone: conv?.wa_user_id || "",
      customerCompany: quoteEls.customerCompany?.value.trim() || "",
      advisorName: staff?.fullName || "CTWT Sales Advisor",
      advisorEmail: staff?.email || "",
      items: items.filter((i) => i.description),
      subtotal,
      discount,
      includeVat,
      vatAmount,
      grandTotal,
      notes: quoteEls.notes?.value.trim() || "",
    };
  }

  function recalcQuoteTotals() {
    const q = collectQuoteData();
    if (quoteEls.subtotalText) {
      const parts = ["Subtotal: " + formatQuoteCurrency(q.subtotal, q.currency)];
      if (q.discount > 0) parts.push("Discount: -" + formatQuoteCurrency(q.discount, q.currency));
      if (q.includeVat) parts.push("VAT (14%): " + formatQuoteCurrency(q.vatAmount, q.currency));
      quoteEls.subtotalText.textContent = parts.join("  •  ");
    }
    if (quoteEls.totalPreview) {
      quoteEls.totalPreview.textContent = "Total: " + formatQuoteCurrency(q.grandTotal, q.currency);
    }
  }

  function openQuoteModal() {
    const c = state.activeConversation;
    if (!c || !quoteEls.modal) return;

    if (quoteEls.customerName) quoteEls.customerName.value = c.customer_name || "";
    if (quoteEls.customerCompany) quoteEls.customerCompany.value = "";
    if (quoteEls.quoteNumber) quoteEls.quoteNumber.value = generateNextQuoteNumber();
    if (quoteEls.discountInput) quoteEls.discountInput.value = "0";
    if (quoteEls.vatCheckbox) quoteEls.vatCheckbox.checked = false;

    const staffBranch = state.session?.staff?.branch || "";
    if (quoteEls.branch) {
      quoteEls.branch.value = staffBranch.includes("Giftland")
        ? "Giftland Mall, Georgetown"
        : "Lot 4 Mandela Ave, Georgetown";
    }

    if (quoteEls.advisorLabel) {
      const adv = state.session?.staff?.fullName || "Advisor";
      quoteEls.advisorLabel.textContent = "WhatsApp: " + c.wa_user_id + "  •  Prepared by: " + adv;
    }

    if (quoteEls.status) {
      quoteEls.status.textContent = "";
      quoteEls.status.classList.remove("error");
    }

    if (quoteEls.itemsList) {
      quoteEls.itemsList.textContent = "";
    }
    const firstInput = addQuoteItemRow();
    quoteEls.modal.classList.remove("hidden");
    firstInput?.focus();
    loadCtwtLogoForPdf();
  }

  function closeQuoteModal() {
    quoteEls.modal?.classList.add("hidden");
  }

  quoteEls.openBtn?.addEventListener("click", openQuoteModal);
  quoteEls.closeBtn?.addEventListener("click", closeQuoteModal);
  quoteEls.cancelBtn?.addEventListener("click", closeQuoteModal);
  quoteEls.modal?.addEventListener("click", (e) => {
    if (e.target === quoteEls.modal) closeQuoteModal();
  });
  quoteEls.addItemBtn?.addEventListener("click", () => {
    const inp = addQuoteItemRow();
    inp?.focus();
  });
  quoteEls.currency?.addEventListener("change", recalcQuoteTotals);
  quoteEls.vatCheckbox?.addEventListener("change", recalcQuoteTotals);
  quoteEls.discountInput?.addEventListener("input", recalcQuoteTotals);

  async function createQuoteFileObject() {
    const q = collectQuoteData();
    if (!q.items.length) {
      if (quoteEls.status) {
        quoteEls.status.classList.add("error");
        quoteEls.status.textContent = "Please add at least one product or service description.";
      }
      return null;
    }
    const blob = await buildCtwtQuotePdfBlob(q);
    const safeNum = q.quoteNumber.replace(/[^a-zA-Z0-9_-]+/g, "-");
    const filename = "CTWT-Quote-" + safeNum + ".pdf";
    const file = new File([blob], filename, { type: "application/pdf" });
    return { q, blob, file, filename };
  }

  quoteEls.previewBtn?.addEventListener("click", async () => {
    if (!quoteEls.form?.reportValidity()) return;
    const built = await createQuoteFileObject();
    if (!built) return;
    const url = URL.createObjectURL(built.blob);
    window.open(url, "_blank", "noopener,noreferrer");
  });

  quoteEls.attachBtn?.addEventListener("click", async () => {
    if (!quoteEls.form?.reportValidity()) return;
    const built = await createQuoteFileObject();
    if (!built) return;
    selectPdfFile(built.file);
    if (els.replyInput && !els.replyInput.value.trim()) {
      els.replyInput.value = "Quotation " + built.q.quoteNumber + " — Total: " + formatQuoteCurrency(built.q.grandTotal, built.q.currency);
    }
    closeQuoteModal();
  });

  quoteEls.form?.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!state.selectedId || state.isSending) return;
    const built = await createQuoteFileObject();
    if (!built) return;

    if (quoteEls.sendBtn) quoteEls.sendBtn.disabled = true;
    if (quoteEls.status) {
      quoteEls.status.classList.remove("error");
      quoteEls.status.textContent = "Generating & sending quotation PDF to WhatsApp...";
    }

    const caption =
      "Official Quotation " +
      built.q.quoteNumber +
      " from C.T. Williams Technologies Inc. — Total: " +
      formatQuoteCurrency(built.q.grandTotal, built.q.currency) +
      " (Valid until " +
      built.q.validUntil +
      ")";
    const pauseBot = els.pauseBotCheckbox?.checked ? "true" : "false";

    try {
      state.isSending = true;
      const sendAttempt = async (bearer) =>
        fetch("/crm/conversations/" + encodeURIComponent(state.selectedId) + "/document?pauseBot=" + pauseBot, {
          method: "POST",
          headers: {
            Authorization: "Bearer " + bearer,
            "Content-Type": "application/pdf",
            "X-Document-Filename": encodeURIComponent(built.filename),
            "X-Document-Caption": encodeURIComponent(caption),
          },
          body: built.file,
        });

      let res = await sendAttempt(state.session?.accessToken || "");
      if (res.status === 401 && typeof refreshAccessToken === "function") {
        const refreshed = await refreshAccessToken();
        if (refreshed) {
          res = await sendAttempt(state.session?.accessToken || "");
        }
      }

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (quoteEls.status) {
          quoteEls.status.classList.add("error");
          quoteEls.status.textContent = data.error || "Failed to send quotation PDF";
        }
        return;
      }

      if (data.mediaId) {
        docBlobCache.set(data.mediaId, URL.createObjectURL(built.blob));
      }

      closeQuoteModal();
      els.replyStatus.textContent = "Quotation " + built.q.quoteNumber + " sent to WhatsApp";
      await fetchMessages(state.selectedId, true);
      await fetchConversations();
    } catch {
      if (quoteEls.status) {
        quoteEls.status.classList.add("error");
        quoteEls.status.textContent = "Network error sending quotation PDF";
      }
    } finally {
      state.isSending = false;
      if (quoteEls.sendBtn) quoteEls.sendBtn.disabled = false;
    }
  });

  // --- Workspace Persistence ("Resume Where You Left Off" per Staff Account) ---
  const WORKSPACE_PREFIX = 'ctwt_inbox_workspace_v1:';
  let pendingRestoreConvId = null;

  function getWorkspaceKey() {
    const staffKey = state.session?.staff?.id || state.session?.staff?.email || '';
    return staffKey ? WORKSPACE_PREFIX + staffKey : null;
  }

  function loadWorkspaceState() {
    const key = getWorkspaceKey();
    if (!key) return { selectedId: null, filter: 'all', tab: 'inbox', drafts: {} };
    try {
      const raw = localStorage.getItem(key);
      const parsed = raw ? JSON.parse(raw) : null;
      return {
        selectedId: typeof parsed?.selectedId === 'string' ? parsed.selectedId : null,
        filter: ['all', 'unread', 'human', 'bot'].includes(parsed?.filter) ? parsed.filter : 'all',
        tab: parsed?.tab === 'admin' ? 'admin' : 'inbox',
        drafts: parsed?.drafts && typeof parsed.drafts === 'object' ? parsed.drafts : {},
      };
    } catch {
      return { selectedId: null, filter: 'all', tab: 'inbox', drafts: {} };
    }
  }

  function updateWorkspaceState(patch) {
    const key = getWorkspaceKey();
    if (!key) return;
    try {
      const current = loadWorkspaceState();
      localStorage.setItem(key, JSON.stringify({ ...current, ...patch }));
    } catch {}
  }

  function saveDraftForConversation(convId, text) {
    if (!convId) return;
    const current = loadWorkspaceState();
    const drafts = { ...(current.drafts || {}) };
    if (text && text.trim()) {
      drafts[convId] = text;
      const keys = Object.keys(drafts);
      if (keys.length > 30) delete drafts[keys[0]];
    } else {
      delete drafts[convId];
    }
    updateWorkspaceState({ drafts });
  }

  els.filterBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      updateWorkspaceState({ filter: btn.dataset.filter || 'all' });
    });
  });

  els.replyInput?.addEventListener('input', () => {
    if (state.selectedId) {
      saveDraftForConversation(state.selectedId, els.replyInput.value);
    }
  });

  const _prevSwitchTabForWorkspace = switchTab;
  switchTab = function (tab) {
    _prevSwitchTabForWorkspace(tab);
    updateWorkspaceState({ tab: tab === 'admin' ? 'admin' : 'inbox' });
  };

  const _prevFetchMessagesForWorkspace = fetchMessages;
  fetchMessages = async function (conversationId, scroll = false) {
    if (scroll && conversationId === state.selectedId && els.replyInput && els.replyInput.value === '') {
      saveDraftForConversation(conversationId, '');
    }
    return _prevFetchMessagesForWorkspace(conversationId, scroll);
  };

  const _prevSelectConvForWorkspace = selectConversation;
  selectConversation = async function (conversationId) {
    const prevId = state.selectedId;
    if (prevId && prevId !== conversationId && els.replyInput) {
      saveDraftForConversation(prevId, els.replyInput.value);
    }
    updateWorkspaceState({ selectedId: conversationId });
    const ws = loadWorkspaceState();
    if (els.replyInput && prevId !== conversationId) {
      els.replyInput.value = ws.drafts?.[conversationId] || '';
    }
    return _prevSelectConvForWorkspace(conversationId);
  };

  const _prevShowAppForWorkspace = showApp;
  showApp = function () {
    const ws = loadWorkspaceState();
    state.filter = ws.filter || 'all';
    els.filterBtns.forEach((b) => {
      b.classList.toggle('active', (b.dataset.filter || 'all') === state.filter);
    });
    pendingRestoreConvId = pendingDeepLinkConvId ? null : ws.selectedId;

    _prevShowAppForWorkspace();

    const canOpenAdmin =
      state.session?.staff?.role === 'admin' && !adminEls.navTabs?.classList.contains('hidden');
    if (!pendingDeepLinkConvId && ws.tab === 'admin' && canOpenAdmin) {
      _prevSwitchTabForWorkspace('admin');
    } else {
      _prevSwitchTabForWorkspace('inbox');
    }
  };

  const _prevRenderConvsForWorkspace = renderConversations;
  renderConversations = function () {
    _prevRenderConvsForWorkspace();
    if (!pendingDeepLinkConvId && !state.selectedId && pendingRestoreConvId) {
      const targetId = pendingRestoreConvId;
      pendingRestoreConvId = null;
      if (state.conversations.some((c) => c.id === targetId)) {
        selectConversation(targetId);
      }
    }
  };

  const _prevSignOutForWorkspace = signOut;
  signOut = function () {
    pendingRestoreConvId = null;
    if (els.replyInput) els.replyInput.value = '';
    els.chatContainer?.classList.add('hidden');
    els.emptyState?.classList.remove('hidden');
    _prevSignOutForWorkspace();
  };
  els.logoutBtn?.removeEventListener('click', _prevSignOutForWorkspace);
  els.logoutBtn?.addEventListener('click', () => signOut());

    init();
})();


// --- Sales by Advisor Date Filter & CSV Export ---
(function () {
  var currentSalesRange = "today";

  function getRangeStart(rangeKey) {
    var now = new Date();
    if (rangeKey === "all") return null;
    if (rangeKey === "today") {
      return new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    }
    if (rangeKey === "week") {
      var day = now.getDay();
      var diff = day === 0 ? 6 : day - 1;
      return new Date(now.getFullYear(), now.getMonth(), now.getDate() - diff).getTime();
    }
    if (rangeKey === "month") {
      return new Date(now.getFullYear(), now.getMonth(), 1).getTime();
    }
    return null;
  }

  function filterSalesRows(rows, rangeKey) {
    var startTs = getRangeStart(rangeKey);
    if (!Array.isArray(rows) || !startTs) return Array.isArray(rows) ? rows : [];
    return rows.filter(function (row) {
      var rawDate =
        (row && (row.created_at || row.createdAt || row.date || row.sold_at || row.timestamp)) || null;
      if (!rawDate) return true;
      var ts = typeof rawDate === "number" ? rawDate : Date.parse(rawDate);
      return Number.isNaN(ts) ? true : ts >= startTs;
    });
  }

  function toCsvCell(val) {
    var str = val === null || val === undefined ? "" : String(val);
    if (/[",\n\r]/.test(str)) {
      return '"' + str.replace(/"/g, '""') + '"';
    }
    return str;
  }

  function formatDateRangeLabel(rangeKey) {
    var now = new Date();
    var fmt = function (d) {
      return d.toISOString().slice(0, 10);
    };
    var todayStr = fmt(now);
    if (rangeKey === "today") return todayStr + " to " + todayStr;
    if (rangeKey === "week") {
      var day = now.getDay();
      var diff = day === 0 ? 6 : day - 1;
      var start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - diff);
      return fmt(start) + " to " + todayStr;
    }
    if (rangeKey === "month") {
      var monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
      return fmt(monthStart) + " to " + todayStr;
    }
    return "All Time";
  }

  function exportSalesByAdvisorCsv() {
    var rangeKey = window.__salesByAdvisorRange || currentSalesRange || "all";
    var rangeLabel = formatDateRangeLabel(rangeKey);
    var lines = [];
    var headers = ["Asesor", "Cantidad de Ventas", "Total", "Rango de Fechas"];
    lines.push(headers.map(toCsvCell).join(","));

    var tbody = document.getElementById("advisor-sales-body");
    var dataRows = 0;

    if (tbody) {
      Array.from(tbody.querySelectorAll("tr")).forEach(function (tr) {
        var cells = Array.from(tr.querySelectorAll("td")).map(function (td) {
          return td.innerText.trim();
        });
        // Columns in #advisor-sales-body: Advisor | Channel | Orders | Units | Revenue
        if (cells.length >= 5) {
          var advisor = cells[0];
          var salesCount = cells[2];
          var totalVal = cells[4];
          lines.push([advisor, salesCount, totalVal, rangeLabel].map(toCsvCell).join(","));
          dataRows++;
        }
      });
    }

    if (dataRows === 0) {
      lines.push(["Sin datos", "0", "GYD 0", rangeLabel].map(toCsvCell).join(","));
    }

    var blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8;" });
    var url = URL.createObjectURL(blob);
    var link = document.createElement("a");
    link.href = url;
    link.download = "sales-by-advisor-" + rangeKey + ".csv";
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }

  function bindSalesControls() {
    document.querySelectorAll("[data-sales-range]").forEach(function (btn) {
      if (btn.dataset.salesBound) return;
      btn.dataset.salesBound = "1";
      btn.addEventListener("click", function () {
        currentSalesRange = btn.getAttribute("data-sales-range") || "all";
        window.__salesByAdvisorRange = currentSalesRange;
        document.querySelectorAll("[data-sales-range]").forEach(function (b) {
          b.classList.toggle("active", b === btn);
        });
        document.dispatchEvent(
          new CustomEvent("sales:range-change", { detail: { range: currentSalesRange } })
        );
      });
    });

    var exportBtn = document.getElementById("export-sales-csv-btn");
    if (exportBtn && !exportBtn.dataset.exportBound) {
      exportBtn.dataset.exportBound = "1";
      exportBtn.addEventListener("click", exportSalesByAdvisorCsv);
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bindSalesControls);
  } else {
    bindSalesControls();
  }
  setTimeout(bindSalesControls, 400);
})();


// --- Direct Sales by Advisor Range + CSV Hook ---
(function () {
  var origRenderSalesSummary = typeof renderSalesSummary === "function" ? renderSalesSummary : null;
  var origLoadAdminData = typeof loadAdminData === "function" ? loadAdminData : null;

  function getStartTs(range) {
    var now = new Date();
    if (range === "all") return null;
    if (range === "today") return new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    if (range === "week") {
      var d = now.getDay();
      return new Date(now.getFullYear(), now.getMonth(), now.getDate() - (d === 0 ? 6 : d - 1)).getTime();
    }
    if (range === "month") return new Date(now.getFullYear(), now.getMonth(), 1).getTime();
    return null;
  }

  function filterByRange(list, range) {
    var startTs = getStartTs(range);
    if (!Array.isArray(list) || !startTs) return Array.isArray(list) ? list : [];
    return list.filter(function (item) {
      var raw = item && (item.created_at || item.createdAt || item.date || item.soldAt || item.sold_at);
      if (!raw) return true;
      var ts = typeof raw === "number" ? raw : Date.parse(raw);
      return Number.isNaN(ts) ? true : ts >= startTs;
    });
  }

  if (origRenderSalesSummary) {
    renderSalesSummary = function (data) {
      var range = window.__salesByAdvisorRange || "today";
      var advisors = filterByRange((data && data.byAdvisor) || [], range);
      var recent = filterByRange((data && data.recentSales) || [], range);
      window.__lastSalesByAdvisorRows = advisors.map(function (a) {
        return {
          advisor: a.advisorName || "",
          channel: a.soldByType || "",
          orders: a.salesCount || 0,
          units: a.totalUnits || 0,
          revenue: a.totalRevenue || 0,
          currency: a.currency || "GYD",
          range: range,
        };
      });
      return origRenderSalesSummary({
        totals: data && data.totals ? data.totals : {},
        byAdvisor: advisors,
        recentSales: recent,
      });
    };
  }

  if (origLoadAdminData) {
    loadAdminData = async function () {
      var range = window.__salesByAdvisorRange || "today";
      var res = await apiFetch("/crm/admin/sales-summary?range=" + encodeURIComponent(range));
      if (res && res.ok) {
        var json = await res.json().catch(function () { return null; });
        if (json) renderSalesSummary(json);
      }
      return origLoadAdminData();
    };
  }

  document.addEventListener("sales:range-change", function () {
    if (typeof window.__reloadAdminSales === "function") window.__reloadAdminSales();
  });
})();


