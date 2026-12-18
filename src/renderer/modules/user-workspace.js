// ─── 工作空间选择器（空间化重构：由「文件夹工作区」改为「空间选择」）───
// Adds a "工作空间" chip to the bottom bar of chat input toolbars
// (new-chat + conversation). Clicking opens a dropdown listing the user's
// spaces (plus a "默认工作区" entry):
//   - conversation panel: picking a space binds the current conversation to it
//     (`conversations.setSpace`); picking "默认工作区" unbinds (→ 最近任务).
//   - new-chat panel: picking a space remembers it for the NEXT new chat
//     (created with that space_id, persisted in localStorage); "默认工作区"
//     = no space (orphan → 最近任务).
// The old "folder workspace" concept is gone (replaced by spaces).

const _wsLog = (typeof createLogger === 'function')
  ? createLogger('user-workspace')
  : { info() {}, warn() {}, error() {} };

// ── State ──────────────────────────────────────────────────────────────

/** 空间列表缓存（spaces.list，含派生 meta）。 */
let _spacesCache = [];
let _spacesLoading = null;
let _workspaceMenuOpenSeq = 0;
let _workspaceAccountEpoch = 0;

/** new-chat 面板选中的空间 id（后续新对话创建带 space_id）；localStorage 持久化。 */
const _NEW_CHAT_SPACE_KEY = 'chat.newChatSpaceId.v1';
let _newChatSpaceId = _loadNewChatSpaceId();
function _loadNewChatSpaceId() {
  try { return localStorage.getItem(_NEW_CHAT_SPACE_KEY) || ''; } catch (_) { return ''; }
}
function _saveNewChatSpaceId() {
  try { localStorage.setItem(_NEW_CHAT_SPACE_KEY, _newChatSpaceId || ''); } catch (_) {}
}

// ── Space data helpers ─────────────────────────────────────────────────

async function _loadSpaces() {
  if (_spacesLoading) return _spacesLoading;
  const epoch = _workspaceAccountEpoch;
  const owner = typeof currentUserId === 'string' ? currentUserId : '';
  const current = () => epoch === _workspaceAccountEpoch
    && owner === (typeof currentUserId === 'string' ? currentUserId : '');
  const request = Promise.resolve().then(async () => {
    try {
      const res = await window.cogseed.invoke('spaces.list', {});
      if (!current()) return;
      _spacesCache = Array.isArray(res && res.spaces) ? res.spaces : [];
      // A stale personal selection must fail closed instead of becoming default.
      if (!window.personalBotThread?.active() && _newChatSpaceId && !_spacesCache.some((s) => s.space_id === _newChatSpaceId)) {
        _newChatSpaceId = '';
        _saveNewChatSpaceId();
        _updateAllChips();
      }
    } catch (err) {
      if (!current()) return;
      _wsLog.warn('load spaces failed', err);
      _spacesCache = [];
    } finally {
      if (_spacesLoading === request) _spacesLoading = null;
    }
  });
  _spacesLoading = request;
  return request;
}

function _spaceById(sid) {
  return _spacesCache.find((s) => s && s.space_id === sid) || null;
}

function _workspaceSpaceDisplayName(space) {
  return typeof localizedSpaceName === 'function'
    ? localizedSpaceName(space, t)
    : ((space && (space.name || space.space_id)) || '');
}

/** 当前 chip 目标对应的空间 id：conversation = 当前会话 space_id；new-chat = 记忆值。 */
function _currentSpaceId(target) {
  if (target === 'new-chat') return _newChatSpaceId;
  const cid = (typeof currentCid === 'string') ? currentCid : '';
  const conv = (typeof conversations !== 'undefined' && Array.isArray(conversations))
    ? conversations.find((c) => c && c.conversation_id === cid) : null;
  return (conv && conv.space_id) || '';
}

/** chip 文案 = 当前选择的空间名，未选 = 默认工作区。 */
function _chipLabel(target) {
  const sid = _currentSpaceId(target);
  if (!sid) return t('workspace.default_space', '默认工作区');
  const sp = _spaceById(sid);
  return sp ? (_workspaceSpaceDisplayName(sp) || sid) : sid;
}

