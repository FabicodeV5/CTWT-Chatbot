(() => {
  const prefersReducedMotion = () =>
    window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  const easePower3Out = (t) => 1 - Math.pow(1 - t, 3);
  const easePower3InOut = (t) =>
    t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;

  // --- 1. Liquid Sliding Pill (clip-path inset: lead 360ms / trail 550ms) ---
  function attachSlidingPill(containerSelector, itemSelector, radiusPx = 8) {
    const container = document.querySelector(containerSelector);
    if (!container) return;

    const pill = document.createElement('div');
    pill.className = 'motion-pill';
    pill.setAttribute('aria-hidden', 'true');
    container.prepend(pill);
    container.classList.add('has-motion-pill');

    let current = null;
    let rafId = null;

    const getBox = (el) => {
      const W = container.clientWidth;
      const H = container.clientHeight;
      if (!W || !H || !el) return null;
      return {
        l: el.offsetLeft,
        t: el.offsetTop,
        r: Math.max(0, W - (el.offsetLeft + el.offsetWidth)),
        b: Math.max(0, H - (el.offsetTop + el.offsetHeight)),
      };
    };

    const paint = (st) => {
      pill.style.clipPath = `inset(${st.t.toFixed(1)}px ${st.r.toFixed(1)}px ${st.b.toFixed(1)}px ${st.l.toFixed(1)}px round ${radiusPx}px)`;
    };

    const moveTo = (target, instant = false) => {
      const to = getBox(target);
      if (!to) return;

      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }

      if (instant || !current || prefersReducedMotion()) {
        current = { ...to };
        paint(current);
        return;
      }

      const from = { ...current };
      const vertical = Math.abs(to.t - from.t) > Math.abs(to.l - from.l);
      const fwd = vertical ? to.t > from.t : to.l > from.l;
      const [lead, trail] = vertical
        ? fwd ? ['b', 't'] : ['t', 'b']
        : fwd ? ['r', 'l'] : ['l', 'r'];
      const cross = vertical ? ['l', 'r'] : ['t', 'b'];

      const start = performance.now();
      const dLead = 360;
      const dTrail = 550;
      const dCross = 450;

      const tick = (now) => {
        const elapsed = now - start;
        const pLead = easePower3Out(Math.min(1, elapsed / dLead));
        const pTrail = easePower3InOut(Math.min(1, elapsed / dTrail));
        const pCross = easePower3InOut(Math.min(1, elapsed / dCross));

        current[lead] = from[lead] + (to[lead] - from[lead]) * pLead;
        current[trail] = from[trail] + (to[trail] - from[trail]) * pTrail;
        current[cross[0]] = from[cross[0]] + (to[cross[0]] - from[cross[0]]) * pCross;
        current[cross[1]] = from[cross[1]] + (to[cross[1]] - from[cross[1]]) * pCross;

        paint(current);

        if (elapsed < dTrail) {
          rafId = requestAnimationFrame(tick);
        } else {
          current = { ...to };
          paint(current);
          rafId = null;
        }
      };

      rafId = requestAnimationFrame(tick);
    };

    const syncActive = (instant = false) => {
      const active = container.querySelector(`${itemSelector}.active`);
      if (active) moveTo(active, instant);
    };

    container.addEventListener('click', (e) => {
      const btn = e.target.closest(itemSelector);
      if (!btn) return;
      requestAnimationFrame(() => moveTo(btn, false));
    });

    const mo = new MutationObserver(() => syncActive(false));
    mo.observe(container, { attributes: true, subtree: true, attributeFilter: ['class'] });

    window.addEventListener('resize', () => syncActive(true));
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(() => syncActive(true));
      ro.observe(container);
    }
    requestAnimationFrame(() => syncActive(true));
    setTimeout(() => syncActive(true), 250);
  }

  // --- 2. Success Tick Toast (470ms choreographed SVG circle + tick) ---
  let toastTimer = null;

  function showSuccessToast(message) {
    if (!message) return;
    let toast = document.getElementById('ctwt-motion-toast');
    if (!toast) {
      toast = document.createElement('div');
      toast.id = 'ctwt-motion-toast';
      toast.className = 'motion-toast';
      toast.setAttribute('role', 'status');
      toast.setAttribute('aria-live', 'polite');
      document.body.appendChild(toast);
    }

    toast.innerHTML = `
      <svg class="motion-tick-svg" viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
        <circle class="motion-tick-circle" cx="12" cy="12" r="10" fill="none" stroke="currentColor" stroke-width="2" />
        <path class="motion-tick-check" d="M7.5 12.3l3 3.1 6.2-6.5" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
      <span class="motion-toast-text"></span>
    `;
    toast.querySelector('.motion-toast-text').textContent = message;

    toast.classList.remove('visible');
    void toast.offsetWidth;
    toast.classList.add('visible');

    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast.classList.remove('visible');
    }, 2800);
  }

  function bindSuccessWatchers() {
    const statusIds = [
      'reply-status',
      'sale-form-status',
      'quote-form-status',
      'pwd-form-status',
      'staff-form-status',
    ];
    const successPattern = /^(sent|photo sent|pdf sent|quotation .* sent|created |sale |saved|password updated|updated )/i;

    statusIds.forEach((id) => {
      const el = document.getElementById(id);
      if (!el) return;
      let lastText = '';
      const observer = new MutationObserver(() => {
        const text = (el.textContent || '').trim();
        if (!text || text === lastText || el.classList.contains('error')) return;
        lastText = text;
        if (successPattern.test(text)) {
          showSuccessToast(text);
        }
      });
      observer.observe(el, { childList: true, characterData: true, subtree: true });
    });
  }

  // --- 3. Deterministic Avatars, Jump-to-Latest & Animated KPIs ---
  const AVATAR_PALETTE = [
    ['#dbeafe', '#1d4ed8'],
    ['#dcfce7', '#15803d'],
    ['#fef3c7', '#b45309'],
    ['#ede9fe', '#6d28d9'],
    ['#fce7f3', '#be185d'],
    ['#e0f2fe', '#0369a1'],
    ['#ffedd5', '#c2410c'],
    ['#f1f5f9', '#334155'],
  ];

  function hashString(str) {
    let h = 0;
    for (let i = 0; i < str.length; i++) {
      h = ((h << 5) - h + str.charCodeAt(i)) | 0;
    }
    return Math.abs(h);
  }

  function getInitials(label) {
    const clean = String(label || '').trim();
    if (!clean) return '?';
    const words = clean.replace(/[^a-zA-Z0-9\s]/g, '').split(/\s+/).filter(Boolean);
    if (words.length >= 2 && /[a-zA-Z]/.test(words[0][0])) {
      return (words[0][0] + words[1][0]).toUpperCase();
    }
    if (/^[+\d\s()-]+$/.test(clean)) {
      const digits = clean.replace(/\D/g, '');
      return digits.slice(-2) || '#';
    }
    return clean.slice(0, 2).toUpperCase();
  }

  function enhanceConversationAvatars() {
    const list = document.getElementById('conversation-list');
    if (!list) return;

    const decorate = () => {
      list.querySelectorAll('.conv-item').forEach((item) => {
        if (item.dataset.avatarDone) return;
        const nameEl = item.querySelector('.conv-name');
        if (!nameEl) return;
        item.dataset.avatarDone = '1';

        const label = (nameEl.textContent || '').trim();
        const [bg, fg] = AVATAR_PALETTE[hashString(label) % AVATAR_PALETTE.length];

        const avatar = document.createElement('div');
        avatar.className = 'conv-avatar';
        avatar.style.background = bg;
        avatar.style.color = fg;
        avatar.textContent = getInitials(label);

        const body = document.createElement('div');
        body.className = 'conv-body';
        while (item.firstChild) {
          body.appendChild(item.firstChild);
        }
        item.classList.add('has-avatar');
        item.append(avatar, body);
      });
    };

    const obs = new MutationObserver(decorate);
    obs.observe(list, { childList: true });
    decorate();
  }

  function setupJumpToLatest() {
    const chatContainer = document.getElementById('chat-container');
    const messageList = document.getElementById('message-list');
    if (!chatContainer || !messageList || document.getElementById('jump-latest-btn')) return;

    const btn = document.createElement('button');
    btn.id = 'jump-latest-btn';
    btn.type = 'button';
    btn.className = 'jump-latest-btn';
    btn.textContent = '↓ Latest';
    chatContainer.appendChild(btn);

    const updateVisibility = () => {
      const distFromBottom = messageList.scrollHeight - messageList.scrollTop - messageList.clientHeight;
      btn.classList.toggle('visible', distFromBottom > 140);
    };

    messageList.addEventListener('scroll', updateVisibility, { passive: true });
    btn.addEventListener('click', () => {
      messageList.scrollTo({
        top: messageList.scrollHeight,
        behavior: prefersReducedMotion() ? 'auto' : 'smooth',
      });
    });

    const obs = new MutationObserver(updateVisibility);
    obs.observe(messageList, { childList: true });
  }

  function setupAnimatedKpis() {
    const ids = ['kpi-orders', 'kpi-units', 'kpi-revenue'];
    ids.forEach((id) => {
      const el = document.getElementById(id);
      if (!el) return;
      let lastValue = null;
      let isAnimating = false;

      const obs = new MutationObserver(() => {
        if (isAnimating) return;
        const raw = (el.textContent || '').trim();
        const match = raw.match(/^([^\d-]*)([\d,]+(?:\.\d+)?)(.*)$/);
        if (!match) return;

        const prefix = match[1] || '';
        const target = Number(match[2].replace(/,/g, ''));
        const suffix = match[3] || '';
        if (Number.isNaN(target)) return;

        if (lastValue === null || lastValue === target || prefersReducedMotion()) {
          lastValue = target;
          return;
        }

        const startVal = lastValue;
        lastValue = target;
        const start = performance.now();
        const duration = 420;
        isAnimating = true;

        const step = (now) => {
          const p = easePower3Out(Math.min(1, (now - start) / duration));
          const val = Math.round(startVal + (target - startVal) * p);
          el.textContent = prefix + val.toLocaleString('en-US') + suffix;
          if (p < 1) {
            requestAnimationFrame(step);
          } else {
            el.textContent = raw;
            isAnimating = false;
          }
        };

        requestAnimationFrame(step);
      });

      obs.observe(el, { childList: true, characterData: true, subtree: true });
    });
  }

  // --- 4. Dark Mode Toggle (persisted in localStorage) ---
  function setupThemeToggle() {
    const topbarRight = document.querySelector('.topbar-right');
    if (!topbarRight || document.getElementById('theme-toggle-btn')) return;

    const btn = document.createElement('button');
    btn.id = 'theme-toggle-btn';
    btn.type = 'button';
    btn.className = 'btn-ghost theme-toggle-btn';

    const syncUi = () => {
      const isDark = document.documentElement.dataset.theme === 'dark';
      const icon = isDark
        ? '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="5"></circle><line x1="12" y1="1" x2="12" y2="3"></line><line x1="12" y1="21" x2="12" y2="23"></line><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"></line><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"></line><line x1="1" y1="12" x2="3" y2="12"></line><line x1="21" y1="12" x2="23" y2="12"></line><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"></line><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"></line></svg>'
        : '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"></path></svg>';
      btn.innerHTML = icon + '<span class="menu-item-label">' + (isDark ? 'Light Mode' : 'Dark Mode') + '</span>';
      btn.title = isDark ? 'Switch to Light Mode' : 'Switch to Dark Mode';
      btn.setAttribute('aria-label', btn.title);
      const metaTheme = document.querySelector('meta[name="theme-color"]');
      if (metaTheme) metaTheme.setAttribute('content', isDark ? '#0f172a' : '#1e2429');
    };

    const applyTheme = (nextDark) => {
      if (nextDark) {
        document.documentElement.dataset.theme = 'dark';
        localStorage.setItem('ctwt_inbox_theme_v1', 'dark');
      } else {
        delete document.documentElement.dataset.theme;
        localStorage.setItem('ctwt_inbox_theme_v1', 'light');
      }
      syncUi();
    };

    btn.addEventListener('click', (e) => {
      const nextDark = document.documentElement.dataset.theme !== 'dark';

      if (prefersReducedMotion()) {
        applyTheme(nextDark);
        return;
      }

      // Native View Transitions API: GPU-accelerated radial reveal from click point
      if (typeof document.startViewTransition === 'function') {
        const rect = btn.getBoundingClientRect();
        const x = e.clientX || rect.left + rect.width / 2;
        const y = e.clientY || rect.top + rect.height / 2;
        const endRadius = Math.hypot(
          Math.max(x, window.innerWidth - x),
          Math.max(y, window.innerHeight - y)
        );

        const transition = document.startViewTransition(() => {
          applyTheme(nextDark);
        });

        transition.ready.then(() => {
          document.documentElement.animate(
            {
              clipPath: [
                `circle(0px at ${x}px ${y}px)`,
                `circle(${endRadius}px at ${x}px ${y}px)`,
              ],
            },
            {
              duration: 680,
              easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
              pseudoElement: '::view-transition-new(root)',
            }
          );
        }).catch(() => {});
        return;
      }

      // Fallback for browsers without View Transitions: smooth surface fade
      document.documentElement.classList.add('theme-transitioning');
      applyTheme(nextDark);
      setTimeout(() => {
        document.documentElement.classList.remove('theme-transitioning');
      }, 460);
    });

    syncUi();
    topbarRight.prepend(btn);
  }

  // --- 5. Composer Auto-Grow Textarea ---
  function setupComposerAutoGrow() {
    const input = document.getElementById('reply-input');
    const form = document.getElementById('reply-form');
    if (!input) return;

    const resize = () => {
      input.style.height = 'auto';
      input.style.height = Math.min(input.scrollHeight, 140) + 'px';
    };

    input.addEventListener('input', resize);
    form?.addEventListener('submit', () => setTimeout(resize, 0));
    resize();
  }

  // --- 6. Executive Topbar Polish (Clean Push SVG + Divider) ---
  function enhanceTopbarActions() {
    const topbarRight = document.querySelector('.topbar-right');
    if (!topbarRight || topbarRight.dataset.polished) return;
    topbarRight.dataset.polished = '1';

    const staffBadge = document.getElementById('staff-badge');
    if (staffBadge && !topbarRight.querySelector('.topbar-divider')) {
      const div = document.createElement('span');
      div.className = 'topbar-divider';
      div.setAttribute('aria-hidden', 'true');
      topbarRight.insertBefore(div, staffBadge);
    }

    const cleanPushEmoji = () => {
      const pushBtn = document.getElementById('push-btn');
      if (!pushBtn) return;
      const raw = (pushBtn.textContent || '').replace(/[🔔🔕]/g, '').trim();
      if (!raw || pushBtn.dataset.lastLabel === raw) return;
      pushBtn.dataset.lastLabel = raw;
      const isOn = /on/i.test(raw);
      pushBtn.classList.toggle('push-on', isOn);
      pushBtn.innerHTML =
        '<svg width="13.5" height="13.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"></path><path d="M13.73 21a2 2 0 0 1-3.46 0"></path></svg><span></span>';
      pushBtn.querySelector('span').textContent = raw;
    };

    const obs = new MutationObserver(cleanPushEmoji);
    obs.observe(topbarRight, { childList: true, subtree: true, characterData: true });
    cleanPushEmoji();
  }

  // --- 7. Executive Account Dropdown Menu ---
  function setupAccountDropdown() {
    const topbarRight = document.querySelector('.topbar-right');
    if (!topbarRight || document.getElementById('account-menu-wrap')) return;

    const wrap = document.createElement('div');
    wrap.id = 'account-menu-wrap';
    wrap.className = 'account-menu-wrap';

    const trigger = document.createElement('button');
    trigger.id = 'account-menu-trigger';
    trigger.type = 'button';
    trigger.className = 'account-trigger';
    trigger.setAttribute('aria-haspopup', 'menu');
    trigger.setAttribute('aria-expanded', 'false');
    trigger.innerHTML = `
      <span class="account-avatar" id="account-avatar">ST</span>
      <span class="account-name" id="account-trigger-name">Account</span>
      <svg class="account-chevron" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <polyline points="6 9 12 15 18 9"></polyline>
      </svg>
    `;

    const panel = document.createElement('div');
    panel.id = 'account-menu-panel';
    panel.className = 'account-menu-panel';
    panel.setAttribute('role', 'menu');

    const header = document.createElement('div');
    header.className = 'account-menu-header';

    const prefLabel = document.createElement('div');
    prefLabel.className = 'account-menu-section';
    prefLabel.textContent = 'Preferences';

    const prefGroup = document.createElement('div');
    prefGroup.className = 'account-menu-group';

    const divider = document.createElement('div');
    divider.className = 'account-menu-divider';

    const acctLabel = document.createElement('div');
    acctLabel.className = 'account-menu-section';
    acctLabel.textContent = 'Account';

    const acctGroup = document.createElement('div');
    acctGroup.className = 'account-menu-group';

    const staffBadge = document.getElementById('staff-badge');
    const themeBtn = document.getElementById('theme-toggle-btn');
    const alertsBtn = document.getElementById('alerts-btn');
    const pushBtn = document.getElementById('push-btn');
    const pwdBtn = document.getElementById('change-pwd-btn');
    const logoutBtn = document.getElementById('logout-btn');

    if (staffBadge) header.appendChild(staffBadge);
    if (themeBtn) { themeBtn.classList.add('account-menu-item'); prefGroup.appendChild(themeBtn); }
    if (alertsBtn) { alertsBtn.classList.add('account-menu-item'); prefGroup.appendChild(alertsBtn); }
    if (pushBtn) { pushBtn.classList.add('account-menu-item'); prefGroup.appendChild(pushBtn); }
    if (pwdBtn) {
      pwdBtn.classList.add('account-menu-item');
      pwdBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect><path d="M7 11V7a5 5 0 0 1 10 0v4"></path></svg><span>Change Password</span>';
      acctGroup.appendChild(pwdBtn);
    }
    if (logoutBtn) {
      logoutBtn.classList.add('account-menu-item', 'account-menu-danger');
      logoutBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"></path><polyline points="16 17 21 12 16 7"></polyline><line x1="21" y1="12" x2="9" y2="12"></line></svg><span>Sign Out</span>';
      acctGroup.appendChild(logoutBtn);
    }

    // Quitar el divisor viejo de la topbar si existía
    topbarRight.querySelector('.topbar-divider')?.remove();

    panel.append(header, prefLabel, prefGroup, divider, acctLabel, acctGroup);
    wrap.append(trigger, panel);
    topbarRight.appendChild(wrap);

    const setOpen = (open) => {
      wrap.classList.toggle('open', open);
      trigger.setAttribute('aria-expanded', open ? 'true' : 'false');
    };

    trigger.addEventListener('click', (e) => {
      e.stopPropagation();
      setOpen(!wrap.classList.contains('open'));
    });

    document.addEventListener('click', (e) => {
      if (!wrap.contains(e.target)) setOpen(false);
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') setOpen(false);
    });

    pwdBtn?.addEventListener('click', () => setOpen(false));
    logoutBtn?.addEventListener('click', () => setOpen(false));

    // Sincronizar avatar e iniciales desde #staff-badge
    const syncIdentity = () => {
      const raw = (staffBadge?.textContent || '').trim();
      const nameOnly = raw.replace(/\s*\([^)]*\)\s*$/, '').trim() || 'Account';
      const avatarEl = document.getElementById('account-avatar');
      const nameEl = document.getElementById('account-trigger-name');
      if (nameEl) nameEl.textContent = nameOnly;
      if (avatarEl) avatarEl.textContent = getInitials(nameOnly);
    };

    if (staffBadge) {
      const obs = new MutationObserver(syncIdentity);
      obs.observe(staffBadge, { childList: true, characterData: true, subtree: true });
    }
    syncIdentity();
  }

  // --- 8. Shimmer Skeleton Loaders (Inbox, Chat & Admin Tables) ---
  function buildConversationSkeletons(count = 6) {
    const frag = document.createDocumentFragment();
    for (let i = 0; i < count; i++) {
      const row = document.createElement('div');
      row.className = 'skel-conv-item';
      row.setAttribute('aria-hidden', 'true');
      row.innerHTML = `
        <div class="skel skel-avatar"></div>
        <div class="skel-conv-body">
          <div class="skel-row-between">
            <div class="skel skel-line" style="width:${52 + (i % 3) * 14}%"></div>
            <div class="skel skel-line-xs" style="width:36px"></div>
          </div>
          <div class="skel skel-line-sm" style="width:${70 + (i % 2) * 18}%"></div>
          <div class="skel-pill-row">
            <div class="skel skel-pill" style="width:42px"></div>
            <div class="skel skel-pill" style="width:68px"></div>
          </div>
        </div>
      `;
      frag.appendChild(row);
    }
    return frag;
  }

  function buildMessageSkeletons() {
    const frag = document.createDocumentFragment();
    const layout = [
      { dir: 'in', w: '56%', h: 46 },
      { dir: 'out', w: '48%', h: 38 },
      { dir: 'in', w: '64%', h: 62 },
      { dir: 'out', w: '42%', h: 38 },
      { dir: 'in', w: '50%', h: 44 },
    ];
    layout.forEach((item) => {
      const row = document.createElement('div');
      row.className = `skel-msg-row ${item.dir}`;
      row.setAttribute('aria-hidden', 'true');
      row.innerHTML = `
        <div class="skel skel-line-xs" style="width:74px"></div>
        <div class="skel skel-bubble" style="width:${item.w};height:${item.h}px"></div>
      `;
      frag.appendChild(row);
    });
    return frag;
  }

  function buildTableSkeletonRows(cols, rows = 3) {
    const frag = document.createDocumentFragment();
    for (let r = 0; r < rows; r++) {
      const tr = document.createElement('tr');
      tr.className = 'skel-table-row';
      tr.setAttribute('aria-hidden', 'true');
      for (let c = 0; c < cols; c++) {
        const td = document.createElement('td');
        const bar = document.createElement('div');
        bar.className = 'skel skel-line-sm';
        bar.style.width = c === 0 ? '72%' : c === cols - 1 ? '55%' : '48%';
        td.appendChild(bar);
        tr.appendChild(td);
      }
      frag.appendChild(tr);
    }
    return frag;
  }

  function setupSkeletonLoaders() {
    // 1. Initial conversation list skeleton
    const convList = document.getElementById('conversation-list');
    if (convList && convList.children.length === 0) {
      convList.appendChild(buildConversationSkeletons(6));
    }

    // 2. Instant message thread skeleton when switching conversations
    const msgList = document.getElementById('message-list');
    convList?.addEventListener(
      'click',
      (e) => {
        const item = e.target.closest('.conv-item');
        if (!item || item.classList.contains('active') || !msgList) return;
        msgList.textContent = '';
        msgList.appendChild(buildMessageSkeletons());
      },
      true
    );

    // 3. Admin tables initial loading skeletons
    const tableConfigs = [
      { id: 'advisor-sales-body', cols: 5, rows: 3 },
      { id: 'recent-sales-body', cols: 4, rows: 3 },
      { id: 'staff-table-body', cols: 5, rows: 3 },
    ];
    tableConfigs.forEach(({ id, cols, rows }) => {
      const tbody = document.getElementById(id);
      if (!tbody) return;
      if (/loading/i.test(tbody.textContent || '')) {
        tbody.textContent = '';
        tbody.appendChild(buildTableSkeletonRows(cols, rows));
      }
    });
  }

  // --- 9. Rich Chat Bubbles (Markdown, Tables, Grouping & Copy Action) ---
  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatInlineMarkdown(rawText) {
    const links = [];
    const withPlaceholders = String(rawText || '').replace(/https?:\/\/[^\s<]+/g, (match) => {
      let url = match;
      let trailing = '';
      while (/[.,;:!?)]$/.test(url)) {
        trailing = url.slice(-1) + trailing;
        url = url.slice(0, -1);
      }
      const idx = links.length;
      links.push(url);
      return `\u0000L${idx}\u0000${trailing}`;
    });

    let html = escapeHtml(withPlaceholders);

    // Inline code
    html = html.replace(/`([^`\n]+)`/g, '<code class="msg-inline-code">$1</code>');
    // Bold (**text** or WhatsApp *text*)
    html = html.replace(/\*\*([^\n*]+?)\*\*/g, '<strong>$1</strong>');
    html = html.replace(/(^|[\s(>])\*([^\s*][^\n*]*?[^\s*]|[^\s*])\*(?=[\s).,;:!?<]|$)/g, '$1<strong>$2</strong>');
    // Italic (_text_)
    html = html.replace(/(^|[\s(>])_([^\s_][^\n_]*?[^\s_]|[^\s_])_(?=[\s).,;:!?<]|$)/g, '$1<em>$2</em>');
    // Strikethrough (~text~)
    html = html.replace(/(^|[\s(>])~([^\s~][^\n~]*?[^\s~]|[^\s~])~(?=[\s).,;:!?<]|$)/g, '$1<del>$2</del>');

    // Restore safe https/http links
    html = html.replace(/\u0000L(\d+)\u0000/g, (_, i) => {
      const url = links[Number(i)] || '';
      const safeHref = escapeHtml(url);
      const label = escapeHtml(url.replace(/^https?:\/\//i, ''));
      return `<a class="msg-link" href="${safeHref}" target="_blank" rel="noopener noreferrer">${label}</a>`;
    });

    return html;
  }

  function parseTableCells(line) {
    let trimmed = line.trim();
    if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
    if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1);
    return trimmed.split('|').map((c) => c.trim());
  }

  function isTableSeparator(line) {
    return /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(line) && /-/.test(line);
  }

  function renderRichMessageHtml(rawText) {
    const lines = String(rawText || '').replace(/\r\n/g, '\n').split('\n');
    const out = [];
    let i = 0;

    while (i < lines.length) {
      const line = lines[i];
      const next = lines[i + 1];

      // Detect Markdown table block
      if (line.includes('|') && next !== undefined && isTableSeparator(next)) {
        const headers = parseTableCells(line);
        i += 2;
        const bodyRows = [];
        while (i < lines.length && lines[i].includes('|') && lines[i].trim() !== '') {
          bodyRows.push(parseTableCells(lines[i]));
          i += 1;
        }

        const thead = `<thead><tr>${headers
          .map((h) => `<th>${formatInlineMarkdown(h)}</th>`)
          .join('')}</tr></thead>`;
        const tbody = `<tbody>${bodyRows
          .map(
            (r) =>
              `<tr>${headers
                .map((_, colIdx) => `<td>${formatInlineMarkdown(r[colIdx] || '')}</td>`)
                .join('')}</tr>`
          )
          .join('')}</tbody>`;

        out.push(`<div class="msg-table-wrap"><table class="msg-table">${thead}${tbody}</table></div>`);
        continue;
      }

      if (line.trim() === '') {
        out.push('<div class="msg-spacer"></div>');
      } else {
        out.push(`<div class="msg-line">${formatInlineMarkdown(line)}</div>`);
      }
      i += 1;
    }

    return out.join('');
  }

  function copyTextSafely(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).catch(() => {});
    }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
    } catch (_) {}
    ta.remove();
    return Promise.resolve();
  }

  function setupRichMessageBubbles() {
    const msgList = document.getElementById('message-list');
    if (!msgList) return;

    const enhance = () => {
      const rows = Array.from(msgList.querySelectorAll('.msg-row'));
      let prevKey = '';

      rows.forEach((row) => {
        const role = row.classList.contains('customer')
          ? 'customer'
          : row.classList.contains('staff')
          ? 'staff'
          : row.classList.contains('bot')
          ? 'bot'
          : '';
        const sender = (row.querySelector('.sender-tag')?.textContent || '').trim();
        const key = role ? `${role}:${sender}` : '';

        if (key && key === prevKey) {
          row.classList.add('msg-grouped');
        } else {
          row.classList.remove('msg-grouped');
        }
        prevKey = key;

        const bubble = row.querySelector('.msg-bubble');
        if (!bubble || bubble.dataset.richDone) return;
        bubble.dataset.richDone = '1';

        const hasMedia = Boolean(bubble.querySelector('img, video, audio, a, button'));
        const rawText = (bubble.textContent || '').trim();
        bubble.dataset.rawText = rawText;

        if (!hasMedia && rawText) {
          bubble.classList.add('msg-rich');
          bubble.innerHTML = renderRichMessageHtml(rawText);
        }

        if (rawText && !bubble.querySelector('.msg-copy-btn')) {
          const copyBtn = document.createElement('button');
          copyBtn.type = 'button';
          copyBtn.className = 'msg-copy-btn';
          copyBtn.title = 'Copy message';
          copyBtn.setAttribute('aria-label', 'Copy message');
          const copyIcon =
            '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>';
          const checkIcon =
            '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"></polyline></svg>';
          copyBtn.innerHTML = copyIcon;

          copyBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            copyTextSafely(bubble.dataset.rawText || rawText).then(() => {
              copyBtn.classList.add('copied');
              copyBtn.innerHTML = checkIcon;
              setTimeout(() => {
                copyBtn.classList.remove('copied');
                copyBtn.innerHTML = copyIcon;
              }, 1400);
            });
          });

          bubble.appendChild(copyBtn);
        }
      });
    };

    const obs = new MutationObserver(enhance);
    obs.observe(msgList, { childList: true });
    enhance();
  }

  // --- 10. Mobile Master-Detail Navigation & Chat Header Avatar ---
  function setupMobileNavigation() {
    const workspace = document.querySelector('.workspace');
    const convList = document.getElementById('conversation-list');
    const chatHeader = document.querySelector('.chat-header');
    const nameEl = document.getElementById('chat-customer-name');
    if (!workspace || !chatHeader || !nameEl) return;

    // Agrupar botón Back + Avatar + Info del cliente en la cabecera del chat
    const infoBlock = nameEl.parentElement;
    if (infoBlock && !chatHeader.querySelector('.chat-header-identity')) {
      const identity = document.createElement('div');
      identity.className = 'chat-header-identity';

      const backBtn = document.createElement('button');
      backBtn.id = 'mobile-back-btn';
      backBtn.type = 'button';
      backBtn.className = 'mobile-back-btn';
      backBtn.title = 'Back to conversations';
      backBtn.setAttribute('aria-label', 'Back to conversations');
      backBtn.innerHTML =
        '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 18 9 12 15 6"></polyline></svg>';

      const headerAvatar = document.createElement('div');
      headerAvatar.id = 'chat-header-avatar';
      headerAvatar.className = 'chat-header-avatar';
      headerAvatar.textContent = 'CU';

      chatHeader.insertBefore(identity, infoBlock);
      identity.append(backBtn, headerAvatar, infoBlock);

      const syncHeaderAvatar = () => {
        const label = (nameEl.textContent || '').trim() || 'Customer';
        const [bg, fg] = AVATAR_PALETTE[hashString(label) % AVATAR_PALETTE.length];
        headerAvatar.style.background = bg;
        headerAvatar.style.color = fg;
        headerAvatar.textContent = getInitials(label);
      };

      const nameObs = new MutationObserver(syncHeaderAvatar);
      nameObs.observe(nameEl, { childList: true, characterData: true, subtree: true });
      syncHeaderAvatar();

      // Continuously hide any legacy back button even when app.js toggles inline styles on chat open
      const enforceSingleBackButton = () => {
        const roots = [chatHeader];
        if (chatHeader.parentElement && !chatHeader.parentElement.classList.contains('chat-panel')) {
          roots.push(chatHeader.parentElement);
        }
        roots.forEach((root) => {
          Array.from(root.querySelectorAll('button, a, [role="button"], span, div')).forEach((el) => {
            if (
              el.id === 'mobile-back-btn' ||
              el.id === 'chat-customer-name' ||
              el.id === 'chat-header-avatar' ||
              el.closest('#mobile-back-btn') ||
              el.closest('.chat-actions') ||
              el.contains(chatHeader)
            ) {
              return;
            }
            const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
            const isChatsBack = txt.length <= 16 && /\bChats\b/i.test(txt);
            const isLegacyHeaderBtn =
              (el.tagName === 'BUTTON' || el.tagName === 'A') &&
              el.closest('.chat-header') &&
              !el.closest('.chat-actions');

            if (!isChatsBack && !isLegacyHeaderBtn) return;

            el.classList.add('legacy-mobile-back');
            el.hidden = true;
            el.style.setProperty('display', 'none', 'important');
            el.style.setProperty('position', 'fixed', 'important');
            el.style.setProperty('left', '-9999px', 'important');
            el.style.setProperty('width', '0', 'important');
            el.style.setProperty('height', '0', 'important');
            el.style.setProperty('opacity', '0', 'important');
            el.style.setProperty('pointer-events', 'none', 'important');
            el.setAttribute('aria-hidden', 'true');
            el.dataset.legacyBackBtn = '1';
          });
        });
      };
      enforceSingleBackButton();
      const headerBtnObs = new MutationObserver(enforceSingleBackButton);
      headerBtnObs.observe(chatHeader.parentElement || chatHeader, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['style', 'class', 'hidden'],
      });

      // Ocultar cualquier botón Back previo en .chat-header para evitar doble flecha en móvil
      Array.from(chatHeader.querySelectorAll('button')).forEach((btn) => {
        if (btn.id === 'mobile-back-btn' || btn.closest('.chat-actions')) return;
        btn.style.setProperty('display', 'none', 'important');
        btn.setAttribute('aria-hidden', 'true');
        btn.dataset.legacyBackBtn = '1';
      });

      backBtn.addEventListener('click', () => {
        workspace.classList.remove('mobile-chat-open');
        const legacyBtn = chatHeader.querySelector('[data-legacy-back-btn="1"]');
        if (legacyBtn) legacyBtn.click();
      });
    }

    // Abrir chat a pantalla completa en móvil al seleccionar una conversación
    convList?.addEventListener(
      'click',
      (e) => {
        const item = e.target.closest('.conv-item');
        if (!item) return;
        workspace.classList.add('mobile-chat-open');
      },
      true
    );

    // Si en móvil tocan el tab "Inbox" estando dentro de un chat, regresar a la lista
    document.querySelector('.nav-tabs')?.addEventListener('click', (e) => {
      const tab = e.target.closest('.nav-tab');
      if (!tab) return;
      if (window.innerWidth <= 768 && workspace.classList.contains('mobile-chat-open')) {
        workspace.classList.remove('mobile-chat-open');
      }
    });
  }

  // --- 11. Executive Modals Polish (VAT Switch, Button Hierarchy & Esc Close) ---
  function setupModalPolish() {
    document.querySelectorAll('.modal-card').forEach((card) => {
      if (card.dataset.modalPolished) return;
      card.dataset.modalPolished = '1';

      // Convertir checkboxes dentro de labels (ej. 14% VAT) en switch moderno
      card.querySelectorAll('label input[type="checkbox"]').forEach((cb) => {
        const label = cb.closest('label');
        if (!label || label.querySelector('.switch-track')) return;
        label.classList.add('composer-switch', 'modal-switch');
        const track = document.createElement('span');
        track.className = 'switch-track';
        track.setAttribute('aria-hidden', 'true');
        track.innerHTML = '<span class="switch-thumb"></span>';
        cb.insertAdjacentElement('afterend', track);
      });

      // Clasificar botones del pie del modal por jerarquía visual
      card.querySelectorAll('button').forEach((btn) => {
        if (btn.classList.contains('btn-xs') || btn.closest('.quote-item-row')) return;
        const label = (btn.textContent || '').trim().toLowerCase();
        if (btn.type === 'submit' || /send pdf|save sale|update password|create/.test(label)) {
          btn.classList.add('modal-btn', 'modal-btn-primary');
        } else if (/^cancel$|^close$/.test(label)) {
          btn.classList.add('modal-btn', 'modal-btn-ghost');
        } else if (/preview|attach|add/.test(label)) {
          btn.classList.add('modal-btn', 'modal-btn-secondary');
        }
      });
    });

    // Cerrar modal visible con tecla Escape usando su botón Cancelar
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      const openBackdrop = document.querySelector('.modal-backdrop:not(.hidden)');
      if (!openBackdrop) return;
      const cancelBtn = Array.from(openBackdrop.querySelectorAll('button')).find((b) =>
        /^(cancel|close)$/i.test((b.textContent || '').trim())
      );
      if (cancelBtn) cancelBtn.click();
    });
  }

  // --- 12. Executive Login & Admin Panel Polish ---
  function setupLoginAndAdminPolish() {
    // A. Login View: Theme toggle sincronizado + Show/Hide Password + Submit feedback
    const loginView = document.getElementById('login-view');
    if (loginView && !loginView.dataset.loginPolished) {
      loginView.dataset.loginPolished = '1';

      const themeCornerBtn = document.createElement('button');
      themeCornerBtn.id = 'login-theme-btn';
      themeCornerBtn.type = 'button';
      themeCornerBtn.className = 'login-theme-btn';

      const syncLoginThemeIcon = () => {
        const isDark = document.documentElement.dataset.theme === 'dark';
        themeCornerBtn.title = isDark ? 'Switch to Light Mode' : 'Switch to Dark Mode';
        themeCornerBtn.setAttribute('aria-label', themeCornerBtn.title);
        themeCornerBtn.innerHTML = isDark
          ? '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="5"></circle><line x1="12" y1="1" x2="12" y2="3"></line><line x1="12" y1="21" x2="12" y2="23"></line><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"></line><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"></line><line x1="1" y1="12" x2="3" y2="12"></line><line x1="21" y1="12" x2="23" y2="12"></line><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"></line><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"></line></svg>'
          : '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"></path></svg>';
      };

      themeCornerBtn.addEventListener('click', (e) => {
        const mainToggle = document.getElementById('theme-toggle-btn');
        if (mainToggle) {
          mainToggle.dispatchEvent(
            new MouseEvent('click', {
              bubbles: true,
              clientX: e.clientX,
              clientY: e.clientY,
            })
          );
        } else {
          const nextDark = document.documentElement.dataset.theme !== 'dark';
          if (nextDark) {
            document.documentElement.dataset.theme = 'dark';
            localStorage.setItem('ctwt_inbox_theme_v1', 'dark');
          } else {
            delete document.documentElement.dataset.theme;
            localStorage.setItem('ctwt_inbox_theme_v1', 'light');
          }
        }
        syncLoginThemeIcon();
      });

      const themeObs = new MutationObserver(syncLoginThemeIcon);
      themeObs.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['data-theme'],
      });
      syncLoginThemeIcon();
      loginView.appendChild(themeCornerBtn);

      // Show/Hide password toggle en #login-password
      const pwdInput = document.getElementById('login-password');
      if (pwdInput && !pwdInput.parentElement.classList.contains('login-pwd-wrap')) {
        const wrap = document.createElement('div');
        wrap.className = 'login-pwd-wrap';
        pwdInput.parentNode.insertBefore(wrap, pwdInput);
        wrap.appendChild(pwdInput);

        const eyeBtn = document.createElement('button');
        eyeBtn.type = 'button';
        eyeBtn.className = 'login-pwd-toggle';
        eyeBtn.title = 'Show password';
        eyeBtn.setAttribute('aria-label', 'Show password');
        const eyeOpen =
          '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path><circle cx="12" cy="12" r="3"></circle></svg>';
        const eyeClosed =
          '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"></path><line x1="1" y1="1" x2="23" y2="23"></line></svg>';
        eyeBtn.innerHTML = eyeOpen;

        eyeBtn.addEventListener('click', () => {
          const showing = pwdInput.type === 'text';
          pwdInput.type = showing ? 'password' : 'text';
          eyeBtn.innerHTML = showing ? eyeOpen : eyeClosed;
          eyeBtn.title = showing ? 'Show password' : 'Hide password';
          eyeBtn.setAttribute('aria-label', eyeBtn.title);
        });

        wrap.appendChild(eyeBtn);
      }

      // Feedback visual suave en #login-btn al enviar
      const loginForm = document.getElementById('login-form');
      const loginBtn = document.getElementById('login-btn');
      const loginErr = document.getElementById('login-error');
      if (loginForm && loginBtn) {
        loginForm.addEventListener('submit', () => {
          loginBtn.classList.add('is-submitting');
          setTimeout(() => loginBtn.classList.remove('is-submitting'), 6000);
        });
        if (loginErr) {
          const errObs = new MutationObserver(() => {
            loginBtn.classList.remove('is-submitting');
          });
          errObs.observe(loginErr, {
            childList: true,
            characterData: true,
            subtree: true,
            attributes: true,
          });
        }
      }
    }

    // B. Admin Tables: Badges semánticos (Admin/Agent/Human/Bot/Active) y números tabulares
    const pillMap = {
      admin: 'admin',
      agent: 'agent',
      staff: 'agent',
      human: 'human',
      bot: 'bot',
      ai: 'bot',
      active: 'active',
      enabled: 'active',
      inactive: 'inactive',
      disabled: 'inactive',
    };

    const decorateAdminTables = () => {
      // Envolver cada .admin-table en un contenedor con scroll horizontal limpio en móvil
    document.querySelectorAll('.admin-table').forEach((table) => {
      if (table.parentElement && table.parentElement.classList.contains('admin-table-scroll')) return;
      const wrapper = document.createElement('div');
      wrapper.className = 'admin-table-scroll';
      table.parentNode.insertBefore(wrapper, table);
      wrapper.appendChild(table);
    });

    ['advisor-sales-body', 'recent-sales-body', 'staff-table-body'].forEach((id) => {
        const tbody = document.getElementById(id);
        if (!tbody) return;
        tbody.querySelectorAll('tr:not(.skel-table-row) td').forEach((td) => {
          if (td.dataset.adminPolished || td.children.length > 0) return;
          const raw = (td.textContent || '').trim();
          if (!raw) return;
          td.dataset.adminPolished = '1';

          const key = raw.toLowerCase();
          if (pillMap[key]) {
            const label = raw.charAt(0).toUpperCase() + raw.slice(1).toLowerCase();
            td.innerHTML =
              '<span class="admin-pill pill-' + pillMap[key] + '">' + escapeHtml(label) + '</span>';
            return;
          }

          if (/^(GYD|USD)\s*[\d,.]+$/i.test(raw) || /^\d[\d,.]*$/.test(raw)) {
            td.classList.add('td-numeric');
          }
        });
      });
    };

    ['advisor-sales-body', 'recent-sales-body', 'staff-table-body'].forEach((id) => {
      const tbody = document.getElementById(id);
      if (!tbody) return;
      const obs = new MutationObserver(decorateAdminTables);
      obs.observe(tbody, { childList: true, subtree: true });
    });
    decorateAdminTables();

    // Icono SVG en botón Export CSV si no tiene icono
    const exportBtn = document.getElementById('export-csv-btn');
    if (exportBtn && !exportBtn.querySelector('svg')) {
      const label = (exportBtn.textContent || 'Export CSV').trim();
      exportBtn.innerHTML =
        '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg><span>' +
        escapeHtml(label) +
        '</span>';
    }
  }

  function bootMotion() {
    attachSlidingPill('.nav-tabs', '.nav-tab', 7);
    attachSlidingPill('.filter-row', '.filter-btn', 7);
    attachSlidingPill('.sales-range-group', '.sales-range-btn', 8);
    bindSuccessWatchers();
    enhanceConversationAvatars();
    setupJumpToLatest();
    setupAnimatedKpis();
    setupThemeToggle();
    setupComposerAutoGrow();
    enhanceTopbarActions();
    setupAccountDropdown();
    setupSkeletonLoaders();
    setupRichMessageBubbles();
    setupMobileNavigation();
    setupModalPolish();
    setupLoginAndAdminPolish();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootMotion);
  } else {
    bootMotion();
  }
})();
