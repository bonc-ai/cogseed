/* ============================================================================
 * 认知资产 · 视图层：认知生长页（cognition-assets/review-views.js）
 *
 * 收敛：认知生长只承接已形成的夜间认知建议和真实处理历史。
 * viewActivity 提供需要关注（默认）与已处理两个视角：
 *  - 需要关注：夜间价值判断通过、提取完成且证据齐全的具体认知建议。
 *  - 已处理：保留候选的真实终态与历史；后台任务和治理问题不入列。
 * 候选详情（route.candidateId）复用 review-candidate.js 的 viewCandidate。
 * ========================================================================== */
(function () {
  'use strict';

  const NS = window.CogAssets;
  if (!NS) return;
  const { T, esc, fmtDate } = NS;
  const S = NS.store;
  const { btn, empty, chip } = NS.ui;
  const {
    evidenceMostlyUnavailable,
    title: candidateTitle,
  } = NS.candidate;

  /* ────────────────────────── 视图：认知生长 ────────────────────────── */

  const normalizeActivityText = value => String(value || '').normalize('NFKC').replace(/\s+/g, ' ').trim();
  function activityScope(scope) {
    const key = ['general', 'personal', 'report', 'code', 'review', 'product'].includes(scope) ? 'cognition.capture.scope_' + scope : '';
    return key ? T(key, scope) : scope || T('cognition.activity_scope_unknown', '范围待核对');
  }

  const SCAN_FIELD_LABELS = {
    name: ['cognition.scan_field_name', '名称'],
    module: ['cognition.scan_field_module', '所属模块'],
    requirement: ['cognition.scan_field_requirement', '要求'],
    conversationGuidance: ['cognition.scan_field_conversation_guidance', '对话注入正文'],
    condition: ['cognition.scan_field_condition', '触发条件'],
    exception: ['cognition.scan_field_exception', '例外'],
    strength: ['cognition.scan_field_strength', '强度'],
    effect: ['cognition.scan_field_effect', '生效方式'],
    access: ['cognition.scan_field_access', '访问范围'],
    description: ['cognition.scan_field_description', '描述'],
    aliases: ['cognition.scan_field_aliases', '别名'],
    type: ['cognition.scan_field_type', '类型'],
    subject: ['cognition.scan_field_subject', '主体'],
    definition: ['cognition.scan_field_definition', '属性'],
    value: ['cognition.scan_field_value', '值'],
    body: ['cognition.scan_field_body', '正文'],
  };
  const SCAN_VALUE_LABELS = {
    required: ['cognition.scan_strength_required', '必须'],
    default: ['cognition.scan_strength_default', '默认'],
    suggestion: ['cognition.scan_strength_suggestion', '建议'],
    logic: ['cognition.scan_strength_logic', '逻辑'],
    task: ['cognition.scan_access_task', '任务可用'],
    owner_only: ['cognition.scan_access_owner_only', '仅本人'],
  };
  function scanFieldLabel(key) {
    const label = SCAN_FIELD_LABELS[key];
    return label ? T(label[0], label[1]) : key;
  }
  function scanFieldValue(key, value) {
    const label = (key === 'strength' || key === 'access') && SCAN_VALUE_LABELS[value];
    return label ? T(label[0], label[1]) : String(value || '');
  }
  function scanKindLabel(scan) {
    const kind = String(scan?.targetRecordKind || '');
    if (kind === 'skill') return T('cognition.scan_kind_skill', '技能');
    if (kind === 'rule') return T('cognition.scan_kind_rule', '规则');
    if (kind === 'entity') return T('cognition.scan_kind_entity', '实体');
    if (kind === 'assertion') return T('cognition.scan_kind_assertion', '断言');
    return T('cognition.scan_kind_record', '记录');
  }
  function scanTitle(scan) {
    const kind = scanKindLabel(scan);
    const title = scan?.targetTitle || '';
    if (scan?.action === 'modify') return T('cognition.scan_title_modify', '修改{kind}：{title}', { kind, title });
    if (scan?.action === 'create') return T('cognition.scan_title_create', '新增{kind}：{title}', { kind, title });
    if (scan?.action === 'merge') return T('cognition.scan_title_merge', '合并{kind}：{from} → {to}', { kind, from: title, to: scan.mergeIntoTitle || '' });
    if (scan?.action === 'archive_delete') {
      return scan.targetRecordKind === 'skill'
        ? T('cognition.scan_title_remove', '移出认知：{title}', { title })
        : T('cognition.scan_title_archive', '归档{kind}：{title}', { kind, title });
    }
    return title;
  }
  function scanDecision(scan) {
    const kind = scanKindLabel(scan);
    if (scan?.action === 'modify') return T('cognition.scan_decision_modify', '更新{kind}', { kind });
    if (scan?.action === 'create') return T('cognition.scan_decision_create', '新增{kind}', { kind });
    if (scan?.action === 'merge') return T('cognition.scan_decision_merge', '合并{kind}', { kind });
    if (scan?.action === 'archive_delete') {
      return scan.targetRecordKind === 'skill'
        ? T('cognition.scan_decision_remove', '移出认知')
        : T('cognition.scan_decision_archive', '归档{kind}', { kind });
    }
    return T('cognition.activity_check', '需要核对');
  }
  function scanPreview(value) {
    const text = normalizeActivityText(value);
    return text.length > 60 ? text.slice(0, 60) + '…' : text;
  }
  function scanRowSummary(scan) {
    if (scan?.action === 'modify') {
      const fields = (scan.changes || []).map(change => scanFieldLabel(change.key)).join('、');
      return fields ? T('cognition.scan_row_modify', '修改字段：{fields}', { fields })
        : T('cognition.scan_row_modify_generic', '修改内容');
    }
    if (scan?.action === 'create') {
      const field = (scan.createFields || []).find(entry => ['requirement', 'description', 'body'].includes(entry.key) && entry.value);
      return field ? T('cognition.scan_row_create', '新增内容：{preview}', { preview: scanPreview(field.value) })
        : T('cognition.scan_row_create_generic', '新增一条认知内容');
    }
    if (scan?.action === 'merge') return T('cognition.scan_row_merge', '并入「{title}」', { title: scan.mergeIntoTitle || '' });
    if (scan?.action === 'archive_delete') {
      return scan.targetRecordKind === 'skill'
        ? T('cognition.scan_row_remove', '移出认知并删除技能副本')
        : T('cognition.scan_row_archive', '归档后保留历史版本');
    }
    return '';
  }
  function scanTargetAsset(item, scan) {
    const id = String(scan?.assetId || item?.assetId || (item?.assetIds || [])[0] || '');
    return (S.assets || []).find(entry => String(entry.id) === id) || null;
  }
  function scanMeta(row, scan, asset) {
    const kind = scanKindLabel(scan);
    const version = scan?.targetVersion || asset?.activeVersion || asset?.version || '';
    const time = row?.at || '';
    if (scan?.action === 'create') return T('cognition.scan_meta_create', '{kind} · 新增 · {time}', { kind, time });
    return version
      ? T('cognition.scan_meta', '{kind} · 当前 v{n} · {time}', { kind, n: String(version), time })
      : T('cognition.scan_meta_no_version', '{kind} · {time}', { kind, time });
  }
  function scanEvidenceLine(scan) {
    const evidence = scan?.evidence || {};
    const parts = [];
    if (evidence.reviews) parts.push(T('cognition.scan_evidence_reviews', '任务复盘 {n} 条', { n: String(evidence.reviews) }));
    if (evidence.conversations) parts.push(T('cognition.scan_evidence_conversations', '对话 {n} 段', { n: String(evidence.conversations) }));
    if (evidence.structural) parts.push(T('cognition.scan_evidence_structural', '结构检查 {n} 项', { n: String(evidence.structural) }));
    return parts.length ? T('cognition.scan_evidence_line', '巡检依据：{items}', { items: parts.join(' · ') }) : '';
  }
  // 逐字比对修改前后：只给变化处上底色，避免用户在长段落里找不同。
  function textSegments(before, after) {
    const left = String(before || '');
    const right = String(after || '');
    if (!left || !right || left.length * right.length > 400000) {
      return { before: [{ text: left, changed: false }], after: [{ text: right, changed: false }] };
    }
    const n = left.length;
    const m = right.length;
    const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
    for (let i = n - 1; i >= 0; i -= 1) {
      for (let j = m - 1; j >= 0; j -= 1) {
        dp[i][j] = left[i] === right[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    const beforeSegments = [];
    const afterSegments = [];
    const push = (list, text, changed) => {
      if (!text) return;
      const last = list[list.length - 1];
      if (last && last.changed === changed) last.text += text;
      else list.push({ text, changed });
    };
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (left[i] === right[j]) {
        push(beforeSegments, left[i], false);
        push(afterSegments, right[j], false);
        i += 1;
        j += 1;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        push(beforeSegments, left[i], true);
        i += 1;
      } else {
        push(afterSegments, right[j], true);
        j += 1;
      }
    }
    while (i < n) { push(beforeSegments, left[i], true); i += 1; }
    while (j < m) { push(afterSegments, right[j], true); j += 1; }
    return { before: beforeSegments, after: afterSegments };
  }
  function scanDiffBlocks(change) {
    const segments = textSegments(change.before, change.after);
    const render = (list, tone) => list.map(segment => (
      segment.changed ? `<mark class="ca-scan-mark-${tone}">${esc(segment.text)}</mark>` : esc(segment.text)
    )).join('');
    return `<div class="ca-scan-diff"><div class="ca-detail-before"><h4>${esc(T('cognition.formation_before', '修改前'))}</h4><p class="content-text">${render(segments.before, 'del')}</p></div><div class="ca-detail-after"><h4>${esc(T('cognition.scan_after', '修改后'))}</h4><p class="content-text">${render(segments.after, 'add')}</p></div></div>`;
  }
  const activityDecisionLabels = {
    create: ['cognition.activity_decision_create', '确认保存'], update: ['cognition.activity_decision_update', '核对更新'],
    limit_scope: ['cognition.activity_decision_limit_scope', '核对范围'], pause: ['cognition.activity_decision_pause', '确认停用'],
    keep_current: ['cognition.activity_decision_keep_current', '确认保留现有内容'], reject: ['cognition.activity_decision_reject', '确认忽略'],
  };
  const activityOutcomeLabels = {
    confirmed: ['cognition.activity_outcome_confirmed', '已保存'], integrated: ['cognition.activity_outcome_integrated', '已纳入本体'],
    rejected: ['cognition.activity_outcome_rejected', '已拒绝'], ignored: ['cognition.activity_outcome_ignored', '已忽略'], superseded: ['cognition.candidate_status_expired', '已失效'], expired: ['cognition.activity_outcome_expired', '已过期'],
    update: ['cognition.activity_outcome_update', '已更新'], limit_scope: ['cognition.activity_outcome_limit_scope', '已调整范围'], pause: ['cognition.activity_outcome_pause', '已停用'],
    keep_current: ['cognition.activity_outcome_keep_current', '已保留现有内容'], reject: ['cognition.activity_outcome_reject', '已忽略'],
  };
  function activityResult(candidate, waiting) {
    if (candidate.contentPurgedAt) return T('cognition.content_purged', '内容已清除');
    if (!waiting) {
      // A proposed action describes intent, not the recorded outcome of a completed write.
      if (candidate.status === 'confirmed' && !candidate.promotedAssetId)
        return T('cognition.activity_result_unlocated', '保存结果待核对');
      const label = activityOutcomeLabels[candidate.status];
      return label ? T(label[0], label[1]) : T('cognition.activity_check', '需要核对');
    }
    if (NS.candidate.saveOutcomeUncertain(candidate)) return T('cognition.activity_result_unlocated', '保存结果待核对');
    const caps = candidate.capabilities || {};
    const reasons = caps.ineligibleReasons || [];
    const target = (S.assets || []).find(asset => String(asset.id) === String(candidate.targetAssetId));
    if (S.candidateVersionConflict?.candidateId === candidate.id || (target && candidate.targetVersionUsed
      && String(target.activeVersion || target.version) !== String(candidate.targetVersionUsed)))
      return T('cognition.activity_attention_version', '需重核版本');
    if (reasons.includes('type_conflicts_with_existing')) return T('cognition.activity_attention_conflict', '需裁定冲突');
    if (reasons.some(reason => ['rule_boundary_required', 'rule_missing_boundary'].includes(reason))) return T('cognition.activity_attention_boundary', '需补充边界');
    if (caps.displayState === 'weak_evidence' || evidenceMostlyUnavailable(candidate) || reasons.includes('evidence_missing'))
      return T('cognition.activity_attention_evidence', '需补充或核对证据');
    if (caps.eligibility === 'ineligible') return T('cognition.activity_attention_content', '需修改内容后重核');
    const label = activityDecisionLabels[candidate.suggestedAction || 'create'];
    return label ? T(label[0], label[1]) : T('cognition.activity_check', '需要核对');
  }
  function activityModel(runFilter) {
    const attention = [], done = [];
    const candidates = (S.candidates || []).filter(c => !runFilter || runFilter.candidates.has(String(c.id)));
    const excluded = new Set(candidates.filter(c => c.activityExclusionReason
      || (NS.isKstarCandidate?.(c) && !NS.isKstarDraftCandidate?.(c))).map(c => c.id));
    // Related suggestions only point at content a person can still open.
    const readableAssetIds = new Set((S.assets || [])
      .filter(asset => asset.status === 'active')
      .map(asset => String(asset.id)));
    const decisionGroups = new Map();
    const sorted = [...candidates].sort((a,b) => String(b.updatedAt || b.createdAt).localeCompare(String(a.updatedAt || a.createdAt)));
    for (const c of sorted) {
      if (excluded.has(c.id)) continue;
      const waiting = NS.candidate.attentionReady(c);
      if (!waiting && !c.contentPurgedAt && !['confirmed', 'integrated', 'rejected', 'ignored', 'expired', 'superseded'].includes(c.status)) continue;
      if (!c.contentPurgedAt && c.status === 'weak_observation' && !c.capabilities?.countsAsPending) continue;
      const action = c.suggestedAction || 'create';
      const result = activityResult(c, waiting);
      const activityAt = waiting ? c.createdAt || c.updatedAt || '' : c.updatedAt || c.createdAt || '';
      const proposedText = c.proposalTarget === 'ontology' ? (c.ontologyFormation?.previewChanges || []).map(change => change.after?.description || change.after?.requirement || '').filter(Boolean).join('；') : '';
      const kind = (c.suggestedAction && c.suggestedAction !== 'create') ? 'update' : 'add';
      // A create proposal has no target, so its formationComparison is the only
      // evidence that it may touch the same assets as another pending suggestion.
      const relatedAssetIds = (c.formationComparison?.relatedAssets || [])
        .map(item => String(item.assetId || ''))
        .filter(id => id && readableAssetIds.has(id));
      const assetIds = [...new Set([c.targetAssetId, c.mergedIntoAssetId,
        ...relatedAssetIds].filter(Boolean).map(String))];
      const row = { key: 'candidate:' + c.id, title: candidateTitle(c), detail: proposedText || c.judgment || c.value || '', scope: activityScope(c.suggestedScope), rawAt: activityAt, at: fmtDate(activityAt), result: waiting && (c.activityDeferredAt || c.capabilities?.isSnoozed) ? T('cognition.activity_deferred_result', '稍后 · 待处理') + ' · ' + result : result, route: { candidateId: c.id }, candidateIds: [c.id], kind, source: 'discovery', assetIds };
      // 只折叠完全相同、同范围且同治理边界的建议；不同冲突/版本/风险绝不能合并。
      const hasConflict = (S.inbox || []).some(item => item.candidateId === c.id && item.kind !== 'candidate_pending_review');
      const identity = waiting && !hasConflict && !NS.candidate.saveOutcomeUncertain(c) ? JSON.stringify([normalizeActivityText(c.judgment), c.suggestedType, normalizeActivityText(c.suggestedScope), action, c.targetAssetId, c.targetVersionUsed, c.scopePolicy, c.applicableWhen, c.forbiddenWhen, c.risk, c.capabilities?.displayState, c.capabilities?.eligibility, c.ontologyFormation])
        : !waiting && c.reviewDecisionId ? JSON.stringify(['decision', c.reviewDecisionId, c.promotedAssetId || c.targetAssetId, c.suggestedType, c.suggestedScope, normalizeActivityText(c.judgment)]) : row.key;
      const previous = decisionGroups.get(identity);
      if (previous) { previous.candidateIds.push(c.id); continue; }
      decisionGroups.set(identity, row);
      (waiting ? attention : done).push(row);
    }
    // 本体逐次保存历史只在对应对象的详情查看；共同确认结果由候选的 integrated 记录承载。
    // Terminal rows never advertise possible further work. Pending rows only
    // relate through content that is still readable, so an unavailable asset
    // cannot manufacture a cross-link.
    for (const row of done) row.relatedSuggestionIds = [];
    for (const row of attention) {
      const ids = new Set((row.assetIds || []).map(String).filter(id => readableAssetIds.has(id)));
      if (!ids.size) { row.relatedSuggestionIds = []; continue; }
      row.relatedSuggestionIds = attention
        .filter(other => other.key !== row.key)
        .filter(other => (other.assetIds || []).some(id => readableAssetIds.has(String(id)) && ids.has(String(id))))
        .slice(0, 4)
        .map(other => other.key);
    }
    if (!runFilter) {
      for (const item of (S.inbox || []).filter(entry => entry.kind === 'scan_adjustment')) {
        const at = String(item.at || '');
        const scan = item.scan || null;
        const asset = scanTargetAsset(item, scan);
        attention.push({
          key: 'inbox:' + item.id,
          title: scan ? scanTitle(scan) : item.title,
          detail: scan ? scanRowSummary(scan) : (item.detail || ''),
          scope: asset?.scope
            ? activityScope(asset.scope)
            : T('cognition.scan_scope_none', '—'),
          rawAt: at,
          at: fmtDate(at),
          result: scan ? scanDecision(scan) : T('cognition.activity_operation_update', '建议更新'),
          route: { inboxId: item.id },
          candidateIds: [],
          kind: scan?.action === 'create' ? 'add' : 'update',
          source: 'scan',
          assetIds: item.assetIds || [],
          scan,
        });
      }
      for (const item of (S.inbox || []).filter(entry => entry.kind === 'evolution_blocked')) {
        attention.push({
          key: 'inbox:' + item.id,
          title: item.title,
          detail: item.detail || '',
          scope: T('cognition.inbox_evolution_scope', '夜间演进'),
          rawAt: '',
          at: '',
          result: T('cognition.inbox_evolution_result', '演进受阻'),
          route: { inboxId: item.id },
          candidateIds: [],
          kind: 'update',
          source: 'evolution',
          assetIds: [],
        });
      }
      for (const item of (S.inbox || []).filter(entry => entry.kind === 'skill_evolution')) {
        const status = String(item.evolution?.status || '');
        const inactive = item.evolution?.actionable === false;
        attention.push({
          key: 'inbox:' + item.id,
          title: item.title,
          detail: item.detail || '',
          scope: T('cognition.evolution_scope', '认知技能'),
          rawAt: String(item.at || ''),
          at: fmtDate(item.at),
          result: inactive
            ? T('cognition.evolution_inactive', '已失效')
            : status === 'confirmed'
              ? T('cognition.evolution_result_confirmed', '已确认 · 待晋升')
              : T('cognition.evolution_result_staged', '待审批'),
          route: { inboxId: item.id },
          candidateIds: [],
          kind: 'update',
          source: 'evolution',
          assetIds: [],
          evolution: item.evolution || null,
        });
      }
    }
    return { attention, done, excludedCount: excluded.size };
  }
  NS.activityModel = activityModel;

  const ACTIVITY_PAGE_SIZE = 50;
  const ACTIVITY_ACTIONS = Object.freeze(['activity-edit', 'activity-edit-cancel', 'activity-select', 'activity-tab', 'activity-clear', 'activity-page-select', 'activity-close', 'activity-expand', 'activity-expand-close', 'activity-next', 'activity-save-draft', 'activity-defer', 'activity-history', 'activity-approval', 'formation-recheck', 'activity-inbox', 'activity-filter']);
  const ACTIVITY_WRITE_ACTIONS = Object.freeze(['activity-save-draft', 'activity-defer']);
  const activityDrafts = new Map();
  const activityEditors = new Set();
  const activityReadingPositions = new Map();
  let activitySelection = '';
  let activityExpanded = false;
  let activityQueryTimer;
  let activityFilterApis = [];
  let activityFilterFocus = '';
  const candidateFields = { contentCategory: 'contentCategory', judgment: 'judgment', value: 'value', uncertainty: 'uncertainty', summary: 'summary', scope: 'suggestedScope', applicable: 'applicableWhen', forbidden: 'forbiddenWhen' };
  // 宽屏是左队列 + 右详情；窄窗才把详情铺成覆盖层。
  const narrowActivity = () => !!window.matchMedia && window.matchMedia('(max-width: 1100px), (max-height: 500px)').matches;
  function focusAfterFrame(run) {
    if (typeof window.requestAnimationFrame === 'function') window.requestAnimationFrame(run);
    else run();
  }
  function blockingOverlay() {
    const modal = document.querySelector?.('.ui-modal:not([hidden]), .ca-modal:not([hidden])');
    if (modal) {
      if (typeof modal.getClientRects !== 'function') return true;
      if (!modal.closest?.('[hidden]') && modal.getClientRects().length) return true;
    }
    const viewer = document.querySelector?.('.chat-file-viewer.is-open');
    if (!viewer) return false;
    if (typeof viewer.getClientRects !== 'function') return true;
    return !viewer.closest?.('[hidden]') && viewer.getClientRects().length > 0;
  }
  const activityRoute = (patch = {}) => Object.assign({}, S.route, { name: 'activity', candidateId: '', inboxId: '', poCandidateId: '', captureId: '', approvalId: '' }, patch);
  function selectedActivityKey(route) {
    return route.approvalId ? 'approval:' + route.approvalId : route.candidateId ? 'candidate:' + route.candidateId : route.inboxId ? 'inbox:' + route.inboxId : route.poCandidateId ? 'legacy:' + route.poCandidateId : activitySelection;
  }
  function nightlyRunById(runId) {
    const id = String(runId || '');
    if (S.nightly?.lastRun && String(S.nightly.lastRun.runId) === id) return S.nightly.lastRun;
    return S.nightlyRuns?.[id]?.run || null;
  }
  function activityModelForRoute(route) {
    if (!route.activityRunId) return activityModel();
    const run = nightlyRunById(route.activityRunId);
    const candidates = new Set();
    const findings = new Set();
    const collectCandidate = (id) => { if (id) candidates.add(String(id)); };
    const collectFinding = (key) => {
      const value = String(key || '');
      if (value) findings.add(value.startsWith('inspection:') ? value : `inspection:${value}`);
    };
    for (const item of run?.items || []) {
      for (const target of item.targets || []) {
        if (target.kind === 'ontology' && target.candidateId) collectCandidate(target.candidateId);
      }
      for (const id of item.candidateIds || []) collectCandidate(id);
      if (item.findingKey) collectFinding(item.findingKey);
    }
    for (const id of run?.receipt?.candidateIds || []) collectCandidate(id);
    for (const key of run?.receipt?.findingKeys || []) collectFinding(key);
    return { ...activityModel({ candidates, findings }), runUnavailable: !run };
  }
  function activityRowsFor(route, model = activityModelForRoute(route)) {
    const processed = route.activityView === 'done' || route.activityDone === '1';
    const query = normalizeActivityText(route.activityQuery).toLocaleLowerCase();
    const filter = String(route.activityFilter || 'all');
    return (processed ? model.done : model.attention).filter(row =>
      (filter === 'all' || row.kind === filter)
      && normalizeActivityText(row.title + ' ' + row.detail + ' ' + row.scope + ' ' + row.result).toLocaleLowerCase().includes(query))
      .sort((a,b) => String(b.rawAt).localeCompare(String(a.rawAt)));
  }
  function activityCandidate(row, processed) {
    const original = S.candidates.find(c => String(c.id) === String(row.route.candidateId));
    if (!original) return '';
    const draft = activityDrafts.get(String(original.id));
    const candidate = Object.assign({}, original, draft || {});
    // A processed record stays read-only even if a stale server snapshot carries old capabilities.
    if (processed || !NS.candidate.attentionReady(original)) candidate.capabilities = Object.assign({}, candidate.capabilities, { canEdit: false, canPromote: false, canReject: false, canContinueOntology: false, isTerminal: processed || !!original.capabilities?.isTerminal });
    const actor = original.processingActor;
    const reason = original.processingReason || original.decisionNote;
    const processing = processed ? `<div class="ca-activity-processing ca-detail-kv" role="status"><div class="ca-detail-kv-row"><span class="ca-detail-kv-label">${esc(T('cognition.activity_actor', '处理者'))}</span><div class="ca-detail-kv-value">${esc(actor || T('cognition.activity_actor_unknown', '历史记录未提供'))}</div></div><div class="ca-detail-kv-row"><span class="ca-detail-kv-label">${esc(T('cognition.activity_reason', '处理依据'))}</span><div class="ca-detail-kv-value">${esc(reason || T('cognition.activity_reason_unknown', '历史记录未提供处理依据'))}</div></div></div>` : '';
    const draftHint = original.capabilities?.kstarDraftApproval === true
      ? `<p class="note" role="status">${esc(T('cognition.activity_draft_review_hint', '批准此改动会同时确认对应的任务复盘。'))}</p>`
      : '';
    return draftHint + NS.candidate.formCard(candidate, { compact: true, editing: activityEditors.has(String(candidate.id)), processing }) + (row.candidateIds.length > 1 ? `<p class="note">${esc(T('cognition.activity_related_proposals', '相同建议已在列表合并，原始建议和来源仍分别保留。'))} ${esc(String(row.candidateIds.length))}</p>` : '');
  }
  const approvalFields = ['value', 'statement', 'scope', 'applicableWhen', 'forbiddenWhen', 'tags'];
  function readableApproval(proposal) {
    if (proposal.contentPurgedAt) return false;
    const fields = [...new Set([...(proposal.fields || []), ...Object.keys(proposal.payload || {})])];
    return fields.length > 0 && fields.every(key => approvalFields.includes(key));
  }
  function activityApproval(row, processed) {
    const proposal = (S.assetApprovals || []).find(item => String(item.id) === String(row.route.approvalId));
    if (!proposal) return '';
    if (proposal.contentPurgedAt) return `<p role="status">${esc(T('cognition.content_purged_note', '关联资产的内容已清除。此记录保留处理状态，不能编辑、确认或恢复内容。'))}</p>`;
    const asset = (S.assets || []).find(item => String(item.id) === String(proposal.assetId));
    const read = (label, value) => `<dl class="ca-approval-fact"><dt>${esc(label)}</dt><dd class="content-text">${esc(Array.isArray(value) ? value.join('；') : value || T('cognition.activity_not_recorded', '未记录'))}</dd></dl>`;
    const labels = {
      value: T('cognition.detail_future_use', '用途'),
      statement: T('cognition.asset_version_diff_statement', '正文'), scope: T('cognition.asset_version_diff_scope', '适用范围'),
      applicableWhen: T('cognition.asset_version_applicable', '适用场景'), forbiddenWhen: T('cognition.asset_version_forbidden', '禁用场景'),
      tags: T('cognition.asset_edit_field_tags', '标签'),
    };
    const related = proposed => proposed ? NS.ui.cognitionRelated(proposed) : '';
    const target = asset ? T('cognition.activity_approval_target', '目标：{title} · 当前 v{current} · 提议基于 v{baseline}', { title: asset.title, current: asset.version, baseline: proposal.baselineActiveVersion || proposal.baselineVersion }) : T('cognition.activity_target_missing', '未读到目标资产');
    const requestedFields = [...new Set([...proposal.fields, ...Object.keys(proposal.payload)])];
    const fields = requestedFields.filter(key => Object.prototype.hasOwnProperty.call(labels, key));
    // 审批看的是「提议基于的原版本」。版本链已读却拿不到这一版时，绝不
    // 用当前记录顶替——那会把现在的内容当成原版本展示，用户核对错对象。
    const versionState = S.assetVersions;
    const baselineMissing = versionState?.assetId === proposal.assetId && !versionState.loading
      && (versionState.failed || (versionState.versions !== undefined
        && !(versionState.versions || []).some(row => String(row.version) === String(proposal.baselineActiveVersion || proposal.baselineVersion))));
    const baseline = baselineMissing ? null : NS.ui.versionContent(proposal.assetId, proposal.baselineActiveVersion || proposal.baselineVersion);
    const saved = proposal.state === 'confirmed' ? NS.ui.savedDecisionContent('approval', proposal) : null;
    const proposed = proposal.state === 'confirmed' ? saved?.content : baseline ? { ...baseline, ...proposal.payload } : null;
    const canConfirm = !!baseline && readableApproval(proposal) && !processed && !S.loading && !S.candidatesError && !S.assetsError && asset && ['active', 'paused'].includes(asset.status) && String(asset.version) === String(proposal.baselineVersion) && String(asset.activeVersion || asset.version) === String(proposal.baselineActiveVersion || proposal.baselineVersion);
    const blocked = !processed && !canConfirm ? `<p role="status">${esc(T('cognition.activity_approval_blocked', '目标资产不可用、版本已变化或清单读取失败，请刷新核对后再处理。'))}</p>` : '';
    return `${proposed ? NS.ui.cognitionContentFields(proposed, { part: 'body', omitUseHint: true }) : `<p role="status">${esc(T(proposal.state === 'confirmed' ? 'cognition.detail_saved_unavailable' : 'cognition.detail_baseline_unavailable', proposal.state === 'confirmed' ? '保存版本尚未读到，请读取版本记录后核对。' : '原版本内容不可用，请读取版本记录后核对。'))}</p>${btn(T('common.retry', '重试'), 'asset-versions-retry', { id: proposal.assetId })}`}
      <section class="ca-review-content"><h3>${esc(T('cognition.detail_changes', '本次变化'))}</h3><h4>${esc(T('cognition.formation_before', '修改前'))}</h4>${fields.map(key => read(labels[key], baseline?.[key] ?? proposal.beforeValues?.[key])).join('')}</section>
      ${NS.ui.cognitionSources(proposed?.evidenceRefs, 'asset:' + proposal.assetId, { fold: false, empty: proposed ? undefined : '',
        before: `<p class="content-text">${esc(proposal.reason)}</p>` })}
      ${proposed ? NS.ui.cognitionContentFields(proposed, { part: 'boundary', omitUseHint: true }) : ''}
      ${related(proposed) || ''}
      ${processed ? `<section class="ca-review-result"><h3>${esc(T('cognition.activity_result', '处理结果'))}</h3>${read(T('cognition.activity_result', '处理结果'), row.result)}${read(T('cognition.activity_time', '发生时间'), fmtDate(proposal.decidedAt || proposal.createdAt))}${saved?.version ? `<p class="note">${esc(T('cognition.detail_saved_version', '已保存 v{n}', { n: String(saved.version) }))}</p>` : ''}${saved?.assetId ? btn(T('cognition.candidate_detail_open_asset', '查看已保存资产'), 'go-inbox-asset', { id: saved.assetId, small: true }) : ''}</section>` : `<details class="details ca-review-impact"><summary>${esc(T('cognition.activity_impact_title', '保存的影响'))}</summary><p>${esc(T('cognition.activity_approval_impact', '批准后更新目标资产并记录新版本；稍后处理保留待审批状态，拒绝会关闭此提议。'))}</p><p class="note">${esc(T('cognition.activity_approval_origin', 'AI 提出的资产修改建议；是否生效以审批结果与版本记录为准。'))}</p></details>`}
      ${NS.ui.cognitionHistory(read(T('cognition.activity_target_label', '目标 / 版本'), target))}
      ${blocked}
      ${processed ? '' : `<div class="actions actions-right" data-activity-primary-actions>${btn(T('cognition.activity_save_update', '保存更新'), 'activity-approval', { id: proposal.id, data: { decision: 'confirm' }, primary: true, disabled: !canConfirm })}${btn(T('cognition.activity_defer', '稍后处理'), 'activity-approval', { id: proposal.id, data: { decision: 'defer' }, disabled: !!S.candidatesError })}${btn(T('cognition.inbox_action_reject', '拒绝'), 'activity-approval', { id: proposal.id, data: { decision: 'reject' }, danger: true, disabled: !!S.candidatesError })}</div>`}`;
  }
  const SCAN_REVIEW_OUTCOMES = {
    better_than_expected: ['cognition.review_outcome_better', '比预期好'],
    met_expected: ['cognition.review_outcome_met', '符合预期'],
    worse_than_expected: ['cognition.review_outcome_worse', '比预期差'],
    unclear: ['cognition.review_outcome_unclear', '结果不明'],
  };
  // 被引用的复盘/对话逐条列出：审批要看的是具体依据，而不是只有计数。
  function scanEvidenceRows(scan) {
    const items = (scan?.evidenceItems || []).filter(item => item && (item.kind === 'review' || item.kind === 'conversation'));
    return items.map(item => {
      const text = String(item.text || '');
      const meta = item.kind === 'conversation'
        ? [item.title, item.turns ? T('cognition.scan_evidence_turns', '{n} 条发言', { n: String(item.turns) }) : ''].filter(Boolean).join(' · ')
        : [
          SCAN_REVIEW_OUTCOMES[item.outcome] ? T(...SCAN_REVIEW_OUTCOMES[item.outcome]) : '',
          item.attribution ? NS.ui.attributionLabel(item.attribution) : '',
          typeof item.confidence === 'number' ? T('cognition.scan_evidence_confidence', '置信度 {n}', { n: String(item.confidence) }) : '',
        ].filter(Boolean).join(' · ');
      const tag = item.kind === 'conversation'
        ? T('cognition.scan_evidence_conversation_tag', '对话')
        : T('cognition.scan_evidence_review_tag', '任务复盘');
      return `<details class="ca-scan-ev"><summary><span class="ca-scan-ev-row"><span class="ca-scan-ev-tag">${esc(tag)}</span>${meta ? `<span class="ca-scan-ev-meta">${esc(meta)}</span>` : ''}</span>${text ? `<span class="ca-scan-ev-excerpt">${esc(text)}</span>` : ''}</summary>${text ? `<div class="ca-scan-ev-body"><p>${esc(text)}</p></div>` : ''}</details>`;
    }).join('');
  }
  function activityScan(row, processed) {
    const item = (S.inbox || []).find(entry => String(entry.id) === String(row.route.inboxId));
    const scan = row.scan || item?.scan;
    if (!scan) return '';
    const asset = scanTargetAsset(item, scan);
    const blocks = [];
    if (scan.action === 'modify' && (scan.changes || []).length) {
      blocks.push(`<section class="ca-review-content"><h3>${esc(T('cognition.detail_changes', '本次变化'))}</h3>${scan.changes.map(change => `<div class="ca-scan-field"><span class="ca-scan-field-tag">${esc(scanFieldLabel(change.key))}</span>${scanDiffBlocks(change)}</div>`).join('')}</section>`);
    } else if (scan.action === 'create' && (scan.createFields || []).length) {
      blocks.push(`<section class="ca-review-content"><h3>${esc(T('cognition.scan_create_title', '新增内容'))}</h3><div class="ca-detail-kv ca-scan-kv">${scan.createFields.map(field => `<div class="ca-detail-kv-row"><span class="ca-detail-kv-label">${esc(scanFieldLabel(field.key))}</span><div class="ca-detail-kv-value content-text">${esc(scanFieldValue(field.key, field.value))}</div></div>`).join('')}</div></section>`);
    } else if (scan.action === 'merge') {
      blocks.push(`<section class="ca-review-content"><h3>${esc(T('cognition.scan_merge_title', '合并关系'))}</h3><div class="ca-detail-kv ca-scan-kv"><div class="ca-detail-kv-row"><span class="ca-detail-kv-label">${esc(T('cognition.scan_keep', '保留'))}</span><div class="ca-detail-kv-value content-text">${esc(scan.mergeIntoTitle || '')}${scan.mergeIntoVersion ? ' v' + esc(String(scan.mergeIntoVersion)) : ''}</div></div><div class="ca-detail-kv-row"><span class="ca-detail-kv-label">${esc(T('cognition.scan_remove', '移出认知'))}</span><div class="ca-detail-kv-value content-text">${esc(scan.targetTitle || '')}${scan.targetVersion ? ' v' + esc(String(scan.targetVersion)) : ''}</div></div></div>${(scan.changes || []).map(change => `<div class="ca-scan-field"><span class="ca-scan-field-tag">${esc(scanFieldLabel(change.key))}</span>${scanDiffBlocks(change)}</div>`).join('')}</section>`);
    } else if (scan.action === 'archive_delete') {
      const statement = String(asset?.statement || '');
      blocks.push(`<section class="ca-review-content"><h3>${esc(T('cognition.scan_archive_title', '处理后果'))}</h3><p>${esc(scan.targetRecordKind === 'skill'
        ? T('cognition.scan_archive_skill', '批准后移出认知并删除技能副本与关联会话；拒绝会关闭此提议。')
        : T('cognition.scan_archive_ontology', '批准后归档这条记录，历史版本仍可追溯；拒绝会关闭此提议。'))}</p>${statement ? `<h4>${esc(T('cognition.scan_current_content', '当前内容'))}</h4><p class="content-text">${esc(statement)}</p>` : ''}</section>`);
    }
    const evidence = scanEvidenceLine(scan);
    const evidenceRows = scanEvidenceRows(scan);
    blocks.push(`<section class="ca-review-content ca-scan-reason"><h3>${esc(T('cognition.scan_reason_title', 'AI 判断依据'))}</h3>${scan.reason ? `<p class="content-text">${esc(scan.reason)}</p>` : ''}${!evidenceRows && evidence ? `<p class="note">${esc(evidence)}</p>` : ''}</section>`);
    if (evidenceRows) blocks.push(`<section class="ca-review-content ca-scan-evidence"><h3>${esc(T('cognition.scan_evidence_title', '巡检依据'))}</h3>${evidenceRows}</section>`);
    if (!processed) {
      const impact = scan.action === 'archive_delete'
        ? T('cognition.scan_archive_impact_short', '是否执行以你的批准为准；拒绝会关闭此提议。')
        : scan.action === 'create'
          ? T('cognition.scan_create_impact', '批准后新增这条内容并记录来源；拒绝会关闭此提议。')
          : scan.action === 'merge'
            ? T('cognition.scan_merge_impact', '批准后保留方更新、被合并方移出认知；技能合并会删除被合并方的技能副本。')
            : T('cognition.scan_modify_impact', '批准后更新目标资产并记录新版本；拒绝会关闭此提议。');
      blocks.push(`<p class="note ca-scan-impact">${esc(impact)}</p>`);
    }
    if (!processed) {
      blocks.push(`<div class="actions actions-right" data-activity-primary-actions>${btn(T('cognition.scan_adjustment_approve', '确认'), 'activity-inbox', { primary: true, data: { id: item?.id || row.route.inboxId, action: 'approve' } })}${btn(T('cognition.scan_adjustment_reject', '拒绝'), 'activity-inbox', { danger: true, className: 'ca-reject-end', data: { id: item?.id || row.route.inboxId, action: 'reject' } })}</div>`);
    }
    return `<div class="ca-scan-detail">${blocks.join('')}</div>`;
  }
  const EVOLUTION_GATE_LABELS = {
    structure: ['cognition.evolution_gate_structure', '结构校验'],
    eval_cases: ['cognition.evolution_gate_eval_cases', '回归用例'],
    security_scan: ['cognition.evolution_gate_security', '安全扫描'],
    staged_ceiling: ['cognition.evolution_gate_ceiling', '补丁上限'],
  };
  function evolutionGateLabel(gate) {
    const entry = EVOLUTION_GATE_LABELS[String(gate || '')];
    return entry ? T(entry[0], entry[1]) : String(gate || '');
  }
  function evolutionInactiveText(evolution) {
    const hint = T('cognition.evolution_inactive_hint', '这条提案只能关闭；如需这项改进，请让 KSTAR 基于当前版本重新生成提案。');
    if (evolution.inactiveReason === 'baseline_changed') {
      return T('cognition.evolution_inactive_baseline', '提案基于 v{base}，技能已更新到 v{current}，不能再晋升。{hint}', {
        base: String(evolution.baseVersion || '—'), current: String(evolution.currentVersion || '—'), hint,
      });
    }
    if (evolution.inactiveReason === 'legacy_format') {
      return T('cognition.evolution_inactive_legacy', '这是旧版整包演进提案，无法通过当前的单文件补丁链路晋升。{hint}', { hint });
    }
    if (evolution.inactiveReason === 'staged_missing' || evolution.inactiveReason === 'confirmation_missing') {
      return T('cognition.evolution_inactive_content', '提案的暂存内容已不可用，不能再晋升。{hint}', { hint });
    }
    return T('cognition.evolution_inactive_generic', '这条提案已失效，不能再晋升。{hint}', { hint });
  }
  function activityEvolution(item, processed) {
    const evolution = item.evolution || {};
    const actionable = evolution.actionable !== false;
    const staged = String(evolution.status || '') !== 'confirmed';
    const gates = Array.isArray(evolution.gates) ? evolution.gates : [];
    const gateText = gates.map((gate) => `${evolutionGateLabel(gate.gate)}：${T(gate.ok ? 'cognition.evolution_gate_passed' : 'cognition.evolution_gate_failed', gate.ok ? '通过' : '未通过')}`).join(' · ');
    const lines = String(evolution.rationale || item.detail || '').split(/\n+/).map(line => line.trim()).filter(Boolean);
    const evidence = Array.isArray(evolution.evidenceRefs) ? evolution.evidenceRefs : [];
    const facts = [
      T('cognition.evolution_skill_line', '技能：{name}', { name: String(evolution.skillName || item.title) }),
      evolution.baseVersion ? T('cognition.evolution_base_line', '基于 v{version}', { version: String(evolution.baseVersion) }) : '',
      evolution.patchFile
        ? T('cognition.evolution_file_line', '改动文件：{file}', { file: String(evolution.patchFile) })
        : evolution.packageFiles
          ? T('cognition.evolution_package_line', '整包更新：{count} 个文件', { count: String(evolution.packageFiles) })
          : '',
    ].filter(Boolean).join(' · ');
    const outcome = actionable
      ? `<p class="note">${esc(staged ? T('cognition.evolution_impact_staged', '批准后会确认并晋升到技能正文，生成新版本（可回退）；拒绝会关闭这条提案。') : T('cognition.evolution_impact_confirmed', '这条提案已确认，批准后会晋升到技能正文并生成新版本（可回退）；拒绝会关闭这条提案。'))}</p>`
      : '';
    const inactiveNote = actionable
      ? ''
      : `<p class="content-text" role="status">${esc(evolutionInactiveText(evolution))}</p>`;
    const actions = actionable
      ? `${btn(staged ? T('cognition.evolution_approve', '批准并晋升') : T('cognition.evolution_promote', '晋升到正文'), 'activity-inbox', { primary: true, data: { id: item.id, action: 'approve' } })}${btn(T('cognition.evolution_reject', '拒绝'), 'activity-inbox', { danger: true, className: 'ca-reject-end', data: { id: item.id, action: 'reject' } })}`
      : btn(T('cognition.evolution_close', '关闭提案'), 'activity-inbox', { danger: true, className: 'ca-reject-end', data: { id: item.id, action: 'reject' } });
    return `<div>
      <p class="note">${esc(facts)}</p>
      ${inactiveNote}
      <section class="ca-review-content"><h3>${esc(T('cognition.evolution_rationale_title', '改进内容'))}</h3>${lines.map(line => `<p class="content-text">${esc(line)}</p>`).join('')}</section>
      ${gateText ? `<p class="note">${esc(T('cognition.evolution_gates_label', '检查结果'))}：${esc(gateText)}</p>` : ''}
      ${evidence.length ? `<details class="details"><summary>${esc(T('cognition.evolution_evidence_title', '验证证据'))}</summary>${evidence.map(line => `<p class="note">${esc(line)}</p>`).join('')}</details>` : ''}
      ${outcome}
      ${processed ? '' : `<div class="actions actions-right" data-activity-primary-actions>${actions}</div>`}
    </div>`;
  }
  function activityInbox(row, processed) {
    const item = (S.inbox || [])
      .find(entry => String(entry.id) === String(row.route.inboxId));
    if (!item) return `<p role="status">${esc(T('cognition.activity_inbox_missing', '这条建议已处理或已刷新。'))}</p>${btn(T('common.refresh', '刷新'), 'refresh', { small: true })}`;
    const assets = (item.assetIds || [])
      .map(assetId => (S.assets || []).find(asset => String(asset.id) === String(assetId)))
      .filter(Boolean);
    const category = item.findingCategory;
    const scanAdjustment = item.kind === 'scan_adjustment';
    if (scanAdjustment && (item.scan || row.scan)) return activityScan(row, processed);
    if (item.kind === 'skill_evolution') return activityEvolution(item, processed);
    if (item.kind === 'evolution_blocked') {
      return `<p class="content-text">${esc(item.detail || T('cognition.inbox_evolution_no_detail', '无失败明细'))}</p><p class="note">${esc(T('cognition.inbox_evolution_hint', '这是夜间演进的只读提醒：该需求的演进卡被阻断，不会自动重试。到运行总控台查看演进卡与失败原因；补齐复盘后会重新进入演进。'))}</p>`;
    }
    const categoryLabel = scanAdjustment ? T('cognition.scan_adjustment_title', '认知资产调整')
      : category === 'duplicate' ? T('cognition.activity_inbox_duplicate', '疑似重复')
        : category === 'conflict' ? T('cognition.activity_inbox_conflict', '类型冲突')
          : category === 'outdated' ? T('cognition.activity_inbox_outdated', '长期未更新')
            : T('cognition.activity_inbox_type', '巡检发现');
    const pair = !scanAdjustment && (category === 'duplicate' || category === 'conflict');
    const cards = assets.map(asset => `<div class="ca-inbox-asset">
      <strong>${esc(asset.title || asset.id)}</strong>
      <p class="note">${esc(String(asset.statement || '').slice(0, 240))}</p>
      <p class="note">${esc(T('cognition.activity_inbox_saved_version', '保存版本 v{n}', { n: String(asset.activeVersion || asset.version || '') }))}</p>
      ${pair && !processed ? `<div class="actions">${btn(T('cognition.activity_inbox_keep', '保留这条'), 'activity-inbox', { small: true, data: { id: item.id, action: 'keep', target: asset.id } })}${btn(T('cognition.activity_inbox_merge', '合并到这条'), 'activity-inbox', { small: true, data: { id: item.id, action: 'merge', target: asset.id } })}</div>` : ''}
    </div>`).join('');
    const actions = scanAdjustment
      ? `<div class="actions actions-right">${btn(T('cognition.scan_adjustment_approve', '确认'), 'activity-inbox', { small: true, primary: true, data: { id: item.id, action: 'approve' } })}${btn(T('cognition.scan_adjustment_reject', '拒绝'), 'activity-inbox', { small: true, danger: true, className: 'ca-reject-end', data: { id: item.id, action: 'reject' } })}</div>`
      : category === 'outdated'
        ? `<div class="actions actions-right">${assets[0] ? btn(T('cognition.activity_inbox_open', '去资产详情'), 'go-inbox-asset', { id: assets[0].id, small: true }) : ''}${btn(T('cognition.activity_defer', '稍后处理'), 'activity-inbox', { small: true, data: { id: item.id, action: 'defer' } })}${btn(T('cognition.inbox_action_reject', '不再提醒'), 'activity-inbox', { small: true, data: { id: item.id, action: 'reject' } })}</div>`
        : `<div class="actions actions-right">${btn(T('cognition.activity_defer', '稍后处理'), 'activity-inbox', { small: true, data: { id: item.id, action: 'defer' } })}${btn(T('cognition.inbox_action_reject', '不再提醒'), 'activity-inbox', { small: true, data: { id: item.id, action: 'reject' } })}</div>`;
    const related = (row.relatedSuggestionIds || []).length
      ? `<p class="note">${esc(T('cognition.activity_inbox_related', '这处内容还有 {n} 条可能相关的建议；处理前可先核对它们。', { n: String(row.relatedSuggestionIds.length) }))}</p>`
      : '';
    return `<p class="content-text">${esc(item.detail || '')}</p><p class="note">${esc(categoryLabel)}</p>${related}${cards}${processed ? '' : actions}`;
  }

  function activityChrome(presentation) {
    if (presentation === 'expanded') return NS.ui.detailTitleActions({ closeAct: 'activity-expand-close' });
    if (presentation === 'narrow') return NS.ui.detailTitleActions({ closeAct: 'activity-close' });
    return NS.ui.detailTitleActions({ expandAct: 'activity-expand', closeAct: 'activity-close' });
  }
  function activityDetail(row, processed, options = {}) {
    const chrome = activityChrome(options.presentation);
    if (!row) {
      if (S.route.approvalId) {
        const message = empty(
          T(S.loading ? 'cognition.activity_loading' : S.candidatesError ? 'cognition.review_load_failed_title' : 'cognition.activity_approval_missing', S.loading ? '正在读取活动…' : S.candidatesError ? '清单没能读取' : '这条提议暂不可用'),
          T('cognition.activity_approval_missing_hint', '请刷新核对；不会改为打开其他提议。'));
        return `<header class="ca-activity-detail-head ca-detail-head"><div class="ca-library-detail-title"><h2>${esc(T('cognition.activity_detail', '活动详情'))}</h2>${chrome}</div></header><div class="ca-activity-detail-body ca-detail-body" data-activity-key="approval:${esc(S.route.approvalId)}" role="${!S.loading && S.candidatesError ? 'alert' : 'status'}">${message}</div>`;
      }
      return '';
    }
    let content;
    if (row.route.candidateId) content = activityCandidate(row, processed);
    else if (row.route.approvalId) content = activityApproval(row, processed);
    else if (row.route.inboxId) content = activityInbox(row, processed);
    else content = '';
    let fixedActions = '';
    content = content.replace(/<div class="actions actions-right"[^>]*>([\s\S]*?)<\/div>/, (match, actions) => { fixedActions = actions; return ''; });
    // 放大卡把说明固定在按钮上方；右栏仍作为正文结尾，随内容滚动。
    let fixedImpact = '';
    if (options.presentation === 'expanded') {
      content = content.replace(/<p class="note ca-scan-impact">[\s\S]*?<\/p>/, (match) => { fixedImpact = match; return ''; });
    }
    const original = row.route.candidateId && S.candidates.find(item => String(item.id) === String(row.route.candidateId));
    const candidate = original ? Object.assign({}, original, processed ? {} : activityDrafts.get(String(original.id)) || {}) : null;
    const ontologyOnly = candidate?.proposalTarget === 'ontology';
    const ontologyChanges = candidate?.ontologyFormation?.previewChanges || [];
    const proposal = row.route.approvalId && (S.assetApprovals || []).find(item => item.id === row.route.approvalId);
    const inboxItem = row.route.inboxId && (S.inbox || [])
      .find(item => String(item.id) === String(row.route.inboxId));
    const baseline = proposal && !proposal.contentPurgedAt && NS.ui.versionContent(proposal.assetId, proposal.baselineActiveVersion || proposal.baselineVersion);
    const saved = processed && !candidate?.contentPurgedAt && !proposal?.contentPurgedAt ? (candidate?.status === 'confirmed' ? NS.ui.savedDecisionContent('candidate', candidate) : proposal?.state === 'confirmed' ? NS.ui.savedDecisionContent('approval', proposal) : null) : null;
    const scan = row.scan || inboxItem?.scan || null;
    const scanAsset = scan ? scanTargetAsset(inboxItem, scan) : null;
    const detailTitle = scan ? scanTitle(scan) : saved?.content.title || (ontologyOnly && ontologyChanges.length === 1 ? ontologyChanges[0].after?.name : '') || (candidate ? String(candidate.summary || row.title) : baseline?.title || row.title);
    const version = saved?.version || (ontologyOnly && ontologyChanges.length === 1 ? processed && candidate.status === 'integrated' ? ontologyChanges[0].after?.version : ontologyChanges[0].before?.version : '') || candidate?.targetVersionUsed || proposal?.baselineActiveVersion || proposal?.baselineVersion;
    const type = inboxItem ? (inboxItem.kind === 'evolution_blocked' ? T('cognition.inbox_evolution_result', '演进受阻') : inboxItem.kind === 'skill_evolution' ? T('cognition.evolution_type', '技能演进') : T('cognition.activity_inbox_type', '巡检发现')) : ontologyOnly ? T('cognition.ontology_record', '本体记录') : candidate ? NS.ui.contentCategoryLabel(candidate) : baseline ? NS.ui.contentCategoryLabel(baseline) : '';
    const subtitle = [version ? T(saved || (ontologyOnly && processed && candidate.status === 'integrated') ? 'cognition.detail_saved_version' : 'cognition.detail_based_version', saved || (ontologyOnly && processed && candidate.status === 'integrated') ? '已保存 v{n}' : '基于 v{n}', { n: String(version) }) : ''].filter(Boolean).join(' · ');
    const actionLabel = processed ? '' : inboxItem ? (inboxItem.kind === 'evolution_blocked' || inboxItem.kind === 'skill_evolution' ? '' : T('cognition.activity_inbox_action', '核对建议')) : candidate ? NS.candidate.suggestedActionLabel(candidate) : proposal ? T('cognition.activity_operation_update', '建议更新') : '';
    const relatedHtml = !row.route.inboxId && (row.relatedSuggestionIds || []).length
      ? `<p class="note">${esc(row.kind === 'add'
        ? T('cognition.activity_related_create', '这条是新增建议，但与已有建议涉及同一批关联内容；处理前可先核对它们。', { n: String(row.relatedSuggestionIds.length) })
        : T('cognition.activity_related_suggestions', '这处内容还有 {n} 条可能相关的建议；处理前可先核对它们。', { n: String(row.relatedSuggestionIds.length) }))}</p>`
      : '';
    const savedPrefix = `${T('cognition.activity_saved', '已保存')} v`;
    const evolutionInactive = inboxItem?.kind === 'skill_evolution' && inboxItem.evolution?.actionable === false;
    const resultChip = evolutionInactive
      ? chip(T('cognition.evolution_inactive', '已失效'), 'line')
      : processed && String(row.result || '') === T('cognition.activity_saved', '已保存') && subtitle.startsWith(savedPrefix)
        ? '' : chip(processed ? row.result : T('cognition.candidate_status_pending', '待确认'), processed ? 'line' : 'amber');
    const factsHtml = scan
      ? `<div class="ca-library-facts"><span class="note">${esc(scanMeta(row, scan, scanAsset))}</span></div>`
      : `<div class="ca-library-facts">${type ? window.uiTag({ label: type }) : ''}${actionLabel ? chip(actionLabel, 'green') : ''}${resultChip}${subtitle ? `<span class="note">${esc(subtitle)}</span>` : ''}</div>`;
    return `<header class="ca-activity-detail-head ca-detail-head"><div class="ca-library-detail-title"><h2>${esc(detailTitle)}</h2>${chrome}</div>${factsHtml}</header><div class="ca-activity-detail-body ca-detail-body" data-activity-key="${esc(row.key)}">${relatedHtml}${content}</div><footer class="ca-activity-detail-footer ca-detail-footer">${fixedImpact}${fixedActions}${processed ? btn(T('cognition.activity_next_item', '下一项'), 'activity-next', { small: true }) + btn(T('cognition.activity_back_pending', '返回需要关注 ›'), 'activity-tab', { id: 'attention', small: true, className: 'o' }) : ''}</footer>`;
  }

  function viewActivity(route) {
    const model = activityModelForRoute(route);
    const processed = route.activityView === 'done' || route.activityDone === '1';
    const activeFilter = String(route.activityFilter || 'all');
    const filterSource = processed ? model.done : model.attention;
    const filterCounts = { all: filterSource.length };
    for (const row of filterSource) filterCounts[row.kind || 'add'] = (filterCounts[row.kind || 'add'] || 0) + 1;
    const filterDefs = [
      ['all', T('cognition.activity_filter_all_types', '全部类型')],
      ['add', T('cognition.activity_filter_add', '新增')],
      ['update', T('cognition.activity_filter_update', '更新')],
      ['conflict', T('cognition.activity_filter_conflict', '冲突')],
      ['outdated', T('cognition.activity_filter_outdated', '建议复核')],
    ];
    const all = activityRowsFor(route, model);
    const page = Math.max(0, Math.min(Number(route.activityPage) || 0, Math.max(0, Math.ceil(all.length / ACTIVITY_PAGE_SIZE) - 1)));
    const rows = all.slice(page * ACTIVITY_PAGE_SIZE, (page + 1) * ACTIVITY_PAGE_SIZE);
    S.activityRows = rows;
    const key = selectedActivityKey(route);
    // Only candidate rows resolve through candidate ids; a plan row lists its
    // linked candidates but must not hijack a candidate deep link.
    let selected = all.find(row => row.key === key
      || (row.route.candidateId && row.candidateIds.includes(route.candidateId)));
    // Deep links can refer to an excluded or already processed item; retain its original content.
    if (!selected && !route.activityRunId && (route.candidateId || route.approvalId || route.inboxId || route.poCandidateId)) {
      selected = [...model.attention, ...model.done].find(row => row.key === key
        || (row.route.candidateId && row.candidateIds.includes(route.candidateId)));
      if (!selected && route.candidateId) {
        const historical = S.candidates.find(c => c.id === route.candidateId);
        if (historical) selected = { key, title: candidateTitle(historical), detail: historical.judgment || '',
          scope: activityScope(historical.suggestedScope), route: { candidateId: route.candidateId },
          candidateIds: [route.candidateId], result: activityResult(historical, false) };
      }
    }

    if (selected) activitySelection = selected.key;
    else if (!(route.candidateId || route.approvalId || route.inboxId || route.poCandidateId)) activitySelection = '';
    S.activityDetailTarget = selected?.route || null;
    const showDetail = !!selected || !!route.approvalId;
    const failed = S.candidatesError || S.inboxError;
    const incomplete = failed || S.loading || model.runUnavailable;
    const count = value => incomplete ? T('cognition.activity_count_unknown', '待核对') : String(value);
    const viewOptions = ['attention', 'done'].map((value, index) => ({ value,
      label: `${T(index ? 'cognition.activity_done' : 'cognition.activity_attention', index ? '已处理' : '需要关注')} ${count(index ? model.done.length : model.attention.length)}` }));
    const typeOptions = filterDefs.map(([value, label]) => ({ value, label: `${label} ${count(filterCounts[value] || 0)}` }));
    const listEmpty = failed
      ? empty(T('cognition.review_load_failed_title', '清单没能读取'), T('cognition.activity_read_failed', '部分变化未能读取，请重试；不能据此判断没有待处理内容。'), { label: T('common.retry', '重试'), attrs: { 'data-act': 'refresh' } })
      : S.loading
        ? empty(T('cognition.activity_loading', '正在读取活动…'), '')
        : route.activityQuery
          ? empty(T('cognition.activity_search_empty', '没有匹配的变化，请调整搜索条件。'), '', { label: T('cognition.library_clear', '清空筛选'), attrs: { 'data-act': 'activity-clear' } })
          : activeFilter !== 'all'
            ? empty(T('cognition.activity_filter_empty', '当前筛选下没有建议。'), '', { label: T('cognition.activity_filter_clear', '查看全部'), attrs: { 'data-act': 'activity-filter', 'data-id': 'all' } })
          : model.runUnavailable
            ? empty(T('cognition.activity_run_unavailable', '本轮记录暂不可用'), T('cognition.activity_run_unavailable_hint', '请返回资产设置查看最近运行。'))
          : route.activityRunId
            ? empty(T('cognition.activity_run_empty', '本轮没有此类建议'), T('cognition.activity_run_empty_hint', '可切换“需要关注”或“已处理”查看。'))
          : selected
            ? empty(T('cognition.list_beside_selection', '当前筛选下无其他条目'), T('cognition.list_beside_selection_hint', '正在查看的这条不在当前列表中。'))
            : processed
            ? empty(T('cognition.activity_done_empty', '暂无已处理的认知变化'), T('cognition.activity_empty_hint', '没有有价值的结果时，这里保持空白。'))
            : empty(T('cognition.activity_empty', '当前没有需要关注的认知变化'), T('cognition.activity_organize_hint', '可以到资产设置整理已有内容。进入设置只打开整理操作，不会自动开始扫描。'), { label: T('cognition.activity_go_organize', '前往整理'), attrs: { 'data-act': 'go-organize-settings' } });
    const table = rows.length ? `<table class="ca-activity-table"><thead><tr><th>${esc(T('cognition.activity_proposed_change', '建议变化'))}</th><th>${esc(T('cognition.activity_scope', '适用范围'))}</th><th>${esc(T('cognition.activity_time', '发生时间'))}</th><th>${esc(T(processed ? 'cognition.activity_result' : 'cognition.activity_decision', processed ? '处理结果' : '需要你决定'))}</th></tr></thead><tbody>${rows.map(row => `<tr role="button" tabindex="0" aria-pressed="${selected?.key === row.key}" aria-label="${esc(row.title + '，' + row.result)}" class="${selected?.key === row.key ? 'is-selected' : ''}" data-act="activity-select" data-id="${esc(row.key)}"><td><strong>${esc(row.title)}</strong><p>${esc(normalizeActivityText(row.detail))}</p></td><td>${esc(row.scope)}</td><td>${esc(row.at)}</td><td>${esc(row.result)}<span aria-hidden="true"> ›</span></td></tr>`).join('')}</tbody></table>`
      : listEmpty;
    const pages = Math.max(1, Math.ceil(all.length / ACTIVITY_PAGE_SIZE));
    const detailProcessed = processed || (!!selected?.route.approvalId && model.done.some(row => row.key === selected.key)) || (!!selected?.route.candidateId && model.done.some(row => row.candidateIds.includes(selected.route.candidateId)));
    const narrow = narrowActivity();
    if (!showDetail) activityExpanded = false;
    const expanded = showDetail && !narrow && activityExpanded;
    const detailCard = (modal, presentation) => window.uiCard({
      tag: 'aside', readonly: true,
      className: 'ca-detail-card ca-activity-detail' + (modal ? ' ca-activity-modal' : '') + (presentation === 'expanded' ? ' is-expanded' : ''),
      attrs: modal
        ? { role: 'dialog', 'aria-modal': 'true', 'aria-label': T(presentation === 'expanded' ? 'cognition.detail_expand' : 'cognition.activity_detail', presentation === 'expanded' ? '展开详情' : '活动详情') }
        : { 'aria-label': T('cognition.activity_detail', '活动详情') },
      bodyHtml: activityDetail(selected, detailProcessed, { presentation }),
    });
    const panelHtml = showDetail && !narrow && !expanded ? detailCard(false, 'panel') : '';
    const overlayHtml = showDetail && narrow
      ? `<div class="ca-activity-modal-overlay"><div class="ca-activity-modal-scrim" data-act="activity-close" aria-hidden="true"></div>${detailCard(true, 'narrow')}</div>`
      : expanded
        ? `<div class="ca-activity-modal-overlay"><div class="ca-activity-modal-scrim" data-act="activity-expand-close" aria-hidden="true"></div>${detailCard(true, 'expanded')}</div>`
        : '';
    const backgroundInert = showDetail && (narrow || expanded) ? ' inert' : '';
    return `<section class="ca-activity-page">
      ${route.activityRunId ? `<p class="note">${esc(T('cognition.activity_run_only', '正在查看本轮建议。'))} ${btn(T('cognition.settings_view_all_suggestions', '查看全部建议'), 'go-review', { small: true })}</p>` : ''}
      <div class="ca-activity-toolbar"${backgroundInert}><div class="ca-prototype-search">${window.uiIconHtml('cognition-search')}${window.uiInput({ id: 'ca-activity-query', type: 'search', value: route.activityQuery || '', placeholder: T('cognition.activity_search_placeholder', '搜索标题、摘要或适用范围'), attrs: { 'aria-label': T('cognition.activity_search', '搜索变化内容或适用范围') } })}</div>${route.activityQuery ? btn(T('cognition.activity_clear_search', '清空搜索'), 'activity-clear', { small: true }) : ''}</div>
      <div class="ca-library-filters" data-activity-selects${backgroundInert}><div class="ca-library-filter">${window.uiSelect({ id: 'ca-activity-view-filter', ariaLabel: T('cognition.activity_views', '活动视角'), value: processed ? 'done' : 'attention', options: viewOptions })}</div><div class="ca-library-filter">${window.uiSelect({ id: 'ca-activity-kind-filter', ariaLabel: T('cognition.activity_filters', '建议类型'), value: activeFilter, options: typeOptions })}</div><div class="ca-library-refresh"><span class="note ca-activity-sync" ${failed ? 'role="alert"' : 'role="status"'}>${esc(S.loading ? T('cognition.activity_loading', '正在读取活动…') : failed ? T('cognition.activity_read_failed', '部分变化未能读取，请重试；不能据此判断没有待处理内容。') : T('cognition.activity_updated', '已更新'))}</span>${btn(T(failed ? 'common.retry' : 'common.refresh', failed ? '重试' : '刷新'), 'refresh', { small: true })}</div></div>
      <div class="ca-activity-layout"><div class="ca-activity-list"${backgroundInert}><div class="ca-activity-table-wrap">${table}</div><div class="ca-activity-pagination"><span>${esc(T('cognition.activity_pagination', '每页 50 条 · 第 {start}–{end} 条 / 共 {total} 条', { start: String(all.length ? page * ACTIVITY_PAGE_SIZE + 1 : 0), end: String(Math.min(all.length, (page + 1) * ACTIVITY_PAGE_SIZE)), total: incomplete ? T('cognition.activity_count_unknown', '待核对') : String(all.length) }))}</span><div>${btn(T('common.previous', '上一页'), 'activity-page-select', { id: String(page - 1), small: true, disabled: page === 0 })}<span>${page + 1} / ${pages}</span>${btn(T('common.next', '下一页'), 'activity-page-select', { id: String(page + 1), small: true, disabled: page + 1 >= pages })}</div></div></div>${panelHtml}</div>
      ${overlayHtml}
    </section>`;
  }

  async function mayLeaveActivity() {
    const id = activitySelection.startsWith('candidate:') ? activitySelection.slice(10) : '';
    if (!id || !activityDrafts.has(id)) return true;
    const leave = await NS.confirmUser(T('cognition.activity_unsaved_leave', '有尚未保存的修改。放弃修改并离开这条建议？'));
    if (leave) activityDrafts.delete(id);
    return !!leave;
  }
  function selectActivityRow(row) {
    if (!row) return;
    activityExpanded = false;
    activitySelection = row.key;
    NS.router.go(activityRoute(row.route), { replace: true });
  }
  NS.activityController = {
    handledActions: ACTIVITY_ACTIONS,
    writeActions: ACTIVITY_WRITE_ACTIONS,
    closeFilters() {
      for (const api of activityFilterApis) typeof api.destroy === 'function' ? api.destroy() : api.close();
      activityFilterApis = [];
    },
    hydrateFilters(root) {
      if (!root?.querySelectorAll || typeof window._aiSelectMount !== 'function') return;
      const filters = root.querySelector?.('[data-activity-selects]');
      if (!filters) return;
      const change = async (id, value) => {
        const isView = id === 'ca-activity-view-filter';
        const previous = isView ? (S.route.activityView === 'done' || S.route.activityDone === '1' ? 'done' : 'attention') : String(S.route.activityFilter || 'all');
        if (activityQueryTimer) { window.clearTimeout(activityQueryTimer); activityQueryTimer = undefined; }
        if (!(await mayLeaveActivity())) {
          filters.querySelector?.(`#${id}`)?._uiSelectApi?.setValue(previous);
          return;
        }
        activitySelection = '';
        activityFilterFocus = id;
        const patch = isView ? { activityView: value, activityDone: value === 'done' ? '1' : '', activityPage: '', activityQuery: '' }
          : { activityFilter: value, activityPage: '' };
        NS.router.go(activityRoute(patch), { replace: true });
      };
      const callbacks = {};
      for (const id of ['ca-activity-view-filter', 'ca-activity-kind-filter']) callbacks[id] = value => change(id, value);
      activityFilterApis = window.hydrateUiFormSelects(filters, callbacks);
      if (activityFilterFocus) {
        const id = activityFilterFocus;
        activityFilterFocus = '';
        root.querySelector?.(`#${id} .ai-select-trigger`)?.focus({ preventScroll: true });
      }
    },
    // 来源预览（附件查看器）会盖在详情卡之上；先收起详情，避免两层弹层同时抢焦点。
    closeForSourcePreview() {
      if (!(S.route.candidateId || S.route.approvalId || S.route.inboxId || S.route.poCandidateId)) return;
      activitySelection = '';
      NS.router.go(activityRoute(), { replace: true });
    },
    focusFormationRecovery(candidateId, operation) {
      const focus = () => {
        if (S.route.name !== 'activity' || activitySelection !== 'candidate:' + candidateId
          || (operation && activitySelection !== operation.selection)) return;
        // Retain an in-flight edit; saving the draft reveals the existing recheck action.
        const button = document.querySelector?.('.ca-activity-detail [data-act="formation-recheck"]')
          || document.querySelector?.('.ca-activity-detail [data-act="activity-save-draft"]');
        if (!button || button.dataset.id !== candidateId) return;
        for (let parent = button.parentElement; parent; parent = parent.parentElement) {
          if (parent.tagName === 'DETAILS') parent.open = true;
        }
        button.scrollIntoView?.({ block: 'nearest' });
        button.focus({ preventScroll: true });
      };
      // notify batches DOM replacement into a frame; focus its resulting control.
      if (typeof window.requestAnimationFrame === 'function') window.requestAnimationFrame(focus);
      else focus();
    },
    captureRenderState(root) {
      const body = root?.querySelector?.('.ca-activity-detail-body');
      const list = root?.querySelector?.('.ca-activity-table-wrap');
      if (!body && !list) return null;
      const details = Array.from(body?.querySelectorAll?.('details') || []);
      return {
        key: body?.dataset.activityKey || '',
        bodyTop: body?.scrollTop || 0,
        listTop: list?.scrollTop || 0,
        listLeft: list?.scrollLeft || 0,
        fields: Array.from(body?.querySelectorAll?.('[data-f]') || []).map(field => ({
          name: field.dataset.f,
          top: field.scrollTop || 0,
          left: field.scrollLeft || 0,
          active: field === document.activeElement,
          start: field.selectionStart,
          end: field.selectionEnd,
          direction: field.selectionDirection,
        })),
        disclosures: details.filter(d => !d.dataset?.detailFoldKey).map(d => d.open),
        sections: Object.fromEntries(details.filter(d => d.dataset?.detailFoldKey).map(d => [d.dataset.detailFoldKey, d.open])),
      };
    },
    restoreRenderState(root, state) {
      const body = root?.querySelector?.('.ca-activity-detail-body');
      const list = root?.querySelector?.('.ca-activity-table-wrap');
      if (list && state) { list.scrollTop = state.listTop; list.scrollLeft = state.listLeft; }
      if (!body) return;
      // 新条目从头阅读；后台更新同一条目时，保留阅读位置和输入光标。
      const sameItem = state?.key && state.key === body.dataset.activityKey;
      if (sameItem) {
        let index = 0;
        Array.from(body.querySelectorAll?.('details') || []).forEach(details => {
          const key = details.dataset?.detailFoldKey;
          const open = key ? state.sections?.[key] : state.disclosures[index++];
          // History renders its open state from the lazy-load controller.
          // A captured DOM value predates the click and must not undo it.
          if (details.querySelector?.(':scope > summary[data-act="activity-history"]')) return;
          if (open !== undefined) details.open = open;
        });
      }
      for (const field of Array.from(body.querySelectorAll?.('[data-f]') || [])) {
        const saved = sameItem && state.fields.find(item => item.name === field.dataset.f);
        if (saved?.active) {
          field.focus?.({ preventScroll: true });
          if (typeof saved.start === 'number' && typeof field.setSelectionRange === 'function') {
            try { field.setSelectionRange(saved.start, saved.end, saved.direction); } catch (_) { /* Native selects do not have text selection. */ }
          }
        }
        field.scrollTop = saved ? saved.top : 0;
        field.scrollLeft = saved ? saved.left : 0;
      }
      body.scrollTop = sameItem ? state.bodyTop : 0;
    },
    async handleClick(el) {
      const act = el.dataset.act, id = el.dataset.id || '';
      if (activityQueryTimer) { window.clearTimeout(activityQueryTimer); activityQueryTimer = undefined; }
      if (act === 'cand-decide' && !(await mayLeaveActivity())) return true;
      if (!ACTIVITY_ACTIONS.includes(act)) return false;
      if (el.disabled || el.getAttribute('disabled') !== null) return true;
      if (act === 'activity-edit' || act === 'activity-edit-cancel') {
        const candidate = S.candidates.find(item => String(item.id) === id);
        if (!candidate || !NS.candidate.attentionReady(candidate) || !candidate.capabilities?.canEdit) return true;
        if (act === 'activity-edit') {
          activityReadingPositions.set(id, document.querySelector?.('.ca-activity-detail-body')?.scrollTop || 0);
          activityEditors.add(id);
        }
        else {
          if (!(await mayLeaveActivity())) return true;
          activityEditors.delete(id);
        }
        NS.notify();
        // notify 先替换详情 DOM，页面焦点恢复再落一次；等两帧确保编辑/阅读切换的焦点已定。
        // 编辑卡（尤其宽布局的侧栏）可能还要晚一帧才挂上，焦点没落到位就再试；
        // 否则焦点会停在被替换掉的按钮上，用户拿到的不是要编辑的字段。
        const restoreFocus = (attempt = 0) => {
          const detail = document.querySelector?.('.ca-activity-detail');
          const body = detail?.querySelector('.ca-activity-detail-body');
          if (body) body.scrollTop = act === 'activity-edit' ? 0 : activityReadingPositions.get(id) || 0;
          const target = detail?.querySelector(act === 'activity-edit' ? candidate.proposalTarget === 'ontology' ? '[data-f="judgment"]' : '[data-f]' : '[data-act="activity-edit"]');
          if (!target) {
            if (attempt < 6 && typeof window.requestAnimationFrame === 'function') window.requestAnimationFrame(() => restoreFocus(attempt + 1));
            return;
          }
          target.focus({ preventScroll: act !== 'activity-edit' });
          // 侧栏/弹窗在挂载后还会把焦点交给自己的首个控件；确认落点还在编辑字段上，
          // 被抢走就再落一次，避免用户从错误的控件开始。
          if (attempt < 6 && typeof window.requestAnimationFrame === 'function')
            window.requestAnimationFrame(() => { if (document.activeElement !== target) restoreFocus(attempt + 1); });
        };
        if (typeof window.requestAnimationFrame === 'function') window.requestAnimationFrame(() => window.requestAnimationFrame(() => restoreFocus()));
        else restoreFocus();
        return true;
      }
      if (act === 'formation-recheck') {
        if (activityDrafts.has(id)) {
          await NS.alertUser(T('cognition.formation_recheck_save_first', '请先点「保存修改并校验」保留当前修改，再核对关联本体建议。'));
          return true;
        }
        await NS.actions.recheckCandidateFormation(id);
        return true;
      }
      if (act === 'activity-history') {
        if (!S.candidates.some(item => String(item.id) === id)) return true;
        const histories = S.activityHistory || (S.activityHistory = {});
        const state = histories[id] || (histories[id] = { open: false, items: [], loaded: false, loading: false });
        state.open = state.error ? true : !state.open;
        if (!state.open || state.loaded || state.loading) { NS.notify(); return true; }
        state.loading = true; state.error = ''; NS.notify();
        try {
          const result = await NS.api.call('recall.candidates.history', { candidateId: id });
          if (!Array.isArray(result.items)) throw new Error(T('cognition.activity_history_unavailable', '本条处理记录暂时无法读取，请重试。'));
          state.items = result.items; state.loaded = true;
        } catch (error) { state.error = T('cognition.activity_history_unavailable', '本条处理记录暂时无法读取，请重试。'); }
        finally { state.loading = false; NS.notify(); }
        return true;
      }
      if (ACTIVITY_WRITE_ACTIONS.includes(act)) {
        if (el.getAttribute('aria-busy') === 'true') return true;
        el.setAttribute('aria-busy', 'true'); el.setAttribute('disabled', 'disabled');
        const operation = this.beginDecision();
        try {
          const candidate = S.candidates.find(item => String(item.id) === id);
          if (!candidate || !NS.candidate.attentionReady(candidate)) return true;
          const card = el.closest?.('.ca-candidate-detail') || el.closest?.('.ca-activity-detail')?.querySelector('.ca-candidate-detail');
          const values = {};
          for (const [field, property] of Object.entries(candidateFields)) {
            const control = card?.querySelector('[data-f="' + field + '"]');
            if (control) values[property] = ['applicableWhen', 'forbiddenWhen'].includes(property) ? String(control.value).split(/\r?\n/).map(value => value.trim()).filter(Boolean) : property === 'suggestedScope' ? control.dataset.savedScope ?? String(control.value) : String(control.value);
          }
          if (card?.dataset.candType) values.suggestedType = card.dataset.candType;
          if (act === 'activity-save-draft') {
            const result = await NS.api.call('recall.candidates.update', Object.assign({}, candidate, values, { candidateId: id, sourceRefs: candidate.sourceRefs || candidate.evidenceRefs || [], evidenceRefs: candidate.evidenceRefs || candidate.sourceRefs || [] }));
            if (!result?.candidate?.id) throw new Error(T('cognition.activity_draft_missing', '没有读到保存后的候选，请刷新后核对。'));
            S.candidates[S.candidates.findIndex(item => String(item.id) === id)] = result.candidate;
            activityDrafts.delete(id);
            activityEditors.delete(id);
            (S.activityDraftValidation || (S.activityDraftValidation = {}))[id] = true;
            if (S.activityHistory?.[id]) S.activityHistory[id].loaded = false;
            NS.toast(candidate.proposalTarget === 'ontology' ? T('cognition.ontology_request_saved', '要求已保存。请重新生成建议，核对结果后确认。') : T('cognition.activity_draft_saved', '修改已保存；正式保存仍以最新校验结果为准。'), 'success'); NS.notify();
            const restoreAfterSave = () => {
              const body = document.querySelector?.('.ca-activity-detail-body');
              if (body) body.scrollTop = activityReadingPositions.get(id) || 0;
              if (candidate.proposalTarget === 'ontology') this.focusFormationRecovery(id, operation);
              else document.querySelector?.('.ca-activity-detail [data-act="activity-edit"]')?.focus({ preventScroll: true });
            };
            // notify replaces the detail DOM in the next frame; restore scroll and focus there.
            if (typeof window.requestAnimationFrame === 'function') window.requestAnimationFrame(restoreAfterSave);
            else restoreAfterSave();
          } else {
            if (!(await mayLeaveActivity())) return true;
            const result = await NS.api.call('recall.candidates.defer', { candidateId: id });
            if (!result?.candidate?.id) throw new Error(T('cognition.activity_defer_missing', '没有读到稍后处理的结果，请刷新后核对。'));
            S.candidates[S.candidates.findIndex(item => String(item.id) === id)] = result.candidate;
            NS.toast(T('cognition.activity_deferred_hint', '已标记稍后处理，仍保留在需要关注中。')); this.afterDecision(id, true, operation); NS.notify();
          }
        } catch (error) { await NS.alertUser(NS.recallErrorText ? NS.recallErrorText(error) : String(error.message || error)); }
        finally { el.removeAttribute('aria-busy'); el.removeAttribute('disabled'); }
        return true;
      }
      if (act === 'activity-inbox') {
        const inboxId = String(el.dataset.id || '');
        const action = String(el.dataset.action || '');
        const targetAssetId = el.dataset.target ? String(el.dataset.target) : undefined;
        if (!inboxId || !action) return true;
        el.setAttribute('aria-busy', 'true');
        el.setAttribute('disabled', '');
        const evolving = inboxId.startsWith('evolution:');
        if (evolving && action === 'approve') {
          NS.toast(T('cognition.evolution_running', '正在跑用例与安全复检，完成后自动晋升…'), 'info');
        }
        try {
          const result = await NS.actions.resolveInbox(inboxId, action, targetAssetId ? { targetAssetId } : {});
          activityExpanded = false;
          activitySelection = '';
          NS.router.go(activityRoute(), { replace: true });
          const evolutionAction = inboxId.startsWith('evolution:');
          if (evolutionAction && action === 'approve' && result?.evalStatus && result.evalStatus !== 'passed') {
            NS.toast(T('cognition.evolution_approved_eval_attention', '已晋升到 v{version}；用例结果：{status}。', {
              version: String(result.version || '—'), status: String(result.evalStatus),
            }), 'warning');
          } else {
            NS.toast(evolutionAction
              ? action === 'approve'
                ? (result?.version
                  ? T('cognition.evolution_approved_version', '已批准，技能已晋升到 v{version}', { version: String(result.version) })
                  : T('cognition.evolution_approved', '已批准，技能已晋升'))
                : T('cognition.evolution_rejected', '已拒绝，这条提案已关闭')
              : action === 'reject' ? T('cognition.inbox_action_dismiss', '已不再提醒')
                : action === 'defer' ? T('cognition.activity_deferred_saved', '已标记稍后处理，仍保留在需要关注中。')
                  : action === 'approve' ? T('cognition.scan_adjustment_approved', '已确认')
                    : T('common.done', '已完成'), 'success');
          }
          await NS.loadRoute();
          NS.notify();
        } catch (error) {
          await NS.alertUser(NS.recallErrorText ? NS.recallErrorText(error) : String(error.message || error));
        } finally {
          el.removeAttribute('aria-busy');
          el.removeAttribute('disabled');
        }
        return true;
      }
      if (act === 'activity-expand') {
        if (narrowActivity() || !activitySelection) return true;
        activityExpanded = true; NS.notify(); return true;
      }
      if (act === 'activity-expand-close') {
        activityExpanded = false; NS.notify();
        focusAfterFrame(() => focusAfterFrame(() => document.querySelector?.('.ca-activity-detail [data-act="activity-expand"]')?.focus?.({ preventScroll: true })));
        return true;
      }
      // 卡片打开时再点同一条是空操作，不触发未保存草稿的离开确认。
      if (act === 'activity-select' && id === activitySelection) return true;
      if (!(await mayLeaveActivity())) return true;
      if (act === 'activity-select') selectActivityRow((S.activityRows || []).find(row => row.key === id));
      else if (act === 'activity-tab') { activitySelection = ''; NS.router.go(activityRoute({ activityView: id, activityDone: id === 'done' ? '1' : '', activityPage: '', activityQuery: '' }), { replace: true }); }
      else if (act === 'activity-clear') NS.router.go(activityRoute({ activityQuery: '', activityPage: '' }), { replace: true });
      else if (act === 'activity-page-select') { activitySelection = ''; NS.router.go(activityRoute({ activityPage: id }), { replace: true }); }
      else if (act === 'activity-filter') { activitySelection = ''; NS.router.go(activityRoute({ activityFilter: id, activityPage: '' }), { replace: true }); }
      else if (act === 'activity-next') this.afterDecision('', true);
      else if (act === 'activity-close') {
        const previous = activitySelection;
        activityExpanded = false;
        activitySelection = '';
        NS.router.go(activityRoute(), { replace: true });
        focusAfterFrame(() => {
          const row = Array.from(document.querySelectorAll?.('[data-act="activity-select"]') || []).find(node => node.dataset.id === previous);
          row?.focus();
        });
      }
      return true;
    },
    handleInput(event) {
      const field = event.target;
      if (field.id === 'ca-activity-query' && !event.isComposing) {
        if (activityQueryTimer) window.clearTimeout(activityQueryTimer);
        const value = field.value, caret = field.selectionStart;
        activityQueryTimer = window.setTimeout(async () => { if (!(await mayLeaveActivity())) return; NS.router.go(activityRoute({ activityQuery: value, activityPage: '' }), { replace: true }); const input = document.getElementById('ca-activity-query'); input?.focus(); try { input?.setSelectionRange(caret, caret); } catch (_) { /* search inputs do not support selection in all engines */ } }, 180);
        return true;
      }
      const card = field.closest?.('.ca-candidate-detail');
      if (card?.closest?.('[data-detail-mirror]')) return false;
      const property = candidateFields[field.dataset?.f];
      if (!card || !property) return false;
      const candidateId = String(card.dataset.candId);
      const draft = Object.assign({}, activityDrafts.get(candidateId) || {}, { suggestedType: card.dataset.candType });
      draft[property] = ['applicableWhen', 'forbiddenWhen'].includes(property) ? String(field.value).split(/\r?\n/).map(value => value.trim()).filter(Boolean) : String(field.value);
      activityDrafts.set(candidateId, draft);
      if (S.activityDraftValidation) delete S.activityDraftValidation[candidateId];
      card.querySelector?.('[data-draft-validation]')?.remove?.();
      return true;
    },
    async handleKeydown(event) {
      if (event.isComposing || event.keyCode === 229 || event.defaultPrevented || blockingOverlay()) return false;
      if (event.key === 'Escape' && activityExpanded) { event.preventDefault(); await this.handleClick({ dataset: { act: 'activity-expand-close' }, getAttribute: () => null }); return true; }
      if (event.key === 'Escape' && (activitySelection || S.route.candidateId || S.route.approvalId || S.route.inboxId || S.route.poCandidateId)) { event.preventDefault(); await this.handleClick({ dataset: { act: 'activity-close' }, getAttribute: () => null }); return true; }
      const row = event.target.closest?.('[data-act="activity-select"]');
      if (!row) return false;
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); const rows = Array.from(document.querySelectorAll('[data-act="activity-select"]')); const index = rows.indexOf(row); rows[Math.max(0, Math.min(rows.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)))]?.focus(); return true; }
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); await this.handleClick(row); return true; }
      return false;
    },
    async guardNavigation() { if (activityQueryTimer) { window.clearTimeout(activityQueryTimer); activityQueryTimer = undefined; } return mayLeaveActivity(); },
    clearDraft(candidateId) { activityDrafts.delete(String(candidateId)); activityEditors.delete(String(candidateId)); },
    beginDecision() { return { selection: activitySelection, routeName: S.route.name, view: S.route.activityView || S.route.activityDone || '', query: S.route.activityQuery || '', page: S.route.activityPage || '' }; },
    afterDecision(candidateId, nextOnly = false, operation) {
      if (candidateId) activityDrafts.delete(String(candidateId).replace(/^candidate:/, ''));
      if (operation && (S.route.name !== operation.routeName || activitySelection !== operation.selection || (S.route.activityView || S.route.activityDone || '') !== operation.view || (S.route.activityQuery || '') !== operation.query || (S.route.activityPage || '') !== operation.page)) return false;
      const previous = S.activityRows || [];
      const index = previous.findIndex(row => row.key === activitySelection || row.candidateIds.includes(candidateId));
      const available = activityRowsFor(S.route);
      const next = nextOnly ? available[(Math.max(0, available.findIndex(row => row.key === activitySelection)) + 1) % available.length] : available.find(row => row.key === previous[index + 1]?.key) || available[Math.min(Math.max(0, index), available.length - 1)];
      activitySelection = next?.key || '';
      NS.router.go(activityRoute(Object.assign({}, next?.route || {}, { activityPage: String(Math.max(0, Math.floor(available.indexOf(next) / ACTIVITY_PAGE_SIZE))) })), { replace: true });
      return true;
    },
  };

  NS.viewActivity = viewActivity;
  // 兼容别名：旧深链/测试曾调 NS.viewReview；行为同 viewActivity（review 路由
  // 已在 router.go 归一到 activity）。
  NS.viewReview = viewActivity;
})();