// ── Chip label update ──────────────────────────────────────────────────

function _updateChipForTarget(target) {
  const sel = target === 'new-chat'
    ? '#panel-new-chat .workspace-chip'
    : '#panel-conversation .workspace-chip';
  const chip = document.querySelector(sel);
  if (!chip) return;
  const prefix = chip.querySelector('.workspace-chip-prefix');
  if (prefix) prefix.textContent = t('workspace.chip_label', '工作空间：');
  const label = chip.querySelector('.workspace-chip-label');
  if (label) label.textContent = _chipLabel(target);
  chip.title = t('workspace.chip_title', '点击选择工作空间');
}

function _updateAllChips() {
  _updateChipForTarget('new-chat');
  _updateChipForTarget('conversation');
}

// ── Pick space / create space ──────────────────────────────────────────

async function _pickSpace(target, sid) {
  if (target === 'new-chat') {
    if (window.personalBotThread?.active()) {
      await window.personalBotThread.selectSpace(sid || null);
      _refreshComposerPlaceholder();
      return;
    }
    _newChatSpaceId = sid;
    _saveNewChatSpaceId();
    _updateAllChips();
    _refreshComposerPlaceholder();
    return;
  }
  // conversation：绑定/解绑当前会话（空 sid = 默认工作区 = 解绑）
  const cid = (typeof currentCid === 'string') ? currentCid : '';
  if (!cid) return;
  try {
    const res = await window.cogseed.invoke('conversations.setSpace', { cid, spaceId: sid });
    if (!res || res.error || !res.conversation) {
      _showSpaceSetFailure((res && res.error) || t('workspace.set_failed', '无法切换工作空间。'));
      return;
    }
    const idx = (typeof conversations !== 'undefined' && Array.isArray(conversations))
      ? conversations.findIndex((c) => c && c.conversation_id === cid) : -1;
    if (idx >= 0) {
      // 解绑时后端返回的会话无 space_id 键，需显式删除本地残留值
      const updated = { ...conversations[idx], ...res.conversation };
      if (sid) updated.space_id = sid;
      else delete updated.space_id;
      conversations[idx] = updated;
    }
    if (typeof renderConversationList === 'function') renderConversationList();
    _updateAllChips();
    _refreshComposerPlaceholder();
  } catch (err) {
    _wsLog.warn('pick space failed', err);
    _showSpaceSetFailure(err);
  }
}

/** 空间归属变化后刷新 @ 占位符提示（空间会话提示产物/资产可选）。 */
function _refreshComposerPlaceholder() {
  try {
    if (typeof window !== 'undefined' && typeof window.updateAgentPickerPlaceholders === 'function') {
      window.updateAgentPickerPlaceholders();
    }
  } catch (_) {}
}

function _openSpaceCreate() {
  if (typeof setView === 'function') setView('workspace'); // 触发 workspace.js 懒加载
  const tryOpen = () => {
    if (typeof window.openWorkspaceCreate === 'function') {
      window.openWorkspaceCreate();
      return true;
    }
    return false;
  };
  if (tryOpen()) return;
  const deadline = Date.now() + 5000;
  const timer = setInterval(() => {
    if (tryOpen() || Date.now() > deadline) clearInterval(timer);
  }, 200);
}

function _showSpaceSetFailure(errOrMessage) {
  const raw = typeof errOrMessage === 'string'
    ? errOrMessage
    : ((errOrMessage && errOrMessage.message) || String(errOrMessage || ''));
  const message = raw && raw !== '[object Object]' ? raw : t('workspace.set_failed', '无法切换工作空间。');
  if (typeof uiToast === 'function') uiToast(message, { variant: 'warning', timeoutMs: 5000 });
}

// ── Chip creation ───────────────────────────────────────────────────

