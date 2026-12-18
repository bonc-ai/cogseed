// P1-B M1: reversible navigation management for native assistants.
// The shared handler behind every management host (avatar menu, name menu and
// the full Agent directory card). It only toggles the navigation projection:
// Agent definition, enabled state, conversations, routines and permissions stay
// in their owning Main features. Default (commander) is refused by Main too.
(function initAssistantManagement(root) {
  'use strict';

  // Real account lifecycle generation (the same push channels the account chip
  // uses) plus the current draft identity: an async management result is valid
  // only while both still match the context it was started in.
  let lifecycleGeneration = 0;
  let lastUserId = typeof currentUserId === 'undefined' ? null : currentUserId;
  try {
    const onPush = root.cogseed && typeof root.cogseed.onPushEvent === 'function';
    if (onPush) {
      const bump = () => { lifecycleGeneration += 1; };
      root.cogseed.onPushEvent('hub-account:state-changed', bump);
      root.cogseed.onPushEvent('hub-account:login-result', bump);
    }
  } catch (_) { /* the uid comparison below still detects an observed switch */ }
  function contextToken() {
    const uid = typeof currentUserId === 'undefined' ? null : currentUserId;
    if (uid !== lastUserId) { lifecycleGeneration += 1; lastUserId = uid; }
    const draft = root.getAssistantManagementContext?.();
    return {
      uid,
      generation: lifecycleGeneration,
      draft: draft ? JSON.stringify(draft) : '',
      assistant: draft ? draft.assistant : (root.getNewTaskAssistant?.()?.agent_id || ''),
      space: root.getNewChatSpaceId?.() || '',
      cid: typeof currentCid === 'undefined' ? '' : currentCid,
    };
  }
  function isCurrent(token) {
    const next = contextToken();
    return next.uid === token.uid && next.generation === token.generation
      && next.draft === token.draft
      && next.assistant === token.assistant && next.space === token.space && next.cid === token.cid;
  }

  async function setHidden(agentId, hidden) {
    const id = typeof agentId === 'string' ? agentId.trim() : '';
    if (!id || typeof hidden !== 'boolean') return false;
    const bridge = root.cogseed;
    if (!bridge || typeof bridge.invoke !== 'function') return false;
    const token = contextToken();
    let result;
    try {
      result = await bridge.invoke('personal_bot.set_shelf_visibility', { agentId: id, hidden });
    } catch (_) {
      return isCurrent(token) ? false : 'stale';
    }
    // The host preference is already persisted; a stale context must neither
    // refresh, switch, nor toast (success or failure) into the new account/draft.
    if (!isCurrent(token)) return 'stale';
    if (!result || result.ok !== true) return false;
    if (typeof root.loadPersonalBotDirectory === 'function') {
      try { await root.loadPersonalBotDirectory('', { retargetDraft: false, isCurrent: () => isCurrent(token) }); } catch (_) { /* directory keeps last good list */ }
    }
    try { await root.refreshAgentShelfSnapshot?.(); } catch (_) { /* menu falls back to the snapshot */ }
    if (!isCurrent(token)) return 'stale';
    if (hidden) {
      if (token.assistant === id && typeof root.prepareTaskConversation === 'function') {
        // Hidden current assistant falls back to the default receiver; the
        // hidden assistant's stored draft is left untouched.
        root.prepareTaskConversation(null, null);
      }
    }
    return true;
  }

  async function addToShelf(agentId) {
    const id = typeof agentId === 'string' ? agentId.trim() : '';
    if (!id) return false;
    const bridge = root.cogseed;
    if (!bridge || typeof bridge.invoke !== 'function') return false;
    const token = contextToken();
    try {
      const result = await bridge.invoke('personal_bot.add_to_shelf', { agentId: id });
      if (!isCurrent(token)) return 'stale';
      if (!result || result.ok === false) return false;
      if (typeof root.loadPersonalBotDirectory === 'function') {
        try { await root.loadPersonalBotDirectory('', { retargetDraft: false, isCurrent: () => isCurrent(token) }); } catch (_) { /* ignore */ }
      }
      try { await root.refreshAgentShelfSnapshot?.(); } catch (_) { /* ignore */ }
      return isCurrent(token) ? true : 'stale';
    } catch (_) {
      return isCurrent(token) ? false : 'stale';
    }
  }

  let menuSeq = 0;
  function cancelMenuOpen() { menuSeq += 1; }
  async function openMenu(anchor, agentId) {
    const id = typeof agentId === 'string' ? agentId.trim() : '';
    const menu = root.document?.getElementById('agent-row-menu');
    if (!id || !menu || !anchor) return false;
    root._bindAgentRowMenuDismissal?.(menu);
    const seq = ++menuSeq;
    const token = contextToken();
    const stillValid = () => seq === menuSeq && isCurrent(token)
      && anchor.isConnected !== false && (menu.ownerDocument || root.document).contains(anchor);
    let inShelf = false;
    try {
      const result = await root.cogseed?.invoke?.('personal_bot.list_bots', {});
      inShelf = !!result && result.ok !== false && Array.isArray(result.bots)
        && result.bots.some((bot) => bot && bot.agent_id === id);
    } catch (_) { /* keep the add entry; Main validates */ }
    // A newer menu (possibly for another anchor/account) or a closed/replaced
    // anchor owns the shared host: an older reply must not rebind or reopen it.
    if (!stillValid()) return false;
    const items = [
      root.uiButton({ label: root.t('agents.edit'), role: 'ghost', size: 'sm',
        className: 'agent-row-menu-item', attrs: { 'data-shelf-action': 'edit' } }),
      root.uiButton({ label: root.t(inShelf ? 'agents.shelf_hide' : 'agents.shelf_show'), role: 'ghost', size: 'sm',
        className: 'agent-row-menu-item', attrs: { 'data-shelf-action': inShelf ? 'hide' : 'show' } }),
    ];
    menu.innerHTML = items.join('');
    menu.dataset.agentId = id;
    menu.style.display = 'block';
    const rect = anchor.getBoundingClientRect?.() || { left: 8, bottom: 8 };
    menu.style.left = `${Math.max(8, Math.min(rect.left, (root.innerWidth || 1024) - 200))}px`;
    menu.style.top = `${Math.max(8, rect.bottom + 4)}px`;
    const close = () => {
      if (typeof root._closeAgentRowMenu === 'function') root._closeAgentRowMenu();
      else { cancelMenuOpen(); menu.style.display = 'none'; delete menu.dataset.agentId; }
    };
    menu.querySelectorAll('[data-shelf-action]').forEach((item) => {
      item.addEventListener('click', async (event) => {
        event.stopPropagation();
        const action = item.dataset.shelfAction;
        close();
        if (action === 'edit') { root.openAssistantEditor?.(id); return; }
        const ok = action === 'hide' ? await setHidden(id, true) : await addToShelf(id);
        if (ok === 'stale') return;
        const toast = root.uiToast;
        if (typeof toast === 'function') {
          toast(root.t(ok ? (action === 'hide' ? 'agents.shelf_hide_done' : 'agents.shelf_show_done') : 'agents.shelf_failed'),
            { variant: ok ? 'success' : 'warning' });
        }
      });
    });
    menu.querySelector('[data-shelf-action]')?.focus?.();
    return true;
  }

  root.assistantManagement = { setHidden, addToShelf, openMenu, cancelMenuOpen };
})(typeof window !== 'undefined' ? window : globalThis);
