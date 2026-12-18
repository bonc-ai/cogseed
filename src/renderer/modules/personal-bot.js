// 个人 Bot 本地工作台（P0-A1 入口 + P0-A3 面板）。
//
// 三件事：
//   1. 智能体详情页给出「进入个人工作台」的显式入口；
//   2. 把主进程解析出的会话切过去；
//   3. 在既有右侧边栏宿主里展示这条会话的任务、执行设备与已交付产物。
//
// 入口用共享 `uiButton(...)` 渲染进既有 `.detail-actions` 宿主
// （registry `S4-PV-001` 记录范围）；面板注册进既有 `chat-side-host`
// （registry `COG-PV-029`，Proposed）。资格判定只决定显示，真正的授权与
// 任务归属结论都来自主进程，渲染层不复制规则。
//
// 普通「使用智能体」流程保持原样：本入口不替代它，也不改它。

const _personalBotLog = typeof createLogger === 'function'
  ? createLogger('personal-bot')
  : { warn() {}, info() {}, error() {}, debug() {} };

/** 当前详情页展示的 Agent（完整对象；`_selectedAgent` 只有 id/name/source）。 */
let _personalBotEntryAgent = null;

/**
 * 与主进程准入同一口径：已有本地 Agent + 原生 Runtime + 可对话。
 * `management_only` 的 Agent 有独立管理界面（如报销工作台），不能当 Bot。
 */
function personalBotEligible(agent) {
  if (!agent || !agent.agent_id) return false;
  if (!['custom', 'marketplace'].includes(agent.source) || agent.agent_id === 'commander') return false;
  if (agent.interaction_mode === 'management_only') return false;
  const kind = agent.runtime && agent.runtime.kind;
  return !kind || kind === 'in_process';
}

function personalBotEntryHtml() {
  return uiButton({
    label: t('personal_bot.enter'),
    role: 'primary',
    size: 'sm',
    className: 'personal-bot-enter',
    attrs: {
      'data-personal-bot-enter': '',
      title: t('personal_bot.enter_tooltip'),
      'aria-label': t('personal_bot.enter_tooltip'),
    },
  });
}

/**
 * 在详情页动作区维护入口：宿主里只保留一个节点，位置在「使用」之前——
 * 先进入自己的 Bot 工作台，再考虑单次派活。
 *
 * @returns 是否显示了入口（便于页面与测试断言同一结论）。
 */
function renderPersonalBotEntry(agent) {
  _personalBotEntryAgent = agent || null;
  if (typeof document === 'undefined') return false;
  const host = document.getElementById('agents-detail-actions');
  if (!host) return false;
  const existing = host.querySelector('[data-personal-bot-enter]');
  if (existing) existing.remove();
  if (!personalBotEligible(agent)) return false;
  const html = personalBotEntryHtml();
  const useBtn = document.getElementById('agent-use-btn');
  if (useBtn && useBtn.parentNode === host) useBtn.insertAdjacentHTML('beforebegin', html);
  else host.insertAdjacentHTML('afterbegin', html);
  return true;
}