function _createWorkspaceChip(target) {
  const chip = document.createElement('button');
  chip.type = 'button';
  chip.className = 'workspace-chip';
  chip.dataset.wsTarget = target;
  chip.title = t('workspace.chip_title', '点击选择工作空间');
  const prefix = t('workspace.chip_label', '工作空间：');
  const spaceIcon = (typeof window !== 'undefined' && typeof window.uiIconHtml === 'function')
    ? window.uiIconHtml('layout-grid', 'workspace-chip-icon')
    : '';
  const chevronIcon = (typeof window !== 'undefined' && typeof window.uiIconHtml === 'function')
    ? window.uiIconHtml('chevron-down', 'workspace-chip-chevron')
    : '';
  chip.innerHTML =
    spaceIcon + `<span class="workspace-chip-prefix">${escapeHtml(prefix)}</span>` +
    '<span class="workspace-chip-label"></span>' +
    chevronIcon;
  chip.addEventListener('click', (e) => {
    e.stopPropagation();
    _showWorkspaceDropdown(chip, target);
  });
  return chip;
}

// ── Dropdown menu（搜索 + 默认工作区 + 空间列表 + 新建工作空间）────────

function _spaceMenuItemHtml(name, sid, currentSid) {
  const active = sid === currentSid;
  const check = active
    ? `<span class="workspace-menu-check">${(typeof window !== 'undefined' && typeof window.uiIconHtml === 'function')
        ? window.uiIconHtml('check', 'ui-icon workspace-check-icon') : ''}</span>`
    : '';
  return `<button type="button" class="workspace-menu-item${active ? ' workspace-menu-item--active' : ''}"
      data-space-pick="${escapeHtml(sid)}">
      <span>${escapeHtml(name)}</span>${check}
    </button>`;
}

function _showWorkspaceDropdown(anchor, target) {
  if (typeof window.closeComposerPopovers === 'function') window.closeComposerPopovers('workspace');
  const openSeq = ++_workspaceMenuOpenSeq;
  const old = document.getElementById('workspace-menu');
  if (old) {
    if (typeof old.__closeWorkspaceMenu === 'function') old.__closeWorkspaceMenu();
    else old.remove();
    return;
  } // 已有菜单 → 关闭（toggle）
  void _loadSpaces().then(() => {
    if (openSeq !== _workspaceMenuOpenSeq) return;
    // 渲染前清掉任何残留菜单（防快速双击重复挂载）
    const existing = document.getElementById('workspace-menu');
    if (existing) {
      if (typeof existing.__closeWorkspaceMenu === 'function') existing.__closeWorkspaceMenu();
      else existing.remove();
    }
    _renderSpaceMenu(anchor, target);
  });
}

