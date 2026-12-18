// ─── Auto tab ──────────────────────────────────────────────────────
// Sidebar peer of Commander / Agents / Skills. Lists user-authored
// auto tasks; each task is a (content + schedule + optional project
// scope) tuple. Reads / writes via `autoTasks.*` IPC channels;
// features/auto_tasks.ts in main handles persistence + the in-process
// scheduler that fires due tasks through groupChat.send.
//
// Layout (inline, no modal):
//   #panel-auto
//     .auto-scroll
//       .auto-create-section   create-or-edit form (always visible)
//       .auto-list-section     existing task list
//
// Edit happens by pre-filling the same create form (submit button toggles
// from "创建" to "保存", a "取消编辑" button shows). On submit or cancel
// the form resets to create mode. Project-detail's auto card lists
// tasks too; clicking its row's edit navigates here and enters edit mode.
//
// Reuses `.btn`, `.empty`, `.muted`, `.form-row`, `_aiSelectMount`, and the
// `.new-chat-input-area` chrome (CLAUDE.md §7 component reuse). Recipient
// chip + @ picker are wired by `agents.js::bindRecipientAnchor` against
// the new `'auto-recipient-chip'` anchor id.

const _autoLog = (typeof createLogger === 'function')
  ? createLogger('auto')
  : { info() {}, warn() {}, error() {} };

function _autoTrackClick(action, data) {
  try { if (window.Monitor) (() => {})(action, data || {}); } catch (_) {}
}

function _autoTrackEvent(action, data) {
  try { if (window.Monitor) (() => {})(action, data || {}); } catch (_) {}
}

function _autoTrackError(action, data) {
  try { if (window.Monitor) (() => {})(action, data || {}); } catch (_) {}
}

function _autoAttachmentPayload(files, source) {
  const list = Array.from(files || []);
  let totalBytes = 0;
  for (const file of list) totalBytes += Number((file && (file.size || file.bytes)) || 0);
  return {
    source,
    file_count: list.length,
    total_bytes: totalBytes,
    mode: _autoEditingTaskId ? 'edit' : 'create',
  };
}

const AUTO_ATTACH_ACCEPT = (typeof CHAT_ATTACH_ACCEPT !== 'undefined' && Array.isArray(CHAT_ATTACH_ACCEPT))
  ? CHAT_ATTACH_ACCEPT
  : [
      '.md', '.markdown', '.txt', '.csv', '.tsv', '.json', '.yaml', '.yml', '.log',
      '.pdf', '.docx', '.docm', '.xlsx', '.xlsm', '.pptx', '.pptm',
      '.png', '.jpg', '.jpeg', '.webp', '.gif',
      '.mp4', '.webm', '.mov', '.m4v', '.ogv',
      '.mp3', '.wav', '.ogg', '.opus', '.m4a', '.aac', '.flac',
    ];

function _autoAttachBaseName(p) {
  const parts = String(p || '').split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : String(p || '');
}

function _autoAttachExtOf(name) {
  if (typeof _chatAttachExtOf === 'function') return _chatAttachExtOf(name);
  const i = String(name || '').lastIndexOf('.');
  return i >= 0 ? String(name || '').slice(i).toLowerCase() : '';
}

