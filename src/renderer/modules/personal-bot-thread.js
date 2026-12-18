// PB-PV-001: one personal-assistant view in the existing task shell.
// Historical rows keep their original conversation and message identity.
(function initPersonalBotThread(root) {
  'use strict';

  const current = 'current-space';
  const all = 'all-readable-spaces';
  const pageSize = 50;
  const preferences = new Map();
  const activeRuns = new Map();
  const drafts = new Map();
  let thread = null;
  let accountEpoch = 0;
  let observedAccount = null;
  let originalTaskView = null;
  let taskWatch = null;
  let taskRefresh = null;
  let activeDrawer = null;
  let sidebarFilter = '';
  const accountId = () => typeof currentUserId === 'string' ? currentUserId : '';
  const byId = id => document.getElementById(id);
  const host = () => byId('personal-bot-thread');
  const scroll = () => byId('personal-bot-thread-scroll');
  const onThread = () => !!thread && thread.userId === accountId() && thread.epoch === accountEpoch;
  const owns = owner => onThread() && owner === thread;
  const scopeKey = state => JSON.stringify([state.bot.agent_id, state.spaceId]);
  const filterKey = state => state.memory.filter === all ? all : scopeKey(state);
  const ownershipKey = state => JSON.stringify([state.userId, state.epoch, state.bot.agent_id, state.spaceId]);
  const spaceName = id => id === null ? t('personal_bot.default_space')
    : (typeof _spaceById === 'function' && _spaceById(id) && _workspaceSpaceDisplayName(_spaceById(id)))
      || t('personal_bot.thread_unavailable_space');

  function savePosition(state) {
    if (state.loaded && scroll()) {
      state.memory.positions.set(filterKey(state), scroll().scrollHeight - scroll().scrollTop);
    }
  }

  function updateControls() {
    const btn = byId('new-chat-send-btn');
    const canSend = onThread() && thread.bot.enabled && (thread.spaceState === 'ready' || !!thread.inlineContinue) && !thread.submitting;
    if (btn) btn.disabled = onThread() && !canSend;
  }

  function actorLabel(id) {
    if (!id) return '';
    if (id === 'user') return t('personal_bot.thread_you');
    const match = typeof agents !== 'undefined' && Array.isArray(agents)
      ? agents.find(agent => agent.agent_id === id) : null;
    if (match?.name) return match.name;
    const knownBots = root.getPersonalBotShellContext?.()?.bots;
    const botMatch = Array.isArray(knownBots) ? knownBots.find(bot => bot.agent_id === id) : null;
    if (botMatch?.name) return botMatch.name;
    if (thread && id === thread.bot.agent_id) return thread.bot.name || id;
    return id;
  }

  function renderHeader(state) {
    const slot = byId('personal-bot-thread-header');
    if (!slot) return;
    const focused = slot.contains(document.activeElement) && document.activeElement.dataset;
    const isScoped = state.spaceId !== null;
    slot.innerHTML = uiPageHeader({
      title: state.bot.name || state.bot.agent_id,
      meta: (state.bot.description || '').trim(),
      actions: [
        {
          label: isScoped
            ? t('personal_bot.thread_next_space', { space: spaceName(state.spaceId) })
            : t('personal_bot.thread_default_space_action'),
          icon: 'folder',
          attrs: { 'data-thread-change-space': '', ...(isScoped ? { 'data-thread-scoped': 'true' } : {}) },
        },
      ],
    });
    const actionsRow = slot.querySelector('.ui-page-header__actions');
    actionsRow?.insertAdjacentHTML('beforeend', uiIconButton({
      icon: 'search',
      label: t('assistant_shell.search_conversations'),
      size: 'sm',
      attrs: { 'data-shell-action': 'search', 'data-search-tab': 'chat' },
    }));
    const title = slot.querySelector('.ui-page-header__title');
    title?.insertAdjacentHTML('beforebegin', '<span class="personal-bot-thread-avatar-wrap">'
      + renderAvatarHtml(state.bot.icon, state.bot.color, {
        seed: state.bot.agent_id, size: 30, extraClass: 'personal-bot-thread-avatar',
      })
      + '<span class="personal-bot-roster-dot' + (state.bot.enabled ? '' : ' is-off') + '" aria-hidden="true"></span>'
      + '</span>');
    if (focused) slot.querySelector(focused.threadChangeSpace !== undefined
      ? '[data-thread-change-space]'
      : '[data-shell-action=search]')?.focus();
  }

  function hasMultipleSpacesToFilter(state) {
    if (state.spaceId !== null || state.memory.filter === current) return true;
    const seen = new Set();
    for (const item of state.items) {
      if (item.origin?.spaceScope === 'explicit' && item.origin.spaceId) seen.add(item.origin.spaceId);
      else seen.add('');
    }
    for (const task of state.tasks) seen.add(task.spaceId || '');
    if (seen.size > 1) return true;
    // Show filter if the BOT's records live in a named space different from current default space.
    return seen.size === 1 && !seen.has('');
  }

  function renderFilters(state) {
    const target = byId('personal-bot-thread-filters');
    if (!target) return;
    const focused = target.contains(document.activeElement) && document.activeElement.dataset.threadFilter;
    target.classList.toggle('is-auto-hidden', !hasMultipleSpacesToFilter(state));
    target.innerHTML = uiSegmentedControl({
      value: state.memory.filter,
      ariaLabel: t('personal_bot.thread_history_filter'),
      items: [
        { value: all, label: t('personal_bot.thread_all_history'), attrs: { 'data-thread-filter': all } },
        { value: current, label: t('personal_bot.thread_current_history'), attrs: { 'data-thread-filter': current } },
      ],
    });
    if (focused) target.querySelector(`[data-thread-filter="${focused}"]`)?.focus();
  }

  function renderRosterRow(bot, isSelected) {
    const name = bot.name || bot.agent_id;
    const desc = (bot.description || '').trim();
    const html = uiButton({
      label: name,
      role: 'ghost',
      size: 'sm',
      className: 'personal-bot-roster-item' + (isSelected ? ' is-active' : ''),
      attrs: {
        'data-assistant-shell-id': bot.agent_id,
        'aria-label': name,
        'aria-pressed': String(Boolean(isSelected)),
        'aria-current': isSelected ? 'true' : null,
        title: desc ? `${name} — ${desc}` : name,
      },
    });
    const avatar = '<span class="personal-bot-roster-avatar">'
      + renderAvatarHtml(bot.icon, bot.color, { seed: bot.agent_id, size: 34 })
      + (bot.is_default ? '' : '<span class="personal-bot-roster-dot' + (bot.enabled === false ? ' is-off' : '') + '" aria-hidden="true"></span>')
      + '</span>';
    const meta = '<span class="personal-bot-roster-meta">'
      + '<span class="personal-bot-roster-name' + (isSelected ? ' assistant-shell-name' : '') + '">' + escapeHtml(name) + '</span>'
      + (desc ? '<span class="personal-bot-roster-desc">' + escapeHtml(desc) + '</span>' : '')
      + '</span>';
    return '<li>' + html.replace(/<span class="ui-button__label">[\s\S]*?<\/span>/, () => avatar + meta) + '</li>';
  }

  function renderSidebarRoster() {
    const listEl = byId('personal-bot-sidebar-list');
    const countEl = byId('personal-bot-sidebar-count');
    if (!listEl) return;
    const ctx = root.getPersonalBotShellContext?.() || { bots: [], selected: null };
    const rawBots = Array.isArray(ctx.bots) ? ctx.bots : [];
    const bots = rawBots.filter(bot => bot && bot.agent_id && !bot.is_default);
    const activeId = onThread() ? thread.bot.agent_id
      : (ctx.selected?.agent_id || (root.getDefaultAssistantContext?.()?.active ? 'commander' : ''));
    if (onThread()) {
      const fresh = bots.find(bot => bot.agent_id === thread.bot.agent_id);
      if (fresh && (fresh.name !== thread.bot.name || (fresh.description || '') !== (thread.bot.description || '')
        || fresh.icon !== thread.bot.icon || fresh.color !== thread.bot.color || (fresh.enabled !== false) !== thread.bot.enabled)) {
        thread.bot = { ...thread.bot, ...fresh, enabled: fresh.enabled !== false };
        renderHeader(thread);
      }
    }
    const focusedId = listEl.contains(document.activeElement)
      ? document.activeElement?.dataset?.assistantShellId : null;
    const query = sidebarFilter.trim().toLocaleLowerCase();
    const visible = query
      ? bots.filter(bot => (bot.name || bot.agent_id).toLocaleLowerCase().includes(query)
        || (bot.description || '').toLocaleLowerCase().includes(query))
      : bots;
    if (countEl) countEl.textContent = String(bots.length);
    const items = [];
    const general = root.getDefaultAssistantContext?.()?.bot;
    if (general && (!query || (general.name || '').toLocaleLowerCase().includes(query)
      || t('personal_bot.sidebar_general_assistant').toLocaleLowerCase().includes(query))) {
      items.push(renderRosterRow({ ...general, is_default: true, description: t('personal_bot.sidebar_general_assistant') }, activeId === 'commander'));
      if (visible.length) items.push('<li class="personal-bot-roster-divider" aria-hidden="true"></li>');
    }
    for (const bot of visible) items.push(renderRosterRow(bot, bot.agent_id === activeId));
    if (!items.length) {
      items.push('<li class="personal-bot-roster-empty">' + escapeHtml(t('personal_bot.sidebar_no_match')) + '</li>');
    }
    listEl.innerHTML = items.join('');
    if (focusedId) {
      Array.from(listEl.querySelectorAll('[data-assistant-shell-id]'))
        .find(btn => btn.dataset.assistantShellId === focusedId)?.focus();
    }
  }

  function renderSidebar({ rebuild = false } = {}) {
    const container = byId('personal-bot-thread-sidebar');
    if (!container) return;
    const view = typeof currentView === 'undefined' ? '' : currentView;
    const inTaskShell = ['new-chat', 'conversation', 'auto', 'personal-bots'].includes(view);
    container.hidden = !inTaskShell;
    const fullMode = onThread() || view === 'auto';
    container.classList.toggle('is-full-roster', fullMode);
    container.classList.toggle('is-compact-roster', !fullMode);
    const existingInput = byId('personal-bot-sidebar-filter');
    if (rebuild || !existingInput) {
      const wasFocused = document.activeElement?.id === 'personal-bot-sidebar-filter';
      const addWasFocused = container.contains(document.activeElement)
        && document.activeElement?.hasAttribute('data-assistant-shell-directory');
      container.innerHTML = '<div class="personal-bot-sidebar-search-wrap">'
        + uiInput({
          id: 'personal-bot-sidebar-filter',
          type: 'search',
          value: sidebarFilter,
          placeholder: t('personal_bot.sidebar_filter_placeholder'),
          className: 'personal-bot-sidebar-search',
          attrs: { 'aria-label': t('personal_bot.sidebar_filter_placeholder'), autocomplete: 'off', spellcheck: 'false' },
        })
        + '</div>'
        + '<div class="personal-bot-sidebar-heading">'
        + '<span class="personal-bot-sidebar-heading-left">'
        + '<span>' + escapeHtml(t('personal_bot.sidebar_roster_title')) + '</span>'
        + '<span class="personal-bot-sidebar-count" id="personal-bot-sidebar-count"></span>'
        + '</span>'
        + uiIconButton({
          icon: 'plus',
          label: t('personal_bot.create_assistant'),
          size: 'sm',
          className: 'personal-bot-sidebar-add',
          attrs: { 'data-assistant-shell-directory': '' },
        })
        + '</div>'
        + '<ul class="personal-bot-roster assistant-shell-bots" id="personal-bot-sidebar-list" aria-label="'
        + escapeHtml(t('personal_bot.sidebar_roster_title')) + '"></ul>';
      const input = byId('personal-bot-sidebar-filter');
      input?.addEventListener('input', () => {
        sidebarFilter = input.value;
        renderSidebarRoster();
      });
      if (wasFocused && input) {
        input.focus();
        input.setSelectionRange(input.value.length, input.value.length);
      } else if (addWasFocused) {
        container.querySelector('[data-assistant-shell-directory]')?.focus();
      }
    }
    renderSidebarRoster();
  }

  function closeActiveDrawer() {
    if (!activeDrawer) return;
    const d = activeDrawer;
    activeDrawer = null;
    try { d.close?.('switch'); } catch {}
  }

  function openTaskDrawer(state, task, trigger) {
    if (!owns(state) || typeof root.uiDrawer !== 'function') return;
    closeActiveDrawer();
    const title = task.title || t('personal_bot.root_task');
    const waiting = taskWaiting(task);
    const inlineOk = canInlineContinue(task, waiting);
    const steps = Array.isArray(task.steps) ? task.steps : [];
    const artifacts = Array.isArray(task.artifacts) ? task.artifacts : [];
    const collaborators = Array.isArray(task.collaborators) ? task.collaborators : [];
    const tags = [uiTag({ label: spaceName(task.spaceId) })];
    if (task.executionKind) tags.push(uiTag({ label: task.executionKind }));
    for (const collab of collaborators) tags.push(uiTag({ label: actorLabel(collab.agentId) }));
    const sections = [
      uiCard({
        layout: 'row',
        className: 'personal-bot-drawer-card',
        bodyHtml: '<div class="personal-bot-thread-task-head"><strong>' + escapeHtml(title) + '</strong>'
          + uiStatusPill(taskStatus(task)) + '</div>'
          + '<div class="personal-bot-thread-task-tags">' + tags.join('') + '</div>',
      }),
    ];
    if (steps.length) {
      sections.push(uiCard({
        layout: 'row',
        className: 'personal-bot-drawer-card',
        bodyHtml: '<h3>' + escapeHtml(t('personal_bot.thread_steps_summary', { count: steps.length })) + '</h3>'
          + '<ul class="personal-bot-thread-step-list">' + steps.map(step => {
            const who = step.actorId ? actorLabel(step.actorId) : '';
            const hasDistinctTitle = step.title && step.title !== step.actorId && step.title !== who;
            const text = who && hasDistinctTitle ? `${who} · ${step.title}` : (who || step.title);
            return '<li><span class="personal-bot-thread-step-title">' + escapeHtml(text) + '</span>'
              + uiTag({ label: stepStatusLabel(step.status) }) + '</li>';
          }).join('') + '</ul>',
      }));
    }
    if (task.delegation) {
      sections.push(uiCard({
        layout: 'row',
        className: 'personal-bot-drawer-card',
        bodyHtml: '<div class="personal-bot-thread-detail-row">'
          + uiTag({ label: t('personal_bot.thread_delegation_tag', { peer: task.delegation.peerId }) })
          + delegationPill(task.delegation)
          + '<span class="personal-bot-thread-detail-meta">' + escapeHtml(task.delegation.protocolTaskId) + '</span>'
          + '</div>',
      }));
    }
    if (artifacts.length) {
      sections.push(uiCard({
        layout: 'row',
        className: 'personal-bot-drawer-card',
        bodyHtml: '<h3>' + escapeHtml(t('personal_bot.thread_artifacts_count', { count: artifacts.length })) + '</h3>'
          + '<div class="personal-bot-thread-detail-row">'
          + artifacts.map(name => uiTag({ label: name })).join('')
          + '</div>',
      }));
    }
    const footerHtml = (inlineOk ? uiButton({
      label: t('personal_bot.thread_inline_continue'),
      role: 'primary',
      size: 'sm',
      attrs: { 'data-drawer-inline-continue': '' },
    }) : '') + uiButton({
      label: t('personal_bot.evidence'),
      role: 'secondary',
      size: 'sm',
      attrs: { 'data-drawer-open-origin': '' },
    });
    const drawer = root.uiDrawer({
      title: t('personal_bot.thread_drawer_task_title'),
      closeLabel: t('common.close'),
      trigger,
      bodyHtml: '<div class="personal-bot-drawer-stack">' + sections.join('') + '</div>',
      footerHtml,
      onClose() { if (activeDrawer === drawer) activeDrawer = null; },
    });
    activeDrawer = drawer;
    drawer.drawer.querySelector('[data-drawer-inline-continue]')?.addEventListener('click', () => {
      closeActiveDrawer();
      if (!owns(state)) return;
      state.inlineContinue = {
        taskId: task.id,
        ...(task.runId ? { runId: task.runId } : {}),
        cid: task.cid,
        spaceId: task.spaceId,
        projectId: task.projectId ?? null,
        title,
      };
      renderStatus(state);
      byId('new-chat-input')?.focus();
    });
    drawer.drawer.querySelector('[data-drawer-open-origin]')?.addEventListener('click', () => {
      closeActiveDrawer();
      void openOriginalTask(state, task);
    });
  }

  function openBotDrawer(state, trigger) {
    if (!owns(state) || typeof root.uiDrawer !== 'function') return;
    closeActiveDrawer();
    const bot = state.bot;
    const statusPill = uiStatusPill({
      label: t(bot.enabled ? 'personal_bot.thread_status_online' : 'personal_bot.thread_status_disabled'),
      tone: bot.enabled ? 'success' : 'neutral',
    });
    const identityCard = uiCard({
      layout: 'row',
      className: 'personal-bot-drawer-card',
      bodyHtml: '<div class="personal-bot-drawer-identity">'
        + renderAvatarHtml(bot.icon, bot.color, { seed: bot.agent_id, size: 44 })
        + '<div class="personal-bot-drawer-identity-meta">'
        + '<div class="personal-bot-thread-task-head"><strong>' + escapeHtml(bot.name || bot.agent_id) + '</strong>' + statusPill + '</div>'
        + (bot.description ? '<p>' + escapeHtml(bot.description) + '</p>' : '')
        + '</div></div>',
    });
    const spaceCard = uiCard({
      layout: 'row',
      className: 'personal-bot-drawer-card',
      bodyHtml: '<h3>' + escapeHtml(t('personal_bot.thread_drawer_spaces_section')) + '</h3>'
        + '<div class="personal-bot-thread-detail-row">'
        + uiTag({ label: state.spaceId === null ? t('personal_bot.thread_default_space_action') : spaceName(state.spaceId) })
        + uiButton({ label: t('personal_bot.thread_welcome_pick_space'), icon: 'folder', role: 'secondary', size: 'sm',
          attrs: { 'data-drawer-pick-space': '' } })
        + '</div>',
    });
    const recentTasks = state.tasks.slice(0, 8);
    const tasksCard = uiCard({
      layout: 'row',
      className: 'personal-bot-drawer-card',
      bodyHtml: '<h3>' + escapeHtml(t('personal_bot.thread_drawer_tasks_section', { count: state.tasks.length })) + '</h3>'
        + (recentTasks.length
          ? '<ul class="personal-bot-drawer-task-list">' + recentTasks.map(task =>
            '<li>' + uiButton({
              label: task.title || t('personal_bot.root_task'),
              role: 'ghost',
              size: 'sm',
              className: 'personal-bot-drawer-task-btn',
              attrs: { 'data-drawer-task-id': task.id },
            }) + uiStatusPill(taskStatus(task)) + '</li>').join('') + '</ul>'
          : '<p>' + escapeHtml(t('chat.empty')) + '</p>'),
    });
    const footerHtml = uiButton({
      label: t('personal_bot.thread_welcome_auto'),
      role: 'secondary',
      size: 'sm',
      attrs: { 'data-drawer-open-auto': '' },
    }) + (root.assistantManagement?.openMenu ? uiButton({
      label: t('personal_bot.thread_drawer_open_settings'),
      role: 'secondary',
      size: 'sm',
      attrs: { 'data-drawer-open-manage': '' },
    }) : '');
    const drawer = root.uiDrawer({
      title: t('personal_bot.thread_drawer_bot_title'),
      closeLabel: t('common.close'),
      trigger,
      bodyHtml: '<div class="personal-bot-drawer-stack">' + identityCard + spaceCard + tasksCard + '</div>',
      footerHtml,
      onClose() { if (activeDrawer === drawer) activeDrawer = null; },
    });
    activeDrawer = drawer;
    drawer.drawer.querySelector('[data-drawer-pick-space]')?.addEventListener('click', () => {
      closeActiveDrawer();
      const btn = byId('personal-bot-thread-header')?.querySelector('[data-thread-change-space]');
      if (btn) root.openPersonalBotThreadWorkspacePicker?.(btn);
    });
    drawer.drawer.querySelector('[data-drawer-open-auto]')?.addEventListener('click', () => {
      closeActiveDrawer();
      document.querySelector('[data-bot-footer-nav="auto"]')?.click();
    });
    drawer.drawer.querySelector('[data-drawer-open-manage]')?.addEventListener('click', () => {
      closeActiveDrawer();
      const anchor = document.querySelector(`[data-assistant-shell-id="${bot.agent_id}"]`) || trigger;
      if (anchor) void root.assistantManagement?.openMenu?.(anchor, bot.agent_id);
    });
    drawer.drawer.querySelectorAll('[data-drawer-task-id]').forEach(btn => {
      btn.addEventListener('click', () => {
        const match = state.tasks.find(item => item.id === btn.dataset.drawerTaskId);
        if (match) openTaskDrawer(state, match, trigger);
      });
    });
  }

  function renderItem(item) {
    const { origin, message, timestamp } = item;
    const ownerSpace = origin.spaceScope === 'legacy-unscoped'
      ? t('personal_bot.thread_unknown_space') : spaceName(origin.spaceId);
    const meta = byId('personal-bot-thread-template').content.cloneNode(true);
    const row = meta.firstElementChild;
    const from = message?.from;
    row.dataset.threadMessage = origin.conversationId;
    if (origin.messageId) row.dataset.threadMessageId = origin.messageId;
    row.classList.add(from === 'user' ? 'user' : 'assistant');
    const actor = from === 'user' ? t('personal_bot.thread_you') : (typeof agents !== 'undefined' && agents.find(agent => agent.agent_id === from)?.name)
      || (from === origin.assistantId ? thread.bot.name : from) || thread.bot.name;
    row.querySelector('[data-thread-actor]').textContent = actor;
    row.querySelector('[data-thread-stamp]').innerHTML = uiTag({ label: ownerSpace });
    const date = timestamp && new Date(timestamp);
    if (date && Number.isFinite(date.getTime())) {
      const label = row.querySelector('time');
      label.dateTime = timestamp;
      label.textContent = date.toLocaleString(typeof getLang === 'function' ? getLang() : undefined);
    }
    const content = row.querySelector('.markdown-body');
    if (item.kind === 'unavailable') content.textContent = t('personal_bot.thread_source_unavailable');
    else {
      const body = typeof message?.text === 'string' ? message.text
        : typeof message?.content === 'string' ? message.content : '';
      content.innerHTML = body.trim()
        ? _renderMessageMarkdown(body)
        : '<p class="personal-bot-thread-tool-note">' + escapeHtml(t('personal_bot.thread_tool_turn_note')) + '</p>';
    }
    if (item.kind !== 'unavailable') {
      row.querySelector('[data-thread-actions]').innerHTML = uiButton({
        label: t('personal_bot.thread_open_origin'), role: 'ghost', size: 'sm',
        attrs: { 'data-thread-open-origin': '' },
      });
      row.querySelector('[data-thread-open-origin]').addEventListener('click', () => {
        setView('conversation', origin.conversationId, origin.messageId
          ? { historyTarget: { msgId: origin.messageId } } : {});
      });
    }
    return meta;
  }

  function taskStatus(task) {
    if (task.blockedBy === 'gate') return { label: t('personal_bot.status_blocked_gate'), tone: 'attention' };
    if (task.blockedBy === 'step') return { label: t('personal_bot.status_blocked_step'), tone: 'attention' };
    if (task.blockedBy === 'conflict') return { label: t('personal_bot.status_blocked_conflict'), tone: 'attention' };
    const key = 'personal_bot.status.' + task.presentedState;
    const label = t(key);
    if (task.presentedState === 'needs-verification') {
      return { label: t('personal_bot.status_needs_verification'), tone: 'attention' };
    }
    if (task.presentedState === 'waiting-collaborator') {
      return { label: t('personal_bot.status_waiting_collaborator'), tone: 'attention' };
    }
    return label === key ? { label: t('personal_bot.thread_unknown_status'), tone: 'neutral' }
      : { label, tone: personalBotStatusTone(task.presentedState) };
  }

  function taskWaiting(task) {
    const direct = task.waitingFor?.who === 'user' && task.waitingFor.taskId === task.id ? task.waitingFor : null;
    if (direct && (direct.entry === 'native-form' || direct.entry === 'review-gate' || direct.what === 'form')) return direct;
    const child = task.childWaitingFor?.who === 'user' ? task.childWaitingFor : null;
    return child || direct;
  }

  function renderOriginalTaskScope() {
    const slot = byId('personal-bot-origin-continuation');
    if (!slot) return;
    const view = originalTaskView;
    slot.hidden = !view;
    if (!view) { slot.replaceChildren(); return; }
    const descriptor = t('personal_bot.thread_continue_scope', {
      name: view.task.title || t('personal_bot.root_task'), space: spaceName(view.task.spaceId),
    });
    slot.innerHTML = uiTag({ label: descriptor }) + uiButton({
      label: t('personal_bot.thread_return_to_work'), role: 'ghost', size: 'sm',
      attrs: { 'data-thread-return': '' },
    });
  }

  async function openOriginalTask(state, task) {
    if (!owns(state)) return;
    const taskOwner = capture();
    const waiting = taskWaiting(task);
    if (waiting?.entry === 'review-gate' && waiting.gateId) {
      root.openRunCenterForTask?.(task.cid, { taskId: waiting.taskId, gateId: waiting.gateId });
      return;
    }
    const formTarget = (waiting?.entry === 'native-form' || waiting?.what === 'form') && waiting.messageId && waiting.formId;
    if (waiting || task.status === 'recoverable') {
      originalTaskView = { task, bot: state.bot, returnSpace: state.spaceId, taskOwner };
      renderOriginalTaskScope();
    }
    setView('conversation', task.cid, formTarget ? { historyTarget: { msgId: waiting.messageId } } : {});
    if (!formTarget) await root.openOriginalPersonalBotTask?.(task.cid, task.id, taskOwner.isAccountCurrent);
  }

  function canInlineContinue(task, waiting) {
    if (task.executionKind !== 'cogseed-native') return false;
    if (task.status !== 'waiting_user' && task.status !== 'recoverable') return false;
    if (waiting && (waiting.entry === 'native-form' || waiting.entry === 'review-gate' || waiting.what === 'form')) return false;
    return true;
  }

  function delegationPill(delegation) {
    const key = 'personal_bot.delegation.' + delegation.state;
    const label = t(key);
    const tone = delegation.state === 'delivered' ? 'success'
      : delegation.state === 'failed' ? 'critical'
      : delegation.state === 'cancelled' ? 'neutral' : 'attention';
    return uiStatusPill({ label: label === key ? delegation.state : label, tone });
  }

  function stepStatusLabel(status) {
    const mapped = status === 'done' ? 'completed' : status === 'blocked' ? 'waiting_user' : status;
    const key = 'personal_bot.status.' + mapped;
    const label = t(key);
    return label === key ? String(status || '') : label;
  }

  function renderTaskDetailsAccordion(state, task) {
    const steps = Array.isArray(task.steps) ? task.steps : [];
    const artifacts = Array.isArray(task.artifacts) ? task.artifacts : [];
    const delegation = task.delegation || null;
    const detailCount = steps.length + (delegation ? 1 : 0) + artifacts.length;
    if (!detailCount) return '';
    const sections = [];
    if (steps.length) {
      sections.push('<ul class="personal-bot-thread-step-list">' + steps.map(step => {
        const who = step.actorId ? actorLabel(step.actorId) : '';
        const hasDistinctTitle = step.title && step.title !== step.actorId && step.title !== who;
        const text = who && hasDistinctTitle ? `${who} · ${step.title}` : (who || step.title);
        return '<li><span class="personal-bot-thread-step-title">' + escapeHtml(text) + '</span>'
          + uiTag({ label: stepStatusLabel(step.status) }) + '</li>';
      }).join('') + '</ul>');
    }
    if (delegation) {
      sections.push('<div class="personal-bot-thread-detail-row">'
        + uiTag({ label: t('personal_bot.thread_delegation_tag', { peer: delegation.peerId }) })
        + delegationPill(delegation)
        + '<span class="personal-bot-thread-detail-meta">' + escapeHtml(delegation.protocolTaskId) + '</span>'
        + '</div>');
    }
    if (artifacts.length) {
      sections.push('<div class="personal-bot-thread-detail-row">'
        + artifacts.map(name => uiTag({ label: name })).join('')
        + '</div>');
    }
    return uiAccordion({
      className: 'personal-bot-thread-task-details',
      defaultOpen: state.memory.expandedTasks.has(task.id) ? [0] : [],
      items: [{
        title: t('personal_bot.thread_steps_summary', { count: detailCount }),
        bodyHtml: sections.join(''),
      }],
    });
  }

  function renderTask(state, task) {
    const card = document.createElement('article');
    card.className = 'personal-bot-thread-task';
    card.dataset.threadTaskId = task.id;
    if (task.runId) card.dataset.threadRunId = task.runId;
    const status = uiStatusPill(taskStatus(task));
    const title = task.title || t('personal_bot.root_task');
    const waiting = taskWaiting(task);
    const wait = waiting
      ? t(waiting.what === 'form' ? 'personal_bot.waiting_form'
        : waiting.what === 'approval' ? 'personal_bot.status_blocked_gate' : 'personal_bot.waiting_reply') : '';
    const delivery = task.executionKind !== 'group-chat'
      && task.resultDeliveryState === 'unknown' && ['completed', 'failed'].includes(task.status)
      ? t('personal_bot.delivery_unknown') : '';
    const tags = [uiTag({ label: spaceName(task.spaceId) })];
    for (const collab of Array.isArray(task.collaborators) ? task.collaborators : []) {
      tags.push(uiTag({ label: actorLabel(collab.agentId) }));
    }
    if (task.delegation) {
      tags.push(uiTag({ label: t('personal_bot.thread_delegation_tag', { peer: task.delegation.peerId }) }));
      tags.push(delegationPill(task.delegation));
    }
    if (Array.isArray(task.artifacts) && task.artifacts.length) {
      tags.push(uiTag({ label: t('personal_bot.thread_artifacts_count', { count: task.artifacts.length }) }));
    }
    const inlineOk = canInlineContinue(task, waiting);
    const actionsHtml = '<div class="personal-bot-thread-task-actions">'
      + (inlineOk ? uiButton({
        label: t('personal_bot.thread_inline_continue'), role: 'primary', size: 'sm',
        attrs: { 'data-thread-inline-continue': '' },
      }) : '')
      + uiButton({
        label: t('personal_bot.thread_task_detail_btn'),
        role: 'ghost', size: 'sm', attrs: { 'data-thread-task-detail': '' },
      })
      + uiButton({
        label: t(wait || task.status === 'recoverable' ? 'personal_bot.thread_open_continuation' : 'personal_bot.evidence'),
        role: 'secondary', size: 'sm', attrs: { 'data-thread-open-task': '' },
      })
      + '</div>';
    const detailsHtml = renderTaskDetailsAccordion(state, task);
    const body = '<div class="personal-bot-thread-task-tags">' + tags.join('') + '</div>'
      + (wait ? '<p>' + escapeHtml(wait) + '</p>' : '')
      + (delivery ? '<p>' + escapeHtml(delivery) + '</p>' : '')
      + detailsHtml + actionsHtml;
    if (task.routineRun && task.status === 'completed' && task.resultDeliveryState === 'delivered') {
      const key = JSON.stringify([task.routineRun.routineId, task.routineRun.runKey]);
      card.innerHTML = uiAccordion({
        defaultOpen: state.memory.routines.has(key) ? [0] : [],
        items: [{ title, meta: taskStatus(task).label, bodyHtml: body }],
      });
      const details = card.querySelector('details');
      details?.addEventListener('toggle', () => {
        if (details.open) state.memory.routines.add(key);
        else state.memory.routines.delete(key);
      });
    } else {
      card.innerHTML = uiCard({ layout: 'row', bodyHtml: '<div class="personal-bot-thread-task-head"><strong>'
        + escapeHtml(title) + '</strong>' + status + '</div>' + body,
      });
    }
    const stepDetails = card.querySelector('.personal-bot-thread-task-details details');
    stepDetails?.addEventListener('toggle', () => {
      if (stepDetails.open) state.memory.expandedTasks.add(task.id);
      else state.memory.expandedTasks.delete(task.id);
    });
    card.querySelector('[data-thread-inline-continue]')?.addEventListener('click', () => {
      if (!owns(state)) return;
      state.inlineContinue = {
        taskId: task.id,
        ...(task.runId ? { runId: task.runId } : {}),
        cid: task.cid,
        spaceId: task.spaceId,
        projectId: task.projectId ?? null,
        title,
      };
      renderStatus(state);
      byId('new-chat-input')?.focus();
    });
    card.querySelector('[data-thread-task-detail]')?.addEventListener('click', event => {
      openTaskDrawer(state, task, event.currentTarget);
    });
    card.querySelector('[data-thread-open-task]')?.addEventListener('click', () => {
      void openOriginalTask(state, task);
    });
    return card;
  }

  function threadFilter(state) {
    return state.memory.filter === all ? { kind: all } : { kind: current, spaceId: state.spaceId };
  }

  async function loadTasks(state, { replace = false } = {}) {
    if (!owns(state)) return;
    const request = ++state.taskRequest;
    if (replace) state.tasks = [];
    try {
      const result = await root.cogseed.invoke('personal_bot.thread_tasks', {
        assistantId: state.bot.agent_id, filter: threadFilter(state), limit: pageSize,
      });
      if (!owns(state) || request !== state.taskRequest) return;
      if (!Array.isArray(result?.items)) throw new Error('thread task projection unavailable');
      const rows = new Map();
      const childWaits = new Map();
      for (const task of result.items) {
        if (!task.id || !task.cid) continue;
        if (task.parentTaskId) {
          if (task.waitingFor?.who === 'user' && task.waitingFor.taskId === task.id) {
            const existing = childWaits.get(task.parentTaskId);
            if (!existing || Date.parse(task.updatedAt) > Date.parse(existing.updatedAt)) {
              childWaits.set(task.parentTaskId, { cid: task.cid, runId: task.runId, updatedAt: task.updatedAt, waitingFor: task.waitingFor });
            }
          }
          continue;
        }
        const key = task.routineRun ? JSON.stringify([task.routineRun.routineId, task.routineRun.runKey]) : task.id;
        const existing = rows.get(key);
        if (!existing || Date.parse(task.updatedAt) > Date.parse(existing.updatedAt)) rows.set(key, task);
      }
      state.tasks = Array.from(rows.values()).map(task => {
        const child = childWaits.get(task.id);
        return child && child.cid === task.cid && (!task.runId || !child.runId || child.runId === task.runId)
          ? { ...task, childWaitingFor: child.waitingFor } : task;
      });
      state.taskError = false;
    } catch {
      if (!owns(state) || request !== state.taskRequest) return;
      state.tasks = [];
      state.taskError = true;
    }
    renderHistory(state, true);
    renderFilters(state);
  }

  function startTaskWatch() {
    if (taskWatch || document.hidden || !onThread() || !root.cogseed?.stream) return;
    const watch = root.cogseed.stream('cogseed.dashboard.watch', {}, event => {
      if (event?.type !== 'change' || taskRefresh || !onThread()) return;
      taskRefresh = root.setTimeout(() => {
        taskRefresh = null;
        if (onThread()) void loadTasks(thread);
      }, 400);
    });
    taskWatch = watch;
    const release = () => { if (taskWatch === watch) taskWatch = null; };
    watch.promise.then(release, release);
  }

  function stopTaskWatch() {
    taskWatch?.cancel?.();
    taskWatch = null;
    if (taskRefresh) root.clearTimeout(taskRefresh);
    taskRefresh = null;
  }

  function renderWelcomeCard(state) {
    if (state.memory.filter === current) {
      return uiEmptyState({
        kind: 'actionable',
        title: t('personal_bot.thread_empty_space_title'),
        action: { label: t('personal_bot.thread_show_all_spaces'), attrs: { 'data-thread-show-all': '' } },
      });
    }
    const bot = state.bot;
    const statusPill = uiStatusPill({
      label: t(bot.enabled ? 'personal_bot.thread_status_online' : 'personal_bot.thread_status_disabled'),
      tone: bot.enabled ? 'success' : 'neutral',
    });
    return uiCard({
      layout: 'row',
      className: 'personal-bot-welcome-card',
      bodyHtml: '<div class="personal-bot-welcome-head">'
        + renderAvatarHtml(bot.icon, bot.color, { seed: bot.agent_id, size: 48 })
        + '<div class="personal-bot-welcome-copy">'
        + '<div class="personal-bot-thread-task-head"><strong>' + escapeHtml(bot.name || bot.agent_id) + '</strong>' + statusPill + '</div>'
        + (bot.description ? '<p class="personal-bot-welcome-desc">' + escapeHtml(bot.description) + '</p>' : '')
        + '</div></div>'
        + '<p class="personal-bot-welcome-hint">' + escapeHtml(t('personal_bot.thread_welcome_hint')) + '</p>'
        + '<div class="personal-bot-welcome-actions">'
        + uiButton({ label: t('personal_bot.thread_welcome_pick_space'), icon: 'folder', role: 'secondary', size: 'sm',
          attrs: { 'data-thread-welcome-space': '' } })
        + uiButton({ label: t('personal_bot.thread_welcome_auto'), role: 'ghost', size: 'sm',
          attrs: { 'data-thread-welcome-auto': '' } })
        + '</div>',
    });
  }

  function renderHistory(state, keepPosition = false) {
    const viewport = scroll();
    if (!viewport) return;
    const focusPager = document.activeElement?.hasAttribute('data-thread-load-older');
    const focusedRow = document.activeElement?.closest?.('[data-thread-task-id], [data-thread-message]');
    const focusIdentity = focusedRow && [focusedRow.dataset.threadTaskId, focusedRow.dataset.threadMessage, focusedRow.dataset.threadMessageId];
    const focusAction = focusedRow && document.activeElement?.matches('summary') ? 'summary'
      : focusedRow && document.activeElement?.matches('[data-thread-inline-continue]') ? '[data-thread-inline-continue]'
      : focusedRow && document.activeElement?.matches('[data-thread-task-detail]') ? '[data-thread-task-detail]'
      : focusedRow && document.activeElement?.matches('[data-thread-open-task]') ? '[data-thread-open-task]'
      : focusedRow && document.activeElement?.matches('[data-thread-open-origin]') ? '[data-thread-open-origin]' : '';
    const oldDistance = viewport.scrollHeight - viewport.scrollTop;
    const pager = byId('personal-bot-thread-pager');
    const log = byId('personal-bot-thread-log');
    const status = byId('personal-bot-thread-status');
    pager.innerHTML = state.cursor ? uiButton({
      label: t('common.load_more'), role: 'secondary', size: 'sm', disabled: state.loading,
      attrs: { 'data-thread-load-older': '' },
    }) : '';
    status.innerHTML = state.error ? uiEmptyState({
      kind: 'actionable', title: t('personal_bot.thread_history_error'),
      action: { label: t('personal_bot.refresh'), attrs: { 'data-thread-refresh': '' } },
    }) : state.loading && !state.loaded ? uiSkeleton({ ariaLabel: t('chat.loading') })
      : state.taskError ? uiEmptyState({
        kind: 'actionable', title: t('personal_bot.thread_task_error'),
        action: { label: t('personal_bot.refresh'), attrs: { 'data-thread-refresh': '' } },
      }) : state.loaded && !state.items.length && !state.tasks.length ? renderWelcomeCard(state) : '';
    const history = state.items.map(item => ({ at: Date.parse(item.timestamp) || 0, node: renderItem(item) }));
    if (!state.error) {
      for (const task of state.tasks) history.push({ at: Date.parse(task.updatedAt) || 0, node: renderTask(state, task) });
    }
    log.replaceChildren(...history.sort((left, right) => right.at - left.at).reverse().map(row => row.node));
    if (state.loaded) {
      const distance = keepPosition ? oldDistance : state.memory.positions.get(filterKey(state));
      viewport.scrollTop = distance === undefined ? viewport.scrollHeight : viewport.scrollHeight - distance;
    }
    if (focusIdentity && focusAction) {
      const replacement = Array.from(log.children).find(row =>
        row.dataset.threadTaskId === focusIdentity[0]
        && row.dataset.threadMessage === focusIdentity[1]
        && row.dataset.threadMessageId === focusIdentity[2]);
      (replacement?.querySelector(focusAction) || viewport).focus();
    }
    if (state.loading && focusPager) {
      viewport.dataset.restorePagerFocus = 'true';
      viewport.focus();
    } else if (!state.loading && (focusPager || viewport.dataset.restorePagerFocus === 'true')) {
      delete viewport.dataset.restorePagerFocus;
      if (document.activeElement === viewport || focusPager) {
        (pager.querySelector('button:not(:disabled)') || status.querySelector('button') || viewport).focus();
      }
    }
  }

  function renderStatus(state) {
    const note = byId('personal-bot-thread-composer-status');
    if (!note) return;
    const run = activeRuns.get(scopeKey(state));
    const cont = state.inlineContinue;
    const contHtml = cont ? '<div class="personal-bot-thread-inline-continue">'
      + uiTag({ label: t('personal_bot.thread_inline_continue_hint', { space: spaceName(cont.spaceId), name: cont.title }) })
      + uiButton({
        label: t('personal_bot.thread_return_to_work'), role: 'ghost', size: 'sm',
        attrs: { 'data-thread-cancel-inline-continue': '' },
      }) + '</div>' : '';
    const stateHtml = !state.bot.enabled ? uiEmptyState({ title: t('personal_bot.focus_unavailable') })
      : !cont && state.spaceState === 'error' ? uiEmptyState({ title: t('personal_bot.thread_space_denied') })
        : run ? uiButton({
          label: t('personal_bot.thread_stop'), role: 'secondary', size: 'sm', icon: 'square',
          attrs: { 'data-thread-stop': '' },
        }) : '';
    note.innerHTML = contHtml + stateHtml;
    updateControls();
  }

  async function load(state, { older = false, reload = false } = {}) {
    if (!owns(state) || older && (!state.cursor || state.loading)) return;
    const request = ++state.request;
    const filter = threadFilter(state);
    const cursor = older ? state.cursor : undefined;
    if (!older && !reload) {
      state.items = [];
      state.cursor = null;
      state.loaded = false;
    }
    state.loading = true;
    state.error = false;
    renderHistory(state, older || reload);
    try {
      const page = await root.cogseed.invoke('personal_bot.thread_page', {
        assistantId: state.bot.agent_id, filter, limit: pageSize, ...(cursor ? { cursor } : {}),
      });
      if (!owns(state) || request !== state.request) return;
      if (!Array.isArray(page?.items) || page.nextCursor !== null && typeof page.nextCursor !== 'string') throw new Error('thread page unavailable');
      const items = older ? state.items : [];
      const rows = new Map(items.map(item => [item.key, item]));
      for (const row of page.items) {
        if (row.origin?.assistantId !== state.bot.agent_id || !row.key) continue;
        rows.set(row.key, row);
      }
      state.items = Array.from(rows.values());
      state.cursor = page.nextCursor;
      state.loaded = true;
      if (filter.kind === current && state.spaceId === filter.spaceId) state.spaceState = 'ready';
    } catch {
      if (!owns(state) || request !== state.request) return;
      // A rejected cursor can mean source access changed. Withdraw the
      // existing snapshot and let the user refresh from the first page.
      state.items = [];
      state.cursor = null;
      state.loaded = false;
      state.error = true;
      if (!older && filter.kind === current && state.spaceId === filter.spaceId) state.spaceState = 'error';
    }
    state.loading = false;
    renderHistory(state, older || reload);
    renderFilters(state);
    renderStatus(state);
  }

  async function checkNextSpace(state) {
    if (state.memory.filter === current) return load(state);
    const spaceId = state.spaceId;
    const revision = ++state.scopeRevision;
    try {
      const result = await root.cogseed.invoke('personal_bot.thread_page', {
        assistantId: state.bot.agent_id, filter: { kind: current, spaceId }, limit: 1,
      });
      if (!owns(state) || revision !== state.scopeRevision) return;
      state.spaceState = Array.isArray(result?.items) ? 'ready' : 'error';
    } catch {
      if (!owns(state) || revision !== state.scopeRevision) return;
      state.spaceState = 'error';
    }
    renderStatus(state);
  }

  function leave() {
    closeActiveDrawer();
    root.closePersonalBotThreadSearch?.();
    if (thread) savePosition(thread);
    stopTaskWatch();
    thread = null;
    byId('panel-new-chat')?.classList.remove('is-personal-bot-thread');
    if (host()) host().hidden = true;
    if (byId('personal-bot-thread-header')) byId('personal-bot-thread-header').hidden = true;
    byId('personal-bot-thread-log')?.replaceChildren();
    byId('personal-bot-thread-composer-status')?.replaceChildren();
    const btn = byId('new-chat-send-btn');
    if (btn) btn.disabled = false;
    renderSidebar();
  }

  function open(bot, initialSpace) {
    if (!bot || !bot.agent_id) return false;
    if (observedAccount !== null && observedAccount !== accountId()) accountChanged();
    observedAccount = accountId();
    try { localStorage.setItem('last_personal_bot_id', bot.agent_id); } catch (_) {}
    if (onThread() && thread.bot.agent_id === bot.agent_id && currentView === 'new-chat') {
      renderSidebar();
      return true;
    }
    closeActiveDrawer();
    root.closePersonalBotThreadSearch?.();
    if (thread) savePosition(thread);
    const memory = preferences.get(bot.agent_id) || {
      spaceId: initialSpace, filter: all, positions: new Map(), routines: new Set(), expandedTasks: new Set(),
    };
    if (!memory.expandedTasks) memory.expandedTasks = new Set();
    preferences.set(bot.agent_id, memory);
    const state = { bot: { ...bot, enabled: bot.enabled !== false }, userId: accountId(), epoch: accountEpoch,
      memory, spaceId: memory.spaceId, request: 0, scopeRevision: 0, items: [], cursor: null,
      tasks: [], taskRequest: 0, taskError: false, inlineContinue: null, spaceState: 'loading', loading: false, loaded: false, error: false };
    thread = state;
    root.switchNewTaskDraftContext?.(bot.agent_id, state.spaceId, {
      agent_id: bot.agent_id, name: bot.name, userId: state.userId,
    });
    byId('panel-new-chat')?.classList.add('is-personal-bot-thread');
    host().hidden = false;
    byId('personal-bot-thread-header').hidden = false;
    renderHeader(state);
    renderFilters(state);
    renderSidebar();
    renderStatus(state);
    setView('new-chat', null, { preserveTaskContext: true, personalBotThread: true });
    void load(state);
    void loadTasks(state);
    startTaskWatch();
    if (memory.filter === all) void checkNextSpace(state);
    void _loadSpaces().then(() => {
      if (!owns(state)) return;
      renderHeader(state);
      if (state.loaded) renderHistory(state, true);
    });
    return true;
  }

  async function selectSpace(spaceId) {
    if (!onThread()) return false;
    const state = thread;
    if (spaceId === state.spaceId) return true;
    if (typeof _chatAttachList === 'function' && _chatAttachList(DRAFT_CID).length) {
      const choice = await uiChoice({
        title: t('personal_bot.thread_attachment_space_title'),
        message: t('personal_bot.thread_attachment_space_text'),
        choices: [{ id: 'switch', label: t('personal_bot.thread_attachment_space_switch') }],
      });
      if (!owns(state) || choice !== 'switch') return false;
    }
    root.closePersonalBotThreadSearch?.();
    savePosition(state);
    state.spaceId = state.memory.spaceId = spaceId;
    state.scopeRevision++;
    state.spaceState = 'loading';
    root.switchNewTaskDraftContext?.(state.bot.agent_id, spaceId, {
      agent_id: state.bot.agent_id, name: state.bot.name, userId: state.userId,
    });
    renderHeader(state);
    renderFilters(state);
    renderStatus(state);
    if (state.memory.filter === current) void loadTasks(state, { replace: true });
    await checkNextSpace(state);
    return true;
  }

  function capture() {
    if (!onThread()) return null;
    const state = thread;
    const key = ownershipKey(state);
    const spaceId = state.spaceId;
    return { assistantId: state.bot.agent_id, spaceId, key, epoch: state.epoch, userId: state.userId,
      isCurrent: () => owns(state) && state.spaceId === spaceId,
      isAccountCurrent: () => state.epoch === accountEpoch && state.userId === accountId(),
      canSubmit: state.bot.enabled && (state.spaceState === 'ready' || !!state.inlineContinue),
    };
  }

  function inlineContinuation() {
    if (!onThread() || !thread.inlineContinue) return null;
    return { ...thread.inlineContinue };
  }

  function clearInlineContinuation(owner) {
    if (!onThread() || (owner && !owner.isCurrent())) return;
    if (!thread.inlineContinue) return;
    thread.inlineContinue = null;
    renderStatus(thread);
  }

  function searchScope() {
    const owner = capture();
    if (!owner) return null;
    const state = thread;
    const filter = state.memory.filter;
    return {
      assistantId: owner.assistantId,
      ...(filter === current ? { spaceId: owner.spaceId } : {}),
      isCurrent: () => owner.isCurrent() && state.memory.filter === filter,
      spaceName,
    };
  }

  async function draftFor(owner) {
    if (!owner?.isAccountCurrent()) throw new Error(t('personal_bot.thread_space_denied'));
    if (!drafts.has(owner.key)) {
      const result = root.cogseed.invoke('personal_bot.thread_draft_create', {
        assistantId: owner.assistantId, spaceId: owner.spaceId,
      }).then(draft => {
        if (!owner.isAccountCurrent() || !draft?.draftCid || !draft.bindingToken) throw new Error(t('chat.attach_upload_generic_fail'));
        return { draftCid: draft.draftCid, bindingToken: draft.bindingToken };
      });
      drafts.set(owner.key, result);
      result.catch(() => {
        if (drafts.get(owner.key) === result) drafts.delete(owner.key);
      });
    }
    return drafts.get(owner.key);
  }

  function setRun(owner, cid) {
    if (!owner?.isAccountCurrent()) return;
    const key = JSON.stringify([owner.assistantId, owner.spaceId]);
    if (cid) activeRuns.set(key, cid);
    else activeRuns.delete(key);
    if (onThread()) renderStatus(thread);
  }

  function setSubmitting(owner, value) {
    if (!owner?.isCurrent()) return;
    thread.submitting = value;
    updateControls();
  }

  function refresh(owner) {
    if (owner?.isCurrent()) {
      void load(thread, { reload: true });
      void loadTasks(thread);
    }
  }

  document.addEventListener('click', event => {
    if (event.target.closest?.('[data-thread-return]') && originalTaskView) {
      const { bot, returnSpace, taskOwner } = originalTaskView;
      if (taskOwner.isAccountCurrent()) root.openPersonalBotMainThread?.(bot, returnSpace);
      return;
    }
    if (!onThread()) return;
    const state = thread;
    const filter = event.target.closest?.('[data-thread-filter]')?.dataset.threadFilter;
    if (filter && filter !== state.memory.filter) {
      root.closePersonalBotThreadSearch?.();
      savePosition(state);
      state.memory.filter = filter;
      renderFilters(state);
      void loadTasks(state, { replace: true });
      void load(state);
      if (filter === all && state.spaceState === 'loading') void checkNextSpace(state);
    }
    if (event.target.closest?.('[data-thread-load-older]')) void load(state, { older: true });
    if (event.target.closest?.('[data-thread-refresh]')) {
      void load(state);
      void loadTasks(state);
    }
    if (event.target.closest?.('[data-thread-show-all]')) {
      if (state.memory.filter !== all) {
        root.closePersonalBotThreadSearch?.();
        savePosition(state);
        state.memory.filter = all;
        renderFilters(state);
        void loadTasks(state, { replace: true });
        void load(state);
        if (state.spaceState === 'loading') void checkNextSpace(state);
      }
      return;
    }
    const drawerBtn = event.target.closest?.('[data-thread-open-drawer]');
    if (drawerBtn) {
      openBotDrawer(state, drawerBtn);
      return;
    }
    const welcomeSpace = event.target.closest?.('[data-thread-welcome-space]');
    if (welcomeSpace) {
      const headerBtn = byId('personal-bot-thread-header')?.querySelector('[data-thread-change-space]') || welcomeSpace;
      root.openPersonalBotThreadWorkspacePicker?.(headerBtn);
      return;
    }
    if (event.target.closest?.('[data-thread-welcome-auto]')) {
      document.querySelector('[data-bot-footer-nav="auto"]')?.click();
      return;
    }
    const spaceButton = event.target.closest?.('[data-thread-change-space]');
    if (spaceButton) root.openPersonalBotThreadWorkspacePicker?.(spaceButton);
    if (event.target.closest?.('[data-thread-cancel-inline-continue]')) {
      state.inlineContinue = null;
      renderStatus(state);
    }
    if (event.target.closest?.('[data-thread-stop]')) void abortConvStream(activeRuns.get(scopeKey(state)));
  });

  root.addEventListener('cogseed:view-changed', event => {
    if (originalTaskView && (event.detail?.view !== 'conversation' || event.detail.cid !== originalTaskView.task.cid)) {
      originalTaskView = null;
      renderOriginalTaskScope();
    }
    if (!thread || event.detail?.personalBotThread) return;
    if (event.detail?.view === 'new-chat' && !event.detail?.preserveTaskContext) {
      root.switchNewTaskDraftContext?.(null, null);
    }
    leave();
  });
  root.addEventListener('i18n-change', () => {
    renderOriginalTaskScope();
    if (!onThread()) return;
    renderHeader(thread);
    renderFilters(thread);
    renderSidebar({ rebuild: true });
    renderHistory(thread, true);
    renderStatus(thread);
  });
  function accountChanged() {
    if (!thread && !originalTaskView && !preferences.size && !activeRuns.size && !drafts.size) return;
    ++accountEpoch;
    preferences.clear();
    activeRuns.clear();
    drafts.clear();
    originalTaskView = null;
    renderOriginalTaskScope();
    observedAccount = accountId();
    root.invalidatePersonalBotThreadDrafts?.();
    if (thread) leave();
  }
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stopTaskWatch();
    else if (onThread()) {
      startTaskWatch();
      void loadTasks(thread);
    }
  });
  root.cogseed?.onPushEvent?.('hub-account:state-changed', event => {
    if (event?.reason === 'signed_out' || event?.reason === 'account_deleted') accountChanged();
  });
  root.cogseed?.onPushEvent?.('hub-account:login-result', event => {
    if (event?.result === 'success') accountChanged();
  });

  root.personalBotThread = {
    open, active: onThread, capture, searchScope, selectSpace, draftFor, setRun, setSubmitting, refresh,
    inlineContinuation, clearInlineContinuation, renderSidebar,
  };
})(window);