function _renderSpaceMenu(anchor, target) {
  const currentSid = _currentSpaceId(target);
  const menu = document.createElement('div');
  menu.id = 'workspace-menu';
  menu.className = 'workspace-menu space-menu composer-popover';
  menu.dataset.wsTarget = target;
  anchor.classList.add('workspace-chip--open');

  // 搜索框
  const search = document.createElement('input');
  search.className = 'workspace-menu-search';
  search.placeholder = t('workspace.search_ph', '搜索工作空间…');
  menu.appendChild(search);

  // 列表
  const listEl = document.createElement('div');
  listEl.className = 'workspace-menu-list';
  menu.appendChild(listEl);

  const renderList = (q) => {
    const query = String(q || '').toLowerCase();
    const rows = [
      _spaceMenuItemHtml(t('workspace.default_space', '默认工作区'), '', currentSid),
    ];
    const spaces = _spacesCache
      .filter((s) => !query || _workspaceSpaceDisplayName(s).toLowerCase().includes(query))
      .sort((a, b) => String(b.last_conversation_at || b.updated_at || '')
        .localeCompare(String(a.last_conversation_at || a.updated_at || ''))
        || _workspaceSpaceDisplayName(a).localeCompare(_workspaceSpaceDisplayName(b), typeof getLang === 'function' && getLang() === 'en' ? 'en' : 'zh'));
    for (const s of spaces) rows.push(_spaceMenuItemHtml(_workspaceSpaceDisplayName(s), s.space_id, currentSid));
    listEl.innerHTML = rows.join('');
    listEl.querySelectorAll('[data-space-pick]').forEach((btn) => {
      btn.addEventListener('click', () => {
        _closeMenu(anchor);
        _pickSpace(target, btn.dataset.spacePick || '');
      });
    });
  };
  renderList('');
  search.addEventListener('input', () => renderList(search.value));

  // 分隔线 + 新建工作空间
  const sep = document.createElement('div');
  sep.className = 'workspace-menu-sep';
  menu.appendChild(sep);
  const newItem = document.createElement('button');
  newItem.type = 'button';
  newItem.className = 'workspace-menu-item workspace-menu-new-space';
  newItem.innerHTML = `<span>${escapeHtml(t('workspace.new_space', '新建工作空间'))}</span>`;
  newItem.addEventListener('click', () => {
    _closeMenu(anchor);
    _openSpaceCreate();
  });
  menu.appendChild(newItem);

  let outsideBindTimer = null;
  menu.__closeWorkspaceMenu = (options = {}) => _closeMenu(Boolean(options.returnFocus));
  document.body.appendChild(menu);
  if (typeof window.positionPickerPopover === 'function') {
    window.positionPickerPopover(menu, anchor, { anchorToButton: true, display: 'block' });
  } else {
    const rect = anchor.getBoundingClientRect();
    menu.style.position = 'fixed';
    menu.style.left = rect.left + 'px';
    menu.style.bottom = (window.innerHeight - rect.top + 8) + 'px';
  }

  setTimeout(() => search.focus(), 0);

  function _closeMenu(returnFocus = false) {
    if (outsideBindTimer) clearTimeout(outsideBindTimer);
    menu.remove();
    anchor.classList.remove('workspace-chip--open');
    document.removeEventListener('mousedown', _onOutside);
    document.removeEventListener('keydown', _onKey, true);
    window.removeEventListener('resize', _onViewportChange);
    document.removeEventListener('scroll', _onViewportChange, true);
    if (returnFocus && anchor.isConnected) anchor.focus();
  }
  function _onOutside(e) {
    if (!menu.contains(e.target) && !anchor.contains(e.target)) _closeMenu();
  }
  function _onKey(e) {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape') {
      _closeMenu(true);
      e.preventDefault();
    }
  }
  function _onViewportChange(e) {
    const eventTarget = e && e.target;
    if (eventTarget && (eventTarget === menu || menu.contains(eventTarget))) return;
    _closeMenu();
  }
  outsideBindTimer = setTimeout(() => document.addEventListener('mousedown', _onOutside), 0);
  document.addEventListener('keydown', _onKey, true);
  window.addEventListener('resize', _onViewportChange);
  document.addEventListener('scroll', _onViewportChange, true);
}

// ── Init ────────────────────────────────────────────────────────────

async function initUserWorkspace() {
  _mountWorkspaceChipInBar(document.querySelector('#panel-new-chat .chat-bottom-bar'), 'new-chat');
  _mountWorkspaceChipInBar(document.querySelector('#panel-conversation .chat-bottom-bar'), 'conversation');
  await _loadSpaces();
  _updateAllChips();
  _refreshComposerPlaceholder();
}

function _mountWorkspaceChipInBar(bar, target) {
  if (!bar) return null;

  const existing = Array.from(bar.querySelectorAll(`.workspace-chip[data-ws-target="${target}"]`));
  const chip = existing[0] || _createWorkspaceChip(target);
  for (const duplicate of existing.slice(1)) duplicate.remove();

  const anchor = bar.querySelector('.chat-recipient-chip');
  if (anchor) {
    const ref = anchor.nextSibling;
    if (ref !== chip) bar.insertBefore(chip, ref);
    return chip;
  }

  const sendBtn = bar.querySelector('.chat-send-btn');
  if (sendBtn && sendBtn !== chip) bar.insertBefore(chip, sendBtn);
  else if (!chip.parentNode) bar.appendChild(chip);
  return chip;
}

