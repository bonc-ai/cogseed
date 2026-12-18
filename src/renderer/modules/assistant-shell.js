// COG-PV-033: entrance composition only. Existing modules, names, routes,
// personal-Bot selection and automation records remain their source of truth.
(function initAssistantShell(root) {
  'use strict';

  let renderedKey = '';
  let automationOwner = '';
  let automationSnapshot = null;
  let taskReturnTarget = null;
  let taskReturnThread = null;
  const currentViewName = () => typeof currentView === 'undefined' ? '' : currentView;
  const context = () => {
    const value = root.getPersonalBotShellContext?.() || { bots: [], selected: null, state: 'loading' };
    const legacy = root.getDefaultAssistantContext?.();
    return legacy ? { ...value, bots: [legacy.bot, ...value.bots], selected: value.selected || (legacy.active ? legacy.bot : null) } : value;
  };
  const escapeText = value => String(value || '').replace(/[&<>"']/g,
    char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);

  function show(view) {
    if (typeof _setViewFromSidebar === 'function') _setViewFromSidebar(view);
    else root.setView?.(view);
  }

  function automationAssistant() {
    const value = context();
    if (value.state !== 'ready') return { unavailable: value.state };
    const bot = value.selected;
    return bot ? { agent_id: bot.agent_id, name: bot.name || bot.agent_id, ...(bot.is_default ? { is_default: true } : {}) } : null;
  }

  function renderAutomationNavigation(tasks, state) {
    automationSnapshot = { owner: context().selected?.agent_id || '', tasks, state };
    const host = document.getElementById('assistant-shell-automation');
    if (!host || currentViewName() !== 'auto') return;
    const rows = Array.isArray(tasks) ? tasks : [];
    host.innerHTML = state === 'loading' || state === 'error'
      ? uiEmptyState({ title: t(state === 'loading' ? 'auto.loading' : 'auto.load_failed_title') })
      : '<p class="assistant-shell-count">' + escapeText(t('auto.task_count', { n: rows.length })) + '</p>'
        + rows.map(task => uiButton({ label: task.title || task.content || t('auto.title'),
          role: 'ghost', size: 'sm', className: 'sidebar-btn',
          attrs: { 'data-assistant-shell-task': task.id },
        })).join('');
  }

  function syncAccountChipSlot(singleSidebar) {
    const chip = document.getElementById('hub-account-chip-root');
    if (!chip) return;
    const target = singleSidebar
      ? document.getElementById('sidebar-account-slot')
      : document.querySelector('#app-rail .app-rail-footer');
    if (target && chip.parentElement !== target) target.appendChild(chip);
  }

  function renderFooter(view) {
    const footer = document.getElementById('bot-shell-footer');
    if (!footer) return;
    const isAuto = view === 'auto';
    footer.innerHTML = uiButton({
      label: t('sidebar.auto'),
      icon: 'clock',
      role: 'ghost',
      size: 'sm',
      className: 'bot-shell-footer-btn' + (isAuto ? ' is-active' : ''),
      attrs: { 'data-bot-footer-nav': 'auto', 'aria-current': isAuto ? 'page' : null },
    });
  }

  function returnFromAutomation() {
    const owner = context().selected?.agent_id || '';
    if (taskReturnThread && owner) {
      const bot = context().bots.find(item => item.agent_id === owner && !item.is_default);
      if (bot && root.openPersonalBotMainThread?.(bot,
        owner === taskReturnThread ? root.getNewChatSpaceId?.() || null : null)) return;
    }
    const selectedBot = context().bots.find(item => item.agent_id === owner && !item.is_default);
    if (selectedBot && root.openPersonalBotMainThread?.(selectedBot, null)) return;
    if (taskReturnTarget?.view === 'conversation' && taskReturnTarget.owner === owner && taskReturnTarget.cid) {
      root.setView?.('conversation', taskReturnTarget.cid);
    } else {
      const recipient = typeof getChatRecipient === 'function' ? getChatRecipient('new-chat') : null;
      const draftOwner = recipient?.kind === 'agent' ? recipient.id : '';
      if (draftOwner === owner || (taskReturnTarget?.view === 'new-chat' && taskReturnTarget.owner === owner)) {
        root.setView?.('new-chat', null, { preserveTaskContext: true });
      } else root.prepareTaskConversation?.(owner || null, root.getNewChatSpaceId?.() || null);
    }
  }

  function syncAssistantShell() {
    if (!document.body) return;
    document.body.classList.add('assistant-shell-enabled');
    // Keep the historical buttons and badge ids mounted for deep links,
    // subscriptions and existing state.js listeners; only change exposure.
    document.querySelectorAll('#app-rail-items .app-rail-item').forEach(item => {
      item.hidden = item.querySelector('[data-rail-module]')?.dataset.railModule !== 'task';
    });
    const value = context();
    const view = currentViewName();
    const isAuto = view === 'auto';
    const isTaskModule = ['new-chat', 'conversation', 'auto', 'personal-bots'].includes(view);
    document.body.classList.toggle('bot-shell-single-sidebar', isTaskModule);
    const brand = document.getElementById('bot-shell-brand');
    if (brand) brand.hidden = !isTaskModule;
    syncAccountChipSlot(isTaskModule);
    document.body.dataset.assistantShellCatalogue = String(view === 'personal-bots');
    const key = JSON.stringify([value.state, value.selected?.agent_id, view, root.personalBotThread?.active(),
      value.bots.map(bot => [bot.agent_id, bot.name, bot.description || '', bot.icon, bot.color, bot.enabled !== false])]);
    const tasks = document.getElementById('assistant-shell-task-content');
    const automation = document.getElementById('assistant-shell-automation');
    if (tasks) tasks.hidden = false;
    if (automation) automation.hidden = true;
    const host = document.getElementById('assistant-shell-context');
    if (host) {
      host.hidden = true;
      host.innerHTML = '';
    }
    if (key !== renderedKey) {
      renderedKey = key;
      const rail = document.getElementById('assistant-shell-shortcuts');
      if (rail) rail.innerHTML = '';
      renderFooter(view);
      root.personalBotThread?.renderSidebar?.();
      root.hydrateUiIcons?.(document.querySelector('.sidebar-module[data-sidebar-for="task"]'));
    }
    const owner = value.state + ':' + (value.selected?.agent_id || '');
    if (automationOwner !== owner) {
      automationOwner = owner;
      if (isAuto && typeof root.loadAutoList === 'function') void root.loadAutoList(true);
    }
  }

  function railManagementTarget(target) {
    const button = target?.closest?.('[data-assistant-shell-id]');
    if (!button || button.dataset.assistantShellId === 'commander') return null;
    return button;
  }
  // Delegated from the single task sidebar container: keeps right-click and
  // Shift+F10 management menus working on the unified BOT roster without
  // duplicating BOT entries in a second rail column.
  function bindRailManagement() {
    const sidebarHost = document.querySelector('.sidebar-module[data-sidebar-for="task"]');
    if (!sidebarHost || sidebarHost.dataset.railManagementBound === '1') return;
    sidebarHost.dataset.railManagementBound = '1';
    sidebarHost.addEventListener('contextmenu', event => {
      const button = railManagementTarget(event.target);
      if (!button) return;
      event.preventDefault();
      void root.assistantManagement?.openMenu?.(button, button.dataset.assistantShellId);
    });
    sidebarHost.addEventListener('keydown', event => {
      if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
      const button = railManagementTarget(event.target);
      if (!button) return;
      event.preventDefault();
      void root.assistantManagement?.openMenu?.(button, button.dataset.assistantShellId);
    });
  }
  bindRailManagement();
  document.addEventListener('click', event => {
    const automation = event.target?.closest?.('[data-assistant-shell-task]');
    if (automation) {
      const row = Array.from(document.querySelectorAll('#auto-list .auto-row'))
        .find(item => item.dataset.taskId === automation.dataset.assistantShellTask);
      row?.scrollIntoView({ block: 'nearest' });
      row?.querySelector('[data-act="more"]')?.focus();
      return;
    }
    const footerNav = event.target?.closest?.('[data-bot-footer-nav]');
    if (footerNav) {
      const dest = footerNav.dataset.botFooterNav;
      if (dest === 'auto') {
        if (currentViewName() === 'auto') {
          returnFromAutomation();
        } else {
          taskReturnThread = root.personalBotThread?.capture()?.assistantId || null;
          taskReturnTarget = { view: currentViewName(),
            cid: typeof currentCid === 'undefined' ? null : currentCid,
            owner: context().selected?.agent_id || '' };
          show('auto');
        }
      } else if (dest) {
        show(dest);
      }
      return;
    }
    const button = event.target?.closest?.('[data-assistant-shell-id]');
    if (button) {
      const id = button.dataset.assistantShellId;
      if (!context().bots.some(bot => bot.agent_id === id)) return;
      if (currentViewName() === 'auto' && context().selected?.agent_id === id) {
        returnFromAutomation();
        return;
      }
      void Promise.resolve(root.navigatePersonalBot?.(id)).then(() => {
        if (context().selected?.agent_id === id) root.setTaskSidebarOpen?.(true);
      });
      return;
    }
    if (event.target?.closest?.('[data-assistant-shell-directory]')) root.openPersonalAssistantCreator?.();
  });
  document.addEventListener('ui-tabs-change', event => {
    if (event.target?.id !== 'assistant-shell-views') return;
    if (event.detail?.value === 'auto') {
      taskReturnThread = root.personalBotThread?.capture()?.assistantId || null;
      taskReturnTarget = { view: currentViewName(),
        cid: typeof currentCid === 'undefined' ? null : currentCid,
        owner: context().selected?.agent_id || '' };
      show('auto');
    } else if (event.detail?.value === 'task') {
      returnFromAutomation();
    }
  });
  root.addEventListener('cogseed:view-changed', syncAssistantShell);
  root.addEventListener('i18n-change', () => { renderedKey = ''; syncAssistantShell(); });
  root.syncAssistantShell = syncAssistantShell;
  root.getAutomationAssistant = automationAssistant;
  root.renderAssistantAutomationNavigation = renderAutomationNavigation;
  syncAssistantShell();
  root.syncSidebarShellState?.();
})(window);
