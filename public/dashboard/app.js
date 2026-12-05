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
    list.textContent = '';
    for (const m of state.messages) {
      const senderType = m.sender === 'customer' ? 'customer' : m.sender === 'bot' ? 'bot' : 'staff';
      const dir = m.direction === 'in' || senderType === 'customer' ? 'in' : 'out';
      const row = document.createElement('div');
      row.className = `msg-row ${dir} ${senderType}`;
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
              const blob = await res.blob();
              const blobUrl = URL.createObjectURL(blob);
              audioBlobCache.set(mediaId, blobUrl);
              const audioEl = document.createElement('audio');
              audioEl.controls = true;
              audioEl.autoplay = true;
              audioEl.className = 'wa-audio-player';
              audioEl.src = blobUrl;
              audioWrap.textContent = '';
              audioWrap.appendChild(audioEl);
            } catch {
              loadBtn.disabled = false;
              loadBtn.textContent = 'Failed to load audio (retry)';
            }
          });
          audioWrap.appendChild(loadBtn);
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
      list.appendChild(row);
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

  function startPolling() {
    stopPolling();
    pollOnce();
    state.pollTimer = setInterval(pollOnce, POLL_MS);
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
        apiFetch('/crm/admin/sales-summary'),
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


    init();
})();