/** Public: called by conversation.js when the active cid changes. */
async function refreshWorkspaceChip() {
  await _loadSpaces();
  _updateAllChips();
}

/** Public: new-chat 创建对话时读取选中的空间 id（无则空 = 默认工作区）。 */
function getNewChatSpaceId() {
  return _newChatSpaceId;
}

function setNewChatSpaceId(spaceId) {
  _newChatSpaceId = typeof spaceId === 'string' ? spaceId : '';
  if (!window.personalBotThread?.active()) _saveNewChatSpaceId();
  _updateAllChips();
}

/**
 * Public: 本次新会话已经消费掉记住的空间选择，恢复“默认工作区”。
 *
 * 选择器的语义是“记住给**下一个**新会话”（见文件头注释），但持久化实现
 * 会一直保留，导致之后每个普通新会话都被静默绑进同一个空间（空间专属
 * Agent、工作区、权限上下文随之而来）。创建成功后清空即可保持“下一个”
 * 语义，又不会把后续普通会话串进空间；用户要再建空间会话时重新选一次。
 */
function clearNewChatSpaceId() {
  if (!_newChatSpaceId) return;
  _newChatSpaceId = '';
  _saveNewChatSpaceId();
  _updateAllChips();
}

if (typeof window !== 'undefined') {
  const invalidateSpaces = () => {
    ++_workspaceAccountEpoch;
    ++_workspaceMenuOpenSeq;
    _spacesCache = [];
    _spacesLoading = null;
    document.getElementById('workspace-menu')?.__closeWorkspaceMenu?.();
  };
  window.cogseed?.onPushEvent?.('hub-account:state-changed', event => {
    if (event?.reason === 'signed_out' || event?.reason === 'account_deleted') invalidateSpaces();
  });
  window.cogseed?.onPushEvent?.('hub-account:login-result', event => {
    if (event?.result === 'success') invalidateSpaces();
  });
  window.openPersonalBotThreadWorkspacePicker = anchor => _showWorkspaceDropdown(anchor, 'new-chat');
  window.getNewChatSpaceId = getNewChatSpaceId;
  window.setNewChatSpaceId = setNewChatSpaceId;
  window.clearNewChatSpaceId = clearNewChatSpaceId;
  window.refreshWorkspaceChip = refreshWorkspaceChip;
  window.initUserWorkspace = initUserWorkspace;
  if (typeof window.registerComposerPopover === 'function') {
    window.registerComposerPopover('workspace', () => {
      _workspaceMenuOpenSeq += 1;
      const menu = document.getElementById('workspace-menu');
      if (!menu) return;
      if (typeof menu.__closeWorkspaceMenu === 'function') menu.__closeWorkspaceMenu();
      else menu.remove();
    });
  }
  if (typeof window.addEventListener === 'function') window.addEventListener('i18n-change', () => {
    _updateAllChips();
    const menu = document.getElementById('workspace-menu');
    if (!menu) return;
    const target = menu.dataset.wsTarget || 'conversation';
    const query = menu.querySelector('.workspace-menu-search')?.value || '';
    const wasFocused = menu.contains(document.activeElement);
    const anchor = document.querySelector(`.workspace-chip[data-ws-target="${target}"]`);
    if (typeof menu.__closeWorkspaceMenu === 'function') menu.__closeWorkspaceMenu();
    else menu.remove();
    if (!anchor) return;
    _renderSpaceMenu(anchor, target);
    const search = document.querySelector('#workspace-menu .workspace-menu-search');
    if (search) {
      search.value = query;
      search.dispatchEvent(new Event('input'));
      if (wasFocused) search.focus();
    }
  });
}

if (typeof module !== 'undefined' && typeof module.exports === 'object') {
  module.exports = { _mountWorkspaceChipInBar, getNewChatSpaceId, clearNewChatSpaceId };
}
