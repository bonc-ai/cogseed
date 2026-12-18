// Personal Bot directory. Listing and opening always use the existing
// account-scoped Bot and conversation services.
(function initPersonalBotDirectory() {
  const routes = { open: 'personal-bot-directory-open', select: 'personal-bot-directory-select',
    session: 'personal-bot-directory-session', create: 'personal-bot-directory-new',
    configure: 'personal-bot-directory-configure', general: 'personal-bot-start-general',
    newAssistant: 'personal-bot-create-assistant', starter: 'personal-bot-general-starter',
    retry: 'personal-bot-directory-retry', retryHistory: 'personal-bot-directory-retry-history',
    more: 'personal-bot-directory-more', all: 'personal-bot-directory-all', older: 'personal-bot-directory-older' };
  let bots = [];
  let hiddenIds = new Set();
  let selected = null;
  let sessions = [];
  let groups = [];
  const pageSize = 6;
  let state = 'loading';
  let historyState = 'idle';
  let browseRequest = 0;
  let directoryLoadStarted = false;
  let directoryNeedsReload = false;
  let browseIntentCheck = null;
  let historyNeedsReload = false;
  let historyIntentCheck = null;
  let historyRequest = 0;
  let historyGeneration = 0;
  let historySpaces = null;
  let shelfActive = false;
  let shelfFilter = '';
  let creator = null;
  const groupLimits = new Map();
  const groupDisclosure = new Map();
  let navigationRequest = 0;
  let allBrowsing = false;
  const lastViewed = new Map();
  let resourceContext = null;
  let resourceSourceView = typeof currentView === 'undefined' ? '' : currentView;
  const historyKey = (agentId, spaceId) => JSON.stringify([
    typeof currentUserId === 'undefined' ? '' : currentUserId, agentId || null, spaceId || null,
  ]);
  let olderLoading = false;
  let olderError = false;

  const accountId = () => typeof currentUserId === 'undefined' ? null : currentUserId;
  // Real account lifecycle generation: a late receipt must not be accepted just
  // because the uid returned to its original value (A→B→A).
  let accountGeneration = 0;
  let draftEpoch = 0;
  try {
    const onPush = window.cogseed && typeof window.cogseed.onPushEvent === 'function';
    if (onPush) {
      const bump = () => { accountGeneration += 1; };
      window.cogseed.onPushEvent('hub-account:state-changed', bump);
      window.cogseed.onPushEvent('hub-account:login-result', bump);
    }
  } catch (_) { /* generation still moves on an observed uid change */ }
  let directoryOwner = accountId();
  // Drop only renderer-owned navigation caches. Requests retain their own
  // counters, and an account switch never reuses a previous account's objects.
  function syncAccount() {
    if (directoryOwner === accountId()) return;
    directoryOwner = accountId();
    accountGeneration += 1;
    directoryLoadStarted = false;
    directoryNeedsReload = false;
    browseIntentCheck = null;
    ++browseRequest;
    ++navigationRequest;
    clearAssistant();
    bots = [];
    state = 'loading';
    shelfFilter = '';
    allBrowsing = false;
    olderLoading = false;
    olderError = false;
    lastViewed.clear();
    resourceContext = null;
    resourceSourceView = typeof currentView === 'undefined' ? '' : currentView;
    groupLimits.clear();
    groupDisclosure.clear();
  }


  // A navigation projection over the original identity. This is never a
  // personal_bot binding and does not change the legacy execution route.
  function defaultAssistant() {
    const cached = typeof _agentsCache === 'undefined' ? null : _agentsCache?.find(agent => agent.agent_id === 'commander');
    const avatar = typeof _commanderAgentAvatar === 'undefined' ? null : _commanderAgentAvatar;
    return { agent_id: 'commander', name: cached?.name || t('composer.members.commander_name'),
      description: t('personal_bot.default_assistant_hint'), enabled: true, is_default: true,
      icon: avatar?.icon || cached?.icon || 'crown', color: avatar?.color || cached?.color || 'mint' };
  }

  function defaultConversation(row) {
    return !!row && !row.deleted_at && !row.personal_bot_agent_id
      && (!row.kind || row.kind === 'normal')
      && (!row.agent_id || row.agent_id === 'commander')
      && !row.a2a && !row.channel_platform && !row.origin_auto_task_id && !row.imported
      && (!Array.isArray(row.agent_ids) || row.agent_ids.every(id => id === 'commander'));
  }

  function defaultAssistantForTarget(target) {
    if (target === 'new-chat') {
      if (typeof getChatRecipient !== 'function' || getChatRecipient('new-chat')?.kind !== 'commander') return null;
    } else if (target === 'conversation') {
      const cid = typeof currentCid === 'undefined' ? null : currentCid;
      const row = typeof conversations === 'undefined' ? null : conversations.find(item => item.conversation_id === cid);
      if (!defaultConversation(row)) return null;
    } else return null;
    return { kind: 'commander', id: 'commander', name: defaultAssistant().name };
  }

  async function navigateDefaultAssistant() {
    syncAccount();
    try { localStorage.removeItem('last_personal_bot_id'); } catch (_) {}
    const view = typeof currentView === 'undefined' ? '' : currentView;
    const spaceId = ['conversation', 'new-chat'].includes(view) ? currentTaskSpace() : resourceContext?.spaceId || null;
    clearAssistant();
    allBrowsing = false;
    const rows = (typeof conversations === 'undefined' ? [] : conversations)
      .filter(row => defaultConversation(row) && (row.space_id || null) === spaceId)
      .slice().sort((a,b) => String(b.last_active_at || b.updated_at || b.created_at || '')
        .localeCompare(String(a.last_active_at || a.updated_at || a.created_at || ''))
        || a.conversation_id.localeCompare(b.conversation_id));
    const remembered = lastViewed.get(historyKey('commander', spaceId));
    const target = rows.find(row => row.conversation_id === remembered) || rows[0];
    if (target) setView('conversation', target.conversation_id);
    else prepareTask(null, spaceId);
    renderDirectory();
  }

  function action(label, route, value = '', options = {}) {
    return uiButton({
      label: t(label), role: 'ghost', ...options,
      attrs: { ...options.attrs, ['data-' + route]: value },
    });
  }

  function renderEntrances() {
    const side = document.getElementById('personal-bot-nav');
    if (side) { side.innerHTML = ''; side.hidden = true; }
    const primary = document.getElementById('new-chat-action');
    if (primary && !document.getElementById('new-chat-btn')) primary.innerHTML = uiButton({
      label: t('sidebar.new_chat'), role: 'primary', icon: 'plus', size: 'sm',
      className: 'sidebar-btn', attrs: { id: 'new-chat-btn' },
    });
    const choices = document.getElementById('personal-bot-choices');
    if (choices) {
      choices.innerHTML = [
        action('personal_bot.first_materials', routes.starter, 'materials', { role: 'secondary', icon: 'file', size: 'sm' }),
        action('personal_bot.first_todos', routes.starter, 'todos', { role: 'secondary', icon: 'clipboard-list', size: 'sm' }),
        action('personal_bot.create_assistant', routes.newAssistant, '', { role: 'primary', icon: 'plus', size: 'sm' }),
      ].join('');
    }
  }

  function empty(key, actionLabel, route) {
    return uiEmptyState({
      title: t(key),
      ...(route ? { kind: 'actionable', action: { label: t(actionLabel), attrs: { ['data-' + route]: '' } } } : {}),
    });
  }

  function welcomeHtml() {
    return [
      '<div class="personal-bot-directory-welcome">',
      '<h2>' + _pbEsc(t(bots.length ? 'personal_bot.choose_existing_title' : 'personal_bot.first_title')) + '</h2>',
      '<p>' + _pbEsc(t(bots.length ? 'personal_bot.choose_existing_hint' : 'personal_bot.first_hint')) + '</p>',
      action('personal_bot.create_assistant', routes.newAssistant, '', { icon: 'plus', role: 'primary' }),
      '</div>',
    ].join('');
  }

  function assistantRows() {
    const filter = shelfFilter.trim().toLocaleLowerCase();
    const visible = bots.filter(bot => (bot.name || bot.agent_id).toLocaleLowerCase().includes(filter));
    if (!visible.length && bots.length) return '<li>' + _pbEsc(t('personal_bot.directory_no_match')) + '</li>';
    return '<li>' + action('personal_bot.other_history', routes.all, '', {
      attrs: { 'aria-pressed': String(!selected) }, className: 'personal-bot-directory-row', size: 'sm',
    }) + '</li>' + visible.map(bot => '<li>' + renderAvatarButtonHtml(bot.icon, bot.color, {
      seed: bot.agent_id, avatarSize: 24, button: {
      label: bot.name || bot.agent_id, role: 'ghost', size: 'sm', className: 'personal-bot-directory-row',
      attrs: { ['data-' + routes.select]: bot.agent_id, 'aria-pressed': String(selected?.agent_id === bot.agent_id) },
    } }) + '</li>').join('');
  }

  function sessionRows(rows, sidebar = false) {
    if (sidebar && typeof _renderConversationSidebarItem === 'function') {
      return rows.map(row => {
        const cached = typeof conversations === 'undefined' ? null
          : conversations.find(item => item.conversation_id === row.conversation_id);
        return _renderConversationSidebarItem({ ...row, ...cached }, { nested: true });
      }).join('');
    }
    return rows.map(session => '<li>' + uiButton({
      label: session.title || t('chat.default_title'), role: 'ghost', size: 'sm', icon: 'message-square',
      className: 'personal-bot-directory-row',
      attrs: { ['data-' + routes.session]: session.conversation_id, title: session.title || '' },
    }) + '</li>').join('');
  }

  function taskGroups() {
    if (selected) return groups;
    const grouped = new Map([[null, { space_id: null, space_name: null, sessions: [] }]]);
    const spaces = typeof _sidebarSpaces === 'undefined' ? [] : _sidebarSpaces;
    for (const space of spaces) grouped.set(space.space_id, {
      space_id: space.space_id,
      space_name: typeof _conversationSpaceDisplayName === 'function' ? _conversationSpaceDisplayName(space) : space.name || space.space_id,
      sessions: [],
    });
    for (const row of typeof conversations === 'undefined' ? [] : conversations) {
      if (!row || (!allBrowsing && !defaultConversation(row))) continue;
      const spaceId = row.space_id || null;
      if (!grouped.has(spaceId)) grouped.set(spaceId, { space_id: spaceId, space_name: null, sessions: [] });
      grouped.get(spaceId).sessions.push(row);
    }
    return Array.from(grouped.values()).map(group => {
      const limit = groupLimits.get(group.space_id) || pageSize;
      const rows = group.sessions.slice().sort((left, right) => Number(!!right.pinned_at) - Number(!!left.pinned_at)
        || (typeof _compareConversationsForSidebar === 'function' ? _compareConversationsForSidebar(left, right) : 0));
      return { ...group, total: rows.length, sessions: rows.slice(0, limit),
        next_offset: rows.length > limit ? limit : null };
    });
  }

  function spaceActions(group, sidebar) {
    const canCreate = selected?.enabled !== false && (group.space_id === null || group.space_name);
    const attrs = { ['data-' + routes.create]: group.space_id || '' };
    return '<span class="personal-bot-space-actions">'
      + (canCreate ? (sidebar
        ? uiIconButton({ label: t('personal_bot.space_new'), icon: 'plus', size: 'sm', attrs })
        : action('personal_bot.space_new', routes.create, group.space_id || '', { icon: 'plus', size: 'sm' })) : '')
      + (sidebar && group.space_id && group.space_name ? uiIconButton({
        label: t('project.menu.more_actions'), size: 'sm', icon: 'more-horizontal',
        attrs: { 'data-conv-space-more': group.space_id },
      }) : '') + '</span>';
  }

  function groupedHistory(sidebar = false) {
    const visibleGroups = taskGroups();
    if (!visibleGroups.length) return '';
    return uiAccordion({
      className: 'personal-bot-space-history' + (sidebar ? ' personal-bot-space-history--sidebar' : ''),
      defaultOpen: [],
      attrs: { 'aria-label': t('personal_bot.directory_history') },
      items: visibleGroups.map(group => ({
        title: group.space_id === null ? t('personal_bot.default_space')
          : group.space_name || t('personal_bot.missing_space', { id: group.space_id }),
        meta: String(group.total),
        statusHtml: sidebar ? '<span class="ui-accordion__meta">' + _pbEsc(String(group.total)) + '</span>'
          + spaceActions(group, true) : '',
        open: !sidebar || (groupDisclosure.get(historyKey(selected?.agent_id, group.space_id)) ?? group.total > 0),
        bodyHtml: (sidebar ? '' : spaceActions(group, false))
          + (sidebar && group.space_id && typeof _spaceRenameId !== 'undefined' && _spaceRenameId === group.space_id
            ? uiInput({ id: 'conv-space-rename-input-' + group.space_id, value: _spaceRenameValue,
              attrs: { 'data-conv-space-rename-input': group.space_id, autocomplete: 'off', spellcheck: 'false' } }) : '')
          + (group.sessions.length
            ? (sidebar ? '<div>' : '<ul class="personal-bot-history-list">')
              + sessionRows(group.sessions, sidebar) + (sidebar ? '</div>' : '</ul>')
            : '<p class="personal-bot-space-empty">' + _pbEsc(t('personal_bot.directory_no_history')) + '</p>')
          + (group.next_offset !== null ? action(
            group.loadError ? 'personal_bot.refresh' : 'common.load_more', routes.more, group.space_id || '',
            { size: 'sm', disabled: !!group.loading },
          ) : ''),
      })),
    });
  }

  async function loadMore(spaceId) {
    syncAccount();
    if (!selected) {
      groupLimits.set(spaceId, (groupLimits.get(spaceId) || pageSize) + pageSize);
      renderDirectory();
      return;
    }
    const group = groups.find(item => item.space_id === spaceId);
    if (!group || group.next_offset === null || group.loading) return;
    const run = historyRequest;
    const owner = accountId();
    const isCurrent = () => owner === accountId() && run === historyRequest;
    group.loading = true;
    group.loadError = false;
    renderDirectory();
    try {
      const result = await window.cogseed.invoke('personal_bot.list_sessions', {
        agentId: selected.agent_id, spaceId, limit: pageSize, offset: group.next_offset,
      });
      if (!isCurrent()) return;
      if (!result?.ok || !Array.isArray(result.sessions)) throw new Error('history unavailable');
      const known = new Set(group.sessions.map(session => session.conversation_id));
      group.sessions.push(...result.sessions.filter(session => !known.has(session.conversation_id)));
      rememberSessionRows(result.sessions, spaceId);
      group.next_offset = result.sessions.length < pageSize || group.next_offset + result.sessions.length >= group.total
        ? null : group.next_offset + result.sessions.length;
      sessions = groups.flatMap(item => item.sessions);
    } catch {
      if (!isCurrent()) return;
      group.loadError = true;
    } finally {
      if (isCurrent()) { group.loading = false; renderDirectory(); }
    }
  }

  function renderShelf() {
    const shelf = document.getElementById('personal-bot-shelf');
    if (!shelf) return;
    shelf.hidden = !shelfActive;
    if (!shelfActive) return;
    const search = document.getElementById('personal-bot-search-root');
    if (search && !search.querySelector('input')) search.innerHTML = uiInput({
      id: 'personal-bot-shelf-search', type: 'search', value: shelfFilter,
      placeholder: t('personal_bot.directory_search'),
      attrs: { 'aria-label': t('personal_bot.directory_search') },
    });
    const list = document.getElementById('personal-bot-shelf-list');
    if (list) list.innerHTML = assistantRows();
  }

  function renderTaskConversationList(container = document.getElementById('conversation-list')) {
    if (!container) return false;
    const isThread = window.personalBotThread?.active() === true;
    container.hidden = isThread;
    const newChat = document.getElementById('new-chat-btn');
    if (newChat) newChat.hidden = isThread;
    if (isThread) {
      container.replaceChildren();
      return true;
    }
    const generation = typeof _conversationListLocalGeneration === 'undefined' ? 0 : _conversationListLocalGeneration;
    const spaces = typeof _sidebarSpaces === 'undefined' ? null : _sidebarSpaces;
    if (selected && historyState !== 'loading' && (generation !== historyGeneration || spaces !== historySpaces)) {
      void selectBot(selected.agent_id);
      return true;
    }
    for (const item of container.querySelectorAll?.('.ui-accordion__item') || []) {
      if (item.dataset.taskGroupKey !== undefined && item.open !== item._taskInitialOpen) {
        groupDisclosure.set(item.dataset.taskGroupKey, item.open);
      }
    }
    if (selected && historyState === 'loading') container.innerHTML = empty('personal_bot.directory_history_loading');
    else if (selected && historyState === 'error') {
      container.innerHTML = empty('personal_bot.directory_history_error', 'personal_bot.refresh', routes.retryHistory);
    } else {
      container.innerHTML = groupedHistory(true);
      if (!selected && (allBrowsing || (typeof conversations !== 'undefined' && conversations.some(row => !defaultConversation(row))))) {
        container.innerHTML += allBrowsing
          ? action('personal_bot.default_assistant_group', routes.select, 'commander', { size: 'sm' })
          : action('personal_bot.other_history', routes.all, '', { size: 'sm' });
      }
      container.innerHTML += uiButton({ label: t('sidebar.new_space'), role: 'ghost', size: 'sm', icon: 'plus',
        attrs: { 'data-sidebar-action': 'new-space' } });
      if (!selected && typeof _sidebarHasMoreOld === 'function' && _sidebarHasMoreOld()) {
        container.innerHTML += action(olderError ? 'personal_bot.refresh' : 'common.load_more', routes.older, '', {
          size: 'sm', disabled: olderLoading,
        });
      }
      const visibleGroups = taskGroups();
      Array.from(container.querySelectorAll?.('.ui-accordion__item') || []).forEach((item, index) => {
        item.dataset.taskGroupKey = historyKey(selected?.agent_id, visibleGroups[index].space_id);
        item._taskInitialOpen = item.open;
        item.addEventListener('toggle', () => {
          if (item.open !== item._taskInitialOpen || groupDisclosure.has(item.dataset.taskGroupKey)) {
            groupDisclosure.set(item.dataset.taskGroupKey, item.open);
          }
        });
      });
      if (typeof _bindConversationSidebarItems === 'function') _bindConversationSidebarItems(container);
    }
    return true;
  }

  function clearAssistant() {
    ++historyRequest;
    historyNeedsReload = false;
    historyIntentCheck = null;
    selected = null;
    sessions = [];
    groups = [];
    historyState = 'idle';
  }

  function syncTaskAssistantFromRecipient() {
    syncAccount();
    if (typeof currentView === 'undefined' || currentView !== 'new-chat' || typeof getChatRecipient !== 'function') return;
    const recipient = getChatRecipient('new-chat');
    if (recipient.kind === 'agent' && recipient.id === selected?.agent_id) return;
    const bot = recipient.kind === 'agent'
      ? bots.find(item => item.agent_id === recipient.id) : null;
    if (bot) void selectBot(bot.agent_id);
    else {
      allBrowsing = recipient.kind !== 'commander';
      clearAssistant();
      renderDirectory();
    }
  }

  function currentTaskSpace() {
    if (typeof currentView !== 'undefined' && currentView === 'conversation') {
      const cid = typeof currentCid === 'undefined' ? '' : currentCid;
      const binding = window.getPersonalBotConversationBinding?.(cid);
      const row = typeof conversations === 'undefined' ? null : conversations.find(item => item.conversation_id === cid);
      return binding ? binding.spaceId || null : row?.space_id || null;
    }
    if (typeof currentView !== 'undefined' && currentView !== 'new-chat') return resourceContext?.spaceId || null;
    return window.getNewChatSpaceId?.() || null;
  }

  // Resource pages clear currentCid but retain the selected assistant. Capture
  // the task context before that happens; a different mounted draft is not a
  // source of space identity. Default-space null is intentional, not fallback.
  function taskResourceContext(view) {
    if (!selected?.agent_id) {
      const owner = defaultAssistantForTarget(view);
      if (!owner) return null;
      const row = view === 'conversation' && typeof conversations !== 'undefined'
        ? conversations.find(item => item.conversation_id === currentCid) : null;
      return { agentId: 'commander', spaceId: view === 'conversation' ? row?.space_id || null : window.getNewChatSpaceId?.() || null };
    }
    if (view === 'conversation') {
      const cid = typeof currentCid === 'undefined' ? null : currentCid;
      const binding = window.getPersonalBotConversationBinding?.(cid);
      const row = typeof conversations === 'undefined' ? null : conversations.find(item => item.conversation_id === cid);
      const agentId = binding?.agentId || row?.personal_bot_agent_id;
      return agentId === selected.agent_id
        ? { agentId, spaceId: (binding ? binding.spaceId : row?.space_id) || null } : null;
    }
    if (view === 'new-chat' && typeof getChatRecipient === 'function') {
      const recipient = getChatRecipient('new-chat');
      return recipient?.kind === 'agent' && recipient.id === selected.agent_id
        ? { agentId: recipient.id, spaceId: window.getNewChatSpaceId?.() || null } : null;
    }
    return null;
  }

  function rememberViewed(cid) {
    if (!cid) return;
    const binding = window.getPersonalBotConversationBinding?.(cid);
    const row = typeof conversations === 'undefined' ? null : conversations.find(item => item.conversation_id === cid);
    const agentId = binding?.agentId || row?.personal_bot_agent_id || (defaultConversation(row) ? 'commander' : null);
    if (agentId) lastViewed.set(historyKey(agentId, binding ? binding.spaceId : row?.space_id), cid);
  }

  function browseAll() {
    ++navigationRequest;
    allBrowsing = true;
    try { localStorage.removeItem('last_personal_bot_id'); } catch (_) {}
    clearAssistant();
    if (typeof currentView !== 'undefined' && currentView === 'new-chat') {
      window.switchNewTaskDraftContext?.(null, currentTaskSpace());
    }
    renderDirectory();
  }

  function startTask() {
    prepareTask(selected?.agent_id || null, currentTaskSpace());
  }

  async function navigateBot(agentId) {
    if (agentId === 'commander') return navigateDefaultAssistant();
    syncAccount();
    const bot = bots.find(item => item.agent_id === agentId);
    if (!bot) return;
    return openAssistantThread(bot, window.personalBotThread?.active() || (typeof currentView !== 'undefined' && currentView === 'auto') ? null : currentTaskSpace());
  }

  function openAssistantThread(bot, spaceId = null) {
    syncAccount();
    clearAssistant();
    selected = bots.find(item => item.agent_id === bot.agent_id) || bot;
    allBrowsing = false;
    window.personalBotThread?.open(selected, spaceId);
    renderDirectory();
    return true;
  }

  function prepareTask(agentId, spaceId = null) {
    if (agentId === 'commander') agentId = null;
    syncAccount();
    draftEpoch += 1;
    ++navigationRequest;
    allBrowsing = false;
    let workbenchBot = null;
    if (agentId && !bots.some(bot => bot.agent_id === agentId)) {
      const binding = window.getPersonalBotConversationBinding?.(typeof currentCid === 'undefined' ? '' : currentCid);
      if (binding?.bot?.agent_id !== agentId) return false;
      // Old sessions/workbench stay readable, but a hidden assistant must not
      // be re-added to the common rail by this projection.
      if (hiddenIds.has(agentId)) workbenchBot = binding.bot;
      else bots.push(binding.bot);
    }
    const bot = bots.find(item => item.agent_id === agentId) || workbenchBot;
    if (bot) window.switchNewTaskDraftContext?.(agentId, spaceId,
      { agent_id: bot.agent_id, name: bot.name, userId: directoryOwner });
    else window.switchNewTaskDraftContext?.(null, spaceId);
    setView('new-chat', null, { preserveTaskContext: true });
    window.setNewChatSpaceId?.(spaceId);
    if (agentId) void selectBot(agentId);
    else {
      clearAssistant();
      if (typeof setChatRecipient === 'function') setChatRecipient('new-chat', { kind: 'commander' });
      renderDirectory();
    }
    return true;
  }

  async function loadOlder() {
    if (olderLoading || typeof _loadOldUnprojectedConversations !== 'function') return;
    olderLoading = true;
    olderError = false;
    renderTaskConversationList();
    try {
      const bucket = _oldConversationPages.last30;
      await _loadOldUnprojectedConversations(bucket && (!bucket.initialized || bucket.nextOffset !== null) ? 'last30' : 'older');
    } catch {
      olderError = true;
    } finally {
      olderLoading = false;
      renderTaskConversationList();
    }
  }

  // COG-PV-032: creating the identity and starting a conversation are separate.
  function openAssistantCreator(returnFocusSelector = '') {
    if (creator) return;
    const title = t('personal_bot.create_assistant');
    // Each submit attempt captures the account generation and draft epoch; any
    // lifecycle push or new draft invalidates this attempt's late receipts,
    // while an explicit retry re-captures a fresh attempt.
    const captureAttempt = () => ({
      owner: typeof currentUserId === 'undefined' ? null : currentUserId,
      generation: accountGeneration,
      epoch: draftEpoch,
    });
    // Initialized at open so cancel/close checks keep the original semantics;
    // every submit re-captures a fresh attempt.
    let attempt = captureAttempt();
    const sameAccount = () => !!attempt
      && attempt.owner === (typeof currentUserId === 'undefined' ? null : currentUserId)
      && attempt.generation === accountGeneration
      && attempt.epoch === draftEpoch;
    let savedBot = null;
    let closed = false;
    let submitting = false;
    let feedbackKey = '';
    let focusName = false;
    const feedback = (key = '') => { feedbackKey = key; modal.setFeedback(key ? t(key) : ''); };
    let avatar = { icon: 'squirrel-classic', color: 'mint' };
    const avatarTriggerHtml = renderAvatarButtonHtml(avatar.icon, avatar.color, {
      portraitOnly: true, avatarSize: 48, button: { label: t('avatar.change'), role: 'ghost', size: 'sm',
        attrs: { id: 'personal-bot-create-avatar', 'aria-haspopup': 'dialog' } },
    });
    const modal = uiFormModal({
      title, size: 'md',
      closeLabel: t('common.close'),
      cancelLabel: t('common.cancel'),
      submitLabel: t('personal_bot.create_assistant'),
      busyLabel: t('personal_bot.create_busy'),
      initialFocus: '#personal-bot-create-name',
      bodyHtml: uiForm({
        ariaLabel: title,
        fields: [
          '<p class="personal-bot-create-hint" data-personal-bot-create-copy="create_hint">' + _pbEsc(t('personal_bot.create_hint')) + '</p>',
          '<div class="personal-bot-create-identity">' + avatarTriggerHtml
            + '<p class="personal-bot-create-hint" data-personal-bot-create-copy="create_avatar_hint">' + _pbEsc(t('personal_bot.create_avatar_hint')) + '</p></div>',
          uiField({
            id: 'personal-bot-create-name', label: t('personal_bot.create_name'), required: true, showRequirement: false,
            control: { kind: 'input', value: '',
              placeholder: t('personal_bot.template_materials_name'), attrs: { autocomplete: 'off' } },
          }),
          uiField({
            id: 'personal-bot-create-purpose', label: t('personal_bot.create_introduction'),
            control: { kind: 'input', value: '',
              placeholder: t('personal_bot.create_intro_placeholder'), attrs: { maxlength: 200 } },
          }),
          uiField({
            id: 'personal-bot-create-instructions', label: t('personal_bot.create_instructions'),
            hint: t('personal_bot.create_instructions_hint'),
            control: { kind: 'textarea', value: '',
              placeholder: t('personal_bot.create_instructions_placeholder'), attrs: { rows: 4, maxlength: 8000 } },
          }),
        ],
      }),
      async onSubmit(event) {
        if (submitting || closed) return;
        syncAccount();
        const form = event.currentTarget;
        if (savedBot && (savedBot.owner !== (typeof currentUserId === 'undefined' ? null : currentUserId)
            || savedBot.generation !== accountGeneration)) {
          // The saved identity belongs to another account/lifetime. Never submit
          // it into the new scope: start a fresh form, keep the saved bot in its
          // original account, and require a new explicit create.
          savedBot = null;
          for (const id of ['name', 'purpose', 'instructions']) {
            const field = form.querySelector('#personal-bot-create-' + id);
            if (field) { field.readOnly = false; field.value = ''; }
          }
          const avatarButton = form.querySelector('#personal-bot-create-avatar');
          if (avatarButton) avatarButton.disabled = false;
          attempt = captureAttempt();
          modal.update?.({ submitLabel: t('personal_bot.create_assistant'), busyLabel: t('personal_bot.create_busy') });
          form.querySelector('#personal-bot-create-name')?.focus?.();
          feedback('personal_bot.create_saved_scope_changed');
          return;
        }
        attempt = captureAttempt();
        if (!sameAccount()) return;
        const nameInput = form.querySelector('#personal-bot-create-name');
        const purposeInput = form.querySelector('#personal-bot-create-purpose');
        const instructionsInput = form.querySelector('#personal-bot-create-instructions');
        const instructions = instructionsInput.value.trim();
        const name = nameInput.value.trim();
        const description = purposeInput.value.trim() || t('personal_bot.template_general_description');
        if (!savedBot && !name) {
          feedback('personal_bot.create_name_missing');
          nameInput.focus?.();
          return;
        }
        submitting = true;
        feedback();
        modal.setBusy(true);
        closeAvatarPicker();
        try {
          if (!savedBot) {
            const result = await window.cogseed.invoke('agents.create_personal_assistant', { name, description, instructions, ...avatar });
            if (!sameAccount()) return;
            if (!result?.ok || !result.agent?.agent_id) {
              const nameErrors = {
                E_AGENT_NAME_INVALID: 'personal_bot.create_name_invalid',
                E_AGENT_NAME_TAKEN: 'agents.name_taken', E_AGENT_NAME_RESERVED: 'agents.name_reserved',
                E_AGENT_NAME_TOO_LONG: 'agents.name_too_long',
                E_ASSISTANT_INSTRUCTIONS_INVALID: 'personal_bot.create_instructions_invalid',
              };
              feedback(nameErrors[result?.code] || 'personal_bot.create_failed');
              focusName = !!nameErrors[result?.code] && result.code !== 'E_ASSISTANT_INSTRUCTIONS_INVALID';
              return;
            }
            savedBot = { agent_id: result.agent.agent_id, name: result.agent.name || name, description,
              icon: result.agent.icon || avatar.icon, color: result.agent.color || avatar.color,
              enabled: result.agent.enabled !== false,
              // The saved receipt belongs to the account generation and draft
              // epoch that created it; a retry may not claim it for another.
              owner: attempt.owner, generation: attempt.generation, epoch: draftEpoch };
            // An older directory response must not erase this successful receipt.
            ++browseRequest;
            const index = bots.findIndex(bot => bot.agent_id === savedBot.agent_id);
            if (index < 0) bots.push(savedBot);
            else bots[index] = savedBot;
            state = 'ready';
            renderDirectory();
          }
          if (sameAccount()) {
            const added = await window.cogseed.invoke('personal_bot.add_to_shelf', { agentId: savedBot.agent_id });
            if (!sameAccount()) return;
            if (!added?.ok) { feedback('personal_bot.create_open_failed'); return; }
          }
          if (closed || !sameAccount()) {
            if (sameAccount() && typeof uiToast === 'function') uiToast(t('personal_bot.create_saved'), { variant: 'success' });
            return;
          }
          try {
            prepareTask(savedBot.agent_id, null);
            // Keep the visible recipient name even before the Agent cache refreshes.
            if (typeof setChatRecipient === 'function') {
              setChatRecipient('new-chat', { kind: 'agent', id: savedBot.agent_id, name: savedBot.name });
            }
          } catch {
            feedback('personal_bot.create_open_failed');
            modal.update?.({ submitLabel: t('personal_bot.create_continue'), busyLabel: t('personal_bot.create_preparing') });
            return;
          }
          modal.close(true, 'created');
        } catch {
          if (!closed && sameAccount()) feedback(savedBot ? 'personal_bot.create_open_failed' : 'personal_bot.create_failed');
        } finally {
          submitting = false;
          if (!closed) {
            modal.setBusy(false);
            if (focusName) { nameInput.focus?.(); focusName = false; }
            if (savedBot) {
              nameInput.readOnly = true;
              purposeInput.readOnly = true;
              instructionsInput.readOnly = true;
              modal.dialog?.querySelectorAll('#personal-bot-create-avatar')
                .forEach(button => { button.disabled = true; });
            }
          }
        }
      },
    });
    const avatarTrigger = modal.dialog?.querySelector('#personal-bot-create-avatar');
    avatarTrigger?.addEventListener('click', event => {
      event.stopPropagation();
      if (submitting || savedBot) return;
      if (isAvatarPickerOpenFor(avatarTrigger)) { closeAvatarPicker(); return; }
      openAvatarPicker(avatarTrigger, avatar, {}, next => {
        avatar = next;
        applyAvatarToElement(avatarTrigger.querySelector('.avatar-circle'), next.icon, next.color, '');
      });
    });
    modal.refreshAssistantCreatorText = () => {
      modal.update?.({ title: t('personal_bot.create_assistant'), closeLabel: t('common.close'),
        cancelLabel: t('common.cancel'), submitLabel: t(savedBot ? 'personal_bot.create_continue' : 'personal_bot.create_assistant'),
        busyLabel: t(savedBot ? 'personal_bot.create_preparing' : 'personal_bot.create_busy') });
      const dialog = modal.dialog;
      if (!dialog) return;
      dialog.querySelector('form')?.setAttribute('aria-label', t('personal_bot.create_assistant'));
      dialog.querySelectorAll('[data-personal-bot-create-copy]').forEach(node => {
        node.textContent = t('personal_bot.' + node.dataset.personalBotCreateCopy);
      });
      for (const [id, key] of [['name', 'create_name'], ['purpose', 'create_introduction'], ['instructions', 'create_instructions']]) {
        const label = dialog.querySelector('label[for="personal-bot-create-' + id + '"]');
        if (label) label.textContent = t('personal_bot.' + key);
      }
      const hint = dialog.querySelector('#personal-bot-create-instructions-hint');
      if (hint) hint.textContent = t('personal_bot.create_instructions_hint');
      avatarTrigger?.setAttribute('aria-label', t('avatar.change'));
      dialog.querySelectorAll('.ui-field__requirement').forEach(node => { node.textContent = t('common.optional'); });
      feedback(feedbackKey);
    };
    creator = modal;
    void modal.then(result => {
      if (avatarTrigger && isAvatarPickerOpenFor(avatarTrigger)) closeAvatarPicker();
      closed = true;
      if (creator === modal) creator = null;
      if (result !== true && returnFocusSelector && sameAccount()) {
        document.querySelector(returnFocusSelector)?.focus();
      }
    });
  }

  function historyHtml() {
    if (!selected && allBrowsing) return groupedHistory();
    if (window.personalBotThread?.active()) return '';
    if (!selected) return '<div class="personal-bot-directory-heading"><h2>' + _pbEsc(defaultAssistant().name) + '</h2>'
      + action('personal_bot.default_new', routes.create, '', { role: 'primary', icon: 'plus', size: 'sm' })
      + '</div><p>' + _pbEsc(t('personal_bot.default_assistant_hint')) + '</p>' + groupedHistory();
    const heading = '<h2>' + _pbEsc(selected.name) + '</h2>';
    const start = selected.enabled === false
      ? '<p>' + _pbEsc(t('personal_bot.focus_unavailable')) + '</p>'
      : action('personal_bot.default_new', routes.create, '', { role: 'primary', icon: 'plus', size: 'sm' });
    const listTitle = '<h3>' + _pbEsc(t('personal_bot.directory_history')) + '</h3>';
    let history;
    if (historyState === 'loading') history = empty('personal_bot.directory_history_loading');
    else if (historyState === 'error') history = empty('personal_bot.directory_history_error', 'personal_bot.refresh', routes.retryHistory);
    else history = groupedHistory();
    return '<div class="personal-bot-directory-heading">' + heading + start + '</div>'
      + (selected.description ? '<p class="personal-bot-directory-description">' + _pbEsc(selected.description) + '</p>' : '')
      + listTitle + history;
  }

  function renderDirectory() {
    syncAccount();
    const header = document.getElementById('personal-bot-directory-header');
    if (header) {
      header.innerHTML = uiPageHeader({
        title: t('personal_bot.directory_title'),
        actions: [{ label: t('personal_bot.create_assistant'), attrs: { ['data-' + routes.newAssistant]: '' } },
          { label: t('personal_bot.directory_manage'), attrs: { ['data-' + routes.configure]: '' } }],
      });
    }
    const body = document.getElementById('personal-bot-directory-body');
    renderEntrances();
    renderShelf();
    renderTaskConversationList();
    if (typeof window.syncAssistantShell === 'function') window.syncAssistantShell();
    if (!body) return;
    if (state === 'loading') { body.innerHTML = empty('personal_bot.directory_loading'); return; }
    if (state === 'error') {
      body.innerHTML = empty('personal_bot.directory_error', 'personal_bot.refresh', routes.retry);
      return;
    }
    if (!bots.length) {
      body.innerHTML = historyHtml();
      return;
    }
    body.innerHTML = '<section class="personal-bot-directory-detail" aria-live="polite">' + historyHtml() + '</section>';
  }

  async function selectBot(agentId, restoreFocus = false, retargetDraft = true, isIntentCurrent = () => true) {
    syncAccount();
    const bot = bots.find(item => item.agent_id === agentId);
    if (!bot) return;
    const run = ++historyRequest;
    const owner = accountId();
    const generation = accountGeneration;
    historyNeedsReload = false;
    const isCurrent = () => {
      if (owner !== accountId() || generation !== accountGeneration || run !== historyRequest) return false;
      if (!isIntentCurrent()) historyNeedsReload = true;
      return !historyNeedsReload;
    };
    historyIntentCheck = isCurrent;
    historyGeneration = typeof _conversationListLocalGeneration === 'undefined' ? 0 : _conversationListLocalGeneration;
    historySpaces = typeof _sidebarSpaces === 'undefined' ? null : _sidebarSpaces;
    selected = bot;
    if (retargetDraft && typeof currentView !== 'undefined' && currentView === 'new-chat' && typeof setChatRecipient === 'function') {
      setChatRecipient('new-chat', { kind: 'agent', id: agentId, name: bot.name });
    }
    sessions = [];
    groups = [];
    historyState = 'loading';
    renderDirectory();
    const focusChoice = () => {
      if (!restoreFocus || typeof document.querySelectorAll !== 'function') return;
      for (const button of document.querySelectorAll('[data-' + routes.select + ']')) {
        if (button.getAttribute('data-' + routes.select) === agentId) { button.focus(); break; }
      }
    };
    focusChoice();
    try {
      const result = await window.cogseed.invoke('personal_bot.list_sessions', { agentId, limit: pageSize, grouped: true });
      if (!isCurrent()) return;
      historyIntentCheck = null;
      if (!result?.ok || !Array.isArray(result.groups)) throw new Error('history unavailable');
      if (historyGeneration !== (typeof _conversationListLocalGeneration === 'undefined' ? 0 : _conversationListLocalGeneration)
        || historySpaces !== (typeof _sidebarSpaces === 'undefined' ? null : _sidebarSpaces)) {
        return selectBot(agentId, restoreFocus, retargetDraft, isIntentCurrent);
      }
      groups = result.groups;
      for (const group of groups) rememberSessionRows(group.sessions, group.space_id);
      sessions = groups.flatMap(group => group.sessions);
      historyState = 'ready';
    } catch {
      if (!isCurrent()) return;
      historyIntentCheck = null;
      historyState = 'error';
    }
    const wasFocused = document.activeElement?.getAttribute('data-' + routes.select) === agentId;
    renderDirectory();
    if (wasFocused) focusChoice();
    return historyState === 'ready';
  }

  function rememberSessionRows(rows, spaceId) {
    if (typeof _appendConversationSlice !== 'function' || typeof conversations === 'undefined') return;
    const known = new Set(conversations.map(row => row.conversation_id));
    _appendConversationSlice(rows.filter(row => !known.has(row.conversation_id)).map(row => ({ ...row,
      personal_bot_agent_id: selected.agent_id, ...(spaceId ? { space_id: spaceId } : {}),
    })));
  }

  async function loadPersonalBotDirectory(preferredId = '', {
    retargetDraft = true, isCurrent: isIntentCurrent = () => true,
  } = {}) {
    syncAccount();
    directoryLoadStarted = true;
    directoryNeedsReload = false;
    const owner = accountId();
    const generation = accountGeneration;
    shelfActive = true;
    renderEntrances();
    const previous = preferredId || selected?.agent_id;
    const run = ++browseRequest;
    // Ordinary refreshes retain their contract; Use may also withdraw its intent.
    // A real account push (A→B→A keeps the uid) must invalidate the in-flight read.
    const isCurrent = () => {
      if (owner !== accountId() || generation !== accountGeneration || run !== browseRequest) return false;
      if (!isIntentCurrent()) directoryNeedsReload = true;
      return !directoryNeedsReload;
    };
    browseIntentCheck = isCurrent;
    const selectionRun = ++historyRequest;
    historyNeedsReload = false;
    historyIntentCheck = null;
    bots = [];
    selected = null;
    sessions = [];
    groups = [];
    state = 'loading';
    renderDirectory();
    try {
      const result = await window.cogseed.invoke('personal_bot.list_bots', {});
      if (!isCurrent()) return;
      browseIntentCheck = null;
      if (!result?.ok || !Array.isArray(result.bots)) throw new Error('Bot list unavailable');
      bots = result.bots.filter(bot => typeof bot.agent_id === 'string' && bot.agent_id);
    hiddenIds = new Set(Array.isArray(result.hidden_agent_ids) ? result.hidden_agent_ids : []);
      state = 'ready';
      const remembered = bots.find(bot => bot.agent_id === previous);
      if (selectionRun === historyRequest && (remembered || (bots.length === 1
        && (typeof currentView === 'undefined' || currentView === 'personal-bots')))) {
        await selectBot((remembered || bots[0]).agent_id, false, retargetDraft, isIntentCurrent);
      }
      else {
        renderDirectory();
        if (retargetDraft) syncTaskAssistantFromRecipient();
        if (typeof currentView !== 'undefined' && currentView === 'new-chat' && !window.personalBotThread?.active()) {
          let lastBotId = '';
          try { lastBotId = localStorage.getItem('last_personal_bot_id') || ''; } catch (_) {}
          const lastBot = lastBotId && bots.find(bot => bot.agent_id === lastBotId);
          const input = document.getElementById('new-chat-input');
          if (lastBot && (!input || !input.value.trim())) openAssistantThread(lastBot, null);
        }
      }
    } catch {
      if (!isCurrent()) return;
      browseIntentCheck = null;
      state = 'error';
      renderDirectory();
    }
  }

  function seedGeneralTask(key) {
    const input = document.getElementById('new-chat-input');
    if (!input) return;
    if (!input.value.trim()) {
      input.value = t('personal_bot.first_' + key + '_prompt');
      if (typeof syncChatRichComposerFromTextarea === 'function') syncChatRichComposerFromTextarea(input);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
    if (key === 'materials') document.getElementById('new-chat-attach-btn')?.click();
    else if (typeof focusChatRichComposer !== 'function' || !focusChatRichComposer(input)) input.focus();
  }

  document.addEventListener('input', event => {
    if (event.target?.id !== 'personal-bot-shelf-search') return;
    shelfFilter = event.target.value;
    const list = document.getElementById('personal-bot-shelf-list');
    if (list) list.innerHTML = assistantRows();
  });

  document.addEventListener('click', event => {
    const target = event.target;
    if (!target?.closest) return;
    const find = route => target.closest('[data-' + route + ']');
    if (find(routes.all)) { browseAll(); return; }
    if (find(routes.open)) { setView('personal-bots'); return; }
    const creatorButton = find(routes.newAssistant);
    if (creatorButton) { openAssistantCreator(); return; }
    const starter = find(routes.starter);
    if (starter) { seedGeneralTask(starter.getAttribute('data-' + routes.starter)); return; }
    if (find(routes.general)) { prepareTask(null, currentTaskSpace()); return; }
    if (find(routes.configure)) { setView('agents'); return; }
    if (find(routes.retry)) { void loadPersonalBotDirectory(); return; }
    if (find(routes.retryHistory) && selected) { void selectBot(selected.agent_id); return; }
    const choice = find(routes.select);
    if (choice) {
      const id = choice.getAttribute('data-' + routes.select);
      if (typeof currentView !== 'undefined' && currentView === 'auto') {
        void selectBot(id);
        return;
      }
      void navigateBot(id);
      return;
    }
    const entry = find(routes.session);
    if (entry) {
      const cid = entry.getAttribute('data-' + routes.session);
      if (taskGroups().some(group => group.sessions.some(row => row.conversation_id === cid))) setView('conversation', cid);
      return;
    }
    const create = find(routes.create);
    if (create && selected?.enabled !== false && !create.disabled) {
      const spaceId = create.getAttribute('data-' + routes.create) || null;
      prepareTask(selected?.agent_id, spaceId);
      return;
    }
    const more = find(routes.more);
    if (more) void loadMore(more.getAttribute('data-' + routes.more) || null);
    if (find(routes.older)) void loadOlder();
  });
  window.addEventListener('cogseed:view-changed', event => {
    const view = event.detail?.view;
    if (view !== resourceSourceView && ['conversation', 'new-chat'].includes(resourceSourceView)) {
      resourceContext = taskResourceContext(resourceSourceView);
    }
    resourceSourceView = view;
    ++navigationRequest;
    // Observe withdrawal while away, so returning to the same draft cannot revive Use.
    browseIntentCheck?.();
    historyIntentCheck?.();
    if (view === 'conversation') {
      const cid = event.detail?.cid || (typeof currentCid === 'undefined' ? null : currentCid);
      const row = typeof conversations === 'undefined' ? null : conversations.find(item => item.conversation_id === cid);
      allBrowsing = !!row && !row.personal_bot_agent_id && !defaultConversation(row);
      if (row && !row.personal_bot_agent_id) clearAssistant();
      rememberViewed(cid);
    }
    shelfActive = ['new-chat', 'personal-bots', 'conversation', 'auto'].includes(view);
    if (view === 'new-chat' && !event.detail?.preserveTaskContext) {
      const hadAssistant = !!selected;
      allBrowsing = false;
      clearAssistant();
      window.clearNewChatSpaceId?.();
      if (hadAssistant && typeof setChatRecipient === 'function') setChatRecipient('new-chat', { kind: 'commander' });
    }
    renderDirectory();
    const taskView = view === 'new-chat' || view === 'conversation';
    if (!directoryLoadStarted && shelfActive && view !== 'personal-bots') {
      void loadPersonalBotDirectory();
    } else if (taskView && directoryNeedsReload) {
      const recipient = view === 'new-chat' && typeof getChatRecipient === 'function' ? getChatRecipient('new-chat') : null;
      void loadPersonalBotDirectory(recipient?.kind === 'agent' ? recipient.id : '', { retargetDraft: false });
    } else if (taskView && historyNeedsReload && selected && !window.personalBotThread?.active()) {
      void selectBot(selected.agent_id, false, false);
    }
  });
  window.addEventListener('personal-bot:conversation', event => {
    if (typeof currentView !== 'undefined' && currentView !== 'conversation') return;
    if (event.detail?.cid && typeof currentCid !== 'undefined' && event.detail.cid !== currentCid) return;
    const id = event.detail?.agentId;
    rememberViewed(event.detail?.cid);
    if (allBrowsing) return;
    shelfActive = true;
    if (id && !bots.some(bot => bot.agent_id === id)) void loadPersonalBotDirectory(id);
    else if (id) void selectBot(id);
    else { clearAssistant(); renderDirectory(); }
  });
  window.addEventListener('cogseed:recipient-changed', event => {
    if (event.detail?.target === 'new-chat') {
      ++navigationRequest;
      syncTaskAssistantFromRecipient();
    }
  });
  window.addEventListener('i18n-change', () => {
    creator?.refreshAssistantCreatorText?.();
    const primary = document.getElementById('new-chat-btn');
    const label = primary?.querySelector('.ui-button__label');
    if (label) label.textContent = t('sidebar.new_chat');
    renderEntrances();
    renderDirectory();
  });
  window.addEventListener('cogseed:agent-avatar-changed', event => {
    const value = event.detail;
    const bot = bots.find(row => row.agent_id === value?.agentId);
    if (!bot) return;
    bot.icon = value.icon;
    bot.color = value.color;
    renderDirectory();
  });
  // A successful save changes identity data, not navigation. Patch only known
  // Bot projections; never import the whole Agent catalog into the common rail.
  window.updatePersonalBotIdentityProjection = (agentId, name, { isCurrent = () => true } = {}) => {
    if (!isCurrent() || typeof name !== 'string' || !name.trim()) return false;
    syncAccount();
    if (!isCurrent()) return false;
    let changed = false;
    bots = bots.map(bot => {
      if (bot.agent_id !== agentId) return bot;
      changed = true;
      return { ...bot, name };
    });
    if (selected?.agent_id === agentId) { selected = { ...selected, name }; changed = true; }
    if (changed) renderDirectory();
    return changed;
  };
  window.loadPersonalBotDirectory = loadPersonalBotDirectory;
  window.openPersonalAssistantCreator = () => {
    if (creator) return;
    // Keep the assistant directory behind the form, but make the rail plus a
    // real add action even when the user is already browsing that directory.
    setView('personal-bots');
    document.querySelector('[data-assistant-shell-directory]')?.focus();
    openAssistantCreator('[data-assistant-shell-directory]');
  };
  window.getPersonalBotShellContext = () => {
    syncAccount();
    return { bots: bots.slice(), selected, state };
  };
  window.getPersonalBotResourceContext = () => {
    syncAccount();
    const view = typeof currentView === 'undefined' ? '' : currentView;
    const value = ['conversation', 'new-chat'].includes(view) ? taskResourceContext(view) : resourceContext;
    const ownerId = selected?.agent_id || (!allBrowsing ? 'commander' : null);
    return value && ownerId && value.agentId === ownerId ? { ...value } : null;
  };
  window.getDefaultAssistantContext = () => { syncAccount(); return { bot: defaultAssistant(), active: !selected && !allBrowsing }; };
  window.getDefaultAssistantForTarget = defaultAssistantForTarget;
  window.navigateDefaultAssistant = navigateDefaultAssistant;
  window.selectPersonalBotForShell = agentId => navigateBot(agentId);
  window.navigatePersonalBot = navigateBot;
  window.openPersonalBotMainThread = openAssistantThread;
  window.browseAllTaskConversations = browseAll;
  window.startTaskInCurrentContext = startTask;
  window.renderTaskConversationList = renderTaskConversationList;
  window.prepareTaskConversation = prepareTask;
  // Navigation identity must survive catalog filtering, and a round trip to
  // the same assistant must not resurrect an earlier async management intent.
  window.getAssistantManagementContext = () => {
    const recipient = typeof getChatRecipient === 'function' ? getChatRecipient('new-chat') : null;
    const view = typeof currentView === 'undefined' ? '' : currentView;
    const cid = typeof currentCid === 'undefined' ? '' : currentCid;
    let assistant = view === 'new-chat' && recipient?.kind === 'agent' ? recipient.id : '';
    let space = currentTaskSpace();
    if (view === 'conversation') {
      const row = typeof conversations === 'undefined' ? null : conversations.find(item => item.conversation_id === cid);
      const binding = row ? null : window.getPersonalBotConversationBinding?.(cid);
      assistant = row ? row.personal_bot_agent_id || '' : binding?.agentId || '';
      space = row ? row.space_id || null : binding?.spaceId || null;
    }
    return { owner: accountId(), accountGeneration, draftEpoch, navigationRequest,
      view, cid, assistant, space,
      draftAssistant: recipient?.kind === 'agent' ? recipient.id : '' };
  };
  window.getNewTaskAssistant = () => {
    if (typeof currentView === 'undefined' || currentView !== 'new-chat' || typeof getChatRecipient !== 'function') return null;
    const thread = window.personalBotThread?.capture();
    if (thread) return { agent_id: thread.assistantId, name: selected?.name };
    const recipient = getChatRecipient('new-chat');
    // History filtering can be ahead of the mounted draft during navigation.
    // Submission always uses the draft's actual recipient, never that filter.
    const owner = recipient.kind === 'agent' ? bots.find(bot => bot.agent_id === recipient.id) : null;
    return owner ? { agent_id: owner.agent_id, name: owner.name } : null;
  };
  renderEntrances();
})();