async function openPersonalBotWorkbench(agentId, mode = 'latest', spaceId = null) {
  const result = await window.cogseed.invoke('personal_bot.open', { agentId, mode, spaceId });
  if (!result || result.ok === false) {
    throw new Error((result && result.error) || t('personal_bot.open_failed'));
  }
  const cid = result.conversation_id;
  if (!cid) throw new Error(t('personal_bot.open_failed'));
  // 主进程可能刚建了这条会话：先让侧栏读到它，否则按 cid 切过去会落在空列表上。
  if (result.created && typeof loadConversations === 'function') {
    await loadConversations().catch((error) => {
      _personalBotLog.warn('reload after opening personal bot failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }
  if (typeof setView === 'function') setView('conversation', cid);
  if (typeof closeSideHost === 'function') closeSideHost();
  await syncPersonalBotWorkbench(cid).catch(() => null);
  return result;
}

function handlePersonalBotEntryClick(target) {
  if (!target || target.disabled) return false;
  const agentId = _personalBotEntryAgent && _personalBotEntryAgent.agent_id;
  if (!agentId) return false;
  if (typeof window.openPersonalBotMainThread === 'function') {
    return window.openPersonalBotMainThread(_personalBotEntryAgent);
  }
  target.disabled = true;
  openPersonalBotWorkbench(agentId, 'latest')
    .catch((error) => {
      _personalBotLog.warn('open personal bot failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      if (typeof uiToast === 'function') {
        uiToast(t('personal_bot.open_failed'), { variant: 'warning' });
      }
    })
    .finally(() => { target.disabled = false; });
  return true;
}

// ── Workbench pane ──────────────────────────────────────────────────────

const _personalBotPane = {
  cid: '',
  version: 0,
  refreshVersion: 0,
  bindingLoad: null,
  section: 'chat',
  binding: null,     // { agentId, bot } | null
  tasks: [],
  roots: null,       // null accepts a legacy flat projection
  process: null,     // existing cogseed.session.read projection for the focus root
  processError: false,
  openChildren: new Set(),
  openDisclosures: new Set(),
  rules: [],
  rulesError: '',
  routines: [],
  routinesError: '',
  routinesLoading: false,
  peers: [],
  peersError: '',
  background: null,   // { scheduling, code } from personal_bot.background
  loading: false,
  error: '',
  // taskId → { loading, error, data }: evidence is read lazily per task because
  // it comes from the runtime session, not from the task record.
  evidence: {},
};

function _pbPaneEl(id) {
  return typeof document !== 'undefined' ? document.getElementById(id) : null;
}

function _pbEsc(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** 任务状态 → 共享 `uiStatusPill` 的语气。未知状态按中性处理。 */
function personalBotStatusTone(status) {
  // Tones come from the shared uiStatusPill set (success/attention/critical/
  // neutral/idle): a task that needs the user is "attention", a failure is
  // "critical", ordinary queued/running work is neutral.
  switch (status) {
    case 'completed': return 'success';
    case 'waiting_user': case 'recoverable': return 'attention';
    case 'failed': case 'cancelled': return 'critical';
    default: return 'neutral';
  }
}

function personalBotStatusLabel(status) {
  const key = `personal_bot.status.${status}`;
  const label = t(key);
  return label === key ? String(status || '') : label;
}

/** 执行设备：只有记录过设备才说得出是谁执行的。 */
function personalBotDeviceLabel(task) {
  if (!task || !task.deviceId) return t('personal_bot.device_unknown');
  return task.deviceIsCurrent ? t('personal_bot.device_this_machine') : t('personal_bot.device_other');
}

/** 证据区（纯函数）：页面、快照、逐文件发布结果，以及这次真的带入过的资产。 */
function personalBotEvidenceHtml(evidence, ctx) {
  const state = evidence || {};
  if ((state.loading || state.invalidated) && !state.data) return _pbEsc(t('personal_bot.evidence_loading'));
  if (state.error) return _pbEsc(t('personal_bot.evidence_failed'));
  const data = state.data;
  if (!data) return '';
  if (data.unavailable) return _pbEsc(t('personal_bot.evidence_unavailable'));
  const pages = Array.isArray(data.pages) ? data.pages : [];
  const snapshots = Array.isArray(data.snapshots) ? data.snapshots : [];
  const publishes = Array.isArray(data.publishes) ? data.publishes : [];
  const assets = Array.isArray(data.assets) ? data.assets : [];
  const delegation = data.delegation;
  if (!pages.length && !snapshots.length && !publishes.length && !assets.length && !delegation) {
    return _pbEsc(t('personal_bot.evidence_none'));
  }
  const rows = [];
  if (pages.length) {
    rows.push('<div class="chat-side-workbench-meta">' + _pbEsc(t('personal_bot.evidence_pages')) + '</div>');
    for (const page of pages) {
      rows.push('<div class="chat-side-workbench-meta"><span>' + _pbEsc(page.url) + '</span></div>');
    }
  }
  if (snapshots.length) {
    rows.push('<div class="chat-side-workbench-meta">' + _pbEsc(t('personal_bot.evidence_snapshots')) + '</div>');
    for (const shot of snapshots) {
      const label = shot.kind === 'screenshot'
        ? (shot.path ? String(shot.path).split(/[\\/]/).pop() : t('personal_bot.evidence_snapshot_unlabeled'))
        : t('personal_bot.evidence_snapshot_text');
      if (shot.kind === 'screenshot' && shot.path && shot.exists) {
        rows.push('<div>' + uiButton({
          label,
          role: 'ghost',
          size: 'sm',
          icon: 'file',
          attrs: { 'data-personal-bot-snapshot': shot.path, title: shot.path,
            ...(ctx?.routineId ? {'data-personal-bot-snapshot-routine':ctx.routineId,
              'data-personal-bot-snapshot-task':ctx.taskId,'data-personal-bot-snapshot-cid':ctx.conversationId} : {}) },
        }) + '</div>');
      } else {
        rows.push('<div class="chat-side-workbench-meta"><span>' + _pbEsc(label)
          + (shot.kind === 'screenshot' ? ' · ' + _pbEsc(t('personal_bot.evidence_file_missing')) : '')
          + '</span></div>');
      }
    }
  }
  if (publishes.length) {
    rows.push('<div class="chat-side-workbench-meta">' + _pbEsc(t('personal_bot.evidence_publishes')) + '</div>');
    for (const entry of publishes) {
      rows.push('<div class="chat-side-workbench-meta"><span>' + _pbEsc(entry.path) + '</span>'
        + uiStatusPill({ label: String(entry.status || ''), tone: entry.status === 'added' ? 'success' : entry.status === 'skipped' ? 'neutral' : 'critical' })
        + (entry.reason ? '<span>' + _pbEsc(entry.reason) + '</span>' : '')
        + '</div>');
    }
  }
  if (delegation && delegation.peerId) {
    const stateKey = `personal_bot.delegation.${delegation.state}`;
    const stateLabel = t(stateKey);
    const peer = ctx?.peers?.find((entry) => entry.agentId === delegation.peerId);
    rows.push('<div class="chat-side-workbench-meta">' + _pbEsc(t('personal_bot.delegation_label')) + '</div>');
    rows.push('<div class="chat-side-workbench-meta"><span>' + _pbEsc(peer?.displayName || delegation.peerId) + '</span>'
      + uiStatusPill({
        label: stateLabel === stateKey ? String(delegation.state || '') : stateLabel,
        tone: delegation.state === 'delivered' ? 'success'
          : delegation.state === 'failed' ? 'critical'
            : delegation.state === 'cancelled' ? 'neutral' : 'attention',
      })
      + '</div>');
  }
  if (assets.length) {
    const context = ctx || {};
    const confirmed = context.confirmed || new Set();
    rows.push('<div class="chat-side-workbench-meta">' + _pbEsc(t('personal_bot.evidence_assets')) + '</div>');
    for (const asset of assets) {
      const key = `${asset.assetId}@${asset.assetVersion}`;
      const already = confirmed.has(key);
      rows.push('<div class="chat-side-workbench-meta"><span>' + _pbEsc(asset.assetId) + ' · ' + _pbEsc(asset.assetVersion) + '</span>'
        + (already
          ? uiStatusPill({ label: t('personal_bot.rule_active'), tone: 'success' })
          : uiButton({
            label: t('personal_bot.confirm_for_bot'),
            role: 'ghost',
            size: 'sm',
            attrs: {
              'data-personal-bot-confirm-rule': key,
              'data-personal-bot-rule-task': context.taskId || '',
              title: t('personal_bot.confirm_for_bot_hint'),
            },
          }))
        + '</div>');
    }
  }
  return rows.join('');
}

/** 单个任务卡（纯函数，便于直接断言）。 Consumes the host presented state;
 *  the persisted enum is still the fallback fact, never the whole story. */
function _pbTaskStatusLabel(task, snapshot) {
  const process = snapshot?.process;
  const presented = process?.task?.taskId === task.taskId ? process.presentation : null;
  if (presented) {
    if (presented.blockedBy === 'gate') return t('personal_bot.status_blocked_gate');
    if (presented.blockedBy === 'conflict') return t('personal_bot.status_blocked_conflict');
    if (presented.blockedBy === 'step') return t('personal_bot.status_blocked_step');
    if (presented.presentedState === 'needs-verification') return t('personal_bot.status_needs_verification');
    if (presented.presentedState === 'waiting-collaborator') return t('personal_bot.status_waiting_collaborator');
  }
  // The durable background status alone is not evidence of a live run.
  if (task.status === 'background') return t('personal_bot.status_needs_verification');
  return task.status === 'failed' && task.errorCode === 'provider_network'
    ? t('personal_bot.network_interrupted') : personalBotStatusLabel(task.status);
}

function _pbTaskStatusTone(task, snapshot) {
  const process = snapshot?.process;
  const presented = process?.task?.taskId === task.taskId ? process.presentation : null;
  if (presented && (presented.blockedBy || ['needs-verification', 'waiting-collaborator'].includes(presented.presentedState))) return 'attention';
  if (!snapshot && task.status === 'background') return 'attention';
  return personalBotStatusTone(task.status);
}

function personalBotBindingHtml(binding) {
  if (!binding) return '';
  const space = binding.spaceId
    ? binding.spaceName || t('personal_bot.missing_space', { id: binding.spaceId })
    : t('personal_bot.default_space');
  const available = binding.availability?.canSend !== false;
  const reason = binding.availability?.reason;
  const key = 'personal_bot.binding_' + reason;
  const translated = reason ? t(key) : '';
  const label = available ? t('personal_bot.binding_ready')
    : translated && translated !== key ? translated : t('personal_bot.binding_unavailable');
  return '<div class="chat-side-workbench-meta"><span>' + _pbEsc(space) + '</span>'
    + uiStatusPill({ label: available ? label : t('personal_bot.binding_blocked'), tone: available ? 'neutral' : 'attention' })
    + (!available ? '<span role="status">' + _pbEsc(label) + '</span>' : '') + '</div>';
}

function _pbTaskWaitingFor(task, snapshot) {
  const process = snapshot?.process;
  const waiting = process?.task?.taskId === task.taskId ? process.presentation?.waitingFor : null;
  return waiting?.taskId === task.taskId ? waiting : task.waitingFor;
}

function personalBotTaskHtml(task, evidence, ctx) {
  if (!task || !task.taskId) return '';
  const outputs = Array.isArray(task.outputs) ? task.outputs : [];
  const busy = _personalBotTaskActionsInFlight.has(task.taskId);
  const canExecute = ctx?.canExecute !== false;
  const waitingFor = _pbTaskWaitingFor(task, ctx?.snapshot);
  const waitingUser = task.status === 'waiting_user' || waitingFor?.who === 'user';
  const metadataHtml = '<div class="chat-side-workbench-meta">'
    + '<span>' + _pbEsc(personalBotDeviceLabel(task)) + '</span>'
    + (task.updatedAt ? '<span>' + _pbEsc(String(task.updatedAt).replace('T', ' ').slice(0, 16)) + '</span>' : '') + '</div>';
  const evidenceButton = uiButton({
    label: t('personal_bot.evidence'), role: 'ghost', size: 'sm',
    attrs: { 'data-personal-bot-evidence': task.taskId, 'aria-expanded': evidence && evidence.data ? 'true' : 'false' },
  });
  const evidenceBody = '<div class="chat-side-workbench-evidence" data-personal-bot-evidence-body="' + _pbEsc(task.taskId) + '">'
    + personalBotEvidenceHtml(evidence, { ...(ctx || {}), taskId: task.taskId, title: task.title || '' }) + '</div>';
  const outputItems = outputs.map((output) => (
    '<li>' + uiButton({
      label: output.workspaceVersion
        ? t('personal_bot.current_workspace_file', { name: output.name || '' })
        : String(output.name || ''),
      role: 'ghost',
      size: 'sm',
      icon: 'file',
      attrs: {
        'data-personal-bot-output': output.receiptRef || '',
        'data-personal-bot-task': task.taskId,
        title: output.name || '',
      },
    }) + (output.collection ? uiStatusPill({
      label: t('personal_bot.collection_' + (output.collection.reason === 'not_indexable' ? 'not_indexable'
        : ['added', 'skipped', 'failed', 'timeout'].includes(output.collection.status) ? output.collection.status : 'unknown')),
      tone: ['failed', 'timeout'].includes(output.collection.status) ? 'attention' : 'neutral',
    }) : '') + '</li>'
  )).join('');
  return [
    '<div class="chat-side-workbench-task" data-personal-bot-task-id="' + _pbEsc(task.taskId) + '">',
    uiCard({
      bodyHtml: [
        '<div class="chat-side-workbench-task-head">',
        '<span class="chat-side-workbench-task-title">' + (ctx?.isRoot && !ctx?.summary ? _pbEsc(t('personal_bot.root_task')) + ' · ' : '') + _pbEsc(ctx?.title || task.title || (ctx?.summary ? t('personal_bot.root_task') : task.taskId)) + '</span>',
        uiStatusPill({ label: _pbTaskStatusLabel(task, ctx?.snapshot), tone: _pbTaskStatusTone(task, ctx?.snapshot) }),
        '</div>',
        ctx?.summaryHtml || '',
        ctx?.summary ? '' : metadataHtml,
        task.publication ? '<div class="chat-side-workbench-meta">' + _pbEsc(t('personal_bot.publication_' + task.publication.status, {
          delivered: task.publication.delivered, requested: task.publication.requested,
        })) + '</div>' : '',
        ['completed', 'failed'].includes(task.status) && ['pending', 'pending-recovery'].includes(task.resultDeliveryState)
          ? '<div class="chat-side-workbench-meta">' + _pbEsc(t('personal_bot.result_pending')) + '</div>' : '',
        // DS-03: an unknown outcome is not "pending" and never offers a blind retry.
        ['completed', 'failed'].includes(task.status) && task.resultDeliveryState === 'unknown'
          ? '<div class="chat-side-workbench-meta" data-personal-bot-delivery="unknown">' + _pbEsc(t('personal_bot.delivery_unknown')) + '</div>' : '',
        waitingUser
          ? '<div class="chat-side-workbench-meta">' + _pbEsc(t(waitingFor
            ? (waitingFor.what === 'form' ? 'personal_bot.waiting_form' : waitingFor.what === 'approval' ? 'personal_bot.status_blocked_gate' : 'personal_bot.waiting_unknown')
            : 'personal_bot.waiting_reply')) + '</div>' : '',
        task.recovery && task.recovery.mode !== 'none'
          ? '<div class="chat-side-workbench-meta" data-personal-bot-recovery="' + _pbEsc(task.recovery.mode) + '">' + _pbEsc(t(
            task.recovery.mode === 'verify-receipt' ? 'personal_bot.recovery_verify_receipt'
              : task.recovery.mode === 'inspect' ? 'personal_bot.recovery_inspect'
                : task.recovery.mode === 'resume' ? 'personal_bot.recovery_resume'
                  : 'personal_bot.recovery_retry_safe')) + '</div>' : '',
        busy ? '<div class="chat-side-workbench-meta" role="status">' + _pbEsc(t('personal_bot.action_busy')) + '</div>' : '',
        outputItems
          ? '<ul class="chat-side-workbench-outputs">' + outputItems + '</ul>'
          : ctx?.summary ? '' : '<div class="chat-side-workbench-meta">' + _pbEsc(t('personal_bot.outputs_empty')) + '</div>',
        (() => {
          const actions = ctx?.isChild ? {} : task.actions || {};
          const buttons = [];
          if (actions.abort) {
            buttons.push(uiButton({
              label: t('personal_bot.action_stop'),
              role: 'danger',
              size: 'sm',
              disabled: busy,
              attrs: { 'data-personal-bot-task-action': 'abort', 'data-personal-bot-task': task.taskId },
            }));
          }
          if (actions.retry) {
            buttons.push(uiButton({
              label: t('personal_bot.action_retry'),
              role: 'secondary',
              size: 'sm',
              disabled: busy || !canExecute,
              attrs: { 'data-personal-bot-task-action': 'retry', 'data-personal-bot-task': task.taskId },
            }));
          }
          if (actions.resume) {
            buttons.push(uiButton({
              label: t('personal_bot.action_resume'),
              role: 'secondary',
              size: 'sm',
              disabled: busy || !canExecute,
              attrs: { 'data-personal-bot-task-action': 'resume', 'data-personal-bot-task': task.taskId },
            }));
          }
          if (actions.recoverResult) {
            buttons.push(uiButton({
              label: t('personal_bot.action_recover_result'), role: 'secondary', size: 'sm', disabled: busy,
              attrs: { 'data-personal-bot-task-action': 'recover-result', 'data-personal-bot-task': task.taskId },
            }));
          }
          if (waitingUser) {
            buttons.push(uiButton({
              label: t('personal_bot.action_reply'), role: 'secondary', size: 'sm', disabled: !canExecute,
              attrs: { 'data-personal-bot-reply': task.taskId },
            }));
          }
          if (!ctx?.summary) buttons.push(evidenceButton);
          return buttons.join('');
        })(),
        ctx?.summary ? uiAccordion({
          attrs: { 'data-personal-bot-disclosure': 'execution:' + task.taskId },
          defaultOpen: ctx.openDisclosures?.has('execution:' + task.taskId) ? [0] : [],
          items: [{ title: t('personal_bot.execution_details'),
            bodyHtml: metadataHtml + evidenceButton + evidenceBody + (ctx.childrenHtml || '') }],
        }) : evidenceBody + (ctx?.childrenHtml || ''),
      ].join(''),
    }),
    '</div>',
  ].join('');
}

/** Root selection stays compatible with the old flat projection. Never choose
 * a recently updated child as the workbench's operation/delegation target. */
function _pbRootTasks(state) {
  if (Array.isArray(state.roots)) return state.roots;
  return (state.tasks || []).filter(task => !task.parentTaskId
    && (!task.rootTaskId || task.rootTaskId === task.taskId));
}

function _pbFocusTask(state) {
  const targeted = state.focusTaskId && _pbRootTasks(state).find(task => task.taskId === state.focusTaskId);
  if (targeted) return targeted;
  // Focus the newest request, regardless of status. The host orders rows by
  // update time, so an older waiting task can be first even after a new root
  // completes. Keep that history intact and never promote a newer child.
  const requestTime = task => {
    const created = Date.parse(task.createdAt);
    return Number.isFinite(created) ? created : Date.parse(task.updatedAt) || 0;
  };
  return _pbRootTasks(state).slice().sort((left, right) =>
    requestTime(right) - requestTime(left)
      || (Date.parse(right.updatedAt) || 0) - (Date.parse(left.updatedAt) || 0)
      || String(left.taskId).localeCompare(String(right.taskId)))[0] || null;
}

function _pbChildrenHtml(root, snapshot, ctx) {
  const process = snapshot.process?.task?.taskId === root.taskId ? snapshot.process : null;
  const children = Array.isArray(root.children) ? root.children : [];
  const rows = [];
  if (root.parentUnavailable) rows.push('<div class="chat-side-workbench-meta">' + _pbEsc(t('personal_bot.parent_unavailable')) + '</div>');
  if (process?.lastProgress) {
    rows.push('<div class="chat-side-workbench-meta" role="status">'
      + _pbEsc(t(process.lastProgress.labelKey))
      + (process.lastProgress.toolName ? ' · ' + _pbEsc(process.lastProgress.toolName) : '') + '</div>');
  }
  if (_pbFocusTask(snapshot)?.taskId === root.taskId && snapshot.processError) {
    rows.push('<div class="chat-side-workbench-meta">' + _pbEsc(t('personal_bot.process_unavailable')) + '</div>');
  }
  if (children.length && typeof uiAccordion === 'function') {
    rows.push(children.map(child => {
      const actor = process?.actors?.find(item => item.taskId === child.taskId)
        || process?.actors?.find(item => item.actorId === child.agentId);
      const directoryName = child.agentId && typeof _knownGroupActorLabel === 'function'
        ? _knownGroupActorLabel(snapshot.cid, child.agentId) : '';
      return uiAccordion({
        attrs: { 'data-personal-bot-child': child.taskId },
        defaultOpen: snapshot.openChildren?.has(child.taskId) ? [0] : [],
        items: [{
          title: t('personal_bot.child_task') + ' · ' + (directoryName || actor?.displayName || child.agentId || actor?.actorId || child.title || child.taskId),
          statusHtml: uiStatusPill({ label: _pbTaskStatusLabel(child, snapshot), tone: _pbTaskStatusTone(child, snapshot) }),
          bodyHtml: personalBotTaskHtml(child, snapshot.evidence?.[child.taskId], { ...ctx, isChild: true }),
        }],
      });
    }).join(''));
  }
  if (root.childrenTruncated) rows.push('<div class="chat-side-workbench-meta">' + _pbEsc(t('personal_bot.children_truncated')) + '</div>');
  return rows.join('');
}

/** A host kind is not a task goal. Keep concrete recorded titles verbatim;
 * generic/absent host titles get a local label without inferring source text. */
function _pbCurrentTaskTitle(task) {
  const title = typeof task.title === 'string' ? task.title.trim() : '';
  const genericTitles = ['Conversation task', 'Agent conversation', 'Group Chat run',
    'CogSeed task', 'Local CLI task', 'Commander turn', 'Agent turn', 'Worker turn'];
  const titleKey = typeof task.titleKey === 'string' && task.titleKey.startsWith('run_center.task_kind_')
    ? task.titleKey : '';
  return !title || genericTitles.includes(title) || (titleKey && title === t(titleKey))
    ? t('personal_bot.current_task') : title;
}

/** Only recorded progress and the current root's collaborators belong in the
 * primary inspector card. Full task/evidence controls stay in native disclosures. */
function _pbCurrentSummaryHtml(root, snapshot) {
  const process = snapshot.process?.task?.taskId === root.taskId ? snapshot.process : null;
  const rows = [];
  if (process?.lastProgress) {
    rows.push('<div class="chat-side-workbench-meta" role="status">'
      + _pbEsc(t(process.lastProgress.labelKey))
      + (process.lastProgress.toolName ? ' · ' + _pbEsc(process.lastProgress.toolName) : '') + '</div>');
  }
  if (snapshot.processError) rows.push('<div class="chat-side-workbench-meta" role="status">'
    + _pbEsc(t('personal_bot.process_unavailable')) + '</div>');
  for (const child of root.children || []) {
    const actor = process?.actors?.find(item => item.taskId === child.taskId)
      || process?.actors?.find(item => item.actorId === child.agentId);
    const name = child.agentId && typeof _knownGroupActorLabel === 'function'
      ? _knownGroupActorLabel(snapshot.cid, child.agentId) : '';
    rows.push('<div class="chat-side-workbench-meta"><span>'
      + _pbEsc(name || actor?.displayName || child.title || t('personal_bot.child_task')) + '</span>'
      + uiStatusPill({ label: _pbTaskStatusLabel(child, snapshot), tone: _pbTaskStatusTone(child, snapshot) })
      + (child.status === 'waiting_user' ? uiButton({
        label: t('personal_bot.action_reply'), role: 'secondary', size: 'sm',
        disabled: snapshot.binding.availability?.canSend === false,
        attrs: { 'data-personal-bot-reply': child.taskId },
      }) : '') + '</div>');
  }
  return rows.join('');
}

/** Evidence may outlive a current-CID task refresh only while this exact
 * verified routine receipt still owns it. No CID-wide cache exemption. */
function _pbRoutineEvidenceIdentity(routineId, taskId, state = _personalBotPane) {
  if (!state.binding?.agentId || state.routinesError) return null;
  const routine = (state.routines || []).find(row => row.routineId === routineId);
  const latest = routine?.latestRun;
  if (!latest || latest.rootTaskId !== taskId || !latest.conversationId || !latest.runKey
    || !Number.isSafeInteger(latest.generation) || latest.generation < 1
    || !['dispatched', 'completed', 'failed', 'cancelled'].includes(latest.phase)
    || !latest.executionStatus) return null;
  return JSON.stringify([typeof currentUserId === 'string' ? currentUserId : '', state.binding.agentId,
    state.cid, state.version, _pbRoutineEpoch, routineId, taskId, latest.conversationId, latest.runKey, latest.generation]);
}

function _pbRoutineEvidenceMatches(taskId, evidence) {
  return !!evidence?.routineId && !!evidence.routineOwner
    && evidence.routineOwner === _pbRoutineEvidenceIdentity(evidence.routineId, taskId);
}

function _pbPruneRoutineEvidence() {
  for (const [taskId, evidence] of Object.entries(_personalBotPane.evidence)) {
    if (evidence.routineId && !_pbRoutineEvidenceMatches(taskId, evidence)) delete _personalBotPane.evidence[taskId];
  }
}

/** 例程区（纯函数）：这个 Bot 的例程、时区、漏跑策略与上次运行。 */
function personalBotRoutinesHtml(routines, state) {
  const list = Array.isArray(routines) ? routines : [];
  const snapshot = state || {};
  if (snapshot.routinesError) {
    return '<div class="chat-side-workbench-meta">' + _pbEsc(t('personal_bot.routines_failed')) + '</div>';
  }
  if (!list.length && snapshot.routinesLoading) return '<div class="chat-side-workbench-meta">'+_pbEsc(t('personal_bot.loading'))+'</div>';
  if (!list.length) {
    return '<div class="chat-side-workbench-meta">' + _pbEsc(t('personal_bot.routines_empty')) + '</div>';
  }
  return list.map((routine) => {
    const policyKey = `personal_bot.missed_${routine.missedRunPolicy}`;
    const busy=_pbRoutineIntents.has(routine.routineId);
    const latest=routine.latestRun;
    const owner = _pbRoutineEvidenceIdentity(routine.routineId, latest?.rootTaskId, {...snapshot, routines:list});
    const cached = owner && snapshot.evidence?.[latest.rootTaskId];
    const evidence = cached?.routineOwner === owner ? cached : null;
    const policyLabel = t(policyKey);
    return [
      '<div class="chat-side-workbench-rule">',
      '<div class="chat-side-workbench-task-head">',
      '<span class="chat-side-workbench-task-title">' + _pbEsc(routine.title || routine.routineId) + '</span>',
      uiStatusPill({
        label: routine.pausedReason
          ? t(`personal_bot.routine_paused_${routine.pausedReason}`)
          : (routine.enabled ? t('personal_bot.routine_enabled') : t('personal_bot.routine_disabled')),
        tone: routine.pausedReason ? 'attention' : (routine.enabled ? 'success' : 'neutral'),
      }),
      '</div>',
      '<div class="chat-side-workbench-meta">',
      '<span>' + _pbEsc(routine.timezone || '') + '</span>',
      '<span>' + _pbEsc(policyLabel === policyKey ? String(routine.missedRunPolicy || '') : policyLabel) + '</span>',
      routine.lastRunAt
        ? '<span>' + _pbEsc(t('personal_bot.routine_last_run', { at: String(routine.lastRunAt).replace('T', ' ').slice(0, 16) })) + '</span>'
        : '<span>' + _pbEsc(t('personal_bot.routine_never_run')) + '</span>',
      routine.backgroundConfirmed ? '<span>' + _pbEsc(t('personal_bot.routine_background_ok')) + '</span>' : '',
      '</div>',
      routine.ledgerIssues?.length ? '<div class="chat-side-workbench-meta">'+_pbEsc(t('personal_bot.routines_failed'))+'</div>' : '',
      routine.adoptionReason || routine.blockReason ? '<div class="chat-side-workbench-meta">'+_pbEsc(t('personal_bot.routine_blocked',{reason:t('personal_bot.routine_reason.'+(routine.adoptionReason||routine.blockReason))}))+'</div>' : '',
      routine.generation ? '<div class="chat-side-workbench-meta">'+_pbEsc(t('personal_bot.routine_generation',{generation:routine.generation}))+'</div>' : '',
      latest ? '<div class="chat-side-workbench-meta">'+_pbEsc(latest.phase==='awaiting_reconciliation'
        ?t('personal_bot.routine_awaiting'):latest.executionStatus?personalBotStatusLabel(latest.executionStatus):t('personal_bot.routine_phase.'+latest.phase))+'</div>' : '',
      routine.decision ? '<div class="chat-side-workbench-meta">'+_pbEsc(t('personal_bot.routine_decision',{at:routine.decision.plannedAtUtc,generation:routine.decision.generation}))+'</div>' : '',
      routine.decision && !routine.adoptionReason && !routine.ledgerIssues?.length
        ? uiButton({label:t('personal_bot.routine_replay'),role:'ghost',size:'sm',disabled:busy,loading:busy,
          attrs:{'data-personal-bot-replay-routine':routine.routineId}}) : '',
      latest?.rootTaskId && latest.conversationId ? uiButton({label:t('personal_bot.routine_open'),role:'ghost',size:'sm',attrs:{'data-personal-bot-routine-open':latest.conversationId}}) : '',
      owner ? uiButton({label:t('personal_bot.evidence'),role:'ghost',size:'sm',attrs:{'data-personal-bot-evidence':latest.rootTaskId,
        'data-personal-bot-routine-evidence':routine.routineId,'aria-expanded':evidence?'true':'false'}}) : '',
      owner && evidence ? '<div class="chat-side-workbench-evidence" data-personal-bot-evidence-body="'+_pbEsc(latest.rootTaskId)+'" aria-live="polite">'
        +personalBotEvidenceHtml(evidence,{taskId:latest.rootTaskId,routineId:routine.routineId,conversationId:latest.conversationId,title:routine.title||'',peers:snapshot.peers,
          confirmed:new Set((snapshot.rules||[]).filter(rule=>!rule.revokedAt).map(rule=>`${rule.assetId}@${rule.assetVersion}`))})+'</div>' : '',
      latest?.rootTaskId && ['created','queued','running','background','waiting_user','recoverable'].includes(latest.executionStatus)
        ? uiButton({label:t(_personalBotTaskActionsInFlight.has(latest.rootTaskId)?'personal_bot.action_busy':'personal_bot.action_stop'),role:'ghost',size:'sm',disabled:_personalBotTaskActionsInFlight.has(latest.rootTaskId),loading:_personalBotTaskActionsInFlight.has(latest.rootTaskId),
          attrs:{'data-personal-bot-task-action':'abort','data-personal-bot-task':latest.rootTaskId}}) : '',
      '</div>',
    ].join('');
  }).join('');
}

/**
 * 委派区（纯函数）：对端用按钮选，不引入需要 hydrate 的选择器。
 *
 * 载荷先由主进程预检（本机路径 / 私有资产会被拒），预检不过就不发；没有对端
 * 或没有任务时明确说明，而不是给一个点了没用的按钮。
 */
function personalBotDelegationHtml(state) {
  const snapshot = state || {};
  const peers = Array.isArray(snapshot.peers) ? snapshot.peers : [];
  const task = _pbFocusTask(snapshot);
  if (snapshot.peersError) {
    return '<div class="chat-side-workbench-meta">' + _pbEsc(t('personal_bot.delegation_peers_failed')) + '</div>';
  }
  if (!peers.length) {
    return '<div class="chat-side-workbench-meta">' + _pbEsc(t('personal_bot.delegation_no_peer')) + '</div>';
  }
  if (!task) {
    return '<div class="chat-side-workbench-meta">' + _pbEsc(t('personal_bot.delegation_no_task')) + '</div>';
  }
  const choices = peers.map((peer) => uiButton({
    label: t('personal_bot.delegation_send_to', { peer: peer.displayName || peer.agentId }),
    role: 'ghost',
    size: 'sm',
    attrs: { 'data-personal-bot-delegate': task.taskId, 'data-personal-bot-delegate-peer': peer.agentId },
  })).join('');
  return [
    '<div class="chat-side-workbench-meta">' + _pbEsc(t('personal_bot.delegation_target', { task: task.title || task.taskId })) + '</div>',
    uiTextarea({
      id: 'personal-bot-delegation-message',
      rows: 3,
      value: '',
      placeholder: t('personal_bot.delegation_message_hint'),
      attrs: { 'data-personal-bot-delegation-message': '' },
    }),
    '<div class="chat-side-workbench-meta">' + _pbEsc(t('personal_bot.delegation_pick_peer')) + '</div>',
    choices,
  ].join('');
}

/** 后台驻留能力一行（纯函数）：关窗口后到底还会不会继续调度。 */
function personalBotBackgroundHtml(capability) {
  const state = capability || null;
  if (!state || !state.code) return '';
  const key = `personal_bot.background.${state.code}`;
  const label = t(key);
  return '<div class="chat-side-workbench-meta">'
    + uiStatusPill({ label: label === key ? String(state.code) : label, tone: state.scheduling ? 'success' : 'neutral' })
    + '</div>';
}

/** 规则引用区（纯函数）：适用范围、确认版本、来源任务，可撤销。 *//** 规则引用区（纯函数）：适用范围、确认版本、来源任务，可撤销。 */
function personalBotRulesHtml(rules, state) {
  const list = Array.isArray(rules) ? rules : [];
  const snapshot = state || {};
  if (snapshot.rulesError) {
    return '<div class="chat-side-workbench-meta">' + _pbEsc(t('personal_bot.rules_failed')) + '</div>';
  }
  if (!list.length) {
    return '<div class="chat-side-workbench-meta">' + _pbEsc(t('personal_bot.rules_empty')) + '</div>';
  }
  return list.map((rule) => {
    const active = !rule.revokedAt;
    return [
      '<div class="chat-side-workbench-rule">',
      '<div class="chat-side-workbench-task-head">',
      '<span class="chat-side-workbench-task-title">' + _pbEsc(rule.purpose || rule.assetId) + '</span>',
      uiStatusPill({
        label: active ? t('personal_bot.rule_active') : t('personal_bot.rule_revoked'),
        tone: active ? 'success' : 'neutral',
      }),
      '</div>',
      '<div class="chat-side-workbench-meta">',
      '<span>' + _pbEsc(t('personal_bot.rule_version', { version: rule.assetVersion })) + '</span>',
      rule.sourceTaskId ? '<span>' + _pbEsc(t('personal_bot.rule_source', { task: rule.sourceTaskId })) + '</span>' : '',
      '</div>',
      active
        ? uiButton({
          label: t('personal_bot.rule_revoke'),
          role: 'ghost',
          size: 'sm',
          attrs: { 'data-personal-bot-revoke-rule': rule.ruleId, 'data-personal-bot-rule-agent': rule.agentId || '' },
        })
        : '',
      '</div>',
    ].join('');
  }).join('');
}

/** 面板正文（纯函数）。 */
function personalBotWorkbenchBodyHtml(state, options = {}) {
  const snapshot = state || {};
  const bindingHtml = snapshot.section === 'tasks' && snapshot.binding?.availability?.canSend !== false
    ? '' : personalBotBindingHtml(snapshot.binding);
  if (snapshot.loading && !(snapshot.tasks || []).length) {
    return bindingHtml + '<div class="chat-side-workbench-meta">' + _pbEsc(t('personal_bot.loading')) + '</div>';
  }
  if (snapshot.error) {
    return bindingHtml + '<div class="chat-side-workbench-meta">' + _pbEsc(t('personal_bot.load_failed')) + '</div>';
  }
  if (!snapshot.binding) {
    return uiEmptyState({ title: t('personal_bot.pane_unbound') });
  }
  const tasks = _pbRootTasks(snapshot);
  const evidence = snapshot.evidence || {};
  const confirmedRules = new Set((Array.isArray(snapshot.rules) ? snapshot.rules : [])
    .filter((rule) => !rule.revokedAt)
    .map((rule) => `${rule.assetId}@${rule.assetVersion}`));
  // 没有任务不代表没有别的可看：规则、例程和后台能力仍要显示。
  const tasksHtml = tasks.length
    ? tasks.map((task) => {
      const ctx = { confirmed: confirmedRules, peers: snapshot.peers, canExecute: snapshot.binding.availability?.canSend !== false };
      return personalBotTaskHtml(task, evidence[task.taskId], { snapshot,
        ...ctx, isRoot: true, childrenHtml: _pbChildrenHtml(task, snapshot, ctx),
      });
    }).join('')
    : uiEmptyState({ title: t('personal_bot.tasks_empty') });
  const rulesSection = [
    '<div class="chat-side-workbench-section">',
    '<div class="chat-side-workbench-section-title">' + _pbEsc(t('personal_bot.rules_title')) + '</div>',
    personalBotRulesHtml(snapshot.rules, snapshot),
    '</div>',
  ].join('');
  const routinesSection = [
    '<div class="chat-side-workbench-section">',
    '<div class="chat-side-workbench-section-title">' + _pbEsc(t('personal_bot.routines_title')) + '</div>',
    personalBotRoutinesHtml(snapshot.routines, snapshot),
    '</div>',
  ].join('');
  const delegationSection = [
    '<div class="chat-side-workbench-section">',
    '<div class="chat-side-workbench-section-title">' + _pbEsc(t('personal_bot.delegation_title')) + '</div>',
    personalBotDelegationHtml(snapshot),
    '</div>',
  ].join('');
  const backgroundSection = personalBotBackgroundHtml(snapshot.background);
  if (snapshot.section === 'tasks') {
    const focus = _pbFocusTask(snapshot);
    if (!focus) return options.operations ? '' : bindingHtml + uiEmptyState({ title: t('personal_bot.tasks_empty') });
    const ctx = { confirmed: confirmedRules, peers: snapshot.peers,
      canExecute: snapshot.binding.availability?.canSend !== false };
    const current = personalBotTaskHtml(focus, evidence[focus.taskId], { ...ctx, snapshot,
      isRoot: true, summary: true, title: _pbCurrentTaskTitle(focus), openDisclosures: snapshot.openDisclosures,
      summaryHtml: _pbCurrentSummaryHtml(focus, snapshot), childrenHtml: _pbChildrenHtml(focus, snapshot, ctx),
    });
    const history = tasks.filter(task => task.taskId !== focus.taskId);
    const historyHtml = history.length ? uiAccordion({
      attrs: { 'data-personal-bot-disclosure': 'history' },
      defaultOpen: snapshot.openDisclosures?.has('history') ? [0] : [],
      items: [{ title: t('personal_bot.task_history'), meta: String(history.length),
        bodyHtml: history.map(task => personalBotTaskHtml(task, evidence[task.taskId], { ...ctx, snapshot,
          isRoot: true, childrenHtml: _pbChildrenHtml(task, snapshot, ctx) })).join('') }],
    }) : '';
    const delegationHtml = uiAccordion({
      attrs: { 'data-personal-bot-disclosure': 'delegation' },
      defaultOpen: snapshot.openDisclosures?.has('delegation') ? [0] : [],
      items: [{ title: t('personal_bot.delegation_title'), bodyHtml: personalBotDelegationHtml(snapshot) }],
    });
    const content = bindingHtml + current + historyHtml + delegationHtml;
    return options.operations ? uiAccordion({
      attrs: { 'data-personal-bot-disclosure': 'operations' },
      defaultOpen: snapshot.openDisclosures?.has('operations') ? [0] : [],
      items: [{ title: t('personal_bot.task_actions'), bodyHtml: content }],
    }) : content;
  }
  if (snapshot.section === 'rules') return bindingHtml + rulesSection;
  if (snapshot.section === 'routines') return bindingHtml + routinesSection + backgroundSection;
  return bindingHtml + tasksHtml + rulesSection + routinesSection + delegationSection + backgroundSection;
}

const PERSONAL_BOT_STARTERS = { materials: 'file', browser: 'globe' };
const _personalBotFocusMarkup = new WeakMap();

function _pbPaintFocusSlot(id, html) {
  const slot = _pbPaneEl(id);
  if (!slot) return;
  slot.hidden = !html;
  if (_personalBotFocusMarkup.get(slot) === html) return;
  _personalBotFocusMarkup.set(slot, html);
  slot.innerHTML = html;
}

function _pbRenderFocus() {
  const bot = _personalBotPane.binding?.bot;
  window.personalBotNavigation?.sync(_personalBotPane.binding, _personalBotPane.cid);
  if (!_personalBotPane.binding) {
    _pbPaintFocusSlot('personal-bot-focus-actions', '');
    _pbPaintFocusSlot('personal-bot-welcome', '');
    _pbPaintFocusSlot('personal-bot-workspace-tabs', '');
    return;
  }
  const available = _personalBotPane.binding.availability?.canSend !== false;
  const botName = bot?.name || _personalBotPane.binding.agentId;
  const focus = _pbFocusTask(_personalBotPane);
  const currentTask = focus && focus.status !== 'completed' && focus.status !== 'cancelled' ? focus : null;
  const actions = [
    currentTask ? '<span class="personal-bot-focus-status">'
      + uiStatusPill({ label: _pbTaskStatusLabel(currentTask, _personalBotPane), tone: _pbTaskStatusTone(currentTask, _personalBotPane) })
      + '</span>' : '',
    uiButton({
      label: t('conversation_info.toggle_title'), role: 'ghost', size: 'sm', icon: 'panel',
      attrs: { 'data-personal-bot-show-details': '', 'aria-controls': 'chat-side-workbench' },
    }),
  ].join('');
  _pbPaintFocusSlot('personal-bot-focus-actions', actions);

  if (!window.personalBotNavigation && typeof uiTabs === 'function') {
    const section = _personalBotPane.section;
    const space = _personalBotPane.binding.spaceId
      ? _personalBotPane.binding.spaceName || t('personal_bot.missing_space', { id: _personalBotPane.binding.spaceId })
      : t('personal_bot.default_space');
    const identity = '<span class="personal-bot-workspace-identity" title="' + _pbEsc(space + ' · ' + botName) + '">'
      + _pbEsc(space + ' · ' + t('personal_bot.active_assistant', { name: botName })) + '</span>';
    const tabs = uiTabs({
      ariaLabel: t('personal_bot.directory_title'),
      value: section,
      items: ['chat', 'tasks', 'rules', 'routines'].map(value => ({ value, label: t('personal_bot.tab_' + value) })),
    });
    _pbPaintFocusSlot('personal-bot-workspace-tabs', identity + tabs);
    if (typeof hydrateUiTabs === 'function') {
      const host = _pbPaneEl('personal-bot-workspace-tabs');
      if (host) hydrateUiTabs(host);
    }
  }


  const starters = !available || bot?.enabled === false ? '' : Object.entries(PERSONAL_BOT_STARTERS).map(([key, icon]) => uiButton({
    label: t('personal_bot.focus_' + key), role: 'secondary', size: 'sm', icon,
    attrs: { 'data-personal-bot-starter': key },
  })).join('');
  _pbPaintFocusSlot('personal-bot-welcome', [
    '<div class="personal-bot-welcome-content">',
    typeof uiIconHtml === 'function' ? '<span class="personal-bot-welcome-icon" aria-hidden="true">' + uiIconHtml('sparkles') + '</span>' : '',
    '<h2>' + _pbEsc(botName) + '</h2>',
    '<p>' + _pbEsc(t(!available || bot?.enabled === false ? 'personal_bot.focus_unavailable' : 'personal_bot.focus_ask')) + '</p>',
    starters ? '<div class="personal-bot-starters">' + starters + '</div>' : '',
    '</div>',
  ].join(''));
}

function fillPersonalBotDraft(key) {
  const bot = _personalBotPane.binding?.bot;
  const input = _pbPaneEl('chat-input');
  if (!bot || bot.enabled === false || !input || !Object.hasOwn(PERSONAL_BOT_STARTERS, key)) return false;
  if (input.value.trim()) {
    if (typeof focusChatRichComposer !== 'function' || !focusChatRichComposer(input)) input.focus();
    return false;
  }
  input.value = t('personal_bot.focus_' + key + '_prompt');
  if (typeof syncChatRichComposerFromTextarea === 'function') syncChatRichComposerFromTextarea(input);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  if (typeof focusChatRichComposer !== 'function' || !focusChatRichComposer(input)) input.focus();
  return true;
}

function _pbRenderPane() {
  _pbPruneRoutineEvidence();
  _pbRenderFocus();
  const body = _pbPaneEl('chat-side-workbench-body');
  if (body) {
    // Keep native disclosure state across task events and evidence loads. The
    // shared accordion continues to own semantics/keyboard behavior.
    for (const host of body.querySelectorAll?.('[data-personal-bot-child]') || []) {
      const taskId = host.getAttribute('data-personal-bot-child');
      if (host.querySelector('details')?.open) _personalBotPane.openChildren.add(taskId);
      else _personalBotPane.openChildren.delete(taskId);
    }
    for (const host of body.querySelectorAll?.('[data-personal-bot-disclosure]') || []) {
      const key = host.getAttribute('data-personal-bot-disclosure');
      if (host.querySelector('details')?.open) _personalBotPane.openDisclosures.add(key);
      else _personalBotPane.openDisclosures.delete(key);
    }
    body.innerHTML = personalBotWorkbenchBodyHtml(_personalBotPane, {
      operations: window.personalBotNavigation?.isHosted() === true,
    });
  }
  const name = _pbPaneEl('chat-side-workbench-name');
  if (name) {
    const bot = _personalBotPane.binding && _personalBotPane.binding.bot;
    name.textContent = bot ? bot.name : t('personal_bot.workbench_tab');
  }
  const tools = _pbPaneEl('chat-side-workbench-tools');
  if (tools) {
    tools.innerHTML = uiButton({
      label: t('personal_bot.refresh'),
      role: 'ghost',
      size: 'sm',
      icon: 'refresh',
      attrs: { 'data-personal-bot-refresh': '' },
    });
  }
  const panel = _pbPaneEl('chat-side-workbench');
  if (panel && typeof applyDomI18n === 'function') applyDomI18n(panel);
  window.personalBotNavigation?.paint();
  // The hosted run context keeps legacy receipts/permissions, while the live
  // task cards above own task actions. Reconcile presentation after task data
  // arrives without another IPC read or duplicate native-task cards.
  if (window.personalBotNavigation?.isHosted()) window.ConversationInfo?.refreshPresentation();
}

/** 读绑定（一次 IPC），非个人 Bot 会话直接收起标签。 */
function syncPersonalBotWorkbench(cid) {
  const target = cid || (typeof currentCid === 'string' ? currentCid : '');
  if (_personalBotPane.cid === target && _personalBotPane.bindingLoad) return _personalBotPane.bindingLoad;
  _pbDisposeWatch();
  _personalBotPane.cid = target || '';
  _personalBotPane.version += 1;
  _personalBotPane.binding = null;
  _personalBotPane.section = 'chat';
  _personalBotPane.focusTaskId = null;
  _personalBotPane.tasks = [];
  _personalBotPane.roots = null;
  _personalBotPane.process = null;
  _personalBotPane.processError = false;
  _personalBotPane.openChildren = new Set();
  _personalBotPane.openDisclosures = new Set();
  _personalBotPane.evidence = {};
  const body = _pbPaneEl('chat-side-workbench-body');
  if (body) body.innerHTML = '';
  _personalBotPane.loading = false;
  _pbRenderFocus();
  _setPersonalBotPaneAvailable(false);
  if (!target || !window.cogseed || typeof window.cogseed.invoke !== 'function') {
    _personalBotPane.bindingLoad = null;
    return Promise.resolve();
  }
  const load = _pbLoadBinding(target, _personalBotPane.version).finally(() => {
    if (_personalBotPane.bindingLoad === load) _personalBotPane.bindingLoad = null;
  });
  _personalBotPane.bindingLoad = load;
  return load;
}

async function _pbLoadBinding(target, version) {
  let binding = null;
  try {
    const res = await window.cogseed.invoke('personal_bot.binding', { cid: target });
    binding = res && res.ok !== false && res.binding ? res.binding : null;
  } catch (error) {
    _personalBotLog.warn('personal bot binding lookup failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  if (_personalBotPane.cid !== target || _personalBotPane.version !== version) return;
  _personalBotPane.binding = binding;
  _personalBotPane.tasks = [];
  _personalBotPane.error = '';
  _personalBotPane.evidence = {};
  _personalBotPane.rules = [];
  _personalBotPane.rulesError = '';
  _personalBotPane.routines = [];
  _personalBotPane.routinesError = '';
  _personalBotPane.peers = [];
  _personalBotPane.peersError = '';
  _personalBotPane.background = null;
  _setPersonalBotPaneAvailable(!!binding);
  const input = _pbPaneEl('chat-input');
  if (input && typeof input.setAttribute === 'function') {
    const key = binding ? 'personal_bot.composer_hint' : 'chat.input_placeholder';
    input.setAttribute('data-i18n-placeholder', key);
    if (!input.disabled && typeof isConvPending === 'function' && !isConvPending(target)) input.placeholder = t(key);
  }
  if (typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent('personal-bot:conversation', { detail: { cid: target, agentId: binding?.agentId } }));
  }
  if (!binding) { _pbRenderPane(); return; }

  _pbStartWatch();
  await refreshPersonalBotWorkbench({ refreshBinding: false });
  if (_personalBotPane.cid !== target || _personalBotPane.version !== version) return;
  void refreshPersonalBotRoutines();
  void refreshPersonalBotDelegationPeers();
  void refreshPersonalBotBackground();
}

/** 可委派的对端：读既有注册表，桥未启动时为空。 */
async function refreshPersonalBotDelegationPeers() {
  try {
    const res = await window.cogseed.invoke('personal_bot.delegation_peers', {});
    _personalBotPane.peers = res && res.ok !== false && Array.isArray(res.peers) ? res.peers : [];
    _personalBotPane.peersError = '';
  } catch (error) {
    _personalBotPane.peersError = error instanceof Error ? error.message : String(error);
    _personalBotPane.peers = [];
  }
  _pbRenderPane();
}

/** 把这条会话的最近一个任务委派给选中的对端（先预检载荷，再发送）。 */
async function delegatePersonalBotTask(taskId, peerId) {
  if (!taskId || !peerId) return false;
  const box = document.querySelector('[data-personal-bot-delegation-message]');
  const message = box && typeof box.value === 'string' ? box.value.trim() : '';
  if (!message) {
    if (typeof uiToast === 'function') uiToast(t('personal_bot.delegation_message_required'), { variant: 'warning' });
    return false;
  }
  try {
    const check = await window.cogseed.invoke('personal_bot.delegation_payload', { payload: { message } });
    if (!check || check.ok === false) {
      if (typeof uiToast === 'function') uiToast(t('personal_bot.delegation_payload_rejected'), { variant: 'warning' });
      return false;
    }
    const res = await window.cogseed.invoke('personal_bot.delegate', {
      parentTaskId: taskId, peerId, message, purpose: t('personal_bot.delegation_purpose'),
    });
    if (!res || res.ok === false) {
      const code = (res && res.error) || 'delegate_failed';
      if (typeof uiToast === 'function') {
        uiToast(code === 'peer_unavailable' ? t('personal_bot.delegation_peer_gone') : t('personal_bot.delegation_failed'), { variant: 'warning' });
      }
      return false;
    }
  } catch (error) {
    _personalBotLog.warn('personal bot delegation failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    if (typeof uiToast === 'function') uiToast(t('personal_bot.delegation_failed'), { variant: 'warning' });
    return false;
  }
  if (typeof uiToast === 'function') uiToast(t('personal_bot.delegation_sent'), { variant: 'success' });
  return true;
}

/** 例程与规则同源（都属于这个 Bot），失败只影响这一段。 */
let _pbRoutineEpoch = 0;
let _pbRoutineRead = null;
const _pbRoutineIntents = new Map();
function _pbRoutineScope() {
  const cid=_personalBotPane.cid, version=_personalBotPane.version, epoch=_pbRoutineEpoch;
  const agentId=_personalBotPane.binding?.agentId;
  const account=typeof currentUserId==='string'?currentUserId:'';
  return () => !!agentId && _personalBotPane.cid===cid && _personalBotPane.version===version
    && _pbRoutineEpoch===epoch && _personalBotPane.binding?.agentId===agentId
    && account===(typeof currentUserId==='string'?currentUserId:'') && _pbVisibleConversation(cid);
}
async function refreshPersonalBotRoutines() {
  const binding = _personalBotPane.binding;
  if (!binding || !_pbVisibleConversation()) return;
  const current=_pbRoutineScope(), request={};
  _pbRoutineRead=request;
  _personalBotPane.routinesLoading=true;
  _pbRenderPane();
  try {
    const res = await window.cogseed.invoke('personal_bot.routines', {agentId:binding.agentId});
    if (!current() || _pbRoutineRead!==request) return;
    if (!res || res.ok===false || !Array.isArray(res.routines)) throw new Error(res?.error || 'routine read failed');
    _personalBotPane.routines=res.routines;
    _personalBotPane.routinesError='';
    _pbPruneRoutineEvidence();
  } catch (error) {
    if (!current() || _pbRoutineRead!==request) return;
    _personalBotPane.routinesError=error instanceof Error?error.message:String(error);
  } finally {
    if (current() && _pbRoutineRead===request) {
      _pbRoutineRead=null;_personalBotPane.routinesLoading=false;_pbRenderPane();
    }
  }
}

/** 能力只读一次：它回答的是"整台机器现在能不能后台调度"，与具体任务无关。 */
async function refreshPersonalBotBackground() {
  try {
    const res = await window.cogseed.invoke('personal_bot.background', {});
    if (!res || res.ok === false) return;
    _personalBotPane.background = { scheduling: res.scheduling === true, code: String(res.code || '') };
    _pbRenderPane();
  } catch (error) {
    _personalBotLog.warn('personal bot background capability failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

function refreshPersonalBotWorkbench(options = {}) {
  const cid = _personalBotPane.cid;
  const version = _personalBotPane.version;
  if (!cid || !_personalBotPane.binding || !_pbVisibleConversation(cid)) return Promise.resolve();
  _pbStartWatch();
  if (_pbRefreshInFlight?.cid === cid && _pbRefreshInFlight.version === version) {
    _pbRefreshInFlight.dirty = true;
    return _pbRefreshInFlight.promise;
  }
  if (_pbRefreshTimer !== null) clearTimeout(_pbRefreshTimer);
  _pbRefreshTimer = null;
  const request = { cid, version, dirty: false, promise: null };
  _pbRefreshInFlight = request;
  request.promise = _pbReadWorkbench(options).finally(() => {
    if (_pbRefreshInFlight !== request) return;
    _pbRefreshInFlight = null;
    if (request.dirty && _personalBotPane.cid === cid && _personalBotPane.version === version
      && _pbVisibleConversation(cid)) _pbScheduleRefresh();
  });
  return request.promise;
}

// Real account lifecycle generation + authoritative conversation row. A read
// that started in another account/space owner must not commit into the pane.
let _pbAccountGeneration = 0;
try {
  const onPush = typeof window !== 'undefined' && window.cogseed && typeof window.cogseed.onPushEvent === 'function';
  if (onPush) {
    const bump = () => { _pbAccountGeneration += 1; };
    window.cogseed.onPushEvent('hub-account:state-changed', bump);
    window.cogseed.onPushEvent('hub-account:login-result', bump);
  }
} catch (_) { /* uid comparison still catches observed switches */ }
function _pbAuthorityKey(cid) {
  try {
    const row = typeof conversations !== 'undefined' && Array.isArray(conversations)
      ? conversations.find((item) => item && item.conversation_id === cid) : null;
    if (!row) return '';
    return `${typeof row.space_id === 'string' ? row.space_id : ''}|${typeof row.personal_bot_agent_id === 'string' ? row.personal_bot_agent_id : ''}`;
  } catch (_) { return ''; }
}

async function _pbReadWorkbench(options) {
  const cid = _personalBotPane.cid;
  const version = _personalBotPane.version;
  const refreshVersion = ++_personalBotPane.refreshVersion;
  const account = typeof currentUserId === 'undefined' ? '' : currentUserId;
  const accountGeneration = _pbAccountGeneration;
  const authority = _pbAuthorityKey(cid);
  let bindingVerified = options.refreshBinding === false;
  const current = () => _personalBotPane.cid === cid && _personalBotPane.version === version
    && _personalBotPane.refreshVersion === refreshVersion && _pbVisibleConversation(cid)
    && (typeof currentUserId === 'undefined' ? '' : currentUserId) === account
    && _pbAccountGeneration === accountGeneration && _pbAuthorityKey(cid) === authority;
  _personalBotPane.loading = true;
  _pbRenderPane();
  try {
    if (options.refreshBinding !== false) {
      const binding = await window.cogseed.invoke('personal_bot.binding', { cid });
      if (!current()) return;
      if (!binding || binding.ok === false || !binding.binding) throw new Error('binding unavailable');
      _personalBotPane.binding = binding.binding;
      bindingVerified = true;
    }
    const res = await window.cogseed.invoke('cogseed.task.conversation', { conversationId: cid, limit: 20 });
    if (!current()) return;
    if (!res || res.ok === false) throw new Error((res && res.error) || 'task projection failed');
    if (res.conversationId && res.conversationId !== cid) throw new Error('conversation projection mismatch');
    const tasks = Array.isArray(res.tasks) ? res.tasks : [];
    const previous = new Map(_personalBotPane.tasks.map(task => [task.taskId, task]));
    for (const task of tasks) {
      if (previous.has(task.taskId) && JSON.stringify(previous.get(task.taskId)) !== JSON.stringify(task)) _pbInvalidateEvidence(task.taskId);
    }
    const visibleIds = new Set(tasks.map(task => task.taskId));
    for (const taskId of Object.keys(_personalBotPane.evidence)) {
      if (!visibleIds.has(taskId) && !_pbRoutineEvidenceMatches(taskId, _personalBotPane.evidence[taskId])) delete _personalBotPane.evidence[taskId];
    }
    _personalBotPane.tasks = tasks;
    _personalBotPane.roots = Array.isArray(res.roots) ? res.roots : null;
    _personalBotPane.error = '';
    _personalBotPane.process = null;
    _personalBotPane.processError = false;
    const root = _pbFocusTask(_personalBotPane);
    if (root) {
      try {
        const detail = await window.cogseed.invoke('cogseed.session.read', { taskId: root.taskId });
        if (!current()) return;
        const process = detail?.collaboration;
        if (!detail || detail.ok === false || !process || process.task?.taskId !== root.taskId
          || (process.task.conversationId && process.task.conversationId !== cid)) throw new Error('process unavailable');
        _personalBotPane.process = process;
      } catch {
        if (!current()) return;
        _personalBotPane.processError = true;
      }
    }
    if (!current()) return;
    await Promise.all(Object.entries(_personalBotPane.evidence)
      .filter(([, state]) => state.invalidated)
      .map(([taskId, state]) => loadPersonalBotEvidence(taskId, { reload: true, ...(state.routineId ? {routineId:state.routineId} : {}) })));
  } catch (error) {
    if (!current()) return;
    if (!bindingVerified) _personalBotPane.binding = { ..._personalBotPane.binding,
      availability: { canSend: false, reason: 'unavailable' } };
    _personalBotPane.error = error instanceof Error ? error.message : String(error);
    _personalBotPane.tasks = [];
    _personalBotPane.roots = null;
    _personalBotPane.process = null;
  } finally {
    if (current()) {
      _personalBotPane.loading = false;
      _pbRenderPane();
    }
  }
  if (current()) await refreshPersonalBotRules();
}

/** 规则引用与任务一样按 Bot 读；失败只影响这一段。 */
async function refreshPersonalBotRules() {
  const binding = _personalBotPane.binding;
  if (!binding) return;
  const version = _personalBotPane.version;
  const agentId = binding.agentId;
  try {
    const res = await window.cogseed.invoke('personal_bot.list_rules', { agentId });
    if (_personalBotPane.version !== version || _personalBotPane.binding?.agentId !== agentId) return;
    _personalBotPane.rules = res && res.ok !== false && Array.isArray(res.rules) ? res.rules : [];
    _personalBotPane.rulesError = '';
  } catch (error) {
    if (_personalBotPane.version !== version) return;
    _personalBotPane.rulesError = error instanceof Error ? error.message : String(error);
    _personalBotPane.rules = [];
  }
  _pbRenderPane();
}

/**
 * 把"这次任务实际带入的某个资产版本"确认为这个 Bot 的规则。
 *
 * 证据来自注入回执，所以用户确认的版本就是这次跑的版本；适用范围取来源任务
 * 标题，来源任务 ID 一并存下，之后回查得到。
 */
async function confirmPersonalBotRuleFromEvidence(taskId, key) {
  const binding = _personalBotPane.binding;
  if (!binding || !key) return false;
  const at = key.lastIndexOf('@');
  const assetId = at > 0 ? key.slice(0, at) : '';
  const assetVersion = at > 0 ? key.slice(at + 1) : '';
  if (!assetId || !assetVersion) return false;
  const task = (Array.isArray(_personalBotPane.tasks) ? _personalBotPane.tasks : [])
    .find((item) => item.taskId === taskId);
  try {
    const res = await window.cogseed.invoke('personal_bot.confirm_rule', {
      agentId: binding.agentId,
      assetId,
      assetVersion,
      purpose: (task && task.title) || t('personal_bot.rule_default_purpose'),
      sourceTaskId: taskId,
    });
    if (!res || res.ok === false) throw new Error((res && res.error) || 'confirm failed');
  } catch (error) {
    _personalBotLog.warn('confirm personal bot rule failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    if (typeof uiToast === 'function') uiToast(t('personal_bot.rule_confirm_failed'), { variant: 'warning' });
    return false;
  }
  await refreshPersonalBotRules();
  if (typeof uiToast === 'function') uiToast(t('personal_bot.rule_confirmed'), { variant: 'success' });
  return true;
}

/**
 * 补跑最近一次漏掉的触发点。
 *
 * 先问主进程有没有可补的点：没有就明说没有，不猜一个时间去跑。真正补跑仍
 * 走带账本约束的 `personal_bot.replay_routine`。
 */
async function replayPersonalBotRoutine(routineId) {
  if (!routineId || !_personalBotPane.binding || typeof uiConfirm!=='function' || !_pbVisibleConversation()
    || _pbRoutineIntents.has(routineId)) return false;
  const current=_pbRoutineScope(), intent={};
  _pbRoutineIntents.set(routineId,intent);_pbRenderPane();
  try {
    const routine=_personalBotPane.routines.find(row=>row.routineId===routineId);
    const candidate=routine?.decision || await window.cogseed.invoke('personal_bot.replay_candidate',{routineId});
    if (!current()) return false;
    if (!candidate || candidate.ok===false) throw new Error(candidate?.error || 'candidate failed');
    if (!candidate.plannedAtUtc || !candidate.runKey || !Number.isSafeInteger(candidate.generation)) {
      uiToast(t('personal_bot.routine_replay_none'),{variant:'warning'});return false;
    }
    const {plannedAtUtc,runKey,generation}=candidate;
    const ok=await uiConfirm(t('personal_bot.routine_replay_confirm')+'\n'+t('personal_bot.routine_decision',{at:plannedAtUtc,generation})).catch(()=>false);
    if (!ok || !current() || _pbRoutineIntents.get(routineId)!==intent) return false;
    const res=await window.cogseed.invoke('personal_bot.replay_routine',{routineId,plannedAtUtc,runKey,generation});
    if (!current()) return false;
    if (!res || res.ok===false) throw new Error(res?.error || 'replay failed');
    uiToast(t('auto.trial_accepted'),{variant:'success'});
    await refreshPersonalBotRoutines();
    if (current()) await refreshPersonalBotWorkbench();
    return true;
  } catch (error) {
    if (!current()) return false;
    _personalBotLog.warn('replay personal bot routine failed',{error:error instanceof Error?error.message:String(error)});
    if (typeof uiToast==='function') uiToast(t('personal_bot.routine_replay_failed'),{variant:'warning'});
    await refreshPersonalBotRoutines();
    return false;
  } finally {
    if (_pbRoutineIntents.get(routineId)===intent) {
      _pbRoutineIntents.delete(routineId);
      if (current()) _pbRenderPane();
    }
  }
}

async function revokePersonalBotRule(ruleId) {
  const binding = _personalBotPane.binding;
  const rule = (_personalBotPane.rules || []).find((item) => item.ruleId === ruleId);
  if (!binding || !rule) return false;
  if (typeof uiConfirm === 'function') {
    const ok = await uiConfirm(t('personal_bot.rule_revoke_confirm', { purpose: rule.purpose || rule.assetId }))
      .catch(() => false);
    if (!ok) return false;
  }
  try {
    const res = await window.cogseed.invoke('personal_bot.revoke_rule', { agentId: binding.agentId, ruleId });
    if (!res || res.ok === false) throw new Error((res && res.error) || 'revoke failed');
  } catch (error) {
    _personalBotLog.warn('revoke personal bot rule failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    if (typeof uiToast === 'function') uiToast(t('personal_bot.rule_revoke_failed'), { variant: 'warning' });
    return false;
  }
  await refreshPersonalBotRules();
  return true;
}

function openPersonalBotWorkbenchPane(cid) {
  const target = cid || _personalBotPane.cid;
  const ready = _personalBotPane.cid === target && _personalBotPane.binding
    ? Promise.resolve() : syncPersonalBotWorkbench(target);
  return ready.then(() => {
    if (_personalBotPane.cid !== target || !_personalBotPane.binding) return false;
    if (typeof setSideTabAvailable === 'function') setSideTabAvailable('workbench', true);
    if (typeof activateSidePane === 'function') activateSidePane('workbench');
    return true;
  });
}

window.openOriginalPersonalBotTask = async function (cid, taskId, accountCurrent) {
  await syncPersonalBotWorkbench(cid);
  if (!accountCurrent() || !_pbVisibleConversation(cid) || !_personalBotPane.binding) return false;
  if (!_pbRootTasks(_personalBotPane).some(task => task.taskId === taskId)) {
    window.openRunCenterForTask?.(cid, { taskId });
    return false;
  }
  _personalBotPane.focusTaskId = taskId;
  await refreshPersonalBotWorkbench({ refreshBinding: false });
  if (!accountCurrent() || !_pbVisibleConversation(cid) || _personalBotPane.focusTaskId !== taskId) return false;
  return window.personalBotNavigation?.open('tasks') || openPersonalBotWorkbenchSection('tasks');
};

function openPersonalBotWorkbenchSection(section) {
  _personalBotPane.section = section;
  _pbRenderPane();
  return openPersonalBotWorkbenchPane(_personalBotPane.cid);
}

function _setPersonalBotPaneAvailable(available) {
  if (typeof setSideTabAvailable === 'function') setSideTabAvailable('workbench', available);
}

/**
 * 任务操作（停止 / 重试 / 恢复）走既有的 `cogseed.task.action`。
 *
 * 停止在拿到执行端确认之前不能自称已取消：请求发出后只刷新列表，状态仍由
 * 任务记录决定。
 */
const _personalBotTaskActionsInFlight = new Set();

async function runPersonalBotTaskAction(taskId, action) {
  // Child continuation is a conversation reply, never a fabricated root
  // resume. Explicit execution/recovery controls always use the known root.
  const row = _personalBotPane.tasks.find(task => task.taskId === taskId);
  if (action === 'resume' && row?.rootTaskId && row.rootTaskId !== taskId) return false;
  if (row?.rootTaskId && _pbRootTasks(_personalBotPane).some(root => root.taskId === row.rootTaskId)) taskId = row.rootTaskId;
  if (!taskId || !['abort', 'retry', 'resume', 'recover-result'].includes(action)
    || _personalBotTaskActionsInFlight.has(taskId)) return false;
  if ((action === 'retry' || action === 'resume') && _personalBotPane.binding?.availability?.canSend === false) return false;
  const cid = _personalBotPane.cid;
  const version = _personalBotPane.version;
  _personalBotTaskActionsInFlight.add(taskId);
  _pbRenderPane();
  try {
    if (action === 'abort') {
      if (typeof uiConfirm !== 'function') return false;
      const ok = await uiConfirm(t('personal_bot.action_stop_confirm')).catch(() => false);
      if (!ok) return false;
    }
    if (_personalBotPane.cid !== cid || _personalBotPane.version !== version) return false;
    const payload = { taskId, action };
    if (action === 'retry' || action === 'resume') {
      payload.requestId = `req-personal-bot-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    }
    const res = await window.cogseed.invoke('cogseed.task.action', payload);
    if (!res || res.ok === false) throw new Error((res && res.error) || 'task action failed');
    if (_personalBotPane.cid === cid && _personalBotPane.version === version) await refreshPersonalBotWorkbench();
    return true;
  } catch (error) {
    _personalBotLog.warn('personal bot task action failed', {
      action,
      error: error instanceof Error ? error.message : String(error),
    });
    if (typeof uiToast === 'function') uiToast(t('personal_bot.action_failed'), { variant: 'warning' });
    return false;
  } finally {
    _personalBotTaskActionsInFlight.delete(taskId);
    if (_personalBotPane.cid === cid && _personalBotPane.version === version) _pbRenderPane();
  }
}

/** 懒读一个任务的执行证据（runtime session 里的工具调用，不在任务行上）。 */
async function loadPersonalBotEvidence(taskId, options = {}) {
  if (!taskId) return;
  const routineId = options.routineId;
  const routineOwner = routineId ? _pbRoutineEvidenceIdentity(routineId, taskId) : null;
  if (routineId && (!routineOwner || !_pbVisibleConversation())) return;
  const routineCurrent = routineId ? _pbRoutineScope() : null;
  const provenance = routineId ? {routineId, routineOwner} : {};
  let current = _personalBotPane.evidence[taskId] || {};
  // A task cache/pending read without this exact receipt identity is not an
  // already-expanded routine. Fetch through the same owning RPC instead.
  if (routineId && current.routineOwner !== routineOwner) current = {};
  if (current.data && !options.reload) {
    delete _personalBotPane.evidence[taskId];
    _pbRenderPane();
    return;
  }
  if (current.loading && !current.invalidated) return;
  const request = { loading: true, ...provenance };
  const cid = _personalBotPane.cid;
  const version = _personalBotPane.version;
  const currentRequest = () => _personalBotPane.cid === cid && _personalBotPane.version === version
    && _personalBotPane.evidence[taskId] === request
    && (!routineId || (routineCurrent() && routineOwner === _pbRoutineEvidenceIdentity(routineId, taskId)));
  _personalBotPane.evidence[taskId] = request;
  _pbRenderPane();
  try {
    const res = await window.cogseed.invoke('cogseed.task.evidence', { taskId });
    if (!currentRequest()) return;
    if (!res || res.ok === false) throw new Error((res && res.error) || 'evidence failed');
    _personalBotPane.evidence[taskId] = { data: res, ...provenance };
  } catch (error) {
    if (!currentRequest()) return;
    _personalBotPane.evidence[taskId] = { error: error instanceof Error ? error.message : String(error), ...provenance };
  } finally {
    if (_personalBotPane.cid === cid && _personalBotPane.version === version && (!routineId || routineCurrent())) _pbRenderPane();
  }
}

function _pbFindOutput(taskId, receiptRef) {
  const tasks = Array.isArray(_personalBotPane.tasks) ? _personalBotPane.tasks : [];
  const task = tasks.find((item) => item.taskId === taskId);
  const outputs = task && Array.isArray(task.outputs) ? task.outputs : [];
  return outputs.find((output) => output.receiptRef === receiptRef) || null;
}

if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
  document.addEventListener('click', async (event) => {
    const target = event && event.target && typeof event.target.closest === 'function' ? event.target : null;
    if (!target) return;
    const entry = target.closest('[data-personal-bot-enter]');
    if (entry) {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      handlePersonalBotEntryClick(entry);
      return;
    }
    const details = target.closest('[data-personal-bot-show-details]');
    if (details) {
      if (window.personalBotNavigation) {
        if (typeof isSideHostOpen === 'function' && isSideHostOpen() && activeSidePane() === 'workbench'
          && details.getAttribute('aria-expanded') === 'true') closeSideHost();
        else void window.personalBotNavigation.open('tasks');
        return;
      }
      _personalBotPane.section = 'tasks';
      void openPersonalBotWorkbenchPane(_personalBotPane.cid);
      return;
    }
    const starter = target.closest('[data-personal-bot-starter]');
    if (starter) {
      fillPersonalBotDraft(starter.getAttribute('data-personal-bot-starter'));
      return;
    }
    const refresh = target.closest('[data-personal-bot-refresh]');
    if (refresh) {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      void refreshPersonalBotWorkbench();
      return;
    }
    const confirmRule = target.closest('[data-personal-bot-confirm-rule]');
    if (confirmRule) {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      void confirmPersonalBotRuleFromEvidence(
        confirmRule.getAttribute('data-personal-bot-rule-task') || '',
        confirmRule.getAttribute('data-personal-bot-confirm-rule') || '',
      );
      return;
    }
    const delegate = target.closest('[data-personal-bot-delegate]');
    if (delegate) {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      void delegatePersonalBotTask(
        delegate.getAttribute('data-personal-bot-delegate') || '',
        delegate.getAttribute('data-personal-bot-delegate-peer') || '',
      );
      return;
    }
    const routineOpen = target.closest('[data-personal-bot-routine-open]');
    if (routineOpen) { event.preventDefault();setView('conversation',routineOpen.getAttribute('data-personal-bot-routine-open'));return; }
    const replay = target.closest('[data-personal-bot-replay-routine]');
    if (replay) {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      void replayPersonalBotRoutine(replay.getAttribute('data-personal-bot-replay-routine') || '');
      return;
    }
    const revoke = target.closest('[data-personal-bot-revoke-rule]');
    if (revoke) {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      void revokePersonalBotRule(revoke.getAttribute('data-personal-bot-revoke-rule') || '');
      return;
    }
    const taskAction = target.closest('[data-personal-bot-task-action]');
    if (taskAction) {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      void runPersonalBotTaskAction(
        taskAction.getAttribute('data-personal-bot-task') || '',
        taskAction.getAttribute('data-personal-bot-task-action') || '',
      );
      return;
    }
    const reply = target.closest('[data-personal-bot-reply]');
    if (reply && !reply.disabled) {
      if (_personalBotPane.binding?.availability?.canSend === false) return;
      const taskId = reply.getAttribute('data-personal-bot-reply');
      const task = _personalBotPane.tasks.find(item => item.taskId === taskId);
      if (!task) return;
      const waiting = _pbTaskWaitingFor(task, _personalBotPane);
      if (task.status !== 'waiting_user' && waiting?.who !== 'user') return;
      _personalBotPane.section = 'chat';
      if (typeof closeSideHost === 'function') closeSideHost();
      _pbRenderPane();
      // The original waiting object owns the entry: native form -> the exact
      // message/form; review gate -> the original approval card.
      if (waiting?.entry === 'native-form' && waiting.messageId) {
        const message = typeof CSS !== 'undefined' && CSS.escape
          ? document.querySelector(`.chat-message[data-msg-id="${CSS.escape(String(waiting.messageId))}"]`)
          : document.querySelector(`.chat-message[data-msg-id="${String(waiting.messageId)}"]`);
        const form = message?.querySelector('.chat-input-form, [data-form-id]');
        if (message && form) {
          message.scrollIntoView?.({ block: 'center' });
          const field = form.querySelector('input:not([disabled]), textarea:not([disabled]), select:not([disabled]), button:not([disabled])');
          field?.focus?.();
          return;
        }
        if (typeof uiToast === 'function') uiToast(t('personal_bot.waiting_entry_unavailable'), { variant: 'warning' });
        return;
      }
      if (waiting?.entry === 'review-gate' && waiting.gateId) {
        if (typeof window.openRunCenterForTask === 'function' && _personalBotPane.cid) {
          window.openRunCenterForTask(_personalBotPane.cid, { taskId, gateId: waiting.gateId });
        } else if (typeof uiToast === 'function') {
          uiToast(t('personal_bot.waiting_gate_unavailable'), { variant: 'warning' });
        }
        return;
      }
      // No original object is known: explain and open the original task detail;
      // ordinary chat is not an approval surface.
      if (typeof uiToast === 'function') uiToast(t('personal_bot.waiting_entry_unknown'), { variant: 'warning' });
      if (typeof openPersonalBotWorkbenchPane === 'function') openPersonalBotWorkbenchPane(_personalBotPane.cid);
      return;
    }
    const evidence = target.closest('[data-personal-bot-evidence]');
    if (evidence) {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      const routineId = evidence.getAttribute('data-personal-bot-routine-evidence');
      void loadPersonalBotEvidence(evidence.getAttribute('data-personal-bot-evidence') || '', routineId ? {routineId} : {});
      return;
    }
    const snapshot = target.closest('[data-personal-bot-snapshot]');
    if (snapshot) {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      const path = snapshot.getAttribute('data-personal-bot-snapshot') || '';
      let cid = _personalBotPane.cid;
      let current = () => cid === _personalBotPane.cid;
      const routineId = snapshot.getAttribute('data-personal-bot-snapshot-routine');
      if (routineId !== null) {
        const taskId = snapshot.getAttribute('data-personal-bot-snapshot-task') || '';
        const expanded = _personalBotPane.evidence[taskId];
        const owner = expanded?.routineOwner;
        const scope = _pbRoutineScope();
        // DOM context is a consistency check, never authority or a fallback
        // CID. Recompute the actual source from the currently verified owner.
        const latest = _personalBotPane.routines.find(row => row.routineId === routineId)?.latestRun;
        cid = latest?.conversationId || '';
        current = () => scope() && _personalBotPane.evidence[taskId] === expanded
          && expanded?.routineId === routineId && expanded.routineOwner === owner
          && _pbRoutineEvidenceMatches(taskId, expanded)
          && snapshot.getAttribute('data-personal-bot-snapshot-cid') === cid
          && !expanded.loading && !expanded.invalidated && !expanded.error
          && Array.isArray(expanded.data?.snapshots)
          && expanded.data.snapshots.some(shot => shot.kind === 'screenshot' && shot.exists && shot.path === path);
      }
      if (!path || !cid || !current()) return;
      const file = await window.cogseed.invoke('workspace.statPath', { cid, path }).catch(() => null);
      if (!current()) return;
      if (file?.exists && file.isFile && typeof window.openSideBrowser === 'function') {
        window.openSideBrowser(file.path, '', { cid });
      } else if (typeof uiToast === 'function') {
        uiToast(t('personal_bot.output_unavailable'), { variant: 'warning' });
      }
      return;
    }
    const output = target.closest('[data-personal-bot-output]');
    if (output) {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      const found = _pbFindOutput(
        output.getAttribute('data-personal-bot-task') || '',
        output.getAttribute('data-personal-bot-output') || '',
      );
      const targetPath = found?.snapshotPath || found?.realPath;
      if (targetPath) {
        const cid = _personalBotPane.cid;
        const file = await window.cogseed.invoke('workspace.statPath', { cid, path: targetPath }).catch(() => null);
        if (cid !== _personalBotPane.cid) return;
        if (file?.exists && file.isFile) {
          const options = found.snapshotPath ? { cid, readOnly: true } : { cid };
          if (!found.snapshotPath && typeof window.openSideBrowser === 'function' && window.openSideBrowser(file.path, found.name, options)) return;
          if (typeof window.openChatFileViewer === 'function') {
            window.openChatFileViewer(file.path, found.name, options);
            return;
          }
        }
      }
      if (typeof uiToast === 'function') {
        uiToast(t('personal_bot.output_unavailable'), { variant: 'warning' });
      }
    }
  });
}

/** Task events and conversation pushes share one debounce and dispose boundary. */
let _pbRefreshTimer = null;
let _pbTaskWatch = null;
let _pbRefreshInFlight = null;

function _pbVisibleConversation(cid = _personalBotPane.cid) {
  return !(typeof document !== 'undefined' && document.hidden)
    && (typeof currentView === 'undefined' || currentView === 'conversation')
    && (typeof currentCid !== 'string' || currentCid === cid);
}

function _pbInvalidateEvidence(taskId) {
  const evidence = _personalBotPane.evidence[taskId];
  if (evidence) _personalBotPane.evidence[taskId] = { invalidated: true, loading: true,
    ...(evidence.routineId ? {routineId:evidence.routineId,routineOwner:evidence.routineOwner} : {}) };
}

function _pbDisposeWatch() {
  const watch = _pbTaskWatch;
  _pbTaskWatch = null;
  watch?.cancel?.();
  if (_pbRefreshTimer !== null) clearTimeout(_pbRefreshTimer);
  _pbRefreshTimer = null;
  // Detach the old generation; its completion cannot clear a new view's
  // request or replay work after navigation/visibility disposal.
  _pbRefreshInFlight = null;
  _pbRoutineEpoch += 1;
  _pbPruneRoutineEvidence();
  _pbRoutineRead = null;
  _pbRoutineIntents.clear();
  _personalBotPane.routinesLoading = false;
  _personalBotPane.refreshVersion += 1;
  _personalBotPane.loading = false;
}

function _pbStartWatch() {
  if (_pbTaskWatch || !_personalBotPane.binding || !_pbVisibleConversation()
    || typeof window === 'undefined' || typeof window.cogseed?.stream !== 'function') return;
  const cid = _personalBotPane.cid;
  const version = _personalBotPane.version;
  const current = () => _personalBotPane.cid === cid && _personalBotPane.version === version
    && _personalBotPane.binding && _pbVisibleConversation(cid);
  try {
    const watch = window.cogseed.stream('cogseed.dashboard.watch', {}, event => {
      if (!current() || _pbTaskWatch !== watch || event?.type !== 'change') return;
      // The watch has user scope, not conversation scope. A new child may not
      // be in our current page yet; invalidate/re-read this conversation rather
      // than trusting an event's trace/session id to import foreign records.
      if (event.change?.taskId) _pbInvalidateEvidence(event.change.taskId);
      _pbScheduleRefresh();
      void refreshPersonalBotRoutines();
      _pbRenderPane();
    });
    _pbTaskWatch = watch;
    watch.promise?.catch?.(error => {
      if (_pbTaskWatch !== watch) return;
      _pbTaskWatch = null;
      if (current() && error?.name !== 'AbortError') {
        _personalBotPane.process = null;
        _personalBotPane.processError = true;
        _pbRenderPane();
      }
    });
  } catch (error) {
    _personalBotLog.warn('personal bot task watch unavailable', { error: error instanceof Error ? error.message : String(error) });
  }
}

function _pbScheduleRefresh() {
  if (!_personalBotPane.binding || !_pbVisibleConversation()) return;
  if (_pbRefreshInFlight) {
    // A completed pass must commit even under a continuous event stream.
    // One dirty bit guarantees a trailing pass without concurrent reads.
    _pbRefreshInFlight.dirty = true;
    return;
  }
  if (_pbRefreshTimer !== null) return;
  const cid = _personalBotPane.cid;
  const version = _personalBotPane.version;
  _pbRefreshTimer = setTimeout(() => {
    _pbRefreshTimer = null;
    if (_personalBotPane.binding && _personalBotPane.cid === cid && _personalBotPane.version === version
      && _pbVisibleConversation(cid)) void refreshPersonalBotWorkbench();
  }, 400);
}

if (typeof window !== 'undefined' && window.cogseed && typeof window.cogseed.onPushEvent === 'function') {
  try {
    window.cogseed.onPushEvent('conversations:updated', (info) => {
      if (!info || !info.cid || info.cid !== _personalBotPane.cid || !_pbVisibleConversation(info.cid)) return;
      for (const taskId of Object.keys(_personalBotPane.evidence)) _pbInvalidateEvidence(taskId);
      _pbScheduleRefresh();
    });
  } catch (error) {
    _personalBotLog.warn('personal bot live refresh unavailable', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) _pbDisposeWatch();
    else if (_personalBotPane.binding && _pbVisibleConversation()) {
      _pbStartWatch();
      for (const taskId of Object.keys(_personalBotPane.evidence)) _pbInvalidateEvidence(taskId);
      _pbScheduleRefresh();
    }
  });
  document.addEventListener('ui-tabs-change', event => {
    if (!event.target?.closest('#personal-bot-workspace-tabs')) return;
    const section = event.detail?.value;
    if (!['chat', 'tasks', 'rules', 'routines'].includes(section)) return;
    _personalBotPane.section = section;
    if (section === 'chat') {
      if (typeof closeSideHost === 'function') closeSideHost();
      _pbRenderPane();
    } else void openPersonalBotWorkbenchPane(_personalBotPane.cid);
  });
  if (typeof registerSidePane === 'function') {
    registerSidePane('workbench', {
      paneElId: 'chat-side-workbench',
      onActivate: () => {
        if (_personalBotPane.section === 'chat') _personalBotPane.section = 'tasks';
        void refreshPersonalBotWorkbench();
      },
      onClose: () => {
        window.personalBotNavigation?.closed();
        _personalBotPane.section = 'chat';
        _pbRenderFocus();
      },
    });
  }
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('cogseed:view-changed', event => {
    if (event.detail?.view === 'conversation' && event.detail.cid === _personalBotPane.cid) return;
    _pbDisposeWatch();
    // This seam fires before boot.js updates currentCid. Invalidate binding
    // loads now; the existing conversation-entry sync starts/refreshes on return.
    _personalBotPane.version += 1;
    _personalBotPane.bindingLoad = null;
  });
  window.addEventListener('beforeunload', _pbDisposeWatch);
  window.addEventListener('i18n-change', () => {
    if (_personalBotEntryAgent) renderPersonalBotEntry(_personalBotEntryAgent);
    _pbRenderPane();
  });
  window.renderPersonalBotEntry = renderPersonalBotEntry;
  window.openPersonalBotWorkbench = openPersonalBotWorkbench;
  window.syncPersonalBotWorkbench = syncPersonalBotWorkbench;
  window.openPersonalBotWorkbenchPane = openPersonalBotWorkbenchPane;
  window.openPersonalBotWorkbenchSection = openPersonalBotWorkbenchSection;
  window.refreshPersonalBotWorkbench = refreshPersonalBotWorkbench;
  window.addEventListener('cogseed:agent-avatar-changed', event => {
    const value = event.detail;
    const binding = _personalBotPane.binding;
    if (binding?.agentId !== value?.agentId || !binding?.bot) return;
    binding.bot.icon = value.icon;
    binding.bot.color = value.color;
    if (typeof _refreshChatHeader === 'function') _refreshChatHeader();
  });
  window.getPersonalBotConversationBinding = cid => _personalBotPane.cid === cid ? _personalBotPane.binding : null;
  window.isPersonalBotConversation = cid => !!window.getPersonalBotConversationBinding(cid);
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    personalBotEligible,
    personalBotEntryHtml,
    renderPersonalBotEntry,
    handlePersonalBotEntryClick,
    personalBotStatusTone,
    personalBotStatusLabel,
    personalBotDeviceLabel,
    personalBotTaskHtml,
    personalBotEvidenceHtml,
    personalBotRulesHtml,
    personalBotRoutinesHtml,
    personalBotBackgroundHtml,
    personalBotDelegationHtml,
    replayPersonalBotRoutine,
    delegatePersonalBotTask,
    runPersonalBotTaskAction,
    confirmPersonalBotRuleFromEvidence,
    personalBotWorkbenchBodyHtml,
  };
}
