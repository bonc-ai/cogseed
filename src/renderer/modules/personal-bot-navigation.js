// COG-PV-029/030/032: navigation-only composition for bound personal chats.
// Reparent the existing views, preserving their event handlers, PTYs and data.
// Ordinary/group chats recover the original DOM locations and entry points.
(function (root) {
  'use strict';
  const el = id => document.getElementById(id);
  const homes = new Map();
  let owner = '';
  let binding = null;
  let view = 'agents';
  let changing = false;
  let syncing = false;
  let openVersion = 0;
  const contextTabs = { source: 'source', agents: 'proof', assets: 'assets' };
  const taskViews = ['agents', 'source', 'assets'];
  const isTaskView = value => taskViews.includes(value);
  const label = value => t(contextTabs[value]
    ? 'conversation_info.run_context.section_' + contextTabs[value]
    : 'personal_bot.tab_' + value);

  function mount(id, host) {
    const node = el(id);
    if (!node || !host) return;
    if (!homes.has(id)) homes.set(id, { node, parent: node.parentNode, next: node.nextSibling });
    if (node.parentNode !== host) host.appendChild(node);
  }

  function hideViews() {
    changing = true;
    try {
      root.ConversationInfo?.close();
    } finally { changing = false; }
  }

  function sync(nextBinding, cid) {
    if (syncing) return;
    syncing = true;
    try { syncNow(nextBinding, cid); } finally { syncing = false; }
  }

  function syncNow(nextBinding, cid) {
    if ((typeof currentView === 'string' && currentView !== 'conversation')
      || (typeof currentCid === 'string' && cid !== currentCid)) nextBinding = null;
    const next = nextBinding ? JSON.stringify([typeof currentUserId === 'string' ? currentUserId : '', cid]) : '';
    const panel = el('panel-conversation');
    panel?.classList.toggle('has-personal-bot-navigation', !!next);
    const changed = next !== owner;
    owner = next;
    binding = nextBinding || null;
    if (changed) {
      ++openVersion;
      hideViews();
      if (typeof closeSideHost === 'function') closeSideHost();
      view = 'agents';
    }
    if (!owner) {
      for (const { node, parent, next: sibling } of homes.values()) {
        parent.insertBefore(node, sibling?.parentNode === parent ? sibling : null);
      }
      homes.clear();
      el('personal-bot-details-navigation')?.remove();
      el('personal-bot-details-content')?.remove();
      return;
    }
    const host = el('chat-side-workbench');
    if (!host) return;
    // A workbench may be the first side pane opened after boot. Do not rely
    // on a previous file preview or ask-aside to bind shared close/width keys.
    if (typeof bindSideHost === 'function') bindSideHost();
    if (!el('personal-bot-details-navigation')) {
      const navigation = document.createElement('div');
      navigation.id = 'personal-bot-details-navigation';
      host.insertBefore(navigation, host.firstChild);
    }
    let content = el('personal-bot-details-content');
    if (!content) {
      content = document.createElement('div');
      content.id = 'personal-bot-details-content';
      host.appendChild(content);
    }
    mount('chat-side-workbench-body', content);
    mount('conversation-info-panel', content);
    // Keep the old CSS activation conditions (including narrow composer
    // layout) without retaining the duplicate row or its controls.
    const retired = el('personal-bot-workspace-tabs');
    if (retired) { retired.innerHTML = ''; retired.hidden = false; }
    paint();
  }

  function paint() {
    if (!owner) return;
    const navigation = el('personal-bot-details-navigation');
    const section = isTaskView(view) ? 'tasks' : view;
    if (navigation) {
      navigation.hidden = !isTaskView(view);
      const html = uiTabs({ ariaLabel: t('conversation_info.toggle_title'), value: view,
        items: taskViews.map(value => ({ value, label: label(value) })) })
        + uiIconButton({ icon: 'refresh', label: t('personal_bot.refresh'),
          attrs: { 'data-personal-bot-details-refresh': '' } });
      if (navigation.dataset.markup !== html) {
        const focusedTab = navigation.contains(document.activeElement) ? document.activeElement?.dataset?.uiTab : '';
        navigation.dataset.markup = html;
        navigation.innerHTML = html;
        hydrateUiTabs(navigation);
        if (focusedTab) navigation.querySelector('[data-ui-tab="' + focusedTab + '"]')?.focus();
      }
    }
    const body = el('chat-side-workbench-body');
    if (body) body.hidden = !['agents', 'rules', 'routines'].includes(view);
    const bar = el('chat-side-workbench-name')?.parentElement;
    if (bar) bar.hidden = isTaskView(view);
    const tab = el('chat-side-tab-workbench');
    if (tab) tab.textContent = isTaskView(view) ? t('conversation_info.toggle_title') : label(section);
    const name = el('chat-side-workbench-name');
    if (name) name.textContent = isTaskView(view) ? t('personal_bot.navigation_conversation')
      : t('personal_bot.navigation_assistant', { name: binding.bot?.name || binding.agentId });
    const details = document.querySelector('[data-personal-bot-show-details]');
    if (details) details.setAttribute('aria-expanded', String(isTaskView(view)
      && typeof isSideHostOpen === 'function' && isSideHostOpen() && activeSidePane() === 'workbench'));
  }

  async function open(value) {
    // Keep existing header/deep-link callers, with one visible execution view.
    if (value === 'tasks') value = 'agents';
    if (!owner || ![...taskViews, 'rules', 'routines'].includes(value)) return false;
    const version = ++openVersion;
    const previousOwner = owner;
    hideViews();
    view = value;
    document.querySelector('[data-personal-bot-assistant-menu]')?.removeAttribute('open');
    const ok = await root.openPersonalBotWorkbenchSection(isTaskView(value) ? 'tasks' : value);
    if (!ok || version !== openVersion || owner !== previousOwner) return false;
    changing = true;
    try {
      if (contextTabs[value]) root.ConversationInfo?.openAndSetTab(contextTabs[value]);
    } finally { changing = false; }
    paint();
    if (el('personal-bot-details-content')) el('personal-bot-details-content').scrollTop = 0;
    return true;
  }

  function closed() {
    if (!owner) return;
    const returnFocus = el('chat-side-host')?.contains(document.activeElement);
    const selector = isTaskView(view) ? '[data-personal-bot-show-details]' : '[data-personal-bot-assistant-menu] > summary';
    ++openVersion;
    hideViews();
    view = 'agents';
    paint();
    if (returnFocus) document.querySelector(selector)?.focus();
  }

  function visibility(kind, visible, contextTab) {
    if (!owner || changing || syncing) return;
    if (kind === 'info') kind = Object.keys(contextTabs).find(key => contextTabs[key] === contextTab) || 'agents';
    if (visible) {
      // Adopt an already-open original view without closing/reopening it.
      // Its caller owns the requested source/runs/proof landing and may call
      // _syncChrome more than once in the same stack.
      if (view === kind && isSideHostOpen() && activeSidePane() === 'workbench') return;
      const version = ++openVersion;
      const previousOwner = owner;
      changing = true;
      try {
        view = kind;
        if (el('personal-bot-details-content')) el('personal-bot-details-content').scrollTop = 0;
        void root.openPersonalBotWorkbenchSection('tasks').then(ok => {
          if (ok && version === openVersion && owner === previousOwner) paint();
        });
      } finally { changing = false; }
      paint();
    } else if (view === kind) void open('agents');
  }

  function identityHtml(html, space) {
    const safeSpace = String(space || t('personal_bot.default_space')).replace(/[&<>"']/g,
      c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    return '<span data-personal-bot-header-space>' + safeSpace + '</span>'
      + '<details class="personal-bot-assistant-menu" data-personal-bot-assistant-menu'
      + (document.querySelector('[data-personal-bot-assistant-menu]')?.open ? ' open' : '') + '>'
      + '<summary>' + html + uiIconHtml('chevron-down') + '</summary>'
      + '<div class="personal-bot-assistant-menu-items">'
      + ['rules', 'routines'].map(value => uiButton({ label: label(value), role: 'ghost', size: 'sm',
        attrs: { 'data-personal-bot-navigation': value } })).join('') + '</div></details>';
  }

  document.addEventListener('click', event => {
    if (event.target?.closest?.('[data-personal-bot-details-refresh]')) {
      event.preventDefault();
      el('chat-side-workbench-tools')?.querySelector('[data-personal-bot-refresh]')?.click();
      void root.ConversationInfo?.refresh(typeof currentCid === 'string' ? currentCid : '');
      return;
    }
    const action = event.target?.closest?.('[data-personal-bot-navigation]');
    if (action) { event.preventDefault(); void open(action.dataset.personalBotNavigation); }
    else if (!event.target?.closest?.('[data-personal-bot-assistant-menu]')) {
      document.querySelector('[data-personal-bot-assistant-menu]')?.removeAttribute('open');
    }
  });
  document.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229 || event.key !== 'Escape') return;
    const menu = document.querySelector('[data-personal-bot-assistant-menu][open]');
    if (menu) {
      event.preventDefault();
      event.stopPropagation();
      menu.removeAttribute('open');
      menu.querySelector('summary')?.focus();
    }
  }, true);
  document.addEventListener('ui-tabs-change', event => {
    if (event.target?.closest?.('#personal-bot-details-navigation')) void open(event.detail.value);
  });
  root.personalBotNavigation = { sync, paint, open, closed, identityHtml,
    infoVisibility: (visible, contextTab) => visibility('info', visible, contextTab),
    preserveTerminalFocus: () => !!owner && !!document.activeElement?.closest?.('#personal-bot-details-navigation'),
    isHosted: () => !!owner };
  root.addEventListener('cogseed:view-changed', event => {
    if (event.detail?.view !== 'conversation') sync(null, '');
  });
})(window);