function _autoAttachKindFromExt(ext) {
  if (typeof _chatAttachKindFromExt === 'function') return _chatAttachKindFromExt(ext);
  if (['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(ext)) return 'image';
  if (['.mp4', '.webm', '.mov', '.m4v', '.ogv'].includes(ext)) return 'video';
  if (['.mp3', '.wav', '.ogg', '.opus', '.m4a', '.aac', '.flac'].includes(ext)) return 'audio';
  if (ext === '.pdf') return 'pdf';
  if (ext === '.docx' || ext === '.docm') return 'docx';
  if (ext === '.xlsx' || ext === '.xlsm') return 'spreadsheet';
  if (ext === '.pptx' || ext === '.pptm') return 'presentation';
  return 'text';
}

function _autoAttachKindForName(name, fallback = '') {
  return fallback || _autoAttachKindFromExt(_autoAttachExtOf(name));
}

function _autoAttachTempId() {
  return `auto-att-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function _autoAttachDisplayName(item) {
  return (item && (item.displayName || item.name)) || '';
}

let _autoTasks = [];           // last fetched global list
let _autoReceiptWatch = null;
let _autoListRefresh = null;
let _autoDisplayedOwner = null;
let _autoListRequest = 0;      // display generation; late reads never replace a newer assistant
const _autoRunningTaskIds = new Set();
const _autoRunFailures = new Set();
let _autoLoadedOnce = false;
let _autoFormMounted = false;  // shared dialog chrome + _aiSelectMount only once
let _autoPersonalDraft = null;
let _autoDialogVersion = 0;
let _autoViewEpoch = 0;
const _autoTrialIntents = new Map();
const _autoAccount = () => typeof currentUserId === 'string' ? currentUserId : '';
const _autoTrialKey = task => JSON.stringify([_autoAccount(), task.id, task.personal_bot?.agentId]);
let _autoEditingTaskId = null; // null = create mode, taskId = edit mode
let _autoModalController = null;
let _autoPageState = 'loading';
let _autoI18nBound = false;
// Current device fingerprint — fetched lazily on first row render. Used to
// decide which device chip to show ("this device" vs. the task's stored hostname).
let _autoCurrentDevice = null; // { id, name } | null
async function _ensureAutoCurrentDevice() {
  if (_autoCurrentDevice) return _autoCurrentDevice;
  try {
    const res = await window.cogseed.invoke('autoTasks.currentDevice');
    _autoCurrentDevice = (res && res.device) ? res.device : { id: '', name: '' };
  } catch (_) { _autoCurrentDevice = { id: '', name: '' }; }
  return _autoCurrentDevice;
}
let _autoCloudSyncEnabled = false;
function _autoSyncApiAvailable() {
  return false;
}
async function _refreshAutoSyncNotice() {
  if (!_autoSyncApiAvailable()) {
    _autoCloudSyncEnabled = false;
    _paintAutoSyncNotice();
    return false;
  }
  _autoCloudSyncEnabled = false;
  _paintAutoSyncNotice();
  return _autoCloudSyncEnabled;
}
function _paintAutoSyncNotice() {
  const listText = t('auto.sync_note_list');
  const targets = [
    { id: 'auto-sync-note', text: listText },
    { id: 'project-auto-sync-note', text: listText },
  ];
  for (const item of targets) {
    const el = document.getElementById(item.id);
    if (!el) continue;
    el.hidden = !_autoCloudSyncEnabled;
    el.textContent = _autoCloudSyncEnabled ? item.text : '';
  }
}
let _autoCurrentRecipient = { kind: 'commander' };
// Skill / connector pinned to this draft. Mirrors the commander composer's
// single-chip slot: setting one clears the other (matches the bus-side
// invariant that a single message can't pin both). Either may be null/empty.
// Pre-allocated id used for attachments uploaded BEFORE the task record
// exists. On submit, `autoTasks.create` adopts this id so the
// already-uploaded files live under the right per-task dir from the start.
// Allocated lazily on first attach + on edit-mode entry (= task.id).
let _autoCurrentTaskId = '';
let _autoCurrentAttachments = []; // [{ name, displayName?, kind?, bytes?, status? }]

// Legacy execution-history helpers retain their independent paging cache.
// Compact task cards do not render or prefetch this history.
const _autoTaskConversationCounts = new Map(); // taskId -> total
const _autoTaskConversationPages = new Map();  // taskId -> page state

// Cached `_aiSelectMount` handles for the inline form. Set on first mount.
let _autoFreqSel = null;
let _autoWeekdaySel = null;
let _autoMonthlyDaySel = null;
let _autoHourSel = null;
let _autoMinuteSel = null;
let _autoProjectSel = null;
let _autoRunDeviceSel = null;
// Set by `openAutoTaskDialog({projectId})` from the project-detail entry —
// the task gets bound to this project on save. Global-tab opens omit it,
// producing a project-less task. (No project picker inside the modal; the
// project a task lives under is determined by where it was created from.)
let _autoLockedProjectId = '';
let _autoEditingProjectId = '';
let _autoEditingDeviceTask = null;
// Optional callback the dialog opener can pass to be notified after a
// successful save. Used by project-detail's auto tab to refresh its list.
let _autoOnSaved = null;

function _autoNormaliseTitle(raw) {
  let title = String(raw || '').trim();
  if (typeof window.limitNameDisplayText === 'function') title = window.limitNameDisplayText(title);
  return title;
}

function _bindAutoTitleNameLimit() {
  const input = document.getElementById('auto-title-input');
  if (input && typeof window.bindNameLimitControl === 'function') window.bindNameLimitControl(input);
}

// ─── Pretty-printers (used by both global list and project-detail card) ──

function _autoPadHM(n) { return String(Math.max(0, Math.min(59, Number(n) | 0))).padStart(2, '0'); }

function _autoFormatSummary(task) {
  const s = task.schedule || {};
  if (s.type === 'one_time') {
    let when = s.at;
    try {
      const d = new Date(s.at);
      when = (typeof formatIsoForList === 'function')
        ? formatIsoForList(d.toISOString())
        : d.toLocaleString();
    } catch (_) { /* fall through with raw */ }
    return t('auto.summary_one_time', { when });
  }
  const time = _autoPadHM(s.hour) + ':' + _autoPadHM(s.minute);
  if (s.type === 'daily') return t('auto.summary_daily', { time });
  if (s.type === 'weekly') {
    return t('auto.summary_weekly', { day: t('auto.weekday.' + s.weekday), time });
  }
  if (s.type === 'monthly') {
    const day = (s.day === 31) ? t('auto.day_last') : t('auto.day_value', { day: s.day });
    return t('auto.summary_monthly', { day, time });
  }
  return '';
}

function _autoFormatLastRun(iso) {
  if (!iso) return t('auto.never_run');
  let when;
  if (typeof formatIsoForList === 'function') when = formatIsoForList(iso);
  else {
    try {
      const date = new Date(iso);
      if (!Number.isFinite(date.getTime())) throw new Error('invalid date');
      when = date.toLocaleString(typeof getLang === 'function' ? getLang() : undefined, {
        ...(date.getFullYear() !== new Date().getFullYear() ? { year: 'numeric' } : {}),
        month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
      });
    } catch { when = String(iso).slice(0, 16).replace('T', ' '); }
  }
  return t('auto.last_run', { when });
}

function _autoDisplayDeviceName(name) {
  const raw = String(name || '').trim();
  if (!raw) return '';
  const display = raw.replace(/\.local\.?$/i, '');
  return display || raw;
}

function _autoIsTaskOnCurrentDevice(task, device = _autoCurrentDevice) {
  if (!task || !task.device_id) return true;
  return !!device && task.device_id === device.id;
}

function _autoCanTransferTaskToCurrentDevice(task, device = _autoCurrentDevice) {
  return !!task && !!device && !!device.id && !_autoIsTaskOnCurrentDevice(task, device);
}

function _autoRunDeviceOptions(task, device = _autoCurrentDevice, translate = t) {
  if (!_autoCanTransferTaskToCurrentDevice(task, device)) return [];
  return [
    {
      value: 'assigned',
      label: _autoDisplayDeviceName(task.device_name || task.device_id),
    },
    { value: 'current', label: translate('auto.device_current') },
  ];
}

function _buildProjectNameLookup() {
  return (pid) => {
    try {
      if (typeof _projectsCache !== 'undefined' && Array.isArray(_projectsCache)) {
        const p = _projectsCache.find((x) => x && x.project_id === pid);
        if (p && p.name) return p.name;
      }
    } catch (_) { /* ignore */ }
    return pid;
  };
}

function _autoStructuredMessagePreview(task, maxLength) {
  if (!task || !Array.isArray(task.message_parts)
      || typeof chatUseTextFromMessageParts !== 'function') return null;
  const limit = Math.max(1, Number(maxLength) || 160);
  const totalTextLength = task.message_parts.reduce((sum, part) => (
    sum + (part && part.type === 'text' && typeof part.text === 'string' ? part.text.length : 0)
  ), 0);
  const previewParts = [];
  let remaining = limit;
  for (const part of task.message_parts) {
    if (totalTextLength > limit && remaining <= 0) break;
    if (part && part.type === 'text' && typeof part.text === 'string') {
      const text = totalTextLength > limit ? part.text.slice(0, remaining) : part.text;
      if (text) previewParts.push({ type: 'text', text });
      remaining -= text.length;
      if (text.length < part.text.length) break;
    } else {
      previewParts.push(part);
    }
  }
  const value = chatUseTextFromMessageParts(previewParts);
  return value ? { value, truncated: totalTextLength > limit } : null;
}

function _autoTaskMessagePreviewHtml(task, maxLength = 160) {
  const content = String((task && task.content) || '');
  const limit = Math.max(1, Number(maxLength) || 160);
  const structured = _autoStructuredMessagePreview(task, limit);
  const previewContent = structured ? '' : content.slice(0, limit);
  const previewTask = { ...(task || {}), content: previewContent };
  const previewValue = structured ? structured.value : _autoComposerValueForTask(previewTask);
  let html;
  if (typeof _renderChatUseMirrorHtml === 'function') {
    html = _renderChatUseMirrorHtml(previewValue, (value) => escapeHtml(value));
  } else if (typeof formatChatUseTextForDisplay === 'function') {
    html = escapeHtml(formatChatUseTextForDisplay(previewValue));
  } else {
    // `chat-use.js` loads before this lazy module in the app. Keep a readable
    // fallback for focused tests or partial renderer shells without exposing
    // the invisible token metadata as text.
    const labels = [];
    if (task && task.skill && task.skill.name) {
      labels.push(t('skills.use_label', { skill: task.skill.name }));
    }
    if (task && task.connector && task.connector.name) {
      labels.push(t('connectors.use_label', { connector: task.connector.name }));
    }
    html = escapeHtml(labels.concat(previewContent ? [previewContent] : []).join(' '));
  }
  const truncated = structured ? structured.truncated : content.length > limit;
  return `${html}${truncated ? '…' : ''}`;
}

// ─── Row rendering (shared between global tab and project-detail card) ──

// ─── S5：依赖不就绪时的说明（FR-050 / FR-051）──────────────────────────

function _autoRequirementLabel(item) {
  const ref = (item && item.ref) || {};
  const state = String((item && item.state) || '');
  const kind = String(ref.kind || '');
  const kindText = kind === 'skill' ? t('auto.req_skill')
    : kind === 'agent' ? t('auto.req_agent')
      : kind === 'connector_type' ? t('auto.req_connector')
        : t('auto.req_other');
  const stateText = (state === 'needs_fetch' || state === 'missing') ? t('auto.req_not_installed')
    : (state === 'disabled' || state === 'user_disabled') ? t('auto.req_disabled')
      : (state === 'incompatible') ? t('auto.req_incompatible')
        : t('auto.req_needs_action');
  return `${kindText} ${String(ref.id || '')}（${stateText}）`;
}

function _autoRelevantRequirementItems(items) {
  // S5 product clarification: task-level connector prerequisites are legacy
  // data. Connector access follows the selected execution Agent, so old skip
  // records must not keep surfacing a separate connector problem in the UI.
  return (Array.isArray(items) ? items : [])
    .filter((item) => String(item?.ref?.kind || '') !== 'connector_type');
}

function _autoRequirementSummary(items) {
  const list = _autoRelevantRequirementItems(items);
  if (!list.length) return t('auto.req_needs_action');
  const first = _autoRequirementLabel(list[0]);
  return list.length > 1 ? `${first} ${t('auto.req_more', { count: list.length - 1 })}` : first;
}

async function _autoShowRequirementIssues(items) {
  const list = _autoRelevantRequirementItems(items).map((item) => '· ' + _autoRequirementLabel(item));
  await uiAlert(t('auto.req_blocked_body', { count: list.length })
    + (list.length ? '\n' + list.slice(0, 6).join('\n') : ''));
}

function _autoTaskCardTitle(task) {
  return String(task.title || '').trim() || String(task.content || '').replace(/\s+/g, ' ').trim() || t('auto.invalid_content');
}

function _autoTaskCardMeta(task) {
  const parts = [];
  if (_autoRunningTaskIds.has(task.id)) parts.push(t('auto.running_now'));
  else if (task.personal_bot && task.routineStatus) {
    const status = task.routineStatus;
    parts.push(t(status.phase === 'awaiting_reconciliation' ? 'personal_bot.routine_awaiting'
      : status.executionStatus ? 'personal_bot.status.' + status.executionStatus : 'personal_bot.routine_phase.' + status.phase));
    if (status.reason === 'routine_background_unconfirmed') parts.push(t('personal_bot.routine_reason.routine_background_unconfirmed'));
  }
  else if (task.personal_bot && _autoTrialIntents.has(_autoTrialKey(task))) parts.push(t(_autoTrialIntents.get(_autoTrialKey(task)).accepted ? 'auto.trial_accepted' : 'personal_bot.routine_awaiting'));
  else if (_autoRunFailures.has(task.id)) parts.push(t('auto.start_failed'));
  if (!task.enabled) parts.push(t('auto.paused'));
  if (!_autoIsTaskOnCurrentDevice(task)) parts.push(t('auto.remote_device', { name: _autoDisplayDeviceName(task.device_name || task.device_id) }));
  parts.push(_autoFormatSummary(task));
  if (task.last_skip && task.last_skip.at && _autoRelevantRequirementItems(task.last_skip.items).length) {
    parts.push(t('auto.skip_reason', { reason: _autoRequirementSummary(task.last_skip.items) }));
  }
  const lastRunAt = [task.last_run_at, task.last_manual_run_at]
    .filter(value => Number.isFinite(Date.parse(value)))
    .reduce((latest, value) => !latest || Date.parse(value) > Date.parse(latest) ? value : latest, undefined);
  parts.push(_autoFormatLastRun(lastRunAt));
  return parts.join(' · ');
}

function _autoRenderRow(task, opts) {
  const template = document.createElement('template');
  template.innerHTML = uiResourceCard({
    layout: 'compact-row', title: _autoTaskCardTitle(task), description: _autoTaskCardMeta(task),
    className: 'auto-row', attrs: { 'data-task-id': task.id },
    menu: { label: t('auto.more_menu'), attrs: { 'data-act': 'more' } },
  });
  const row = template.content.firstElementChild;
  row._autoTask = task;
  row.querySelector('.ui-resource-card__description').setAttribute('aria-live', 'polite');
  row._autoMenuController = uiDropdownMenu({
    trigger: row.querySelector('[data-act="more"]'), items: () => _autoTaskMenuItems(task, opts),
  });
  _autoUpdateCard(row);
  return row;
}

function _autoUpdateCard(row) {
  const task = row._autoTask;
  const heading = row.querySelector('.ui-resource-card__title');
  heading.textContent = heading.title = _autoTaskCardTitle(task);
  const metadata = row.querySelector('.ui-resource-card__description');
  metadata.textContent = metadata.title = _autoTaskCardMeta(task);
  row.dataset.state = _autoRunFailures.has(task.id) ? 'error' : _autoRunningTaskIds.has(task.id) ? 'loading' : 'idle';
  const trigger = row.querySelector('[data-act="more"]');
  trigger.setAttribute('aria-label', t('auto.more_menu'));
  trigger.title = t('auto.more_menu');
  row._autoMenuController.refresh();
}

function _autoPaintRunState(task, updates = {}) {
  for (const row of document.querySelectorAll('.auto-row[data-task-id]')) {
    if (row.dataset.taskId === task.id) {
      // Only apply confirmed changes, never overwrite newer edits with the
      // snapshot captured when a long-running dispatch began.
      Object.assign(row._autoTask, updates);
      _autoUpdateCard(row);
    }
  }
}

async function _autoRunNow(task, opts) {
  const personal = !!task.personal_bot;
  const key = personal ? _autoTrialKey(task) : null;
  let intent = personal ? _autoTrialIntents.get(key) : null;
  if ((personal ? intent?.pending : _autoRunningTaskIds.has(task.id)) || !_autoIsTaskOnCurrentDevice(task)) return;
  const reconcile = !!intent;
  if (personal && !intent) {
    intent = {requestId: `req-trial-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`, accepted: false};
    _autoTrialIntents.set(key, intent);
  }
  const owner = _autoAccount(), epoch = _autoViewEpoch;
  const assistantId = window.getAutomationAssistant?.()?.agent_id;
  const current = () => owner === _autoAccount() && epoch === _autoViewEpoch && !document.hidden
    && assistantId === window.getAutomationAssistant?.()?.agent_id
    && (!personal || _autoTrialIntents.get(key) === intent);
  const pending = {};
  if (intent) intent.pending = pending;
  _autoRunFailures.delete(task.id);
  _autoRunningTaskIds.add(task.id);
  _autoPaintRunState(task);
  _autoTrackClick('auto_task_run_now', { task_id: task.id });
  try {
    if (personal && reconcile) {
      const check = await window.cogseed.invoke('personal_bot.reconcile_routine', {routineId: task.id});
      if (!current()) return;
      if (!check || check.ok === false) throw new Error(check?.error || 'reconcile failed');
      const read = await window.cogseed.invoke('personal_bot.routine_runs', {routineId: task.id});
      if (!current()) return;
      if (!read || read.ok === false || read.issues?.length) throw new Error(read?.error || 'routine ledger unreadable');
      const row = read.runs?.find(row => row.runKey === JSON.stringify(['trial', intent.requestId]));
      intent.accepted = !!row?.rootTaskId;
      intent.cid = row?.conversationId;
      uiToast(t(intent.accepted ? 'auto.trial_accepted' : 'personal_bot.routine_awaiting'), {variant:'warning'});
      opts?.afterChange?.();
      return;
    }
    const payload = { taskId: task.id };
    if (personal) payload.requestId = intent.requestId;
    const result = await window.cogseed.invoke('autoTasks.runNow', payload);
    if (!current()) return;
    if (!result || !result.ok) {
      _autoRunFailures.add(task.id);
      const error = result && result.error;
      if (error === 'requirements_not_ready') { await _autoShowRequirementIssues(result.items); return; }
      const label = personal && error === 'awaiting_reconciliation' ? 'personal_bot.routine_awaiting'
        : error === 'already_running' ? 'auto.run_already_running'
        : error === 'device_mismatch' ? 'auto.run_device_mismatch'
        : error === 'recipient_unavailable' ? 'auto.run_recipient_unavailable' : 'auto.run_failed';
      uiToast(t(label), { variant: 'error' });
      return;
    }
    if (personal) { intent.accepted = true; intent.cid = result.cid; }
    else {
      task.last_manual_run_at = new Date().toISOString();
      _autoPaintRunState(task, { last_manual_run_at: task.last_manual_run_at });
    }
    opts?.afterChange?.();
    if (result.cid) {
      if (typeof loadConversations === 'function') await loadConversations().catch(err => _autoLog.warn('reload after manual run failed', err));
      if (current()) setView('conversation', result.cid);
    } else uiToast(t(personal ? 'auto.trial_accepted' : 'auto.run_delivered'), { variant: 'success' });
  } catch (err) {
    if (!current()) return;
    _autoRunFailures.add(task.id);
    _autoLog.warn('manual run failed', err);
    uiToast(t(personal ? 'personal_bot.routine_awaiting' : 'auto.run_failed'), { variant: 'error' });
  } finally {
    if (!intent || intent.pending === pending) {
      if (intent) { intent.pending = null; intent.presented = true; }
      if (owner === _autoAccount() && epoch === _autoViewEpoch) _autoRunningTaskIds.delete(task.id);
      if (current()) _autoPaintRunState(task);
    }
  }
}

async function _autoNewTrial(task, opts) {
  const key = _autoTrialKey(task), intent = _autoTrialIntents.get(key);
  if (!intent?.presented || intent.pending || typeof uiConfirm !== 'function') return;
  const epoch=_autoViewEpoch, owner=_autoAccount(), assistantId=window.getAutomationAssistant?.()?.agent_id;
  if (!await uiConfirm(t('auto.trial_new_confirm')).catch(()=>false)) return;
  if (epoch!==_autoViewEpoch || owner!==_autoAccount() || assistantId!==window.getAutomationAssistant?.()?.agent_id || _autoTrialIntents.get(key)!==intent) return;
  _autoTrialIntents.delete(key);
  return _autoRunNow(task, opts);
}

function _autoCachedTaskConversations(taskId) {
  if (typeof conversations === 'undefined' || !Array.isArray(conversations)) return [];
  return conversations.filter((c) => c && c.origin_auto_task_id === taskId);
}

// Prefer the authoritative batch/page total. The shared `conversations`
// array remains a fallback for the brief interval before counts arrive.
function _autoCountConvsForTask(taskId) {
  const page = _autoTaskConversationPages.get(taskId);
  if (page && page.initialized) return Math.max(0, Number(page.total) || 0);
  if (_autoTaskConversationCounts.has(taskId)) {
    return Math.max(0, Number(_autoTaskConversationCounts.get(taskId)) || 0);
  }
  return _autoCachedTaskConversations(taskId).length;
}

async function _autoLoadTaskConversationCounts(taskIds) {
  const ids = Array.from(new Set((Array.isArray(taskIds) ? taskIds : [])
    .map((id) => String(id || ''))
    .filter(Boolean)));
  if (!ids.length) return;
  try {
    const res = await window.cogseed.invoke('conversations.autoTaskCounts', { task_ids: ids });
    if (!res || res.ok === false) throw new Error(res?.error || 'auto task conversation count failed');
    const counts = (res.counts && typeof res.counts === 'object') ? res.counts : {};
    for (const taskId of ids) {
      const total = Math.max(0, Number(counts[taskId]) || 0);
      const page = _autoTaskConversationPages.get(taskId);
      // A changed total means the existing offset belongs to an older index
      // snapshot. Drop it so the next expansion starts from the correct head.
      if (page && page.initialized && page.total !== total) {
        _autoTaskConversationPages.delete(taskId);
      }
      _autoTaskConversationCounts.set(taskId, total);
    }
  } catch (err) {
    _autoLog.warn('load task conversation counts failed', err);
  }
}

function _autoTaskConversationPage(taskId) {
  let page = _autoTaskConversationPages.get(taskId);
  if (!page) {
    page = {
      items: [],
      total: _autoCountConvsForTask(taskId),
      nextOffset: 0,
      initialized: false,
      loading: null,
    };
    _autoTaskConversationPages.set(taskId, page);
  }
  return page;
}

function _autoMergeConversationRows(existing, incoming) {
  const byCid = new Map();
  for (const row of Array.isArray(existing) ? existing : []) {
    if (row && row.conversation_id) byCid.set(row.conversation_id, row);
  }
  for (const row of Array.isArray(incoming) ? incoming : []) {
    if (row && row.conversation_id) byCid.set(row.conversation_id, row);
  }
  return Array.from(byCid.values());
}

function _autoMergeIntoConversationCache(rows) {
  if (!Array.isArray(rows) || !rows.length || typeof conversations === 'undefined') return;
  if (typeof _appendConversationSlice === 'function') {
    _appendConversationSlice(rows);
    return;
  }
  conversations = _autoMergeConversationRows(
    Array.isArray(conversations) ? conversations : [],
    rows,
  );
}

async function _autoLoadTaskConversationPage(taskId, append = false) {
  const page = _autoTaskConversationPage(taskId);
  if (page.loading) return page.loading;
  if (append && (!page.initialized || page.nextOffset === null)) return page;
  const offset = append ? page.nextOffset : 0;
  const run = (async () => {
    const res = await window.cogseed.invoke('conversations.list', {
      mode: 'auto_task',
      task_id: taskId,
      offset,
    });
    if (!res || res.ok === false) throw new Error(res?.error || 'auto task conversation page failed');
    const rows = Array.isArray(res.conversations) ? res.conversations : [];
    page.items = append ? _autoMergeConversationRows(page.items, rows) : rows;
    page.total = Math.max(0, Number(res.total) || 0);
    const next = res.next_offset === null ? null : Number(res.next_offset);
    page.nextOffset = Number.isSafeInteger(next) && next >= 0 ? next : null;
    page.initialized = true;
    _autoTaskConversationCounts.set(taskId, page.total);
    _autoMergeIntoConversationCache(rows);
    return page;
  })();
  page.loading = run;
  try {
    return await run;
  } finally {
    if (page.loading === run) page.loading = null;
  }
}

function _autoRefreshTaskConvsChrome(taskId, container) {
  if (!container) return;
  const row = container.closest('.auto-row');
  if (!row) return;
  const count = _autoCountConvsForTask(taskId);
  const label = t('auto.task_convs', { n: count });
  const head = row.querySelector('.auto-row-convs-head');
  if (head) head.textContent = label;
  const expandBtn = row.querySelector('[data-act="expand"]');
  if (expandBtn) expandBtn.setAttribute('aria-label', label);
}

/** Render the list of conversations spawned by this task into the given
 *  container. Reuses the shared conversation row renderer so streaming dots
 *  and delete behave the same as the sidebar, while hiding pin controls in
 *  this execution-history surface. */
function _autoRenderTaskConvs(taskId, container) {
  if (!container) return;
  _autoRefreshTaskConvsChrome(taskId, container);
  const page = _autoTaskConversationPages.get(taskId);
  if (!page || !page.initialized) {
    container.innerHTML = `<div class="muted auto-row-convs-empty">${escapeHtml(t('chat.loading'))}</div>`;
    _autoLoadTaskConversationPage(taskId).then(() => {
      if (container.isConnected) _autoRenderTaskConvs(taskId, container);
    }).catch((err) => {
      _autoLog.warn('load task conversations failed', err);
      if (container.isConnected) {
        container.innerHTML = `<div class="muted auto-row-convs-empty">${escapeHtml(t('auto.load_failed', { reason: err?.message || err }))}</div>`;
      }
    });
    return;
  }
  const matches = page.items;
  if (!matches.length) {
    container.innerHTML = `<div class="muted auto-row-convs-empty">${escapeHtml(t('auto.no_convs'))}</div>`;
    return;
  }
  let html = (typeof _renderConversationTimeBucketList === 'function')
    ? _renderConversationTimeBucketList(matches, { nested: true, hidePin: true, bucketScope: `auto:${taskId}` })
    : matches
        .slice()
        .sort((a, b) => {
          const ta = a.last_active_at || a.updated_at || a.created_at || '';
          const tb = b.last_active_at || b.updated_at || b.created_at || '';
          return tb.localeCompare(ta);
        })
        .map((c) => _renderConversationSidebarItem(c, { nested: true, hidePin: true }))
        .join('');
  if (page.nextOffset !== null) {
    html += uiButton({ label: t('sidebar.load_more_conversations'), role: 'ghost', size: 'sm', className: 'conversation-list-load-more', attrs: { 'data-auto-task-convs-more': '1' } });
  }
  container.innerHTML = html;
  if (typeof _bindConversationSidebarItems === 'function') {
    _bindConversationSidebarItems(container, {
      selector: '.conv-item',
      onBucketToggle: () => _autoRenderTaskConvs(taskId, container),
      async afterSave(updated) {
        if (!updated || !updated.conversation_id) return;
        page.items = page.items.map((item) => (
          item && item.conversation_id === updated.conversation_id
            ? { ...item, ...updated }
            : item
        ));
        _autoRenderTaskConvs(taskId, container);
      },
      async afterDelete(cid) {
        const previousLength = page.items.length;
        page.items = page.items.filter((item) => item && item.conversation_id !== cid);
        if (page.items.length !== previousLength) {
          page.total = Math.max(0, page.total - 1);
          if (page.nextOffset !== null) {
            page.nextOffset = Math.max(page.items.length, page.nextOffset - 1);
          }
          _autoTaskConversationCounts.set(taskId, page.total);
        }
        _autoRenderTaskConvs(taskId, container);
      },
    });
  }
  const more = container.querySelector('[data-auto-task-convs-more="1"]');
  if (more) {
    more.addEventListener('click', async (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (more.disabled) return;
      more.disabled = true;
      try {
        await _autoLoadTaskConversationPage(taskId, true);
        if (container.isConnected) _autoRenderTaskConvs(taskId, container);
      } catch (err) {
        _autoLog.warn('load more task conversations failed', err);
        if (more.isConnected) more.disabled = false;
      }
    });
  }
  if (typeof _refreshAllConvBadges === 'function') _refreshAllConvBadges();
}

function _refreshAutoExpandedTaskConvs() {
  const rows = document.querySelectorAll('.auto-row.is-expanded[data-task-id]');
  for (const row of rows) {
    const taskId = row.dataset.taskId;
    const list = row.querySelector('.auto-row-convs-list');
    if (taskId && list) _autoRenderTaskConvs(taskId, list);
  }
}

// Business actions only; the shared dropdown owns the shell and interaction.
function _autoTaskMenuItems(task, opts) {
  const running = _autoRunningTaskIds.has(task.id);
  const trial = task.personal_bot && _autoTrialIntents.get(_autoTrialKey(task));
  return [
    { label: t(running ? 'auto.running_now' : trial ? 'auto.trial_reconcile' : 'auto.run_now'), loading: running,
      disabled: !_autoIsTaskOnCurrentDevice(task),
      attrs: { 'data-act': 'run-now', title: t(_autoIsTaskOnCurrentDevice(task) ? 'auto.run_now_hint' : 'auto.run_device_mismatch') },
      onClick: () => _autoRunNow(task, opts) },
    ...(trial?.presented ? [{label:t('auto.trial_new'),disabled:running,onClick:()=>_autoNewTrial(task,opts)}] : []),
    { label: t('auto.edit_btn'), attrs: { 'data-action': 'edit' },
      onClick: () => opts?.onEdit?.(task) },
    { label: t(task.enabled ? 'auto.disable_btn' : 'auto.enable_btn'), attrs: { 'data-action': 'toggle-enabled' },
      onClick: async () => {
        try {
          const res = await window.cogseed.invoke('autoTasks.setEnabled', { taskId: task.id, enabled: !task.enabled });
          if (res && res.ok === false && res.error === 'requirements_not_ready') {
            await _autoShowRequirementIssues(res.items);
            return;
          }
          if (!res || !res.ok || !res.task) throw new Error('toggle rejected');
          Object.assign(task, res.task);
          _autoPaintRunState(task, res.task);
          opts?.afterChange?.();
        } catch (err) { _autoLog.warn('toggle failed', err); uiToast(t('auto.update_failed'), { variant: 'error' }); }
      } },
    { label: t('auto.delete_btn'), danger: true, separatorBefore: true, attrs: { 'data-action': 'delete' },
      onClick: async () => {
        if (!(await uiConfirm(t('auto.delete_confirm')))) return;
        try {
          const res = await window.cogseed.invoke('autoTasks.delete', { taskId: task.id });
          if (!res || !res.deleted) throw new Error('delete rejected');
          opts?.afterChange?.();
        } catch (err) { await uiAlert(t('auto.delete_failed', { reason: err?.message || err })); }
      } },
  ];
}

// ─── Empty-state templates ────────────────────────────────────────
//
// When the global tab has zero tasks, the plain "no tasks" line is
// replaced by a starter grid. Each template pre-fills the create form
// (seed text + schedule + optional title); the user still confirms and
// saves, so nothing is written until they submit. Schedule shapes are
// limited to the four supported `Schedule` types — "workday" style
// cadences fall back to `daily` (fires on weekends too), and the card
// label is rendered from the real schedule via `_autoFormatSummary` so
// it never overstates the cadence. Text lives in i18n; icons come from
// the shared `icons.js` catalog.
const _AUTO_TEMPLATES = [
  { id: 'tech_news',     icon: 'globe',          schedule: { type: 'daily',   hour: 8,  minute: 30 } },
  { id: 'daily_wrapup',  icon: 'clipboard-list', schedule: { type: 'daily',   hour: 18, minute: 0  } },
  { id: 'meeting_prep',  icon: 'presentation',   schedule: { type: 'daily',   hour: 8,  minute: 45 } },
  // Post-meeting counterpart to `meeting_prep`: it reads the transcripts a connected meeting
  // connector can access, so it runs after the workday rather than before it.
  { id: 'meeting_digest', icon: 'clipboard-list', schedule: { type: 'daily',   hour: 19, minute: 0  } },
  { id: 'weekly_report', icon: 'file-text',      schedule: { type: 'weekly',  weekday: 5, hour: 17, minute: 30 } },
  { id: 'project_health',icon: 'zap',            schedule: { type: 'daily',   hour: 10, minute: 0  } },
  { id: 'monthly_admin', icon: 'star',           schedule: { type: 'monthly', day: 25, hour: 10, minute: 0  } },
  { id: 'blank',         icon: 'plus',           schedule: null },
];

// ─── S5：Hub 任务模板 ─────────────────────────────────────────────────
// 平台模板与内置示例同一组、不打来源标签（FR-003）；未登录 / Hub 不支持 / 断网
// 只影响平台模板，内置的 7 个示例照常可用（FR-034）。

let _taskTplState = {
  loaded: false, loading: false, items: [], signedOut: false, hidden: false, fromCache: false, error: null,
};
/** 从 Hub 模板打开的新建表单上下文；普通新建为 null。 */
let _taskTplCtx = null;

function _autoNewRequestId() {
  const rnd = (crypto && typeof crypto.randomUUID === 'function')
    ? crypto.randomUUID().replace(/-/g, '').slice(0, 16)
    : Math.random().toString(36).slice(2, 18);
  return rnd;
}

async function _ensureTaskTemplates(force) {
  if (_taskTplState.loading || (_taskTplState.loaded && !force)) return;
  _taskTplState.loading = true;
  let next;
  try {
    const res = await window.cogseed.invoke('templates.catalog.list', { type: 'task' });
    next = {
      loaded: true, loading: false,
      items: Array.isArray(res && res.items) ? res.items : [],
      signedOut: !!(res && res.signed_out),
      hidden: !!(res && res.hidden),
      fromCache: !!(res && res.from_cache),
      error: (res && res.error) || null,
    };
  } catch (err) {
    next = {
      loaded: true, loading: false, items: [], signedOut: false, hidden: false,
      fromCache: false, error: (err && err.message) || 'network',
    };
  }
  _taskTplState = next;
  const tplEl = document.getElementById('auto-templates');
  if (tplEl && !tplEl.hidden) _autoRenderTemplates(tplEl, { compact: tplEl.classList.contains('is-compact') });
}

/** Hub 错误归类 → 文案（contracts/client-hub-templates.md §3）。`not_supported` 不在这张表里：
 *  旧版 Hub 直接把平台入口藏起来，内置示例照常可用（FR-080）。 */
function _autoHubErrorText(code) {
  switch (code) {
    case 'signed_out': return t('auto.hub_login_hint');
    case 'offline': return t('auto.hub_offline');
    case 'forbidden': return t('auto.hub_forbidden');
    case 'not_found':
    case 'disabled': return t('auto.hub_tpl_gone');
    case 'invalid_template': return t('auto.hub_tpl_invalid');
    default: return t('auto.hub_error');
  }
}

function _autoHubNoteHtml() {
  const st = _taskTplState;
  if (st.hidden) return '';
  let text = '';
  if (st.signedOut) text = _autoHubErrorText('signed_out');
  else if (st.error && st.fromCache) text = t('auto.hub_cached_with_reason', { reason: _autoHubErrorText(st.error) });
  else if (st.error) text = _autoHubErrorText(st.error);
  if (!text) return '';
  return `<p class="auto-hub-note" data-auto-hub-note="${escapeHtml(st.error || (st.signedOut ? 'signed_out' : 'cached'))}">${escapeHtml(text)}</p>`;
}

/** 模板卡片结构：本地起始模板与 Hub 模板共用一份，避免每个来源各写一份
 *  原生按钮。新增模板来源时复用本函数，不要再复制 `<button>` 字面量。 */
function _autoTemplateCardHtml(options) {
  const value = options || {};
  const iconHtml = (name, cls) => (typeof uiIconHtml === 'function' ? uiIconHtml(name, cls) : '');
  const extraClass = value.className ? ` ${value.className}` : '';
  return `<button type="button" class="auto-tpl-card ui-resource-card${extraClass}" data-auto-tpl="${escapeHtml(value.id)}"${value.disabled ? ' disabled' : ''}>`
    + `<span class="auto-tpl-card-ico">${iconHtml(value.icon, 'auto-tpl-ico')}</span>`
    + `<span class="auto-tpl-card-body">`
    + `<span class="auto-tpl-card-name">${value.name}</span>`
    + `<span class="auto-tpl-card-desc">${value.desc}</span>`
    + value.meta
    + `</span></button>`;
}

function _autoHubCardsHtml() {
  const st = _taskTplState;
  if (st.hidden || !st.items.length) return '';
  return st.items.map((tpl) => {
    const id = String(tpl.template_id || '');
    const name = escapeHtml(tpl.name || id);
    const desc = escapeHtml(tpl.summary || '');
    const blockedText = tpl.creatable === false
      ? (tpl.blocked_reason === 'disabled' ? t('auto.hub_tpl_gone')
        : (tpl.blocked_reason === 'client_too_old' || tpl.blocked_reason === 'invalid_template'
          ? t('auto.hub_tpl_needs_update')
          : t('auto.hub_unusable')))
      : '';
    const meta = blockedText
      ? `<span class="auto-tpl-card-meta">${escapeHtml(blockedText)}</span>`
      : '<span class="auto-tpl-card-meta is-placeholder" aria-hidden="true">&nbsp;</span>';
    return _autoTemplateCardHtml({
      id: `hub:${id}`,
      icon: 'clipboard-list',
      name,
      desc,
      meta,
      disabled: tpl.creatable === false,
    });
  }).join('');
}

/** Open the create dialog and pre-fill it from a starter template.
 *  Always stays in create mode (never touches `_autoEditingTaskId`), so
 *  the eventual submit creates a brand-new task rather than editing one. */
function _autoApplyTemplate(tplId) {
  if (typeof tplId === 'string' && tplId.startsWith('hub:')) {
    void _autoApplyHubTemplate(tplId.slice(4));
    return;
  }
  const tpl = _AUTO_TEMPLATES.find((x) => x && x.id === tplId) || null;
  // Blank (and any unknown id) → plain create form, no pre-fill.
  openAutoTaskDialog({});
  if (!tpl || tpl.id === 'blank' || !tpl.schedule) return;

  _autoSetComposerValue(t('auto.tpl.' + tpl.id + '.seed'));
  const titleInput = document.getElementById('auto-title-input');
  if (titleInput) {
    titleInput.value = t('auto.tpl.' + tpl.id + '.title');
    if (typeof window.enforceNameLimitOnControl === 'function') window.enforceNameLimitOnControl(titleInput);
  }
  const s = tpl.schedule;
  if (_autoFreqSel) _autoFreqSel.setValue(s.type);
  _autoSyncFreqRows(s.type);
  if (_autoHourSel) _autoHourSel.setValue(String(s.hour));
  if (_autoMinuteSel) _autoMinuteSel.setValue(String(s.minute));
  if (s.type === 'weekly' && _autoWeekdaySel) _autoWeekdaySel.setValue(String(s.weekday));
  if (s.type === 'monthly' && _autoMonthlyDaySel) _autoMonthlyDaySel.setValue(String(s.day));
  _autoTrackClick('auto_template_pick', { template_id: tpl.id });
}

// ─── S5：从 Hub 任务模板新建 ───────────────────────────────────────────

const _AUTO_FILL_RE = /【[^】]*】/g;

function _autoHubFillLabel(tpl, id) {
  const fill = (Array.isArray(tpl && tpl.fill_ins) ? tpl.fill_ins : []).find((item) => item && item.id === id);
  if (!fill) return id;
  const lang = typeof getLang === 'function' ? getLang() : 'zh';
  return (String(lang).startsWith('en') && fill.label_en) || fill.label_zh || id;
}

/** Hub wire format uses {{id}}; the editor and its validation use the visible 【label】 token. */
function _autoTemplateDisplayText(tpl, value) {
  return String(value || '').replace(/\{\{\s*([A-Za-z0-9_-]+)\s*\}\}/g, (_, id) => `【${_autoHubFillLabel(tpl, id)}】`);
}

function _autoFillIns(text) {
  const out = [];
  const src = String(text || '');
  _AUTO_FILL_RE.lastIndex = 0;
  let m;
  while ((m = _AUTO_FILL_RE.exec(src))) {
    const label = m[0].slice(1, -1);
    if (label && !out.includes(label)) out.push(label);
  }
  return out;
}

/** 把光标/选区落到第一处留空上，让用户直接改（不弹二次确认）。 */
function _autoSelectFillIn(ta, label) {
  if (!ta || !label) return;
  const src = String(ta.value || '');
  const at = src.indexOf('【' + label + '】');
  if (at < 0) { ta.focus(); return; }
  ta.focus();
  ta.setSelectionRange(at, at + label.length + 2);
}

function _autoRenderTemplateRisk() {
  const ta = document.getElementById('auto-task-input');
  if (!ta) return;
  const host = ta.closest('.auto-composer') || ta.parentElement;
  if (!host) return;
  let el = document.getElementById('auto-hub-risk');
  if (!el) {
    el = document.createElement('p');
    el.id = 'auto-hub-risk';
    el.className = 'auto-hub-risk';
    el.setAttribute('aria-live', 'polite');
    host.appendChild(el);
  }
  const risk = (_taskTplCtx && _taskTplCtx.risk) || [];
  el.hidden = !risk.length;
  el.textContent = risk.length
    ? t('auto.hub_risk', { count: risk.length }) + risk.slice(0, 3).map((r) => '「' + String(r.text || '') + '」').join('')
    : '';
}

async function _autoApplyHubTemplate(templateId) {
  let res = null;
  try {
    res = await window.cogseed.invoke('templates.catalog.detail', { type: 'task', template_id: templateId });
  } catch (err) {
    res = null;
  }
  if (!res || !res.ok) {
    const code = (res && (res.error || res.code)) || 'server_error';
    if (code === 'not_found' || code === 'disabled') {
      // 模板在列表里已经没了：刷新目录，别让用户对着下架卡片反复点。
      void _ensureTaskTemplates(true);
      await uiAlert(t('auto.hub_tpl_gone'));
      return;
    }
    await uiAlert(code === 'invalid_template' ? t('auto.tpl_client_too_old') : _autoHubErrorText(code));
    return;
  }
  if (res.creatable === false && res.blocked_reason === 'disabled') {
    // detail/content remain readable after withdrawal, but must not seed a new task.
    void _ensureTaskTemplates(true);
    await uiAlert(t('auto.hub_tpl_gone'));
    return;
  }
  if (res.blocked_reason === 'client_too_old' || res.blocked_reason === 'invalid_template') {
    await uiAlert(t('auto.tpl_client_too_old'));
    return;
  }
  if (res.blocked_reason === 'content_too_long') { await uiAlert(t('auto.tpl_too_long')); return; }
  const tpl = res.template || {};
  const content = _autoTemplateDisplayText(tpl, tpl.content);
  openAutoTaskDialog({});
  _taskTplCtx = { template: tpl, risk: Array.isArray(res.risk) ? res.risk : [], requestId: _autoNewRequestId() };
  _autoCurrentRecipient = tpl.execution_agent
    ? { kind: 'agent', id: tpl.execution_agent.id, name: tpl.execution_agent.id }
    : { kind: 'commander' };
  _repaintAutoRecipientChip();
  // 内容与标签：先 chips 后正文；提交时 chatUseMessagePartsFromText 会解析回 message_parts。
  const parts = [
    ...(tpl.skills || []).map((r) => ({
      type: 'use', kind: r.kind === 'agent' ? 'agent' : 'skill', id: r.id, name: r.id,
    })),
    { type: 'text', text: content },
  ];
  const text = (typeof chatUseTextFromMessageParts === 'function')
    ? chatUseTextFromMessageParts(parts)
    : content;
  _autoSetComposerValue(text || content);
  const titleInput = document.getElementById('auto-title-input');
  if (titleInput) {
    titleInput.value = _autoTemplateDisplayText(tpl, tpl.title);
    if (typeof window.enforceNameLimitOnControl === 'function') window.enforceNameLimitOnControl(titleInput);
  }
  const sched = tpl.schedule || { type: 'daily', hour: 9, minute: 0 };
  if (_autoFreqSel) _autoFreqSel.setValue(sched.type || 'daily');
  _autoSyncFreqRows(sched.type || 'daily');
  if (Number.isInteger(sched.hour) && _autoHourSel) _autoHourSel.setValue(String(sched.hour));
  if (Number.isInteger(sched.minute) && _autoMinuteSel) _autoMinuteSel.setValue(String(sched.minute));
  if (sched.type === 'weekly' && _autoWeekdaySel) _autoWeekdaySel.setValue(String(sched.weekday));
  if (sched.type === 'monthly' && _autoMonthlyDaySel) _autoMonthlyDaySel.setValue(String(sched.day));
  if (sched.type === 'one_time') {
    // 单次模板由用户重选日期（P7）；不给默认值，避免沿用模板里的过期时间。
    const dateInput = document.getElementById('auto-date-input');
    if (dateInput) dateInput.value = '';
  }
  _autoRenderTemplateRisk();
  _autoTrackClick('auto_template_pick', { template_id: 'hub:' + templateId });
}

/** Hub 任务模板的执行前门：留空 → Agent / Skill 依赖 → 来源字段。
 *  连接器能力属于执行 Agent，不是定时任务模板自己的引用或创建门禁。
 *  返回 `null` 表示用户取消；返回 `{}` 表示普通（手建）任务。 */
async function _autoTaskTemplateGate(type, content, ta, dateInput, hm, useSelections, recipient) {
  const ctx = _taskTplCtx;
  if (!ctx) return {};
  const tpl = ctx.template || {};

  // 映射层已把 `{{id}}` 转成【label】；只拦模板声明过的标签，避免用户正文里的普通【…】被误判。
  const declaredFillLabels = Array.isArray(tpl.fill_ins)
    ? tpl.fill_ins.map((f) => (f && (f.label_zh || f.id)) || '').filter(Boolean)
    : [];
  const left = _autoFillIns(content)
    .filter((label) => declaredFillLabels.length === 0 || declaredFillLabels.includes(label));
  if (left.length) {
    _autoSetFormError(t('auto.fill_required', { label: left[0] }), ta);
    _autoSelectFillIn(ta, left[0]);
    return null;
  }
  if (type === 'one_time') {
    const raw = dateInput ? String(dateInput.value || '').trim() : '';
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
    const target = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), hm.hour, hm.minute, 0, 0) : null;
    if (!target || Number.isNaN(target.getTime())) {
      _autoSetFormError(t('auto.pick_date'), dateInput);
      if (dateInput) dateInput.focus();
      return null;
    }
    if (target.getTime() <= Date.now()) {
      _autoSetFormError(t('auto.pick_future_date'), dateInput);
      if (dateInput) dateInput.focus();
      return null;
    }
  }

  // Requirements are derived from the controls as saved, not from the
  // original template. Removing a chip or switching back to Commander must
  // remove that dependency from future execution checks (FR-038).
  const selections = Array.isArray(useSelections) ? useSelections : [];
  const selectedDependencyKeys = new Set(selections
    .filter((s) => s && (s.kind === 'skill' || s.kind === 'agent'))
    .map((s) => `${s.kind}:${String(s.id || s.name || '')}`));
  const executionAgent = tpl.execution_agent && recipient && recipient.kind === 'agent'
    && String(recipient.id || '') === String(tpl.execution_agent.id || '')
    ? tpl.execution_agent
    : null;
  let refs = [
    ...(executionAgent ? [executionAgent] : []),
    ...(tpl.skills || []).filter((r) => selectedDependencyKeys.has(`${r.kind === 'agent' ? 'agent' : 'skill'}:${String(r.id || '')}`)),
  ];
  const resolve = async () => {
    const res = await window.cogseed.invoke('templates.refs.resolve', { refs });
    return { items: (res && res.items) || [] };
  };
  let resolved = await resolve();
  const what = t('auto.what_task');

  // 客户端不认识的引用（未知 kind / 可用性）：去掉会掩盖问题，只能提示更新客户端。
  const unknown = resolved.items.filter((i) => i.state === 'unknown');
  if (unknown.length) {
    _autoSetFormError(t('auto.req_unknown_client'), ta);
    return null;
  }

  const split = window.TemplateInstall.splitResolution(resolved.items);
  if (split.toInstall.length && typeof navigator !== 'undefined' && navigator.onLine === false) {
    // 需要下载依赖但已经断网：说清楚要联网，别让进度条空转。
    _autoSetFormError(t('auto.need_online'), ta);
    return null;
  }
  if (split.unavailable.length) {
    const choice = await window.TemplateInstall.confirmDropUnavailable(split.unavailable, { what });
    if (choice !== 'drop') return null;
    const dropRefs = new Set(split.unavailable.map((u) => `${u.ref.kind}:${u.ref.id}`));
    refs = refs.filter((r) => !dropRefs.has(`${r.kind}:${r.id}`));
    resolved = await resolve();
  }
  if (split.toInstall.length) {
    await window.TemplateInstall.installAndCreate({
      toInstall: split.toInstall,
      what,
      onCreate: async () => { resolved = await resolve(); },
    });
    resolved = await resolve();
    const stillMissing = resolved.items.filter((i) => i.state === 'needs_fetch' || i.state === 'missing');
    if (stillMissing.length) {
      _autoSetFormError(t('auto.install_incomplete'), ta);
      return null;
    }
  }

  return {
    template_origin: {
      template_id: String(tpl.template_id || ''),
      version: String(tpl.version || ''),
      request_id: ctx.requestId,
    },
    requirements: {
      ...(executionAgent ? { agent: executionAgent } : {}),
      // The persisted field keeps its historical name, but the frozen Hub
      // contract also allows extra Agent refs here.
      skills: refs.filter((r) => r !== executionAgent),
    },
  };
}

function _autoBindPageActions(container) {
  if (!container) return;
  container.querySelectorAll('[data-auto-page-action]').forEach((button) => {
    if (button.dataset.bound === '1') return;
    button.dataset.bound = '1';
    button.addEventListener('click', () => {
      const action = button.dataset.autoPageAction;
      if (action === 'retry') loadAutoList(true);
      else if (action === 'create') openAutoTaskDialog({});
    });
  });
}

function _autoRenderPageHeader(count = _autoTasks.length) {
  const root = document.getElementById('auto-page-header');
  if (!root || typeof uiPageHeader !== 'function') return;
  const shouldRestoreActionFocus = root.contains(document.activeElement);
  root.innerHTML = uiPageHeader({
    title: t('auto.title'),
    meta: [window.getAutomationAssistant?.()?.name, count > 0 ? t('auto.task_count', { n: count }) : ''].filter(Boolean).join(' · '),
    actions: [{
      label: t('auto.add_btn'),
      icon: 'plus',
      attrs: { 'data-auto-page-action': 'create' },
    }],
  });
  _autoBindPageActions(root);
  if (typeof hydrateUiIcons === 'function') hydrateUiIcons(root);
  if (shouldRestoreActionFocus) root.querySelector('[data-auto-page-action="create"]')?.focus();
}

function _autoRenderPageState(state) {
  const container = document.getElementById('auto-page-state');
  if (!container) return;
  _autoPageState = state;
  window.renderAssistantAutomationNavigation?.(state === 'list' ? _autoTasks : [], state);
  container.className = `auto-page-state auto-page-state--${state}`;
  container.hidden = state === 'list';
  if (state === 'loading') {
    container.innerHTML = `<div class="auto-loading-state" role="status"><span class="auto-loading-state__spinner" aria-hidden="true"></span><span>${escapeHtml(t('auto.loading'))}</span></div>`;
  } else if (state === 'error') {
    container.innerHTML = `<section class="auto-error-state"><div class="auto-error-state__icon" aria-hidden="true">${typeof uiIconHtml === 'function' ? uiIconHtml('warning', '') : ''}</div><h3>${escapeHtml(t('auto.load_failed_title'))}</h3><p>${escapeHtml(t('auto.load_failed_hint'))}</p>${uiButton({ label: t('common.retry'), role: 'secondary', icon: 'refresh', attrs: { 'data-auto-page-action': 'retry' } })}</section>`;
  } else if (state === 'empty') {
    container.innerHTML = uiEmptyState({
      kind: 'actionable',
      icon: 'clock',
      title: t('auto.empty_title'),
      hint: t('auto.empty_subtitle'),
      action: {
        label: t('auto.add_btn'),
        role: 'primary',
        icon: 'plus',
        attrs: { 'data-auto-page-action': 'create' },
      },
    });
  } else {
    container.innerHTML = '';
  }
  _autoBindPageActions(container);
  if (typeof hydrateUiIcons === 'function') hydrateUiIcons(container);
}

/** Render the starter-template grid into `container`.
 *  `compact` (tasks already exist) changes spacing only. The actionable empty
 *  state is rendered separately, so template cards remain an independent
 *  "from template" section instead of becoming extra EmptyState actions. */
function _autoRenderTemplates(container, opts = {}) {
  if (!container) return;
  const compact = !!opts.compact;
  const cards = _AUTO_TEMPLATES.map((tpl) => {
    const isBlank = tpl.id === 'blank';
    const name = escapeHtml(t('auto.tpl.' + tpl.id + '.name'));
    const desc = escapeHtml(t('auto.tpl.' + tpl.id + '.desc'));
    const meta = (!isBlank && tpl.schedule)
      ? `<span class="auto-tpl-card-meta">${escapeHtml(_autoFormatSummary({ schedule: tpl.schedule }))}</span>`
      : '<span class="auto-tpl-card-meta is-placeholder" aria-hidden="true">&nbsp;</span>';
    return _autoTemplateCardHtml({
      id: tpl.id,
      icon: tpl.icon,
      name,
      desc,
      meta,
      className: isBlank ? 'is-blank' : '',
    });
  }).join('');
  const head = `<div class="auto-tpl-subhead">${escapeHtml(t('auto.templates_more'))}</div>`;
  container.classList.toggle('is-compact', compact);
  container.innerHTML = head
    + `<div class="auto-tpl-grid ui-resource-grid">${cards}${_autoHubCardsHtml()}</div>`
    + _autoHubNoteHtml();
  if (!_taskTplState.loaded) void _ensureTaskTemplates();
  if (typeof hydrateUiIcons === 'function') hydrateUiIcons(container);
  container.querySelectorAll('[data-auto-tpl]').forEach((btn) => {
    btn.addEventListener('click', () => _autoApplyTemplate(btn.getAttribute('data-auto-tpl')));
  });
}

function _autoClearTaskRows(container) {
  for (const row of container.querySelectorAll('.auto-row')) row._autoMenuController?.destroy();
  container.replaceChildren();
}

// ─── Global auto tab — list rendering + form wiring ────────────────

async function loadAutoList(force) {
  const listEl = document.getElementById('auto-list');
  if (!listEl) return;
  _autoManageReceiptWatch();
  const request = ++_autoListRequest;
  const account = _autoAccount(), epoch = _autoViewEpoch;
  const scope = window.getAutomationAssistant?.() || null;
  const ownerId = scope?.agent_id || '';
  const isCurrent = () => request === _autoListRequest && account === _autoAccount() && epoch === _autoViewEpoch
    && (window.getAutomationAssistant?.()?.agent_id || '') === ownerId;
  _autoRenderPageHeader();
  if (_autoLoadedOnce && !force) return;
  const displayOwner = JSON.stringify([account, ownerId]);
  const keepRows = _autoLoadedOnce && _autoPageState === 'list' && _autoDisplayedOwner === displayOwner;
  if (!keepRows) { _autoRenderPageState('loading'); _autoClearTaskRows(listEl); }
  const tplEl = document.getElementById('auto-templates');
  if (tplEl) tplEl.hidden = true;
  if (scope?.unavailable) {
    _autoTasks = [];
    _autoRenderPageHeader(0);
    _autoRenderPageState(scope.unavailable === 'error' ? 'error' : 'loading');
    return;
  }
  await _refreshAutoSyncNotice();
  // Fetch device ownership before showing manual-run availability.
  await _ensureAutoCurrentDevice();
  if (!isCurrent()) return;
  try {
    const res = await window.cogseed.invoke('autoTasks.list', {});
    if (!isCurrent()) return;
    _autoTasks = ((res && Array.isArray(res.tasks)) ? res.tasks : []).filter(task => {
      if (!ownerId) return true;
      if (scope?.is_default) return !task.personal_bot && !task.project_id
        && (!task.recipient || task.recipient.kind === 'commander');
      const owner = task.personal_bot?.agentId
        || (task.recipient?.kind === 'agent' ? task.recipient.id : null);
      return owner === ownerId;
    });
  } catch (err) {
    if (!isCurrent()) return;
    _autoLog.warn('list failed', err);
    if (keepRows) {
      if (typeof uiToast === 'function') uiToast(t('auto.load_failed_hint'), {variant:'warning'});
      return;
    }
    _autoTasks = [];
    _autoLoadedOnce = true;
    _autoRenderPageHeader(0);
    _autoRenderPageState('error');
    return;
  }
  _autoLoadedOnce = true;
  _autoDisplayedOwner = displayOwner;
  const n = _autoTasks.length;
  _autoRenderPageHeader(n);
  // Templates stay reachable at all times: full hero when empty, compact
  // "add from template" strip under the list once tasks exist.
  if (!_autoTasks.length) {
    if (keepRows) _autoClearTaskRows(listEl);
    _autoRenderPageState('empty');
    if (tplEl) {
      _autoRenderTemplates(tplEl, { compact: false });
      tplEl.hidden = false;
    }
    return;
  }
  _autoRenderPageState('list');
  const onEdit = (task) => openAutoTaskDialog({ task });
  const afterChange = () => loadAutoList(true);
  const existing = Array.from(listEl.querySelectorAll('.auto-row[data-task-id]'));
  const sameRows = keepRows && existing.length === _autoTasks.length
    && existing.every((row, index) => row.dataset.taskId === _autoTasks[index].id);
  if (sameRows) {
    for (let index = 0; index < existing.length; index += 1) {
      const row = existing[index], next = _autoTasks[index];
      // Menus close over this same task object; retain it while removing stale optional fields.
      for (const key of Object.keys(row._autoTask)) if (!Object.prototype.hasOwnProperty.call(next, key)) delete row._autoTask[key];
      Object.assign(row._autoTask, next);
      _autoUpdateCard(row);
    }
  } else {
    if (keepRows) _autoClearTaskRows(listEl);
  for (const task of _autoTasks) {
    listEl.appendChild(_autoRenderRow(task, {
      onEdit,
      afterChange,
    }));
  }
  }
  if (tplEl) {
    _autoRenderTemplates(tplEl, { compact: true });
    tplEl.hidden = false;
  }
}

// ─── Project-detail card ─────────────────────────────────────────────────

async function loadProjectAutoList(projectId) {
  const listEl = document.getElementById('project-auto-list');
  const emptyEl = document.getElementById('project-auto-empty');
  const countEl = document.getElementById('project-auto-tab-count');
  if (!listEl) return;
  await _ensureAutoCurrentDevice();
  await _refreshAutoSyncNotice();
  if (!projectId) {
    _autoClearTaskRows(listEl);
    if (emptyEl) emptyEl.style.display = '';
    if (countEl) countEl.textContent = '0';
    return;
  }
  let tasks = [];
  try {
    const res = await window.cogseed.invoke('autoTasks.list', { projectId });
    tasks = (res && Array.isArray(res.tasks)) ? res.tasks : [];
  } catch (err) {
    _autoLog.warn('project list failed', err);
  }
  _autoClearTaskRows(listEl);
  if (countEl) countEl.textContent = String(tasks.length);
  if (!tasks.length) {
    if (emptyEl) emptyEl.style.display = '';
    return;
  }
  if (emptyEl) emptyEl.style.display = 'none';
  // Edit + delete + toggle all happen via the same shared modal / row menu.
  // Edit opens the dialog with the host project pre-bound (locked mode).
  const onEdit = (task) => openAutoTaskDialog({
    task,
    projectId,
    onSaved: () => loadProjectAutoList(projectId),
  });
  const afterChange = () => {
    loadProjectAutoList(projectId);
    if (_autoLoadedOnce) loadAutoList(true).catch(() => {});
  };
  for (const task of tasks) {
    listEl.appendChild(_autoRenderRow(task, {
      onEdit,
      afterChange,
    }));
  }
}

// ─── Inline create / edit form ───────────────────────────────────────────

function _autoFreqOptions() {
  return [
    { value: 'one_time', label: t('auto.freq_one_time') },
    { value: 'daily',    label: t('auto.freq_daily') },
    { value: 'weekly',   label: t('auto.freq_weekly') },
    { value: 'monthly',  label: t('auto.freq_monthly') },
  ];
}

function _autoWeekdayOptions() {
  return [0, 1, 2, 3, 4, 5, 6].map((d) => ({ value: String(d), label: t('auto.weekday.' + d) }));
}

function _autoMonthlyDayOptions() {
  const opts = [];
  for (let d = 1; d <= 30; d++) opts.push({ value: String(d), label: t('auto.day_value', { day: d }) });
  opts.push({ value: '31', label: t('auto.day_last') });
  return opts;
}

/** Project picker options: leading "无" + every project in the cache.
 *  Refreshed on every `openAutoTaskDialog` so newly-created projects appear
 *  without needing a renderer reload. */
function _autoProjectOptions() {
  const opts = [{ value: '', label: t('auto.project_none') }];
  try {
    if (typeof _projectsCache !== 'undefined' && Array.isArray(_projectsCache)) {
      for (const p of _projectsCache) {
        if (p && p.project_id) opts.push({ value: p.project_id, label: p.name || p.project_id });
      }
    }
  } catch (_) { /* ignore */ }
  return opts;
}

function _autoProjectExists(projectId) {
  const pid = String(projectId || '');
  if (!pid) return false;
  try {
    if (typeof _projectsCache !== 'undefined' && Array.isArray(_projectsCache)) {
      return _projectsCache.some((p) => p && p.project_id === pid);
    }
  } catch (_) { /* no project cache in this renderer/test context */ }
  return true;
}

function _autoValidProjectId(projectId) {
  const pid = String(projectId || '');
  return pid && _autoProjectExists(pid) ? pid : '';
}

function _autoHasProjects() {
  try {
    return typeof _projectsCache !== 'undefined'
      && Array.isArray(_projectsCache)
      && _projectsCache.some((p) => p && p.project_id);
  } catch (_) { return false; }
}

function _autoSelectedProjectId() {
  if (_autoLockedProjectId) return _autoValidProjectId(_autoLockedProjectId);
  const projectRow = document.getElementById('auto-row-project');
  const projectRowVisible = projectRow && !projectRow.hidden;
  if (projectRowVisible && _autoProjectSel) return _autoValidProjectId(_autoProjectSel.getValue() || '');
  return _autoEditingTaskId ? _autoValidProjectId(_autoEditingProjectId || '') : '';
}

function _autoRefreshProjectScopedPicker() {
  if (typeof window !== 'undefined' && typeof window.refreshAgentPickerContext === 'function') {
    Promise.resolve(window.refreshAgentPickerContext('auto-recipient-chip')).catch(() => {});
  }
}

function _autoRefreshProjectOptions(removedProjectId = '') {
  const removedPid = String(removedProjectId || '');
  if (removedPid && _autoLockedProjectId === removedPid) _autoLockedProjectId = '';
  if (_autoLockedProjectId && !_autoProjectExists(_autoLockedProjectId)) _autoLockedProjectId = '';
  if (removedPid && _autoEditingProjectId === removedPid) _autoEditingProjectId = '';
  if (_autoEditingProjectId && !_autoProjectExists(_autoEditingProjectId)) _autoEditingProjectId = '';

  const projectRow = document.getElementById('auto-row-project');
  const showProjectRow = !_autoLockedProjectId && _autoHasProjects();
  if (projectRow) projectRow.hidden = !showProjectRow;
  if (_autoProjectSel) {
    const current = _autoProjectSel.getValue() || '';
    _autoProjectSel.setOptions(_autoProjectOptions(), { value: current });
    if (!showProjectRow || !_autoValidProjectId(_autoProjectSel.getValue() || '')) {
      _autoProjectSel.setValue('');
    }
  }
  _autoRefreshProjectScopedPicker();
}

function _autoHourOptions() {
  const opts = [];
  for (let h = 0; h < 24; h++) opts.push({ value: String(h), label: String(h).padStart(2, '0') });
  return opts;
}

function _autoMinuteOptions() {
  const opts = [];
  for (let m = 0; m < 60; m++) opts.push({ value: String(m), label: String(m).padStart(2, '0') });
  return opts;
}

/** Local-date input value (YYYY-MM-DD) from an ISO datetime. Used by the
 *  one_time path to pre-fill the date input. */
function _autoLocalDateInputValue(iso) {
  let d;
  try { d = iso ? new Date(iso) : new Date(); }
  catch { d = new Date(); }
  if (Number.isNaN(d.getTime())) d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function _autoUseToken(ref, kind) {
  if (!ref || !ref.id || typeof _chatUseTokenFor !== 'function') return '';
  return _chatUseTokenFor({
    kind,
    id: String(ref.id),
    name: String(ref.name || ref.id),
  });
}

function _autoComposerValueForTask(task) {
  const extraAgentTokens = task && task.requirements && Array.isArray(task.requirements.skills)
    ? task.requirements.skills
      .filter((ref) => ref && ref.kind === 'agent')
      .map((ref) => _autoUseToken(ref, 'agent'))
      .filter(Boolean)
    : [];
  if (task && Array.isArray(task.message_parts)
      && typeof chatUseTextFromMessageParts === 'function') {
    const structured = chatUseTextFromMessageParts(task.message_parts);
    if (structured) return extraAgentTokens.length ? `${extraAgentTokens.join(' ')} ${structured}` : structured;
  }
  const tokens = [...extraAgentTokens];
  const skill = task && task.skill && (task.skill.id || task.skill.name) ? task.skill : null;
  const connector = task && task.connector && (task.connector.id || task.connector.name) ? task.connector : null;
  const skillToken = _autoUseToken(skill, 'skill');
  const connectorToken = _autoUseToken(connector, 'connector');
  if (skillToken) tokens.push(skillToken);
  if (connectorToken) tokens.push(connectorToken);
  const content = String((task && task.content) || '');
  return tokens.length ? `${tokens.join(' ')}${content ? ` ${content}` : ''}` : content;
}

/** Agent dependency chips belong to template requirements, not task message
 * parts: firing a task must not turn an extra dependency into an invocation. */
function _autoPersistableMessageParts(parts) {
  if (!Array.isArray(parts)) return null;
  const kept = parts.filter((part) => !(part && part.type === 'use' && part.kind === 'agent'));
  return kept.some((part) => part && part.type === 'use') ? kept : null;
}

function _autoSetComposerValue(value) {
  const ta = document.getElementById('auto-task-input');
  if (!ta) return;
  ta.value = String(value || '');
  try { ta.dispatchEvent(new Event('input', { bubbles: true })); } catch (_) {}
  try {
    if (typeof syncChatRichComposerFromTextarea === 'function') syncChatRichComposerFromTextarea(ta);
  } catch (_) {}
}

function _autoReadComposerUseState() {
  const selections = (typeof getChatUseSelections === 'function')
    ? getChatUseSelections('auto')
    : [];
  const toRef = (sel) => sel ? { id: sel.id || sel.name, name: sel.name || sel.id } : null;
  const skill = selections.find((sel) => sel && sel.kind === 'skill') || null;
  const connector = selections.find((sel) => sel && sel.kind === 'connector') || null;
  return {
    skill: toRef(skill),
    connector: toRef(connector),
    selections,
  };
}

function _autoStripComposerUseTokens(value) {
  const text = String(value || '');
  if (typeof _findChatUseTokens !== 'function') return text;
  const tokens = _findChatUseTokens(text);
  if (!tokens.length) return text;
  let out = '';
  let last = 0;
  tokens.forEach((token) => {
    out += text.slice(last, token.start);
    last = token.end;
  });
  out += text.slice(last);
  return out.replace(/[ \t]{2,}/g, ' ').replace(/^[ \t]+|[ \t]+$/g, '');
}

function _autoLinkSelect(api, labelId, ariaLabel, required) {
  const trigger = api && api.el ? api.el.querySelector('.ai-select-trigger') : null;
  if (!trigger) return;
  const valueLabel = api.el.querySelector('.ai-select-label');
  if (valueLabel && api.el.id) valueLabel.id = `${api.el.id}-selected-value`;
  const labelledBy = [labelId, valueLabel && valueLabel.id].filter(Boolean).join(' ');
  if (labelledBy) trigger.setAttribute('aria-labelledby', labelledBy);
  if (ariaLabel) trigger.setAttribute('aria-label', ariaLabel);
  if (required) trigger.setAttribute('aria-required', 'true');
}

function _autoRefreshSelectAccessibility() {
  _autoLinkSelect(_autoFreqSel, 'auto-freq-label', '', true);
  _autoLinkSelect(_autoWeekdaySel, 'auto-weekday-label', '', true);
  _autoLinkSelect(_autoMonthlyDaySel, 'auto-monthly-day-label', '', true);
  _autoLinkSelect(_autoHourSel, 'auto-hour-label', '', true);
  _autoLinkSelect(_autoMinuteSel, 'auto-minute-label', '', true);
  _autoLinkSelect(_autoProjectSel, 'auto-project-label', '', false);
  _autoLinkSelect(_autoRunDeviceSel, 'auto-run-device-label', '', false);
}

function _autoRenderDialogChrome() {
  const closeSlot = document.getElementById('auto-dialog-close-slot');
  const actions = document.getElementById('auto-dialog-actions');
  if (closeSlot && !document.getElementById('auto-dialog-close-btn')) {
    closeSlot.innerHTML = uiIconButton({
      icon: 'x',
      label: t('common.close'),
      attrs: { id: 'auto-dialog-close-btn' },
    });
  }
  if (actions && !document.getElementById('auto-submit-btn')) {
    actions.innerHTML = uiButton({
      label: t('auto.cancel_btn'),
      role: 'secondary',
      attrs: { id: 'auto-dialog-cancel-btn' },
    }) + uiButton({
      label: t(_autoEditingTaskId ? 'auto.save_btn' : 'auto.create_btn'),
      role: 'primary',
      attrs: { id: 'auto-submit-btn' },
    });
  }

  const closeBtn = document.getElementById('auto-dialog-close-btn');
  if (closeBtn) {
    closeBtn.setAttribute('aria-label', t('common.close'));
    closeBtn.setAttribute('title', t('common.close'));
    if (closeBtn.dataset.bound !== '1') {
      closeBtn.dataset.bound = '1';
      closeBtn.addEventListener('click', () => _hideAutoDialog('close'));
    }
  }
  const cancelBtn = document.getElementById('auto-dialog-cancel-btn');
  if (cancelBtn) {
    const label = cancelBtn.querySelector('.ui-button__label');
    if (label) label.textContent = t('auto.cancel_btn');
    if (cancelBtn.dataset.bound !== '1') {
      cancelBtn.dataset.bound = '1';
      cancelBtn.addEventListener('click', () => _hideAutoDialog('cancel'));
    }
  }
  const submitBtn = document.getElementById('auto-submit-btn');
  if (submitBtn) {
    if (submitBtn.dataset.bound !== '1') {
      submitBtn.dataset.bound = '1';
      submitBtn.addEventListener('click', () => _autoSubmitForm());
    }
    if (submitBtn.dataset.busy !== 'true') {
      const label = submitBtn.querySelector('.ui-button__label');
      if (label) label.textContent = t(_autoEditingTaskId ? 'auto.save_btn' : 'auto.create_btn');
    }
  }
}

function _autoSetSubmitBusy(busy) {
  const submitBtn = document.getElementById('auto-submit-btn');
  if (!submitBtn) return;
  submitBtn.dataset.busy = busy ? 'true' : 'false';
  submitBtn.disabled = Boolean(busy);
  submitBtn.classList.toggle('is-loading', Boolean(busy));
  if (busy) submitBtn.setAttribute('aria-busy', 'true');
  else submitBtn.removeAttribute('aria-busy');
  const label = submitBtn.querySelector('.ui-button__label');
  if (label) {
    label.textContent = t(busy
      ? (_autoEditingTaskId ? 'auto.saving' : 'auto.creating')
      : (_autoEditingTaskId ? 'auto.save_btn' : 'auto.create_btn'));
  }
}

function _autoSetFormError(message, target) {
  const error = document.getElementById('auto-dialog-error');
  const candidates = [
    document.getElementById('auto-task-input'),
    document.getElementById('auto-date-input'),
  ].filter(Boolean);
  candidates.forEach((control) => {
    control.removeAttribute('aria-invalid');
    if (control.getAttribute('aria-describedby') === 'auto-dialog-error') {
      control.removeAttribute('aria-describedby');
    }
  });
  if (!error) return;
  const text = String(message || '').trim();
  error.textContent = text;
  error.hidden = !text;
  if (!text || !target) return;
  target.setAttribute('aria-invalid', 'true');
  target.setAttribute('aria-describedby', 'auto-dialog-error');
  if (typeof target.focus === 'function') target.focus();
}


function _mountAutoForm() {
  const panel = document.getElementById('panel-auto');
  if (!panel) return;

  // Recipient chip wiring (chip click → picker; `@` keystroke in textarea →
  // picker). The same helper used by the three sticky composers; safe to
  // call multiple times — guarded by dataset.bound flags on the DOM nodes.
  if (typeof bindRecipientAnchor === 'function') {
    bindRecipientAnchor('auto-recipient-chip', 'auto-task-input');
  }
  // Picker dispatch hook consumed by agents.js when the anchorId is
  // 'auto-recipient-chip'. Skills/connectors use the shared inline
  // chat-use token path, so they render inside the composer like Commander.
  window._autoOnRecipientPicked = (rec) => {
    if (_autoPersonalDraft) return;
    _autoCurrentRecipient = rec && rec.kind ? rec : { kind: 'commander' };
    _repaintAutoRecipientChip();
  };
  window._autoGetRecipient = () => _autoCurrentRecipient || { kind: 'commander' };
  // The picker scopes against the project currently locked by the host
  // (project detail) or selected in the form's project row.
  window._autoGetProjectId = () => _autoSelectedProjectId();

  // Mount the shared dropdown controls once. Frequency drives the
  // conditional schedule sub-rows below it.
  const freqMount = document.getElementById('auto-freq-select');
  const weekdayMount = document.getElementById('auto-weekday-select');
  const monthlyDayMount = document.getElementById('auto-monthly-day-select');
  const hourMount = document.getElementById('auto-hour-select');
  const minuteMount = document.getElementById('auto-minute-select');
  if (freqMount && !freqMount.dataset.mounted) {
    freqMount.dataset.mounted = '1';
    _autoWeekdaySel = _aiSelectMount(weekdayMount, {
      options: _autoWeekdayOptions(),
      value: '1',
    });
    _autoMonthlyDaySel = _aiSelectMount(monthlyDayMount, {
      options: _autoMonthlyDayOptions(),
      value: '1',
    });
    _autoHourSel = _aiSelectMount(hourMount, {
      options: _autoHourOptions(),
      value: '9',
    });
    _autoMinuteSel = _aiSelectMount(minuteMount, {
      options: _autoMinuteOptions(),
      value: '0',
    });
    _autoFreqSel = _aiSelectMount(freqMount, {
      options: _autoFreqOptions(),
      value: 'daily',
      onChange: (v) => _autoSyncFreqRows(v),
    });
    _autoSyncFreqRows(_autoFreqSel.getValue());
    // Project picker — options refreshed on every dialog open (per
    // `openAutoTaskDialog`), row visibility decided there too.
    const projectMount = document.getElementById('auto-project-select');
    _autoProjectSel = _aiSelectMount(projectMount, {
      options: _autoProjectOptions(),
      value: '',
      onChange: () => {
        _autoRefreshProjectScopedPicker();
      },
    });
    const runDeviceMount = document.getElementById('auto-run-device-select');
    _autoRunDeviceSel = _aiSelectMount(runDeviceMount, {
      options: [],
      value: '',
    });
    _autoRefreshSelectAccessibility();
  }


  // Initial default for the date input (one_time only).
  const dateInput = document.getElementById('auto-date-input');
  if (dateInput && !dateInput.value) {
    dateInput.value = _autoLocalDateInputValue(new Date().toISOString());
  }

  _autoRenderDialogChrome();
  if (!_autoModalController && typeof uiModalController === 'function') {
    const overlay = document.getElementById('auto-task-dialog-overlay');
    _autoModalController = uiModalController({
      overlay,
      dialog: overlay && overlay.querySelector('[role="dialog"]'),
      initialFocus: '#auto-task-input',
      fallbackFocus: () => document.querySelector('[data-auto-page-action="create"]'),
      onClose: () => {
        _autoDialogVersion += 1;
        _autoPersonalDraft = null;
        _autoLockedProjectId = '';
        _autoOnSaved = null;
        _autoSetFormError('');
      },
    });
  }
  // Attach button → file picker → upload to the task's attachment dir.
  // Pre-allocate the task id on first attach so subsequent submissions
  // adopt that id (so the files don't need to be moved).
  const attachBtn = document.getElementById('auto-attach-btn');
  if (attachBtn && attachBtn.dataset.bound !== '1') {
    attachBtn.dataset.bound = '1';
    attachBtn.addEventListener('click', () => _autoPickAndUploadFiles());
  }
  _bindAutoDropAttach();

  // Keep i18n labels updating on lang switch.
  if (!_autoI18nBound) {
    window.addEventListener('i18n-change', _autoRepaintLabels);
    _autoI18nBound = true;
  }

  _bindAutoTitleNameLimit();
  _autoFormMounted = true;
  _repaintAutoRecipientChip();
  _autoRepaintLabels();
  _paintAutoSyncNotice();
  _renderAutoAttachmentChips();
}

// ── Attachment helpers ─────────────────────────────────────────────────

async function _ensureAutoDraftId() {
  if (_autoCurrentTaskId) return _autoCurrentTaskId;
  try {
    const res = await window.cogseed.invoke('autoTasks.allocateDraftId');
    if (res && typeof res.id === 'string' && res.id) {
      _autoCurrentTaskId = res.id;
    }
  } catch (err) {
    _autoLog.warn('allocate draft id failed', err);
  }
  return _autoCurrentTaskId;
}

function _autoSetAttachmentItems(items) {
  _autoCurrentAttachments = Array.isArray(items) ? items : [];
  _renderAutoAttachmentChips();
}

function _autoPushReadyAttachment(name, patch = {}) {
  if (!name) return;
  const next = _autoCurrentAttachments.filter((a) => a && a.name !== name);
  next.push({
    name,
    displayName: patch.displayName || name,
    kind: _autoAttachKindForName(name, patch.kind || ''),
    bytes: patch.bytes || 0,
    status: 'ready',
  });
  _autoSetAttachmentItems(next);
}

function _autoReplaceAttachmentByTempId(tempId, patch) {
  const items = _autoCurrentAttachments.slice();
  const idx = items.findIndex((it) => it && it.tempId === tempId);
  if (idx < 0) return;
  if (patch === null) {
    items.splice(idx, 1);
  } else {
    const next = { ...items[idx], ...patch };
    const dupIdx = next.name
      ? items.findIndex((it, i) => i !== idx && it.name === next.name && it.status !== 'uploading')
      : -1;
    if (dupIdx >= 0) items.splice(idx, 1);
    else items[idx] = next;
  }
  _autoSetAttachmentItems(items);
}

async function _autoAlertAttachmentFailures(rejected) {
  if (!rejected || !rejected.length) return;
  await uiAlert(t('chat.attach_rejected_prefix', { list: rejected.join('\n') }));
}

async function _autoPrepareUploadFiles(fileList) {
  const files = Array.from(fileList || []).filter(Boolean);
  const rejected = [];
  const prepared = [];
  for (const file of files) {
    const name = file && file.name ? file.name : '';
    const ext = _autoAttachExtOf(name);
    if (!AUTO_ATTACH_ACCEPT.includes(ext)) {
      rejected.push(t('chat.attach_unsupported', { name: name || 'file' }));
      continue;
    }
    let buf;
    try {
      buf = await file.arrayBuffer();
    } catch (err) {
      rejected.push(t('chat.attach_upload_fail', {
        name,
        reason: (err && err.message) || t('chat.attach_upload_generic_fail'),
      }));
      continue;
    }
    prepared.push({ file, ext, buf });
  }
  return { prepared, rejected };
}

async function _autoUploadFiles(files, source = 'drop') {
  const list = Array.from(files || []);
  if (!list.length) return;
  const taskId = await _ensureAutoDraftId();
  if (!taskId) {
    await uiAlert(t('auto.save_failed', { reason: 'no_draft_id' }));
    return;
  }
  const payload = _autoAttachmentPayload(list, source);
  _autoTrackClick('auto_attachment_upload', payload);
  const { prepared, rejected } = await _autoPrepareUploadFiles(list);
  if (!prepared.length) {
    if (rejected.length) await _autoAlertAttachmentFailures(rejected);
    _autoTrackEvent('auto_attachment_upload_result', {
      ...payload,
      result: rejected.length ? 'failure' : 'skipped',
      uploaded_count: 0,
      failed_count: rejected.length,
    });
    return;
  }

  const placeholders = [];
  const current = _autoCurrentAttachments.slice();
  for (const item of prepared) {
    const { file, ext } = item;
    const tempId = _autoAttachTempId();
    const displayName = file.name;
    const kind = _autoAttachKindFromExt(ext);
    current.push({
      tempId,
      name: displayName,
      displayName,
      kind,
      bytes: file.size || 0,
      status: 'uploading',
    });
    placeholders.push({ ...item, tempId, displayName, kind });
  }
  _autoSetAttachmentItems(current);

  let uploadFailed = 0;
  await Promise.all(placeholders.map(async (ph) => {
    try {
      const dataBase64 = _arrayBufferToBase64(ph.buf);
      const res = await window.cogseed.invoke('autoTasks.attachments.upload', {
        taskId,
        name: ph.file.name,
        dataBase64,
      });
      if (res && res.name) {
        _autoReplaceAttachmentByTempId(ph.tempId, {
          name: res.name,
          displayName: ph.displayName,
          kind: _autoAttachKindForName(res.name, ph.kind),
          bytes: ph.file.size || 0,
          status: 'ready',
        });
      } else {
        _autoReplaceAttachmentByTempId(ph.tempId, null);
        uploadFailed += 1;
        rejected.push(t('chat.attach_upload_fail', {
          name: ph.file.name,
          reason: t('chat.attach_upload_generic_fail'),
        }));
      }
    } catch (err) {
      _autoReplaceAttachmentByTempId(ph.tempId, null);
      uploadFailed += 1;
      _autoLog.warn('upload failed', err);
      rejected.push(t('chat.attach_upload_fail', {
        name: ph.file.name,
        reason: (err && err.message) || t('chat.attach_upload_generic_fail'),
      }));
    }
  }));
  const uploadedCount = Math.max(0, placeholders.length - uploadFailed);
  const failedCount = rejected.length;
  _autoTrackEvent('auto_attachment_upload_result', {
    ...payload,
    result: failedCount ? (uploadedCount ? 'partial_failure' : 'failure') : 'success',
    uploaded_count: uploadedCount,
    failed_count: failedCount,
  });
  if (rejected.length) await _autoAlertAttachmentFailures(rejected);
}

function _bindAutoDropAttach() {
  const input = document.getElementById('auto-task-input');
  const area = input ? input.closest('.new-chat-input-area') : null;
  if (!area || area.dataset.autoDropBound === '1') return;
  const isAttachDrag = (e) => {
    const types = e.dataTransfer && e.dataTransfer.types;
    if (!types) return false;
    for (let i = 0; i < types.length; i++) {
      if (types[i] === 'Files') return true;
      if (typeof COGSEED_FILE_DRAG_MIME !== 'undefined' && types[i] === COGSEED_FILE_DRAG_MIME) return true;
    }
    return false;
  };
  const allow = (e) => {
    if (!isAttachDrag(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    area.classList.add('drag-over');
  };
  area.addEventListener('dragover', allow);
  area.addEventListener('dragenter', allow);
  area.addEventListener('dragleave', () => area.classList.remove('drag-over'));
  area.addEventListener('drop', (e) => {
    if (!isAttachDrag(e)) return;
    e.preventDefault();
    area.classList.remove('drag-over');
    const internalFiles = (typeof _chatAttachInternalDragItems === 'function')
      ? _chatAttachInternalDragItems(e.dataTransfer)
      : [];
    if (internalFiles.length) {
      _autoImportPaths(internalFiles, 'internal_drop');
      return;
    }
    _autoUploadFiles(e.dataTransfer.files, 'drop');
  });
  area.dataset.autoDropBound = '1';
}

async function _autoImportPaths(entries, source = 'internal_drop') {
  const files = Array.isArray(entries) ? entries.filter((it) => it && it.path) : [];
  if (!files.length) return;
  const taskId = await _ensureAutoDraftId();
  if (!taskId) {
    await uiAlert(t('auto.save_failed', { reason: 'no_draft_id' }));
    return;
  }
  const payload = _autoAttachmentPayload(files, source);
  _autoTrackClick('auto_attachment_upload', payload);

  const rejected = [];
  const placeholders = [];
  const current = _autoCurrentAttachments.slice();
  for (const item of files) {
    const displayName = item.name || _autoAttachBaseName(item.path);
    const ext = _autoAttachExtOf(displayName);
    if (!AUTO_ATTACH_ACCEPT.includes(ext)) {
      rejected.push(t('chat.attach_unsupported', { name: displayName || item.path }));
      continue;
    }
    const tempId = _autoAttachTempId();
    current.push({
      tempId,
      name: displayName,
      displayName,
      kind: _autoAttachKindFromExt(ext),
      bytes: 0,
      status: 'uploading',
    });
    placeholders.push({ tempId, path: item.path, name: displayName });
  }
  _autoSetAttachmentItems(current);

  let uploadFailed = 0;
  await Promise.all(placeholders.map(async (ph) => {
    try {
      const data = await window.cogseed.invoke('autoTasks.attachments.import', {
        taskId,
        path: ph.path,
        name: ph.name,
        projectId: _autoSelectedProjectId(),
      });
      const name = data && data.name;
      if (!name) throw new Error((data && data.error) || 'attach_failed');
      _autoReplaceAttachmentByTempId(ph.tempId, {
        name,
        displayName: ph.name,
        kind: _autoAttachKindForName(name),
        bytes: 0,
        status: 'ready',
      });
    } catch (err) {
      _autoReplaceAttachmentByTempId(ph.tempId, null);
      uploadFailed += 1;
      rejected.push(t('chat.attach_upload_fail', {
        name: ph.name,
        reason: (err && err.message) || t('chat.attach_upload_generic_fail'),
      }));
    }
  }));
  const uploadedCount = Math.max(0, placeholders.length - uploadFailed);
  _autoTrackEvent('auto_attachment_upload_result', {
    ...payload,
    result: rejected.length ? (uploadedCount ? 'partial_failure' : 'failure') : 'success',
    uploaded_count: uploadedCount,
    failed_count: rejected.length,
  });
  if (rejected.length) await _autoAlertAttachmentFailures(rejected);
}

async function _autoAttachLibraryFile(ref) {
  const taskId = await _ensureAutoDraftId();
  if (!taskId) {
    throw new Error('no_draft_id');
  }
  const scope = String(ref && ref.scope || 'global');
  const rel = String(ref && ref.rel || '');
  const projectId = _autoValidProjectId(ref && ref.projectId || '');
  if (!rel) return;
  if (scope === 'project' && !projectId) throw new Error('project_not_found');
  const payload = {
    taskId,
    ...(scope === 'project'
      ? { projectId, name: rel }
      : { relPath: rel }),
  };
  const channel = scope === 'project'
    ? 'autoTasks.attachments.attachProjectFile'
    : 'autoTasks.attachments.attachContext';
  const telemetry = {
    scope,
    mode: _autoEditingTaskId ? 'edit' : 'create',
    has_project: !!projectId,
  };
  const displayName = _autoAttachBaseName(rel);
  const tempId = _autoAttachTempId();
  _autoSetAttachmentItems([
    ..._autoCurrentAttachments,
    {
      tempId,
      name: displayName,
      displayName,
      kind: _autoAttachKindForName(displayName),
      bytes: 0,
      status: 'uploading',
    },
  ]);
  try {
    const data = await window.cogseed.invoke(channel, payload);
    const name = data && data.name;
    if (!name) throw new Error((data && data.error) || 'attach_failed');
    _autoReplaceAttachmentByTempId(tempId, {
      name,
      displayName,
      kind: _autoAttachKindForName(name),
      bytes: 0,
      status: 'ready',
    });
    _autoTrackEvent('auto_library_attach_result', { ...telemetry, result: 'success' });
  } catch (err) {
    _autoReplaceAttachmentByTempId(tempId, null);
    _autoLog.warn('library attach failed', err);
    _autoTrackEvent('auto_library_attach_result', { ...telemetry, result: 'failure' });
    _autoTrackError('auto_library_attach', {
      ...telemetry,
      error_type: 'operation',
      error_message: 'library_attach_failed',
    });
    throw err;
  }
}

async function _autoPickAndUploadFiles() {
  const taskId = await _ensureAutoDraftId();
  if (!taskId) {
    await uiAlert(t('auto.save_failed', { reason: 'no_draft_id' }));
    return;
  }
  const payload = { source: 'picker', mode: _autoEditingTaskId ? 'edit' : 'create' };
  _autoTrackClick('auto_attachment_upload', payload);
  let data;
  try {
    data = await window.cogseed.invoke('autoTasks.attachments.pickAndUpload', { taskId });
  } catch (err) {
    _autoLog.warn('native picker upload failed', err);
    _autoTrackEvent('auto_attachment_upload_result', {
      ...payload,
      result: 'failure',
      uploaded_count: 0,
      failed_count: 1,
    });
    await uiAlert(t('chat.attach_upload_fail', {
      name: '',
      reason: (err && err.message) || t('chat.attach_upload_generic_fail'),
    }));
    return;
  }
  const names = Array.isArray(data && data.items) ? data.items : [];
  for (const name of names) {
    _autoPushReadyAttachment(name, { displayName: name });
  }
  const failed = Array.isArray(data && data.failed) ? data.failed : [];
  _autoTrackEvent('auto_attachment_upload_result', {
    ...payload,
    result: failed.length ? (names.length ? 'partial_failure' : 'failure') : 'success',
    uploaded_count: names.length,
    failed_count: failed.length,
    file_count: names.length + failed.length,
  });
  if (failed.length) {
    await _autoAlertAttachmentFailures(failed.map((x) => t('chat.attach_upload_fail', {
      name: x.name || '',
      reason: x.error || t('chat.attach_upload_generic_fail'),
    })));
  }
}

function _arrayBufferToBase64(buf) {
  // Streamed conversion to avoid call-stack blow-up on big files.
  const bytes = new Uint8Array(buf);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function _renderAutoAttachmentChips() {
  const wrap = document.getElementById('auto-task-attachments');
  if (!wrap) return;
  if (!_autoCurrentAttachments.length) {
    wrap.innerHTML = '';
    wrap.style.display = 'none';
    return;
  }
  wrap.style.display = '';
  wrap.innerHTML = _autoCurrentAttachments.map((a, idx) => {
    const displayName = _autoAttachDisplayName(a);
    const kind = _autoAttachKindForName(displayName, a && a.kind);
    const icon = (typeof _chatFileIconHtml === 'function') ? _chatFileIconHtml(displayName, kind) : '';
    const busy = a && a.status === 'uploading';
    const label = escapeHtml(displayName);
    const klass = `chat-attach-chip${busy ? ' is-uploading' : ''}`;
    const spinner = busy ? `<span class="chat-attach-spinner" aria-label="${escapeHtml(t('chat.attach_uploading'))}"></span>` : '';
    const removeBtn = busy
      ? ''
      : `<span class="chat-attach-remove" data-idx="${idx}" title="${escapeHtml(t('chat.attach_remove_title'))}">×</span>`;
    return `
    <div class="${klass}" data-idx="${idx}" data-name="${escapeHtml(a.name || '')}" title="${label}">
      <span class="chat-attach-icon">${icon}</span>
      <span class="chat-attach-label">${label}</span>
      ${spinner}
      ${removeBtn}
    </div>`;
  }).join('');
  for (const chip of wrap.querySelectorAll('.chat-attach-chip')) {
    const remove = chip.querySelector('.chat-attach-remove');
    if (!remove) continue;
    remove.addEventListener('click', async () => {
      const idx = Number(remove.dataset.idx);
      const item = _autoCurrentAttachments[idx];
      const name = item && item.name;
      if (!name || !_autoCurrentTaskId) return;
      try {
        await window.cogseed.invoke('autoTasks.attachments.delete', {
          taskId: _autoCurrentTaskId, name,
        });
      } catch (err) {
        _autoLog.warn('delete attachment failed', err);
      }
      const next = _autoCurrentAttachments.slice();
      next.splice(idx, 1);
      _autoSetAttachmentItems(next);
    });
  }
}

function _autoSyncFreqRows(type) {
  const dateRow = document.getElementById('auto-row-date');
  const weekdayRow = document.getElementById('auto-row-weekday');
  const monthlyDayRow = document.getElementById('auto-row-monthly-day');
  const timeRow = document.getElementById('auto-row-time');
  if (dateRow) dateRow.hidden = type !== 'one_time';
  if (weekdayRow) weekdayRow.hidden = type !== 'weekly';
  if (monthlyDayRow) monthlyDayRow.hidden = type !== 'monthly';
  // Time row visible for all 4 frequencies (one_time pairs Date + HH:MM).
  if (timeRow) timeRow.hidden = false;
}

function _repaintAutoRecipientChip() {
  const nameEl = document.getElementById('auto-recipient-name');
  if (!nameEl) return;
  const rec = _autoCurrentRecipient;
  if (!rec || rec.kind === 'commander' || !rec.id) {
    nameEl.textContent = t('auto.ordinary_chat_recipient');
    nameEl.setAttribute('data-i18n', 'auto.ordinary_chat_recipient');
  } else {
    nameEl.removeAttribute('data-i18n');
    nameEl.textContent = rec.name || rec.id;
  }
}

function _autoRefreshRunDevicePicker(resetValue = false) {
  const row = document.getElementById('auto-row-run-device');
  const options = _autoRunDeviceOptions(_autoEditingDeviceTask);
  const visible = options.length > 0;
  if (row) row.hidden = !visible;
  if (!_autoRunDeviceSel) return;
  const previous = _autoRunDeviceSel.getValue();
  const value = !resetValue && options.some((option) => option.value === previous)
    ? previous
    : (visible ? 'assigned' : '');
  _autoRunDeviceSel.setOptions(options, { value });
}

function _autoRenderPersonalForm() {
  const enabled = document.getElementById('auto-enabled-input');
  if (enabled && typeof uiCheckbox === 'function') {
    if (!enabled.classList.contains('ui-checkbox')) enabled.outerHTML = uiCheckbox({id:enabled.id,label:t('auto.enabled_label'),checked:enabled.checked});
    else enabled.setAttribute('aria-label',t('auto.enabled_label'));
  }
  let host = document.getElementById('auto-personal-fields');
  if (!_autoPersonalDraft) { host?.remove(); return; }
  if (!enabled || typeof uiField !== 'function' || typeof uiSelect !== 'function') return;
  if (!host) {
    host = document.createElement('div'); host.id = 'auto-personal-fields';
    document.getElementById('auto-enabled-input').closest('.form-row').before(host);
  }
  const draft = _autoPersonalDraft;
  const options = [{value:'',label:t('personal_bot.default_space')}].concat(draft.spaces.map(space=>({value:space.space_id,label:space.name||space.space_id})));
  if (draft.spaceId && !options.some(option=>option.value===draft.spaceId)) options.push({value:draft.spaceId,label:t('personal_bot.missing_space',{id:draft.spaceId})});
  host.innerHTML = uiField({id:'auto-personal-space',label:t('auto.personal_space'),showRequirement:false,
    hint:draft.spacesLoading?t('personal_bot.loading'):draft.spacesError?t('personal_bot.routines_failed'):'',
    control:{kind:'select',native:true,options,value:draft.spaceId||'',disabled:draft.spacesLoading||draft.spacesError}})
    + uiField({id:'auto-personal-policy',label:t('auto.personal_policy'),showRequirement:false,
      control:{kind:'select',native:true,value:draft.policy,options:['skip','run_once','ask'].map(value=>({value,label:t('personal_bot.missed_'+value)}))}})
    + uiField({id:'auto-personal-background',label:t('auto.personal_background'),showRequirement:false,
      control:{kind:'checkbox',checked:draft.background}});
  document.getElementById('auto-personal-space').addEventListener('change',event=>{draft.spaceId=event.target.value||null;});
  document.getElementById('auto-personal-policy').addEventListener('change',event=>{draft.policy=event.target.value;});
  document.getElementById('auto-personal-background').addEventListener('change',event=>{draft.background=event.target.checked;});
}

function _autoRepaintLabels() {
  for (const row of document.querySelectorAll('.auto-row[data-task-id]')) _autoUpdateCard(row);
  const titleEl = document.getElementById('auto-task-dialog-title');
  if (titleEl) {
    titleEl.textContent = t(_autoEditingTaskId
      ? 'auto.edit_section_title'
      : 'auto.create_section_title');
  }
  _autoRenderDialogChrome();
  _autoRenderPersonalForm();
  _autoRefreshSelectAccessibility();
  _autoRefreshRunDevicePicker();
  _paintAutoSyncNotice();
  _autoRenderPageHeader();
  _autoRenderPageState(_autoPageState);
  const templates = document.getElementById('auto-templates');
  if (templates && !templates.hidden) _autoRenderTemplates(templates, { compact: _autoTasks.length > 0 });
}

function _autoResetForm() {
  _autoPersonalDraft = null;
  _autoEditingTaskId = null;
  _autoEditingProjectId = '';
  _autoEditingDeviceTask = null;
  _autoCurrentRecipient = { kind: 'commander' };
  _autoCurrentTaskId = '';
  _autoCurrentAttachments = [];
  _autoSetFormError('');
  _autoSetSubmitBusy(false);
  _autoSetComposerValue('');
  const titleInput = document.getElementById('auto-title-input');
  if (titleInput) {
    titleInput.value = '';
    _bindAutoTitleNameLimit();
  }
  const enabledInput = document.getElementById('auto-enabled-input');
  if (enabledInput) enabledInput.checked = true;
  _autoRefreshRunDevicePicker(true);
  const dateInput = document.getElementById('auto-date-input');
  if (dateInput) dateInput.value = _autoLocalDateInputValue(new Date().toISOString());
  if (_autoFreqSel) _autoFreqSel.setValue('daily');
  if (_autoWeekdaySel) _autoWeekdaySel.setValue('1');
  if (_autoMonthlyDaySel) _autoMonthlyDaySel.setValue('1');
  if (_autoHourSel) _autoHourSel.setValue('9');
  if (_autoMinuteSel) _autoMinuteSel.setValue('0');
  _autoSyncFreqRows('daily');
  _repaintAutoRecipientChip();
  _autoRepaintLabels();
  _renderAutoAttachmentChips();
}

/** Open the create / edit modal.
 *  opts.task?      — when provided, dialog opens in edit mode with the
 *                    task pre-filled.
 *  opts.projectId? — pre-bind the task to this project AND hide the project
 *                    picker (project-detail entry mode). For the global tab,
 *                    omit this — the user picks the project inside the modal.
 *  opts.onSaved?   — callback (task) => void, fired after a successful save.
 *                    Project-detail uses this to refresh its list. */
function openAutoTaskDialog(opts = {}) {
  if (!_autoFormMounted) _mountAutoForm();
  // 普通新建清空模板上下文；编辑模板任务时从已保存的不可变来源与依赖快照重建，
  // 这样删除 Skill / Agent 标签后再次保存会同步更新 requirements。
  _taskTplCtx = null;
  const staleRisk = document.getElementById('auto-hub-risk');
  if (staleRisk) staleRisk.hidden = true;
  _refreshAutoSyncNotice().catch(() => {});
  _autoSetFormError('');
  _autoSetSubmitBusy(false);
  const task = opts.task || null;
  _autoPersonalDraft = null;
  const assistantScope = !task && !opts.projectId ? window.getAutomationAssistant?.() : null;
  const capturedAssistant = assistantScope?.is_default ? null : assistantScope;
  const dialogVersion = ++_autoDialogVersion;
  const dialogAccount = _autoAccount();
  if (task && task.template_origin && task.requirements) {
    _taskTplCtx = {
      template: {
        template_id: task.template_origin.template_id,
        version: task.template_origin.version,
        execution_agent: task.requirements.agent || null,
        skills: Array.isArray(task.requirements.skills) ? task.requirements.skills : [],
      },
      risk: [],
      requestId: task.template_origin.request_id,
    };
  }
  _autoLockedProjectId = _autoValidProjectId((opts.projectId && typeof opts.projectId === 'string') ? opts.projectId : '');
  _autoOnSaved = (typeof opts.onSaved === 'function') ? opts.onSaved : null;

  // Project picker visibility:
  //   - hidden when the host already pinned a project (project-detail entry)
  //   - hidden when the user has zero projects (default = none is automatic)
  //   - otherwise visible, options refreshed from `_projectsCache` so newly
  //     created projects show up without a reload
  const projectRow = document.getElementById('auto-row-project');
  const showProjectRow = !_autoLockedProjectId && _autoHasProjects();
  if (projectRow) projectRow.hidden = !showProjectRow;
  if (showProjectRow && _autoProjectSel) {
    _autoProjectSel.setOptions(_autoProjectOptions());
    // Seed: edit → task's current project_id; create → empty (none).
    _autoProjectSel.setValue(task && task.project_id ? _autoValidProjectId(task.project_id) : '');
  }

  if (task) _autoFillForm(task);
  else {
    _autoResetForm();
  }
  const personal = task?.personal_bot;
  if (personal || capturedAssistant?.agent_id) {
    _autoPersonalDraft = {
      agentId: personal?.agentId || capturedAssistant.agent_id,
      name: task?.recipient?.name || capturedAssistant?.name || personal?.agentId || capturedAssistant.agent_id,
      timezone: personal?.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone,
      spaceId: personal?.space_id || null,
      policy: personal?.missed_run_policy || 'skip', background: personal?.background_confirmed === true,
      // Preserve unknown authority references. Only Main can validate/adopt them.
      grants: Array.isArray(personal?.grant_refs) ? personal.grant_refs.slice() : [],
      spaces: [], spacesLoading: true, spacesError: false,
    };
    const draft = _autoPersonalDraft;
    _autoCurrentRecipient = {kind:'agent',id:draft.agentId,name:draft.name};
    if (!task) document.getElementById('auto-enabled-input').checked = false;
    _repaintAutoRecipientChip();
    window.cogseed.invoke('spaces.list', {}).then(res => {
      if (_autoDialogVersion !== dialogVersion || _autoAccount() !== dialogAccount || _autoPersonalDraft !== draft) return;
      if (!res || res.ok === false || !Array.isArray(res.spaces)) throw new Error('spaces unavailable');
      draft.spaces = res.spaces.filter(space => typeof space.space_id === 'string');
      if (!task && typeof opts.spaceId === 'string' && draft.spaces.some(space => space.space_id === opts.spaceId)) draft.spaceId = opts.spaceId;
      draft.spacesLoading = false;
      _autoRenderPersonalForm();
    }).catch(() => {
      if (_autoDialogVersion !== dialogVersion || _autoAccount() !== dialogAccount || _autoPersonalDraft !== draft) return;
      draft.spacesLoading = false; draft.spacesError = true; _autoRenderPersonalForm();
    });
  }

  _autoRefreshProjectOptions();
  _autoRepaintLabels();
  _showAutoDialog();
}

function _showAutoDialog() {
  _paintAutoSyncNotice();
  if (_autoModalController) _autoModalController.open(document.activeElement);
}

function _hideAutoDialog(reason = 'close') {
  if (_autoModalController) _autoModalController.close(reason);
}

/** Hydrate the form fields from an existing task — used by edit mode. */
function _autoFillForm(task) {
  _autoEditingTaskId = task.id;
  _autoEditingProjectId = task.project_id || '';
  _autoEditingDeviceTask = task;
  _autoCurrentTaskId = task.id;
  _autoCurrentAttachments = (Array.isArray(task.attachments) ? task.attachments : [])
    .map((name) => ({
      name,
      displayName: name,
      kind: _autoAttachKindForName(name),
      status: 'ready',
    }));
  _autoCurrentRecipient = (task.recipient && task.recipient.kind)
    ? task.recipient
    : { kind: 'commander' };
  _autoSetComposerValue(_autoComposerValueForTask(task));
  const titleInput = document.getElementById('auto-title-input');
  if (titleInput) {
    titleInput.value = task.title || '';
    _bindAutoTitleNameLimit();
    if (typeof window.enforceNameLimitOnControl === 'function') window.enforceNameLimitOnControl(titleInput);
  }
  const enabledInput = document.getElementById('auto-enabled-input');
  if (enabledInput) enabledInput.checked = task.enabled !== false;
  _autoRefreshRunDevicePicker(true);

  const sched = task.schedule || { type: 'daily', hour: 9, minute: 0 };
  if (_autoFreqSel) _autoFreqSel.setValue(sched.type || 'daily');
  _autoSyncFreqRows(sched.type || 'daily');

  let hour = 9, minute = 0;
  if (sched.type === 'one_time') {
    let d;
    try { d = new Date(sched.at); } catch { d = new Date(); }
    if (!Number.isNaN(d?.getTime?.())) {
      hour = d.getHours();
      minute = d.getMinutes();
    }
    const dateInput = document.getElementById('auto-date-input');
    if (dateInput) dateInput.value = _autoLocalDateInputValue(sched.at);
  } else if (Number.isInteger(sched.hour) && Number.isInteger(sched.minute)) {
    hour = sched.hour;
    minute = sched.minute;
  }
  if (_autoHourSel) _autoHourSel.setValue(String(hour));
  if (_autoMinuteSel) _autoMinuteSel.setValue(String(minute));
  if (sched.type === 'weekly' && _autoWeekdaySel) _autoWeekdaySel.setValue(String(sched.weekday));
  if (sched.type === 'monthly' && _autoMonthlyDaySel) _autoMonthlyDaySel.setValue(String(sched.day));
  _repaintAutoRecipientChip();
  _renderAutoAttachmentChips();
}

async function _autoSubmitForm() {
  const submitBtn = document.getElementById('auto-submit-btn');
  const ta = document.getElementById('auto-task-input');
  const titleInput = document.getElementById('auto-title-input');
  const enabledInput = document.getElementById('auto-enabled-input');
  const dateInput = document.getElementById('auto-date-input');
  const personal = _autoPersonalDraft, version = _autoDialogVersion, owner = _autoAccount();
  const currentForm = () => version === _autoDialogVersion && owner === _autoAccount() && personal === _autoPersonalDraft;
  if (submitBtn?.dataset.busy === 'true') return;
  if (!ta || !submitBtn || !_autoFreqSel || !_autoHourSel || !_autoMinuteSel) return;

  _autoSetFormError('');
  const rawContent = (ta.value || '').trim();
  const content = _autoStripComposerUseTokens(rawContent).trim();
  if (!content) {
    _autoSetFormError(t('auto.invalid_content'), ta);
    return;
  }
  const parsedMessageParts = (typeof chatUseMessagePartsFromText === 'function')
    ? chatUseMessagePartsFromText(rawContent)
    : null;
  const messageParts = _autoPersistableMessageParts(parsedMessageParts);
  const useState = _autoReadComposerUseState();
  const skillField = useState.skill;
  const connectorField = useState.connector;

  // HH + MM dropdowns shared across all schedule types.
  const hour = parseInt(_autoHourSel.getValue() || '0', 10);
  const minute = parseInt(_autoMinuteSel.getValue() || '0', 10);
  if (!(hour >= 0 && hour <= 23) || !(minute >= 0 && minute <= 59)) {
    _autoSetFormError(t('auto.invalid_schedule'), document.getElementById('auto-date-input'));
    return;
  }

  const type = _autoFreqSel.getValue();
  let schedule;
  if (type === 'one_time') {
    const raw = dateInput ? dateInput.value : '';
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(raw).trim());
    if (!m) {
      _autoSetFormError(t('auto.invalid_schedule'), dateInput);
      return;
    }
    // Build the target in local time so the date/hour/minute the user picked
    // matches the wall-clock they expect, then store as ISO (UTC).
    const target = new Date(
      parseInt(m[1], 10),
      parseInt(m[2], 10) - 1,
      parseInt(m[3], 10),
      hour,
      minute,
      0,
      0,
    );
    if (Number.isNaN(target.getTime())) {
      _autoSetFormError(t('auto.invalid_schedule'), dateInput);
      return;
    }
    schedule = { type: 'one_time', at: target.toISOString() };
  } else if (type === 'daily') {
    schedule = { type: 'daily', hour, minute };
  } else if (type === 'weekly') {
    const wd = _autoWeekdaySel ? parseInt(_autoWeekdaySel.getValue() || '1', 10) : 1;
    schedule = { type: 'weekly', weekday: Number.isInteger(wd) ? wd : 1, hour, minute };
  } else if (type === 'monthly') {
    const day = _autoMonthlyDaySel ? parseInt(_autoMonthlyDaySel.getValue() || '1', 10) : 1;
    schedule = { type: 'monthly', day: Number.isInteger(day) && day >= 1 ? day : 1, hour, minute };
  } else {
    _autoSetFormError(t('auto.invalid_schedule'), document.getElementById('auto-date-input'));
    return;
  }

  _autoSetSubmitBusy(true);
  const hubExtra = await _autoTaskTemplateGate(
    type, content, ta, dateInput, { hour, minute }, useState.selections, _autoCurrentRecipient,
  ).catch(error => {
    if (currentForm()) _autoSetFormError(t('auto.save_failed',{reason:error?.message||''}),ta);
    return null;
  });
  if (!hubExtra || !currentForm()) {
    if (currentForm()) _autoSetSubmitBusy(false);
    return;
  }

  const projectId = _autoSelectedProjectId();
  const isUpdate = !!_autoEditingTaskId;
  if (_autoCurrentAttachments.some((a) => a && a.status === 'uploading')) {
    await uiAlert(t('chat.attach_still_uploading'));
    if (currentForm()) _autoSetSubmitBusy(false);
    return;
  }
  const readyAttachments = _autoCurrentAttachments
    .filter((a) => a && a.name && a.status !== 'error' && a.status !== 'uploading');
  const startedAt = performance.now();
  _autoTrackClick(isUpdate ? 'auto_task_update_submit' : 'auto_task_create_submit', {
    schedule_type: type,
    recipient_type: _autoCurrentRecipient.kind || 'commander',
    has_skill: !!skillField,
    has_connector: !!connectorField,
    has_project: !!projectId,
    attachment_count: readyAttachments.length,
    content_length: content.length,
  });

  _autoSetSubmitBusy(true);
  try {
    const attachmentNames = readyAttachments.map((a) => a.name);
    const recipientField = _autoCurrentRecipient.kind === 'agent'
      ? {
          kind: 'agent',
          id: _autoCurrentRecipient.id,
          name: _autoCurrentRecipient.name || _autoCurrentRecipient.id,
        }
      : { kind: 'commander' };
    const payload = {
      content,
      ...(messageParts
        ? { message_parts: messageParts }
        : (_autoEditingTaskId ? { message_parts: null } : {})),
      schedule,
      title: titleInput ? _autoNormaliseTitle(titleInput.value) : '',
      enabled: enabledInput ? !!enabledInput.checked : true,
      ...(isUpdate && _autoRunDeviceSel && _autoRunDeviceSel.getValue() === 'current'
        ? { run_on_current_device: true }
        : {}),
      recipient: personal ? {kind:'agent',id:personal.agentId,name:personal.name} : recipientField,
      ...(personal ? {personal_bot:{agentId:personal.agentId,timezone:personal.timezone,
        ...(personal.spaceId?{space_id:personal.spaceId}:{}),missed_run_policy:personal.policy,
        background_confirmed:personal.background,...(personal.grants.length?{grant_refs:personal.grants.slice()}:{})}} : {}),
      // Send `null` to clear an existing chip on update; omit on create.
      ...(skillField ? { skill: skillField } : (_autoEditingTaskId ? { skill: null } : {})),
      ...(connectorField ? { connector: connectorField } : (_autoEditingTaskId ? { connector: null } : {})),
      ...(projectId ? { project_id: projectId } : (_autoEditingTaskId ? { project_id: null } : {})),
      ...(hubExtra.template_origin ? { template_origin: hubExtra.template_origin } : {}),
      ...(hubExtra.requirements ? { requirements: hubExtra.requirements } : {}),
      ...(attachmentNames.length ? { attachments: attachmentNames } : (_autoEditingTaskId ? { attachments: [] } : {})),
      // Carry the pre-allocated draft id (or current task id when editing) so
      // the backend adopts it — the already-uploaded files live under
      // auto_attachments/<this_id>/ and we don't want to relocate them.
      ...(!_autoEditingTaskId && _autoCurrentTaskId ? { id: _autoCurrentTaskId } : {}),
    };
    let res;
    if (_autoEditingTaskId) {
      res = await window.cogseed.invoke('autoTasks.update', {
        taskId: _autoEditingTaskId,
        updates: payload,
      });
    } else {
      res = await window.cogseed.invoke('autoTasks.create', payload);
    }
    if (!currentForm()) return;
    if (!res || !res.task) {
      _autoTrackEvent(isUpdate ? 'auto_task_update_result' : 'auto_task_create_result', {
        result: 'failure',
        schedule_type: type,
        duration_ms: Math.round(performance.now() - startedAt),
      });
      _autoTrackError(isUpdate ? 'auto_task_update' : 'auto_task_create', {
        error_type: 'api',
      });
      _autoSetFormError(t('auto.save_failed', { reason: (res && res.error) || '' }), ta);
      return;
    }
    const savedTask = res.task;
    _autoTrackEvent(isUpdate ? 'auto_task_update_result' : 'auto_task_create_result', {
      result: 'success',
      task_id: savedTask.id || '',
      schedule_type: type,
      recipient_type: recipientField.kind || 'commander',
      has_skill: !!skillField,
      has_connector: !!connectorField,
      has_project: !!projectId,
      attachment_count: attachmentNames.length,
      content_length: content.length,
      duration_ms: Math.round(performance.now() - startedAt),
    });
    const savedCb = _autoOnSaved;
    _hideAutoDialog();
    _autoResetForm();
    await loadAutoList(true);
    // Fire the project-detail refresh hook + the caller's onSaved callback.
    if (typeof _projectDetailPid !== 'undefined' && _projectDetailPid && projectId
        && _projectDetailPid === projectId
        && typeof loadProjectAutoList === 'function') {
      loadProjectAutoList(_projectDetailPid).catch(() => {});
    }
    if (typeof savedCb === 'function') {
      try { savedCb(savedTask); } catch (_) { /* ignore */ }
    }
  } catch (err) {
    if (!currentForm()) return;
    _autoTrackEvent(isUpdate ? 'auto_task_update_result' : 'auto_task_create_result', {
      result: 'failure',
      schedule_type: type,
      duration_ms: Math.round(performance.now() - startedAt),
    });
    _autoTrackError(isUpdate ? 'auto_task_update' : 'auto_task_create', {
      error_type: 'ipc',
    });
    _autoSetFormError(t('auto.save_failed', { reason: (err && err.message) || err }), ta);
  } finally {
    if (currentForm()) _autoSetSubmitBusy(false);
  }
}

// ─── Exports + boot wiring ───────────────────────────────────────────────

if (typeof window !== 'undefined') {
  window.loadAutoList = loadAutoList;
  window.loadProjectAutoList = loadProjectAutoList;
  window.openAutoTaskDialog = openAutoTaskDialog;
  // Exposed so another page can land the user on a pre-filled starter template without
  // duplicating the template list or the form pre-fill. The connectors detail view's
  // 「创建会议自动化」 uses it; `_autoApplyTemplate` opens the dialog itself.
  window.applyAutoTemplate = _autoApplyTemplate;
  window.refreshAutoProjectOptions = _autoRefreshProjectOptions;
  window._autoUploadFilesFromComposer = _autoUploadFiles;
  window._autoAttachLibraryFile = _autoAttachLibraryFile;
  const bindAutoPage = () => {
    _autoRenderPageHeader();
    _autoRenderPageState(_autoPageState);
    if (!_autoI18nBound) {
      window.addEventListener('i18n-change', _autoRepaintLabels);
      _autoI18nBound = true;
    }
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bindAutoPage, { once: true });
  else bindAutoPage();
}

// The existing dashboard stream invalidates the visible list. The host list
// reader proves the original receipt; event payloads never supply status.
function _autoReceiptViewVisible() {
  return !document.hidden && typeof currentView !== 'undefined' && currentView === 'auto';
}
function _autoDisposeReceiptWatch() {
  const previous = _autoReceiptWatch; _autoReceiptWatch = null;
  previous?.handle?.cancel?.();
  previous?.fires?.cancel?.();
  _autoListRefresh = null;
}
function _autoManageReceiptWatch() {
  if (!_autoReceiptViewVisible() || typeof window.cogseed?.stream !== 'function') { _autoDisposeReceiptWatch(); return; }
  const account = _autoAccount(), epoch = _autoViewEpoch;
  const assistantId = window.getAutomationAssistant?.()?.agent_id || '';
  if (_autoReceiptWatch?.account === account && _autoReceiptWatch.epoch === epoch && _autoReceiptWatch.assistantId === assistantId) return;
  _autoDisposeReceiptWatch();
  const state = { account, epoch, assistantId, handle: null };
  _autoReceiptWatch = state;
  const current = () => _autoReceiptWatch === state && account === _autoAccount() && epoch === _autoViewEpoch && _autoReceiptViewVisible();
  state.fires = _watchAutoFires(current);
  state.handle = window.cogseed.stream('cogseed.dashboard.watch', {}, event => {
    if (current() && event?.type === 'change'
      && (!event.change?.eventType || event.change.eventType.startsWith('task.'))) void _autoRequestListRefresh();
  });
  state.handle.promise?.catch?.(() => { if (_autoReceiptWatch === state) _autoDisposeReceiptWatch(); });
}
function _autoRequestListRefresh() {
  if (!_autoLoadedOnce || !_autoReceiptViewVisible()) return Promise.resolve();
  const account = _autoAccount(), epoch = _autoViewEpoch;
  const assistantId = window.getAutomationAssistant?.()?.agent_id || '';
  const current = () => account === _autoAccount() && epoch === _autoViewEpoch
    && assistantId === (window.getAutomationAssistant?.()?.agent_id || '') && _autoReceiptViewVisible();
  if (_autoListRefresh?.current()) { _autoListRefresh.dirty = true; return _autoListRefresh.promise; }
  const state = { dirty: true, current, promise: null };
  _autoListRefresh = state;
  state.promise = Promise.resolve().then(async () => {
    while (current() && state.dirty) { state.dirty = false; await loadAutoList(true); }
  }).catch(error => _autoLog.warn('automation status refresh failed', error))
    .finally(() => { if (_autoListRefresh === state) _autoListRefresh = null; });
  return state.promise;
}

function _watchAutoFires(current) {
  try {
    const fires = window.cogseed.stream('autoTasks.events', {}, (ev) => {
      const inner = ev && ev.event;
      if (!current() || !inner || inner.user_id !== _autoAccount()) return;
      if (inner.type === 'fire_failed') {
        const taskId = inner.taskId || inner.task_id || '';
        const cid = inner.cid || inner.conversation_id || '';
        const errorCode = inner.error_code || 'unknown';
        _autoTrackEvent('auto_task_fire_result', {
          result: 'failure',
          task_id: taskId,
          conversation_id: cid,
          duration_ms: Number(inner.duration_ms) || 0,
          error_code: errorCode,
        });
        _autoTrackError('auto_task_fire', {
          task_id: taskId,
          conversation_id: cid,
          error_type: 'runtime',
          error_code: errorCode,
          error_message: errorCode,
        });
      } else if (inner.type === 'conv_created') {
        _autoTrackEvent('auto_task_fire_result', {
          result: 'success',
          task_id: inner.taskId || inner.task_id || '',
          conversation_id: inner.cid || inner.conversation_id || '',
          duration_ms: Number(inner.duration_ms) || 0,
        });
        if (typeof loadConversations === 'function') {
          loadConversations().catch((err) => _autoLog.warn('reload after fire failed', err));
        }
      } else if (inner.type !== 'fire_skipped') {
        return;
      }
      // Refresh task last_run if the auto tab has been opened.
      if (_autoLoadedOnce) void _autoRequestListRefresh();
    });
    fires.promise?.catch?.(() => { /* the view can still refresh manually */ });
    return fires;
  } catch (err) {
    _autoLog.warn('subscribe autoTasks.events failed', err);
  }
}

// ---- Auto-task time-adjust suggestion ----

/** 15-minute threshold for suggesting schedule adjustment. */
var _AUTO_TIME_ADJUST_THRESHOLD_MIN = 1;

/** Track which cids have already shown a suggestion card (avoid spamming). */
var _autoTimeAdjustSuggestions = new Set();

/**
 * Format hour/minute as HH:MM string.
 */
function _formatAutoTaskTime(h, m) {
  return String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0');
}

/**
 * Entry point: check whether opening a conversation from a daily auto-task
 * should trigger a time-adjust suggestion card.
 *
 * Called from conversation.js `loadConversationHistory` after conv metadata
 * arrives.
 *
 * @param {string} cid - conversation id
 * @param {string} originAutoTaskId - origin_auto_task_id from conversation metadata
 */
async function checkAndSuggestAutoTaskTimeAdjustment(cid, originAutoTaskId) {
  if (!cid || !originAutoTaskId) return;
  if (_autoTimeAdjustSuggestions.has(cid)) return;

  try {
    var res = await window.cogseed.invoke('autoTasks.list', {});
    if (!res || !res.ok) return;

    var tasks = res.tasks || [];
    var task = null;
    for (var i = 0; i < tasks.length; i++) {
      if (tasks[i].id === originAutoTaskId) { task = tasks[i]; break; }
    }
    if (!task) return; // task may have been deleted
    if (!task.enabled) return;
    if (!task.schedule || task.schedule.type !== 'daily') return;

    // Compute time diff
    var now = new Date();
    var curH = now.getHours();
    var curM = now.getMinutes();
    var schH = task.schedule.hour;
    var schM = task.schedule.minute;

    var diffMin = Math.abs((curH * 60 + curM) - (schH * 60 + schM));
    if (diffMin < _AUTO_TIME_ADJUST_THRESHOLD_MIN) return;

    // Mark shown so we don't spam
    _autoTimeAdjustSuggestions.add(cid);

    _renderAutoTimeAdjustCard(cid, task, { hour: curH, minute: curM });
  } catch (err) {
    _autoLog.warn('time-adjust suggestion failed', err);
  }
}

/**
 * Render the inline confirmation card at the bottom of the active chat panel.
 */
function _renderAutoTimeAdjustCard(cid, task, newTime) {
  // Find the active chat container
  var container = document.getElementById('chat-history');
  if (!container || container.offsetParent === null) {
    container = document.getElementById('chat-history'); // fallback — panel swap may hide
  }
  if (!container) return;

  var oldH = task.schedule.hour;
  var oldM = task.schedule.minute;
  var oldTime = _formatAutoTaskTime(oldH, oldM);
  var newTimeStr = _formatAutoTaskTime(newTime.hour, newTime.minute);

  var card = document.createElement('div');
  card.className = 'auto-time-adjust-card';
  var adjustIcon = typeof window.uiIconHtml === 'function' ? window.uiIconHtml('clock', 'auto-time-adjust-icon') : '';
  var keepButton = uiButton({
    label: t('auto.time_adjust_keep', { oldTime: oldTime }),
    role: 'secondary',
    size: 'sm',
    attrs: { 'data-act': 'dismiss' },
  });
  var confirmButton = uiButton({
    label: t('auto.time_adjust_confirm', { newTime: newTimeStr }),
    role: 'primary',
    size: 'sm',
    attrs: { 'data-act': 'confirm' },
  });

  card.innerHTML =
    '<div class="auto-time-adjust-header">' +
      adjustIcon +
      '<span class="auto-time-adjust-title">' + escapeHtml(t('auto.time_adjust_title')) + '</span>' +
    '</div>' +
    '<div class="auto-time-adjust-body">' +
      t('auto.time_adjust_message', { oldTime: '<span class="time-highlight">' + escapeHtml(oldTime) + '</span>', newTime: '<span class="time-highlight">' + escapeHtml(newTimeStr) + '</span>' }) +
    '</div>' +
    '<div class="auto-time-adjust-actions">' +
      keepButton +
      confirmButton +
    '</div>' +
    '<div class="auto-time-adjust-result"></div>';

  var resultEl = card.querySelector('.auto-time-adjust-result');
  var allBtns = card.querySelectorAll('button');

  card.querySelector('[data-act="confirm"]').addEventListener('click', function () {
    _confirmAutoTimeAdjust(cid, task, newTime, card, resultEl, allBtns);
  });

  card.querySelector('[data-act="dismiss"]').addEventListener('click', function () {
    _dismissAutoTimeAdjustCard(card, resultEl, allBtns, oldTime);
  });

  container.appendChild(card);
  card.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

/**
 * User clicked confirm: update the task schedule and show settled state.
 */
async function _confirmAutoTimeAdjust(cid, task, newTime, card, resultEl, allBtns) {
  var newTimeStr = _formatAutoTaskTime(newTime.hour, newTime.minute);
  try {
    var res = await window.cogseed.invoke('autoTasks.update', {
      taskId: task.id,
      updates: {
        schedule: { type: 'daily', hour: newTime.hour, minute: newTime.minute }
      }
    });
    if (res && res.ok) {
      card.classList.add('is-confirmed');
      resultEl.textContent = t('auto.time_adjust_confirmed', { newTime: newTimeStr });
    } else {
      uiToast(t('auto.time_adjust_failed', { error: (res && res.error) || 'unknown' }), { variant: 'error' });
      return;
    }
  } catch (err) {
    uiToast(t('auto.time_adjust_failed', { error: err.message || 'unknown' }), { variant: 'error' });
    return;
  }
  // Disable buttons after settling
  for (var i = 0; i < allBtns.length; i++) allBtns[i].disabled = true;
  // Refresh the auto task list in background if open
  if (_autoLoadedOnce && typeof loadAutoList === 'function') {
    loadAutoList(true).catch(function () {});
  }
}

/**
 * User clicked keep/dismiss: show settled state without updating.
 */
function _dismissAutoTimeAdjustCard(card, resultEl, allBtns, oldTime) {
  card.classList.add('is-dismissed');
  resultEl.textContent = t('auto.time_adjust_kept', { oldTime: oldTime });
  for (var i = 0; i < allBtns.length; i++) allBtns[i].disabled = true;
}

if (typeof module !== 'undefined' && typeof module.exports === 'object') {
  module.exports = {
    _autoDisplayDeviceName,
    _autoIsTaskOnCurrentDevice,
    _autoCanTransferTaskToCurrentDevice,
    _autoRunDeviceOptions,
    _autoTaskMessagePreviewHtml,
    _autoComposerValueForTask,
    _autoPersistableMessageParts,
    _autoTemplateDisplayText,
    _AUTO_TEMPLATES,
  };
}

// UI disposal invalidates responses, never the durable intent identity. Returning
// to an unresolved trial reconciles it instead of sending another request.
if (typeof document !== 'undefined') document.addEventListener('visibilitychange', () => {
  _autoViewEpoch += 1; _autoRunningTaskIds.clear();
  _autoDisposeReceiptWatch();
  for (const intent of _autoTrialIntents.values()) intent.pending = null;
  _autoManageReceiptWatch();
  void _autoRequestListRefresh();
});
if (typeof window !== 'undefined') window.addEventListener('cogseed:view-changed', () => {
  _autoViewEpoch += 1; _autoRunningTaskIds.clear();
  _autoDisposeReceiptWatch();
  for (const intent of _autoTrialIntents.values()) intent.pending = null;
  _autoManageReceiptWatch();
  void _autoRequestListRefresh();
});
